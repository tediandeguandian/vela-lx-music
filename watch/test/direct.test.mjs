// 手表端直连下载（路线 A：@system.fetch 自己拉音频写盘）的回归测试：
//   1) dlCore 纯函数：响应头大小写、Content-Range、Range 组装、下一段区间、扩展名、UTF-8 截断、完整性判断
//   2) 206 分段下载：分 3 段写完，字节完全一致，finalize 后 .part 消失、move 成 <sid>.mp3、登记进歌库
//   3) 中途断网：重试 2 次后失败 canFallback=true，.part 与 _dl.json 留下；「重启」（新实例）后从已收长度续传
//   4) 服务器不支持 Range（回 200 整包）：按 128KB 分段写盘，结果一致
//   5) 404 / 无直链(no_url) / 无 fetch(no_fetch) / 空间不足(no_space) 各自的错误码与 canFallback
//   6) 封面 + 歌词：封面 URL 抓下来写 <sid>.jpg（校验图片 magic），歌词写 <sid>.lrc，歌库条目标记正确
// 运行：node test/direct.test.mjs
import assert from 'node:assert'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(here, '..', 'src', 'utils')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxwatch-direct-'))
const stubDir = path.join(tmp, 'stubs')
fs.mkdirSync(stubDir)

fs.copyFileSync(path.join(here, 'stubs', 'interconnect.mjs'), path.join(stubDir, 'interconnect.mjs'))

// file 桩：故意按真实固件的「只认底层 ArrayBuffer 长度」建模（传视图会把整块缓冲区写进去），
// 并把 append / position 语义、move / copy 都实现出来
fs.writeFileSync(path.join(stubDir, 'file.mjs'), `
export const files = globalThis.__dfiles || (globalThis.__dfiles = new Map())
const dirs = new Set(['internal://files/'])
export default {
  mkdir(o) { dirs.add(o.uri); o.success && o.success() },
  get(o) {
    const buf = files.get(o.uri)
    if (buf) return o.success({ uri: o.uri, length: buf.length, type: 'file', lastModifiedTime: Date.now() })
    if (dirs.has(o.uri) || o.uri.endsWith('/')) return o.success({ uri: o.uri, length: 0, type: 'dir' })
    o.fail && o.fail({ data: 'not found' }, 301)
  },
  access(o) { (files.has(o.uri) || dirs.has(o.uri)) ? o.success() : o.fail() },
  writeArrayBuffer(o) {
    // 只认底层 ArrayBuffer：o.buffer 是视图时会把整个底层缓冲区写进去（真实固件行为）
    const b = Buffer.from(o.buffer.buffer)
    const cur = files.get(o.uri)
    if (o.append) {
      files.set(o.uri, cur ? Buffer.concat([cur, b]) : Buffer.from(b))
    } else if (typeof o.position === 'number') {
      const need = Math.max(cur ? cur.length : 0, o.position + b.length)
      const out = Buffer.alloc(need)
      if (cur) cur.copy(out, 0, 0, cur.length)
      b.copy(out, o.position)
      files.set(o.uri, out)
    } else {
      files.set(o.uri, Buffer.from(b))
    }
    o.success && o.success()
  },
  writeText(o) { files.set(o.uri, Buffer.from(o.text, 'utf8')); o.success && o.success() },
  readText(o) { files.has(o.uri) ? o.success({ text: files.get(o.uri).toString('utf8') }) : (o.fail && o.fail()) },
  delete(o) { files.delete(o.uri); o.success && o.success() },
  list(o) { o.success({ fileList: [] }) },
  move(o) {
    if (!files.has(o.srcUri)) return o.fail && o.fail({ data: 'no src' }, 301)
    files.set(o.dstUri, files.get(o.srcUri))
    files.delete(o.srcUri)
    o.success && o.success()
  },
  copy(o) {
    if (!files.has(o.srcUri)) return o.fail && o.fail({ data: 'no src' }, 301)
    files.set(o.dstUri, Buffer.from(files.get(o.srcUri)))
    o.success && o.success()
  },
  readArrayBuffer(o) {
    const cur = files.get(o.uri)
    if (!cur) return o.fail && o.fail({ data: 'not found' }, 301)
    // 真实固件（模拟器实测）回的是 { buffer: ArrayBuffer }
    const ab = new ArrayBuffer(cur.length)
    new Uint8Array(ab).set(cur)
    o.success && o.success({ buffer: ab })
  }
}
export function __putTmp(uri, buf) { files.set(uri, Buffer.from(buf)) }
`)

