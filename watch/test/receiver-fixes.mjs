// 针对本轮修复的回归测试：
//   1) 传输中换歌 → 上一首半截文件被删掉，不留孤儿
//   2) 手机失联 → 看门狗把任务放下并回一条 aborted，不再永久卡在同步界面
//   3) info → 上报存储空间；cancel → 立即中止
//   4) 启动时清理多余孤儿（只留最近一份可续传）
// 运行：node test/receiver-fixes.mjs
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(here, '..', 'src', 'utils')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxwatch-fixes-'))
const stubDir = path.join(tmp, 'stubs')
fs.mkdirSync(stubDir)
for (const f of ['interconnect.mjs', 'device.mjs']) {
  fs.copyFileSync(path.join(here, 'stubs', f), path.join(stubDir, f))
}

// 带 mtime 的 file 桩：孤儿清理要靠 lastModifiedTime 排序
fs.writeFileSync(path.join(stubDir, 'file.mjs'), `
export const store = globalThis.__store || (globalThis.__store = new Map())
const put = (u, buf, at) => store.set(u, { buf, at: at || Date.now() })
export function seed(u, size, at) { put(u, Buffer.alloc(size, 7), at) }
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
    const cur = store.get(o.uri)
    const buf = o.append && cur ? Buffer.concat([cur.buf, b]) : Buffer.from(b)
    put(o.uri, buf)
    o.success && o.success()
  },
  writeText(o) { put(o.uri, Buffer.from(o.text, 'utf8')); o.success && o.success() },
  readText(o) { store.has(o.uri) ? o.success({ text: store.get(o.uri).buf.toString('utf8') }) : o.fail && o.fail() },
  delete(o) { store.delete(o.uri); o.success && o.success() },
  list(o) {
    const out = []
    for (const [u, it] of store) {
      if (u.indexOf(o.uri) === 0 && u !== o.uri && u.slice(o.uri.length).indexOf('/') < 0) {
        out.push({ uri: u, length: it.buf.length, lastModifiedTime: it.at })
      }
    }
    o.success({ fileList: out })
  }
}
`)

// 拷贝源码：把 @system.* 换成桩，并把失联超时压到 600ms 便于测试
for (const f of ['b64.js', 'protocol.js', 'storage.js', 'api.js', 'fs.js', 'receiver.js']) {
  let code = fs.readFileSync(path.join(srcDir, f), 'utf8')
  code = code
    .replace(/from '@system\.interconnect'/g, "from './stubs/interconnect.mjs'")
    .replace(/from '@system\.file'/g, "from './stubs/file.mjs'")
    .replace(/from '@system\.device'/g, "from './stubs/device.mjs'")
  if (f === 'protocol.js') code = code.replace(/export const IDLE_TIMEOUT_MS = 30 \* 1000/, 'export const IDLE_TIMEOUT_MS = 600')
  // 看门狗本身 2s 一轮，测试里压到 100ms，免得每次等两秒
  if (f === 'receiver.js') code = code.replace('}, 2000)', '}, 100)')
  fs.writeFileSync(path.join(tmp, f), code)
}

const { __inst: ic } = await import(pathToFileURL(path.join(stubDir, 'interconnect.mjs')).href)
const { store, seed } = await import(pathToFileURL(path.join(stubDir, 'file.mjs')).href)
const R = await import(pathToFileURL(path.join(tmp, 'receiver.js')).href)
const P = await import(pathToFileURL(path.join(tmp, 'protocol.js')).href)

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const evts = []
R.subscribe(e => evts.push(e))
const send = m => ic.onmessage && ic.onmessage({ data: JSON.stringify(m) })
const last = () => ic.sent[ic.sent.length - 1]
const CH = P.CHUNK_RAW
const chunk = (id, seq, total, byte = 1) => send({
  app: P.APP_ID, v: 1, type: 'chunk', id, seq, total,
  data: Buffer.alloc(CH, byte).toString('base64')
})

/* ---------- 启动前先埋两枚旧孤儿，验证启动清理只留最新一份 ---------- */
seed(P.musicUri('old1', 'mp3'), 100, 1000)
seed(P.musicUri('old2', 'mp3'), 100, 5000)
R.init()
await sleep(120)
const leftAfterBoot = [...store.keys()].filter(u => u.indexOf(P.MUSIC_DIR) === 0 && u !== P.LIBRARY_URI)
assert.deepEqual(leftAfterBoot, [P.musicUri('old2', 'mp3')], '启动清理应只留下最新一份孤儿，got=' + leftAfterBoot.join(','))
console.log('PASS 启动清理孤儿（保留最新一份可续传）')

