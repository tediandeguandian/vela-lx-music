/**
 * 手表端歌曲接收器：监听手机端发来的分块消息，边收边写入 internal://files/lxmusic/<id>.<ext>。
 *
 * 关键约束：Vela 工具链会把 app.ux 和每个页面分别打成独立 bundle，
 * 模块级变量不跨 bundle 共享。所以全部状态挂在 global 上的单例 S = global.__lxWatch，
 * 任何 bundle 调 init() 都只绑定一次 interconnect 回调。
 */
import interconnect from '@system.interconnect'
import { decodeBase64 } from './b64.js'
import { getStorage } from './storage.js'
import * as fs from './fs.js'
import * as P from './protocol.js'

const root =
  typeof globalThis !== 'undefined'
    ? globalThis
    : typeof global !== 'undefined'
      ? global
      : {}

function getStore() {
  if (!root.__lxWatch) {
    root.__lxWatch = {
      inited: false,
      connect: null,
      link: 0,
      library: [],
      libraryLoaded: false,
      current: null,
      listeners: [],
      queue: [],
      busy: false,
      lastError: '',
      lastNotifyAt: 0,
      /** 最近一次收到块的时间 / 最近一次收到 song 的时间（失联看门狗用） */
      lastChunkAt: 0,
      songAt: 0,
      watchdog: null
    }
  }
  return root.__lxWatch
}

const NOTIFY_MIN_GAP = 160

function notify(evt, force) {
  const S = getStore()
  // 进度事件在 Vela 上等于一次整页 setData，收到多少块就刷多少次会把 JS 线程占满，
  // 反而拖慢收包；这里按 160ms 节流（done/library/link 这类状态变化不受限）。
  if (!force && evt && evt.type === 'progress') {
    const now = Date.now()
    if (now - (S.lastNotifyAt || 0) < NOTIFY_MIN_GAP) return
    S.lastNotifyAt = now
  }
  const list = S.listeners.slice()
  for (let i = 0; i < list.length; i++) {
    try { list[i](evt) } catch (e) {}
  }
}

/**
 * 每 10 块主动触发一次全局 GC（Vela 提供 global.runGC）。
 * 不等系统 GC 自己收，把碎片和浮动垃圾压平；频率对齐参考实现的经验值（10 块一次），
 * 太频繁反而会把 JS 线程卡住。Node 测试环境没有 runGC，直接跳过。
 */
function scheduleGC() {
  try {
    if (root && typeof root.runGC === 'function') {
      setTimeout(() => { try { root.runGC() } catch (e) {} }, 0)
    }
  } catch (e) {}
}

function send(obj) {
  const S = getStore()
  if (!S.connect) return false
  try {
    S.connect.send({
      data: obj,
      success() {},
      fail() { S.lastError = 'send_failed' }
    })
    return true
  } catch (e) {
    S.lastError = 'send_exception'
    return false
  }
}

function reply(type, extra) {
  const msg = { app: P.APP_ID, v: P.VERSION, type }
  if (extra) {
    for (const k in extra) {
      if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k]
    }
  }
  return send(msg)
}

function replyErr(id, code, seq) {
  const extra = { id: id == null ? '' : id, code }
  if (seq !== undefined) extra.seq = seq
  return reply('err', extra)
}

/**
 * 攒块落盘：Vela 的 file.writeArrayBuffer 每次都有固定开销，把收到的块先攒在内存里，
 * 满 FLUSH_BYTES 再一次写，I/O 调用次数降到 1/8 左右。
 */
function concatPending(cur) {
  const out = new Uint8Array(cur.pendingBytes)
  let off = 0
  for (let i = 0; i < cur.pending.length; i++) {
    out.set(cur.pending[i], off)
    off += cur.pending[i].length
  }
  return out
}

function settleFlushCbs(cur, ok) {
  const list = cur.flushCbs.slice()
  cur.flushCbs.length = 0
  for (let i = 0; i < list.length; i++) {
    try { list[i](ok) } catch (e) {}
  }
}

