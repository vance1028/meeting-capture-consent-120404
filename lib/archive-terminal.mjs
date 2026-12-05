// 留存终端：只写策略放行的样点。每个分块落 PCM 字节、保存交付依据与哈希，
// 使交付端能逐字节核验来源，并让记录员追溯“当时凭什么交付”。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashBytes } from './ledger.mjs'

export class ArchiveTerminal {
  constructor(outDir) {
    this.outDir = outDir
    this.chunks = []
    mkdirSync(outDir, { recursive: true })
  }

  writeSpan(opts) {
    const { recordId, trackKey, source, provenance, inputs, boot, seq, samples, rangeMs, basis } = opts
    const id = this.chunks.length + 1
    const pcm = Buffer.from(Int16Array.from(samples).buffer)
    const file = `chunk-${String(id).padStart(4, '0')}-${recordId}-${source.replace(':', '_')}.pcm`
    writeFileSync(join(this.outDir, file), pcm)
    const chunk = {
      id, recordId, trackKey, source, provenance, inputs: inputs ?? null,
      boot, seq, rtpSeq: opts.rtpSeq ?? null, rangeMs, sampleCount: samples.length, file,
      sha256: hashBytes(pcm), basis,
    }
    this.chunks.push(chunk)
    writeFileSync(join(this.outDir, 'manifest.json'), JSON.stringify(this.chunks, null, 2))
    return chunk
  }

  spansFor(source) {
    // 独立分轨按来源精确匹配；混音块是独立的虚拟来源，不得混入单路查询
    return this.chunks.filter((c) => c.source === source)
  }

  // 下载评估：只返回依据在请求当下仍成立的分块；撤回后的新范围不会出现在结果里。
  // 已合法交付的历史分块保留其交付时依据快照，可审计但按当下授权决定能否继续下载。
  downloadable({ source, viewer, now, isViewerAuthorized, consent, hardwareAt }) {
    return this.spansFor(source).map((c) => {
      const [from, to] = c.rangeMs
      const authorized = isViewerAuthorized(viewer, c)
      let currentlyRetainable = true
      const reasons = []
      for (const s of c.inputs ?? [c.source]) {
        if (!consent.allows(s, 'archive', now)) {
          currentlyRetainable = false
          reasons.push(`来源 ${s} 当前无 archive 许可`)
        }
        if (hardwareAt?.(s)?.actualMuted) reasons.push(`来源 ${s} 电路静音`)
      }
      const inDeliveredHistory = true // 已交付事实不变；变化的是“能否继续下载”
      return {
        chunkId: c.id, source: c.source, provenance: c.provenance, rangeMs: c.rangeMs,
        viewer, authorized, currentlyRetainable, reasons,
        canDownload: authorized && currentlyRetainable,
        historicalBasis: c.basis, inDeliveredHistory,
      }
    })
  }
}
