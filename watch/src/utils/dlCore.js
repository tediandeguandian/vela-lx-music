/**
 * 手表端直连下载（路线 A）的纯逻辑：不碰任何 @system.*，可在 Node 里直接单测。
 *
 * 做法：手机端只把这首歌的**直链**（+ 可选的封面地址 / 歌词）发给手表，
 * 手表自己用 @system.fetch 按 Range 分段拉音频、按偏移写盘；
 * 不再让手机把整首歌从蓝牙分块通道一段段推过来（那条通道只有 4KB/s 量级）。
 */

/**
 * 大小写不敏感地取响应头。Vela fetch 的 headers 有的固件是小写 key，有的是首字母大写。
 */
export function headerGet(headers, name) {
  if (!headers || !name) return ''
  const want = String(name).toLowerCase()
  if (typeof headers !== 'object') return ''
  for (const k in headers) {
    if (!Object.prototype.hasOwnProperty.call(headers, k)) continue
    if (String(k).toLowerCase() !== want) continue
    const v = headers[k]
    if (Array.isArray(v)) return v.length ? String(v[0]) : ''
    return v == null ? '' : String(v)
  }
  return ''
}

/**
 * 解析 Content-Range，例：`bytes 0-131071/5242880`（总长也可能是 `*`）。
 * 返回 { start, end, total }（total 为 0 表示未知），解析不了返回 null。
 */
export function parseContentRange(v) {
  const m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(String(v == null ? '' : v))
  if (!m) return null
  const start = Number(m[1])
  const end = Number(m[2])
  const total = m[3] === '*' ? 0 : Number(m[3])
  if (!isFinite(start) || !isFinite(end) || !isFinite(total)) return null
  if (start < 0 || end < start) return null
  return { start, end, total }
}

/** 组装 Range 请求头（end 含） */
export function rangeHeader(start, end) {
  return 'bytes=' + Math.max(0, Math.floor(start)) + '-' + Math.max(0, Math.floor(end))
}

/**
 * 下一段要请求的字节区间：从 received 开始，最多 chunk 字节；已知总长时夹到文件尾。
 * end 是「含」的（HTTP Range 语义）。
 */
export function nextRange(received, total, chunk) {
  const start = Math.max(0, Math.floor(received || 0))
  const size = Math.max(1024, Math.floor(chunk || 0))
  let end = start + size - 1
  if (total > 0 && end > total - 1) end = total - 1
  return { start, end }
}

/** 从直链猜音频扩展名，猜不到用 fallback（手机端给不了的兜底 mp3） */
export function extFromUrl(url, fallback) {
  const m = /\.(mp3|flac|m4a|aac|wav|ogg|ape)(?:$|[?#])/i.exec(String(url == null ? '' : url))
  if (m) return m[1].toLowerCase()
  const f = String(fallback == null ? '' : fallback).toLowerCase().replace(/^\./, '')
  return /^(mp3|flac|m4a|aac|wav|ogg|ape)$/.test(f) ? f : 'mp3'
}

/**
 * 按 UTF-8 字节数截断（手机→手表单帧安全线约 12KB；歌词整段塞过去会超帧）。
 * 不会把多字节字符 / 代理对截成半个。
 */
export function truncateUtf8(s, maxBytes) {
  const str = String(s == null ? '' : s)
  const cap = Number(maxBytes) || 0
  if (cap <= 0 || !str) return ''
  let bytes = 0
  let out = ''
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    let size = 3
    let piece = str[i]
    if (code < 0x80) size = 1
    else if (code < 0x800) size = 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        size = 4
        piece = str[i] + str[i + 1]
      }
    }
    if (bytes + size > cap) break
    out += piece
    bytes += size
    if (size === 4) i++
  }
  return out
}

/** 下载是否已经完整：总长已知时必须正好相等；未知时只要求收到过数据 */
export function isComplete(received, total) {
  const r = Number(received) || 0
  const t = Number(total) || 0
  if (r <= 0) return false
  if (t > 0) return r === t
  return true
}

/**
 * 从响应头/状态码推总长：
 *   - 206 看 Content-Range 的 /total
 *   - 200 看 Content-Length 或整包长度
 * 返回 0 表示未知。
 */
export function resolveTotal(code, headers, chunkLen) {
  const c = Number(code) || 0
  if (c === 206) {
    const cr = parseContentRange(headerGet(headers, 'content-range'))
    if (cr && cr.total > 0) return cr.total
  }
  const cl = Number(headerGet(headers, 'content-length'))
  if (isFinite(cl) && cl > 0) return cl
  return Number(chunkLen) > 0 ? Number(chunkLen) : 0
}