function flushPending(cur, cb) {
  const S = getStore()
  if (cur.flushing) {
    if (cb) cur.flushCbs.push(cb)
    return
  }
  if (!cur.pendingBytes) {
    if (cb) cb(true)
    return
  }
  if (cb) cur.flushCbs.push(cb)
  const bytes = concatPending(cur)
  cur.pending = []
  cur.pendingBytes = 0
  cur.flushing = true
  const target = cur.uri
  fs.appendBuffer(target, bytes, (ok) => {
    cur.flushing = false
    if (cur.aborted) {
      // 任务已被取消/被新任务顶掉，但在途的那次 append 可能刚把文件重新建出来：
      // 再删一次，避免留下看不见也删不掉的孤儿文件。
      fs.deleteFile(target, () => {})
      settleFlushCbs(cur, false)
      return
    }
    if (!ok) {
      S.lastError = 'write_failed'
      replyErr(cur.id, 'write_failed', cur.seq > 0 ? cur.seq - 1 : 0)
      if (S.current === cur) S.current = null
      settleFlushCbs(cur, false)
      return
    }
    // 还有积压（或者有人在等「全部写空」，比如 end 校验）：继续写，写空了再回调
    if (cur.pendingBytes >= P.FLUSH_BYTES || (cur.pendingBytes > 0 && cur.flushCbs.length > 0)) {
      flushPending(cur)
      return
    }
    if (cur.ackDeferred) {
      // 背压释放：之前因为内存缓冲超限压住的累计 ack，写完补发，手机端滑窗继续推进
      cur.ackDeferred = false
      reply('ack', { id: cur.id, seq: cur.seq - 1 })
    }
    settleFlushCbs(cur, true)
  })
}

function newBufferState() {
  return { pending: [], pendingBytes: 0, flushing: false, flushCbs: [], ackDeferred: false }
}

function persistLibrary(cb) {
  const S = getStore()
  fs.mkdir(P.MUSIC_DIR, () => {
    fs.writeText(P.LIBRARY_URI, JSON.stringify({ items: S.library }), (ok) => {
      if (cb) cb(ok)
    })
  })
}

function loadLibrary(cb) {
  const S = getStore()
  if (S.libraryLoaded) {
    if (cb) cb()
    return
  }
  fs.readText(P.LIBRARY_URI, (text) => {
    S.libraryLoaded = true
    if (text) {
      try {
        const data = JSON.parse(text)
        const items = data && data.items
        if (items && items.length) {
          S.library = items.filter((it) => it && P.isSafeId(it.id) && P.normalizeExt(it.ext))
        }
      } catch (e) {}
    }
    if (cb) cb()
  })
}

function addToLibrary(entry) {
  const S = getStore()
  const idx = S.library.findIndex((it) => it.id === entry.id)
  if (idx >= 0) S.library[idx] = entry
  else S.library.unshift(entry)
  persistLibrary()
}

function removeFromLibrary(id) {
  const S = getStore()
  S.library = S.library.filter((it) => it.id !== id)
  persistLibrary()
}

function publicEntry(it) {
  return {
    id: it.id,
    name: it.name,
    singer: it.singer,
    ext: it.ext,
    size: it.size,
    uri: it.uri,
    addedAt: it.addedAt || 0
  }
}

/* ---------------- 任务中止 / 失联清理 ---------------- */

/**
 * 丢掉当前任务。
 * removeFile=true：手机明确取消、或被另一首歌顶掉 —— 半截文件没用了，删掉免得占空间；
 * removeFile=false：手机失联 —— 保留半截文件，手机重连后还能从整块边界接着传。
 */
function discardCurrent(removeFile) {
  const S = getStore()
  const cur = S.current
  if (!cur) return null
  cur.aborted = true
  cur.pending = []
  cur.pendingBytes = 0
  cur.ackDeferred = false
  S.current = null
  // 队列代际作废：旧会话还在排队的消息整批丢掉，别让它们污染下一次任务
  S.queue.length = 0
  if (removeFile) fs.deleteFile(cur.uri, () => {})
  return cur
}

