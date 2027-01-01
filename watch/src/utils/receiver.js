/**
 * 手表端歌曲接收器：监听手机端发来的分块消息，边收边写入 internal://files/lxmusic/<id>.<ext>。
 *
 * 关键约束：Vela 工具链会把 app.ux 和每个页面分别打成独立 bundle，
 * 模块级变量不跨 bundle 共享。所以全部状态挂在 global 上的单例 S = global.__lxWatch，
 * 任何 bundle 调 init() 都只绑定一次 interconnect 回调。
 */
import interconnect from '@system.interconnect'
import { decodeBase64Into } from './b64.js'
import { CRC_INIT, crc32Update, crc32Final } from './crc32.js'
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
      /** 上次传输被中断时的现场（来自崩溃面包屑） */
      lastBreak: null,
      /** 附属文件比歌先到时先记在这，等歌单条目建出来再补上标记 */
      pendingAssets: {},
      /** 在线搜索等「旁路」消息的订阅者（online.js 用，不参与歌单状态机） */
      rawListeners: [],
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

/* ---------------- 崩溃面包屑 ---------------- */

/**
 * 传输中途如果快应用被系统杀掉（Vela 上内存超了、native 崩了都会直接消失），
 * 现场一点不剩，用户只能说「闪退」。这里在传输开始和每 32 块写一行极小的状态，
 * 下次启动读出来就能知道「上次断在第几块」，不用连电脑抓日志。
 */
const XFER_URI = 'internal://files/lxmusic/_xfer.json'
/** 音源代码（kg/mg/tx/wy/kw/bd/local）：只留小写字母数字，避免脏数据进歌库 */
const cleanSource = (s) => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)

function markXfer(cur) {
  if (!cur) return
  try {
    fs.writeText(XFER_URI, JSON.stringify({
      id: cur.id || '',
      name: cur.name || '',
      seq: cur.seq || 0,
      total: cur.total || 0,
      size: cur.size || 0,
      at: Date.now()
    }), () => {})
  } catch (e) {}
}

function clearXfer() {
  try { fs.deleteFile(XFER_URI, () => {}) } catch (e) {}
}

/**
 * 读上次遗留的中断记录：启动时调一次，留在内存里给诊断面板看。
 * 不在读到时立刻删除 _xfer.json：如果这里删掉，下次重启 syncLibraryWithDisk 就认不出
 * 盘上的半截音频，会把它当成完整歌曲补进歌单；保留到真正完成（clearXfer）或取消时再清。
 */
function loadXferMark(cb) {
  const S = getStore()
  const finish = () => { if (cb) cb() }
  try {
    fs.access(XFER_URI, (ok) => {
      if (!ok) return finish()
      fs.readText(XFER_URI, (text) => {
        let o = null
        try { o = JSON.parse(text) } catch (e) { o = null }
        if (o && o.total > 0) S.lastBreak = o
        finish()
      })
    })
  } catch (e) { finish() }
}

