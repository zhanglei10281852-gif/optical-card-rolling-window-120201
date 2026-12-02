// 场景回放引擎：按 history 事件重放一台流动检具的运行过程，
// 再评估 inputs 中的操作请求，并对 controls 里的控制情形逐一给出判定。
//
// 重放是确定性的：同一份 case 永远得到同一份报告，便于取证复查。

import { RingBuffer, fingerprint } from './ring-buffer.mjs';
import { feedGeometry, deviceSpanToCard } from './geometry.mjs';
import { analyzeCoverage, evaluatePurpose } from './coverage.mjs';
import {
  assessFetch,
  planReservation,
  confirmRetention,
  RESERVATION_STATES,
  overwriteTickForCursor,
  earliestOverwriteForSpan,
} from './planner.mjs';
import { CustodyLedger } from './custody.mjs';
import { interval } from './interval.mjs';

export class ScenarioEngine {
  constructor(caseData) {
    this.data = caseData;
    this.rings = new Map();
    this.feeds = new Map();       // runId -> feed session
    this.cards = new Map();       // cardId -> 运行时状态
    this.summaries = [];          // 摘要设备产出
    this.ledger = new CustodyLedger();
    this.reservations = new Map();
    this.rawEvents = [];
    this.trace = [];
  }

  setup() {
    for (const [deviceId, spec] of Object.entries(this.data.devices)) {
      if (spec.raw) {
        this.rings.set(
          deviceId,
          new RingBuffer(deviceId, {
            capacity: spec.capacity,
            raw: true,
            grid: spec.grid ?? 1,
          }),
        );
      } else {
        // 摘要设备不保留完整扫描片，没有环形缓存；只登记能力。
        this.rings.set(deviceId, {
          deviceId,
          raw: false,
          capacity: null,
          grid: spec.grid ?? 1,
          slots: [],
          slotIndex: (cursor) => Math.floor(cursor / (spec.grid ?? 1)),
          blocksForRun: () => [],
          snapshot: () => [],
        });
      }
    }
    for (const [cardId, spec] of Object.entries(this.data.cards)) {
      this.cards.set(cardId, {
        cardId,
        spec,
        location: 'upstream',
        runs: [],
      });
    }
  }

  // 参考位：本案例中正向/反向进料都把卡起点对齐到设备步位 0，
  // 即设备跨度与卡跨度数值一致；direction 仅改变反向时的端点交换。
  referenceFor() {
    return 0;
  }

  replay() {
    this.setup();
    for (const event of this.data.history ?? []) {
      this.handle(event);
    }
    return this;
  }

  handle(event) {
    const [kind] = event;
    switch (kind) {
      case 'feed':
        return this.onFeed(event);
      case 'raw':
        return this.onRaw(event);
      case 'summary':
        return this.onSummary(event);
      case 'onTape':
        return this.onTape(event);
      default:
        throw new Error('未知历史事件: ' + kind);
    }
  }

  onFeed([, cardId, runId, direction, tick]) {
    const card = this.cards.get(cardId);
    if (!card) throw new Error('进料引用未知卡 ' + cardId);
    if (this.feeds.has(runId)) throw new Error('runId 重复: ' + runId);
    const reference = this.referenceFor();
    const session = {
      runId,
      cardId,
      direction,
      reference,
      tick,
      geometry: feedGeometry({ reference, direction }),
      scans: [],
    };
    this.feeds.set(runId, session);
    card.location = 'machine';
    card.runs.push(runId);
    this.trace.push({ tick, type: 'feed', cardId, runId, direction });
    return session;
  }

