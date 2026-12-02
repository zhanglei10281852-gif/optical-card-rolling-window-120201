import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { startServer } from '../src/http-server.mjs';

async function call(port, method, path, body) {
  const res = await fetch(`http://localhost:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

test('HTTP 端到端：登记设备/卡、进料扫描、评估、预留、交接、凭证校验', async () => {
  const { server, port, app } = await startServer({
    storeFile: null,
    streams: { nextFeed: 10, readTakes: 2, cursorSchedule: [[8, 0], [9, 1], [10, 2], [11, 3]] },
  });
  app.setStreams({ nextFeed: 10, readTakes: 2, cursorSchedule: [[8, 0], [9, 1], [10, 2], [11, 3]] });
  try {
    assert.equal((await call(port, 'POST', '/devices', { deviceId: 'R', capacity: 4, raw: true })).status, 200);
    assert.equal((await call(port, 'POST', '/devices', { deviceId: 'S', raw: false })).status, 200);
    await call(port, 'POST', '/cards', { cardId: 'K', span: [0, 8], must: [[0, 3], [5, 8]] });
    await call(port, 'POST', '/feeds', { cardId: 'K', runId: 'k1', direction: 'forward', reference: 0, tick: 0 });
    await call(port, 'POST', '/scans/raw', { deviceId: 'R', runId: 'k1', span: [0, 8], tick: 5 });
    await call(port, 'POST', '/scans/summary', { deviceId: 'S', runId: 'k1', span: [5, 8], tick: 6 });
    await call(port, 'POST', '/feeds/k1/on-tape', { cardId: 'K', tick: 6 });

    const evaluation = await call(port, 'GET', '/feeds/k1/evaluate?rawRequired=true');
    assert.equal(evaluation.json.purpose.satisfied, true);

    const reservation = await call(port, 'POST', '/reservations', {
      order: { id: 'o1', cardId: 'K' },
      options: { mode: 'fetch', purpose: 'audit', deviceId: 'R', span: [0, 1], runId: 'k1', tick: 5 },
    });
    assert.equal(reservation.json.accepted, true);

    const confirmed = await call(port, 'POST', `/reservations/${reservation.json.id}/confirm`, {
      deviceId: 'R', runId: 'k1', span: [0, 1], raw: true, tick: 7,
    });
    assert.equal(confirmed.json.state, 'retained');

    const handover = await call(port, 'POST', '/handovers', {
      cardId: 'K', runId: 'k1', receiver: 'team-B', project: 'proj-A', tick: 12,
    });
    assert.ok(handover.json.id);

    const vouchers = await call(port, 'GET', '/vouchers?project=proj-A');
    assert.equal(vouchers.json.length, 1);

    const verification = await call(port, 'POST', `/vouchers/${handover.json.id}/verify`);
    assert.equal(verification.json.valid, true);

    const missing = await call(port, 'GET', '/does-not-exist');
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HTTP 取回评估返回覆盖冲突', async () => {
  const { server, port } = await startServer({
    storeFile: null,
    streams: { nextFeed: 10, readTakes: 2, cursorSchedule: [[7, 3], [8, 0], [9, 1], [10, 2], [11, 3]] },
  });
  try {
    await call(port, 'POST', '/devices', { deviceId: 'R', capacity: 4, raw: true });
    await call(port, 'POST', '/cards', { cardId: 'K', span: [0, 8], must: [[0, 3], [5, 8]] });
    await call(port, 'POST', '/feeds', { cardId: 'K', runId: 'k1', direction: 'forward', tick: 0 });
    await call(port, 'POST', '/scans/raw', { deviceId: 'R', runId: 'k1', span: [0, 8], tick: 5 });
    const assessment = await call(port, 'POST', '/fetch/assess', {
      deviceId: 'R', runId: 'k1', span: [1, 9], tick: 10,
    });
    assert.equal(assessment.json.conflict, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