export function getLastBreak() {
  return getStore().lastBreak || null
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
  const off = cur.bufOff
  const buf = cur.bufs ? cur.bufs[cur.bufIdx] : null
  if (!buf || !off) {
    if (cb) cb(true)
    return
  }
  // 立刻切到另一块继续收：写盘在跑的同时还能进新块
  cur.bufIdx = cur.bufIdx === 0 ? 1 : 0
  cur.bufOff = 0
  cur.pendingBytes = 0
  cur.flushing = true
  const target = cur.uri
  // 续传时盘上那半截不在整块边界：第一次落盘要用定位写盖掉尾部那半截，之后回到 append
  const basePos = typeof cur.writeAtPos === 'number' ? cur.writeAtPos : null
  cur.writeAtPos = null
  // 全局在途写盘计数：任何一次 append 还没回调，handleSong 就不能去量文件长度。
  // 否则量到的是「在途那次 append 之前」的旧长度，手机按它续传，
  // 稍后旧数据才落到文件尾巴上 → 同一段被写两遍、后面整体错位。
  S.writes = (S.writes || 0) + 1
  let done = 0 // 已真正落盘的字节数（本批）

  const finishBatch = (ok) => {
    cur.flushing = false
    S.writes = Math.max(0, (S.writes || 1) - 1)
    if (cur.aborted) {
      // 任务已被取消/被新任务顶掉：先看 aborted，绝不能再为它发起下一次写盘
      // （以前是先续写再判断 aborted，keep=true 时会在中断之后又写一批，
      //   和下一轮续传抢同一个文件尾巴）。
      // 例外：手机是「断了/超时了但还要续传」才 abort 的（keepOnAbort），
      // 这时刚落盘的这几块是有效数据，留着下次从整块边界接着传；
      // 否则在途那次 append 可能刚把文件重新建出来，再删一次，不留孤儿文件。
      if (!cur.keepOnAbort) fs.deleteFile(target, () => {})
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
    settleFlushCbs(cur, true)
  }

  // 一次最多写 FLUSH_BYTES：写盘期间手机还能再塞进好几块，一批偶尔会攒到 160KB，
  // 单次 160KB 的 native 写会把 JS 线程整段占住（ack 断、UI 帧堆积），所以分段写。
  const step = () => {
    if (cur.aborted) { finishBatch(false); return }
    const from = done
    const to = Math.min(off, from + P.FLUSH_BYTES)
    // 必须交「精确长度」的副本，不能交视图：
    // Vela 固件的 file.writeArrayBuffer 只认底层 ArrayBuffer 的长度，传
    // new Uint8Array(buf.buffer, 0, off) 视图时它会把整块 160KB 缓冲区全写进文件。
    // 模拟器实测（24 块自测）：每 40KB 数据盘上长度涨 160KB，收 480KB 时文件已 1920KB ——
    // ①flash 写放大 4 倍（长期「只有 4KB/s、一首歌五六分钟」）；
    // ②文件长度远超真实数据 → 续传 existing > size 命中「坏文件」分支删了重下；
    // ③每次写 160KB 长时间占住 JS 线程。
    const view = buf.slice(from, to)
    const pos = basePos == null ? null : basePos + from
    const writeAt = Date.now()
    const after = (ok) => {
      const ms = Date.now() - writeAt
      cur.writeMs += ms
      cur.writeCount += 1
      if (ms > cur.writeMaxMs) cur.writeMaxMs = ms
      if (!ok) { finishBatch(false); return }
      // 这一段真的落盘了，ack 才允许推进到它附近
      cur.flushedBytes = (cur.flushedBytes || 0) + (to - from)
      done = to
      if (done < off) { step(); return }
      finishBatch(true)
    }
    if (pos == null) fs.appendBuffer(target, view, after)
    else fs.writeBufferAt(target, view, pos, after)
  }
  step()
}

/**
 * 双缓冲：bufs 两块等长 Uint8Array，收块直接解码进当前这块（bufIdx），
 * 攒满 FLUSH_BYTES 就把这块整块交给 appendBuffer，同时切到另一块继续收。
 * 好处：不再「每块新建 Uint8Array + 落盘前再整段拷贝一次」，GC 和大块拷贝都没了；
 * 落盘期间另一块照收，收包不被写盘卡住。
 */
function newBufferState(initialFlushed) {
  return {
    bufs: null,
    bufIdx: 0,
    bufOff: 0,
    pendingBytes: 0,
    flushing: false,
    flushCbs: [],
    /** 已经真正落到 flash 上的字节数（ack 只能推进到这里附近）。
     *  续传时盘上已有的 existing 字节也算「已落盘」，否则 ack 上限会从 0 算起，
     *  永远只回 ack(1) 之类的旧序号，手机端认为没有进展、窗口耗尽后只能超时失败。 */
    flushedBytes: initialFlushed || 0,
    /** 下一次落盘要从文件的哪个位置写（null = append）。只在「非整块边界续传」时用一次。 */
    writeAtPos: null,
    writeMs: 0,
    writeCount: 0,
    writeMaxMs: 0
  }
}

function ensureBufs(cur) {
  if (cur.bufs) return true
  try {
    cur.bufs = [new Uint8Array(P.PENDING_LIMIT), new Uint8Array(P.PENDING_LIMIT)]
    return true
  } catch (e) {
    cur.bufs = null
    return false
  }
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

/** 删一首歌的所有附属文件（封面 / 模糊背景 / 歌词） */
function deleteAssets(id) {
  fs.deleteFile(P.coverUri(id), () => {})
  fs.deleteFile(P.bgUri(id), () => {})
  fs.deleteFile(P.lyricUri(id), () => {})
  fs.deleteFile(P.sigUri(id), () => {})
}

function removeFromLibrary(id) {
  const S = getStore()
  S.library = S.library.filter((it) => it.id !== id)
  persistLibrary()
}

/**
 * 给某首歌打「已有封面 / 已有歌词」标记。
 * 附属文件不走 addToLibrary —— 它不是歌，只改父条目的两个布尔位。
 * 顺序上手机端先传音频再传附属文件，所以正常情况下这里总能找到父条目；
 * 万一没找到（比如先传封面），标记交给下次启动的 syncLibraryWithDisk 按磁盘补。
 */
function markAsset(songId, ext) {
  const S = getStore()
  const isBg = ext === 'jpg' && songId.slice(-3) === '-bg'
  const baseId = isBg ? songId.slice(0, -3) : songId
  const key = ext === 'jpg' ? (isBg ? 'bg' : 'cover') : (ext === 'lrc' ? 'lyric' : '')
  if (!key || !baseId) return false
  const it = S.library.find((x) => x.id === baseId)
  if (!it) {
    // 手机端是「先传封面背景歌词、再传音频」，附属文件会比歌单条目先到。
    // 这时先把标记挂起（按父歌曲 id），等歌收完建条目时再补上。
    const pend = S.pendingAssets || (S.pendingAssets = {})
    const one = pend[baseId] || (pend[baseId] = {})
    one[key] = true
    return false
  }
  if (key === 'bg') it.hasBg = true
  else if (key === 'cover') it.hasCover = true
  else it.hasLyric = true
  persistLibrary()
  return true
}

/** 手机 online_bg 补帧落盘后同步歌库标记，避免「缺背景」补全反复命中同一首 */
export function markBgReady(id) {
  const S = getStore()
  const it = S.library.find((x) => x.id === id)
  if (!it || it.hasBg) return
  it.hasBg = true
  persistLibrary(() => notify({ type: 'library' }, true))
}

/**
 * 手表端进度 = 手机端进度：手机在 song 头里带 base/span（这首歌在整首歌整体进度里占的那一段），
 * 手表按「这一段里收了多少」换算成整体百分比。不带 base/span 的旧手机端/旧任务按 0~100 处理。
 */
function percentOf(cur) {
  if (!cur) return 0
  const base = isFinite(cur.pctBase) ? Math.max(0, Math.min(100, cur.pctBase)) : 0
  const span = isFinite(cur.pctSpan) ? Math.max(0, Math.min(100 - base, cur.pctSpan)) : (base > 0 ? 100 - base : 100)
  const frac = cur.size > 0 ? Math.min(1, Math.max(0, cur.received / cur.size)) : 0
  return Math.max(0, Math.min(100, Math.floor(base + span * frac)))
}

function publicEntry(it) {
  return {
    id: it.id,
    name: it.name,
    singer: it.singer,
    source: it.source || '',
    ext: it.ext,
    size: it.size,
    uri: it.uri,
    addedAt: it.addedAt || 0,
    hasCover: !!it.hasCover,
    hasLyric: !!it.hasLyric,
    hasBg: !!it.hasBg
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
  cur.bufOff = 0
  cur.pendingBytes = 0
  S.current = null
  // 队列代际作废：旧会话还在排队的消息整批丢掉，别让它们污染下一次任务
  S.queue.length = 0
  if (removeFile) {
    fs.deleteFile(cur.uri, () => {})
    fs.deleteFile(P.sigUri(cur.id), () => {})
    clearXfer()
  }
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
  let v = u.indexOf('internal://') === 0 ? u : P.MUSIC_DIR + u
  // 有的固件 file.list 返回的是 internal://files/lxmusic//demo.mp3（多一个斜杠），
  // 不归一化的话按目录前缀切出来的文件名会变成 "/demo"，被判成非法 id 直接跳过。
  v = v.replace(/([^:/])\/{2,}/g, '$1/')
  return v
}

/**
 * 启动时对齐索引和真实文件（自愈，绝不主动删歌曲）。
 *
 * 这里以前是「孤儿文件清理」：索引里没有的音频文件直接删掉，只留最新一个。
 * 但 rpk 升级后首次启动时索引读不到（或读失败）就会命中这条路径，
 * 结果是一升级手表端歌全没了、必须重传 —— 用户实测复现。
 * 现在反过来做：
 *   - 盘上有、索引里没有的音频 → 补登记进索引（名字先用手表上的文件名，手机端下次连上会补全）；
 *   - 索引里有、盘上已经没有的 → 从索引里摘掉（不再显示点不动的歌）；
 *   - 只有明显的临时文件（_probe / .tmp）才删。
 */
function syncLibraryWithDisk() {
  const S = getStore()
  fs.listDir(P.MUSIC_DIR, (list) => {
    if (!list || !list.length) return
    const onDisk = {}
    const adopt = []
    // 顺带把「盘上有哪些附属文件」记下来：升级后索引可能丢标记，但文件还在，
    // 这里按磁盘重算一遍，避免明明有封面歌词却显示没有。
    const assets = { cover: {}, bg: {}, lyric: {} }
    for (let i = 0; i < list.length; i++) {
      const f = list[i]
      if (!f || !f.uri) continue
      const uri = fullUri(f.uri)
      if (uri === P.LIBRARY_URI) continue
      if (/\/(_probe[^/]*|[^/]*\.tmp)$/.test(uri)) {
        fs.deleteFile(uri, () => {})
        continue
      }
      onDisk[uri] = Number(f.length || f.size || 0)
      const ext = (uri.split('.').pop() || '').toLowerCase()
      const stem = uri.slice(P.MUSIC_DIR.length).replace(/\.[^.]+$/, '')
      if (P.ASSET_EXT[ext]) {
        if (ext === 'jpg') {
          if (stem.slice(-3) === '-bg') assets.bg[stem.slice(0, -3)] = true
          else assets.cover[stem] = true
        } else {
          assets.lyric[stem] = true
        }
        continue
      }
      if (!P.ALLOWED_EXT[ext]) continue
      const known = S.library.some((it) => it.uri === uri)
      if (!known) {
        const base = stem
        if (!P.isSafeId(base)) continue
        // 上次传输没完成（有 _xfer.json 断点记录）留下的半截音频先留在盘上等手机续传，
        // 不能当完整歌曲补进歌单；否则用户会看到一首点不开/只能播一半的「歌」。
        if (S.lastBreak && S.lastBreak.id === base) continue
        adopt.push({
          id: base,
          name: base,
          singer: '',
          source: 'local',
          ext: ext,
          size: onDisk[uri] || 0,
          uri: uri,
          addedAt: Number(f.lastModifiedTime) || Date.now()
        })
      }
    }
    let changed = false
    if (adopt.length) {
      for (let i = adopt.length - 1; i >= 0; i--) S.library.unshift(adopt[i])
      changed = true
    }
    const kept = S.library.filter((it) => onDisk[it.uri] != null)
    if (kept.length !== S.library.length) {
      S.library = kept
      changed = true
    }
    // 按磁盘重算附属文件标记（有就置 true，没有就置 false）
    for (let i = 0; i < S.library.length; i++) {
      const it = S.library[i]
      const cov = !!assets.cover[it.id]
      const lyr = !!assets.lyric[it.id]
      const bg = !!assets.bg[it.id]
      if (!!it.hasCover !== cov) { it.hasCover = cov; changed = true }
      if (!!it.hasLyric !== lyr) { it.hasLyric = lyr; changed = true }
      if (!!it.hasBg !== bg) { it.hasBg = bg; changed = true }
    }
    if (changed) {
      persistLibrary(() => notify({ type: 'library' }, true))
    }
  })
}

/* ---------------- 各类消息处理 ---------------- */

function handleSong(msg, done) {
  const S = getStore()
  // 附属文件（封面 jpg / 歌词 lrc）与歌曲共用同一条分块通道，只是体积上限和收尾动作不同
  const asset = P.isAssetExt(msg.ext)
  const check = asset ? P.validateAssetMeta(msg) : P.validateMeta(msg)
  if (!check.ok) {
    replyErr(msg.id, check.reason)
    done()
    return
  }
  const ext = asset
    ? String(msg.ext).toLowerCase().replace(/^\./, '')
    : P.normalizeExt(msg.ext)
  const size = Number(msg.size)
  const id = msg.id
  const uri = P.musicUri(id, ext)
  const total = P.chunkTotal(size)
  const meta = {
    id,
    name: P.cleanText(msg.name, 40),
    singer: P.cleanText(msg.singer, 40),
    source: cleanSource(msg.source),
    ext,
    size,
    uri,
    total,
    asset,
    // 整首源文件的指纹（手机端算的 CRC32 + 大小）：续传前必须对得上，
    // 否则就是把「上一次那版音频的头」和「这一版音频的尾」拼在一起，
    // 听感就是电音/爆音/时长变长（不同码率或采样率的字节混流）。
    sig: String(msg.sig || ''),
    pctBase: Number(msg.base),
    pctSpan: Number(msg.span)
  }

  // 同一时间只允许一个任务：换歌时把上一首没传完的半截文件删掉，
  // 否则它会变成索引里查不到、列表里也删不掉的孤儿文件（一直占手表空间）。
  const prev = S.current
  if (prev && prev.id !== id) discardCurrent(true)
  S.songAt = Date.now()

  // 还有写盘在途（可能属于上一轮被放弃的任务）：等它们落完再量长度，
  // 不然量到的长度偏小、稍后旧 append 又追加上去 → 续传起点错位
  let measureWait = 0
  const measure = () => {
    if ((S.writes || 0) > 0 && measureWait < 300) {
      measureWait++
      setTimeout(measure, 40)
      return
    }
    fs.getInfo(uri, (info) => {
    let existing = info && info.type !== 'dir' ? Number(info.length) : 0
    if (!isFinite(existing) || existing < 0) existing = 0

    // 文件确实完整且（长度、指纹）都对上时才走这里：告诉手机无需再传。
    // 注意不能只看 existing >= size：上一轮写多了（重复片段/时长变长的根源）留下的
    // 超长坏文件以前会在这里被当成「已完成」直接进歌单，重传多少次都没用，只能手动删。
    const finishComplete = () => {
      S.current = null
      if (!asset) clearXfer()
      if (asset) {
        markAsset(id, ext)
        notify({ type: 'library' }, true)
        reply('song_ack', { id, offset: size, seq: total, total, chunk: P.CHUNK_RAW, complete: true })
        done()
        return
      }
      const pending = S.pendingAssets && S.pendingAssets[id]
      const entry = {
        id,
        name: meta.name,
        singer: meta.singer,
        source: meta.source || '',
        ext,
        size,
        uri,
        addedAt: Date.now(),
        hasCover: !!(pending && pending.cover),
        hasLyric: !!(pending && pending.lyric),
        hasBg: !!(pending && pending.bg)
      }
      if (pending && S.pendingAssets) delete S.pendingAssets[id]
      addToLibrary(entry)
      notify({ type: 'library' })
      reply('song_ack', { id, offset: size, seq: total, total, chunk: P.CHUNK_RAW, complete: true })
      done()
    }

    const startFresh = () => {
      // 记下这一轮传的是「哪一版源文件」，续传时用它区分「真接着传」还是「换了一版音频」
      if (!asset && meta.sig) fs.writeText(P.sigUri(id), meta.sig, () => {})
      S.current = Object.assign({
        id,
        name: meta.name,
        singer: meta.singer,
        source: meta.source || '',
        ext,
        size,
        uri,
        total,
        seq: 0,
        received: 0,
        asset,
        sig: meta.sig,
        crc: CRC_INIT,
        crcFrom: 0,
        pctBase: meta.pctBase,
        pctSpan: meta.pctSpan
      }, newBufferState())
      markXfer(getStore().current)
      reply('song_ack', { id, offset: 0, seq: 0, total, chunk: P.CHUNK_RAW })
      notify({ type: 'progress' })
      done()
    }

    const startResume = (existingBytes) => {
      const existing = existingBytes
      // 掉电/闪退/系统重启经常正好落在两块之间，盘上长度不是 CHUNK_RAW 的整数倍。
      // 以前这种「留了个尾巴」的情况一律删文件从头传 → 用户看到的就是「永远续不上、
      // 每次都从 0 开始，于是在同一个位置再崩一次」。现在退回到最近的整块边界接着传：
      // 未对齐的那个尾巴是同源文件的同一段字节（sig 已校验），用定位写盖掉即可。
      // 起点必须回给手机端，手机按它算 CRC 起点，对账才一致。
      const aligned = existing - (existing % P.CHUNK_RAW)
      if (existing > 0 && aligned > 0) {
        const seq = aligned / P.CHUNK_RAW
        const cur = Object.assign({
          id,
          name: meta.name,
          singer: meta.singer,
          source: meta.source || '',
          ext,
          size,
          uri,
          total,
          seq,
          received: aligned,
          asset,
          sig: meta.sig,
          // crc 只覆盖「这次真正收到的区间」，手机端按同一个起点算，方便对账
          crc: CRC_INIT,
          crcFrom: aligned,
          pctBase: meta.pctBase,
          pctSpan: meta.pctSpan
        }, newBufferState(aligned))
        if (aligned !== existing) {
          // 第一次落盘从 aligned 处覆盖写，之后就回到 append，最终长度正好是 size
          cur.writeAtPos = aligned
          S.lastError = 'resume_unaligned'
        }
        S.current = cur
        reply('song_ack', { id, offset: aligned, seq, total, chunk: P.CHUNK_RAW, resume: true })
        notify({ type: 'progress' })
        done()
        return
      }

      if (existing > 0) {
        // 连一块都没攒满（小于 CHUNK_RAW）：删掉从头写，长度必然精确
        // （startFresh 走 append，不删就是往上叠，长度会多出这半截）
        fs.deleteFile(uri, () => { startFresh() })
        return
      }
      startFresh()
    }

    /**
     * 能否续传：除了「在整块边界」之外，还要求盘上这半截确实是**同一版源文件**的前半截。
     * 老版本留下的半截、或者手机换了一条直链（不同码率/采样率）都算对不上，
     * 混着传出来的文件会「时长变长 + 有重复片段 + 电音」，直接删了重下最省事。
     */
    const proceed = () => {
      if (asset) {
        // 附属文件很小，每次都是整文件重发：只认「长度正好相等」的已存在文件，其余一律删了重写
        if (existing === size && existing > 0) { finishComplete(); return }
        if (existing > 0) { fs.deleteFile(uri, () => { startFresh() }); return }
        startFresh()
        return
      }
      if (existing <= 0) {
        startFresh()
        return
      }
      fs.readText(P.sigUri(id), (text) => {
        const stored = String(text || '').trim()
        // 手机带了 sig 就必须严格相等（老版本盘上半截没有 .sig 文件 → 对不上 → 重下）；没带时不比
        const sameSig = !meta.sig || stored === meta.sig
        if (existing > size) {
          // 盘上文件比目标还长：只能是上一轮重复追加写多了的坏文件（时长变长/重复片段的根源），
          // 绝不能当成「已完成」，删掉从头重传
          S.lastError = 'oversize_redownload'
          fs.deleteFile(uri, () => { startFresh() })
          return
        }
        if (existing === size) {
          if (sameSig) { finishComplete(); return }
          S.lastError = 'sig_changed'
          fs.deleteFile(uri, () => { startFresh() })
          return
        }
        if (sameSig) { startResume(existing); return }
        S.lastError = 'sig_changed'
        fs.deleteFile(uri, () => { startFresh() })
      })
    }

    if (asset) {
      proceed()
      return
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

  // 同一首歌重发时，上一轮可能还有一块写在途：先 flush 干净再量长度，
  // 否则量到的长度偏小，手机按它续传会把这一块写两遍（重复片段 + 后续整体错位）。
  if (prev && prev.id === id && (prev.flushing || prev.pendingBytes > 0)) {
    S.current = null
    flushPending(prev, () => measure())
    return
  }
  measure()
}

/**
 * 累计 ack 的统一出口，带「不许比落盘进度跑太远」的限幅：
 * 快应用被系统杀掉时，内存里那些已 ack 但没落盘的块全部作废，续传只能按盘上长度重来，
 * 用户看到的就是「闪退后进度往回跳一大截」。限到落盘进度 + ACK_AHEAD 块，最多丢一次批量。
 * last=true 时放行（最后一块必须立刻确认，否则手机窗口永远等不到 PICK_DONE，只能干等到超时）。
 */
function sendAck(cur, seq, last) {
  if (!cur || seq < 0) return false
  let acked = seq
  if (!last) {
    const cap = Math.floor((cur.flushedBytes || 0) / P.CHUNK_RAW) + P.ACK_AHEAD
    acked = Math.min(seq, cap - 1)
  }
  if (acked < 0) return false
  reply('ack', { id: cur.id, seq: acked })
  return true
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
    sendAck(cur, cur.seq - 1, cur.seq >= cur.total)
    finish()
    return
  }
  if (seq > cur.seq) {
    reply('nack', { id: cur.id, seq: cur.seq })
    finish()
    return
  }

  cur.lastChunkAt = Date.now()
  const expectLen = seq === cur.total - 1 ? cur.size - P.CHUNK_RAW * (cur.total - 1) : P.CHUNK_RAW
  if (!ensureBufs(cur)) {
    replyErr(msg.id, 'write_failed', seq)
    finish()
    return
  }
  // 缓冲放不下这一块（上一次落盘还没写完）：让手机稍后重发，别为了腾地方丢数据
  if (cur.bufOff + expectLen > P.PENDING_LIMIT) {
    reply('nack', { id: cur.id, seq: cur.seq })
    finish()
    return
  }
  const got = decodeBase64Into(msg.data, cur.bufs[cur.bufIdx], cur.bufOff)
  if (got < 0) {
    replyErr(msg.id, 'bad_data', seq)
    finish()
    return
  }
  if (got !== expectLen) {
    reply('nack', { id: cur.id, seq: cur.seq })
    finish()
    return
  }
  // 边收边算 CRC32（按本次真正收到的区间），传完和手机端对账
  cur.crc = crc32Update(cur.crc, cur.bufs[cur.bufIdx], cur.bufOff, got)
  cur.bufOff += got
  cur.pendingBytes = cur.bufOff
  cur.seq = seq + 1
  cur.received += got
  if (cur.pendingBytes >= P.FLUSH_BYTES && !cur.flushing) flushPending(cur)

  const isLast = cur.seq >= cur.total
  // ack 是「先进内存就确认」的累计确认，不必每块都回：每 ACK_EVERY 块回一次（最后一块必回）。
  // 背压不靠压 ack，而是靠上面「缓冲放不下就 nack」：手机收到 nack 会停在这块等落盘完成，
  // 内存有硬上界，也不会出现「手机干等一个永远不来的 ack」。
  if (cur.ackTimer) { clearTimeout(cur.ackTimer); cur.ackTimer = null }
  if (isLast || cur.seq % P.ACK_EVERY === 0) {
    sendAck(cur, cur.seq - 1, isLast)
  } else {
    // 时间兜底：没凑满 ACK_EVERY 块但手机半天没新块进来（或就差这一块凑窗口），
    // 300ms 后主动回一个累计 ack，别让手机干等到 stall 超时
    cur.ackTimer = setTimeout(() => {
      cur.ackTimer = null
      if (S.current !== cur || cur.aborted) return
      sendAck(cur, cur.seq - 1, cur.seq >= cur.total)
    }, P.ACK_DELAY_MS || 300)
  }
  notify({ type: 'progress' })
  // 传输期间几乎不做全局 GC：手表可用堆到 ~2MB 完全够用，而 runGC 会把 JS 线程整段占住，
  // 表现成「收一半卡一下」甚至被系统判定卡死重启。只在传完之后收一次。
  if (cur.seq % 64 === 0) scheduleGC()
  if (cur.seq % 32 === 0) markXfer(cur)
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
    if (cur.asset) {
      // 附属文件收完：不改歌单，只给父条目打标记
      S.current = null
      markAsset(cur.id, cur.ext)
      reply('done', {
        id: cur.id,
        ok: true,
        size: cur.size,
        asset: true,
        writeCount: cur.writeCount,
        writeMs: cur.writeMs,
        writeMaxMs: cur.writeMaxMs
      })
      notify({ type: 'library' }, true)
      done()
      return
    }
    // 手机端是「先传封面歌词、再传音频」，附属文件通常比歌单条目先到，
    // 那时候打的标记挂在 pendingAssets 里，这里补回条目上。
    const pending = S.pendingAssets && S.pendingAssets[cur.id]
    const entry = {
      id: cur.id,
      name: cur.name,
      singer: cur.singer,
      source: cur.source || '',
      ext: cur.ext,
      size: cur.size,
      uri: cur.uri,
      addedAt: Date.now(),
      hasCover: !!(pending && pending.cover),
      hasLyric: !!(pending && pending.lyric),
      hasBg: !!(pending && pending.bg)
    }
    if (pending && S.pendingAssets) delete S.pendingAssets[cur.id]
    S.current = null
    clearXfer()
    addToLibrary(entry)
    // 带上写盘统计：手机端设备页直接把「写盘多少次 / 平均多少毫秒」显示出来，
    // 没 adb 也能判断慢在蓝牙还是慢在 flash。
    reply('done', {
      id: cur.id,
      ok: true,
      size: cur.size,
      // 这次收到的区间 + 它的 CRC32：手机端按同一区间算一遍，对不上就说明传输把字节搞坏了
      crc: crc32Final(cur.crc),
      crcFrom: cur.crcFrom,
      writeCount: cur.writeCount,
      writeMs: cur.writeMs,
      writeMaxMs: cur.writeMaxMs
    })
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
    // keep=true：手机只是放弃这一轮（断开/超时/发失败），文件留着下次续传；
    // keep=false：用户主动取消，整首清掉。
    const keep = !!msg.keep
    cur.aborted = true
    cur.keepOnAbort = keep
    cur.bufOff = 0
    cur.pendingBytes = 0
    S.current = null
    // 旧会话还在排队的块整批作废，别让它们打扰下一轮
    S.queue.length = 0
    if (keep) {
      const offset = cur.flushedBytes || 0
      reply('aborted', { id: cur.id, keep: true, offset })
      notify({ type: 'progress' })
      done()
      return
    }
    fs.deleteFile(cur.uri, () => {
      fs.deleteFile(P.sigUri(cur.id), () => {})
      clearXfer()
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
      deleteAssets(msg.id)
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
    default: {
      // 「旁路」消息（online_*）：在线搜索/取直链的回执，交给 online.js 处理，不进歌单状态机
      const S = getStore()
      if (typeof msg.type === 'string' && msg.type.indexOf('online_') === 0) {
        const list = (S.rawListeners || []).slice()
        for (let i = 0; i < list.length; i++) {
          try { list[i](msg) } catch (e) {}
        }
      }
      done()
      break
    }
  }
}

/**
 * 串行化消息处理：每个消息可能带异步文件 I/O，用队列保证严格按到达顺序执行。
 */
/**
 * 入站队列上限。Vela 的 JS 堆只有几 MB，一条 chunk 消息光 JSON 字符串就有 27KB，
 * 队列一旦无限增长（手表处理不过来时手机还在灌），很快就会被系统 OOM 杀掉 —— 表现就是闪退。
 * 队列满了就直接 nack 这一块，让手机退回到这一块等着，内存有硬上界。
 */
const QUEUE_LIMIT = 12

function enqueue(msg) {
  const S = getStore()
  if (S.queue.length >= QUEUE_LIMIT) {
    if (msg && msg.type === 'chunk') {
      const cur = S.current
      const seq = msg.seq
      if (cur && msg.id === cur.id && typeof seq === 'number' && seq >= 0) {
        reply('nack', { id: cur.id, seq: seq })
      }
    }
    return
  }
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

  // 先读断点记录再对齐磁盘：syncLibraryWithDisk 需要靠 lastBreak 认出半截文件、防止误补进歌单
  loadXferMark(() => {
    loadLibrary(() => {
      notify({ type: 'library' })
      // 索引读完再对齐磁盘：升级后索引读失败也不会把歌删掉，反而会把盘上的歌补回列表
      syncLibraryWithDisk()
    })
  })
  startWatchdog()

  try {
    S.connect = interconnect && typeof interconnect.instance === 'function' ? interconnect.instance() : null
  } catch (e) {
    S.connect = null
  }
  if (!S.connect) return

  let lastRaw = null
  let lastRawAt = 0
  const receive = (raw) => {
    // 有些固件会同时走 onmessage 和 subscribe 两条路投递同一条消息：
    // 同一个对象在极短时间内收到两次就是重复帧，直接丢掉，别让它再走一遍 JSON/base64/落盘。
    const now = Date.now()
    if (raw && raw === lastRaw && now - lastRawAt < 50) return
    lastRaw = raw
    lastRawAt = now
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
      percent: percentOf(c)
    }
  }
  return {
    link: S.link,
    libraryLoaded: !!S.libraryLoaded,
    library: S.library.map(publicEntry),
    transfer,
    lastError: S.lastError
  }
}

/**
 * 只取「当前传输」这一小块状态：进度通知每秒来好几次，如果每次都走 getState()，
 * 会把整个歌单重新 map 一遍（每首歌一个新对象）+ 整页 setData，JS 线程直接被 UI 抢走，
 * 收包反而被拖慢（表现就是「卡一下、猛推一段」）。进度帧只取这个轻量快照。
 */
export function getTransferState() {
  const S = getStore()
  const c = S.current
  if (!c) return null
  return {
    id: c.id,
    name: c.name,
    singer: c.singer,
    size: c.size,
    received: c.received,
    total: c.total,
    seq: c.seq,
    percent: percentOf(c)
  }
}

/** 直接给手机发一条自定义协议消息（online.js 的搜索/取直链请求走这里） */
export function sendRaw(obj) {
  if (!obj) return false
  return send(obj)
}

/** 订阅 online_* 之类的旁路消息，返回取消订阅函数 */
export function onRaw(cb) {
  const S = getStore()
  if (typeof cb !== 'function') return () => {}
  if (!S.rawListeners) S.rawListeners = []
  S.rawListeners.push(cb)
  return () => {
    const i = S.rawListeners.indexOf(cb)
    if (i >= 0) S.rawListeners.splice(i, 1)
  }
}

/**
 * 登记一首「手表自己直连下载（@system.fetch）完成」的歌（dl.js 收尾时调）。
 * 和手机分块通道收完一首歌做的事对齐：写 library.json → 广播 library 事件。
 * 同 id 已有旧条目（比如以前下过另一种扩展名 / 旧封面歌词这次没取到）时把旧文件和旧标记清掉，
 * 避免歌单里同一首歌出现两条、或标记和磁盘文件对不上。
 */
export function registerDownloaded(entry, cb) {
  const S = getStore()
  const ext = entry ? P.normalizeExt(entry.ext) : ''
  if (!entry || !P.isSafeId(entry.id) || !ext) {
    if (cb) cb(false)
    return
  }
  loadLibrary(() => {
    const old = S.library.find((it) => it.id === entry.id)
    const item = {
      id: entry.id,
      name: P.cleanText(entry.name, 40) || entry.id,
      singer: P.cleanText(entry.singer, 40),
      source: cleanSource(entry.source) || (old && old.source) || '',
      ext: ext,
      size: Number(entry.size) || 0,
      uri: P.musicUri(entry.id, ext),
      addedAt: Number(entry.addedAt) || Date.now(),
      hasCover: !!entry.hasCover,
      hasLyric: !!entry.hasLyric,
      hasBg: !!entry.hasBg
    }
    if (old && old.uri && old.uri !== item.uri) {
      fs.deleteFile(old.uri, () => {})
    }
    if (old && old.hasCover && !item.hasCover) fs.deleteFile(P.coverUri(entry.id), () => {})
    if (old && old.hasLyric && !item.hasLyric) fs.deleteFile(P.lyricUri(entry.id), () => {})
    if (old && old.hasBg && !item.hasBg) fs.deleteFile(P.bgUri(entry.id), () => {})
    addToLibrary(item)
    notify({ type: 'library' }, true)
    if (cb) cb(true)
  })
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
    deleteAssets(id)
    removeFromLibrary(id)
    notify({ type: 'library' })
  })
}