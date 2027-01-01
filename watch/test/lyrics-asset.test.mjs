// 歌词解析 / 排版（纯逻辑）与「封面·歌词」附属文件传输的测试。
// 运行：npm test
import assert from 'node:assert'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(here, '..', 'src', 'utils')

/* ================= A. 纯逻辑：LRC 解析 + 排版 ================= */
const L = await import(pathToFileURL(path.join(srcDir, 'lrc.js')).href)
const LY = await import(pathToFileURL(path.join(srcDir, 'lyricLayout.js')).href)
const TM = await import(pathToFileURL(path.join(srcDir, 'textMetrics.js')).href)

// A1. 基本解析：元标签、毫秒、翻译行合并、offset
{
  const raw = [
    '[ti:雨中雨]',
    '[ar:黄子弘凡]',
    '[offset:-200]',
    '[00:01.50]第一句',
    '[00:05.20]第二句',
    '[00:05.20]second',
    '',
    '[00:09]第三句'
  ].join('\n')
  const r = L.parseLrc(raw)
  assert.equal(r.synced, true)
  assert.equal(r.lines.length, 3)
  assert.equal(r.lines[0].t, 1300) // 1500 - 200
  assert.equal(r.lines[1].text, '第二句')
  assert.equal(r.lines[1].sub, 'second')
  assert.equal(r.lines[2].t, 8800)
}

// A2. 一行多时间戳展开
{
  const r = L.parseLrc('[00:01.00][01:10.00][02:30.50]副歌')
  assert.equal(r.lines.length, 3)
  assert.equal(r.lines[2].t, 150500)
}

// A3. 纯文本歌词：synced=false，按顺序、不丢行
{
  const r = L.parseLrc('没有时间戳\n第二行\n\n第三行')
  assert.equal(r.synced, false)
  assert.deepEqual(r.lines.map((x) => x.text), ['没有时间戳', '第二行', '第三行'])
}

// A4. 空歌词
{
  const r = L.parseLrc('')
  assert.equal(r.synced, false)
  assert.equal(r.lines.length, 0)
}

// A5. 二分查找与行内进度
{
  const r = L.parseLrc('[00:01.00]a\n[00:03.00]b\n[00:07.00]c')
  assert.equal(L.indexAt(r.lines, 0), -1)
  assert.equal(L.indexAt(r.lines, 1000), 0)
  assert.equal(L.indexAt(r.lines, 2999), 0)
  assert.equal(L.indexAt(r.lines, 3000), 1)
  assert.equal(L.indexAt(r.lines, 99999), 2)
  assert.equal(L.lineProgress(r.lines, 1, 5000, 0), 0.5)
  assert.equal(L.lineProgress(r.lines, 2, 7000, 9000), 0)
  assert.equal(L.lineProgress(r.lines, 2, 9000, 9000), 1)
}