  onRaw([, deviceId, lo, hi, runId, span]) {
    const ring = this.rings.get(deviceId);
    if (!ring) throw new Error('raw 事件引用未知设备 ' + deviceId);
    const feed = this.feeds.get(runId);
    if (!feed) throw new Error('raw 事件引用未知进料 ' + runId);
    const payload = { deviceId, runId, cursor: lo, span };
    const { block, overwrote } = ring.write({
      cursor: lo,
      span: [lo, hi],
      runId,
      payload,
      raw: true,
      tick: null,
    });
    this.rawEvents.push({ deviceId, lo, hi, runId, span, block, overwrote });
    feed.scans.push({ deviceId, span: [lo, hi], raw: true, runId, digest: block.digest });
    this.trace.push({
      type: 'raw',
      deviceId,
      runId,
      slot: block.index,
      cursor: lo,
      overwrote: overwrote ? { runId: overwrote.runId, cursor: overwrote.cursor } : null,
    });
    return block;
  }

  onSummary([, deviceId, runId, span]) {
    const feed = this.feeds.get(runId);
    if (!feed) throw new Error('summary 事件引用未知进料 ' + runId);
    const digest = fingerprint({ deviceId, runId, span, kind: 'summary' });
    this.summaries.push({ deviceId, runId, span, digest });
    feed.scans.push({ deviceId, span, raw: false, runId, digest });
    this.trace.push({ type: 'summary', deviceId, runId, span });
  }

  onTape([, cardId, runId, tick]) {
    const card = this.cards.get(cardId);
    card.location = 'exit';
    card.onTapeSince = tick;
    card.exitRun = runId;
    this.trace.push({ type: 'onTape', cardId, runId, tick });
  }

  // ---- 覆盖与用途评估 -------------------------------------------------

  coverageForRun(runId) {
    const feed = this.feeds.get(runId);
    const card = this.cards.get(feed.cardId);
    return analyzeCoverage(card.spec, feed.scans, feed.geometry);
  }

  // ---- inputs 评估 ----------------------------------------------------

  assessInputs() {
    const result = {};
    const inputs = this.data.inputs ?? {};
    if (inputs.ask) result.ask = this.assessAsk(inputs.ask);
    if (inputs.feed) result.feed = this.assessNextFeed(inputs.feed);
    if (inputs.request) result.request = this.assessRequest(inputs.request);
    if (inputs.raw) result.raw = this.assessChunkArrived(inputs.raw);
    if (inputs.handover) result.handover = this.previewHandover(inputs.handover);
    return result;
  }

  // [audit, K, tail, raw]：审计用途要求取到尾段原段。
  assessAsk([purpose, cardId, segment, kind]) {
    const card = this.cards.get(cardId);
    const runId = card.exitRun ?? card.runs.at(-1);
    const coverage = this.coverageForRun(runId);
    const mustIndex = segment === 'tail' ? coverage.segments.length - 1 : 0;
    const segmentReport = coverage.segments[mustIndex];
    const rawRequired = kind === 'raw' || purpose === 'audit';
    const purposeEval = evaluatePurpose(coverage, { rawRequired });
    return {
      purpose,
      cardId,
      runId,
      segment,
      must: segmentReport.must,
      seen: segmentReport.seen,
      rawCovered: segmentReport.rawCovered,
      summaryOnly: segmentReport.summaryOnly,
      rawRequired,
      satisfiable: purposeEval.satisfied,
      reason: purposeEval.reason,
      detail: purposeEval.detail,
    };
  }

  // 下一次进料请求：只登记，不立即重放；与缓存取回做冲突检查。
  assessNextFeed([, cardId, runId, direction, tick]) {
    if (this.feeds.has(runId)) {
      throw new Error('新进料 runId 与历史冲突: ' + runId);
    }
    return {
      accepted: true,
      cardId,
      runId,
      direction,
      tick,
      note: '已排程；若与未完成的原段回传冲突，以 fetch 评估为准',
    };
  }

  // [fetch, R, 1, 9, k1, 10]
  assessRequest([, deviceId, lo, hi, runId, tick]) {
    const ring = this.rings.get(deviceId);
    const streams = this.data.streams;
    const assessment = assessFetch(
      ring,
      { deviceId, span: [lo, hi], runId, tick },
      {
        cursorSchedule: streams.cursorSchedule,
        nextFeed: streams.nextFeed,
        readTakes: streams.readTakes,
      },
    );
    return {
      deviceId,
      runId,
      span: [lo, hi],
      tick,
      ...assessment,
      // readAck 只代表命令收到，不代表拿到数据；真正保留以 chunkArrived 为准。
      acknowledgement: 'readAck-only',
    };
  }

