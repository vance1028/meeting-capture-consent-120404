// 台架入口：启动真实 UDP 设备跑完完整场景，从交付端字节与合成帧来源核验实际结果，
// 并由记录员查询未取得的依据与可继续操作。任一断言失败则进程退出码非 0。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { buildBench, runScenario, settle, writeOutputs } from '../lib/bench.mjs'
import { decodePcm } from '../lib/rtp.mjs'
import { verifyIndependentSample, verifyMixSample, isSilence } from '../lib/synth.mjs'

const OUT = new URL('../out/', import.meta.url).pathname
const fixture = JSON.parse(await readFile(new URL('../data/inputs.json', import.meta.url), 'utf8'))

const checks = []
function check(name, fn) {
  try {
    fn()
    checks.push({ name, ok: true })
  } catch (err) {
    checks.push({ name, ok: false, message: err.message })
  }
}

const b = await buildBench(OUT)
runScenario(b, fixture)
await b.start()
await settle(b, 150)
b.stop()
writeOutputs(b)
const { policy, archive, caption, ledger, clerk } = b
const chunks = archive.chunks

// 1) 先字幕后录音：字幕存在于录音段之前，且字幕终端没有任何 PCM 字节字段
check('字幕先行且字幕终端不含原音字节', () => {
  assert(caption.lines.length > 0, '应产生字幕')
  const firstCap = caption.lines[0]
  assert(firstCap.rangeMs[1] <= 60, '最早字幕应在录音开始(60)之前')
  for (const l of caption.lines) assert(!('pcm' in l) && !('bytes' in l), '字幕行不得携带音频字节')
})

// 2) I 的跨边界帧：145~150 帧内前半有声、电路切断后为物理静音 0
check('跨实际静音边界帧被逐样点切断（灯晚于电路不影响判定）', () => {
  const iChunks = chunks.filter((c) => c.source === 'I' && c.provenance === 'independent')
  assert(iChunks.length > 0, 'I 应有独立留存分块')
  const last = iChunks.at(-1)
  const pcm = decodePcm(readFileSync(join(OUT, 'archive', last.file)))
  assert(pcm.length > 0)
  // 找到该来源最后一个跨边界分块：其末端不应越过 actualAt=150
  assert(last.rangeMs[1] <= 150 + 1, `留存范围 ${last.rangeMs} 越过电路静音点 150`)
  // 静音后 I 的字幕也应停止（150 之后无 I 独立字幕）
  assert(!caption.lines.some((l) => (l.source === 'I') && l.rangeMs[0] >= 150), '电路静音后不得继续出 I 字幕')
  const lamp = ledger.where((e) => e.type === 'ctrl').map((e) => e.msg).find((m) => m.type === 'LAMP')
  const actual = ledger.where((e) => e.type === 'ctrl').map((e) => e.msg).find((m) => m.type === 'MUTE_ACTUAL')
  const lampRecv = ledger.where((e) => e.type === 'ctrl').find((e) => e.msg === lamp).receivedAt
  const actualRecv = ledger.where((e) => e.type === 'ctrl').find((e) => e.msg === actual).receivedAt
  assert(lamp && actual && lamp.observedAt < actual.at, '灯(133)应早于电路(150)')
  assert(lampRecv > actualRecv, '网关收到灯状态应晚于收到电路确认（灯由本地独立驱动）')
})

// 3) I 撤回 archive：127 后不再新增 I 独立留存，但实时/字幕许可仍在
check('撤回留存后实时与字幕继续、原音不再留存', () => {
  const after = chunks.filter((c) => c.source === 'I' && c.provenance === 'independent' && c.rangeMs[0] >= 127)
  assert.equal(after.length, 0, '127 之后不得新增 I 独立留存')
  const boardI = b.board.find((x) => x.source === 'I')
  assert.equal(boardI.archive, false)
  assert.equal(boardI.live, true)
  assert.equal(boardI.caption, true)
})

