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

// file 桩：writeArrayBuffer 故意慢 25ms 才回调 success，模拟 flash 写入慢于收包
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
    }, 25)
  },
  writeText(o) { store.set(o.uri, { buf: Buffer.from(o.text, 'utf8'), at: Date.now() }); o.success && o.success() },
  readText(o) { store.has(o.uri) ? o.success({ text: store.get(o.uri).buf.toString('utf8') }) : o.fail && o.fail() },
  delete(o) { store.delete(o.uri); o.success && o.success() },
  list(o) { o.success({ fileList: [] }) }
}
`)

for (const f of ['b64.js', 'protocol.js', 'storage.js', 'api.js', 'fs.js', 'receiver.js']) {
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

/* ---------- 1) 写盘慢时的背压 ack ---------- */
const total = 10
const size = CH * total
send({ app: P.APP_ID, v: 1, type: 'song', id: 'P', name: 'P', singer: 's', ext: 'mp3', size })
for (let i = 0; i < 60 && !ic.sent.some((m) => m.type === 'song_ack'); i++) await sleep(10)
assert.ok(ic.sent.some((m) => m.type === 'song_ack' && m.id === 'P'), '应先回 song_ack')

// 一轮窗口（6 块）同步灌进来，此时写盘还没完成（每次 25ms）
// 前 4 块缓冲还压得住会立刻 ack，第 5、6 块让 pending 超过 PENDING_LIMIT → ack 被压住
for (let i = 0; i < 6; i++) chunk('P', i, total)
const immediate = acks('P')
assert.ok(immediate < 6, '缓冲超限后不能继续每块都 ack（6 块里应立即回执 < 6），实际 ' + immediate)

// 等 flush 追上来：被压住的累计 ack 必须补发到 seq=5
const lastAckSeq = () => {
  const list = ic.sent.filter((m) => m.type === 'ack' && m.id === 'P')
  return list.length ? list[list.length - 1].seq : -1
}
for (let i = 0; i < 120 && lastAckSeq() < 5; i++) await sleep(15)
assert.equal(lastAckSeq(), 5, '写完 pending 后应补发累计 ack（seq=5）')

// 放行的窗口继续把剩下的块发完
for (let i = 6; i < total; i++) chunk('P', i, total)
send({ app: P.APP_ID, v: 1, type: 'end', id: 'P' })
for (let i = 0; i < 120 && !ic.sent.some((m) => m.type === 'done' && m.id === 'P'); i++) await sleep(15)
assert.ok(ic.sent.some((m) => m.type === 'done' && m.id === 'P'), '背压恢复后应能正常收完')
assert.equal(store.get(P.musicUri('P', 'mp3')).buf.length, size, '落盘长度应等于文件大小')
console.log('PASS 背压 ack：缓冲超限时压住 ack，写完补发并继续推进')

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