// device 桩：可用空间从 globalThis.__free 读
fs.writeFileSync(path.join(stubDir, 'device.mjs'), `
export default {
  getTotalStorage(o) { o && o.success && o.success({ totalStorage: 1907 * 1024 * 1024 }) },
  getAvailableStorage(o) {
    const free = globalThis.__free == null ? 1024 * 1024 * 1024 : globalThis.__free
    setTimeout(() => { o && o.success && o.success({ availableStorage: free }) }, 0)
  }
}
`)

for (const f of ['b64.js', 'crc32.js', 'protocol.js', 'storage.js', 'api.js', 'fs.js', 'receiver.js', 'dlCore.js']) {
  const code = fs.readFileSync(path.join(srcDir, f), 'utf8')
    .replace(/from '@system\.interconnect'/g, "from './stubs/interconnect.mjs'")
    .replace(/from '@system\.file'/g, "from './stubs/file.mjs'")
    .replace(/from '@system\.device'/g, "from './stubs/device.mjs'")
  fs.writeFileSync(path.join(tmp, f), code)
}

// online.js 桩：只留 dl.js 用到的 getDlInfo / getDlAssets（行为由 globalThis.__onlineDl / __onlineDlAssets 控制）
fs.writeFileSync(path.join(tmp, 'online.js'), `
export function getDlInfo(item, cb) {
  if (typeof globalThis.__onlineDl === 'function') globalThis.__onlineDl(item, cb)
  else cb(null, 'no stub')
}
export function getDlAssets(sid) {
  const m = globalThis.__onlineDlAssets
  return m && m[sid] ? m[sid] : null
}
`)

// dl.js：把 require('@system.fetch') 换成从 globalThis 取假 fetch 模块
{
  let code = fs.readFileSync(path.join(srcDir, 'dl.js'), 'utf8')
  const before = "const m = require('@system.fetch')"
  assert.ok(code.includes(before), 'dl.js 里应保留 require(@system.fetch) 的兜底写法')
  code = code.replace(before, 'const m = globalThis.__lxFetchMod || null')
  fs.writeFileSync(path.join(tmp, 'dl.js'), code)
}

const { files, __putTmp } = await import(pathToFileURL(path.join(stubDir, 'file.mjs')).href)
const P = await import(pathToFileURL(path.join(tmp, 'protocol.js')).href)
const R = await import(pathToFileURL(path.join(tmp, 'receiver.js')).href)
const core = await import(pathToFileURL(path.join(tmp, 'dlCore.js')).href)
const { createDownloader } = await import(pathToFileURL(path.join(tmp, 'dl.js')).href)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async(cond, ms = 4000, what = 'condition') => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (cond()) return
    await sleep(5)
  }
  throw new Error('timeout waiting for ' + what)
}