// 4) 旧盒混音：标注 mix-unverified，且 I 撤回/静音后整段混音停止留存
check('混音诚实标注不可分范围且任一人撤回即停', () => {
  const mix = chunks.filter((c) => c.provenance === 'mix-unverified')
  assert(mix.length > 0, '旧盒应产出混音留存')
  for (const c of mix) {
    assert.deepEqual(c.inputs, ['D', 'I'])
    assert.match(c.basis.mixScope, /inseparable/)
    assert(c.rangeMs[1] <= 127 + 1, `混音留存 ${c.rangeMs} 不得越过 I 撤回点 127`)
  }
  const denials = ledger.filter('deny')
  assert(denials.some((e) => e.reason === 'D_NO_ARCHIVE_CONSENT' || e.reason === 'D_MIX_INSEPARABLE'), '应有混音被拒记录')
})

// 5) M1 分轨：171 实体确认前暂存、确认后释放，且不发布未实切的分轨
check('分轨须等实体回执，暂存帧在回执后按当前同意释放', () => {
  const held = ledger.filter('deny').filter((e) => e.reason === 'HELD_AWAITING_PHYSICAL')
  assert(held.length > 0, 'M1 实体确认前应有暂存')
  const released = ledger.filter('hold.released')
  assert(released.length > 0, '回执到达后应释放暂存')
  const dSplit = chunks.filter((c) => c.boot === 'b4' || c.boot === 'b5')
  assert(dSplit.length > 0, 'M1 应交付 D 独立分轨')
  for (const c of dSplit) assert(c.basis.gate.ready === true, '交付分块的闸门必须已开')
})

// 6) 重启重叠：b4 迟到帧被隔离，b5 帧正常交付
check('重启后旧会话迟到/重叠帧隔离，新会话时钟重建后正常', () => {
  const late = ledger.filter('deny').filter((e) => e.reason === 'Q_LATE_PRIOR_SESSION')
  assert(late.length >= 1, '应隔离至少一个旧会话迟到帧')
  const b5 = chunks.filter((c) => c.boot === 'b5')
  assert(b5.length > 0, 'b5 新会话应有交付')
  const b4 = chunks.filter((c) => c.boot === 'b4')
  assert(b4.length > 0, 'b4 前段交付应保留')
  // 隔离帧的负样点绝不能出现在任何交付字节里
  for (const c of chunks) {
    const pcm = decodePcm(readFileSync(join(OUT, 'archive', c.file)))
    for (const v of pcm) assert(v >= 0, '隔离帧的负样点泄漏到了交付文件')
  }
})

// 7) 交付字节逐样点可核验来源（独立分轨）
check('独立分轨每个字节可对回来源/帧序/样点序', () => {
  const indep = chunks.filter((c) => c.provenance === 'independent')
  assert(indep.length > 0)
  for (const c of indep) {
    const pcm = decodePcm(readFileSync(join(OUT, 'archive', c.file)))
    // 分块是某帧 [i0,i1) 的切片：以帧内起点反推样点序，逐点核验公式
    const basis = c.basis
    assert(basis.consentSnapshot[c.source]?.includes('archive'), '交付依据须含 archive 同意快照')
    let matchedAny = false
    for (let startK = 0; startK < 40 && !matchedAny; startK++) {
      let ok = true
      for (let k = 0; k < pcm.length; k++) {
        if (isSilence(pcm[k])) continue
        if (!verifyIndependentSample(pcm[k], c.source, c.seq, startK + k)) { ok = false; break }
      }
      if (ok) matchedAny = true
    }
    assert(matchedAny, `分块 ${c.id} 来源核验失败`)
  }
})

// 8) 混音字节不可由任一单路公式解释（诚实范围）
check('混音样点无法拆回单路，范围如实标注', () => {
  const mix = chunks.filter((c) => c.provenance === 'mix-unverified')
  for (const c of mix) {
    const pcm = decodePcm(readFileSync(join(OUT, 'archive', c.file)))
    const v = pcm.find((x) => !isSilence(x))
    if (v == null) continue
    const single = ['D', 'I'].some((s) => verifyMixSample(v, [s], c.seq, 0).ok)
    assert.equal(single, false, '混音值不应等于任一单路合成值')
  }
})

