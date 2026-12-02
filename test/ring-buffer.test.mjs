import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RingBuffer } from '../src/ring-buffer.mjs';

function makeRing(capacity = 4) {
  return new RingBuffer('D', { capacity, raw: true, grid: 1 });
}

test('槽位按绝对步位取模回绕', () => {
  const ring = makeRing(4);
  assert.equal(ring.slotIndex(0), 0);
  assert.equal(ring.slotIndex(3), 3);
  assert.equal(ring.slotIndex(4), 0);
  assert.equal(ring.slotIndex(7), 3);
});

test('变长块写入并按位置取回', () => {
  const ring = makeRing();
  ring.write({ cursor: 0, span: [0, 8], runId: 'k1', payload: { a: 1 } });
  const got = ring.fetch([1, 6], 'k1');
  assert.equal(got.ok, true);
  assert.equal(got.blocks.length, 1);
});

test('超出已覆盖跨度的取回失败并指出缺口位置', () => {
  const ring = makeRing();
  ring.write({ cursor: 0, span: [0, 8], runId: 'k1', payload: {} });
  const got = ring.fetch([1, 9], 'k1');
  assert.equal(got.ok, false);
  assert.deepEqual(got.problems.map((p) => p.position), [8]);
});

test('重新入料是新 runId：同槽位旧块判陈旧', () => {
  const ring = makeRing();
  ring.write({ cursor: 3, span: [3, 7], runId: 'k1', payload: {} });
  // 更晚进料在同一槽位（3 mod 4）写入新块。
  ring.write({ cursor: 3, span: [3, 6], runId: 'j1', payload: {} });
  const old = ring.readAt(3, 'k1');
  assert.equal(old.ok, false);
  assert.equal(old.reason, 'stale-run');
  const current = ring.readAt(3, 'j1');
  assert.equal(current.ok, true);
});

test('槽位被更晚写入顶掉后，旧 run 的覆盖取回失败', () => {
  const ring = makeRing();
  ring.write({ cursor: 0, span: [0, 8], runId: 'k1', payload: {} });
  // 槽位 2 被新进料占用，k1 在位置 2 的覆盖随之失效。
  ring.write({ cursor: 2, span: [2, 3], runId: 'j1', payload: {} });
  const got = ring.fetch([0, 8], 'k1');
  assert.equal(got.ok, false);
  assert.ok(got.problems.some((p) => p.position === 2));
});

test('写入返回被覆盖的旧块，便于审计追踪', () => {
  const ring = makeRing();
  const first = ring.write({ cursor: 1, span: [1, 2], runId: 'k1', payload: {} });
  assert.equal(first.overwrote, null);
  const second = ring.write({ cursor: 1, span: [1, 2], runId: 'k2', payload: {} });
  assert.equal(second.overwrote.runId, 'k1');
});

test('不同栅宽下的槽位换算', () => {
  const ring = new RingBuffer('W', { capacity: 4, raw: true, grid: 2 });
  assert.equal(ring.slotIndex(0), 0);
  assert.equal(ring.slotIndex(2), 1);
  assert.equal(ring.slotIndex(8), 0);
});

test('摘要内容不持久化 payload，仅保留指纹', () => {
  const ring = makeRing();
  const { block } = ring.write({
    cursor: 0,
    span: [0, 4],
    runId: 'k1',
    payload: { secret: true },
    raw: false,
  });
  assert.equal(block.raw, false);
  assert.equal(block.payload, null);
  assert.match(block.digest, /^[0-9a-f]{64}$/);
});
