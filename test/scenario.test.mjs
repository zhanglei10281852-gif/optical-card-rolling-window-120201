import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runScenario } from '../src/scenario.mjs';

const caseData = JSON.parse(await readFile(new URL('../inputs/case.json', import.meta.url), 'utf8'));

function build() {
  return runScenario(caseData).report();
}

test('两段必见：两个读头共同满足，中缝重叠被单独标记', () => {
  const report = build();
  const feed = report.feeds.find((item) => item.runId === 'k1');
  assert.equal(feed.coverage.allMustSeen, true);
  assert.equal(feed.coverage.allRawRetained, true);
  assert.ok(feed.coverage.seamOverlap, '中缝重复扫描应被诊断');
  // 中缝重叠不能冒充边端：两段的外端都确实被独立触及。
  for (const segment of feed.coverage.segments) {
    assert.equal(segment.outerEdgeReached, true);
  }
});

test('fetch 请求因回传结束前覆盖而冲突，readAck 不等于拿到数据', () => {
  const report = build();
  const request = report.inputs.request;
  assert.equal(request.ok, false);
  assert.equal(request.conflict, true);
  assert.equal(request.acknowledgement, 'readAck-only');
  assert.ok(request.threats.length > 0);
  assert.equal(request.finishAt, 12);
});

test('同槽位更晚进料（同一张卡重新入料）判陈旧', () => {
  const report = build();
  const control = report.controls.sameIndexLater;
  assert.equal(control.accepted, false);
  assert.equal(control.reason, 'stale-run');
  assert.equal(control.occupyingRun, 'k1');
});

test('别的进料/卡的跨度不能用于本次预留', () => {
  const report = build();
  assert.equal(report.controls.anotherSpan.accepted, false);
});

test('原件在出口时可现场重扫，否则拒绝', () => {
  const report = build();
  const rescan = report.controls.alternateRescan;
  assert.equal(rescan.onTape, true);
  assert.equal(rescan.allowed, true);
});

test('尾片同刻推进时在回传结束前被覆盖，不能记为保留', () => {
  const report = build();
  const tail = report.controls.liveTail;
  assert.equal(tail.retained, false);
  assert.ok(tail.overwriteAt <= tail.arrivalTick);
});

test('仅分类用途摘要即可满足', () => {
  const report = build();
  const result = report.controls.classifyOnly.results[0];
  assert.equal(result.satisfied, true);
  assert.equal(result.reason, 'summary-sufficient');
});

test('尾片覆写时刻控制断言与案例声明一致', () => {
  const report = build();
  const expiry = report.controls.tailExpiry;
  assert.equal(expiry.statedOverwrite, 11);
  assert.equal(expiry.matchesStated, true);
  assert.equal(expiry.addedByNextFeed, true);
});

test('审计用途要求尾段原段，摘要-only 不满足', () => {
  const report = build();
  const ask = report.inputs.ask;
  assert.equal(ask.rawRequired, true);
  // 案例中 R 实际持有 [0,8) 原段，因此审计在“能取到”的前提下可满足。
  assert.equal(ask.satisfiable, true);
});

test('交接预览给出剩余可核查原段，且 report 为只读不改变现场', () => {
  const engine = runScenario(caseData);
  const report = engine.report();
  assert.equal(report.inputs.handover.ok, true);
  assert.ok(report.inputs.handover.wouldIssue.remainingRaw.length >= 1);
  // 再次报告状态不变（没有副作用）。
  assert.equal(engine.cards.get('K').location, 'exit');
});

test('执行交接后凭证可查询、状态落为 handed-over', () => {
  const engine = runScenario(caseData);
  const voucher = engine.executeHandover({
    cardId: 'K',
    runId: 'k1',
    tick: 12,
    receiver: 'team-B',
    project: 'proj-A',
  });
  assert.equal(engine.cards.get('K').location, 'handed-over');
  const found = engine.ledger.findVouchers({ project: 'proj-A' });
  assert.equal(found[0].id, voucher.id);
  assert.equal(engine.ledger.verify(voucher), true);
});

test('环形缓存回绕：capacity 与槽位快照符合设备声明', () => {
  const report = build();
  const L = report.ringStates.find((item) => item.deviceId === 'L');
  const R = report.ringStates.find((item) => item.deviceId === 'R');
  assert.equal(L.capacity, 4);
  assert.equal(R.capacity, 4);
  assert.equal(L.slots.length, 4);
  // 摘要设备没有环形槽位。
  const S = report.ringStates.find((item) => item.deviceId === 'S');
  assert.equal(S.raw, false);
  assert.deepEqual(S.slots, []);
});
