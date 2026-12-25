// 音频完整性回归测试（beta.15）：
//   1) crc32 与 zlib/java.util.zip.CRC32 一致
//   2) 同一首歌重发时，上一轮还有块在途 → 必须先 flush 再量长度，否则同 40KB 会被写两遍
//      （用户听到的「4 分钟的歌变 5 分钟、有重复片段且乱序」就是这个）
//   3) 续传前指纹（sig）对不上 → 整段重下，不能把两版音频拼在一起（电音/爆音）
// 运行：node test/integrity.test.mjs
import assert from 'node:assert'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(here, '..', 'src', 'utils')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxwatch-integrity-'))
const stubDir = path.join(tmp, 'stubs')
fs.mkdirSync(stubDir)

fs.copyFileSync(path.join(here, 'stubs', 'interconnect.mjs'), path.join(stubDir, 'interconnect.mjs'))
fs.copyFileSync(path.join(here, 'stubs', 'device.mjs'), path.join(stubDir, 'device.mjs'))

// file 桩：写盘故意慢，才能造出「上一块还在途」的场景
fs.writeFileSync(path.join(stubDir, 'file.mjs'), `
export const files = new Map()
const dirs = new Set(['internal://files/'])
const delay = () => (globalThis.__writeDelay == null ? 0 : globalThis.__writeDelay)
export default {
  mkdir(o) { dirs.add(o.uri); o.success && o.success() },
  get(o) {
    const buf = files.get(o.uri)
    if (buf) return o.success({ uri: o.uri, length: buf.length, type: 'file', lastModifiedTime: Date.now() })
    if (dirs.has(o.uri) || o.uri.endsWith('/')) return o.success({ uri: o.uri, length: 0, type: 'dir' })
    o.fail && o.fail('not found', 301)
  },
  access(o) { (files.has(o.uri) || dirs.has(o.uri)) ? o.success() : o.fail() },
  writeArrayBuffer(o) {
    const b = Buffer.from(o.buffer.buffer, o.buffer.byteOffset, o.buffer.byteLength)
    const d = delay()
    const commit = () => {
      const cur = files.get(o.uri)
      files.set(o.uri, o.append && cur ? Buffer.concat([cur, b]) : Buffer.from(b))
      o.success && o.success()
    }
    if (d > 0) setTimeout(commit, d)
    else commit()
  },
  writeText(o) { files.set(o.uri, Buffer.from(o.text, 'utf8')); o.success && o.success() },
  readText(o) { files.has(o.uri) ? o.success({ text: files.get(o.uri).toString('utf8') }) : (o.fail && o.fail()) },
  delete(o) { files.delete(o.uri); o.success && o.success() },
  list(o) { o.success({ fileList: [] }) }
}
`)

for (const f of ['b64.js', 'crc32.js', 'protocol.js', 'storage.js', 'api.js', 'fs.js', 'receiver.js']) {
  const code = fs.readFileSync(path.join(srcDir, f), 'utf8')
    .replace(/from '@system\.interconnect'/g, "from './stubs/interconnect.mjs'")
    .replace(/from '@system\.file'/g, "from './stubs/file.mjs'")
    .replace(/from '@system\.device'/g, "from './stubs/device.mjs'")
  fs.writeFileSync(path.join(tmp, f), code)
}

const { __inst: ic } = await import(pathToFileURL(path.join(stubDir, 'interconnect.mjs')).href)
const { files } = await import(pathToFileURL(path.join(stubDir, 'file.mjs')).href)
const R = await import(pathToFileURL(path.join(tmp, 'receiver.js')).href)
const P = await import(pathToFileURL(path.join(tmp, 'protocol.js')).href)
const { CRC_INIT, crc32Update, crc32Final } = await import(pathToFileURL(path.join(tmp, 'crc32.js')).href)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const toWatch = (m) => { ic.onmessage && ic.onmessage({ data: JSON.stringify(m) }) }
const msg = (type, extra) => Object.assign({ app: P.APP_ID, v: P.VERSION, type }, extra || {})
const last = () => ic.sent[ic.sent.length - 1]
async function waitSent(count) {
  for (let i = 0; i < 400 && ic.sent.length < count; i++) await sleep(5)
  assert.ok(ic.sent.length >= count, `no reply #${count}`)
}
const CH = P.CHUNK_RAW
const b64 = (u8) => Buffer.from(u8).toString('base64')
const chunkOf = (id, seq, total, data) => msg('chunk', {
  id,
  seq,
  total,
  data: b64(new Uint8Array(data.subarray(seq * CH, Math.min(data.length, (seq + 1) * CH)))),
})

R.init()
await sleep(20)

