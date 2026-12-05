// 策略引擎：以“每一路当前发言许可 + 实际来源 + 实体电路时点”决定每个 PCM 样点能去哪。
// 灯（indicator）只作展示，真正切断以 actual 电路为准；来源无法独立确认的混音必须诚实标注范围。
import { decodePcm } from './rtp.mjs'

export const Reason = {
  OK: 'OK',
  Q_MALFORMED: 'Q_MALFORMED',
  Q_UNRESOLVED: 'Q_UNRESOLVED',
  Q_AMBIGUOUS: 'Q_AMBIGUOUS',
  Q_LATE_PRIOR: 'Q_LATE_PRIOR_SESSION',
  D_MUTE_CIRCUIT: 'D_MUTE_CIRCUIT',
  D_NO_LIVE_CONSENT: 'D_NO_LIVE_CONSENT',
  D_NO_CAPTION_CONSENT: 'D_NO_CAPTION_CONSENT',
  D_NO_ARCHIVE_CONSENT: 'D_NO_ARCHIVE_CONSENT',
  D_NOT_RECORDING: 'D_NOT_RECORDING',
  D_GATE_CLOSED: 'D_GATE_CLOSED',
  D_MIX_INSEPARABLE: 'D_MIX_INSEPARABLE',
  HELD_AWAITING_PHYSICAL: 'HELD_AWAITING_PHYSICAL',
}

// 把 [a,b] 与许可子区间求交
function clipRanges(ranges, a, b) {
  return ranges
    .map(([x, y]) => [Math.max(a, x), Math.min(b, y)])
    .filter(([x, y]) => y > x)
}

// 由帧时间窗和样点下标反算台架毫秒区间
function idxRangeToMs(a, b, i0, i1, n) {
  return [a + (i0 / n) * (b - a), a + (i1 / n) * (b - a)]
}

export class Policy {
  constructor({ clock, consent, ledger, captionTerminal, archiveTerminal }) {
    this.clock = clock
    this.consent = consent
    this.ledger = ledger
    this.caption = captionTerminal
    this.archive = archiveTerminal
    this.records = []
    this.hw = new Map() // source -> {indicatorMuted, indicatorAt, actualMuted, actualAt, ...}
    this.splitHw = new Map() // box:source -> {split, actualAt}
    this.gates = new Map() // 会话 key -> {marker, receipts:[], ready}
    this.hold = new Map() // key -> [heldFrame...]
    this.deliveries = []
    this.denials = []
  }

  attach(gateway) {
    gateway.on('frame', (f) => this.onFrame(f))
    gateway.on('ctrl', ({ msg, receivedAt }) => this.onCtrl(msg, receivedAt))
  }

  startRecord(id, at) {
    this.records.push({ id, start: at, end: null })
    this.ledger.add('record.start', { recordId: id, at })
  }
  stopRecord(id, at) {
    const r = this.records.find((x) => x.id === id)
    if (r) {
      r.end = at
      this.ledger.add('record.stop', { recordId: id, at })
    }
  }
  activeRecord(at) {
    return this.records.find((r) => r.start <= at && (r.end == null || at < r.end)) ?? null
  }

  onCtrl(msg, receivedAt) {
    this.ledger.add('ctrl', { msg, receivedAt })
    if (msg.type === 'SOURCE_MARKER') {
      const key = `${msg.source}|${msg.boot}|${msg.ssrc}`
      // 同一 boot 的重发标记只更新来源信息，不抹掉已经收到的实体回执（重启续流不能丢闸门状态）
      const g = this.gates.get(key) ?? { marker: null, receipts: [], ready: false, splitActual: null }
      g.marker = { at: receivedAt, provenance: msg.provenance, inputs: msg.inputs ?? null }
      this.gates.set(key, g)
    }
    if (msg.type === 'RECEIPT') {
      const g = this.gateForSource(msg.source, msg.boot)
      if (g) {
        g.receipts.push({ kind: msg.kind, at: receivedAt, physicalAt: msg.at, streamStartAt: msg.streamStartAt ?? null })
        if (msg.kind === 'ready' || msg.kind === 'split') g.ready = true
        this.drainHold(msg.source, msg.boot)
      }
    }
    if (msg.type === 'SPLIT_ACTUAL') {
      this.splitHw.set(`${msg.box}:${msg.source}`, { split: true, actualAt: msg.at, boot: msg.boot, learnedAt: receivedAt })
      const g = this.gateForSource(msg.source, msg.boot)
      if (g) {
        g.splitActual = { at: msg.at }
        g.ready = true
        this.drainHold(msg.source, msg.boot)
      }
    }
    if (msg.type === 'LAMP') {
      this.hw.set(msg.source, { ...(this.hw.get(msg.source) ?? {}), indicatorMuted: msg.muted, indicatorAt: msg.observedAt, indicatorLearnedAt: receivedAt })
    }
    if (msg.type === 'MUTE_ACTUAL') {
      this.hw.set(msg.source, { ...(this.hw.get(msg.source) ?? {}), actualMuted: msg.muted, actualAt: msg.at })
    }
    if (msg.type === 'LATE_FRAME_NOTICE') {
      this.ledger.add('late.notice', { deviceId: msg.deviceId, receivedAt })
    }
  }

