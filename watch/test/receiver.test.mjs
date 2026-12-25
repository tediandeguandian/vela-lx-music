// 接收器协议端到端模拟测试：把 src/utils 拷到临时目录，替换 @system.* 为本地桩后直接跑。
// 运行：npm test
import assert from 'node:assert'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(here, '..', 'src', 'utils')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxwatch-test-'))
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
const { decodeBase64 } = await import(pathToFileURL(path.join(tmp, 'b64.js')).href)
const encodeBase64 = (u8) => Buffer.from(u8).toString('base64')
const rt = decodeBase64(encodeBase64(new Uint8Array([1, 2, 3])))
if (!(rt instanceof Uint8Array) || rt.length !== 3) throw new Error('b64 smoke failed')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let evts = []
R.subscribe(e => evts.push(e))
R.init()
await sleep(30)
function toWatch(m) { ic.onmessage && ic.onmessage({ data: JSON.stringify(m) }) }
function toWatchRaw(s) { ic.onmessage && ic.onmessage({ data: s }) }
function msg(type, extra) { return Object.assign({ app: P.APP_ID, v: P.VERSION, type }, extra || {}) }
function last() { return ic.sent[ic.sent.length - 1] }
async function waitSent(n) { for (let i = 0; i < 100 && ic.sent.length < n; i++) await sleep(5); assert.ok(ic.sent.length >= n, 'no reply #' + n) }
async function quiet(ms) { await sleep(ms || 20) }

const CH = P.CHUNK_RAW
const chunkOf = (id, seq, total, data) => msg('chunk', {
  id,
  seq,
  total,
  data: encodeBase64(new Uint8Array(data.subarray(seq * CH, Math.min(data.length, (seq + 1) * CH))))
})

// 1. ping
let n = ic.sent.length; toWatch(msg('ping')); await waitSent(n + 1)
assert.equal(last().type, 'pong')

// 2. song + chunks + end（50000B → 3 块：20480 + 20480 + 9040）
const data = crypto.randomBytes(50000)
n = ic.sent.length
toWatchRaw(JSON.stringify(msg('song', { id: 's1', name: '晴天', singer: '周杰伦', ext: 'mp3', size: data.length })))
await waitSent(n + 1)
let a = last(); assert.equal(a.type, 'song_ack'); assert.equal(a.offset, 0); assert.equal(a.total, 3); assert.equal(a.chunk, CH)

// 第 0 块：先进内存（不落盘），累计 ack 要到 ACK_EVERY 边界才回
assert.ok(P.ACK_EVERY > 1)
n = ic.sent.length; toWatch(chunkOf('s1', 0, 3, data)); await quiet(40)
if (1 % P.ACK_EVERY !== 0) assert.equal(ic.sent.length, n, '未到 ACK_EVERY 边界不应逐块回 ack')
const f0 = files.get(P.musicUri('s1', 'mp3'))
assert.ok(!f0 || f0.length === 0, '小文件在攒够 FLUSH_BYTES 之前不应落盘')

// 重复块（滑窗重发）：立刻回累计 ack，不会重复写
n = ic.sent.length; toWatch(chunkOf('s1', 0, 3, data)); await waitSent(n + 1)
assert.equal(last().type, 'ack'); assert.equal(last().seq, 0)

// 乱序：期待 1
n = ic.sent.length; toWatch(chunkOf('s1', 3, 3, data)); await waitSent(n + 1)
assert.equal(last().type, 'nack'); assert.equal(last().seq, 1)

// 第 1 块（共收到 2 块）：到没到 ACK_EVERY 边界由常量决定，按常量断言
n = ic.sent.length; toWatch(chunkOf('s1', 1, 3, data)); await quiet(40)
if (2 % P.ACK_EVERY !== 0) {
  assert.equal(ic.sent.length, n, '共 2 块时不到 ACK_EVERY 边界，不应回 ack')
} else {
  assert.ok(ic.sent.length >= n + 1, '到 ACK_EVERY 边界应回累计 ack')
  assert.equal(last().type, 'ack')
}
// 最后一块：必回 ack
n = ic.sent.length; toWatch(chunkOf('s1', 2, 3, data)); await waitSent(n + 1)
assert.equal(last().type, 'ack'); assert.equal(last().seq, 2)

// 坏 base64
n = ic.sent.length; toWatch(msg('chunk', { id: 's1', seq: 3, total: 3, data: '!!!' })); await waitSent(n + 1); assert.equal(last().type, 'err')

// end：先把缓冲写盘再校验
n = ic.sent.length; toWatch(msg('end', { id: 's1' })); await waitSent(n + 1)
let d = last(); assert.equal(d.type, 'done'); assert.equal(d.ok, true); assert.equal(d.size, data.length)
assert.ok(files.get(P.musicUri('s1', 'mp3')).equals(data), 'bytes mismatch')
assert.equal(R.getState().library.length, 1)
const lib = JSON.parse(files.get(P.LIBRARY_URI).toString('utf8'))
assert.equal(lib.items[0].name, '晴天'); assert.equal(lib.items[0].ext, 'mp3')