// ---------- 1) crc32 与 zlib 对齐 ----------
const vec = Buffer.from('123456789', 'utf8')
let c = CRC_INIT
c = crc32Update(c, vec, 0, vec.length)
assert.equal(crc32Final(c), 0xCBF43926, 'crc32 标准向量不匹配')
for (const len of [1, 7, 20480, 50000]) {
  const buf = crypto.randomBytes(len)
  let x = CRC_INIT
  // 分两段算，验证增量更新和一次算完一致
  const half = Math.floor(len / 2)
  x = crc32Update(x, buf, 0, half)
  x = crc32Update(x, buf, half, len - half)
  assert.equal(crc32Final(x), zlib.crc32(buf) >>> 0, `crc32 分块更新与 zlib 不一致 len=${len}`)
}
console.log('PASS crc32 与 zlib 一致')

// ---------- 2) 同一首歌重发：在途块不能被写两遍 ----------
globalThis.__writeDelay = 400 // 落盘慢，制造 in-flight
const data = crypto.randomBytes(CH * 3 + 777) // 4 块
const total = Math.ceil(data.length / CH)
const sig = 'aaaa1111-' + data.length
toWatch(msg('song', { id: 'dup', name: '雨中雨', singer: '黄子弘凡', ext: 'mp3', size: data.length, sig }))
await waitSent(1)
assert.equal(last().type, 'song_ack')
assert.equal(last().offset, 0)

// 收满 FLUSH_BYTES（2 块）→ 触发一次落盘，写入还在途
toWatch(chunkOf('dup', 0, total, data))
toWatch(chunkOf('dup', 1, total, data))
await sleep(20)

// 这时候手机超时重发同一首：长度必须按「写完之后」的 40960 来续传
const n0 = ic.sent.length
toWatch(msg('song', { id: 'dup', name: '雨中雨', singer: '黄子弘凡', ext: 'mp3', size: data.length, sig }))
await waitSent(n0 + 1)
assert.equal(last().type, 'song_ack')
assert.equal(last().offset, CH * 2, '重发时必须按已落盘+在途写完的长度续传，否则这一块会被写两遍')
assert.equal(last().resume, true)

// 余下的块接着发完，最终必须和源文件逐字节一致
for (let s = 2; s < total; s++) toWatch(chunkOf('dup', s, total, data))
toWatch(msg('end', { id: 'dup' }))
await waitSent(ic.sent.length + 1)
const doneMsg = last()
assert.equal(doneMsg.type, 'done')
assert.ok(files.get(P.musicUri('dup', 'mp3')).equals(data), '重发场景下音频字节被写坏（重复/错位）')
assert.equal(doneMsg.crc, zlib.crc32(data.subarray(CH * 2)) >>> 0, '手表回报的 crc 必须等于「续传起点到末尾」这段源文件的 crc')
assert.equal(doneMsg.crcFrom, CH * 2, 'crc 起点应为续传起点')
console.log('PASS 同一首歌重发不会把块写两遍')

// ---------- 3) 指纹对不上 → 整段重下 ----------
globalThis.__writeDelay = 0
const data2 = crypto.randomBytes(CH * 3 + 33)
const total2 = Math.ceil(data2.length / CH)
const n1 = ic.sent.length
toWatch(msg('song', { id: 'mix', name: 'A', singer: 'B', ext: 'mp3', size: data2.length, sig: 'sig-version-1' }))
await waitSent(n1 + 1)
assert.equal(last().offset, 0)
for (let s = 0; s < 2; s++) toWatch(chunkOf('mix', s, total2, data2))
await sleep(80)
assert.ok(files.get(P.musicUri('mix', 'mp3')).length > 0, '应先落一部分盘')

// 手机换了一条直链（不同码率）：sig 变了
const n2 = ic.sent.length
toWatch(msg('song', { id: 'mix', name: 'A', singer: 'B', ext: 'mp3', size: data2.length + 4096, sig: 'sig-version-2' }))
await waitSent(n2 + 1)
assert.equal(last().type, 'song_ack')
assert.equal(last().offset, 0, '指纹不一致必须从 0 重下，不能把两版音频拼起来')
assert.equal(last().resume, undefined)

// 完整传一遍新版，字节必须等于新版数据
const data3 = crypto.randomBytes(CH * 3 + 33 + 4096)
const total3 = Math.ceil(data3.length / CH)
assert.equal(total3, Math.ceil(data3.length / CH))
// 上面 song 头用的是 data2.length + 4096，和 data3 长度可能不等，这里用 data3 重新开一轮更干净
global.__lxWatch.current = null
const n3 = ic.sent.length
toWatch(msg('song', { id: 'mix2', name: 'A', singer: 'B', ext: 'mp3', size: data3.length, sig: 'sig-3' }))
await waitSent(n3 + 1)
for (let s = 0; s < total3; s++) toWatch(chunkOf('mix2', s, total3, data3))
toWatch(msg('end', { id: 'mix2' }))
await sleep(250)
assert.equal(last().type, 'done')
assert.ok(files.get(P.musicUri('mix2', 'mp3')).equals(data3), '重下后的字节不一致')
console.log('PASS 指纹不一致会整段重下')