// A6. 排版：折行、行数、窗口裁剪、居中位移
{
  const r = L.parseLrc('[00:01.00]短句\n[00:03.00]这是一句非常非常非常非常非常非常长的歌词用来测试折行是否正常工作\n[00:09.00]尾句')
  const sheet = LY.buildSheet(r.lines, LY.METRICS)
  assert.ok(sheet.rows.length >= 4, '长句应折成多行，实际 ' + sheet.rows.length)
  assert.equal(sheet.counts[1] > 1, true)
  const w = LY.windowFor(sheet, 0, 5)
  assert.equal(w.first, 0)
  assert.ok(w.end - w.first <= 5)
  const last = sheet.rows.length - 1
  const w2 = LY.windowFor(sheet, last, 5)
  assert.equal(w2.end, sheet.rows.length)
  assert.ok(w2.first >= 0)
  const off = LY.centerOffset(sheet, 0, 132)
  assert.ok(off >= 0 && off < 132)

  // 当前句折成多行 + 翻译时：整块在视口内居中，块底不越过视口底
  const r2 = L.parseLrc('[00:01.00]上一句\n[00:03.00]I don\'t wanna take drugs in the club\n[00:03.00]我不想再在夜店里沉溺于药物\n[00:09.00]下一句')
  const sheet2 = LY.buildSheet(r2.lines, LY.METRICS)
  assert.equal(sheet2.counts[1] >= 2, true, '英文长句应折行')
  const sp = LY.blockSpan(sheet2, 1)
  assert.ok(sp && sp.h > LY.METRICS.pitch, '块高应包含折行与翻译')
  const stageH = 100
  const off2 = LY.blockOffset(sheet2, 1, stageH)
  assert.ok(off2 >= 0)
  assert.ok(off2 + sp.h <= stageH, `当前句块越出视口: off=${off2} h=${sp.h}`)
  // 单行块：与旧 centerOffset 等价（居中）
  const single = LY.buildSheet(L.parseLrc('[00:01.00]甲\n[00:03.00]乙\n[00:05.00]丙').lines, LY.METRICS)
  assert.equal(LY.blockOffset(single, 1, 132), Math.round((132 - 27) / 2))
  // 块比视口高：顶格（0）而不是负偏移把开头裁掉
  assert.equal(LY.blockOffset(sheet2, 1, 20), 0)
}

// A7. 逐字宽度：0 进度为 0，1.0 进度约等于整行宽
{
  const full = TM.textWidth('第一句话', 19)
  assert.ok(LY.inkWidth('第一句话', 0, 19) === 0)
  const half = LY.inkWidth('第一句话', 0.5, 19)
  assert.ok(half > 0 && half < full)
  assert.ok(Math.abs(LY.inkWidth('第一句话', 1, 19) - full) < 2)
}

// A8. 歌词时钟补偿：向前加 500ms（提前），且不小于 0（只影响歌词，不动进度条）
{
  assert.equal(L.lyricClockMs(3.2, 500), 3700)
  assert.equal(L.lyricClockMs(10, 500), 10500)
  assert.equal(L.lyricClockMs(0.2, 500), 700)
  assert.equal(L.lyricClockMs(-1, 500), 500)
  assert.equal(L.lyricClockMs(NaN, 500), 500)
  assert.equal(L.lyricClockMs(0, 0), 0)
  assert.equal(L.lyricClockMs(2, 0), 2000)
  // 与 indexAt 配合：第 3.0s 的句子在 2.7s 上报位置时就该提前亮起
  const r = L.parseLrc('[00:01.00]a\n[00:03.00]b')
  assert.equal(L.indexAt(r.lines, L.lyricClockMs(2.6, 500)), 1)
  assert.equal(L.indexAt(r.lines, L.lyricClockMs(1.0, 500)), 0)
  assert.equal(L.indexAt(r.lines, L.lyricClockMs(0.4, 500)), -1)
}

/* ================= B. 附属文件走同一条传输通道 ================= */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lxwatch-asset-'))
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const evts = []
R.subscribe((e) => evts.push(e))
R.init()
await sleep(30)

const msg = (type, extra) => Object.assign({ app: P.APP_ID, v: P.VERSION, type }, extra || {})
const toWatch = (m) => ic.onmessage && ic.onmessage({ data: JSON.stringify(m) })
const CH = P.CHUNK_RAW
function chunks(id, buf) {
  const total = Math.max(1, Math.ceil(buf.length / CH))
  const out = []
  for (let s = 0; s < total; s++) {
    out.push(msg('chunk', {
      id,
      seq: s,
      total,
      data: buf.subarray(s * CH, Math.min(buf.length, (s + 1) * CH)).toString('base64')
    }))
  }
  return { total, out }
}
async function settle(n) {
  for (let i = 0; i < 200 && ic.sent.length < n; i++) await sleep(5)
}