/* ---------- 0) dlCore 纯函数 ---------- */
{
  assert.equal(core.headerGet({ 'Content-Range': 'bytes 0-1/10' }, 'content-range'), 'bytes 0-1/10')
  assert.equal(core.headerGet({ 'content-length': ['42'] }, 'Content-Length'), '42')
  assert.equal(core.headerGet(null, 'x'), '')
  assert.deepEqual(core.parseContentRange('bytes 0-131071/5242880'), { start: 0, end: 131071, total: 5242880 })
  assert.deepEqual(core.parseContentRange('bytes 5-9/*'), { start: 5, end: 9, total: 0 })
  assert.equal(core.parseContentRange('bytes */5242880'), null)
  assert.equal(core.parseContentRange('chunk 0-1/2'), null)
  assert.equal(core.parseContentRange('bytes 9-5/10'), null)
  assert.equal(core.rangeHeader(0, 131071), 'bytes=0-131071')
  assert.deepEqual(core.nextRange(0, 0, 131072), { start: 0, end: 131071 })
  assert.deepEqual(core.nextRange(0, 100000, 131072), { start: 0, end: 99999 })
  assert.deepEqual(core.nextRange(131072, 300000, 131072), { start: 131072, end: 262143 })
  assert.equal(core.extFromUrl('http://x/a.flac?x=1'), 'flac')
  assert.equal(core.extFromUrl('http://x/stream?id=1', 'm4a'), 'm4a')
  assert.equal(core.extFromUrl('http://x/stream?id=1'), 'mp3')
  // UTF-8 截断：不能把中文/emoji 截成半个，且结果字节数 <= 上限
  const zh = '一二三四五' // 每字 3 字节
  assert.equal(core.truncateUtf8(zh, 7), '一二')
  assert.equal(Buffer.byteLength(core.truncateUtf8(zh, 8), 'utf8'), 6)
  const emoji = 'a😀b'
  const cut = core.truncateUtf8(emoji, 4)
  assert.equal(cut, 'a') // 1 + 4 > 4，emoji 整个不要
  assert.equal(core.truncateUtf8(emoji, 5), 'a😀')
  assert.equal(core.truncateUtf8('abc', 0), '')
  assert.equal(core.isComplete(0, 100), false)
  assert.equal(core.isComplete(100, 100), true)
  assert.equal(core.isComplete(99, 100), false)
  assert.equal(core.isComplete(50, 0), true)
}
console.log('PASS dlCore：响应头 / Content-Range / Range / 下一段 / 扩展名 / UTF-8 截断 / 完整性')

/* ---------- 假 fetch：按固件语义回 206/200，可注错误 ---------- */
const makeFetch = (buf, cfg = {}) => {
  const c = { calls: [], rangeStarts: [], ...cfg }
  const mod = {
    fetch(o) {
      const h = o.header || {}
      const range = String(h.Range || h.range || '')
      c.calls.push({ url: o.url, range, responseType: o.responseType })
      setTimeout(() => {
        // 封面等非 Range 请求
        if (!range) {
          if (c.picBuf && o.url === c.picUrl) {
            if (o.responseType === 'file' && !c.asString) {
              const uri = 'internal://files/' + o.url.split('/').pop().split('?')[0]
              __putTmp(uri, c.picBuf)
              o.success && o.success({ code: 200, data: uri, headers: { 'Content-Type': 'image/jpeg' } })
            } else {
              o.success && o.success({ code: 200, data: toAB(c.picBuf), headers: { 'Content-Type': 'image/jpeg' } })
            }
          } else {
            o.success && o.success({ code: 404, data: null, headers: {} })
          }
          return
        }
        if (c.failAll) {
          o.fail && o.fail({ data: 'network down' }, 500)
          return
        }
        if (c.http404) {
          o.success && o.success({ code: 404, data: null, headers: {} })
          return
        }
        if (c.noRangeHeader) {
          o.success && o.success({ code: 206, data: toAB(buf.subarray(0, 1024)), headers: {} })
          return
        }
        if (c.noRange) {
          // HTTP 200 整包（服务器忽略 Range）
          o.success && o.success({ code: 200, data: toAB(buf), headers: { 'Content-Length': String(buf.length) } })
          return
        }
        const m = /^bytes=(\d+)-(\d+)$/.exec(range)
        if (!m) { o.fail && o.fail({ data: 'bad range' }, 400); return }
        const start = Number(m[1])
        const end = Math.min(Number(m[2]), buf.length - 1)
        c.rangeStarts.push(start)
        c.types = c.types || []
        c.types.push(o.responseType)
        const part = buf.subarray(start, end + 1)
        const headers = {
          'content-range': `bytes ${start}-${end}/${buf.length}`,
          'Content-Length': String(part.length),
        }
        if (c.asString && o.responseType !== 'file') {
          // 模拟模拟器实测的固件行为：arraybuffer 被当文本解码，遇到 0x00 就截断
          const z = part.indexOf(0)
          const seg = z >= 0 ? part.subarray(0, z) : part
          o.success && o.success({ code: 206, data: Buffer.from(seg).toString('utf8'), headers })
          return
        }
        if (o.responseType === 'file') {
          // file 模式：响应体落到临时文件，data 是文件 uri
          const uri = 'internal://files/' + o.url.split('/').pop().split('?')[0]
          __putTmp(uri, part)
          o.success && o.success({ code: 206, data: uri, headers })
          return
        }
        o.success && o.success({ code: 206, data: toAB(part), headers })
      }, 0)
      return undefined // 回调形态（和手表固件一致）
    }
  }
  return { mod, c }
}
const toAB = (b) => {
  const out = new Uint8Array(b.length)
  out.set(b)
  return out.buffer
}