  gateForSource(source, boot) {
    for (const [key, g] of this.gates) if (key.startsWith(`${source}|`) && (boot == null || key.includes(`|${boot}|`))) return g
    return null
  }

  muteCutAt(source) {
    return this.hw.get(source)?.actualMuted ? this.hw.get(source).actualAt : null
  }

  // 独立线路留存闸门：来源标记 + 实体回执（按键/分轨/就绪）齐备才开放
  independentGateOpen(key) {
    const g = this.gates.get(key)
    return !!(g && g.marker && g.ready)
  }

  onFrame(f) {
    if (['UNRESOLVED', 'MALFORMED', 'AMBIGUOUS', 'LATE_PRIOR_SESSION'].includes(f.status)) {
      const code = {
        UNRESOLVED: Reason.Q_UNRESOLVED,
        MALFORMED: Reason.Q_MALFORMED,
        AMBIGUOUS: Reason.Q_AMBIGUOUS,
        LATE_PRIOR_SESSION: Reason.Q_LATE_PRIOR,
      }[f.status]
      this.deny({ reason: code, frame: f, at: f.receivedAt })
      return
    }
    if (f.status === 'SEQ_GAP') {
      // 序号缺口本身不使到达帧失效，但留痕供记录员审计缺失帧
      this.ledger.add('frame.seqgap', { source: f.source, boot: f.boot, seq: f.h.seq, at: f.receivedAt })
    }
    if (f.provenance === 'mix') this.processMixFrame(f)
    else this.processIndependentFrame(f)
  }

  frameBase(f) {
    const samples = decodePcm(f.h.payload)
    const [a, b] = [f.window.lo, f.window.hi]
    return { samples, a, b, n: samples.length }
  }

  // 帧内某用途的有效样点区间：先按实体电路静音切，再按当刻同意切
  validSubranges(f, mode) {
    const { a, b, n } = this.frameBase(f)
    let ranges = [[a, b]]
    const cut = this.muteCutAt(f.source)
    if (cut != null && cut > a && cut < b) ranges = [[a, cut]]
    else if (cut != null && cut <= a) ranges = []
    if (!ranges.length) return { ranges: [], indices: [] }
    const consented = this.consent.allowedRanges(f.source, mode, a, b)
    ranges = clipRanges(consented, a, b).filter(([x, y]) => ranges.some(([p, q]) => x >= p && y <= q))
    const indices = ranges.map(([x, y]) => [
      Math.max(0, Math.floor(((x - a) / (b - a)) * n)),
      Math.min(n, Math.ceil(((y - a) / (b - a)) * n)),
    ]).filter(([i, j]) => j > i)
    return { ranges, indices }
  }

  processIndependentFrame(f) {
    const { samples, a, b, n } = this.frameBase(f)
    const key = f.sess.key
    // 实时通话路由状态：live 同意即保持，哪怕留存闸门未开
    const liveOn = this.consent.allows(f.source, 'live', f.receivedAt)
    this.ledger.add('frame.route', {
      source: f.source, boot: f.boot, seq: f.h.seq, ts: f.h.ts, live: liveOn,
      frameWindow: [a, b], status: f.status, at: f.receivedAt,
    })

    // 字幕：不送原音字节，仅按有效范围出字幕
    const cap = this.validSubranges(f, 'caption')
    for (const [i0, i1] of cap.indices) {
      const [x, y] = idxRangeToMs(a, b, i0, i1, n)
      this.caption.emit({ source: f.source, provenance: 'independent', seq: f.h.seq, rangeMs: [x, y], sampleRange: [i0, i1] })
    }
    if (!cap.indices.length) this.deny({ reason: this.denyReasonFor(f, 'caption'), frame: f, at: f.receivedAt })

    // 留存：必须在录音段内、archive 同意、闸门开放
    const rec = this.activeRecord(f.receivedAt)
    const arch = this.validSubranges(f, 'archive')
    if (!rec) {
      if (arch.indices.length) this.deny({ reason: Reason.D_NOT_RECORDING, frame: f, at: f.receivedAt })
      return
    }
    if (!this.independentGateOpen(key)) {
      if (arch.indices.length) {
        // 暂存捕获当时的帧序：RTP 序号不一定从 0 起，合成来源核验以网关会话内 frameSeq 为准
        this.pushHold(key, { f, samples, arch, at: f.receivedAt, frameSeq: f.frameSeq })
        this.deny({ reason: Reason.HELD_AWAITING_PHYSICAL, frame: f, at: f.receivedAt, missing: this.missingEvidence(key) })
      }
      return
    }
    this.deliverIndependent(f, samples, arch, rec)
  }

