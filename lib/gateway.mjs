// 网关：真实 UDP 接收。把 RTP 字节解析成帧、把控制报文落成会话表与硬件状态，
// 并对网关“晚知道”的状态、序号缺口、重启后旧会话迟到帧/重叠帧做显式分类。
import { EventEmitter } from 'node:events'
import { openUdp, parseCtrl } from './control.mjs'
import { parseRtp } from './rtp.mjs'
import { ClockAnchors } from './clock.mjs'

export class Gateway extends EventEmitter {
  constructor(clock) {
    super()
    this.clock = clock
    this.sessions = new Map() // key -> 会话
    this.bySsrc = new Map() // ssrc -> [keys]（重启复用 ssrc 时多项）
    this.hardware = new Map() // source/box 维度的实体状态
    this.anchors = new ClockAnchors()
    this.latestCtrlAt = new Map() // 各设备网关最近收到控制报文时刻
    this.frameLog = []
  }

  async start() {
    this.rtpSock = await openUdp()
    this.ctrlSock = await openUdp()
    this.rtpPort = this.rtpSock.address().port
    this.ctrlPort = this.ctrlSock.address().port
    // 先入缓冲区，由台架节拍统一 drain：处理时刻被钉在虚拟时间轴上，结果确定
    this.rtpQueue = []
    this.ctrlQueue = []
    this.rtpSock.on('message', (buf) => this.rtpQueue.push(buf))
    this.ctrlSock.on('message', (buf) => this.ctrlQueue.push(buf))
  }

  // 在当前虚拟时刻同步处理本节拍到达的全部报文
  drain() {
    const ctrls = this.ctrlQueue.splice(0)
    for (const buf of ctrls) this.onCtrl(buf)
    const rtps = this.rtpQueue.splice(0)
    for (const buf of rtps) this.onRtp(buf)
  }

  async stop() {
    await Promise.allSettled([
      new Promise((r) => this.rtpSock.close(r)),
      new Promise((r) => this.ctrlSock.close(r)),
    ])
  }

  onCtrl(buf) {
    const receivedAt = this.clock.now()
    const msg = parseCtrl(buf)
    this.latestCtrlAt.set(msg.deviceId, receivedAt)
    this.applyCtrl(msg, receivedAt)
    this.emit('ctrl', { msg, receivedAt })
  }

  applyCtrl(msg, receivedAt) {
    switch (msg.type) {
      case 'SOURCE_MARKER': {
        const key = this.key(msg.source, msg.boot, msg.ssrc)
        const prior = this.sessions.get(key)
        const session = {
          key, source: msg.source, boot: msg.boot, ssrc: msg.ssrc,
          provenance: msg.provenance, inputs: msg.inputs ?? null,
          deviceId: msg.deviceId, active: true,
          // 重启后同一 boot 的重发标记：保留已观测序号，不重置会话连续性
          lastSeq: prior?.lastSeq ?? null, lastTs: prior?.lastTs ?? null, frameSeq: prior?.frameSeq ?? 0,
          gaps: prior?.gaps ?? 0, supersededBy: null, firstSeenAt: prior?.firstSeenAt ?? null,
        }
        this.sessions.set(key, session)
        const list = this.bySsrc.get(msg.ssrc) ?? []
        if (!list.includes(key)) list.push(key)
        this.bySsrc.set(msg.ssrc, list)
        // 新 boot 上线：同 source/ssrc 的旧会话标记被取代但保留（迟到帧仍可识别）
        for (const oldKey of list) {
          if (oldKey === key) continue
          const old = this.sessions.get(oldKey)
          if (old && old.source === msg.source) {
            old.active = false
            old.supersededBy = key
          }
        }
        break
      }
      case 'REBOOT': {
        for (const sess of this.sessions.values()) {
          if (sess.deviceId === msg.deviceId && sess.boot === msg.bootOld) sess.active = false
        }
        break
      }
      case 'LAMP':
        this.hw(msg.source, { indicatorMuted: msg.muted, indicatorAt: msg.observedAt, gatewayLearnedAt: receivedAt })
        break
      case 'MUTE_ACTUAL':
        this.hw(msg.source, { actualMuted: msg.muted, actualAt: msg.at })
        break
      case 'SPLIT_ACTUAL':
        this.hw(`${msg.box}:${msg.source}`, { split: msg.split, actualAt: msg.at, boot: msg.boot })
        break
      default:
        break // PLUG/UNPLUG/RECEIPT/LATE_FRAME_NOTICE 由策略与账本消费
    }
  }

