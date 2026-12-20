/**
 * 洛雪手表端 <-> 手机端 传输协议（纯逻辑，不碰任何 @system.*，可用 Node 直接单测）。
 *
 * 通道：@system.interconnect（手机端用「小米穿戴能力开放 SDK」的 getMessageApi().sendMessage）
 * 所有消息都是 UTF-8 JSON；手机→手表单帧上限按 MiBandBox 实测安全线 12KB 设计，
 * 原始音频块 CHUNK_RAW=20480B（20KB），BASE64 后 27308B，加信封约 27.4KB 一帧。
 * 这个尺寸取自同通道上的实测先例（弦电子书 v3.1 固定 20KB/块走 system.interconnect ↔ MessageApi），
 * 不是按 BLE MTU 猜的。
 *
 * 传输节奏照抄小米运动健康 App 的音乐导入（实测 4.32MB / 40s ≈ 110KB/s）：
 *   1. 固定 20KB 一块（20480B，base64 后 27308B 一帧）
 *   2. 滑窗流水线：最多 WINDOW=6 块在途，手表每块回 ack 推进窗口（不再逐块停等）
 *   3. 每块必回 ack（ACK_EVERY=1），手表攒 2 块落一次盘（FLUSH_BYTES=2×CHUNK_RAW）
 *   4. 续传点按“已落盘长度”对齐到整块边界
 *
 * 手机 → 手表：
 *   { app, v, type: 'ping' }
 *   { app, v, type: 'song', id, name, singer, ext, size }
 *   { app, v, type: 'chunk', id, seq, total, data }    // data = base64(rawBytes)
 *   { app, v, type: 'end', id }
 *   { app, v, type: 'abort', id }
 *   { app, v, type: 'list' }
 *   { app, v, type: 'info' }                                 // 查手表存储空间
 *   { app, v, type: 'cancel', id? }                          // 取消当前传输
 *   { app, v, type: 'remove', id }
 *
 * 手表 → 手机：
 *   { app, v, type: 'pong' }
 *   { app, v, type: 'song_ack', id, offset, seq, chunk }   // offset/seq 为续传起点（整块对齐）
 *   { app, v, type: 'ack', id, seq }                        // 累计确认：<= seq 的块都已落袋
 *   { app, v, type: 'nack', id, seq }                       // 期待 seq，手机应从该块重发
 *   { app, v, type: 'done', id, ok: true, size }
 *   { app, v, type: 'err', id, code, seq? }
 *   { app, v, type: 'library', items: [...] }
 *   { app, v, type: 'info_result', total, free, used, libraryUsed, songs }  // 字节
 *   { app, v, type: 'aborted', id }
 */

export const APP_ID = 'lx-watch'
export const VERSION = 1

/** 原始音频块大小（字节，最后一块除外） */
export const CHUNK_RAW = 20480

/**
 * 手机端滑窗：同时在途未确认的块数。
 * 停等（1）会把每条消息的 BLE 往返全暴露出来，实测 20KB/块要 4s；
 * 手表端每块都回 ack，所以放大窗口让链路持续有包在飞，是唯一不提协议成本就能提速的手段。
 */
export const WINDOW = 6

/** 手表端每收满这么多块回一次累计 ack */
export const ACK_EVERY = 1

/**
 * 手表端内存攒到这么大再落盘（字节）。
 * 2 块一写：ack 是「先进内存就回」，不落盘也回，但 flash 写入会抢 JS 线程，
 * 攒批能把写入次数和抖动一起降下来（弦电子书在 v26 里也是这个思路）。
 */
export const FLUSH_BYTES = 40960 // 2 × CHUNK_RAW

/**
 * 手表端内存缓冲上限（字节）。
 * pending 超过它就不再立刻回 ack（延迟到本轮 flush 写完再补发），
 * 让手机端滑窗停发，把 pending 峰值锁死在「上限 + 一个窗口」之内。
 */
export const PENDING_LIMIT = 40960 // = FLUSH_BYTES