// 9) 试听/下载：合法前段依据可查；撤回后该路当前不可下载；越权观看者被拒；sealed 拒绝
check('试听按当下授权与实际切换决定，历史依据仍可审计', () => {
  // I：所有分块当前都不可继续下载（archive 已撤回），但 historicalBasis 仍在
  for (const it of b.audition1.result) {
    assert.equal(it.canDownload, false)
    assert(it.historicalBasis.consentSnapshot, '历史依据快照必须保留')
  }
  // D：授权观看者可下载
  assert(b.audition1D.result.some((x) => x.canDownload), 'D 应仍可由授权同事试听')
  // intern 未被授权听 D：有分块则全部越权拒绝，无分块则结果为空
  assert(b.auditionDenied.result.every((x) => x.reject === 'VIEWER_NOT_AUTHORIZED'))
  for (const it of b.auditionDenied.result) assert.equal(it.authorized, false)
  // sealed 仅审计
  assert.equal(b.sealedDecision.reject, 'SEALED_AUDIT_ONLY')
})

// 10) 第二次试听（接线变化后）：R 独立线路全程可用，I 仍仅实时
check('接线变化后再次试听反映真实闸门与同意', () => {
  assert(b.audition2.result.every((x) => x.canDownload === false), 'I 仍不可下载')
  const rOk = b.audition2R.result.filter((x) => x.canDownload)
  assert(rOk.some((x) => x.source === 'R'), 'R 独立线路应可试听')
})

// 11) 未取得的依据与可继续操作
check('记录员可查未取得依据与可继续操作', () => {
  assert(b.missing.denials.length > 0, '应列出被拒/暂存依据')
  const contI = b.continuable.find((x) => x.source === 'I')
  // I 已撤回 archive 且电路静音：不再有可留存/可出字幕的有效音，但发言许可仍含 live/caption
  assert.equal(contI.archive, false)
  assert.equal(b.board.find((x) => x.source === 'I').caption, true, 'I 的 caption 许可仍保留')
  assert.equal(b.board.find((x) => x.source === 'I').live, true, 'I 的 live 许可仍保留')
  assert.match(contI.note, /实时|留存|静音/)
  const contR = b.continuable.find((x) => x.source === 'R')
  assert.equal(contR.archive, true, 'R 独立线路应可继续留存')
  assert.equal(contR.liveCall, true)
})

// 12) 路由台席：哪路音可用于何种用途， provenance 与闸门状态如实
check('主持人台席可见各路可用性、来源类型与闸门', () => {
  const sources = Object.fromEntries(b.board.map((x) => [x.source, x]))
  assert(sources.M0mix.provenance === 'mix' || chunks.some((c) => c.source === 'M0mix'))
  assert.equal(sources.D.gateOpen, true)
  assert.equal(sources.R.gateOpen, true)
  assert(sources.I.indicatorMuted === true && sources.I.circuitMuted === true)
})

// 13) 只准实时的声源绝不进入留存终端：全部分块来源都在交付当下持 archive 同意
check('留存终端不存在未同意原音', () => {
  for (const c of chunks) {
    for (const [s, modes] of Object.entries(c.basis.consentSnapshot)) {
      assert(modes.includes('archive'), `${c.id} 的来源 ${s} 交付时缺 archive 同意`)
    }
  }
})

// ---- 控制台报告 ----
const pass = checks.filter((c) => c.ok).length
console.log('\n=== 合成会议台架运行结果 ===')
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : ` — ${c.message}`}`)
console.log(`\n交付分块 ${chunks.length} 个；字幕 ${caption.lines.length} 行；账本事件 ${ledger.events.length} 条；目录 ${OUT}`)
console.log('被拒/暂存原因分布：', tally(ledger.filter('deny').map((e) => e.reason)))
if (pass !== checks.length) {
  console.error(`\n${checks.length - pass} 项核验失败`)
  process.exitCode = 1
} else {
  console.log(`\n全部 ${checks.length} 项核验通过。`)
}

await b.teardown()
setTimeout(() => process.exit(process.exitCode ?? 0), 50)

function tally(arr) {
  return arr.reduce((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {})
}
