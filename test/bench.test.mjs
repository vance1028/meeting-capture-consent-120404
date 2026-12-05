// 台架端到端语义测试：真实 UDP 设备 + 确定性虚拟时钟，覆盖静音双时点、撤回切分、
// 混音诚实范围、实体回执闸门、重启迟到帧隔离、试听授权与字节级来源核验。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { buildBench, runScenario, settle, writeOutputs } from '../lib/bench.mjs'
import { decodePcm } from '../lib/rtp.mjs'
import { verifyIndependentSample, isSilence } from '../lib/synth.mjs'

const fixture = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))
const outDir = mkdtempSync(join(tmpdir(), 'bench-'))

let b
before(async () => {
  b = await buildBench(outDir)
  runScenario(b, fixture)
  await b.start()
  await settle(b, 150)
  writeOutputs(b)
})
after(async () => {
  await b.teardown()
  rmSync(outDir, { recursive: true, force: true })
})

test('先字幕后录音，字幕终端不含原音字节', () => {
  const first = b.caption.lines[0]
  assert(first.rangeMs[1] <= 60)
  for (const l of b.caption.lines) assert(!('pcm' in l) && !('bytes' in l))
})

test('跨实际静音边界逐样点切断，灯由本地独立驱动且网关晚知', () => {
  const iChunks = b.archive.chunks.filter((c) => c.source === 'I' && c.provenance === 'independent')
  assert(iChunks.at(-1).rangeMs[1] <= 151)
  const ctrls = b.ledger.filter('ctrl')
  const lamp = ctrls.find((e) => e.msg.type === 'LAMP')
  const actual = ctrls.find((e) => e.msg.type === 'MUTE_ACTUAL')
  assert(lamp.msg.observedAt < actual.msg.at)
  assert(lamp.receivedAt > actual.receivedAt)
})

test('I 撤回 archive 后实时/字幕许可仍在、不再新增留存', () => {
  assert.equal(b.archive.chunks.filter((c) => c.source === 'I' && c.rangeMs[0] >= 127).length, 0)
  const boardI = b.board.find((x) => x.source === 'I')
  assert.equal(boardI.archive, false)
  assert.equal(boardI.live, true)
  assert.equal(boardI.caption, true)
})

test('旧盒混音标注不可分，任一人撤回即停止留存', () => {
  const mix = b.archive.chunks.filter((c) => c.provenance === 'mix-unverified')
  assert(mix.length > 0)
  for (const c of mix) {
    assert.deepEqual(c.inputs, ['D', 'I'])
    assert.match(c.basis.mixScope, /inseparable/)
    assert(c.rangeMs[1] <= 128)
  }
})

test('分轨等实体回执：先暂存后释放，未实切不发布', () => {
  assert(b.ledger.filter('deny').some((e) => e.reason === 'HELD_AWAITING_PHYSICAL'))
  assert(b.ledger.filter('hold.released').length > 0)
  for (const c of b.archive.chunks.filter((c) => c.boot === 'b4' || c.boot === 'b5')) {
    assert.equal(c.basis.gate.ready, true)
  }
})

test('重启后旧会话迟到帧隔离且负样点不泄漏，新会话正常交付', () => {
  assert(b.ledger.filter('deny').some((e) => e.reason === 'Q_LATE_PRIOR_SESSION'))
  assert(b.archive.chunks.some((c) => c.boot === 'b4') && b.archive.chunks.some((c) => c.boot === 'b5'))
  for (const c of b.archive.chunks) {
    const pcm = decodePcm(readFileSync(join(outDir, 'archive', c.file)))
    for (const v of pcm) assert(v >= 0)
  }
})

test('独立分轨字节可对回来源/帧序/样点序，且交付依据含 archive 快照', () => {
  for (const c of b.archive.chunks.filter((c) => c.provenance === 'independent')) {
    const pcm = decodePcm(readFileSync(join(outDir, 'archive', c.file)))
    assert(c.basis.consentSnapshot[c.source].includes('archive'))
    let matched = false
    for (let startK = 0; startK < 40 && !matched; startK++) {
      let ok = true
      for (let k = 0; k < pcm.length; k++) {
        if (isSilence(pcm[k])) continue
        if (!verifyIndependentSample(pcm[k], c.source, c.seq, startK + k)) { ok = false; break }
      }
      if (ok) matched = true
    }
    assert(matched, `分块 ${c.id} 来源核验失败`)
  }
})

test('试听按当下授权决定，历史依据可审计，sealed 仅审计不可下载', () => {
  assert(b.audition1.result.every((x) => x.canDownload === false && x.historicalBasis.consentSnapshot))
  assert(b.audition1D.result.some((x) => x.canDownload))
  assert(b.auditionDenied.result.every((x) => x.authorized === false))
  assert.equal(b.sealedDecision.reject, 'SEALED_AUDIT_ONLY')
})

test('接线变化后再次试听：R 独立线路可用，I 仍不可下载', () => {
  assert(b.audition2.result.every((x) => x.canDownload === false))
  assert(b.audition2R.result.some((x) => x.canDownload && x.source === 'R'))
})

test('记录员可查未取得依据与可继续操作', () => {
  assert(b.missing.denials.length > 0)
  const contR = b.continuable.find((x) => x.source === 'R')
  assert.equal(contR.archive, true)
  const contI = b.continuable.find((x) => x.source === 'I')
  assert.equal(contI.archive, false)
})
