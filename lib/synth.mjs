// 可从交付字节反查来源的合成 PCM：每个样点值由来源、帧序、样点序唯一决定。
// 电路真实静音时样点为 0；旧盒混音为各路样点之和，无法再逐样点拆分。
import { FRAME_SAMPLES } from './rtp.mjs'

const BASE = { D: 1000, I: 2000, R: 3000 }

export function synthSample(source, frameSeq, k) {
  if (!(source in BASE)) throw new Error(`未知来源 ${source}`)
  return BASE[source] + frameSeq * 8 + k
}

export function synthFrame(source, frameSeq) {
  const out = new Int16Array(FRAME_SAMPLES)
  for (let k = 0; k < FRAME_SAMPLES; k++) out[k] = synthSample(source, frameSeq, k)
  return out
}

export function mixFrames(frames) {
  const n = Math.min(...frames.map((f) => f.length))
  const out = new Int16Array(n)
  for (let k = 0; k < n; k++) for (const f of frames) out[k] += f[k]
  return out
}

// 交付端核验：独立分轨的每个字节都必须能对回 (来源, 帧序, 样点序)
export function verifyIndependentSample(value, source, frameSeq, k) {
  return value === synthSample(source, frameSeq, k)
}

export function isSilence(value) {
  return value === 0
}

// 混音核验：值等于各路同一位置合成值之和；任一分轨公式都无法单独解释
export function verifyMixSample(value, sources, frameSeq, k) {
  const sum = sources.reduce((acc, s) => acc + synthSample(s, frameSeq, k), 0)
  const matchesOneSource = sources.some((s) => synthSample(s, frameSeq, k) === value)
  return { ok: value === sum, inseparable: value !== 0 && !matchesOneSource }
}

export const SOURCES = Object.keys(BASE)
