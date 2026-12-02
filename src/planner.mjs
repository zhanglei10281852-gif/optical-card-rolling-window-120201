// 规划器：判断“下次进料会在回传结束前覆盖某段”这类冲突，并办理预留。
//
// 时间模型（逻辑时刻 tick）：
//   nextFeed      下一次进料开始推进环形缓存的时刻
//   readTakes     一次原段取回从下达到 chunkArrived 需要的时长
//   cursorSchedule 形如 [[tick, absoluteCursor], ...]，与 cache index 取模
//                 配合，给出未来哪些槽位在哪个时刻被重新占用
//
// 判定原则（对应用户需求）：
//   - 某段缓存名义上尚在，但下次进料会在“回传结束前”覆盖它，
//     则不能答应“取回 + 进料”两个操作都如期完成。
//   - 可先用可验证的独立段开始另一件任务；受影响段只有在收到实际片
//     （chunkArrived）和对应确认后才视作已保留。
//   - 选择重扫前必须有 onTape（原件尚在出口）或现场确认。

import { interval } from './interval.mjs';

// 计算某个栅格位置所在槽位，在未来调度中被重新占用（覆盖）的最早时刻。
// cursorSchedule 给出未来每个绝对步位的推进时刻；当某个未来步位落入
// 同一槽位（position mod capacity）时，该槽位旧内容即被覆盖。
export function overwriteTickForCursor(ring, position, schedule, nextFeed) {
  const slot = ring.slotIndex(position);
  let earliest = null;
  for (const [tick, futureCursor] of schedule) {
    if (tick < nextFeed) continue;
    if (ring.slotIndex(futureCursor) === slot) {
      earliest = earliest === null ? tick : Math.min(earliest, tick);
    }
  }
  return earliest;
}

// 一个跨度内所有位置被覆盖的最早时刻（取最小值）。
export function earliestOverwriteForSpan(ring, span, schedule, nextFeed) {
  let earliest = null;
  for (let position = span[0]; position < span[1]; position += ring.grid) {
    const tick = overwriteTickForCursor(ring, position, schedule, nextFeed);
    if (tick !== null) earliest = earliest === null ? tick : Math.min(earliest, tick);
  }
  return earliest;
}

// 一次 fetch 请求的可行性评估。
// streams: { cursorSchedule, nextFeed, readTakes }
// request: { deviceId, span, runId, tick }
export function assessFetch(ring, request, streams) {
  const { cursorSchedule: schedule, nextFeed, readTakes } = streams;
  const span = interval(request.span[0], request.span[1]);
  const finishAt = request.tick + readTakes;
  const present = ring.fetch(span, request.runId);
  const blockChecks = [];

  for (let position = span[0]; position < span[1]; position += ring.grid) {
    const block = ring.coveringBlock(position, request.runId);
    const overwriteAt = overwriteTickForCursor(ring, position, schedule, nextFeed);
    // 只有“名义上尚在”的位置才谈得上被未来覆盖威胁；
    // 本来就没保留的位置归入 missing。
    const threatened = Boolean(block) && overwriteAt !== null && overwriteAt < finishAt;
    blockChecks.push({
      position,
      slot: ring.slotIndex(position),
      present: Boolean(block),
      heldBy: block ? { cursor: block.cursor, runId: block.runId } : null,
      overwriteAt,
      finishAt,
      threatened,
    });
  }

  const threats = blockChecks.filter((check) => check.threatened);
  const missing = blockChecks.filter((check) => !check.present);
  return {
    ok: present.ok && threats.length === 0,
    finishAt,
    span,
    present: present.ok,
    missing,
    threats,
    // 名义上尚在但会在回传结束前被覆盖：两种操作无法都如期完成。
    conflict: threats.length > 0,
    reason: !present.ok
      ? 'block-not-retained'
      : threats.length
        ? 'overwritten-before-return'
        : null,
  };
}

// 预留单状态机。
export const RESERVATION_STATES = Object.freeze({
  PLANNED: 'planned',     // 已受理但未拿到实际片
  RETAINED: 'retained',   // 收到实际片与确认
  EXPIRED: 'expired',     // 被覆盖或原件离开，承诺失效
  FULFILLED: 'fulfilled', // 已用于放行/重扫/交接
  REJECTED: 'rejected',
});

// 评估并创建一张预留单。
// options:
//   purpose: 'classify' | 'audit'（audit 要求原段）
//   mode:    'fetch'（缓存取回）| 'rescan'（现场重扫）
export function planReservation(order, ctx) {
  const { mode, purpose, deviceId, span, runId, tick, rings, streams, cards } = ctx;
  const rawRequired = purpose === 'audit';

  if (mode === 'rescan') {
    const card = cards.get(order.cardId);
    const onTape = card && card.location === 'exit';
    if (!onTape) {
      return {
        accepted: false,
        state: RESERVATION_STATES.REJECTED,
        reason: 'rescan-requires-on-tape-or-live-confirmation',
        order,
      };
    }
    return {
      accepted: true,
      state: RESERVATION_STATES.PLANNED,
      mode,
      purpose,
      rawRequired,
      order,
      deviceId,
      span,
      runId,
      note: '等待现场重扫产生新进料',
    };
  }

  const ring = rings.get(deviceId);
  if (!ring) throw new Error('未知设备 ' + deviceId);
  if (rawRequired && !ring.raw) {
    return {
      accepted: false,
      state: RESERVATION_STATES.REJECTED,
      reason: 'device-has-summary-only',
      order,
    };
  }
  const assessment = assessFetch(
    ring,
    { deviceId, span, runId, tick },
    streams,
  );
  if (!assessment.ok) {
    return {
      accepted: false,
      state: RESERVATION_STATES.REJECTED,
      reason: assessment.reason,
      assessment,
      order,
    };
  }
  return {
    accepted: true,
    state: RESERVATION_STATES.PLANNED,
    mode,
    purpose,
    rawRequired,
    order,
    deviceId,
    span,
    runId,
    assessment,
  };
}

// 收到实际片（chunkArrived）+ 确认后，把预留单升级为已保留。
export function confirmRetention(reservation, chunk) {
  if (reservation.state !== RESERVATION_STATES.PLANNED) {
    throw new Error('只有 planned 预留可确认保留，当前状态 ' + reservation.state);
  }
  if (chunk.runId !== reservation.runId) {
    throw new Error('确认片的 runId 与预留不一致，拒绝认账');
  }
  if (reservation.rawRequired && !chunk.raw) {
    throw new Error('审计用途要求原段，收到的却是摘要片');
  }
  return {
    ...reservation,
    state: RESERVATION_STATES.RETAINED,
    retainedAt: chunk.tick,
    evidence: {
      digest: chunk.digest,
      span: chunk.span,
      deviceId: chunk.deviceId,
      runId: chunk.runId,
    },
  };
}