// 3. already complete
n = ic.sent.length; toWatch(msg('song', { id: 's1', name: '晴天', singer: '周杰伦', ext: 'mp3', size: data.length })); await waitSent(n + 1)
a = last(); assert.equal(a.type, 'song_ack'); assert.equal(a.complete, true); assert.equal(a.offset, data.length)

// 4. resume：先攒满 FLUSH_BYTES 触发一次落盘，再模拟 App 重启
const FLUSH_CHUNKS = P.FLUSH_BYTES / CH
assert.ok(FLUSH_CHUNKS >= 2 && Number.isInteger(FLUSH_CHUNKS))
const data2 = crypto.randomBytes(CH * (FLUSH_CHUNKS + 1) + 1234) // → FLUSH_CHUNKS+2 块
const total2 = Math.ceil(data2.length / CH)
assert.equal(total2, FLUSH_CHUNKS + 2)
n = ic.sent.length; toWatch(msg('song', { id: 's2', name: '稻香', singer: '周杰伦', ext: 'flac', size: data2.length })); await waitSent(n + 1)
assert.equal(last().offset, 0); assert.equal(last().total, total2)
for (let s = 0; s < FLUSH_CHUNKS; s++) toWatch(chunkOf('s2', s, total2, data2))
await sleep(80)
// 攒满 FLUSH_BYTES，这一批已在盘上
assert.equal(files.get(P.musicUri('s2', 'flac')).length, CH * FLUSH_CHUNKS)
// 模拟 App 被杀：内存里的 transfer 状态消失，文件保留
global.__lxWatch.current = null
n = ic.sent.length; toWatch(msg('song', { id: 's2', name: '稻香', singer: '周杰伦', ext: 'flac', size: data2.length })); await waitSent(n + 1)
a = last(); assert.equal(a.resume, true); assert.equal(a.offset, CH * FLUSH_CHUNKS); assert.equal(a.seq, FLUSH_CHUNKS)
for (let s = FLUSH_CHUNKS; s < total2; s++) toWatch(chunkOf('s2', s, total2, data2))
n = ic.sent.length; toWatch(msg('end', { id: 's2' })); await waitSent(n + 1); assert.equal(last().type, 'done')
assert.ok(files.get(P.musicUri('s2', 'flac')).equals(data2), 'resume bytes mismatch')
assert.equal(R.getState().library.length, 2)

// 5. invalid ids / ext / size
n = ic.sent.length; toWatch(msg('song', { id: '../x', name: 'a', singer: 'b', ext: 'mp3', size: 100 })); await waitSent(n + 1); assert.equal(last().code, 'bad_id')
n = ic.sent.length; toWatch(msg('song', { id: 'ok1', name: 'a', singer: 'b', ext: 'exe', size: 100 })); await waitSent(n + 1); assert.equal(last().code, 'bad_ext')
n = ic.sent.length; toWatch(msg('song', { id: 'ok1', name: 'a', singer: 'b', ext: 'mp3', size: 40 * 1024 * 1024 })); await waitSent(n + 1); assert.equal(last().code, 'too_large')

// 6. incomplete end（30000B → 2 块，只发第 0 块）
const data3 = crypto.randomBytes(30000)
n = ic.sent.length; toWatch(msg('song', { id: 's3', name: '夜曲', singer: '周杰伦', ext: 'm4a', size: data3.length })); await waitSent(n + 1)
assert.equal(last().total, 2)
n = ic.sent.length; toWatch(chunkOf('s3', 0, 2, data3)); await quiet(30)
n = ic.sent.length; toWatch(msg('end', { id: 's3' })); await waitSent(n + 1); assert.equal(last().type, 'err'); assert.equal(last().code, 'incomplete')
// abort：缓冲里的块一并丢弃，文件不残留
n = ic.sent.length; toWatch(msg('abort', { id: 's3' })); await waitSent(n + 1); assert.equal(last().type, 'aborted')
assert.ok(!files.has(P.musicUri('s3', 'm4a'))); assert.equal(R.getState().transfer, null)

// 7. list / remove / wrong app
n = ic.sent.length; toWatch(msg('list')); await waitSent(n + 1); assert.equal(last().type, 'library'); assert.equal(last().items.length, 2)
n = ic.sent.length; toWatch(msg('remove', { id: 's1' })); await waitSent(n + 1); assert.equal(last().type, 'removed')
assert.ok(!files.has(P.musicUri('s1', 'mp3'))); assert.equal(R.getState().library.length, 1)
n = ic.sent.length; toWatch({ app: 'other', v: 1, type: 'ping' }); await quiet(40); assert.equal(ic.sent.length, n)
// garbage
toWatch('not json'); toWatch(null); await quiet(20)

console.log('ALL PASS; events:', evts.map(e => e.type).join(','), '| replies:', ic.sent.length)
// 接收器里挂了 2s 的失联看门狗，测试跑完主动退出
process.exit(0)
