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
 *   2. 滑窗流水线：最多 WINDOW=8 块在途，手表回累计 ack 推进窗口（不再逐块停等）
 *   3. 每 ACK_EVERY=2 块回一次累计 ack，另加 ACK_DELAY_MS 时间兜底；手表攒 2 块落一次盘（FLUSH_BYTES）
 *   4. 续传点按“已落盘长度”对齐到整块边界
 *
 * 手机 → 手表：
 *   { app, v, type: 'ping' }
 *   { app, v, type: 'song', id, name, singer, ext, size }        // ext 为音频时是歌，为 jpg/lrc 时是这首歌的附属文件
 *   { app, v, type: 'cover', id } / { app, v, type: 'lyric', id }  // 可选：先问手表缺不缺，省一次重传（未实现，手机侧按需）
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
 * 手机端滑窗：同时在途未确认的块数（手机端 WatchBridgeModule 的 WINDOW 与此保持一致）。
 * 停等（1）会把每条消息的 BLE 往返全暴露出来；但窗口过大（16）会把几百 KB 帧堆进
 * 蓝牙发送队列，手表一落盘就整队排队、超时重发，实测反而更慢。
 * 取 8（参照小米 L1 的对端窗口 4~32）：内存按用户允许的 ~2MB 放宽，8 块 = 160KB 正好装满一块接收缓冲；
 * ack 仍只推进到「落盘进度 + ACK_AHEAD 块」，没落盘的部分不会让进度虚高太多。
 */
export const WINDOW = 8

/**
 * 手表端每收满这么多块回一次累计 ack（最后一块、重复块、背压释放时另算，必回）。
 * 逐块回 ack 时，反向通道每条消息都要抢蓝牙链路和 JS 线程；累计 ack 语义本来就允许攒着回。
 * 取 2：正好是一次落盘批量（40KB），反向报文砍一半，又不至于让手机等太久。
 */
export const ACK_EVERY = 2

/**
 * ack 最多能领先进「已落盘字节」多少块。
 * 快应用被系统杀掉（内存/原生崩溃）时，内存里没落盘的块全部作废，续传只能按盘上文件长度重来；
 * 这个值越大，「闪退后进度往回跳」的幅度就越大。取 2 等于最多丢一次落盘批量（40KB）。
 */
export const ACK_AHEAD = 2

/**
 * 手表端内存攒到这么大再落盘（字节）。
 * 攒批写是为了摊薄 writeArrayBuffer 的固定开销，但实测大块写更糟：
 * Vela 上一次 160KB 的 append 会把 JS 线程整段占住，期间既不回 ack 也不处理新块，
 * 手机端等到超时就整窗重发，实际速率从 ~24KB/s 掉到 ~7KB/s。
 * 所以退回两块（40KB）一写，用小批量换取 ack 的连续性。
 */
export const FLUSH_BYTES = 40960 // 2 × CHUNK_RAW

/**
 * 手表端单块缓冲的容量（字节）：收块直接解码进这块内存（不再每块新建 Uint8Array、
 * 落盘前再拼一次），攒满 FLUSH_BYTES 就把这块交出去写、同时切到另一块继续收 —— 双缓冲。
 * 容量留 4 批：一次落盘还没写完时，另一块要能接住滑窗推过来的几块；
 * 真接不住了就回 nack，让手机等落盘完再从这一块重发（不丢数据、也不涨爆内存）。
 */
export const PENDING_LIMIT = WINDOW * CHUNK_RAW // 8 × CHUNK_RAW = 160KB：正好接住 WINDOW=8 的在途块，双缓冲共 320KB

/**
 * 累计 ack 的时间兜底（参照小米运动健康 L1 的 500ms 挂起 ACK）：
 * 没凑满 ACK_EVERY 块但这么久没再来新块，就主动把已收到的回一个 ack，
 * 免得手机对着「只差一块就够数」的窗口干等到 stall 超时。
 */
export const ACK_DELAY_MS = 300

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

/**
 * 「附属文件」：和歌曲同 id、不同扩展名，落在同一目录，走同一套分块/续传通道。
 *   <id>.jpg  专辑封面（手机侧已缩到 200×200 并压成 JPEG，约 12–20KB）
 *   <id>-bg.jpg 模糊背景（24×24 放大后的成品，约 2–4KB）
 *   <id>.lrc  歌词（LRC 原文，UTF-8）
 * 用同一通道的好处：窗口/ack/nack/断点续传全部复用，手表端接收代码不用第二套状态机。
 */
export const ASSET_EXT = { jpg: true, lrc: true }

/** 单个附属文件上限（封面再大也用不了，挡住异常数据） */
export const MAX_ASSET_SIZE = 2 * 1024 * 1024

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

export function isAssetExt(ext) {
  return !!ASSET_EXT[String(ext == null ? '' : ext).toLowerCase().replace(/^\./, '')]
}

/** 校验附属文件元信息（不占音频那套 8MB 预留，体积上限也小得多） */
export function validateAssetMeta(msg) {
  if (!isSafeId(msg.id)) return { ok: false, reason: 'bad_id' }
  if (!isAssetExt(msg.ext)) return { ok: false, reason: 'bad_ext' }
  const size = Number(msg.size)
  if (!isFinite(size) || size <= 0) return { ok: false, reason: 'bad_size' }
  if (size > MAX_ASSET_SIZE) return { ok: false, reason: 'too_large' }
  return { ok: true, reason: '' }
}

/** 附属文件 uri（与音乐同目录同 id，换扩展名） */
export function coverUri(id) {
  return MUSIC_DIR + id + '.jpg'
}

export function bgUri(id) {
  return MUSIC_DIR + id + '-bg.jpg'
}

export function lyricUri(id) {
  return MUSIC_DIR + id + '.lrc'
}

export function normalizeExt(ext) {
  const e = String(ext == null ? '' : ext).toLowerCase().replace(/^\./, '')
  return ALLOWED_EXT[e] ? e : ''
}

export function musicUri(id, ext) {
  return MUSIC_DIR + id + '.' + ext
}

/** 传输指纹 sidecar：记录「这个文件是从哪个源文件传过来的」（CRC32 + 大小） */
export function sigUri(id) {
  return MUSIC_DIR + id + '.sig'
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