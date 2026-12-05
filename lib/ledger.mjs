// 只追加的审计账本：设备来件、策略判定、交付与拒绝都留痕，可回答“哪段确已交付给谁、依据什么”。
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'

export class Ledger {
  constructor() {
    this.events = []
  }
  add(type, detail) {
    const seq = this.events.length + 1
    const ev = { seq, type, ...detail }
    this.events.push(ev)
    return ev
  }
  filter(type) {
    return this.events.filter((e) => e.type === type)
  }
  where(pred) {
    return this.events.filter(pred)
  }
  writeNdjson(path) {
    writeFileSync(path, this.events.map((e) => JSON.stringify(e)).join('\n') + '\n')
  }
}

export function hashBytes(buf) {
  return createHash('sha256').update(buf).digest('hex')
}
