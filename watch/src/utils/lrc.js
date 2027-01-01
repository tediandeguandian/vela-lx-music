/**
 * LRC 解析与时间轴查找（纯逻辑，可 Node 单测）。
 *
 * 支持：
 *   [mm:ss]、[mm:ss.xx]、[mm:ss.xxx]、[mm:ss:xx]（冒号分隔的毫秒也认）
 *   一行挂多个时间戳 → 展开成多条
 *   [offset:+/-ms] 全局偏移
 *   [ar:][ti:][al:][by:][re:][ve:][length:] 等元标签忽略
 *   同一时刻的第二条（通常是翻译）合成 sub 字段
 *   完全没有时间戳的纯文本 → synced=false，按行顺序展示、不滚动
 *
 * 时间单位统一毫秒。
 */

const META = /^\[(ar|ti|al|by|offset|re|ve|length|kana|tool):([^\]]*)\]/i
const TS = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g

function toMs(min, sec, frac) {
  const m = Number(min) || 0
  const s = Number(sec) || 0
  let ms = 0
  if (frac != null && frac !== '') {
    const f = String(frac)
    // .5 => 500ms，.50 => 500ms，.500 => 500ms
    ms = Number(f) * (f.length === 1 ? 100 : f.length === 2 ? 10 : 1)
  }
  return Math.round(m * 60000 + s * 1000 + ms)
}

/** 去掉时间戳与元标签，剩下的才是歌词正文 */
function stripTags(line) {
  return line.replace(TS, '').replace(/\[[^\]]*\]/g, '').trim()
}

function cleanLine(text) {
  return String(text || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
}

/**
 * @param {string} raw LRC 原文
 * @returns {{synced:boolean, offset:number, lines:Array<{t:number,text:string,sub:string}>}}
 */
export function parseLrc(raw) {
  const text = String(raw == null ? '' : raw).replace(/^\uFEFF/, '')
  const src = text.split(/\r\n|\r|\n/)
  let offset = 0
  const timed = []
  const plain = []

  for (let i = 0; i < src.length; i++) {
    const rawLine = src[i]
    const line = rawLine.replace(/^\s+/, '')
    if (!line) continue

    // 元标签（一行里可能挂多个）
    let rest = line
    let m
    while ((m = META.exec(rest))) {
      if (m[1].toLowerCase() === 'offset') {
        const v = Number(String(m[2]).trim())
        if (isFinite(v)) offset = Math.round(v)
      }
      rest = rest.slice(m[0].length).replace(/^\s+/, '')
    }
    if (!rest) continue

    TS.lastIndex = 0
    const stamps = []
    let t
    while ((t = TS.exec(rest))) {
      stamps.push(toMs(t[1], t[2], t[3]))
    }
    const body = cleanLine(stripTags(rest))
    if (!stamps.length) {
      if (body) plain.push(body)
      continue
    }
    // 时间戳在、文字为空：这段是间奏/空白行，保留一个空文本占位（不断句）
    for (let k = 0; k < stamps.length; k++) {
      timed.push({ t: stamps[k], text: body, sub: '' })
    }
  }

  if (!timed.length) {
    // 纯文本歌词：不滚动、不逐字，整段按顺序展示
    return { synced: false, offset, lines: plain.map((x) => ({ t: -1, text: x, sub: '' })) }
  }

  timed.sort((a, b) => a.t - b.t)

  // 同一时刻的第二条并入 sub（原文 + 翻译的常见排法）
  const merged = []
  for (let i = 0; i < timed.length; i++) {
    const it = timed[i]
    const last = merged[merged.length - 1]
    if (last && last.t === it.t) {
      if (!last.sub && it.text) last.sub = it.text
      else if (it.text) last.sub = last.sub ? last.sub + ' / ' + it.text : it.text
      continue
    }
    merged.push({ t: it.t, text: it.text, sub: it.sub || '' })
  }

  // 应用全局偏移：正值表示歌词整体延后显示
  if (offset) {
    for (let i = 0; i < merged.length; i++) {
      merged[i].t = Math.max(0, merged[i].t + offset)
    }
  }

  return { synced: true, offset, lines: merged }
}

/**
 * 二分查找：最后一个 t <= ms 的下标；ms 早于第一条时返回 -1。
 * lines 必须按 t 升序（parseLrc 已保证）。
 */
export function indexAt(lines, ms) {
  if (!lines || !lines.length) return -1
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].t <= ms) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

/** 当前行在本行时间轴上的进度 0..1（到下一行时间戳为止；最后一行用 durMs 兜底） */
export function lineProgress(lines, idx, ms, durMs) {
  if (idx < 0) return 0
  const cur = lines[idx]
  if (!cur) return 0
  const next = lines[idx + 1]
  const end = next ? next.t : (durMs && durMs > cur.t ? durMs : cur.t + 4000)
  const span = Math.max(1, end - cur.t)
  const p = (ms - cur.t) / span
  return p < 0 ? 0 : p > 1 ? 1 : p
}

/**
 * 歌词时钟补偿：设备上报的播放位置（整秒跳变 + 250ms 轮询 + 音频管道延迟）
 * 比实际听到的声音约晚 leadMs，所以歌词时间轴要往前加 leadMs（提前），
 * 这样同一时刻会亮起更靠后的那一句，才不会慢半拍。
 * 返回给 indexAt / lineProgress 用的毫秒时间轴（不小于 0）。
 */
export function lyricClockMs(curSec, leadMs) {
  const s = Number(curSec)
  const lead = Number(leadMs)
  const ms = (isFinite(s) && s > 0 ? s : 0) * 1000 + (isFinite(lead) && lead > 0 ? lead : 0)
  return ms > 0 ? ms : 0
}

export default { parseLrc, indexAt, lineProgress, lyricClockMs }
