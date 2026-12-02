import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  contains,
  fullyCovered,
  merge,
  uncoveredGaps,
  intersects,
} from '../src/interval.mjs';
import { deviceSpanToCard, cardSpanToDevice, feedGeometry } from '../src/geometry.mjs';

test('半开区间：相邻区间合并但不越界', () => {
  assert.deepEqual(merge([[0, 3], [3, 5]]), [[0, 5]]);
  assert.deepEqual(merge([[0, 2], [3, 5]]), [[0, 2], [3, 5]]);
});

test('完整覆盖与缺口判定', () => {
  assert.equal(fullyCovered([0, 8], [[0, 4], [4, 8]]), true);
  assert.equal(fullyCovered([0, 8], [[0, 4], [5, 8]]), false);
  assert.deepEqual(uncoveredGaps([0, 8], [[0, 4], [5, 8]]), [[4, 5]]);
  assert.equal(contains([0, 8], [1, 7]), true);
  assert.equal(contains([0, 8], [1, 9]), false);
});

test('相交采用左闭右开：端点相接不算相交', () => {
  assert.equal(intersects([0, 3], [3, 5]), false);
  assert.equal(intersects([0, 3], [2, 5]), true);
});

test('正向进料：设备跨度与卡跨度数值一致', () => {
  assert.deepEqual(deviceSpanToCard([3, 7], 0, 'forward'), [3, 7]);
  assert.deepEqual(cardSpanToDevice([3, 7], 0, 'forward'), [3, 7]);
});

test('反向进料：端点交换，结果仍左闭右开', () => {
  // 设备上先经过的点对应卡上更大的坐标。
  assert.deepEqual(deviceSpanToCard([0, 3], 0, 'reverse'), [-3, 0]);
  assert.deepEqual(deviceSpanToCard([3, 7], 8, 'reverse'), [1, 5]);
  // 往返换算保持不变。
  const back = cardSpanToDevice(deviceSpanToCard([3, 7], 8, 'reverse'), 8, 'reverse');
  assert.deepEqual(back, [3, 7]);
});

test('带卡位参考的几何换算', () => {
  const geo = feedGeometry({ reference: 10, direction: 'forward' });
  assert.deepEqual(geo.toCard([10, 13]), [0, 3]);
  assert.deepEqual(geo.toDevice([0, 3]), [10, 13]);
  const rev = feedGeometry({ reference: 10, direction: 'reverse' });
  assert.deepEqual(rev.toCard([7, 10]), [0, 3]);
});

test('未知进料方向被拒绝', () => {
  assert.throws(() => deviceSpanToCard([0, 1], 0, 'sideways'), /未知进料方向/);
});