const SID = 'lxdltest1'
const SONG = {
  id: 'wy_100',
  sid: SID,
  source: 'wy',
  title: '直连测试歌',
  singer: '测试歌手',
  done: false
}
const ENTRY = {
  sid: SID,
  ext: 'mp3',
  picUrl: '',
  lyric: ''
}
const waitDone = (inst, ms = 8000) => waitFor(() => {
  const s = inst.getState()
  return s.state === 'done' || s.state === 'err'
}, ms, 'download settle')

const resetNet = () => {
  globalThis.__free = 1024 * 1024 * 1024
  globalThis.__onlineDl = null
  globalThis.__onlineDlAssets = null
  globalThis.__lxFetchMod = null
}

/* ---------- 1) 206 分段下载（3 段）+ 封面/歌词 + registerDownloaded ---------- */
{
  resetNet()
  const buf = crypto.randomBytes(300 * 1000)
  const pic = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(600)])
  const lyric = '[00:00.00]直连测试\n[00:01.00]第二行'
  const { mod, c } = makeFetch(buf, { picBuf: pic, picUrl: 'http://pic.example/c.jpg' })
  globalThis.__lxFetchMod = mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/a.mp3?x=1', ext: 'mp3', picUrl: 'http://pic.example/c.jpg', lyric }, '')

  const inst = createDownloader({})
  const states = []
  inst.subscribe((st) => states.push(st.state))
  assert.equal(inst.start(SONG), true, 'start 应该受理')
  assert.equal(inst.start(SONG), false, '同一时间只下一个')
  await waitDone(inst)
  const st = inst.getState()
  assert.equal(st.state, 'done', '应下载成功，got=' + JSON.stringify({ state: st.state, err: st.err }))
  assert.equal(st.percent, 100)
  assert.equal(st.total, buf.length)
  assert.equal(st.canFallback, false)
  assert.ok(states.includes('asking') && states.includes('run') && states.includes('done'), 'state 序列=' + states.join(','))

  const finalUri = P.musicUri(SID, 'mp3')
  assert.ok(files.has(finalUri), '正式文件应存在')
  assert.ok(files.get(finalUri).equals(buf), '下载的字节必须和源完全一致')
  assert.ok(!files.has(finalUri + '.part'), '.part 应被移走')
  assert.ok(!files.has(P.MUSIC_DIR + '_dl.json'), '断点标记应在完成后删掉')

  // 封面 / 歌词
  assert.ok(files.has(P.coverUri(SID)), '封面应写盘')
  assert.ok(files.get(P.coverUri(SID)).equals(pic), '封面字节一致')
  assert.ok(files.has(P.lyricUri(SID)), '歌词应写盘')
  assert.equal(files.get(P.lyricUri(SID)).toString('utf8'), lyric)

  // 3 段 Range 请求（128KB → 131072, 262144, ...）
  const ranged = c.calls.filter((x) => x.range)
  assert.equal(ranged.length, 3, '300KB / 128KB 应为 3 段，实际 ' + ranged.length)
  assert.deepEqual(c.rangeStarts, [0, 131072, 262144])
  assert.equal(ranged[0].range, 'bytes=0-131071')
  assert.equal(ranged[1].range, 'bytes=131072-262143')
  assert.equal(ranged[2].range, 'bytes=262144-' + (buf.length - 1), '最后一段要夹到文件尾')

  // 歌库登记（真实 receiver.registerDownloaded）：library.json + state
  const lib = JSON.parse(files.get(P.LIBRARY_URI).toString('utf8'))
  assert.equal(lib.items.length, 1)
  const it = lib.items[0]
  assert.equal(it.id, SID)
  assert.equal(it.name, '直连测试歌')
  assert.equal(it.singer, '测试歌手')
  assert.equal(it.ext, 'mp3')
  assert.equal(it.size, buf.length)
  assert.equal(it.uri, finalUri)
  assert.equal(it.hasCover, true)
  assert.equal(it.hasLyric, true)
  console.log('PASS 206 分段下载：3 段写完字节一致 / 封面歌词落盘 / 登记进歌库')

  /* ---------- 2) 再下一次同歌：旧条目同 id 不重复 + 从手机拿到的 url 扩展名变了要删旧文件 ---------- */
  const { mod: mod2 } = makeFetch(buf, {})
  globalThis.__lxFetchMod = mod2
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/a.flac', ext: 'flac', picUrl: '', lyric: '' }, '')
  const inst2 = createDownloader({})
  assert.equal(inst2.start(SONG), true)
  await waitDone(inst2)
  assert.equal(inst2.getState().state, 'done')
  const flacUri = P.musicUri(SID, 'flac')
  assert.ok(files.has(flacUri), '新扩展名文件应存在')
  assert.ok(!files.has(finalUri), '旧扩展名文件应被删')
  assert.ok(!files.has(P.coverUri(SID)), '这次没封面：旧封面应清掉')
  const lib2 = JSON.parse(files.get(P.LIBRARY_URI).toString('utf8'))
  assert.equal(lib2.items.length, 1, '同 id 不应出现两条')
  assert.equal(lib2.items[0].ext, 'flac')
  assert.equal(lib2.items[0].hasCover, false)
  // 清场，后面的用例用干净的目录
  for (const k of Array.from(files.keys())) files.delete(k)
  console.log('PASS 同 id 重下：单条目替换 / 旧扩展名文件与旧封面清掉')
}