  deliverIndependent(f, samples, arch, rec) {
    for (const [i0, i1] of arch.indices) {
      const [x, y] = idxRangeToMs(f.window.lo, f.window.hi, i0, i1, samples.length)
      const chunk = this.archive.writeSpan({
        recordId: rec.id, trackKey: f.sess.key, source: f.source, provenance: 'independent',
        boot: f.boot, seq: f.frameSeq, rtpSeq: f.h.seq, samples: samples.subarray(i0, i1), rangeMs: [x, y],
        basis: this.basisFor(f, [x, y], { recordId: rec.id }),
      })
      this.deliveries.push({ to: 'archive', chunkId: chunk.id, source: f.source, rangeMs: [x, y], at: f.receivedAt })
    }
  }

  // 旧盒混音：无法逐样点确认独立来源。留存只在“全体输入当前都同意 archive + 组合标记可查”时放行，
  // 且必须诚实标注 inseparable；任一人撤回即整段混音停止留存（不能把只准实时的声源混进下载）。
  processMixFrame(f) {
    const { samples, a, b, n } = this.frameBase(f)
    const inputs = f.inputs ?? []
    const capPerInput = inputs.map((s) => {
      const saved = f.source
      f.source = s
      const r = this.validSubranges(f, 'caption')
      f.source = saved
      return r.indices
    })
    // 全体输入字幕同意且未静音的公共区间
    let common = capPerInput[0] ?? []
    for (const indices of capPerInput.slice(1)) {
      common = common.filter(([i, j]) => indices.some(([p, q]) => p <= i && q >= j))
    }
    for (const [i0, i1] of common) {
      const [x, y] = idxRangeToMs(a, b, i0, i1, n)
      this.caption.emit({ source: f.source, provenance: 'mix-unverified', inputs, seq: f.h.seq, rangeMs: [x, y], sampleRange: [i0, i1] })
    }
    if (!common.length) this.deny({ reason: Reason.D_NO_CAPTION_CONSENT, frame: f, at: f.receivedAt, note: '混音公共有效区间为空' })

    const rec = this.activeRecord(f.receivedAt)
    if (!rec) {
      this.deny({ reason: Reason.D_NOT_RECORDING, frame: f, at: f.receivedAt })
      return
    }
    // 逐输入检查 archive 同意与电路静音，求公共子区间
    let allowed = [[a, b]]
    let blocker = null
    for (const s of inputs) {
      const cut = this.muteCutAt(s)
      if (cut != null && cut <= b) {
        allowed = allowed.filter(([x, y]) => y <= cut).map(([x, y]) => [x, Math.min(y, cut)]).filter(([x, y]) => y > x)
        if (!allowed.length) blocker = { reason: Reason.D_MUTE_CIRCUIT, source: s }
      }
      const ok = clipRanges(this.consent.allowedRanges(s, 'archive', a, b), a, b)
      allowed = allowed.flatMap(([x, y]) => clipRanges(ok, x, y))
      if (!allowed.length) blocker = { reason: Reason.D_NO_ARCHIVE_CONSENT, source: s }
    }
    if (!allowed.length) {
      this.deny({ reason: blocker?.reason ?? Reason.D_MIX_INSEPARABLE, frame: f, at: f.receivedAt, inputs, blocker })
      return
    }
    for (const [x, y] of allowed) {
      const i0 = Math.max(0, Math.floor(((x - a) / (b - a)) * n))
      const i1 = Math.min(n, Math.ceil(((y - a) / (b - a)) * n))
      if (i1 <= i0) continue
      const chunk = this.archive.writeSpan({
        recordId: rec.id, trackKey: f.sess.key, source: f.source, provenance: 'mix-unverified', inputs,
        boot: f.boot, seq: f.h.seq, samples: samples.subarray(i0, i1), rangeMs: [x, y],
        basis: this.basisFor(f, [x, y], { recordId: rec.id, inputs, mixScope: 'inseparable; 无法逐样点确认独立来源' }),
      })
      this.deliveries.push({ to: 'archive', chunkId: chunk.id, source: f.source, rangeMs: [x, y], at: f.receivedAt, scope: 'mix-unverified' })
    }
  }