// B1. 先传音频
{
  const id = 'song001'
  const audio = crypto.randomBytes(30000)
  const n0 = ic.sent.length
  toWatch(msg('song', { id, name: '雨中雨', singer: '黄子弘凡', ext: 'mp3', size: audio.length }))
  await settle(n0 + 1)
  const c = chunks(id, audio)
  for (const m of c.out) { toWatch(m) }
  toWatch(msg('end', { id }))
  await sleep(80)
  const done = ic.sent.filter((x) => x.type === 'done' && x.id === id)
  assert.equal(done.length, 1, '音频应完成')
  const lib = R.getState().library
  assert.equal(lib.length, 1)
  assert.equal(!!lib[0].hasCover, false)
  assert.equal(!!lib[0].hasLyric, false)
}

// B2. 接着传封面（同 id、ext=jpg）：不进歌单，只打标记
{
  const id = 'song001'
  const jpg = crypto.randomBytes(4200)
  const n0 = ic.sent.length
  toWatch(msg('song', { id, name: '雨中雨', ext: 'jpg', size: jpg.length }))
  await settle(n0 + 1)
  const c = chunks(id, jpg)
  for (const m of c.out) toWatch(m)
  toWatch(msg('end', { id }))
  await sleep(80)
  const st = R.getState()
  assert.equal(st.library.length, 1, '附属文件不能把自己登记成歌')
  assert.equal(st.library[0].hasCover, true, '封面标记应写入')
  assert.ok(files.has(P.coverUri(id)), '封面文件应落盘')
  assert.equal(files.get(P.coverUri(id)).length, jpg.length)
}

// B3. 歌词（ext=lrc）
{
  const id = 'song001'
  const lrc = Buffer.from('[00:01.00]第一句\n[00:05.00]第二句\n', 'utf8')
  const n0 = ic.sent.length
  toWatch(msg('song', { id, name: '雨中雨', ext: 'lrc', size: lrc.length }))
  await settle(n0 + 1)
  const c = chunks(id, lrc)
  for (const m of c.out) toWatch(m)
  toWatch(msg('end', { id }))
  await sleep(80)
  const st = R.getState()
  assert.equal(st.library.length, 1)
  assert.equal(st.library[0].hasLyric, true)
  assert.equal(files.get(P.lyricUri(id)).toString('utf8').indexOf('第一句') > 0, true)
}

// B4. 模糊背景（id 带 -bg 后缀）：落盘但不影响歌单标记
{
  const id = 'song001-bg'
  const bg = crypto.randomBytes(2000)
  const n0 = ic.sent.length
  toWatch(msg('song', { id, name: 'bg', ext: 'jpg', size: bg.length }))
  await settle(n0 + 1)
  const c = chunks(id, bg)
  for (const m of c.out) toWatch(m)
  toWatch(msg('end', { id }))
  await sleep(80)
  assert.ok(files.has(P.bgUri('song001')), '背景图应落盘为 <id>-bg.jpg')
  assert.equal(R.getState().library.length, 1)
  assert.equal(R.getState().library[0].hasBg, true, '模糊背景标记应挂到父歌曲上')
}

// B5. 删歌连带删附属文件
{
  const n0 = ic.sent.length
  toWatch(msg('remove', { id: 'song001' }))
  await settle(n0 + 1)
  await sleep(60)
  assert.equal(files.has(P.coverUri('song001')), false, '封面应被清理')
  assert.equal(files.has(P.lyricUri('song001')), false, '歌词应被清理')
  assert.equal(files.has(P.bgUri('song001')), false, '背景应被清理')
}

// B6. 非法体积 / 非法扩展名
{
  const n0 = ic.sent.length
  toWatch(msg('song', { id: 'big', ext: 'jpg', size: P.MAX_ASSET_SIZE + 1 }))
  await settle(n0 + 1)
  const err = ic.sent[ic.sent.length - 1]
  assert.equal(err.type, 'err')
  assert.equal(err.code, 'too_large')
}

console.log('ALL LYRICS/ASSET TESTS PASS')
// 接收器挂了失联看门狗（setInterval），测试跑完主动退出
process.exit(0)