/** 供页面「取消同步」按钮调用 */
export function abortCurrent() {
  const S = getStore()
  const cur = discardCurrent(true)
  if (cur) {
    reply('aborted', { id: cur.id })
    notify({ type: 'progress' }, true)
    notify({ type: 'library' }, true)
  }
}

/**
 * 失联看门狗：
 *  - 发出 song 后迟迟没有第一块（手机在下载音频）→ 最多等 SONG_WAIT_MS；
 *  - 已经开始收块后突然没了（手机被系统杀掉、蓝牙断了）→ 最多等 IDLE_MS。
 * 超时就把任务放下并回到列表，避免永远停在同步界面 + 屏幕常亮把电耗光。
 */
function startWatchdog() {
  const S = getStore()
  if (S.watchdog) return
  S.watchdog = setInterval(() => {
    const cur = S.current
    if (!cur) return
    const now = Date.now()
    const started = cur.received > 0
    const base = started ? cur.lastChunkAt : S.songAt
    const limit = started ? P.IDLE_TIMEOUT_MS : P.SONG_WAIT_MS
    if (!base || now - base <= limit) return
    discardCurrent(false)
    S.lastError = 'peer_timeout'
    notify({ type: 'aborted', id: cur.id, reason: 'timeout' }, true)
    notify({ type: 'progress' }, true)
  }, 2000)
}

/** 目录项 uri 有时是短名，有时是完整 uri，统一成完整 uri */
function fullUri(u) {
  if (!u) return ''
  return u.indexOf('internal://') === 0 ? u : P.MUSIC_DIR + u
}

/**
 * 启动时清理孤儿文件：既不在索引里、也不是正在续传的那一份。
 * 只保留最近修改的一个孤儿（最多一次续传），其余删掉。
 */
function cleanupOrphans() {
  const S = getStore()
  fs.listDir(P.MUSIC_DIR, (list) => {
    if (!list || !list.length) return
    const keep = {}
    for (let i = 0; i < S.library.length; i++) keep[S.library[i].uri] = true
    const orphans = []
    for (let i = 0; i < list.length; i++) {
      const f = list[i]
      if (!f || !f.uri) continue
      const uri = fullUri(f.uri)
      if (uri === P.LIBRARY_URI || keep[uri]) continue
      orphans.push({ uri, at: Number(f.lastModifiedTime) || 0 })
    }
    if (orphans.length <= 1) return
    orphans.sort((a, b) => b.at - a.at)
    for (let i = 1; i < orphans.length; i++) fs.deleteFile(orphans[i].uri, () => {})
  })
}

/* ---------------- 各类消息处理 ---------------- */

