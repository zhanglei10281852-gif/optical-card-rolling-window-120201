import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feedGeometry } from '../src/geometry.mjs';
import { analyzeCoverage, evaluatePurpose } from '../src/coverage.mjs';

const card = {
  cardId: 'K',
  span: [0, 8],
  must: [[0, 3], [5, 8]],
};
const geo = feedGeometry({ reference: 0, direction: 'forward' });

test('两段必须分别见到，缺一不可', () => {
  const onlyLeft = [{ deviceId: 'A', span: [0, 3], raw: true, runId: 'r' }];
  const report = analyzeCoverage(card, onlyLeft, geo);
  assert.equal(report.allMustSeen, false);
  assert.equal(report.segments[0].seen, true);
  assert.equal(report.segments[1].seen, false);
});

test('两个读头各覆盖一段可共同满足用途', () => {
  const scans = [
    { deviceId: 'L', span: [0, 3], raw: true, runId: 'r' },
    { deviceId: 'R', span: [5, 8], raw: true, runId: 'r' },
  ];
  const report = analyzeCoverage(card, scans, geo);
  assert.equal(report.allMustSeen, true);
  assert.deepEqual(report.segments[0].scannedBy, ['L']);
  assert.deepEqual(report.segments[1].scannedBy, ['R']);
});

test('中缝重复扫描不能当成边端已扫到', () => {
  // 两个读头都只压在中缝附近，谁也没触及左段左端 0 或右段右端 8。
  const scans = [
    { deviceId: 'L', span: [2, 6], raw: true, runId: 'r' },
    { deviceId: 'R', span: [3, 6], raw: true, runId: 'r' },
  ];
  const report = analyzeCoverage(card, scans, geo);
  assert.ok(report.seamOverlap, '应报告中缝重叠');
  assert.equal(report.segments[0].outerEdgeReached, false);
  assert.equal(report.segments[1].outerEdgeReached, false);
  assert.equal(report.allMustSeen, false);
});

test('摘要足以分类，但审计复查拐点要求原段', () => {
  const scans = [
    { deviceId: 'L', span: [0, 3], raw: true, runId: 'r' },
    { deviceId: 'S', span: [5, 8], raw: false, runId: 'r' },
  ];
  const report = analyzeCoverage(card, scans, geo);
  assert.equal(report.allMustSeen, true);
  assert.equal(report.segments[1].summaryOnly, true);
  assert.equal(evaluatePurpose(report, { rawRequired: false }).satisfied, true);
  const audit = evaluatePurpose(report, { rawRequired: true });
  assert.equal(audit.satisfied, false);
  assert.equal(audit.reason, 'raw-required-but-summary-only');
});

test('原段完整覆盖时审计通过', () => {
  const scans = [
    { deviceId: 'R', span: [0, 8], raw: true, runId: 'r' },
  ];
  const report = analyzeCoverage(card, scans, geo);
  assert.equal(evaluatePurpose(report, { rawRequired: true }).satisfied, true);
});

test('反向进料时跨度正确换算后再判覆盖', () => {
  const reverseGeo = feedGeometry({ reference: 8, direction: 'reverse' });
  // 设备 [5,8) 反向映射到卡 [0,3)。
  const scans = [
    { deviceId: 'R', span: [5, 8], raw: true, runId: 'r' },
    { deviceId: 'L', span: [0, 3], raw: true, runId: 'r' },
  ];
  const report = analyzeCoverage(card, scans, reverseGeo);
  assert.equal(report.allMustSeen, true);
  assert.deepEqual(report.segments[0].scannedBy, ['R']);
});
