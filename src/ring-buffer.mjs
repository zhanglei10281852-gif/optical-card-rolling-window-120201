// 环形缓存：块索引取模，cursor 保留绝对步位。
//
// 一个块是一次读头扫描写入的变长来源跨度 [lo, hi)（左闭右开），
// 它落在槽位 lo mod capacity 上。槽位被再次写入即代表旧块被覆盖。
//
// 取回（fetch）一个跨度时，逐栅格位置验证：
//   每个单位位置都必须被某个“仍活着”的本 run 块覆盖。
//   块是否活着不能只看槽位里名义上有数据，还要确认它属于本次进料，
//   且所在槽位没有被更晚的写入重新占用（runId / cursor 双重核对）。
//
// 重新入料即使是同一张卡也使用新 runId，因此同槽位的旧块一律判陈旧。

import { createHash } from 'node:crypto';
import { interval } from './interval.mjs';

export function fingerprint(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export class RingBuffer {
  constructor(deviceId, { capacity, raw, grid = 1 } = {}) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error('设备 ' + deviceId + ' 的缓存容量必须是正整数');
    }
    this.deviceId = deviceId;
    this.capacity = capacity;
    this.raw = Boolean(raw);
    this.grid = grid; // 栅宽：一个栅格位置代表的步长
    this.slots = new Array(capacity).fill(null);
  }

  // 绝对步位 -> 环形槽位索引（回绕）。
  slotIndex(cursor) {
    return Math.floor(cursor / this.grid) % this.capacity;
  }

  // 写入一个变长块，返回新块与被覆盖的旧块。
  write({ cursor, span, runId, payload, raw = this.raw, tick = null }) {
    const index = this.slotIndex(cursor);
    const previous = this.slots[index];
    const block = {
      deviceId: this.deviceId,
      index,
      cursor,
      runId,
      span: interval(span[0], span[1]),
      raw,
      digest: fingerprint({ deviceId: this.deviceId, runId, cursor, span, payload }),
      writtenAt: tick,
      payload: raw ? structuredClone(payload) : null,
    };
    this.slots[index] = block;
    return { block, overwrote: previous ?? null };
  }

  // 直接按写入步位取块，并核对 runId 与 cursor（陈旧块判定）。
  readAt(cursor, runId) {
    const block = this.slots[this.slotIndex(cursor)];
    if (!block) return { ok: false, reason: 'empty', block: null };
    if (block.runId !== runId) return { ok: false, reason: 'stale-run', block };
    if (block.cursor !== cursor) return { ok: false, reason: 'stale-cursor', block };
    return { ok: true, reason: null, block };
  }

  // 某单位位置当前被哪个“活着”的块覆盖。
  // 活块判定：
  //   1) 块的跨度确实覆盖该位置且 runId 匹配；
  //   2) 该位置归属的槽位没有被更晚写入（其它 run）重新占用。
  //      一旦位置所在槽位被新进料顶掉，旧 run 在这个位置上的覆盖即失效，
  //      即使旧块本身还留在别的槽位、跨度名义上仍盖住该位置。
  coveringBlock(position, runId) {
    const ownerSlot = this.slotIndex(position);
    const owner = this.slots[ownerSlot];
    if (owner && owner.runId !== runId) return null; // 槽位已被别的 run 占用
    for (const block of this.slots) {
      if (!block || block.runId !== runId) continue;
      if (block.span[0] <= position && position < block.span[1]) {
        // 再次确认该块仍是其槽位的当前占用者（未被更晚写入顶掉）。
        if (this.slots[block.index] === block) return block;
      }
    }
    return null;
  }

  // 取回跨度：跨度内每个栅格位置都要有本 run 的活块覆盖（readRequiresSpan）。
  fetch(span, runId) {
    const need = interval(span[0], span[1]);
    const blocks = [];
    const problems = [];
    const seen = new Set();
    for (let position = need[0]; position < need[1]; position += this.grid) {
      const block = this.coveringBlock(position, runId);
      if (!block) {
        problems.push({ position, reason: 'not-covered' });
        continue;
      }
      if (!seen.has(block.digest)) {
        seen.add(block.digest);
        blocks.push(block);
      }
    }
    return { ok: problems.length === 0, blocks, problems, complete: problems.length === 0 };
  }

  // 当前名义上仍在缓存、且属于指定进料的活块。
  blocksForRun(runId) {
    return this.slots.filter((block) => block && block.runId === runId);
  }

  snapshot() {
    return this.slots.map((block) =>
      block
        ? {
            index: block.index,
            cursor: block.cursor,
            runId: block.runId,
            span: block.span,
            raw: block.raw,
            digest: block.digest,
            writtenAt: block.writtenAt,
          }
        : null);
  }
}
