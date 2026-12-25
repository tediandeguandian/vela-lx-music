/**
 * 文本排版估算：快应用没有「取文本实测宽高」的 API，<scroll>/绝对定位都要显式尺寸，
 * 所以只能按字宽估。口径统一为「宁可高估」——高估最多多一段空白，低估会把字裁掉。
 *
 * 字宽分档取自 MiBandBox 的实测经验和 MiSans 的字符宽度：
 *   CJK 全角 1.0em、拉丁小写 0.72em、大写 0.85em、细杆字母 0.3em、窄符号 0.34em。
 * 再乘 SAFETY 系数，避免个别字体比预估更胖导致折行少算一个字。
 *
 * 本文件不 import 任何 @system.*，可以直接用 Node 单测。
 */

const W_SPACE = 0.3
const W_NARROW = 0.34
const W_MEDIUM = 0.62
const W_DIGIT = 0.62
const W_LOW_NARROW = 0.3
const W_LOW_MID = 0.42
const W_LOW = 0.72
const W_UPPER = 0.85
const W_FULL = 1.0

const SAFETY = 1.06

const NARROW_CHARS = '.,:;!|\'"`()[]{}-/\\'
const LOW_NARROW = 'ijl'
const LOW_MID = 'frt'

/** 单个字符宽度（em） */
export function charWidthEm(code) {
  if (code === 32) return W_SPACE
  if (code >= 48 && code <= 57) return W_DIGIT
  if (code >= 65 && code <= 90) return code === 73 ? W_LOW_NARROW : W_UPPER
  if (code >= 97 && code <= 122) {
    const ch = String.fromCharCode(code)
    if (LOW_NARROW.indexOf(ch) >= 0) return W_LOW_NARROW
    if (LOW_MID.indexOf(ch) >= 0) return W_LOW_MID
    return W_LOW
  }
  if (code < 128) {
    if (NARROW_CHARS.indexOf(String.fromCharCode(code)) >= 0) return W_NARROW
    return W_MEDIUM
  }
  return W_FULL
}

/** 一段文本的排版宽度（px） */
export function textWidth(text, fontSize) {
  const s = String(text == null ? '' : text)
  let em = 0
  for (let i = 0; i < s.length; i++) em += charWidthEm(s.charCodeAt(i))
  return em * fontSize * SAFETY
}

/**
 * 贪心折行：按估算宽度把一行文字切成若干行，尽量在空格处断，中文逐字断。
 * 返回行字符串数组（保证至少一行）。
 */
export function wrapText(text, fontSize, maxWidth) {
  const s = String(text == null ? '' : text)
  if (!s) return ['']
  const out = []
  let line = ''
  let w = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i)
    const cw = charWidthEm(s.charCodeAt(i)) * fontSize * SAFETY
    if (w + cw > maxWidth && line) {
      // 英文单词尽量不拆：往回找一个空格断点（最多回退 12 个字）
      let cut = -1
      if (ch !== ' ') {
        for (let k = line.length - 1; k > 0 && k >= line.length - 12; k--) {
          if (line.charAt(k) === ' ') { cut = k; break }
        }
      }
      if (cut > 0) {
        out.push(line.slice(0, cut))
        line = line.slice(cut + 1)
      } else {
        out.push(line)
        line = ''
      }
      w = textWidth(line, fontSize)
    }
    if (ch === ' ' && !line) continue
    line += ch
    w += cw
  }
  if (line) out.push(line)
  return out.length ? out : ['']
}

/** 折行后的总高度（px） */
export function textHeight(text, fontSize, lineHeight, maxWidth) {
  const rows = wrapText(text, fontSize, maxWidth)
  return rows.length * lineHeight
}