/* ---------- 1) 传输中换歌：旧半截文件必须被删掉 ---------- */
const sizeA = CH * 8
send({ app: P.APP_ID, v: 1, type: 'song', id: 'A', name: 'A', singer: 's', ext: 'mp3', size: sizeA })
await sleep(40)
for (let i = 0; i < 3; i++) chunk('A', i, 8)
await sleep(80)
assert.ok(store.has(P.musicUri('A', 'mp3')), 'A 应已有半截文件')
send({ app: P.APP_ID, v: 1, type: 'song', id: 'B', name: 'B', singer: 's', ext: 'mp3', size: CH * 4 })
await sleep(80)
assert.ok(!store.has(P.musicUri('A', 'mp3')), '换歌后 A 的半截文件应被删除')
assert.equal(R.getState().transfer && R.getState().transfer.id, 'B')
console.log('PASS 换歌时清掉上一首的半截文件，不留孤儿')

/* ---------- 2) 失联看门狗 ---------- */
chunk('B', 0, 4)
chunk('B', 1, 4)
chunk('B', 2, 4)
await sleep(120)
assert.equal(R.getState().transfer && R.getState().transfer.id, 'B')
await sleep(1400) // 超过被压到 600ms 的空闲阈值
const st = R.getState()
assert.equal(st.transfer, null, '失联后应放下任务')
assert.ok(store.has(P.musicUri('B', 'mp3')), '失联要保留半截文件，方便手机重连续传')
assert.ok(evts.some(e => e.type === 'aborted' && e.id === 'B'), '应回一条 aborted 事件')
console.log('PASS 失联看门狗：放任务、回 aborted、保留可续传的半截文件')

/* ---------- 3) info 存储上报 ---------- */
let n = ic.sent.length
send({ app: P.APP_ID, v: 1, type: 'info' })
for (let i = 0; i < 40 && ic.sent.length === n; i++) await sleep(10)
assert.equal(last().type, 'info_result')
assert.equal(last().total, 1907 * 1024 * 1024)
assert.equal(last().free, 1320 * 1024 * 1024)
assert.equal(last().used, last().total - last().free)
console.log('PASS info 上报存储空间：total=' + last().total + ' free=' + last().free)

/* ---------- 4) cancel 立即中止并删文件 ---------- */
send({ app: P.APP_ID, v: 1, type: 'song', id: 'C', name: 'C', singer: 's', ext: 'mp3', size: CH * 4 })
await sleep(40)
chunk('C', 0, 4)
await sleep(60)
n = ic.sent.length
send({ app: P.APP_ID, v: 1, type: 'cancel', id: 'C' })
for (let i = 0; i < 40 && ic.sent.length === n; i++) await sleep(10)
assert.equal(last().type, 'aborted')
assert.equal(R.getState().transfer, null)
assert.ok(!store.has(P.musicUri('C', 'mp3')), 'cancel 应删掉半截文件')
console.log('PASS cancel 立刻中止同步')

/* ---------- 5) 同 id 续传：整块边界上接着传 ---------- */
const sizeD = CH * 6
send({ app: P.APP_ID, v: 1, type: 'song', id: 'D', name: 'D', singer: 's', ext: 'mp3', size: sizeD })
await sleep(40)
for (let i = 0; i < 2; i++) chunk('D', i, 6)
await sleep(60)
// 模拟手机失联 → 看门狗放下任务（文件保留）
await sleep(1400)
assert.equal(R.getState().transfer, null)
n = ic.sent.length
send({ app: P.APP_ID, v: 1, type: 'song', id: 'D', name: 'D', singer: 's', ext: 'mp3', size: sizeD })
for (let i = 0; i < 40 && ic.sent.length === n; i++) await sleep(10)
assert.equal(last().type, 'song_ack')
assert.equal(last().seq, 2, '应从第 2 块续传')
assert.equal(last().resume, true)
for (let i = 2; i < 6; i++) chunk('D', i, 6)
await sleep(80)
n = ic.sent.length
send({ app: P.APP_ID, v: 1, type: 'end', id: 'D' })
for (let i = 0; i < 40 && ic.sent.length === n; i++) await sleep(10)
assert.equal(last().type, 'done')
assert.equal(store.get(P.musicUri('D', 'mp3')).buf.length, sizeD)
console.log('PASS 同 id 重发从整块边界续传，最终长度正确')

console.log('ALL FIX TESTS PASS')
process.exit(0)
