// 应用服务层：面向用例的操作入口，组合设备适配器、规划器、覆盖判定与台账。
// 所有写操作都会落 Store（可持久化），并返回结构化结果。

import { DeviceAdapter } from './device-adapter.mjs';
import { feedGeometry } from './geometry.mjs';
import { analyzeCoverage, evaluatePurpose } from './coverage.mjs';
import {
  assessFetch,
  planReservation,
  confirmRetention,
  RESERVATION_STATES,
} from './planner.mjs';
import { fingerprint } from './ring-buffer.mjs';

export class App {
  constructor(store, { streams } = {}) {
    this.store = store;
    this.adapter = new DeviceAdapter(store);
    // streams 描述未来进料调度（cursorSchedule/nextFeed/readTakes）。
    this.streams = streams ?? {
      nextFeed: null,
      readTakes: 0,
      cursorSchedule: [],
    };
  }

  setStreams(streams) {
    this.streams = { ...this.streams, ...streams };
  }

  registerDevice(spec) {
    return this.adapter.register(spec);
  }

  registerCard(card) {
    this.store.registerCard(card);
    return this.store.cards.get(card.cardId);
  }

  // 一次送卡：记录进料方向与卡位参考，返回几何换算器。
  feed({ cardId, runId, direction, reference = 0, tick }) {
    const session = {
      runId,
      cardId,
      direction,
      reference,
      tick,
      scans: [],
    };
    this.store.recordFeed(session);
    return { ...session, geometry: feedGeometry({ reference, direction }) };
  }

  onTape(cardId, runId, tick) {
    this.store.markOnTape(cardId, runId, tick);
    return this.store.cards.get(cardId);
  }

  pushRaw(event) {
    const block = this.adapter.pushRaw(event);
    const feed = this.store.feeds.get(event.runId);
    if (feed) {
      feed.scans.push({
        deviceId: event.deviceId,
        span: event.span,
        raw: true,
        runId: event.runId,
        digest: block.digest,
      });
      this.store.persist();
    }
    return block;
  }

  pushSummary(event) {
    const summary = this.adapter.pushSummary(event);
    const feed = this.store.feeds.get(event.runId);
    if (feed) {
      feed.scans.push({
        deviceId: event.deviceId,
        span: event.span,
        raw: false,
        runId: event.runId,
        digest: summary.digest,
      });
      this.store.persist();
    }
    return summary;
  }

  // 评估一次进料对某张卡的覆盖情况与用途满足度。
  evaluate({ runId, rawRequired = false }) {
    const feed = this.requireFeed(runId);
    const card = this.store.cards.get(feed.cardId);
    const geometry = feedGeometry({ reference: feed.reference, direction: feed.direction });
    const coverage = analyzeCoverage(card, feed.scans, geometry);
    return {
      runId,
      cardId: feed.cardId,
      coverage,
      purpose: evaluatePurpose(coverage, { rawRequired }),
    };
  }

  // 缓存取回的可行性评估（含覆盖竞争），不实际改动状态。
  assessFetchRequest({ deviceId, runId, span, tick }) {
    const ring = this.adapter.requireRing(deviceId);
    return assessFetch(ring, { deviceId, span, runId, tick }, this.streams);
  }

  // 受理一张预留单（缓存取回或现场重扫）。
  reserve(order, options) {
    const reservation = planReservation(order, {
      ...options,
      rings: this.store.rings,
      streams: this.streams,
      cards: this.store.cards,
    });
    const id = 'rv-' + this.store.nextSeq() + '-' + order.cardId;
    const stored = { id, ...reservation };
    if (reservation.accepted) this.store.reservations.set(id, stored);
    this.store.appendTrace({ type: 'reservation', id, accepted: reservation.accepted, reason: reservation.reason });
    this.store.persist();
    return stored;
  }

  // 收到实际片（chunkArrived）+ 确认后，把预留升级为已保留。
  confirmReservation(id, { deviceId, runId, span, raw, tick }) {
    const reservation = this.store.reservations.get(id);
    if (!reservation) throw new Error('未知预留 ' + id);
    const digest = fingerprint({ deviceId, runId, span, kind: 'chunk-confirm' });
    const retained = confirmRetention(reservation, { deviceId, runId, span, raw, digest, tick });
    this.store.reservations.set(id, retained);
    this.store.appendTrace({ type: 'retention-confirmed', id, runId, digest, tick });
    this.store.persist();
    return retained;
  }