/* ---------- 3) 中途断网 + 重启续传 ---------- */
{
  resetNet()
  const buf = crypto.randomBytes(300 * 1000)
  const { mod, c } = makeFetch(buf, {})
  globalThis.__lxFetchMod = mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/b.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  // 第一段成功后网络挂掉
  const origFetch = mod.fetch.bind(mod)
  let okCount = 0
  let failCount = 0
  mod.fetch = (o) => {
    if (o.header && o.header.Range) {
      if (okCount >= 1) { failCount++; setTimeout(() => o.fail && o.fail({ data: 'reset' }, 500), 0); return }
      okCount++
    }
    return origFetch(o)
  }

  const inst = createDownloader({})
  inst.subscribe(() => {})
  assert.equal(inst.start(SONG), true)
  await waitDone(inst, 10000)
  let st = inst.getState()
  assert.equal(st.state, 'err')
  assert.equal(st.canFallback, true, '网络失败 → 允许回落手机推送')
  assert.ok(st.err.length > 0)
  const partUri = P.musicUri(SID, 'mp3') + '.part'
  assert.ok(files.has(partUri), '半截 .part 要留着续传')
  assert.equal(files.get(partUri).length, 131072, '应正好收到第一段 128KB')
  assert.ok(!files.has(P.musicUri(SID, 'mp3')), '未完成不能出现正式文件')
  const mark = JSON.parse(files.get(P.MUSIC_DIR + '_dl.json').toString('utf8'))
  assert.equal(mark.sid, SID)
  assert.equal(mark.ext, 'mp3')
  assert.equal(mark.total, buf.length)
  assert.equal(c.calls.length, 1, '成功的那一段只请求 1 次')
  assert.equal(failCount, 1 + 2, '首失败 1 次 + 重试 2 次后放弃')
  console.log('PASS 断网失败：留下 128KB .part + _dl.json 标记，canFallback=true')

  // 「重启」：新实例（内存状态全新），同一个盘
  const { mod: mod3, c: c3 } = makeFetch(buf, {})
  globalThis.__lxFetchMod = mod3
  const inst2 = createDownloader({})
  assert.equal(inst2.start(SONG), true)
  await waitDone(inst2, 10000)
  st = inst2.getState()
  assert.equal(st.state, 'done', '续传应成功，got=' + JSON.stringify({ state: st.state, err: st.err }))
  assert.equal(c3.rangeStarts[0], 131072, '续传的第一段要从未收长度开始，实际=' + c3.rangeStarts[0])
  assert.equal(c3.calls.length, 2, '300KB - 128KB 剩 1 段 + 尾巴？实际请求 ' + c3.calls.length + ' 次')
  const finalUri = P.musicUri(SID, 'mp3')
  assert.ok(files.get(finalUri).equals(buf), '续传拼起来的文件必须和源完全一致')
  assert.ok(!files.has(partUri), '.part 应移走')
  assert.ok(!files.has(P.MUSIC_DIR + '_dl.json'), '标记应删掉')
  const lib = JSON.parse(files.get(P.LIBRARY_URI).toString('utf8'))
  assert.equal(lib.items.length, 1)
  assert.equal(lib.items[0].size, buf.length)
  for (const k of Array.from(files.keys())) files.delete(k)
  console.log('PASS 重启续传：从 bytes=131072 接着下，合并后字节一致')
}