function handleSong(msg, done) {
  const S = getStore()
  const check = P.validateMeta(msg)
  if (!check.ok) {
    replyErr(msg.id, check.reason)
    done()
    return
  }
  const ext = P.normalizeExt(msg.ext)
  const size = Number(msg.size)
  const id = msg.id
  const uri = P.musicUri(id, ext)
  const total = P.chunkTotal(size)
  const meta = {
    id,
    name: P.cleanText(msg.name, 40),
    singer: P.cleanText(msg.singer, 40),
    ext,
    size,
    uri,
    total
  }

  // 同一时间只允许一个任务：换歌时把上一首没传完的半截文件删掉，
  // 否则它会变成索引里查不到、列表里也删不掉的孤儿文件（一直占手表空间）。
  const prev = S.current
  if (prev && prev.id !== id) discardCurrent(true)
  S.songAt = Date.now()

  fs.getInfo(uri, (info) => {
    let existing = info && info.type !== 'dir' ? Number(info.length) : 0
    if (!isFinite(existing) || existing < 0) existing = 0

    if (existing >= size) {
      // 文件已完整存在：补登记索引并告诉手机无需再传
      S.current = null
      const entry = {
        id,
        name: meta.name,
        singer: meta.singer,
        ext,
        size,
        uri,
        addedAt: Date.now()
      }
      addToLibrary(entry)
      notify({ type: 'library' })
      reply('song_ack', { id, offset: size, seq: total, total, chunk: P.CHUNK_RAW, complete: true })
      done()
      return
    }

    const startFresh = () => {
      S.current = Object.assign({
        id,
        name: meta.name,
        singer: meta.singer,
        ext,
        size,
        uri,
        total,
        seq: 0,
        received: 0
      }, newBufferState())
      reply('song_ack', { id, offset: 0, seq: 0, total, chunk: P.CHUNK_RAW })
      notify({ type: 'progress' })
      done()
    }

    const proceed = () => {
      if (existing > 0 && existing % P.CHUNK_RAW === 0) {
        // 续传：已写入的是整块边界
        const seq = existing / P.CHUNK_RAW
        S.current = Object.assign({
          id,
          name: meta.name,
          singer: meta.singer,
          ext,
          size,
          uri,
          total,
          seq,
          received: existing
        }, newBufferState())
        reply('song_ack', { id, offset: existing, seq, total, chunk: P.CHUNK_RAW, resume: true })
        notify({ type: 'progress' })
        done()
        return
      }

      if (existing > 0) {
        // 非整块边界（异常情况）：删掉重下
        fs.deleteFile(uri, () => { startFresh() })
        return
      }
      startFresh()
    }

    // 存储预检：提前拒绝，别把 flash 写满（写满是整机级故障源）。
    // free 为 0 说明固件不支持查询（storage.js 兜底返回 0），此时不做拦截。
    const need = Math.max(0, size - existing) + P.STORAGE_RESERVE
    getStorage((st) => {
      const free = st && st.free ? Number(st.free) : 0
      if (free > 0 && free < need) {
        S.lastError = 'no_space'
        reply('err', { id, code: 'no_space', free, need })
        done()
        return
      }
      proceed()
    })
  })
}

function handleChunk(msg, done) {
  const S = getStore()
  const cur = S.current
  const finish = () => { if (done) done() }
  if (!cur || cur.aborted || msg.id !== cur.id) {
    replyErr(msg.id, 'no_song')
    finish()
    return
  }
  const seq = Number(msg.seq)
  if (!isFinite(seq) || seq < 0 || Math.floor(seq) !== seq) {
    replyErr(msg.id, 'bad_seq')
    finish()
    return
  }
  if (msg.total != null && Number(msg.total) !== cur.total) {
    replyErr(msg.id, 'bad_total')
    finish()
    return
  }
  if (seq < cur.seq) {
    // 重复块（手机滑窗重发）：直接回一次累计 ack，不重复写盘
    reply('ack', { id: cur.id, seq: cur.seq - 1 })
    finish()
    return
  }
  if (seq > cur.seq) {
    reply('nack', { id: cur.id, seq: cur.seq })
    finish()
    return
  }

  cur.lastChunkAt = Date.now()
  const bytes = decodeBase64(msg.data)
  if (!bytes) {
    replyErr(msg.id, 'bad_data', seq)
    finish()
    return
  }
  const expectLen = seq === cur.total - 1 ? cur.size - P.CHUNK_RAW * (cur.total - 1) : P.CHUNK_RAW
  if (bytes.length !== expectLen) {
    reply('nack', { id: cur.id, seq: cur.seq })
    finish()
    return
  }

  // 先进内存缓冲，凑够 FLUSH_BYTES 或收尾时统一落盘。
  cur.pending.push(bytes)
  cur.pendingBytes += bytes.length
  cur.seq = seq + 1
  cur.received += bytes.length
  if (cur.pendingBytes >= P.FLUSH_BYTES && !cur.flushing) flushPending(cur)

  const isLast = cur.seq >= cur.total
  // 背压：缓冲还压得住（≤ PENDING_LIMIT）或最后一块，就立即回累计 ack；
  // 缓冲超限说明落盘没追上收包，这一块的 ack 先压住，等 flushPending 写完再补发，
  // 手机端滑窗收不到 ack 自然停发 —— pending 因此有硬上界，不会涨爆 JS 堆被系统杀。
  if (isLast || cur.pendingBytes <= P.PENDING_LIMIT) {
    cur.ackDeferred = false
    reply('ack', { id: cur.id, seq: cur.seq - 1 })
  } else {
    cur.ackDeferred = true
  }
  notify({ type: 'progress' })
  if (cur.seq % 10 === 0) scheduleGC()
  finish()
}