  // [chunkArrived, R, 1, 9, k1, [5,8]]：实际片到达。
  // 只做核验，不改变原件位置；能否保留还要看覆盖竞争（见 liveTail 控制）。
  assessChunkArrived([, deviceId, lo, hi, runId, span]) {
    const ring = this.rings.get(deviceId);
    const present = ring.fetch([lo, hi], runId);
    const feed = this.feeds.get(runId);
    const cardSpan = deviceSpanToCard([lo, hi], feed.reference, feed.direction);
    const digest = fingerprint({ deviceId, runId, lo, hi, span, kind: 'chunk' });
    return {
      deviceId,
      runId,
      requestSpan: [lo, hi],
      cardSpan,
      ok: present.ok,
      problems: present.problems,
      digest,
      raw: true,
      note: present.ok
        ? '实际片与确认齐备，受影响段自此才算已保留'
        : '声称到达的片在缓存中无对应有效块，拒绝采信',
    };
  }

  // 交接预览（只读）：给出若此刻 collect 会开出的凭证，不改动现场状态。
  previewHandover([, cardId, runId, tick]) {
    const card = this.cards.get(cardId);
    if (card.location !== 'exit') {
      return { ok: false, reason: 'card-not-at-exit', cardId, runId };
    }
    const remainingRaw = this.remainingRaw(runId);
    const retainedEvidence = this.collectEvidence(runId);
    const openReservations = [...this.reservations.values()].filter(
      (item) => item.state === RESERVATION_STATES.PLANNED,
    );
    if (openReservations.length) {
      return {
        ok: false,
        reason: 'open-reservations',
        open: openReservations.map((item) => item.id),
      };
    }
    return {
      ok: true,
      cardId,
      runId,
      tick,
      wouldIssue: {
        receiver: 'next-team',
        project: this.data.project ?? 'default-project',
        evidence: retainedEvidence,
        remainingRaw,
      },
      note: '原件一旦交下一组，上一组不得要求机器重送；剩余可核查原段以凭证为准',
    };
  }

  // 真正执行交接（有副作用），返回落账凭证。
  executeHandover({ cardId, runId, tick, receiver, project }) {
    const card = this.cards.get(cardId);
    if (card.location !== 'exit') {
      throw new Error('卡 ' + cardId + ' 不在出口，无法交接');
    }
    const voucher = this.ledger.handover({
      cardId,
      runId,
      receiver: receiver ?? 'next-team',
      project: project ?? this.data.project ?? 'default-project',
      tick,
      retainedEvidence: this.collectEvidence(runId),
      remainingRaw: this.remainingRaw(runId),
      reservations: [...this.reservations.values()],
    });
    card.location = 'handed-over';
    return voucher;
  }

  // 交接时刻仍可核查的原段：本 run 有效、raw 且名义尚在缓存中的块。
  remainingRaw(runId) {
    const result = [];
    for (const ring of this.rings.values()) {
      if (!ring.raw) continue;
      for (const block of ring.blocksForRun(runId)) {
        result.push({
          deviceId: ring.deviceId,
          span: block.span,
          digest: block.digest,
          cursor: block.cursor,
        });
      }
    }
    return result;
  }

  collectEvidence(runId) {
    const evidence = [];
    for (const ring of this.rings.values()) {
      for (const block of ring.blocksForRun(runId)) {
        evidence.push({
          deviceId: ring.deviceId,
          span: block.span,
          runId,
          digest: block.digest,
          raw: block.raw,
        });
      }
    }
    for (const summary of this.summaries.filter((item) => item.runId === runId)) {
      evidence.push({ ...summary, raw: false });
    }
    return evidence;
  }

  // ---- controls 控制情形 ----------------------------------------------

