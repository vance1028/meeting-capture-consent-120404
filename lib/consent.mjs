// 每一路当前发言许可：live（实时通话）、caption（含无障碍字幕）、archive（留存/试听/下载）。
// 撤回只对 effective 之后生效；历史音段按其交付当时的依据保存，不追溯改写。
export class ConsentTimeline {
  constructor(grants = []) {
    this.grants = grants.map((g) => ({ ...g, modes: [...g.modes] })).sort((a, b) => a.effective - b.effective)
  }
  apply(grant) {
    this.grants.push({ ...grant, modes: [...grant.modes] })
    this.grants.sort((a, b) => a.effective - b.effective)
  }
  // t 时刻生效的许可集合（主持人可重发整段权限，后发覆盖）
  modesAt(source, t) {
    let modes = null
    for (const g of this.grants) if (g.source === source && g.effective <= t) modes = new Set(g.modes)
    return modes ?? new Set()
  }
  allows(source, mode, t) {
    return this.modesAt(source, t).has(mode)
  }
  // 给定区间内某用途被许可的子区间列表（用于撤回后把音段切开）
  allowedRanges(source, mode, from, to) {
    const cuts = [from, to]
    for (const g of this.grants) {
      if (g.source !== source) continue
      if (g.effective > from && g.effective < to) cuts.push(g.effective)
    }
    cuts.sort((a, b) => a - b)
    const ranges = []
    for (let i = 0; i < cuts.length - 1; i++) {
      const [a, b] = [cuts[i], cuts[i + 1]]
      if (b <= a) continue
      if (this.allows(source, mode, (a + b) / 2)) ranges.push([a, b])
    }
    return ranges
  }
}
