// 确定性虚拟调度器：所有设备延迟动作（静音灯、电路切断、控制面延迟、迟到帧）都挂在虚拟时间轴上，
// 由台架节拍统一触发，避免墙钟 setTimeout 抖动造成的运行间不确定。
export class VirtualScheduler {
  constructor() {
    this.jobs = []
    this.now = 0
  }
  // 在虚拟时刻 at 执行（同一时刻按注册顺序）
  scheduleAt(at, fn) {
    this.jobs.push({ at, fn, cancelled: false })
  }
  // 相对当前虚拟时刻 delayMs 后执行
  scheduleAfter(delayMs, fn) {
    this.scheduleAt(this.now + delayMs, fn)
  }
  advance(toMs) {
    this.now = toMs
    const due = this.jobs.filter((j) => !j.cancelled && j.at <= toMs).sort((a, b) => a.at - b.at)
    for (const j of due) {
      j.cancelled = true
      j.fn()
    }
  }
}