function handleEnd(msg, done) {
  const S = getStore()
  const cur = S.current
  if (!cur || msg.id !== cur.id) {
    // 可能已经完成过
    const exists = S.library.some((it) => it.id === msg.id)
    if (exists) reply('done', { id: msg.id, ok: true })
    else replyErr(msg.id, 'no_song')
    done()
    return
  }
  if (cur.seq < cur.total || cur.received < cur.size) {
    reply('err', { id: cur.id, code: 'incomplete', seq: cur.seq, expect: cur.seq })
    done()
    return
  }
  const verify = () => fs.getInfo(cur.uri, (info) => {
    const length = info && info.type !== 'dir' ? Number(info.length) : 0
    if (length !== cur.size) {
      reply('err', { id: cur.id, code: 'size_mismatch', got: length, want: cur.size })
      done()
      return
    }
    const entry = {
      id: cur.id,
      name: cur.name,
      singer: cur.singer,
      ext: cur.ext,
      size: cur.size,
      uri: cur.uri,
      addedAt: Date.now()
    }
    S.current = null
    addToLibrary(entry)
    reply('done', { id: cur.id, ok: true, size: cur.size })
    notify({ type: 'done', item: entry }, true)
    notify({ type: 'library' }, true)
    done()
  })

  // 收尾必须先把手里的缓冲块写下去，否则长度校验必然对不上
  if (cur.pendingBytes || cur.flushing) {
    flushPending(cur, (ok) => {
      if (!ok) {
        done()
        return
      }
      verify()
    })
  } else {
    verify()
  }
}

function handleAbort(msg, done) {
  const S = getStore()
  const cur = S.current
  if (cur && msg.id === cur.id) {
    cur.pending = []
    cur.pendingBytes = 0
    S.current = null
    fs.deleteFile(cur.uri, () => {
      reply('aborted', { id: cur.id })
      notify({ type: 'progress' })
      done()
    })
  } else {
    reply('aborted', { id: msg.id || '' })
    done()
  }
}

function handleRemove(msg, done) {
  const S = getStore()
  if (!P.isSafeId(msg.id)) {
    replyErr(msg.id, 'bad_id')
    done()
    return
  }
  if (S.current && S.current.id === msg.id) {
    replyErr(msg.id, 'busy')
    done()
    return
  }
  const it = S.library.find((x) => x.id === msg.id)
  if (it) {
    fs.deleteFile(it.uri, () => {
      removeFromLibrary(msg.id)
      reply('removed', { id: msg.id })
      notify({ type: 'library' })
      done()
    })
  } else {
    reply('removed', { id: msg.id })
    done()
  }
}

function handleMessage(msg, done) {
  switch (msg.type) {
    case 'ping':
      reply('pong', {})
      done()
      break
    case 'song':
      handleSong(msg, done)
      break
    case 'chunk':
      handleChunk(msg, done)
      break
    case 'end':
      handleEnd(msg, done)
      break
    case 'abort':
      handleAbort(msg, done)
      break
    case 'remove':
      handleRemove(msg, done)
      break
    case 'list': {
      const S = getStore()
      reply('library', { items: S.library.map(publicEntry) })
      done()
      break
    }
    case 'info': {
      // 手机端设备页的「存储空间」：报告手表总容量/可用容量，
      // 机型和固件不支持时 total/free 为 0，手机端退化为只显示已用。
      const S = getStore()
      let used = 0
      for (let i = 0; i < S.library.length; i++) used += Number(S.library[i].size) || 0
      getStorage((st) => {
        const total = st && st.total > 0 ? st.total : 0
        const free = st && st.total > 0 ? st.free : 0
        reply('info_result', {
          id: 'info',
          total,
          free,
          used: total > 0 ? Math.max(0, total - free) : used,
          libraryUsed: used,
          songs: S.library.length
        })
        done()
      })
      return
    }
    case 'cancel': {
      // 手机端主动取消当前传输（点「取消」或点错歌）
      const cur = discardCurrent(true)
      reply('aborted', { id: cur ? cur.id : (msg.id || '') })
      notify({ type: 'progress' }, true)
      done()
      break
    }
    default:
      done()
      break
  }
}

