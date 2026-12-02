// 设备适配器：把外部设备（含本地登记的模拟设备）的扫描事件归一化后
// 送入环形缓存。不同栅宽（grid）和缓存规则（capacity/raw）在登记时声明，
// 适配器本身不缓存业务状态，状态都落在 RingBuffer 与 Store 中。

import { RingBuffer, fingerprint } from './ring-buffer.mjs';

export class DeviceAdapter {
  constructor(store) {
    this.store = store;
  }

  // 登记一台设备（可用于本地模拟设备）。
  register({ deviceId, capacity, raw, grid = 1, description = '' }) {
    if (this.store.devices.has(deviceId)) {
      throw new Error('设备已登记: ' + deviceId);
    }
    const spec = {
      deviceId,
      capacity: raw ? capacity : null,
      raw: Boolean(raw),
      grid,
      description,
      registeredAt: this.store.clock(),
    };
    this.store.devices.set(deviceId, spec);
    if (raw) {
      this.store.rings.set(
        deviceId,
        new RingBuffer(deviceId, { capacity, raw: true, grid }),
      );
    }
    this.store.persist();
    return spec;
  }

  list() {
    return [...this.store.devices.values()];
  }

  // 设备上报一次读头扫描（原段）。
  pushRaw({ deviceId, runId, span, payload = {}, tick }) {
    const ring = this.requireRing(deviceId);
    const { block, overwrote } = ring.write({
      cursor: span[0],
      span,
      runId,
      payload,
      raw: true,
      tick,
    });
    this.store.appendTrace({
      type: 'raw',
      deviceId,
      runId,
      span,
      tick,
      slot: block.index,
      digest: block.digest,
      overwrote: overwrote ? { runId: overwrote.runId, cursor: overwrote.cursor } : null,
    });
    this.store.persist();
    return block;
  }

  // 设备上报一条部分条纹摘要（无原片）。
  pushSummary({ deviceId, runId, span, features = {}, tick }) {
    const spec = this.store.devices.get(deviceId);
    if (!spec) throw new Error('未知设备 ' + deviceId);
    if (spec.raw) {
      throw new Error('设备 ' + deviceId + ' 是原段设备，应使用 pushRaw');
    }
    const digest = fingerprint({ deviceId, runId, span, features, kind: 'summary' });
    const summary = { deviceId, runId, span, features, digest, tick };
    this.store.summaries.push(summary);
    this.store.appendTrace({ type: 'summary', deviceId, runId, span, tick, digest });
    this.store.persist();
    return summary;
  }

  requireRing(deviceId) {
    const ring = this.store.rings.get(deviceId);
    if (!ring) throw new Error('设备 ' + deviceId + ' 未登记为原段设备');
    return ring;
  }

  // 从设备取回跨度（不改变缓存）。
  fetch({ deviceId, runId, span }) {
    return this.requireRing(deviceId).fetch(span, runId);
  }
}