/** 存储预检的预留余量（字节）：可用空间 < 剩余需写 + 余量 时直接拒绝，别把 flash 写满 */
export const STORAGE_RESERVE = 8 * 1024 * 1024

/** 单首歌允许的最大体积（手表存储有限，超过直接拒绝） */
export const MAX_FILE_SIZE = 32 * 1024 * 1024

/** 发出 song 后等第一块的最长时间（手机端要先把音频下载到缓存，慢网要留余量） */
export const SONG_WAIT_MS = 90 * 1000
/** 已经在收块却突然没了：超过这个时间就判定失联，放下任务回列表 */
export const IDLE_TIMEOUT_MS = 30 * 1000

/** 本地音乐目录与索引文件 */
export const MUSIC_DIR = 'internal://files/lxmusic/'
export const LIBRARY_URI = MUSIC_DIR + 'library.json'

export const ALLOWED_EXT = { mp3: true, flac: true, m4a: true, aac: true, wav: true, ogg: true, ape: true }

const EXT_MIME = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  ape: 'audio/x-ape'
}

export function mimeOf(ext) {
  return EXT_MIME[ext] || 'audio/mpeg'
}

/** id 只允许字母数字下划线中划线，防路径穿越 */
export function isSafeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)
}

export function normalizeExt(ext) {
  const e = String(ext == null ? '' : ext).toLowerCase().replace(/^\./, '')
  return ALLOWED_EXT[e] ? e : ''
}

export function musicUri(id, ext) {
  return MUSIC_DIR + id + '.' + ext
}

/**
 * 从 interconnect onmessage 的回调参数里取出文本。
 * 真机给的是 { data: '<json string>' }，部分固件可能直接给字符串或对象。
 */
export function extractText(raw) {
  if (raw == null) return ''
  if (typeof raw === 'string') return raw
  if (typeof raw === 'object') {
    const d = raw.data
    if (typeof d === 'string') return d
    if (d && typeof d === 'object') {
      try { return JSON.stringify(d) } catch (e) { return '' }
    }
    if (typeof raw.payload === 'string') return raw.payload
    try { return JSON.stringify(raw) } catch (e) { return '' }
  }
  return String(raw)
}

/** 解析手机发来的消息，返回对象或 null */
export function parseMessage(raw) {
  const text = extractText(raw)
  if (!text) return null
  let obj
  try {
    obj = typeof text === 'string' ? JSON.parse(text) : text
  } catch (e) {
    return null
  }
  if (!obj || typeof obj !== 'object') return null
  if (obj.app !== APP_ID) return null
  if (obj.v !== VERSION) return null
  if (typeof obj.type !== 'string') return null
  return obj
}

/** 校验 song 元信息，返回 { ok, reason } */
export function validateMeta(msg) {
  if (!isSafeId(msg.id)) return { ok: false, reason: 'bad_id' }
  const ext = normalizeExt(msg.ext)
  if (!ext) return { ok: false, reason: 'bad_ext' }
  const size = Number(msg.size)
  if (!isFinite(size) || size <= 0) return { ok: false, reason: 'bad_size' }
  if (size > MAX_FILE_SIZE) return { ok: false, reason: 'too_large' }
  return { ok: true, reason: '' }
}

/** 根据文件体积算总块数 */
export function chunkTotal(size) {
  return Math.max(1, Math.ceil(size / CHUNK_RAW))
}

/** src 夹带控制字符清洗，仅用于展示 */
export function cleanText(s, max) {
  const t = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return t.slice(0, max || 60) || '未知'
}

/** 体积格式化 */
export function formatSize(n) {
  if (!n && n !== 0) return '0 B'
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (Math.round((n / 1024) * 10) / 10) + ' KB'
  return (Math.round((n / 1024 / 1024) * 10) / 10) + ' MB'
}

/** 秒 -> mm:ss */
export function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const m = Math.floor(s / 60)
  const r = s % 60
  return (m < 10 ? '0' + m : '' + m) + ':' + (r < 10 ? '0' + r : '' + r)
}