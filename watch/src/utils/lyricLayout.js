/**
 * 歌词排版：把解析后的歌词排成「一行一个绝对坐标」的行数组，并按视口裁剪出要渲染的窗口。
 *
 * 为什么不直接给一个 <text> 塞整篇 + scroll：
 *   手表屏幕只有 216dp 宽，歌词要「当前句居中、上下各留两句做上下文」，
 *   整篇塞进去再滚动不好控制当前句落点，而且整篇节点渲染在 Vela 上很重。
 * 这里的做法（参考 MiBandBox 的 lyricWindow 思路，代码自己写）：
 *   1. 全量算几何（只算数字，不建节点）；
 *   2. 每帧只把当前行 ±N 行塞进 for，节点数恒定；
 *   3. 当前行居中的位移是一个数，所有行共用。
 *
 * 本文件不 import 任何 @system.*，可直接 Node 单测。
 */
import { wrapText, textWidth } from './textMetrics.js'

/** 默认排版参数（字号/行距按 216dp 屏调） */
export const METRICS = {
  width: 372,
  font: 19,
  pitch: 27,
  subFont: 14,
  subPitch: 22,
  height: 132
}

/**
 * 排成行数组。
 * @returns {{rows:Array, starts:Array, counts:Array, height:number}}
 *   rows[i] = { li: 歌词行下标, text, y, h, sub }
 */
export function buildSheet(lines, metrics) {
  const m = Object.assign({}, METRICS, metrics || {})
  const rows = []
  const starts = []
  const counts = []
  let y = 0
  const list = lines || []
  for (let li = 0; li < list.length; li++) {
    const line = list[li] || {}
    const main = String(line.text || '')
    const sub = String(line.sub || '')
    starts[li] = rows.length
    let n = 0
    if (!main) {
      // 空行（间奏）：留半句高度，别让上下文突然挤在一起
      rows.push({ li, text: '', y, h: Math.round(m.pitch * 0.7), sub: false })
      y += Math.round(m.pitch * 0.7)
      n++
    } else {
      const pieces = wrapText(main, m.font, m.width)
      for (let i = 0; i < pieces.length; i++) {
        rows.push({ li, text: pieces[i], y, h: m.pitch, sub: false })
        y += m.pitch
        n++
      }
    }
    if (sub) {
      const sp = wrapText(sub, m.subFont, m.width)
      for (let i = 0; i < sp.length; i++) {
        rows.push({ li, text: sp[i], y, h: m.subPitch, sub: true })
        y += m.subPitch
        n++
      }
    }
    counts[li] = n
  }
  return { rows, starts, counts, height: y, metrics: m }
}

/** 当前歌词行对应的首个行下标（行不存在时返回 -1） */
export function rowOfLine(sheet, li) {
  if (!sheet || li < 0 || li >= sheet.starts.length) return -1
  return sheet.starts[li]
}

/**
 * 视口窗口：以 curRow 为中心取 maxRows 行，边界处自动收拢（不越界、不做空白填充）。
 * 返回 { first, end }，end 开区间。
 */
export function windowFor(sheet, curRow, maxRows, old) {
  const n = sheet && sheet.rows ? sheet.rows.length : 0
  const m = Math.max(1, maxRows || 5)
  if (!n) return { first: 0, end: 0 }
  const c = curRow < 0 ? 0 : curRow
  // 旧窗口还「装得下」当前行且两侧余量够，就直接复用，省掉一次重排
  if (old && old.end - old.first >= m) {
    const half = Math.floor((m - 1) / 2)
    if (c - old.first >= half - 1 && old.end - 1 - c >= half - 1) return old
  }
  let first = c - Math.floor((m - 1) / 2)
  if (first < 0) first = 0
  let end = first + m
  if (end > n) {
    end = n
    first = Math.max(0, end - m)
  }
  return { first, end }
}

/** 当前歌词块（该句所有折行 + 翻译）的纵向范围：y0 块顶，h 块高 */
export function blockSpan(sheet, li) {
  const rows = sheet && sheet.rows
  if (!rows || !sheet.starts || li < 0 || li >= sheet.starts.length) return null
  const first = sheet.starts[li]
  const n = sheet.counts[li] || 0
  if (!n || first < 0 || first + n > rows.length) return null
  const y0 = rows[first].y
  const last = rows[first + n - 1]
  return { y0, h: last.y + last.h - y0 }
}

/**
 * 当前歌词块在视口里垂直居中的位移（含折行与翻译）。
 * 块比视口还高时顶到 0，由视口裁剪，至少保证句首可见。
 */
export function blockOffset(sheet, li, stageHeight) {
  const sp = blockSpan(sheet, li)
  if (!sp) return 0
  const h = Math.max(0, Number(stageHeight) || 0)
  const off = Math.round((h - sp.h) / 2)
  return off > 0 ? off : 0
}

/**
 * 当前行居中时的位移（单行版，保留给旧调用）：所有可见行的 top = stageTop + (row.y - 当前行 y) + 这个偏移。
 */
export function centerOffset(sheet, curRow, stageHeight) {
  const rows = sheet && sheet.rows
  if (!rows || !rows.length) return 0
  const c = curRow < 0 ? 0 : Math.min(curRow, rows.length - 1)
  const h = rows[c].h || sheet.metrics.pitch
  return Math.round((stageHeight - h) / 2)
}

/**
 * 逐字高亮：当前行已经「唱到」第几个字。
 * 行内按字数等比分配本行时长（LRC 只有行级时间戳，字级只能均分）。
 */
export function inkChars(text, frac) {
  const s = String(text == null ? '' : text)
  if (!s) return 0
  const f = frac < 0 ? 0 : frac > 1 ? 1 : frac
  return Math.floor(s.length * f)
}

/** 已唱部分的排版宽度（px），用于 inkClip 的宽度 */
export function inkWidth(text, frac, fontSize) {
  const s = String(text == null ? '' : text)
  const k = inkChars(s, frac)
  if (!k) return 0
  return Math.round(textWidth(s.slice(0, k), fontSize))
}

export default { METRICS, buildSheet, rowOfLine, windowFor, centerOffset, blockSpan, blockOffset, inkChars, inkWidth }
