// 进料几何：把读头（设备）坐标系下的扫描跨度换算到卡坐标系。
//
// 卡坐标系：卡上印刷线条的固定坐标，与进料方向无关。
// 设备坐标系：读头看到的绝对步位（cursor），随进料推进单调增长。
// reference 是“卡位参考”：卡坐标 0 在本次进料中对齐到的设备步位。
// direction：
//   forward（正向）卡坐标随设备步位同向增长：x_card = x_dev - reference
//   reverse（反向/翻着进料）卡坐标随设备步位反向增长：x_card = reference - x_dev
//
// 因为区间左闭右开，反向时换算后的区间上下界要交换。

import { interval } from './interval.mjs';

export const DIRECTIONS = ['forward', 'reverse'];

export function assertDirection(direction) {
  if (!DIRECTIONS.includes(direction)) {
    throw new Error('未知进料方向 "' + direction + '"，仅支持 forward/reverse');
  }
}

// 设备坐标点 -> 卡坐标点。
export function devicePointToCard(point, reference, direction) {
  assertDirection(direction);
  return direction === 'forward' ? point - reference : reference - point;
}

// 设备跨度 [lo, hi) -> 卡跨度（仍为左闭右开）。
export function deviceSpanToCard([lo, hi], reference, direction) {
  assertDirection(direction);
  if (direction === 'forward') return interval(lo - reference, hi - reference);
  // 反向：设备上先经过的点对应卡上更大的坐标，因此交换端点。
  return interval(reference - hi, reference - lo);
}

// 卡跨度 -> 设备跨度，用于按卡段反查需要哪些块。
export function cardSpanToDevice([lo, hi], reference, direction) {
  assertDirection(direction);
  if (direction === 'forward') return interval(lo + reference, hi + reference);
  return interval(reference - hi, reference - lo);
}

// 一次进料的几何描述，便于反复换算。
export function feedGeometry({ reference = 0, direction = 'forward' } = {}) {
  assertDirection(direction);
  return {
    reference,
    direction,
    toCard: (span) => deviceSpanToCard(span, reference, direction),
    toDevice: (span) => cardSpanToDevice(span, reference, direction),
    pointToCard: (point) => devicePointToCard(point, reference, direction),
  };
}
