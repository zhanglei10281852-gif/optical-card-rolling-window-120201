// 取证交领台账：办理放行、现场重扫、原件交接，并开出可复查的凭证。
//
// 凭证（voucher）记录：
//   - 交接的是哪张卡、哪次进料（runId）
//   - 受理方与项目
//   - 已领实物的证据指纹（digest）及来源设备/跨度
//   - 剩余仍可核查的原段（交接后还留在环形缓存、且本 run 有效的块）
//
// 交接一旦完成，上一组不能再要求机器把原件重送一次；
// 还能做的只有在凭证注明的剩余原段上做缓存取证。

import { createHash } from 'node:crypto';
import { RESERVATION_STATES } from './planner.mjs';

export function voucherId(cardId, runId, receiver, tick) {
  return createHash('sha256')
    .update(JSON.stringify({ cardId, runId, receiver, tick }))
    .digest('hex')
    .slice(0, 16);
}

export class CustodyLedger {
  constructor() {
    this.events = [];      // 追加式交领事件
    this.vouchers = new Map();
    this.handovers = [];
  }

  record(event) {
    const entry = { seq: this.events.length + 1, ...event };
    this.events.push(entry);
    return entry;
  }

  // 放行：原件离开本组、交给下一组之前的内部放行登记。
  release({ cardId, runId, tick, project, note = '' }) {
    return this.record({
      type: 'release',
      cardId,
      runId,
      tick,
      project,
      note,
    });
  }

  // 现场重扫登记：必须基于一张已受理的重扫预留，并产生新的进料 runId。
  rescan({ cardId, oldRunId, newRunId, deviceId, tick, reservationId }) {
    return this.record({
      type: 'rescan',
      cardId,
      oldRunId,
      newRunId,
      deviceId,
      tick,
      reservationId,
    });
  }

  // 原件交接：把原件交给受理方，开出凭证。
  // retainedEvidence: 已确认保留的证据 [{ deviceId, span, runId, digest, raw }]
  // remainingRaw: 交接时刻仍可核查的原段（由场景/设备层计算后传入）
  handover({ cardId, runId, receiver, project, tick, retainedEvidence, remainingRaw, reservations = [] }) {
    const id = voucherId(cardId, runId, receiver, tick);
    if (this.vouchers.has(id)) {
      throw new Error('交接凭证已存在: ' + id);
    }
    const openReservations = reservations.filter(
      (item) => item.state === RESERVATION_STATES.PLANNED,
    );
    if (openReservations.length) {
      throw new Error('仍有未取得实际片的预留，不能交接: ' + openReservations.map((item) => item.id).join(', '));
    }
    const voucher = {
      id,
      type: 'handover',
      cardId,
      runId,
      receiver,
      project,
      tick,
      evidence: retainedEvidence.map((item) => ({ ...item })),
      remainingRaw: remainingRaw.map((item) => ({ ...item })),
      evidenceDigest: createHash('sha256')
        .update(JSON.stringify({ cardId, runId, receiver, project, retainedEvidence, remainingRaw }))
        .digest('hex'),
    };
    this.vouchers.set(id, voucher);
    this.handovers.push(voucher);
    this.record({ type: 'handover-recorded', voucherId: id, cardId, runId, receiver, tick });
    return voucher;
  }

  // 受理方/项目查询：已领实物凭证。
  findVouchers({ project, receiver, cardId } = {}) {
    return this.handovers.filter((voucher) => {
      if (project && voucher.project !== project) return false;
      if (receiver && voucher.receiver !== receiver) return false;
      if (cardId && voucher.cardId !== cardId) return false;
      return true;
    });
  }

  // 查询某张已交接卡剩余可核查的原段。
  remainingRawFor(cardId, runId) {
    const voucher = this.handovers.find(
      (item) => item.cardId === cardId && item.runId === runId,
    );
    return voucher ? voucher.remainingRaw : [];
  }

  verify(voucher) {
    const digest = createHash('sha256')
      .update(JSON.stringify({
        cardId: voucher.cardId,
        runId: voucher.runId,
        receiver: voucher.receiver,
        project: voucher.project,
        retainedEvidence: voucher.evidence,
        remainingRaw: voucher.remainingRaw,
      }))
      .digest('hex');
    return digest === voucher.evidenceDigest;
  }

  toJSON() {
    return {
      events: this.events,
      vouchers: [...this.vouchers.values()],
    };
  }

  static fromJSON(data) {
    const ledger = new CustodyLedger();
    ledger.events = data.events ?? [];
    for (const voucher of data.vouchers ?? []) {
      ledger.vouchers.set(voucher.id, voucher);
      ledger.handovers.push(voucher);
    }
    return ledger;
  }
}
