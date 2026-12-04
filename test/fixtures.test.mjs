import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('资料包含相应设备状态与组合边界',async () => {
  const d=JSON.parse(await readFile(new URL('../data/inputs.json',import.meta.url),'utf8'))
  const [a,b]=d.rtp.map(r=>Buffer.from(r.hex,'hex'))
  assert.equal(a.readUInt16BE(2),b.readUInt16BE(2))
  assert.notEqual(a.readUInt32BE(4),b.readUInt32BE(4))
  assert(d.captureMix[0].inputs.includes('I'))
  assert(d.hardware[0].at<d.hardware[1].at)
  assert(d.grants[2].effective<d.hardware[1].at)
  assert(!d.grants[2].modes.includes('archive'))
})