/* ---------- 4) 服务器不支持 Range（200 整包） ---------- */
{
  resetNet()
  const buf = crypto.randomBytes(300 * 1000)
  const { mod, c } = makeFetch(buf, { noRange: true })
  globalThis.__lxFetchMod = mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/c.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  const inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  const st = inst.getState()
  assert.equal(st.state, 'done', '200 整包也要能完成，got=' + JSON.stringify({ state: st.state, err: st.err }))
  assert.equal(c.calls.length, 1, '整包只需一次请求')
  assert.ok(files.get(P.musicUri(SID, 'mp3')).equals(buf), '整包写盘字节一致')
  for (const k of Array.from(files.keys())) files.delete(k)
  console.log('PASS 服务器不支持 Range：200 整包按 128KB 分段落盘，字节一致')
}

/* ---------- 4.5) 固件把 arraybuffer 当文本（模拟器实测）：自动改走 file 模式并记住 ---------- */
{
  resetNet()
  const buf = crypto.randomBytes(300 * 1000)
  buf[5] = 0 // 确保文本形态会在第 5 个字节被 NUL 截断
  const { mod, c } = makeFetch(buf, { asString: true })
  globalThis.__lxFetchMod = mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/d.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  const inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  const st = inst.getState()
  assert.equal(st.state, 'done', '降级 file 模式后应下载成功，got=' + JSON.stringify({ state: st.state, err: st.err }))
  assert.ok(files.get(P.musicUri(SID, 'mp3')).equals(buf), 'file 模式下载的字节必须和源一致')
  const ranged = c.calls.filter((x) => x.range)
  assert.equal(ranged.length, 4, '3 段 + 第一次 arraybuffer 失败后同段用 file 重试 1 次，实际=' + ranged.length)
  assert.equal(ranged[0].responseType, 'arraybuffer')
  assert.equal(ranged[1].responseType, 'file')
  assert.equal(ranged[1].range, ranged[0].range, '重试要的是同一段')
  assert.ok(ranged.slice(2).every((x) => x.responseType === 'file'), '记住 file 模式：后续段直接 file')
  assert.ok(!files.has('internal://files/d.mp3'), 'fetch 的临时文件读完要删掉')
  for (const k of Array.from(files.keys())) files.delete(k)
  console.log('PASS 固件不支持 arraybuffer 二进制：自动降级 file 模式重下同段，后续段直接 file，字节一致')
}

