// 合成会议台架装配与场景主控。
// 所有拾音器各持真实 UDP 套接字实际发帧/拔插；台架以 5ms（40 点/帧 @8kHz）节拍驱动，
// 事件时刻对齐 data/inputs.json 的 grants/hardware/captureMix/clockAnchor。
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { BenchClock, ClockAnchors } from './clock.mjs'
import { Gateway } from './gateway.mjs'
import { ConsentTimeline } from './consent.mjs'
import { Ledger } from './ledger.mjs'
import { DesktopMic, LegacyMixBox, SplitBox } from './device.mjs'
import { Policy } from './policy.mjs'
import { CaptionTerminal } from './caption-terminal.mjs'
import { ArchiveTerminal } from './archive-terminal.mjs'
import { Host } from './host.mjs'
import { Clerk } from './clerk.mjs'
import { FRAME_MS, pcmBuffer } from './rtp.mjs'
import { synthFrame } from './synth.mjs'
import { VirtualScheduler } from './scheduler.mjs'

const HOST = '127.0.0.1'
const TICK_MS = FRAME_MS // 40 点 @8000Hz = 5ms

export async function buildBench(outDir) {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const clock = new BenchClock()
  const scheduler = new VirtualScheduler()
  const gateway = new Gateway(clock)
  await gateway.start()

  const consent = new ConsentTimeline()
  const ledger = new Ledger()
  const caption = new CaptionTerminal()
  const archive = new ArchiveTerminal(join(outDir, 'archive'))
  const policy = new Policy({ clock, consent, ledger, captionTerminal: caption, archiveTerminal: archive })
  policy.attach(gateway)

  // 观看者授权（谁能试听哪一路），与“发言人是否同意留存”是两件独立的事
  const viewerGrants = {
    'short-room': new Set(['D', 'I', 'R', 'M0mix']),
    intern: new Set(['R']),
  }
  const authorize = (viewer, chunk) => {
    const allowed = viewerGrants[viewer]
    if (!allowed) return false
    if (chunk.provenance === 'mix-unverified' || chunk.inputs) {
      // 混音块：观看者须被授权听全部输入，且至少有一个输入
      return chunk.inputs.length > 0 && chunk.inputs.every((s) => allowed.has(s))
    }
    return allowed.has(chunk.source)
  }
  const host = new Host({ consent, policy, ledger })
  const clerk = new Clerk({ policy, archive, ledger, authorize })

  // ---- 设备（独立套接字、独立 SSRC/boot） ----
  const micD = new DesktopMic({ id: 'mic-D', source: 'D', clock, gateway, scheduler, label: '桌面拾音器D' })
  const micI = new DesktopMic({ id: 'mic-I', source: 'I', clock, gateway, scheduler, label: '桌面拾音器I（实体静音钮）', lampLatencyMs: 30 })
  const m0 = new LegacyMixBox({ id: 'M0', mixSource: 'M0mix', inputs: ['D', 'I'], clock, gateway, scheduler, label: '旧落地盒（仅混合一路）' })
  const m1 = new SplitBox({ id: 'M1', sources: ['D'], clock, gateway, scheduler, label: '新落地盒M1（可分轨，会重启）' })
  const m2 = new SplitBox({ id: 'M2', sources: ['R'], clock, gateway, scheduler, label: '新落地盒M2（远程/同传）' })
  const devices = { micD, micI, m0, m1, m2 }

  // 台架自生成的时钟锚点（lo/hi 带 1~9ms 重建不确定度）
  const synthAnchor = (source, boot, ssrc, sample, lo, hi) => {
    const a = { source, boot, ssrc, sample, lo, hi }
    gateway.addAnchor(a)
    return a
  }

  const timers = []
  const at = (tMs, fn) => timers.push({ fireAt: tMs, fn, fired: false })
  const END_MS = 430
  // 节拍对齐的确定性虚拟时钟：每个节拍推进虚拟时刻，先跑设备延迟动作，再发帧、再触发场景事件，
  // UDP 只作传输载体；网关收到的台架时刻即虚拟时刻，运行间结果完全确定。
  const start = () => {
    clock.start()
    let virtual = 0
    return new Promise((resolve) => {
      const step = () => {
        if (virtual >= END_MS) return resolve()
        virtual += TICK_MS
        clock.setVirtual(virtual)
        scheduler.advance(virtual) // 设备侧延迟动作（灯/电路/迟到帧/控制延迟）
        for (const dev of Object.values(devices)) dev.tick(virtual)
        gateway.drain() // 同步处理本节拍报文，处理时刻 = 虚拟时刻
        for (const tm of timers) if (!tm.fired && virtual >= tm.fireAt) {
          tm.fired = true
          tm.fn(virtual)
        }
        setTimeout(step, TICK_MS)
      }
      setTimeout(step, TICK_MS)
    })
  }
  const stop = () => {}

  // 显式关闭全部 UDP 套接字，避免设备持续在线使事件循环不空、进程不退
  const teardown = async () => {
    for (const dev of Object.values(devices)) {
      dev.plugged = false
      await dev.closeSockets()
    }
    await gateway.stop()
  }

  return { clock, scheduler, gateway, consent, ledger, caption, archive, policy, host, clerk, devices, at, start, stop, teardown, outDir, synthAnchor, timers, TICK_MS, END_MS }
}