  hw(k, patch) {
    const cur = this.hardware.get(k) ?? {}
    this.hardware.set(k, { ...cur, ...patch })
  }

  key(source, boot, ssrc) {
    return `${source}|${boot}|${ssrc}`
  }

  addAnchor(anchor) {
    this.anchors.put(anchor)
  }

  // 重启会复用 ssrc：同一 ssrc 有多个 boot 会话时，按“活动会话 + 序号/时间戳连续性”辨认。
  // 旧会话迟到帧的时间戳可能落进新会话的锚点窗口（重叠），连续性不成立即隔离。
  resolveSession(ssrc, ts, seq) {
    const keys = this.bySsrc.get(ssrc) ?? []
    if (!keys.length) return null
    const candidates = keys.map((key) => ({ sess: this.sessions.get(key), win: this.anchors.window(key, ts) }))
      .filter((c) => c.sess && c.win && c.win.lo >= 0)
    if (!candidates.length) return null
    if (candidates.length === 1) return { ...candidates[0], ambiguous: false }

    // 多会话（重启重叠）：优先活动会话且流连续（时间戳不回退、序号在窗口内）
    const active = candidates.filter((c) => c.sess.active)
    for (const c of active) {
      const s = c.sess
      if (s.lastTs == null) return { ...c, ambiguous: false }
      const tsOk = ts >= s.lastTs
      const seqOk = ((seq - s.lastSeq) & 0xffff) <= 16
      if (tsOk && seqOk) return { ...c, ambiguous: false }
    }
    // 没有任何活动会话能解释连续性：属于被取代的旧会话迟到帧
    const inactive = candidates.find((c) => !c.sess.active)
    if (inactive) return { ...inactive, ambiguous: false }
    return { ...active[0], ambiguous: true }
  }

  onRtp(buf) {
    const receivedAt = this.clock.now()
    let h
    try {
      h = parseRtp(buf)
    } catch {
      this.emit('frame', { status: 'MALFORMED', receivedAt, rawLen: buf.length })
      return
    }
    const resolved = this.resolveSession(h.ssrc, h.ts, h.seq)
    if (!resolved) {
      this.emit('frame', { status: 'UNRESOLVED', receivedAt, h })
      return
    }
    const { sess, win, ambiguous = false } = resolved
    let status = 'OK'
    if (ambiguous || !sess.active) status = sess.active ? 'AMBIGUOUS' : 'LATE_PRIOR_SESSION'
    if (sess.lastSeq != null) {
      const expected = (sess.lastSeq + 1) & 0xffff
      if (h.seq !== expected && h.seq !== sess.lastSeq) {
        sess.gaps++
        if (status === 'OK') status = 'SEQ_GAP'
      }
    }
    if (sess.firstSeenAt == null) sess.firstSeenAt = receivedAt
    // 帧序优先采用 RTP 扩展头里的设备侧计数（抗 UDP 乱序）；无扩展时退回会话内到达计数
    const frameSeq = h.frameSeq ?? sess.frameSeq
    if (h.frameSeq == null) sess.frameSeq++
    sess.lastSeq = h.seq
    sess.lastTs = h.ts
    const frame = {
      status, receivedAt, h, sess, window: win, frameSeq,
      boot: sess.boot, source: sess.source, provenance: sess.provenance, inputs: sess.inputs,
      raw: buf,
    }
    this.frameLog.push({ source: sess.source, boot: sess.boot, seq: h.seq, ts: h.ts, status, receivedAt })
    this.emit('frame', frame)
  }
}