/* ---------- 5) 404 / 无直链 / 无 fetch / 无 Content-Range / 空间不足 ---------- */
{
  resetNet()
  // 404
  const { mod } = makeFetch(crypto.randomBytes(1000), { http404: true })
  globalThis.__lxFetchMod = mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/x.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  let inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  let st = inst.getState()
  assert.equal(st.state, 'err')
  assert.equal(st.canFallback, true, '404 应回落到手机推送')
  assert.equal(st.err, '下载失败，请稍后重试')
  assert.ok(!files.has(P.musicUri(SID, 'mp3')))

  // 无直链（手机端取不到）：不回落
  resetNet()
  globalThis.__lxFetchMod = { fetch() { throw new Error('不该发起请求') } }
  globalThis.__onlineDl = (item, cb) => cb(null, '歌曲信息已过期，请回到「我喜欢」刷新一下')
  inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  st = inst.getState()
  assert.equal(st.state, 'err')
  assert.equal(st.canFallback, false, '手机都拿不到地址，回落也没用')
  assert.ok(st.err.includes('歌曲信息已过期'))

  // 手表不支持 @system.fetch：回落
  resetNet()
  globalThis.__lxFetchMod = null
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/x.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  st = inst.getState()
  assert.equal(st.state, 'err')
  assert.equal(st.canFallback, true)
  assert.equal(st.err, '当前手表无法直接下载')

  // 206 但没有 Content-Range：回落
  resetNet()
  const nr = makeFetch(crypto.randomBytes(5000), { noRangeHeader: true })
  globalThis.__lxFetchMod = nr.mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/x.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  st = inst.getState()
  assert.equal(st.state, 'err')
  assert.equal(st.canFallback, true)
  assert.equal(st.err, '下载数据异常，请重试')

  // 空间不足：不回落（手机推也一样没地方放）
  resetNet()
  const big = crypto.randomBytes(300 * 1000)
  const sp = makeFetch(big, {})
  globalThis.__lxFetchMod = sp.mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/x.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  globalThis.__free = 4 * 1024 * 1024
  inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  st = inst.getState()
  assert.equal(st.state, 'err')
  assert.equal(st.err, '手表剩余空间不足')
  assert.equal(st.canFallback, false)
  assert.equal(sp.c.calls.length, 0, '空间不足时不应发起请求')
  resetNet()
  for (const k of Array.from(files.keys())) files.delete(k)
  console.log('PASS 失败分支：404/无直链/无fetch/坏区间/空间不足 的错误码与 canFallback')
}

