// RTP v2 / PT96 / 单声道 L16，8000Hz。仅使用 Node 标准库，字节布局与 data/inputs.json 示例一致。
// 台架在标准 RTP 上启用一个 16 位头部扩展（X=1），承载设备侧合成帧序，
// 使来源核验不依赖 UDP 到达顺序；扩展不改变 12 字节固定头与 PT96 L16 负载的语义。
export const RTP_PT = 96
export const SAMPLE_RATE = 8000
export const FRAME_SAMPLES = 40 // 协议规定每帧 40 个 L16 样点（示例帧可缩短到 4 点）
export const FRAME_MS = (FRAME_SAMPLES * 1000) / SAMPLE_RATE // 5ms
const EXT_PROFILE = 0x5242 // 'RB'（台架自定义扩展标识）

export function buildRtp({ ssrc, seq, ts, payload, marker = false, pt = RTP_PT, frameSeq = null }) {
  // 台架扩展固定 1 个 32 位字：[0]=0x10 标志, [1]=0x00 预留, [2..3]=帧序
  const extWords = frameSeq == null ? 0 : 1
  const buf = Buffer.alloc(12 + (extWords ? 4 + extWords * 4 : 0) + payload.length)
  buf.writeUInt8(0x80 | (frameSeq == null ? 0 : 0x10), 0) // V=2；带帧序时 X=1
  buf.writeUInt8(pt | (marker ? 0x80 : 0), 1)
  buf.writeUInt16BE(seq & 0xffff, 2)
  buf.writeUInt32BE(ts >>> 0, 4)
  buf.writeUInt32BE(ssrc >>> 0, 8)
  let off = 12
  if (frameSeq != null) {
    buf.writeUInt16BE(EXT_PROFILE, off)
    buf.writeUInt16BE(extWords, off + 2) // 扩展数据的 32 位字数
    buf.writeUInt8(0x10, off + 4)
    buf.writeUInt8(0x00, off + 5)
    buf.writeUInt16BE(frameSeq & 0xffff, off + 6)
    off += 4 + extWords * 4
  }
  payload.copy(buf, off)
  return buf
}

export function parseRtp(buf) {
  if (buf.length < 12) throw new Error('短于 RTP 固定头')
  const extension = (buf[0] & 0x10) !== 0
  let frameSeq = null
  let off = 12
  if (extension) {
    if (buf.length < off + 4) throw new Error('扩展头不完整')
    const words = buf.readUInt16BE(off + 2)
    const bodyStart = off + 4
    if (buf.length < bodyStart + words * 4) throw new Error('扩展体不完整')
    // 台架扩展体布局：[0]=0x10 标志, [1]=0x00 预留, [2..3]=帧序
    frameSeq = buf.readUInt16BE(bodyStart + 2)
    off = bodyStart + words * 4
  }
  return {
    version: buf[0] >>> 6,
    marker: (buf[1] & 0x80) !== 0,
    pt: buf[1] & 0x7f,
    seq: buf.readUInt16BE(2),
    ts: buf.readUInt32BE(4),
    ssrc: buf.readUInt32BE(8),
    extension,
    frameSeq,
    payload: buf.subarray(off),
  }
}

// L16 = 小端有符号 16 位
export function pcmBuffer(samples) {
  return Buffer.from(Int16Array.from(samples).buffer)
}

export function decodePcm(payload) {
  const n = Math.floor(payload.length / 2)
  const out = new Int16Array(n)
  for (let i = 0; i < n; i++) out[i] = payload.readInt16LE(i * 2)
  return out
}

// 会话身份：RTP 头只有 ssrc，重启会复用 ssrc，必须结合控制面的 boot 标记
export const sessionKey = (source, boot, ssrc) => `${source}|${boot}|${ssrc}`
