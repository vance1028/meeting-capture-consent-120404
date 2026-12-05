// 真实设备：各自持有独立 UDP 套接字，按节拍发送带本地序号、采样时刻与帧序扩展的 RTP/L16 帧，
// 并经控制面回报拔插、来源标记、实体按键/电路回执。所有延迟动作由虚拟调度器确定性触发。
import { openUdp, sendCtrl } from './control.mjs'
import { buildRtp, FRAME_MS, FRAME_SAMPLES } from './rtp.mjs'
import { synthFrame, mixFrames } from './synth.mjs'

const HOST = '127.0.0.1'

class RtpDevice {
  constructor({ id, clock, gateway, scheduler, ctrlLatencyMs = 2, label }) {
    this.id = id
    this.clock = clock
    this.gw = gateway
    this.sched = scheduler
    this.ctrlLatencyMs = ctrlLatencyMs
    this.label = label ?? id
    this.streams = new Map()
    this.plugged = false
  }

  async openSockets() {
    this.rtpSock = await openUdp()
    this.ctrlSock = await openUdp()
  }

  async closeSockets() {
    const socks = [this.rtpSock, this.ctrlSock]
    await Promise.allSettled(socks.filter(Boolean).map((s) => new Promise((r) => s.close(r))))
    this.rtpSock = null
    this.ctrlSock = null
  }

  // 控制报文按虚拟延迟入队，网关在更晚的虚拟节拍才收到（灯“晚知道”由此确定性体现）
  ctrl(msg, latencyMs = this.ctrlLatencyMs) {
    this.sched.scheduleAfter(latencyMs, () => sendCtrl(this.ctrlSock, this.gw.ctrlPort, HOST, msg))
  }

  registerStream(source, { boot, ssrc, seq = 0, rtpTs = 0 }) {
    this.streams.set(source, { boot, ssrc, seq, rtpTs, frameCount: 0 })
  }

  sendFrame(source, samples, { marker = false } = {}) {
    const s = this.streams.get(source)
    if (!s || !this.plugged || !this.rtpSock) return
    const payload = Buffer.from(Int16Array.from(samples).buffer)
    // 头部扩展携带设备侧合成帧序（本会话内第几个帧），到达乱序也能逐字节核验来源
    const pkt = buildRtp({ ssrc: s.ssrc, seq: s.seq, ts: s.rtpTs, payload, marker, frameSeq: s.frameCount })
    try {
      this.rtpSock.send(pkt, this.gw.rtpPort, HOST)
    } catch {
      return // 套接字已随拔插关闭，本帧丢弃
    }
    s.seq = (s.seq + 1) & 0xffff
    s.rtpTs = (s.rtpTs + FRAME_SAMPLES) >>> 0
    s.frameCount++
  }

  // 窗 [a,b] 内电路于 cutAt 切断：返回切断样点下标（之前有声，之后为物理静音 0）
  static cutIndex(a, b, cutAt) {
    if (cutAt == null || cutAt <= a) return 0
    if (cutAt >= b) return FRAME_SAMPLES
    return Math.max(0, Math.min(FRAME_SAMPLES, Math.round(((cutAt - a) / (b - a)) * FRAME_SAMPLES)))
  }

  static muteInWindow(frame, cutIdx) {
    for (let k = cutIdx; k < frame.length; k++) frame[k] = 0
  }
}

// 桌面拾音器：单路独立来源，带实体静音钮（灯与电路两个独立时点）
export class DesktopMic extends RtpDevice {
  constructor(cfg) {
    super(cfg)
    this.source = cfg.source
    this.lampMutedAt = null // 灯确认（indicator，本地驱动）
    this.circuitMutedAt = null // 电路确认（actual，权威）
    this.lampLatencyMs = cfg.lampLatencyMs ?? 25
  }

  async plug(now, stream) {
    await this.openSockets()
    this.plugged = true
    this.registerStream(this.source, stream)
    this.ctrl({ type: 'PLUG', deviceId: this.id, kind: 'desktop', observedAt: now })
    this.ctrl({
      type: 'SOURCE_MARKER', deviceId: this.id, source: this.source, boot: stream.boot,
      ssrc: stream.ssrc, provenance: 'independent', observedAt: now,
    })
    this.ctrl({
      type: 'RECEIPT', deviceId: this.id, kind: 'ready', source: this.source,
      boot: stream.boot, at: now, streamStartAt: now,
    })
  }

  async unplug(now) {
    this.plugged = false
    this.ctrl({ type: 'UNPLUG', deviceId: this.id, observedAt: now })
    await this.closeSockets()
  }

  // 按下实体静音钮：灯立即由本地驱动（网关晚收到），电路在 actualAt 才真正切断
  pressMuteButton(now, actualAt) {
    this.lampMutedAt = now
    // 灯报文经网络延迟，保证网关“学到灯”晚于“学到电路确认”
    this.ctrl({ type: 'LAMP', deviceId: this.id, source: this.source, muted: true, observedAt: now }, this.lampLatencyMs)
    this.ctrl({ type: 'RECEIPT', deviceId: this.id, kind: 'button', source: this.source, at: now, boot: this.streams.get(this.source)?.boot })
    this.sched.scheduleAt(actualAt, () => {
      this.circuitMutedAt = actualAt
      this.ctrl({ type: 'MUTE_ACTUAL', deviceId: this.id, source: this.source, muted: true, at: actualAt })
    })
  }

