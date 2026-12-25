// 背压 ack 与存储预检的回归测试：
//   1) 写盘慢于收包时，延迟 ack 把 pending 锁住（不能每块都立刻 ack），写完后再补发 ack 继续推进
//   2) 手表剩余空间不足 → song 直接回 err(no_space)，不开始传
// 运行：node test/backpressure.test.mjs
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(here, '..', 'src', 'utils')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxwatch-bp-'))
const stubDir = path.join(tmp, 'stubs')
fs.mkdirSync(stubDir)

// interconnect 桩（与 receiver-fixes 一致）
fs.copyFileSync(path.join(here, 'stubs', 'interconnect.mjs'), path.join(stubDir, 'interconnect.mjs'))

// device 桩：可用空间从 globalThis.__free 读，测试里随时改
fs.writeFileSync(path.join(stubDir, 'device.mjs'), `
export default {
  getTotalStorage(o) { o && o.success && o.success({ totalStorage: 1907 * 1024 * 1024 }) },
  getAvailableStorage(o) {
    const free = globalThis.__free == null ? 1024 * 1024 * 1024 : globalThis.__free
    setTimeout(() => { o && o.success && o.success({ availableStorage: free }) }, 2)
  }
}
`)

// file 桩：writeArrayBuffer 故意慢 600ms 才回调 success，模拟 flash 写入慢于收包
fs.writeFileSync(path.join(stubDir, 'file.mjs'), `
export const store = globalThis.__store || (globalThis.__store = new Map())
export const dirs = new Set(['internal://files/'])
export default {
  mkdir(o) { dirs.add(o.uri); o.success && o.success() },
  get(o) {
    const it = store.get(o.uri)
    if (it) o.success({ uri: o.uri, length: it.buf.length, type: 'file', lastModifiedTime: it.at })
    else if (dirs.has(o.uri) || o.uri.endsWith('/')) o.success({ uri: o.uri, length: 0, type: 'dir' })
    else o.fail && o.fail('not found', 301)
  },
  access(o) { (store.has(o.uri) || dirs.has(o.uri)) ? o.success() : o.fail() },
  writeArrayBuffer(o) {
    const b = Buffer.from(o.buffer.buffer, o.buffer.byteOffset, o.buffer.byteLength)
    setTimeout(() => {
      const cur = store.get(o.uri)
      const buf = o.append && cur ? Buffer.concat([cur.buf, b]) : Buffer.from(b)
      store.set(o.uri, { buf, at: Date.now() })
      o.success && o.success()
    }, 600)
  },
  writeText(o) { store.set(o.uri, { buf: Buffer.from(o.text, 'utf8'), at: Date.now() }); o.success && o.success() },
  readText(o) { store.has(o.uri) ? o.success({ text: store.get(o.uri).buf.toString('utf8') }) : o.fail && o.fail() },
  delete(o) { store.delete(o.uri); o.success && o.success() },
  list(o) { o.success({ fileList: [] }) }
}
`)

for (const f of ['b64.js', 'crc32.js', 'protocol.js', 'storage.js', 'api.js', 'fs.js', 'receiver.js']) {
  let code = fs.readFileSync(path.join(srcDir, f), 'utf8')
  code = code
    .replace(/from '@system\.interconnect'/g, "from './stubs/interconnect.mjs'")
    .replace(/from '@system\.file'/g, "from './stubs/file.mjs'")
    .replace(/from '@system\.device'/g, "from './stubs/device.mjs'")
  fs.writeFileSync(path.join(tmp, f), code)
}

const { __inst: ic } = await import(pathToFileURL(path.join(stubDir, 'interconnect.mjs')).href)
const { store } = await import(pathToFileURL(path.join(stubDir, 'file.mjs')).href)
const R = await import(pathToFileURL(path.join(tmp, 'receiver.js')).href)
const P = await import(pathToFileURL(path.join(tmp, 'protocol.js')).href)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const send = (m) => ic.onmessage && ic.onmessage({ data: JSON.stringify(m) })
const CH = P.CHUNK_RAW
const chunk = (id, seq, total, byte = 1) => send({
  app: P.APP_ID, v: 1, type: 'chunk', id, seq, total,
  data: Buffer.alloc(CH, byte).toString('base64')
})
const acks = (id) => ic.sent.filter((m) => m && m.type === 'ack' && m.id === id).length

globalThis.__free = 1024 * 1024 * 1024
R.init()
await sleep(120)
ic.sent.length = 0

