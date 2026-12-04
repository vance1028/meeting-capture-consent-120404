import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('本机 UDP 保留 RTP 测试帧的字节',{timeout:3000},async t=>{
  const data=JSON.parse(await readFile(new URL('../data/inputs.json',import.meta.url),'utf8'))
  const raw=Buffer.from(data.rtp[0].hex,'hex')
  const rx=createSocket('udp4'), tx=createSocket('udp4')
  t.after(()=>{rx.close();tx.close()})
  rx.bind(0,'127.0.0.1')
  await once(rx,'listening')
  const received=once(rx,'message')
  tx.send(raw,rx.address().port,'127.0.0.1')
  assert.deepEqual((await received)[0],raw)
})
