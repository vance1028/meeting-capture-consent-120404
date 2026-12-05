// 台架毫秒时钟与 RTP 采样时刻 -> 台架时刻的锚点映射。
// 台架运行时以确定性虚拟毫秒计时（可被节拍推进），使收发、同意、硬件时点处于同一时间轴。
import { SAMPLE_RATE } from './rtp.mjs'

export class BenchClock {
  constructor() {
    this.virtualMs = 0
  }
  start() {
    this.virtualMs = 0
  }
  setVirtual(ms) {
    this.virtualMs = ms
  }
  now() {
    return this.virtualMs
  }
}

export class ClockAnchors {
  constructor(rate = SAMPLE_RATE) {
    this.rate = rate
    this.map = new Map()
  }
  put({ source, boot, ssrc, sample, lo, hi }) {
    this.map.set(`${source}|${boot}|${ssrc}`, { sample, lo, hi })
  }
  get(key) {
    return this.map.get(key) ?? null
  }
  // RTP 时间戳（采样序号）-> 台架毫秒窗口 [lo, hi]
  window(key, rtpTs) {
    const a = this.map.get(key)
    if (!a) return null
    const dms = ((rtpTs - a.sample) * 1000) / this.rate
    return { lo: a.lo + dms, hi: a.hi + dms, uncertainty: a.hi - a.lo }
  }
}
