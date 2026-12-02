// 覆盖判定：一次进料中各读头的实际扫描跨度能否满足卡的用途。
//
// 规则：
//   - 卡有两段 must，必须分别“见到”（各自被完整覆盖），缺一不可。
//   - 两个读头各覆盖一段可以共同满足用途。
//   - 两边重复扫到中缝，不能当成边端已经扫到：只有真正覆盖到该段外端才算数。
//   - 摘要（summary）通常足以分类；要求复查拐点（turning points）的订单必须取到原段。

import { deviceSpanToCard } from './geometry.mjs';
import {
  fullyCovered,
  uncoveredGaps,
  contains as spanContains,
  intersects,
} from './interval.mjs';

// 把读头在设备坐标下的扫描跨度统一换算到卡坐标。
export function normalizeScans(scans, geometry) {
  return scans.map((scan) => ({
    deviceId: scan.deviceId,
    deviceSpan: scan.span,
    cardSpan: deviceSpanToCard(scan.span, geometry.reference, geometry.direction),
    raw: scan.raw !== false,
    runId: scan.runId,
  }));
}

// 判断单个必见段的边端（外端）是否被真正扫到。
// 中缝侧的重复扫描不算，必须有某个扫描跨度触及该段远离中缝的一端。
function outerEdgeReached(mustIndex, mustSpan, scans) {
  // must 按卡坐标排序后，第 0 段的外端是左端点，最后一段的外端是右端点。
  const edgePoint = mustIndex === 0 ? mustSpan[0] : mustSpan[1];
  return scans.some((scan) => {
    const [lo, hi] = scan.cardSpan;
    // 左外端需要扫描跨度达到该点（含），右外端同理；用包含/触及判定。
    return mustIndex === 0 ? lo <= edgePoint && hi > edgePoint : hi >= edgePoint && lo < edgePoint;
  });
}

// 计算一次进料对卡的覆盖情况。
// cardSpec: { span, must: [[..],[..]] }
// scans: 归一化前的读头扫描 [{ deviceId, span, raw, runId }]
export function analyzeCoverage(cardSpec, scans, geometry) {
  const normalized = normalizeScans(scans, geometry);
  const must = cardSpec.must.map(([lo, hi]) => [lo, hi]);
  const rawScans = normalized.filter((scan) => scan.raw);
  const summaryScans = normalized.filter((scan) => !scan.raw);

  const segments = must.map((mustSpan, index) => {
    const coveringScans = normalized.filter((scan) =>
      intersects(scan.cardSpan, mustSpan));
    const allCovered = fullyCovered(
      mustSpan,
      coveringScans.map((scan) => scan.cardSpan),
    );
    const rawCovered = fullyCovered(
      mustSpan,
      rawScans.filter((scan) => intersects(scan.cardSpan, mustSpan)).map((scan) => scan.cardSpan),
    );
    const outerEdge = outerEdgeReached(index, mustSpan, normalized);
    const gaps = uncoveredGaps(
      mustSpan,
      coveringScans.map((scan) => scan.cardSpan),
    );
    return {
      must: mustSpan,
      seen: allCovered && outerEdge,
      allCovered,
      rawCovered,
      outerEdgeReached: outerEdge,
      gaps,
      scannedBy: coveringScans.map((scan) => scan.deviceId),
      summaryOnly: allCovered && !rawCovered,
    };
  });

  // 中缝重复扫描诊断：两个读头的跨度在两段之间的区域重叠，
  // 但任一边端仍未触达——此时不能用中缝重叠冒充边端覆盖。
  const seamOverlap = detectSeamOverlap(normalized, must);

  return {
    segments,
    allMustSeen: segments.every((segment) => segment.seen),
    allRawRetained: segments.every((segment) => segment.rawCovered),
    anySummaryOnly: segments.some((segment) => segment.summaryOnly),
    seamOverlap,
    scans: normalized,
  };
}

// 检测读头之间在中缝区域的重复扫描，并提示其不能替代边端覆盖。
function detectSeamOverlap(scans, must) {
  if (must.length < 2) return null;
  const seam = [must[0][1], must[must.length - 1][0]];
  if (seam[1] <= seam[0]) return null;
  const overlaps = [];
  for (let i = 0; i < scans.length; i += 1) {
    for (let j = i + 1; j < scans.length; j += 1) {
      const lo = Math.max(scans[i].cardSpan[0], scans[j].cardSpan[0]);
      const hi = Math.min(scans[i].cardSpan[1], scans[j].cardSpan[1]);
      if (hi > lo && intersects([lo, hi], seam)) {
        overlaps.push({
          devices: [scans[i].deviceId, scans[j].deviceId],
          overlap: [lo, hi],
          seam,
        });
      }
    }
  }
  return overlaps.length ? overlaps : null;
}

// 订单用途判定：分类用途摘要即可；复查拐点必须确实持有覆盖原始段。
export function evaluatePurpose(coverage, { rawRequired = false } = {}) {
  if (!coverage.allMustSeen) {
    return {
      satisfied: false,
      reason: 'must-segment-missing',
      rawRequired,
      detail: coverage.segments
        .filter((segment) => !segment.seen)
        .map((segment) => ({ must: segment.must, gaps: segment.gaps, outerEdgeReached: segment.outerEdgeReached })),
    };
  }
  if (rawRequired && !coverage.allRawRetained) {
    return {
      satisfied: false,
      reason: 'raw-required-but-summary-only',
      rawRequired,
      detail: coverage.segments
        .filter((segment) => !segment.rawCovered)
        .map((segment) => segment.must),
    };
  }
  return {
    satisfied: true,
    reason: rawRequired ? 'raw-retained' : 'summary-sufficient',
    rawRequired,
  };
}

// 供场景层使用：给定卡跨度与设备块，确认是否有块完整覆盖该卡段对应的设备跨度。
export function blocksCoverCardSpan(cardSpan, deviceBlocks, geometry) {
  const deviceSpan = geometry.toDevice(cardSpan);
  return deviceBlocks.some((block) => spanContains(block.span, deviceSpan));
}
