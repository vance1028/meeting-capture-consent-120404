// 控制面：JSON 数据报，承载拔插、来源标记、实体按键/电路回执、静音灯状态。
// 灯由设备本地独立驱动，网关经网络收到状态天然更晚——用 latencyMs 如实模拟。
import { createSocket } from 'node:dgram'

export async function openUdp(address = '127.0.0.1') {
  const socket = createSocket('udp4')
  await new Promise((resolve) => socket.bind(0, address, resolve))
  return socket
}

export function sendCtrl(socket, port, address, msg, latencyMs = 0) {
  if (!socket) return Promise.resolve()
  const buf = Buffer.from(JSON.stringify(msg))
  const safeSend = (sock, resolve, reject) => {
    try {
      sock.send(buf, port, address, (err) => (err ? resolve() : resolve()))
    } catch {
      resolve() // 拔插后套接字已关闭：迟到控制报文静默丢弃
    }
  }
  if (latencyMs <= 0) return new Promise((resolve, reject) => safeSend(socket, resolve, reject))
  return new Promise((resolve, reject) => {
    const sock = socket
    setTimeout(() => safeSend(sock, resolve, reject), latencyMs)
  })
}

export function parseCtrl(buf) {
  return JSON.parse(buf.toString('utf8'))
}