  pushHold(key, item) {
    if (!this.hold.has(key)) this.hold.set(key, [])
    this.hold.get(key).push(item)
  }

  // 实体回执到达：重放暂存帧并按“当前”实际同意重新判定
  drainHold(source, boot) {
    for (const [key, queue] of this.hold) {
      if (!key.startsWith(`${source}|`)) continue
      if (boot && !key.includes(`|${boot}|`)) continue
      if (!queue.length || !this.independentGateOpen(key)) continue
      const items = queue.splice(0)
      for (const item of items) {
        const rec = this.activeRecord(this.clock.now())
        if (!rec) continue
        const fresh = this.validSubranges(item.f, 'archive')
        // 用捕获当时的帧序交付，保证交付字节可对回原始合成公式
        this.deliverIndependent({ ...item.f, h: { ...item.f.h, seq: item.frameSeq } }, item.samples, fresh, rec)
        this.ledger.add('hold.released', { key, seq: item.frameSeq, at: this.clock.now() })
      }
    }
  }

  missingEvidence(key) {
    const g = this.gates.get(key)
    const miss = []
    if (!g?.marker) miss.push('SOURCE_MARKER(独立来源标记)')
    if (!g?.ready) miss.push('RECEIPT(实体按键/分轨/就绪回执)')
    return miss
  }

  denyReasonFor(f, mode) {
    const cut = this.muteCutAt(f.source)
    if (cut != null) return Reason.D_MUTE_CIRCUIT
    return mode === 'caption' ? Reason.D_NO_CAPTION_CONSENT : Reason.D_NO_ARCHIVE_CONSENT
  }

  deny(entry) {
    const e = { at: this.clock.now(), ...entry }
    this.denials.push(e)
    this.ledger.add('deny', this.flat(e))
  }

  flat(e) {
    return {
      reason: e.reason, at: e.at, source: e.frame?.source, boot: e.frame?.boot,
      seq: e.frame?.h?.seq, missing: e.missing, note: e.note, inputs: e.inputs, blocker: e.blocker,
    }
  }

  basisFor(f, rangeMs, extra = {}) {
    const t = (rangeMs[0] + rangeMs[1]) / 2
    const sources = extra.inputs ?? [f.source]
    const consentSnapshot = Object.fromEntries(sources.map((s) => [s, [...this.consent.modesAt(s, t)]]))
    return {
      recordId: extra.recordId,
      provenance: f.provenance,
      sources,
      rangeMs,
      consentSnapshot,
      hardware: sources.map((s) => ({ source: s, actual: this.hw.get(s)?.actualAt ?? null, indicator: this.hw.get(s)?.indicatorAt ?? null })),
      gate: f.sess ? { key: f.sess.key, ready: this.independentGateOpen(f.sess.key), receipts: (this.gates.get(f.sess.key)?.receipts ?? []).length } : null,
      mixScope: extra.mixScope ?? null,
      decidedAt: this.clock.now(),
    }
  }

  // 主持人台席：当前各路音可用情况
  routeBoard() {
    const t = this.clock.now()
    const sources = new Set()
    for (const g of this.gates.keys()) sources.add(g.split('|')[0])
    return [...sources].map((source) => {
      // 同一来源可能有多个 boot（重启），取网关最近标记的会话闸门
      const keys = [...this.gates.keys()].filter((k) => k.startsWith(`${source}|`))
      const key = keys.at(-1)
      const g = key ? this.gates.get(key) : null
      return {
        source,
        live: this.consent.allows(source, 'live', t),
        caption: this.consent.allows(source, 'caption', t),
        archive: this.consent.allows(source, 'archive', t),
        provenance: g?.marker?.provenance ?? 'unknown',
        inputs: g?.marker?.inputs ?? null,
        circuitMuted: !!this.hw.get(source)?.actualMuted,
        indicatorMuted: !!this.hw.get(source)?.indicatorMuted,
        gateOpen: key ? this.independentGateOpen(key) : false,
        missing: key ? this.missingEvidence(key) : ['会话未标记'],
      }
    })
  }
}