// ---------- 4) 中途放弃（keep）后必须还能续传 ----------
globalThis.__writeDelay = 0
const data4 = crypto.randomBytes(CH * 5 + 321)
const total4 = Math.ceil(data4.length / CH)
const sig4 = 'sig4-' + data4.length
let n4 = ic.sent.length
toWatch(msg('song', { id: 'keep', name: 'K', singer: 'S', ext: 'mp3', size: data4.length, sig: sig4 }))
await waitSent(n4 + 1)
assert.equal(last().offset, 0)
for (let s = 0; s < 3; s++) toWatch(chunkOf('keep', s, total4, data4))
await sleep(80)
// 攒满 FLUSH_BYTES（2 块）才落盘，第 3 块还在内存里
const flushed4 = CH * (P.FLUSH_BYTES / CH)
assert.equal(files.get(P.musicUri('keep', 'mp3')).length, flushed4)

// 手机断开/超时：abort 带 keep=true，文件要留着
n4 = ic.sent.length
toWatch(msg('abort', { id: 'keep', keep: true }))
await waitSent(n4 + 1)
assert.equal(last().type, 'aborted')
assert.equal(last().keep, true)
assert.equal(files.get(P.musicUri('keep', 'mp3')).length, flushed4, 'keep=true 时半截文件必须留着')
assert.ok(files.get(P.sigUri('keep')), 'keep=true 时指纹也要留着')

// 同一首歌再来：应当从第 3 块续传，最终字节完全一致
n4 = ic.sent.length
toWatch(msg('song', { id: 'keep', name: 'K', singer: 'S', ext: 'mp3', size: data4.length, sig: sig4 }))
await waitSent(n4 + 1)
assert.equal(last().resume, true, '放弃后重来必须是续传')
assert.equal(last().offset, flushed4)
for (let s = flushed4 / CH; s < total4; s++) toWatch(chunkOf('keep', s, total4, data4))
toWatch(msg('end', { id: 'keep' }))
await sleep(250)
assert.equal(last().type, 'done')
assert.ok(files.get(P.musicUri('keep', 'mp3')).equals(data4), '续传后的字节不一致')
console.log('PASS 放弃后仍可断点续传')

// ---------- 5) 用户主动取消（keep=false）要清干净 ----------
const data5 = crypto.randomBytes(CH * 2 + 55)
const total5 = Math.ceil(data5.length / CH)
let n5 = ic.sent.length
toWatch(msg('song', { id: 'drop', name: 'D', singer: 'S', ext: 'mp3', size: data5.length, sig: 'sig5' }))
await waitSent(n5 + 1)
toWatch(chunkOf('drop', 0, total5, data5))
await sleep(60)
n5 = ic.sent.length
toWatch(msg('abort', { id: 'drop' }))
await waitSent(n5 + 1)
assert.equal(last().type, 'aborted')
assert.ok(!files.get(P.musicUri('drop', 'mp3')), 'keep=false 时半截文件必须删掉')
console.log('PASS 主动取消会清掉半截文件')