/**
 * 串行化消息处理：每个消息可能带异步文件 I/O，用队列保证严格按到达顺序执行。
 */
function enqueue(msg) {
  const S = getStore()
  S.queue.push(msg)
  pump()
}

function pump() {
  const S = getStore()
  if (S.busy) return
  const msg = S.queue.shift()
  if (!msg) return
  S.busy = true
  let released = false
  const release = () => {
    if (released) return
    released = true
    S.busy = false
    pump()
  }
  try {
    handleMessage(msg, release)
  } catch (e) {
    S.lastError = String(e && e.message ? e.message : e)
    release()
  }
}

/* ---------------- 初始化与对外 API ---------------- */

export function init() {
  const S = getStore()
  if (S.inited) return
  S.inited = true

  loadLibrary(() => {
    notify({ type: 'library' })
    cleanupOrphans()
  })
  startWatchdog()

  try {
    S.connect = interconnect && typeof interconnect.instance === 'function' ? interconnect.instance() : null
  } catch (e) {
    S.connect = null
  }
  if (!S.connect) return

  const receive = (raw) => {
    const msg = P.parseMessage(raw)
    if (!msg) return
    if (S.link !== 1) {
      S.link = 1
      notify({ type: 'link' })
    }
    enqueue(msg)
  }

  try { S.connect.onmessage = receive } catch (e) {}
  try {
    if (typeof S.connect.subscribe === 'function') S.connect.subscribe(receive)
  } catch (e) {}
  try {
    S.connect.onopen = () => {
      S.link = 1
      notify({ type: 'link' })
    }
  } catch (e) {}
  try {
    S.connect.onclose = () => {
      S.link = 2
      notify({ type: 'link' })
    }
  } catch (e) {}
  try {
    S.connect.onerror = () => {
      S.link = 2
      notify({ type: 'link' })
    }
  } catch (e) {}
}

/** 页面订阅状态变化，返回取消订阅函数 */
export function subscribe(cb) {
  const S = getStore()
  if (typeof cb !== 'function') return () => {}
  S.listeners.push(cb)
  return () => {
    const i = S.listeners.indexOf(cb)
    if (i >= 0) S.listeners.splice(i, 1)
  }
}

/** 给页面渲染用的一份只读快照 */
export function getState() {
  const S = getStore()
  let transfer = null
  if (S.current) {
    const c = S.current
    transfer = {
      id: c.id,
      name: c.name,
      singer: c.singer,
      size: c.size,
      received: c.received,
      total: c.total,
      seq: c.seq,
      percent: c.size > 0 ? Math.min(100, Math.floor((c.received / c.size) * 100)) : 0
    }
  }
  return {
    link: S.link,
    library: S.library.map(publicEntry),
    transfer,
    lastError: S.lastError
  }
}

/** 手动手动触发重新加载索引（页面 onShow 时调用） */
export function reloadLibrary() {
  const S = getStore()
  S.libraryLoaded = false
  loadLibrary(() => { notify({ type: 'library' }) })
}

/** 删除本地一首歌 */
export function removeSong(id) {
  const S = getStore()
  const it = S.library.find((x) => x.id === id)
  if (!it) return
  fs.deleteFile(it.uri, () => {
    removeFromLibrary(id)
    notify({ type: 'library' })
  })
}