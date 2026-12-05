// 记录员：触发可供授权同事试听的录音、查询交付依据、未取得的依据与可继续的操作。
// sealed 仅审计比对，输入里没有它的下载结果——任何对 sealed 的下载请求都必须被拒绝。
export class Clerk {
  constructor({ policy, archive, ledger, authorize }) {
    this.policy = policy
    this.archive = archive
    this.ledger = ledger
    this.authorize = authorize // (viewer, chunk) => boolean
    this.auditions = []
  }

  // 试听：逐分块核对观看者授权与当下留存资格，返回可听字节与被拒原因
  audition({ viewer, source, now }) {
    const items = this.archive.downloadable({
      source, viewer, now,
      isViewerAuthorized: this.authorize,
      consent: this.policy.consent,
      hardwareAt: (s) => this.policy.hw.get(s),
    })
    const result = items.map((it) => {
      const decision = { ...it }
      if (!it.authorized) decision.reject = 'VIEWER_NOT_AUTHORIZED'
      else if (!it.currentlyRetainable) decision.reject = 'RETAIN_CONSENT_WITHDRAWN'
      else decision.reject = null
      return decision
    })
    const rec = { viewer, source, at: now, result }
    this.auditions.push(rec)
    this.ledger.add('audition', {
      viewer, source, at: now,
      granted: result.filter((r) => !r.reject).map((r) => r.chunkId),
      rejected: result.filter((r) => r.reject).map((r) => ({ chunkId: r.chunkId, reject: r.reject, reasons: r.reasons })),
    })
    return rec
  }

  // 某分块“当时”的完整依据
  basisFor(chunkId) {
    const c = this.archive.chunks.find((x) => x.id === chunkId)
    return c ? { chunkId, basis: c.basis, sha256: c.sha256, delivered: true } : { chunkId, delivered: false }
  }

  // 未取得的依据：当前仍被拒绝/暂存的帧，以及缺哪些实体凭据
  missingBasis() {
    return {
      denials: this.policy.denials.map((d) => this.policy.flat(d)),
      openGates: this.policy.routeBoard().map((b) => ({ source: b.source, gateOpen: b.gateOpen, missing: b.missing })),
    }
  }

  // 可继续的操作：在当下同意与物理状态下，哪些路还能录音/出字幕，哪些必须维持实时而暂不可留存
  continuable(now = this.policy.clock.now()) {
    return this.policy.routeBoard().map((b) => {
      const can = {
        liveCall: b.live && !b.circuitMuted,
        caption: b.caption && !b.circuitMuted,
        archive: b.archive && b.gateOpen && !b.circuitMuted,
      }
      return {
        source: b.source, provenance: b.provenance,
        ...can,
        note: can.archive ? '可分轨留存' : !b.gateOpen ? '须等实体回执，维持实时通话，暂不可留存'
          : !b.archive ? '仅实时/字幕，禁止留存原音' : '电路静音',
      }
    })
  }
  // 对 sealed 审计材料的下载请求：输入中没有后来一期下载结果，按规则拒绝
  requestSealed(sealedRecord, now) {
    const decision = { id: sealedRecord.id, reject: 'SEALED_AUDIT_ONLY', at: now }
    this.ledger.add('sealed.denied', decision)
    return decision
  }
}
