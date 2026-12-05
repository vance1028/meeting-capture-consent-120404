// 实时/无障碍字幕终端：只接收字幕文本与有效范围，永远不接收原音 PCM 字节。
export class CaptionTerminal {
  constructor() {
    this.lines = []
  }
  emit(line) {
    const id = this.lines.length + 1
    this.lines.push({ id, ...line, text: `[字幕#${id}] 来源=${line.source} 有效范围ms=${line.rangeMs.map((v) => v.toFixed(2)).join('~')}` })
    return id
  }
  bySource(source) {
    return this.lines.filter((l) => l.source === source)
  }
}
