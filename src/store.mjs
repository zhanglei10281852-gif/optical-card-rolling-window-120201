// 持久化存储：把设备登记、卡、进料、预留和交领台账落到一个 JSON 文件。
// 环形缓存块内容可重建，这里同时保存快照，保证重启后状态可复查。

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { RingBuffer } from './ring-buffer.mjs';
import { CustodyLedger } from './custody.mjs';

export class Store {
  constructor({ file = null, now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.devices = new Map();
    this.rings = new Map();
    this.cards = new Map();
    this.feeds = new Map();
    this.summaries = [];
    this.reservations = new Map();
    this.ledger = new CustodyLedger();
    this.trace = [];
    this.seq = 0;
  }

  clock() {
    return this.now();
  }

  nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  appendTrace(entry) {
    this.trace.push({ seq: this.nextSeq(), at: this.clock(), ...entry });
  }

  registerCard(card) {
    if (this.cards.has(card.cardId)) throw new Error('卡已登记: ' + card.cardId);
    this.cards.set(card.cardId, { location: 'upstream', runs: [], ...card });
    this.persist();
  }

  recordFeed(feed) {
    if (this.feeds.has(feed.runId)) throw new Error('runId 重复: ' + feed.runId);
    this.feeds.set(feed.runId, feed);
    const card = this.cards.get(feed.cardId);
    if (card) {
      card.location = 'machine';
      card.runs.push(feed.runId);
    }
    this.appendTrace({ type: 'feed', ...feed });
    this.persist();
  }

  markOnTape(cardId, runId, tick) {
    const card = this.cards.get(cardId);
    if (!card) throw new Error('未知卡 ' + cardId);
    card.location = 'exit';
    card.exitRun = runId;
    card.onTapeSince = tick;
    this.appendTrace({ type: 'onTape', cardId, runId, tick });
    this.persist();
  }

  async persist() {
    if (!this.file) return;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(this.toJSON(), null, 2));
  }

  toJSON() {
    return {
      devices: [...this.devices.values()],
      rings: [...this.rings.values()].map((ring) => ({
        deviceId: ring.deviceId,
        capacity: ring.capacity,
        raw: ring.raw,
        grid: ring.grid,
        slots: ring.snapshot(),
      })),
      cards: [...this.cards.values()],
      feeds: [...this.feeds.values()],
      summaries: this.summaries,
      reservations: [...this.reservations.values()],
      ledger: this.ledger.toJSON(),
      trace: this.trace,
      seq: this.seq,
    };
  }

  static async fromJSON(data, opts) {
    const store = new Store(opts);
    for (const device of data.devices ?? []) {
      store.devices.set(device.deviceId, device);
    }
    for (const ringData of data.rings ?? []) {
      const ring = new RingBuffer(ringData.deviceId, {
        capacity: ringData.capacity,
        raw: ringData.raw,
        grid: ringData.grid,
      });
      // 用快照重建槽位（块的 payload 不持久化，仅保留指纹与跨度）。
      ringData.slots.forEach((slot, index) => {
        if (!slot) return;
        ring.slots[index] = { ...slot, payload: null };
      });
      store.rings.set(ringData.deviceId, ring);
    }
    for (const card of data.cards ?? []) store.cards.set(card.cardId, card);
    for (const feed of data.feeds ?? []) store.feeds.set(feed.runId, feed);
    store.summaries = data.summaries ?? [];
    for (const reservation of data.reservations ?? []) {
      store.reservations.set(reservation.id, reservation);
    }
    store.ledger = CustodyLedger.fromJSON(data.ledger ?? { events: [], vouchers: [] });
    store.trace = data.trace ?? [];
    store.seq = data.seq ?? 0;
    return store;
  }

  static async load(file, opts = {}) {
    if (!file) return new Store({ ...opts, file });
    let data;
    try {
      data = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return new Store({ ...opts, file });
      throw error;
    }
    return Store.fromJSON(data, { ...opts, file });
  }
}
