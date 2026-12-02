import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RingBuffer } from '../src/ring-buffer.mjs';
import {
  assessFetch,
  planReservation,
  confirmRetention,
  overwriteTickForCursor,
  RESERVATION_STATES,
} from '../src/planner.mjs';

const schedule = [[7, 3], [8, 0], [9, 1], [10, 2], [11, 3]];
const streams = { cursorSchedule: schedule, nextFeed: 10, readTakes: 2 };

function ringWithBlock() {
  const ring = new RingBuffer('R', { capacity: 4, raw: true });
  ring.write({ cursor: 0, span: [0, 8], runId: 'k1', payload: {} });
  return ring;
}

test('覆盖时刻：位置所在槽位的未来重占用时刻', () => {
  const ring = ringWithBlock();
  // 位置 6 -> 槽位 2；调度在 tick 10 推进到游标 2（槽位 2）。
  assert.equal(overwriteTickForCursor(ring, 6, schedule, 10), 10);
  // 位置 7 -> 槽位 3；tick 11 游标 3 落入槽位 3。
  assert.equal(overwriteTickForCursor(ring, 7, schedule, 10), 11);
});

test('名义尚在但回传结束前被覆盖：判定冲突，不能答应两个操作', () => {
  const ring = ringWithBlock();
  const result = assessFetch(ring, { deviceId: 'R', span: [1, 9], runId: 'k1', tick: 10 }, streams);
  assert.equal(result.conflict, true);
  assert.ok(result.threats.length > 0);
  assert.equal(result.ok, false);
  // 回传结束时刻 = 10 + 2 = 12，晚于覆盖时刻。
  assert.equal(result.finishAt, 12);
});

test('安全独立段在覆盖前可完成取回', () => {
  const ring = ringWithBlock();
  // [0,1) 落在槽位 0，未来 tick 8 才被占用；tick 7 下达、9 完成，赶在 8 之后？
  // 这里选一个明确安全的窗口：tick 6 下达，8 完成，而槽位 0 在 tick 8 才覆盖，
  // 同刻按先覆盖处理，因此改用 tick 5 下达 -> 7 完成。
  const result = assessFetch(
    ring,
    { deviceId: 'R', span: [0, 1], runId: 'k1', tick: 5 },
    { ...streams, readTakes: 2 },
  );
  assert.equal(result.ok, true, '应在覆盖前完成');
  assert.equal(result.conflict, false);
});

test('本来就没保留的块返回 block-not-retained', () => {
  const ring = ringWithBlock();
  const result = assessFetch(ring, { deviceId: 'R', span: [8, 9], runId: 'k1', tick: 1 }, streams);
  assert.equal(result.present, false);
  assert.equal(result.reason, 'block-not-retained');
});

test('缓存预留通过后初始为 planned，收到实际片才 retained', () => {
  const ring = ringWithBlock();
  const reservation = planReservation(
    { id: 'o1', cardId: 'K' },
    {
      mode: 'fetch',
      purpose: 'audit',
      deviceId: 'R',
      span: [0, 1],
      runId: 'k1',
      tick: 5,
      rings: new Map([['R', ring]]),
      streams: { ...streams, readTakes: 2 },
      cards: new Map(),
    },
  );
  assert.equal(reservation.accepted, true);
  assert.equal(reservation.state, RESERVATION_STATES.PLANNED);
  const retained = confirmRetention(reservation, {
    deviceId: 'R',
    runId: 'k1',
    span: [0, 1],
    raw: true,
    digest: 'abc',
    tick: 7,
  });
  assert.equal(retained.state, RESERVATION_STATES.RETAINED);
  assert.equal(retained.evidence.digest, 'abc');
});

test('确认片 runId 不一致时拒绝认账', () => {
  const ring = ringWithBlock();
  const reservation = planReservation(
    { id: 'o2', cardId: 'K' },
    {
      mode: 'fetch',
      purpose: 'classify',
      deviceId: 'R',
      span: [0, 1],
      runId: 'k1',
      tick: 5,
      rings: new Map([['R', ring]]),
      streams,
      cards: new Map(),
    },
  );
  assert.throws(
    () => confirmRetention(reservation, { runId: 'k2', raw: true, digest: 'x' }),
    /runId 与预留不一致/,
  );
});

test('摘要设备不受理审计原段预留', () => {
  const summaryRing = { raw: false, grid: 1, fetch: () => ({ ok: false }) };
  const reservation = planReservation(
    { id: 'o3', cardId: 'K' },
    {
      mode: 'fetch',
      purpose: 'audit',
      deviceId: 'S',
      span: [5, 8],
      runId: 'k1',
      tick: 1,
      rings: new Map([['S', summaryRing]]),
      streams,
      cards: new Map(),
    },
  );
  assert.equal(reservation.accepted, false);
  assert.equal(reservation.reason, 'device-has-summary-only');
});

test('现场重扫要求原件在出口（onTape）', () => {
  const cards = new Map([['K', { cardId: 'K', location: 'machine' }]]);
  const rejected = planReservation(
    { id: 'o4', cardId: 'K' },
    { mode: 'rescan', purpose: 'audit', runId: 'k2', tick: 8, rings: new Map(), streams, cards },
  );
  assert.equal(rejected.accepted, false);
  assert.match(rejected.reason, /on-tape|现场/);
  cards.set('K', { cardId: 'K', location: 'exit' });
  const allowed = planReservation(
    { id: 'o5', cardId: 'K' },
    { mode: 'rescan', purpose: 'audit', runId: 'k2', tick: 8, rings: new Map(), streams, cards },
  );
  assert.equal(allowed.accepted, true);
});
