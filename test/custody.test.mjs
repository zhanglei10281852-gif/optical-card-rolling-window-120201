import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { App } from '../src/app.mjs';
import { CustodyLedger } from '../src/custody.mjs';
import { RESERVATION_STATES } from '../src/planner.mjs';

const streams = {
  nextFeed: 10,
  readTakes: 2,
  cursorSchedule: [[7, 3], [8, 0], [9, 1], [10, 2], [11, 3]],
};

async function buildApp(store) {
  const app = new App(store, { streams });
  app.registerDevice({ deviceId: 'L', capacity: 4, raw: true });
  app.registerDevice({ deviceId: 'R', capacity: 4, raw: true });
  app.registerDevice({ deviceId: 'S', raw: false });
  app.registerCard({ cardId: 'K', span: [0, 8], must: [[0, 3], [5, 8]] });
  app.feed({ cardId: 'K', runId: 'k1', direction: 'forward', reference: 0, tick: 0 });
  app.pushRaw({ deviceId: 'L', runId: 'k1', span: [3, 7], tick: 3 });
  app.pushSummary({ deviceId: 'S', runId: 'k1', span: [5, 8], tick: 4 });
  app.pushRaw({ deviceId: 'R', runId: 'k1', span: [0, 8], tick: 5 });
  app.onTape('K', 'k1', 4);
  return app;
}

test('完整交领链路：预留-确认-放行-交接-凭证查询', async () => {
  const app = await buildApp(new Store());
  const reservation = app.reserve(
    { id: 'order-1', cardId: 'K' },
    { mode: 'fetch', purpose: 'audit', deviceId: 'R', span: [0, 1], runId: 'k1', tick: 5 },
  );
  assert.equal(reservation.state, RESERVATION_STATES.PLANNED);
  const retained = app.confirmReservation(reservation.id, {
    deviceId: 'R',
    runId: 'k1',
    span: [0, 1],
    raw: true,
    tick: 7,
  });
  assert.equal(retained.state, RESERVATION_STATES.RETAINED);

  app.release({ cardId: 'K', runId: 'k1', tick: 11, project: 'proj-A' });
  const voucher = app.handover({
    cardId: 'K',
    runId: 'k1',
    receiver: 'team-B',
    project: 'proj-A',
    tick: 12,
  });
  assert.ok(voucher.id);
  // 证据包含两个原段设备的块和一条摘要。
  assert.equal(voucher.evidence.length, 3);
  assert.ok(voucher.remainingRaw.length >= 1);
  assert.equal(app.verifyVoucher(voucher.id).valid, true);

  const found = app.queryVouchers({ project: 'proj-A' });
  assert.equal(found.length, 1);
  assert.equal(found[0].receiver, 'team-B');

  // 交接后原件不得重送：重扫被拒绝。
  assert.throws(() =>
    app.rescan({ cardId: 'K', oldRunId: 'k1', newRunId: 'k2', deviceId: 'R', tick: 13 }),
  /不在出口/);
});

test('未兑现的预留会阻止交接', async () => {
  const app = await buildApp(new Store());
  app.reserve(
    { id: 'order-2', cardId: 'K' },
    { mode: 'rescan', purpose: 'audit', runId: 'k2', tick: 8 },
  );
  assert.throws(
    () => app.handover({ cardId: 'K', runId: 'k1', receiver: 't', project: 'p', tick: 12 }),
    /未取得实际片/,
  );
});

test('现场重扫产生新进料且登记台账', async () => {
  const app = await buildApp(new Store());
  const entry = app.rescan({
    cardId: 'K',
    oldRunId: 'k1',
    newRunId: 'k2',
    deviceId: 'R',
    direction: 'reverse',
    tick: 8,
  });
  assert.equal(entry.type, 'rescan');
  assert.ok(app.store.feeds.has('k2'));
  assert.equal(app.store.feeds.get('k2').direction, 'reverse');
});

test('状态可持久化并从磁盘恢复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'custody-store-'));
  try {
    const file = join(dir, 'state.json');
    const store = await Store.load(file);
    const app = await buildApp(store);
    app.handover({ cardId: 'K', runId: 'k1', receiver: 'team-B', project: 'proj-A', tick: 12 });
    await store.persist();
    const onDisk = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(onDisk.ledger.vouchers.length, 1);

    const restored = await Store.load(file);
    const restoredApp = new App(restored, { streams });
    const vouchers = restoredApp.queryVouchers({ project: 'proj-A' });
    assert.equal(vouchers.length, 1);
    // 环形缓存块指纹可恢复。
    assert.ok(restored.rings.get('R').blocksForRun('k1').length >= 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('凭证被篡改后校验失败', () => {
  const ledger = new CustodyLedger();
  const voucher = ledger.handover({
    cardId: 'K',
    runId: 'k1',
    receiver: 't',
    project: 'p',
    tick: 1,
    retainedEvidence: [{ digest: 'a' }],
    remainingRaw: [],
  });
  assert.equal(ledger.verify(voucher), true);
  voucher.receiver = 'attacker';
  assert.equal(ledger.verify(voucher), false);
});