// 完整场景：权限提交 -> 先字幕 -> 录音 -> 静音/撤回/接线/重启 -> 两次试听/下载 -> 依据查询
export async function runScenario(b, fixture) {
  const { at, devices: d, host, clerk, synthAnchor, gateway, clock } = b
  const t = (x) => x

  // 初始权限：D/I/R 均 live+caption+archive（I 在 127 撤回 archive，见下）
  at(0, () => host.submitGrants(fixture.grants, 0))

  // ---- 上线拔插（真实套接字 + 来源标记 + 实体回执） ----
  at(5, async () => {
    await d.micD.plug(5, { boot: 'd1', ssrc: 11, rtpTs: 0 })
    synthAnchor('D', 'd1', 11, 0, 4, 6)
  })
  at(5, async () => {
    await d.micI.plug(5, { boot: 'i1', ssrc: 12, rtpTs: 0 })
    synthAnchor('I', 'i1', 12, 0, 4, 6)
  })
  at(5, async () => {
    await d.m2.plug(5, { R: { boot: 'r1', ssrc: 13, rtpTs: 0 } })
    synthAnchor('R', 'r1', 13, 0, 4, 6)
    d.m2.readyReceipt(7, 'R', 5)
  })
  // 旧盒 M0：5~186 混合一路（captureMix[0]）
  at(5, async () => {
    await d.m0.plug(5, { boot: 'v9', ssrc: 21, rtpTs: 0 })
    synthAnchor('M0mix', 'v9', 21, 0, 4, 6)
  })
  // 新盒 M1 首次接线 170（captureMix[1]），首次帧 RTP 时间戳按 clockAnchor 反推为 24
  at(170, async () => {
    await d.m1.plug(170, { D: { boot: 'b4', ssrc: 17, rtpTs: 24, seq: 23 } })
    gateway.addAnchor(fixture.clockAnchor[0]) // 125~129 窗口、sample 800
  })

  // ---- 先有短段现场字幕（录音尚未开始） ----
  at(40, () => b.ledger.add('phase', { name: 'caption-only', at: 40 }))

  // ---- 主持人触发录音段 R1 ----
  at(60, () => host.startRecord('R1', 60))

  // I 的实体静音钮：灯 133 本地先亮（网关 158 才学到），电路 150 才真实切断
  at(133, () => d.micI.pressMuteButton(133, 150))
  // 让 145~150 这一帧跨真实静音边界：tick 在整 5ms，电路切于 150
  // 撤回留存同意但保留实时与无障碍字幕（fixture grants[2]，effective=127）
  at(127, () => host.submitGrants([{ source: 'I', modes: ['live', 'caption'], effective: 127 }], 127))

  // 旧盒 M0 拔出于接线变化（186）
  at(186, () => d.m0.unplug(186))
  // M1 在 171 实体确认分轨（SPLIT_ACTUAL）；此前帧须暂存等回执
  at(171, () => d.m1.confirmSplit(171, 'D'))
  // M1 于 183~192 重启：新 boot b5，时钟重建、RTP 时间戳归零，ssrc 17 复用
  at(185, async () => {
    await d.m1.reboot(185, 'b5', { D: { boot: 'b5', ssrc: 17, rtpTs: 0, seq: 0 } }, {
      lateFrame: {
        ssrc: 17, seq: 30, rtpTs: 820,
        payload: pcmBuffer(synthFrame('D', 6).map((v) => -v)), // 旧会话迟到帧：数值不符合新会话公式
        delayMs: 12,
      },
    })
    gateway.addAnchor(fixture.clockAnchor[1]) // sample 0 -> lo 183 hi 192
  })
  at(194, () => d.m1.readyReceipt(194, 'D', 185))

  // R1 结束
  at(260, () => host.stopRecord('R1', 260))

  // ---- 第一次试听（接线变化前的合法前段仍可查依据；I 已撤回） ----
  at(270, () => {
    b.audition1 = clerk.audition({ viewer: 'short-room', source: 'I', now: 270 })
    b.audition1D = clerk.audition({ viewer: 'short-room', source: 'D', now: 270 })
    b.auditionDenied = clerk.audition({ viewer: 'intern', source: 'D', now: 270 })
    b.sealedDecision = clerk.requestSealed(fixture.sealed[0], 270)
  })

  // ---- 录音段 R2：分轨先行发布的风险点——M2 就绪回执未到前必须暂存 ----
  at(300, () => host.startRecord('R2', 300))
  // 模拟 M2 一次拔插：先拔、稍后重插，重插后才有实体就绪回执
  at(305, () => d.m2.unplug(305))
  at(320, async () => {
    await d.m2.plug(320, { R: { boot: 'r2', ssrc: 14, rtpTs: 0 } })
    synthAnchor('R', 'r2', 14, 0, 319, 321)
  })
  at(340, () => d.m2.readyReceipt(340, 'R', 320))
  at(400, () => host.stopRecord('R2', 400))

  // ---- 接线变化后再尝试一次试听 ----
  at(415, () => {
    b.audition2 = clerk.audition({ viewer: 'short-room', source: 'I', now: 415 })
    b.audition2R = clerk.audition({ viewer: 'short-room', source: 'R', now: 415 })
    b.missing = clerk.missingBasis()
    b.continuable = clerk.continuable(415)
    b.board = host.routeBoard()
  })
  at(430, () => {})
}

export async function settle(b, quietMs = 120) {
  await new Promise((r) => setTimeout(r, quietMs))
}

export function writeOutputs(b) {
  b.ledger.writeNdjson(join(b.outDir, 'ledger.ndjson'))
  writeFileSync(join(b.outDir, 'caption-lines.json'), JSON.stringify(b.caption.lines, null, 2))
  writeFileSync(join(b.outDir, 'route-board.json'), JSON.stringify(b.board ?? b.host.routeBoard(), null, 2))
  return b.outDir
}
