// 双端传输联调模拟：在 Node 里把「手机端滑窗发送器」和「手表端 receiver.js」对接起来，
// 用真实协议（song → chunk* → end → done）跑一遍完整传歌，校验字节一致性与分块/回执节奏。
// 注意：这里不含 BLE 时延，只验证协议正确性，并据此推算不同 RTT 下的吞吐。
// 运行：node test/sim-transfer.mjs [文件大小MB]
import assert from 'node:assert'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(here, '..', 'src', 'utils')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxwatch-sim-'))
const stubDir = path.join(tmp, 'stubs')
fs.mkdirSync(stubDir)
for (const f of ['interconnect.mjs', 'file.mjs', 'device.mjs']) {
  fs.copyFileSync(path.join(here, 'stubs', f), path.join(stubDir, f))
}
for (const f of ['b64.js', 'crc32.js', 'protocol.js', 'storage.js', 'api.js', 'fs.js', 'receiver.js']) {
  let code = fs.readFileSync(path.join(srcDir, f), 'utf8')
  code = code
    .replace(/from '@system\.interconnect'/g, "from './stubs/interconnect.mjs'")
    .replace(/from '@system\.file'/g, "from './stubs/file.mjs'")
    .replace(/from '@system\.device'/g, "from './stubs/device.mjs'")
  fs.writeFileSync(path.join(tmp, f), code)
}
const { __inst: ic } = await import(pathToFileURL(path.join(stubDir, 'interconnect.mjs')).href)
const { files } = await import(pathToFileURL(path.join(stubDir, 'file.mjs')).href)
const R = await import(pathToFileURL(path.join(tmp, 'receiver.js')).href)
const P = await import(pathToFileURL(path.join(tmp, 'protocol.js')).href)
const CH = P.CHUNK_RAW
const WINDOW = P.WINDOW
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms))

/* ---------------- 手机端发送器（镜像 WatchBridgeModule 的滑窗逻辑） ---------------- */

const tracker = { acked: 0, next: 0, errCode: null, lastProgressAt: Date.now(), id: '', total: 0 }
let sendFrames = 0

function onWatchReply(m) {
  if (!m || m.id !== tracker.id) return
  if (m.type === 'ack') {
    const s = Number(m.seq)
    if (s >= 0 && s + 1 > tracker.acked) {
      tracker.acked = Math.min(tracker.total, s + 1)
      tracker.lastProgressAt = Date.now()
    }
  } else if (m.type === 'nack') {
    const s = Number(m.seq)
    if (s >= 0 && s < tracker.next) tracker.next = Math.max(tracker.acked, s)
    tracker.lastProgressAt = Date.now()
  } else if (m.type === 'err') {
    tracker.errCode = m.code
  }
}

// 把 receiver 的回包接到手机端追踪器（同时保留在 ic.sent 里便于断言）
const originSend = ic.send.bind(ic)
ic.send = (opt) => {
  originSend(opt)
  onWatchReply(opt.data)
}

R.init()
await tick(20)

const toWatch = (m) => ic.onmessage({ data: JSON.stringify(m) })
const msg = (type, extra) => Object.assign({ app: P.APP_ID, v: P.VERSION, type }, extra || {})
const encode = (u8) => Buffer.from(u8).toString('base64')

async function sendSong(buf, id = 'sim1') {
  const size = buf.length
  const total = P.chunkTotal(size)
  tracker.id = id
  tracker.total = total
  tracker.acked = 0
  tracker.next = 0
  tracker.errCode = null
  tracker.lastProgressAt = Date.now()
  sendFrames = 0

  toWatch(msg('song', { id, name: '模拟歌曲', singer: '测试', ext: 'mp3', size }))
  for (let i = 0; i < 200 && ic.sent.length === 0; i++) await tick(1)
  const ack = ic.sent[ic.sent.length - 1]
  assert.equal(ack.type, 'song_ack', 'no song_ack')
  tracker.acked = tracker.next = Number(ack.seq || 0)
  assert.equal(Number(ack.total), total, 'total mismatch')

  const started = Date.now()
  let retries = 0
  let lastAcked = tracker.acked
  while (tracker.acked < total) {
    if (tracker.errCode) throw new Error('watch err: ' + tracker.errCode)
    if (tracker.acked > lastAcked) { lastAcked = tracker.acked; retries = 0 }
    if (tracker.next - tracker.acked < WINDOW && tracker.next < total) {
      const seq = tracker.next++
      const from = seq * CH
      const to = Math.min(size, from + CH)
      toWatch(msg('chunk', { id, seq, total, data: encode(buf.subarray(from, to)) }))
      sendFrames++
      continue
    }
    if (Date.now() - tracker.lastProgressAt > 4000) {
      retries++
      if (retries > 4) throw new Error('stalled, acked=' + tracker.acked + '/' + total)
      tracker.next = tracker.acked
      tracker.lastProgressAt = Date.now()
    }
    await tick(1)
  }
  const chunkMs = Date.now() - started

  toWatch(msg('end', { id }))
  for (let i = 0; i < 200; i++) {
    const last = ic.sent[ic.sent.length - 1]
    if (last && last.type === 'done' && last.id === id) break
    await tick(1)
  }
  const done = ic.sent[ic.sent.length - 1]
  assert.equal(done.type, 'done', 'no done: ' + JSON.stringify(done))
  return { total, frames: sendFrames, chunkMs }
}

/* ---------------- 跑一遍 ---------------- */

const mb = Number(process.argv[2] || 3)
const size = Math.floor(mb * 1024 * 1024)
const buf = crypto.randomBytes(size)
const t0 = Date.now()
const r = await sendSong(buf)
const wall = Date.now() - t0

const got = files.get(P.musicUri('sim1', 'mp3'))
assert.ok(got, 'file missing on watch')
assert.equal(got.length, size, `size mismatch ${got.length} vs ${size}`)
assert.ok(got.equals(buf), 'bytes mismatch')
assert.equal(R.getState().library.length, 1)

const kb = size / 1024
console.log(`OK  文件 ${(size / 1048576).toFixed(2)} MB 一致`)
console.log(`    分块 ${r.total} 个 × ${CH} B，窗口 ${WINDOW}，实际发出 ${r.frames} 帧`)
console.log(`    模拟耗时 ${wall} ms（Node 内部开销，不含 BLE）`)
const rounds = Math.ceil(r.total / WINDOW)
for (const rtt of [20, 40, 60, 100]) {
  const sec = (rounds * rtt) / 1000
  console.log(`    RTT ${rtt}ms 估算：${sec.toFixed(2)} s → ${(kb / sec).toFixed(0)} KB/s`)
}
const oldFrames = Math.ceil(size / 6144)
const oldSec = (oldFrames * 60) / 1000
console.log(`    对照旧方案（6144B 停等，60ms/帧）：${oldSec.toFixed(1)} s → ${(kb / oldSec).toFixed(0)} KB/s`)

process.exit(0)