// ---------- 6) 盘上是「超长坏文件」或「指纹对不上的完整文件」：不能被当成已完成 ----------
globalThis.__writeDelay = 0
const data6 = crypto.randomBytes(CH * 2 + 99)
// 6a. 模拟上一轮写多了留下的超长坏文件（正是 4 分钟的歌唱成 5 分钟那种），且 .sig 还对得上
{
  const uri = P.musicUri('big', 'mp3')
  files.set(uri, Buffer.concat([data6, crypto.randomBytes(CH)]))
  files.set(P.sigUri('big'), Buffer.from('sig6-' + data6.length))
  const n6 = ic.sent.length
  toWatch(msg('song', { id: 'big', name: 'B', singer: 'S', ext: 'mp3', size: data6.length, sig: 'sig6-' + data6.length }))
  await waitSent(n6 + 1)
  assert.equal(last().type, 'song_ack')
  assert.notEqual(last().complete, true, '超长文件不能当成已完成')
  assert.equal(last().offset, 0, '超长文件必须删掉从头重传')
  assert.ok(!files.get(uri) || files.get(uri).length === 0, '超长文件应被删除')
  for (let s = 0; s < Math.ceil(data6.length / CH); s++) toWatch(chunkOf('big', s, Math.ceil(data6.length / CH), data6))
  toWatch(msg('end', { id: 'big' }))
  await sleep(120)
  assert.equal(last().type, 'done')
  assert.ok(files.get(uri).equals(data6), '重传后必须与源文件一致（长度不能再偏大）')
  console.log('PASS 超长坏文件会删掉重传')
}
// 6b. 完整长度对得上、但 .sig 是另一版源文件 → 不能秒传完成，要重下
{
  const data7 = crypto.randomBytes(CH * 2 + 11)
  const uri = P.musicUri('ver', 'mp3')
  files.set(uri, Buffer.from(data7)) // 旧版本文件，长度相同内容不同
  files.set(P.sigUri('ver'), Buffer.from('old-sig'))
  const n7 = ic.sent.length
  toWatch(msg('song', { id: 'ver', name: 'V', singer: 'S', ext: 'mp3', size: data7.length, sig: 'new-sig' }))
  await waitSent(n7 + 1)
  assert.notEqual(last().complete, true, '指纹不一致不能秒传')
  assert.equal(last().offset, 0)
  for (let s = 0; s < Math.ceil(data7.length / CH); s++) toWatch(chunkOf('ver', s, Math.ceil(data7.length / CH), data7))
  toWatch(msg('end', { id: 'ver' }))
  await sleep(120)
  assert.ok(files.get(uri).equals(data7), '换了源文件后重传内容必须更新')
  console.log('PASS 指纹不一致的完整文件会重传')
}
// 6c. 长度、指纹都对上 → 秒传
{
  const data8 = crypto.randomBytes(CH * 2 + 7)
  const uri = P.musicUri('same', 'mp3')
  files.set(uri, Buffer.from(data8))
  files.set(P.sigUri('same'), Buffer.from('sig8'))
  const n8 = ic.sent.length
  toWatch(msg('song', { id: 'same', name: 'S', singer: 'S', ext: 'mp3', size: data8.length, sig: 'sig8' }))
  await waitSent(n8 + 1)
  assert.equal(last().type, 'song_ack')
  assert.equal(last().complete, true, '同版本完整文件应秒传')
  assert.equal(last().offset, data8.length)
  console.log('PASS 同版本完整文件秒传')
}

// ---------- 7) 续传后 ack 必须能从续传点继续往前走 ----------
{
  globalThis.__writeDelay = 0
  const data9 = crypto.randomBytes(CH * 4 + 55) // 5 块
  const total9 = Math.ceil(data9.length / CH)
  const sig9 = 'sig9-' + data9.length
  let n9 = ic.sent.length
  toWatch(msg('song', { id: 'rack', name: 'R', singer: 'S', ext: 'mp3', size: data9.length, sig: sig9 }))
  await waitSent(n9 + 1)
  // 先收两块并落盘（FLUSH_BYTES = 2 块）
  toWatch(chunkOf('rack', 0, total9, data9))
  toWatch(chunkOf('rack', 1, total9, data9))
  await sleep(60)
  // 放弃但保留半截
  n9 = ic.sent.length
  toWatch(msg('abort', { id: 'rack', keep: true }))
  await waitSent(n9 + 1)
  // 同一首续传：应从第 2 块接着传
  n9 = ic.sent.length
  toWatch(msg('song', { id: 'rack', name: 'R', singer: 'S', ext: 'mp3', size: data9.length, sig: sig9 }))
  await waitSent(n9 + 1)
  assert.equal(last().resume, true)
  assert.equal(last().seq, 2)
  // 续传后收到的 ack 必须 >= 续传起点（以前 flushedBytes 从 0 算，ack 永远停在 1，
  // 手机端认为没有进展、窗口耗尽只能超时失败 —— 表现就是「断点续传不可用」）
  const before = ic.sent.length
  toWatch(chunkOf('rack', 2, total9, data9))
  await waitSent(before + 1)
  let ackMsg = null
  for (let i = ic.sent.length - 1; i >= 0; i--) {
    if (ic.sent[i].type === 'ack' && ic.sent[i].id === 'rack') { ackMsg = ic.sent[i]; break }
  }
  assert.ok(ackMsg, '续传后应收到 ack')
  assert.ok(ackMsg.seq >= 2, '续传后 ack 不能从旧序号重新开始，实际 seq=' + ackMsg.seq)
  for (let s = 3; s < total9; s++) toWatch(chunkOf('rack', s, total9, data9))
  toWatch(msg('end', { id: 'rack' }))
  await sleep(200)
  assert.equal(last().type, 'done')
  assert.ok(files.get(P.musicUri('rack', 'mp3')).equals(data9), '续传后字节必须一致')
  console.log('PASS 续传后 ack 能从续传点继续推进')
}

console.log('ALL INTEGRITY TESTS PASS')
process.exit(0)