  tick(now) {
    if (!this.plugged) return
    const s = this.streams.get(this.source)
    const a = now - FRAME_MS
    const frame = synthFrame(this.source, s.frameCount)
    const cut = RtpDevice.cutIndex(a, now, this.circuitMutedAt)
    RtpDevice.muteInWindow(frame, cut)
    this.sendFrame(this.source, frame)
  }
}

// 新落地盒：每个输入一路独立分轨 RTP，逐来源标记 + 实体电路回执
export class SplitBox extends RtpDevice {
  constructor(cfg) {
    super(cfg)
    this.sources = cfg.sources
    this.splitConfirmedAt = cfg.splitConfirmedAt ?? null
    this.currentBoot = null
  }

  async plug(now, streams) {
    await this.openSockets()
    this.plugged = true
    for (const [source, stream] of Object.entries(streams)) {
      this.registerStream(source, stream)
      this.currentBoot = stream.boot
      this.ctrl({ type: 'PLUG', deviceId: this.id, kind: 'split-box', observedAt: now })
      this.ctrl({
        type: 'SOURCE_MARKER', deviceId: this.id, source, boot: stream.boot,
        ssrc: stream.ssrc, provenance: 'independent', observedAt: now,
      })
    }
  }

  // 重启：新 boot、重建时钟（RTP 时间戳归零），ssrc 可复用；旧会话迟到帧在新会话上线后到达
  async reboot(now, newBoot, streams, { lateFrame = null } = {}) {
    const bootOld = this.currentBoot
    this.ctrl({ type: 'REBOOT', deviceId: this.id, bootOld, bootNew: newBoot, observedAt: now })
    for (const [source, stream] of Object.entries(streams)) {
      this.registerStream(source, { ...stream, boot: newBoot })
      this.currentBoot = newBoot
      this.ctrl({
        type: 'SOURCE_MARKER', deviceId: this.id, source, boot: newBoot,
        ssrc: stream.ssrc, provenance: 'independent', observedAt: now,
      })
    }
    if (lateFrame) {
      this.sched.scheduleAt(now + lateFrame.delayMs, () => {
        if (!this.plugged || !this.rtpSock) return
        const { ssrc, seq, rtpTs, payload } = lateFrame
        const pkt = buildRtp({ ssrc, seq, ts: rtpTs, payload }) // 无帧序扩展：旧会话迟到帧
        try {
          this.rtpSock.send(pkt, this.gw.rtpPort, HOST)
        } catch {
          return
        }
        this.ctrl({ type: 'LATE_FRAME_NOTICE', deviceId: this.id, at: this.sched.now })
      })
    }
  }

  confirmSplit(now, source) {
    this.splitConfirmedAt = now
    const boot = this.streams.get(source)?.boot
    this.ctrl({ type: 'SPLIT_ACTUAL', box: this.id, source, split: true, at: now, boot })
    this.ctrl({ type: 'RECEIPT', deviceId: this.id, kind: 'split', source, at: now, boot })
  }

  // 接线变化后设备就绪回执（新会话真正出流的物理凭据）
  readyReceipt(now, source, streamStartAt) {
    this.ctrl({
      type: 'RECEIPT', deviceId: this.id, kind: 'ready', source,
      boot: this.streams.get(source)?.boot, at: now, streamStartAt,
    })
  }

  async unplug(now) {
    this.plugged = false
    this.ctrl({ type: 'UNPLUG', deviceId: this.id, observedAt: now })
    await this.closeSockets()
  }

  tick(now) {
    if (!this.plugged) return
    for (const source of this.sources) {
      const s = this.streams.get(source)
      if (!s) continue
      const frame = synthFrame(source, s.frameCount)
      this.sendFrame(source, frame, { marker: s.frameCount === 0 })
    }
  }
}

// 旧落地盒：只有混合一路输出，无法逐样点拆分来源，也没有逐输入实体回执
export class LegacyMixBox extends RtpDevice {
  constructor(cfg) {
    super(cfg)
    this.inputs = cfg.inputs
    this.mixSource = cfg.mixSource // 虚拟混音路标识
    this.circuitMutedAt = {}
  }

  async plug(now, stream) {
    await this.openSockets()
    this.plugged = true
    this.registerStream(this.mixSource, stream)
    this.ctrl({ type: 'PLUG', deviceId: this.id, kind: 'legacy-mix', observedAt: now })
    this.ctrl({
      type: 'SOURCE_MARKER', deviceId: this.id, source: this.mixSource, boot: stream.boot,
      ssrc: stream.ssrc, provenance: 'mix', inputs: this.inputs, observedAt: now,
    })
  }

  async unplug(now) {
    this.plugged = false
    this.ctrl({ type: 'UNPLUG', deviceId: this.id, observedAt: now })
    await this.closeSockets()
  }

  // 各输入当前电路静音状态（由台架按设备实际情况注入）
  setCircuitMute(source, at) {
    this.circuitMutedAt[source] = at
  }

  tick(now) {
    if (!this.plugged) return
    const a = now - FRAME_MS
    const s = this.streams.get(this.mixSource)
    const frames = this.inputs.map((source) => {
      const frame = synthFrame(source, s.frameCount)
      const cut = RtpDevice.cutIndex(a, now, this.circuitMutedAt[source] ?? null)
      RtpDevice.muteInWindow(frame, cut)
      return frame
    })
    this.sendFrame(this.mixSource, mixFrames(frames))
  }
}