/* ---------- 1) 写盘慢时的背压（nack 驱动） ---------- */
// 常量都从协议里取，改协议参数时测试跟着走：缓冲容量 PENDING_LIMIT 块，满 FLUSH_BYTES 落一次盘
const FLUSH_CHUNKS = P.FLUSH_BYTES / CH
const LIMIT_CHUNKS = Math.floor(P.PENDING_LIMIT / CH)
assert.ok(FLUSH_CHUNKS >= 2 && LIMIT_CHUNKS > FLUSH_CHUNKS && P.ACK_EVERY >= 1)
const total = LIMIT_CHUNKS * 2 + 2 // 一次灌进去远超缓冲容量，逼出背压
const size = CH * total
send({ app: P.APP_ID, v: 1, type: 'song', id: 'P', name: 'P', singer: 's', ext: 'mp3', size })
for (let i = 0; i < 60 && !ic.sent.some((m) => m.type === 'song_ack'); i++) await sleep(10)
assert.ok(ic.sent.some((m) => m.type === 'song_ack' && m.id === 'P'), '应先回 song_ack')

// 同步灌入：写盘要 600ms 才回调，缓冲一满就必须 nack（而不是吞掉数据或无限占内存）
for (let i = 0; i < total - 2; i++) chunk('P', i, total)
const nacks = ic.sent.filter((m) => m.type === 'nack' && m.id === 'P')
assert.ok(nacks.length > 0, '缓冲放不下时应回 nack 让手机等落盘')
assert.ok(!store.has(P.musicUri('P', 'mp3')) || store.get(P.musicUri('P', 'mp3')).buf.length < size, '灌入瞬间不应已经全部落盘')

// ack 的新不变量：ack 不允许比「真正落盘的内容」快太多，否则闪退后进度会往回跳一大截
const lastAck = ic.sent.filter((m) => m.type === 'ack' && m.id === 'P').pop()
if (lastAck) {
  const ackedBytes = (lastAck.seq + 1) * CH
  const onDisk = store.has(P.musicUri('P', 'mp3')) ? store.get(P.musicUri('P', 'mp3')).buf.length : 0
  assert.ok(
    ackedBytes <= onDisk + P.ACK_AHEAD * CH,
    `ack(${ackedBytes}B) 不该超过落盘(${onDisk}B) + ${P.ACK_AHEAD} 块`
  )
}

// 落盘追上后继续灌：按手机的行为「重发 + 补 end」重试，直到收完（nack 掉的那些块会被重发补上）
let done = false
for (let round = 0; round < 40 && !done; round++) {
  for (let i = 0; i < total; i++) chunk('P', i, total) // 重复块会被忽略/回 ack，不会重复写
  send({ app: P.APP_ID, v: 1, type: 'end', id: 'P' })
  for (let i = 0; i < 40; i++) {
    await sleep(15)
    if (ic.sent.some((m) => m.type === 'done' && m.id === 'P')) { done = true; break }
  }
}
assert.ok(done, '背压恢复后应能正常收完')
assert.equal(store.get(P.musicUri('P', 'mp3')).buf.length, size, '落盘长度应等于文件大小')
console.log('PASS 背压：缓冲放不下时回 nack，落盘追上后继续收完')

/* ---------- 2) 存储预检：空间不足直接拒绝 ---------- */
globalThis.__free = 1024 * 1024 // 只剩 1MB
ic.sent.length = 0
send({ app: P.APP_ID, v: 1, type: 'song', id: 'Q', name: 'Q', singer: 's', ext: 'mp3', size: CH * 100 }) // ~2MB
for (let i = 0; i < 60 && !ic.sent.some((m) => m.id === 'Q'); i++) await sleep(10)
const err = ic.sent.find((m) => m.id === 'Q')
assert.ok(err, '空间不足应有回执')
assert.equal(err.type, 'err')
assert.equal(err.code, 'no_space')
assert.equal(R.getState().transfer, null, '被拒绝后不应进入同步状态')

// 空间恢复后同一首歌照常接收
globalThis.__free = 1024 * 1024 * 1024
ic.sent.length = 0
send({ app: P.APP_ID, v: 1, type: 'song', id: 'Q', name: 'Q', singer: 's', ext: 'mp3', size: CH * 2 })
for (let i = 0; i < 60 && !ic.sent.some((m) => m.id === 'Q'); i++) await sleep(10)
assert.equal(ic.sent.find((m) => m.id === 'Q').type, 'song_ack', '空间恢复后应正常回 song_ack')
console.log('PASS 存储预检：剩余空间不足回 err(no_space)，恢复后正常接收')

console.log('ALL BACKPRESSURE TESTS PASS')
process.exit(0)