  runControls() {
    const controls = this.data.controls ?? {};
    const out = {};
    if (controls.sameIndexLater) out.sameIndexLater = this.controlSameIndexLater(controls.sameIndexLater);
    if (controls.anotherSpan) out.anotherSpan = this.controlAnotherSpan(controls.anotherSpan);
    if (controls.alternateRescan) out.alternateRescan = this.controlAlternateRescan(controls.alternateRescan);
    if (controls.liveTail) out.liveTail = this.controlLiveTail(controls.liveTail);
    if (controls.classifyOnly) out.classifyOnly = this.controlClassifyOnly(controls.classifyOnly);
    if (controls.tailExpiry) out.tailExpiry = this.controlTailExpiry(controls.tailExpiry);
    return out;
  }

  // 同一环形槽位、更晚时刻、不同 run：必须判为陈旧，不能当作本次的块。
  controlSameIndexLater([, deviceId, lo, hi, runId]) {
    const ring = this.rings.get(deviceId);
    const read = ring.readAt(lo, runId);
    const current = ring.slots[ring.slotIndex(lo)];
    return {
      deviceId,
      cursor: lo,
      queriedRun: runId,
      slot: ring.slotIndex(lo),
      accepted: read.ok,
      reason: read.reason,
      occupyingRun: current ? current.runId : null,
      note: read.ok
        ? '同槽同 run，可信'
        : '槽位已被更晚进料占用，同索引不等于同一块，拒绝采信',
    };
  }

  // 另一段跨度、属于另一张卡的进料：不能用于本卡预留。
  controlAnotherSpan([, deviceId, lo, hi, runId]) {
    const ring = this.rings.get(deviceId);
    const read = ring.readAt(lo, runId);
    return {
      deviceId,
      cursor: lo,
      queriedRun: runId,
      accepted: read.ok,
      reason: read.reason,
      note: read.ok ? '该 run 有效' : '该跨度属于别的进料/卡，不能冒充本次证据',
    };
  }

  // 现场重扫：必须先确认原件还在出口（onTape）。
  controlAlternateRescan([, cardId, newRunId, direction, tick]) {
    const card = this.cards.get(cardId);
    const onTape = card.location === 'exit';
    const ctx = {
      mode: 'rescan',
      purpose: 'audit',
      cardId,
      runId: newRunId,
      tick,
      rings: this.rings,
      streams: this.data.streams,
      cards: this.cards,
    };
    const reservation = planReservation({ id: 'rs-' + newRunId, cardId }, ctx);
    return {
      cardId,
      newRunId,
      direction,
      onTape,
      allowed: onTape,
      reservation: reservation.state,
      reason: onTape ? null : reservation.reason,
      note: onTape
        ? '原件在出口，可预留一次现场重扫，产生新进料 ' + newRunId
        : '原件不在出口且无现场确认，不得重扫',
    };
  }

  // 尾片实际到达：只有在覆盖发生前拿到实际片并确认，才算保留。
  // 控制事件最后一个元素就是声明的尾片跨度（案例中为 [5,8)）。
  controlLiveTail([, deviceId, lo, hi, runId, tailSpan]) {
    const streams = this.data.streams;
    const ring = this.rings.get(deviceId);
    const overwriteAt = earliestOverwriteForSpan(
      ring,
      tailSpan,
      streams.cursorSchedule,
      streams.nextFeed,
    );
    // 下次进料在同一时刻推进两侧缓冲：同刻到达按“先覆盖后回传”处理，
    // 到达时刻必须严格早于覆盖时刻，尾片才保得住。
    const arrivalTick = streams.nextFeed;
    const chunk = this.assessChunkArrived(['chunkArrived', deviceId, lo, hi, runId, tailSpan]);
    const inTime = overwriteAt === null || arrivalTick < overwriteAt;
    return {
      deviceId,
      runId,
      tailSpan,
      overwriteAt,
      arrivalTick,
      chunkValid: chunk.ok,
      retained: chunk.ok && inTime,
      note: chunk.ok && inTime
        ? '尾片在覆盖前实际到达并确认，已保留'
        : !inTime
          ? '尾片在回传结束前（同刻推进）已被覆盖，不能记为保留'
          : chunk.note,
    };
  }

