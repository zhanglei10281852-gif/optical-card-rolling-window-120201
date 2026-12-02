// 半开区间 [lo, hi) 工具：position 的单位是虚拟栅格。
// 所有 source span 一律按左闭右开处理（rawCoverage.type = "half-open"）。

export function interval(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    throw new Error('区间端点必须是有限数: [' + lo + ', ' + hi + ')');
  }
  if (hi < lo) throw new Error('区间上界不得小于下界: [' + lo + ', ' + hi + ')');
  return [lo, hi];
}

export function isEmpty([lo, hi]) {
  return hi <= lo;
}

export function lengthOf([lo, hi]) {
  return hi - lo;
}

// outer 是否完整包含 inner（左闭右开）。
export function contains(outer, inner) {
  return outer[0] <= inner[0] && inner[1] <= outer[1];
}

export function intersects(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}

export function intersection(a, b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return hi > lo ? [lo, hi] : null;
}

// 合并相交或相邻的区间，返回互不相交、按起点排序的区间列表。
export function merge(spans) {
  const sorted = spans
    .filter((span) => span && !isEmpty(span))
    .map((span) => [span[0], span[1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }
  return merged;
}

// 期望区间是否被一组已覆盖区间的并集完整覆盖。
export function fullyCovered(expected, coveredSpans) {
  const merged = merge(coveredSpans);
  let cursor = expected[0];
  for (const span of merged) {
    if (span[1] <= cursor) continue;
    if (span[0] > cursor) return false; // 出现缺口
    cursor = Math.max(cursor, span[1]);
    if (cursor >= expected[1]) return true;
  }
  return cursor >= expected[1];
}

// 返回 expected 中尚未被覆盖的缺口区间。
export function uncoveredGaps(expected, coveredSpans) {
  const merged = merge(coveredSpans);
  const gaps = [];
  let cursor = expected[0];
  for (const span of merged) {
    if (span[1] <= cursor) continue;
    if (span[0] > cursor) gaps.push([cursor, Math.min(span[0], expected[1])]);
    cursor = Math.max(cursor, span[1]);
    if (cursor >= expected[1]) return gaps;
  }
  if (cursor < expected[1]) gaps.push([cursor, expected[1]]);
  return gaps;
}

export function equalSpan(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1];
}