  // 取消/作废一张预留（例如重扫不再需要，或已确认无法保留）。
  cancelReservation(id, { reason = 'cancelled' } = {}) {
    const reservation = this.store.reservations.get(id);
    if (!reservation) throw new Error('未知预留 ' + id);
    if (reservation.state === RESERVATION_STATES.RETAINED) {
      throw new Error('已保留的预留不能取消，应走交接流程: ' + id);
    }
    const cancelled = { ...reservation, state: RESERVATION_STATES.REJECTED, cancelReason: reason };
    this.store.reservations.set(id, cancelled);
    this.store.appendTrace({ type: 'reservation-cancelled', id, reason });
    this.store.persist();
    return cancelled;
  }

  // 放行登记（原件离开本组前的内部动作）。
  release({ cardId, runId, tick, project, note }) {
    const entry = this.store.ledger.release({ cardId, runId, tick, project, note });
    this.store.persist();
    return entry;
  }

  // 现场重扫：校验原件在出口，登记台账并开出新进料。
  rescan({ cardId, oldRunId, newRunId, deviceId, direction, reference = 0, tick }) {
    const card = this.store.cards.get(cardId);
    if (!card || card.location !== 'exit') {
      throw new Error('原件不在出口且无现场确认，不能重扫 ' + cardId);
    }
    if (this.store.feeds.has(newRunId)) throw new Error('新 runId 已存在: ' + newRunId);
    const entry = this.store.ledger.rescan({ cardId, oldRunId, newRunId, deviceId, tick });
    this.feed({ cardId, runId: newRunId, direction, reference, tick });
    this.store.persist();
    return entry;
  }

  // 原件交接：开出凭证并把卡标记为已交接。
  handover({ cardId, runId, receiver, project, tick }) {
    const card = this.store.cards.get(cardId);
    if (!card) throw new Error('未知卡 ' + cardId);
    if (card.location !== 'exit') {
      throw new Error('卡 ' + cardId + ' 不在出口，无法交接');
    }
    const retainedEvidence = this.collectEvidence(runId);
    const remainingRaw = this.remainingRaw(runId);
    const voucher = this.store.ledger.handover({
      cardId,
      runId,
      receiver,
      project,
      tick,
      retainedEvidence,
      remainingRaw,
      reservations: [...this.store.reservations.values()],
    });
    card.location = 'handed-over';
    this.store.appendTrace({ type: 'handover', cardId, runId, voucherId: voucher.id, tick });
    this.store.persist();
    return voucher;
  }

  collectEvidence(runId) {
    const evidence = [];
    for (const ring of this.store.rings.values()) {
      for (const block of ring.blocksForRun(runId)) {
        evidence.push({
          deviceId: ring.deviceId,
          span: block.span,
          runId,
          digest: block.digest,
          raw: block.raw,
        });
      }
    }
    for (const summary of this.store.summaries.filter((item) => item.runId === runId)) {
      evidence.push({
        deviceId: summary.deviceId,
        span: summary.span,
        runId,
        digest: summary.digest,
        raw: false,
      });
    }
    return evidence;
  }

  remainingRaw(runId) {
    const result = [];
    for (const ring of this.store.rings.values()) {
      for (const block of ring.blocksForRun(runId)) {
        result.push({
          deviceId: ring.deviceId,
          span: block.span,
          digest: block.digest,
          cursor: block.cursor,
        });
      }
    }
    return result;
  }

  // 受理方/项目查询。
  queryVouchers(filter) {
    return this.store.ledger.findVouchers(filter);
  }

  verifyVoucher(voucherId) {
    const voucher = this.store.ledger.vouchers.get(voucherId);
    if (!voucher) throw new Error('未知凭证 ' + voucherId);
    return { voucherId, valid: this.store.ledger.verify(voucher) };
  }

  requireFeed(runId) {
    const feed = this.store.feeds.get(runId);
    if (!feed) throw new Error('未知进料 ' + runId);
    return feed;
  }

  reservationStates() {
    return RESERVATION_STATES;
  }
}