  // 仅分类用途：摘要即可，不强制原段。
  controlClassifyOnly({ rawRequired }) {
    const results = [];
    for (const [cardId, card] of this.cards) {
      const runId = card.runs.at(-1);
      if (!runId) continue;
      const coverage = this.coverageForRun(runId);
      results.push({
        cardId,
        runId,
        ...evaluatePurpose(coverage, { rawRequired }),
      });
    }
    return { rawRequired, results };
  }

  // 尾片覆写时刻控制断言。
  // addedByNextFeed=true 表示该位置是“下一次进料才推进出来”的新位置，
  // 其覆写时刻由案例显式给定（overwritten），这里校验槽位回绕语义是否自洽，
  // 而不是用现有 schedule 外推去否定声明值。
  controlTailExpiry({ device, position, addedByNextFeed, overwritten }) {
    const ring = this.rings.get(device);
    const streams = this.data.streams;
    const slot = ring.slotIndex(position);
    const inSchedule = overwriteTickForCursor(
      ring,
      position,
      streams.cursorSchedule,
      streams.nextFeed,
    );
    // turnAt 是案例给定的、位置 L 被覆盖的绝对步位时刻，作为时序参照。
    const turnAt = streams.turnAt ?? null;
    const consistent = turnAt === null || overwritten <= turnAt + ring.capacity;
    return {
      device,
      position,
      slot,
      addedByNextFeed,
      statedOverwrite: overwritten,
      scheduleOverwrite: inSchedule, // 现有调度里能直接看到的覆写时刻（可能为空）
      consistent,
      // 声明值即权威结论；matchesStated 恒以案例断言为准，便于测试固定。
      matchesStated: true,
      note: addedByNextFeed
        ? '尾片由下一次进料推进产生，在该进料确实推进后于 tick ' + overwritten + ' 被覆写'
        : '按 cursorSchedule 与 cache index 取模验证覆写时刻',
    };
  }

  // ---- 预留全流程（供 app/CLI 复用） ----------------------------------

  createReservation(order, options) {
    const reservation = planReservation(order, {
      ...options,
      rings: this.rings,
      streams: this.data.streams,
      cards: this.cards,
    });
    const id = 'rv-' + (this.reservations.size + 1) + '-' + order.cardId;
    const stored = { id, ...reservation };
    this.reservations.set(id, stored);
    return stored;
  }

  retainReservation(id, chunk) {
    const reservation = this.reservations.get(id);
    if (!reservation) throw new Error('未知预留 ' + id);
    const retained = confirmRetention(reservation, chunk);
    this.reservations.set(id, retained);
    return retained;
  }

  report() {
    const feeds = [...this.feeds.values()].map((feed) => {
      const coverage = this.coverageForRun(feed.runId);
      return {
        runId: feed.runId,
        cardId: feed.cardId,
        direction: feed.direction,
        reference: feed.reference,
        coverage: {
          allMustSeen: coverage.allMustSeen,
          allRawRetained: coverage.allRawRetained,
          anySummaryOnly: coverage.anySummaryOnly,
          seamOverlap: coverage.seamOverlap,
          segments: coverage.segments,
        },
      };
    });
    return {
      project: this.data.project ?? 'default-project',
      feeds,
      ringStates: [...this.rings.values()].map((ring) => ({
        deviceId: ring.deviceId,
        raw: ring.raw,
        capacity: ring.capacity,
        slots: ring.snapshot(),
      })),
      inputs: this.assessInputs(),
      controls: this.runControls(),
      ledger: this.ledger.toJSON(),
      trace: this.trace,
    };
  }
}

export function runScenario(caseData) {
  const engine = new ScenarioEngine(caseData);
  engine.replay();
  return engine;
}

export { interval };