/* ---------- 8) 息屏挂起 / 回调丢失：kick() 把卡住的那一段作废重发，盘上进度不动 ---------- */
{
  resetNet()
  for (const k of Array.from(files.keys())) files.delete(k)
  const buf = crypto.randomBytes(300 * 1000)
  let hang = true
  let calls = 0
  const mod = {
    fetch(o) {
      const range = String((o.header || {}).Range || '')
      calls++
      if (hang && range) { hang = false; return } // 第一次请求随息屏被系统掐了：永不回调
      setTimeout(() => {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range)
        const start = Number(m[1])
        const end = Math.min(Number(m[2]), buf.length - 1)
        const part = buf.subarray(start, end + 1)
        o.success && o.success({
          code: 206,
          data: toAB(part),
          headers: { 'content-range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': String(part.length) }
        })
      }, 0)
    }
  }
  globalThis.__lxFetchMod = mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/hang.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  const inst = createDownloader({})
  assert.equal(inst.kick(), false, '没在下载时 kick 应返回 false')
  inst.start(SONG)
  await waitFor(() => inst.getState().state === 'run' && calls >= 1, 3000, 'first hanging fetch')
  await sleep(60)
  let st = inst.getState()
  assert.equal(st.state, 'run')
  assert.equal(st.received, 0, '第一段没回来，盘上应该是 0')
  assert.equal(inst.kick(), true, '下载中 kick 应重新发起当前段')
  await waitDone(inst)
  st = inst.getState()
  assert.equal(st.state, 'done', 'kick 后应能下完，got=' + JSON.stringify({ state: st.state, err: st.err }))
  assert.ok(calls >= 4, '应重发了第一段并继续下完后续段，calls=' + calls)
  const got = files.get(P.musicUri(SID, 'mp3'))
  assert.equal(got.length, buf.length)
  assert.equal(crypto.createHash('sha256').update(got).digest('hex'), crypto.createHash('sha256').update(buf).digest('hex'))
  assert.equal(inst.kick(), false, '下完后 kick 应返回 false')
  for (const k of Array.from(files.keys())) files.delete(k)
  console.log('PASS 息屏卡住：kick() 作废丢失的请求、重发当前段并从断点下完，字节一致')
}

/* ---------- 9) 200 整包太大（>1.5MB）：不硬读进内存，标 canFallback 回落 ---------- */
{
  resetNet()
  const buf = crypto.randomBytes(2 * 1024 * 1024)
  const { mod } = makeFetch(buf, { noRange: true })
  globalThis.__lxFetchMod = mod
  globalThis.__onlineDl = (item, cb) => cb({ url: 'http://cdn.example/huge.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  const inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  const st = inst.getState()
  assert.equal(st.state, 'err', '200 整包超过上限应失败')
  assert.equal(st.err, '歌曲文件较大，暂时无法下载')
  assert.equal(st.canFallback, true, '超限应允许走兜底通道')
  assert.equal(files.has(P.musicUri(SID, 'mp3')), false, '不应写出半截/整包文件')
  for (const k of Array.from(files.keys())) files.delete(k)
  console.log('PASS 200 整包超限：不整包进内存，标 canFallback 回落')
}

/* ---------- 10) 直连下载的封面/歌词补帧（online_dl_meta → getDlAssets）：收尾时补写歌词 ---------- */
{
  resetNet()
  for (const k of Array.from(files.keys())) files.delete(k)
  const buf = crypto.randomBytes(300 * 1000)
  const { mod } = makeFetch(buf, {})
  globalThis.__lxFetchMod = mod
  // online_dl_res 只带直链（新协议）：封面/歌词随后由 online_dl_meta 补帧，写进 online 模块的 dlAssets
  globalThis.__onlineDl = (item, cb) => {
    globalThis.__onlineDlAssets = { [SID]: { picUrl: '', lyric: '[00:00.00]补帧歌词' } }
    cb({ url: 'http://cdn.example/late.mp3', ext: 'mp3', picUrl: '', lyric: '' }, '')
  }
  const inst = createDownloader({})
  inst.start(SONG)
  await waitDone(inst)
  const st = inst.getState()
  assert.equal(st.state, 'done', '应下载完成，got=' + JSON.stringify({ state: st.state, err: st.err }))
  assert.equal(files.get(P.lyricUri(SID)).toString('utf8'), '[00:00.00]补帧歌词', '收尾时应写进补帧歌词')
  // 没有 online_bg 时不应把原图/封面写进 <sid>-bg.jpg（背景只认手机烘好的模糊图）
  assert.equal(files.has(P.bgUri(SID)), false, '不应自己生成 -bg.jpg')
  for (const k of Array.from(files.keys())) files.delete(k)
  console.log('PASS 封面/歌词补帧：online_dl_meta 的歌词收尾补写；未模糊原图不写进 -bg.jpg')
}

console.log('ALL DIRECT DOWNLOAD TESTS PASSED')
process.exit(0)