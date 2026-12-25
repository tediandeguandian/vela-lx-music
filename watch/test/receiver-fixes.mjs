// 针对本轮修复的回归测试：
//   1) 传输中换歌 → 上一首半截文件被删掉，不留孤儿
//   2) 手机失联 → 看门狗把任务放下并回一条 aborted，不再永久卡在同步界面
//   3) info → 上报存储空间；cancel → 立即中止
//   4) 启动时索引自愈：盘上的音频不会被删，反而补进索引（rpk 升级后不再丢歌）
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
    // 固件语义：只认底层 ArrayBuffer 长度（传视图会整块写进去）；position 定位写不截断
    const b = Buffer.from(o.buffer.buffer)
    const cur = store.get(o.uri)
    let buf
    if (o.append) buf = cur ? Buffer.concat([cur.buf, b]) : b
    else if (typeof o.position === 'number') {
      const base = cur ? cur.buf : Buffer.alloc(0)
      const need = Math.max(base.length, o.position + b.length)
      buf = Buffer.alloc(need)
      base.copy(buf, 0, 0, base.length)
      b.copy(buf, o.position)
    } else buf = b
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
for (const f of ['b64.js', 'crc32.js', 'protocol.js', 'storage.js', 'api.js', 'fs.js', 'receiver.js']) {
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

/* ---------- 启动前先埋两首歌文件 + 一个临时文件，验证启动时索引自愈 ---------- */
seed(P.musicUri('old1', 'mp3'), 100, 1000)
seed(P.musicUri('old2', 'flac'), 100, 5000)
seed(P.MUSIC_DIR + '_probe.mp3', 10, 6000)
// 模拟【半截音频 + 断点记录 + 索引里没有它】重启：半截文件不能当成完整歌补进歌单
seed(P.musicUri('half', 'mp3'), P.CHUNK_RAW * 2, 7000)
store.set(P.MUSIC_DIR + '_xfer.json', {
  buf: Buffer.from(JSON.stringify({ id: 'half', name: 'Half', total: 100000, size: 100000, at: 7000 })),
  at: 7000
})
R.init()
await sleep(200)
const leftAfterBoot = [...store.keys()].filter(u => u.indexOf(P.MUSIC_DIR) === 0 && u !== P.LIBRARY_URI)
assert.ok(leftAfterBoot.indexOf(P.musicUri('old1', 'mp3')) >= 0, '启动时不能删掉盘上的歌，got=' + leftAfterBoot.join(','))
assert.ok(leftAfterBoot.indexOf(P.musicUri('old2', 'flac')) >= 0, '启动时不能删掉盘上的歌，got=' + leftAfterBoot.join(','))
assert.ok(leftAfterBoot.indexOf(P.MUSIC_DIR + '_probe.mp3') < 0, '临时探针文件应被清掉')
const ids = R.getState().library.map(it => it.id).sort()
assert.deepEqual(ids, ['old1', 'old2'], '盘上的歌应被补进索引（半截文件除外），got=' + ids.join(','))
assert.ok(store.has(P.musicUri('half', 'mp3')), '半截音频要留在盘上等手机续传，不能删')
console.log('PASS 启动索引自愈（完整歌补回列表；有断点记录查看的半截文件不误登记）')

/* ---------- 1) 传输中换歌：旧半截文件必须被删掉 ---------- */
// 攒满 FLUSH_BYTES 才会真正落盘：先发够 FLUSH_CHUNKS 块让 A 的半截文件写到盘上
const FLUSH_CHUNKS = P.FLUSH_BYTES / CH
const sizeA = CH * (FLUSH_CHUNKS + 2)
send({ app: P.APP_ID, v: 1, type: 'song', id: 'A', name: 'A', singer: 's', ext: 'mp3', size: sizeA })
await sleep(40)
for (let i = 0; i < FLUSH_CHUNKS; i++) chunk('A', i, FLUSH_CHUNKS + 2)
await sleep(80)
assert.ok(store.has(P.musicUri('A', 'mp3')), 'A 应已有半截文件')
send({ app: P.APP_ID, v: 1, type: 'song', id: 'B', name: 'B', singer: 's', ext: 'mp3', size: CH * 4 })
await sleep(80)
assert.ok(!store.has(P.musicUri('A', 'mp3')), '换歌后 A 的半截文件应被删除')
assert.equal(R.getState().transfer && R.getState().transfer.id, 'B')
console.log('PASS 换歌时清掉上一首的半截文件，不留孤儿')

/* ---------- 2) 失联看门狗 ---------- */
// B 的大小在上一段里是 CH*4，这里换成够触发一次落盘的 10 块
const totalB = FLUSH_CHUNKS + 2
send({ app: P.APP_ID, v: 1, type: 'song', id: 'B', name: 'B', singer: 's', ext: 'mp3', size: CH * totalB })
await sleep(40)
for (let i = 0; i < FLUSH_CHUNKS; i++) chunk('B', i, totalB)
await sleep(80)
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
const totalD = FLUSH_CHUNKS + 2
const sizeD = CH * totalD
send({ app: P.APP_ID, v: 1, type: 'song', id: 'D', name: 'D', singer: 's', ext: 'mp3', size: sizeD })
await sleep(40)
for (let i = 0; i < FLUSH_CHUNKS; i++) chunk('D', i, totalD)
await sleep(80)
// 模拟手机失联 → 看门狗放下任务（文件保留）
await sleep(1400)
assert.equal(R.getState().transfer, null)
n = ic.sent.length
send({ app: P.APP_ID, v: 1, type: 'song', id: 'D', name: 'D', singer: 's', ext: 'mp3', size: sizeD })
for (let i = 0; i < 40 && ic.sent.length === n; i++) await sleep(10)
assert.equal(last().type, 'song_ack')
assert.equal(last().seq, FLUSH_CHUNKS, '应从第 ' + FLUSH_CHUNKS + ' 块续传')
assert.equal(last().resume, true)
for (let i = FLUSH_CHUNKS; i < totalD; i++) chunk('D', i, totalD)
await sleep(80)
n = ic.sent.length
send({ app: P.APP_ID, v: 1, type: 'end', id: 'D' })
for (let i = 0; i < 40 && ic.sent.length === n; i++) await sleep(10)
assert.equal(last().type, 'done')
assert.equal(store.get(P.musicUri('D', 'mp3')).buf.length, sizeD)
console.log('PASS 同 id 重发从整块边界续传，最终长度正确')

/* ---------- 6) 落盘长度必须精确等于已收字节数（写放大回归） ---------- */
// 固件按「底层 ArrayBuffer 长度」写盘，以前交的是 160KB 缓冲区的视图，
// 每 40KB 数据盘上就涨 160KB：文件 4 倍膨胀 + 续传长度对不上 + 单次写 160KB 卡死 JS 线程。
const totalE = 12
const sizeE = CH * totalE
send({ app: P.APP_ID, v: 1, type: 'song', id: 'E', name: 'E', singer: 's', ext: 'mp3', size: sizeE })
await sleep(40)
for (let i = 0; i < 4; i++) chunk('E', i, totalE)
await sleep(120)
assert.equal(store.get(P.musicUri('E', 'mp3')).buf.length, 4 * CH, '落盘长度必须等于已收字节数，不能写放大')
send({ app: P.APP_ID, v: 1, type: 'cancel', id: 'E' })
await sleep(60)
console.log('PASS 落盘长度精确等于已收字节（无 4 倍写放大）')

/* ---------- 7) 非整块边界续传：退到整块边界接着传，不能删了重下 ---------- */
// 真机上闪退/掉电经常正好落在两块之间，盘上长度就是「不是 CHUNK_RAW 整数倍」。
// 以前这种情况直接删文件从头传 → 用户看到「永远续不上，每次都从 0 开始，再崩一次」。
const totalF = 8
const sizeF = CH * totalF
const sigF = 'deadbeef-' + sizeF
seed(P.musicUri('F', 'mp3'), CH * 3 + 1234)
store.set(P.sigUri('F'), { buf: Buffer.from(sigF), at: Date.now() })
send({ app: P.APP_ID, v: 1, type: 'song', id: 'F', name: 'F', singer: 's', ext: 'mp3', size: sizeF, sig: sigF })
await sleep(120)
assert.equal(last().type, 'song_ack')
assert.equal(last().resume, true, '非整块边界也要能续传，不能删了重下')
assert.equal(last().offset, CH * 3, '应退到最近的整块边界继续，got=' + last().offset)
assert.equal(last().seq, 3)
assert.ok(store.has(P.musicUri('F', 'mp3')), '半截文件不能被删')
for (let i = 3; i < totalF; i++) chunk('F', i, totalF)
await sleep(120)
n = ic.sent.length
send({ app: P.APP_ID, v: 1, type: 'end', id: 'F' })
for (let i = 0; i < 40 && ic.sent.length === n; i++) await sleep(10)
assert.equal(last().type, 'done', '非整块续传后应能正常收尾')
assert.equal(store.get(P.musicUri('F', 'mp3')).buf.length, sizeF, '定位写 + append 后长度必须正好是 size')
console.log('PASS 非整块边界续传：退到整块边界、定位写盖尾巴、最终长度精确')

console.log('ALL FIX TESTS PASS')
process.exit(0)
