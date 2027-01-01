/**
 * 手表端直连下载（路线 A）：手机只给直链（+ 可选的封面地址 / 歌词），音频由手表自己下。
 *
 * 为什么要自己下：手机→手表走的是自研的 interconnect 分块通道，实测只有 4KB/s 量级，
 * 一首歌要五六分钟，还容易在半路重启/断链；手表自己用 @system.fetch 按 Range 分段拉、
 * 按偏移写盘，走的是系统网络栈（Redmi Watch 5 支持 @system.fetch），快一到两个数量级。
 *
 * 设计要点：
 *   - 分段：每次只请求 CHUNK（128KB）一段，收完写盘再要下一段，内存只占一段；
 *   - 写盘：必须交「精确长度」的 Uint8Array 副本（Vela 的 writeArrayBuffer 只认底层
 *     ArrayBuffer 长度，交视图会把整块 128KB 缓冲区都写进去——接收通道踩过这个坑）；
 *   - 续传：先写 <sid>.<ext>.part，_dl.json 记 {sid, ext, total}，中途失败/重启后
 *     盘上有 .part 就从已有长度接着要 Range；.part 的扩展名不在歌单白名单里，
 *     启动时 syncLibraryWithDisk 不会把半截文件当成歌；
 *   - 完成：核对长度 → move 成 <sid>.<ext> → 写封面/歌词 → registerDownloaded 进歌库；
 *   - 兜底：直链取不到就不回落（手机也取不到）；手表这边下不了（不支持 Range / 403 /
 *     断网 / 超时）时 state.canFallback=true，调用方用旧通道 online.push 让手机推一遍。
 */
import * as fs from './fs.js'
import * as receiver from './receiver.js'
import * as onlineMod from './online.js'
import { getStorage } from './storage.js'
import * as P from './protocol.js'
import { headerGet, parseContentRange, rangeHeader, nextRange, extFromUrl, isComplete } from './dlCore.js'

/** 单次 Range 的字节数：太大占内存，太小请求数多（128KB → 5MB 的歌 40 个请求） */
const CHUNK = 128 * 1024
/** 单段请求超时 */
const REQ_TIMEOUT = 20000
/** 封面 / 歌词等附属资源超时 */
const ASSET_TIMEOUT = 15000
/** 同一段网络失败最多重试几次 */
const MAX_RETRY = 2
/**
 * 卡死看门狗：某一段在 STALL_MS 内没有任何落盘进展就认定这次请求已经丢了
 * （息屏被系统挂起、fetch 回调不回来、计时器被冻结后恢复等），作废这次请求重下同一段。
 * 必须小于 REQ_TIMEOUT 之外的那类「回调根本不来」的场景，所以单独用看门狗计时。
 */
const STALL_MS = 12000
const WATCH_MS = 2500
/** 封面大小上限（和接收通道一致） */
const MAX_ASSET_BYTES = 2 * 1024 * 1024
/**
 * 服务器忽略 Range、回 200 整包时，能接受的整包大小上限。
 * 整包要先完整读进 JS 内存再分段写盘：手表内存极紧（以前多次因内存不足闪退/重启），
 * 一首几 MB 的歌常驻内存很容易崩。超过这个上限就不硬下，标 canFallback 让调用方兜底。
 */
const MAX_WHOLE_BYTES = 1.5 * 1024 * 1024
/** 断点标记：记住盘上的 .part 是哪首歌哪一版总长多少 */
const DL_MARK = P.MUSIC_DIR + '_dl.json'
const UA = 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'

const root =
  typeof globalThis !== 'undefined'
    ? globalThis
    : typeof global !== 'undefined'
      ? global
      : {}

function loadFetch() {
  try {
    const m = require('@system.fetch')
    return m && (m.default || m)
  } catch (e) {
    return null
  }
}

function errOf(code, msg) {
  const e = new Error(msg || code || 'err')
  e.code = code || 'err'
  return e
}

function runGC() {
  try {
    if (root && typeof root.runGC === 'function') setTimeout(() => { try { root.runGC() } catch (e) {} }, 0)
  } catch (e) {}
}

export function createDownloader(deps) {
  const d = deps || {}
  const FS = d.fs || fs
  const storage = d.storage || getStorage
  const getFetch = d.getFetch || loadFetch
  const getOnline = d.getOnline || (() => onlineMod)
  const register = d.registerDownloaded || ((entry, cb) => receiver.registerDownloaded(entry, cb))
  const now = d.now || (() => Date.now())
  const setT = d.setTimeout || ((fn, ms) => setTimeout(fn, ms))
  const clearT = d.clearTimeout || ((id) => clearTimeout(id))

  const D = {
    active: false,
    sid: '',
    name: '',
    state: 'idle', // idle | asking | run | done | err
    received: 0,
    total: 0,
    percent: 0,
    err: '',
    canFallback: false,
    at: 0
  }
  let currentItem = null
  let currentS = null
  const listeners = []
  let lastNotifyAt = 0
  let pendingNotify = null

  function snapshot() {
    return {
      active: D.active,
      sid: D.sid,
      name: D.name,
      state: D.state,
      received: D.received,
      total: D.total,
      percent: D.percent,
      err: D.err,
      canFallback: D.canFallback,
      at: D.at,
      item: currentItem
    }
  }

  function notify(force) {
    const t = now()
    if (!force && t - lastNotifyAt < 400) {
      if (!pendingNotify) {
        pendingNotify = setT(() => {
          pendingNotify = null
          notify(true)
        }, 400)
      }
      return
    }
    if (pendingNotify) {
      clearT(pendingNotify)
      pendingNotify = null
    }
    lastNotifyAt = t
    const snap = snapshot()
    const list = listeners.slice()
    for (let i = 0; i < list.length; i++) {
      try { list[i](snap) } catch (e) {}
    }
  }

  function subscribe(cb) {
    if (typeof cb !== 'function') return () => {}
    listeners.push(cb)
    return () => {
      const i = listeners.indexOf(cb)
      if (i >= 0) listeners.splice(i, 1)
    }
  }

  /* ---------------- 卡死看门狗 ---------------- */
  let watchId = null

  function watchTick() {
    if (!D.active || D.state !== 'run' || !currentS || !currentS.alive) return
    const s = currentS
    const t = now()
    if (!s.lastAt) { s.lastAt = t; return }
    if (t - s.lastAt < STALL_MS) return
    // 卡住了：多半是 fetch 回调丢了（息屏/挂起）。tries 用宽松上限，别把「息屏再亮屏」直接判死刑
    s.tries = (s.tries || 0) + 1
    if (s.tries > MAX_RETRY + 4) {
      fail(s, 'timeout', '下载超时', true)
      return
    }
    s.lastAt = t
    pump(s)
  }

  function startWatch() {
    if (watchId) return
    watchId = setInterval(watchTick, WATCH_MS)
  }

  function stopWatch() {
    if (watchId) {
      try { clearInterval(watchId) } catch (e) {}
      watchId = null
    }
  }

  /* ---------------- 回调式原生接口 → Promise ---------------- */

  function pGetInfo(uri) {
    return new Promise((resolve) => {
      try { FS.getInfo(uri, (info) => resolve(info || null)) } catch (e) { resolve(null) }
    })
  }

  function pReadText(uri) {
    return new Promise((resolve) => {
      try { FS.readText(uri, (text) => resolve(String(text == null ? '' : text))) } catch (e) { resolve('') }
    })
  }

  function pWriteText(uri, text) {
    return new Promise((resolve) => {
      try { FS.writeText(uri, text, (ok) => resolve(!!ok)) } catch (e) { resolve(false) }
    })
  }

  function pAccess(uri) {
    return new Promise((resolve) => {
      try { FS.access(uri, (ok) => resolve(!!ok)) } catch (e) { resolve(false) }
    })
  }

  function pDelete(uri) {
    return new Promise((resolve) => {
      try { FS.deleteFile(uri, (ok) => resolve(!!ok)) } catch (e) { resolve(false) }
    })
  }

  function pWriteAt(uri, buf, pos) {
    return new Promise((resolve) => {
      try { FS.writeBufferAt(uri, buf, pos, (ok) => resolve(!!ok)) } catch (e) { resolve(false) }
    })
  }

  function pWriteBuf(uri, buf) {
    return new Promise((resolve) => {
      try { FS.writeBuffer(uri, buf, (ok) => resolve(!!ok)) } catch (e) { resolve(false) }
    })
  }

  function pMove(src, dst) {
    return new Promise((resolve) => {
      try {
        if (typeof FS.move !== 'function') { resolve(false); return }
        FS.move(src, dst, (ok) => resolve(!!ok))
      } catch (e) { resolve(false) }
    })
  }

  function pCopy(src, dst) {
    return new Promise((resolve) => {
      try { FS.copy(src, dst, (ok) => resolve(!!ok)) } catch (e) { resolve(false) }
    })
  }

  function pStorage() {
    return new Promise((resolve) => {
      try { storage((st) => resolve(st || { total: 0, free: 0 })) } catch (e) { resolve({ total: 0, free: 0 }) }
    })
  }

  /* ---------------- @system.fetch ---------------- */

  function fetchOnce(url, header, responseType, timeoutMs) {
    return new Promise((resolve, reject) => {
      const mod = getFetch()
      if (!mod || typeof mod.fetch !== 'function') {
        reject(errOf('no_fetch', '当前手表无法直接下载'))
        return
      }
      let done = false
      let timer = null
      const fin = (fn, v) => {
        if (done) return
        done = true
        if (timer) clearT(timer)
        fn(v)
      }
      timer = setT(() => { fin(reject, errOf('timeout', '请求超时')) }, timeoutMs || REQ_TIMEOUT)
      try {
        const r = mod.fetch({
          url: url,
          method: 'GET',
          header: header || {},
          responseType: responseType || 'arraybuffer',
          success: (res) => { fin(resolve, res || {}) },
          fail: (data, code) => {
            const extra = data && data.data ? String(data.data) : (data ? String(data) : '')
            fin(reject, errOf('net_fail', String(code || '') + ' ' + extra))
          }
        })
        // 有的固件只返回 Promise、不回调 success：两种形态都接上（以先到者为准）
        if (r && typeof r.then === 'function') {
          r.then((x) => {
            const v = (x && x.data && typeof x.data === 'object' && !ArrayBuffer.isView(x.data)) ? x.data : x
            fin(resolve, v || {})
          }).catch((e) => fin(reject, e || errOf('net_fail', 'fetch failed')))
        }
      } catch (e) {
        fin(reject, e || errOf('net_fail', 'fetch throw'))
      }
    })
  }

  /**
   * 二进制 GET 的适配层（模拟器实测出来的坑）：
   *  - 官方文档说 responseType:'arraybuffer' 回 ArrayBuffer，但模拟器（以及个别固件）实际把它当文本解码，
   *    回的是一个遇到 0x00 就断掉的字符串（131072 字节只剩 51 个字符）——不能直接用；
   *  - responseType:'file' 在这些机器上正常：响应体写到临时文件，data 是文件 uri（如 internal://files/a.mp3），
   *    再用 @system.file 的 readArrayBuffer 读回 { buffer: ArrayBuffer }。
   * 策略：先试 arraybuffer；206/200 却拿不到二进制（bytes 为空）时自动改用 file 重下一次同一段，
   * 并把 binMode 记住，后面的段和封面都直接走 file。
   */
  let binMode = 'arraybuffer'

  function readTempFile(uri) {
    return new Promise((resolve) => {
      try {
        if (typeof FS.readArrayBuffer !== 'function') { resolve(null); return }
        FS.readArrayBuffer(uri, (data) => {
          let u8 = toU8(data)
          if (!u8 && data && data.buffer) u8 = toU8(data.buffer)
          // 临时文件是 fetch 生成的（放在 internal://files/ 根下，会被同名覆盖），读完就删，别占空间
          try { FS.deleteFile(uri, () => {}) } catch (e) {}
          resolve(u8 || null)
        })
      } catch (e) { resolve(null) }
    })
  }

  function fetchBinaryOnce(url, header, timeoutMs, mode) {
    return fetchOnce(url, header, mode === 'file' ? 'file' : 'arraybuffer', timeoutMs).then((res) => {
      const code = Number(res && res.code) || 0
      const headers = (res && res.headers) || {}
      const data = res && res.data
      const u8 = toU8(data)
      if (u8) return { code: code, headers: headers, bytes: u8 }
      if (typeof data === 'string' && /^(internal:\/\/|file:\/\/|\/)/.test(data)) {
        return readTempFile(data).then((b) => ({ code: code, headers: headers, bytes: b }))
      }
      return { code: code, headers: headers, bytes: null }
    })
  }

  function fetchBinary(url, header, timeoutMs) {
    const first = binMode === 'file' ? 'file' : 'arraybuffer'
    return fetchBinaryOnce(url, header, timeoutMs, first).then((r) => {
      if (!r.bytes && (r.code === 200 || r.code === 206) && first !== 'file') {
        binMode = 'file'
        return fetchBinaryOnce(url, header, timeoutMs, 'file')
      }
      return r
    })
  }

  function toU8(data) {
    if (!data) return null
    try {
      if (Object.prototype.toString.call(data) === '[object ArrayBuffer]') return new Uint8Array(data)
      if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) return new Uint8Array(data)
      if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset || 0, data.byteLength)
      }
      if (data.buffer && typeof data.buffer.byteLength === 'number') {
        return new Uint8Array(data.buffer, data.byteOffset || 0, typeof data.byteLength === 'number' ? data.byteLength : data.buffer.byteLength)
      }
    } catch (e) {}
    return null
  }

  /**
   * 交精确长度的副本：Vela 的 writeArrayBuffer 只看底层 ArrayBuffer 长度，
   * 传 subarray 视图会把整个底层缓冲区都写进文件。只有视图与底层长度一致时才直接用。
   */
  function exactCopy(u8) {
    if (!u8) return null
    if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) return u8
    return u8.slice(0)
  }

  /* ---------------- 状态机 ---------------- */

  function updatePercent(s) {
    if (s.total > 0) D.percent = Math.max(0, Math.min(99, Math.floor(s.received * 100 / s.total)))
  }

  function fail(s, code, msg, canFallback) {
    if (s) s.alive = false
    if (currentS === s) currentS = null
    stopWatch()
    D.active = false
    D.state = 'err'
    D.err = msg || code
    D.canFallback = !!canFallback
    D.at = now()
    notify(true)
  }

  /** 占住下载槽位并铺好 asking 状态；返回 sid，失败返回 '' */
  function arm(item) {
    if (!item) return ''
    const sid = String(item.sid || '')
    if (!P.isSafeId(sid)) return ''
    if (D.active) return ''
    currentItem = item
    D.active = true
    D.sid = sid
    D.name = String(item.title || item.name || '未知歌曲')
    D.state = 'asking'
    D.received = 0
    D.total = 0
    D.percent = 0
    D.err = ''
    D.canFallback = false
    D.at = now()
    stopWatch()
    startWatch()
    notify(true)
    return sid
  }

  function beginState(item, sid, info) {
    begin({
      alive: true,
      item: item,
      sid: sid,
      name: String(item.title || item.name || '未知歌曲'),
      singer: String(item.singer || '未知歌手'),
      info: info,
      tries: 0,
      chunks: 0,
      markedTotal: 0,
      spaceOk: false,
      gen: 0,
      lastAt: 0
    })
  }

  function start(item) {
    if (!item) return false
    const O = getOnline()
    if (!O || typeof O.getDlInfo !== 'function') return false
    const sid = arm(item)
    if (!sid) return false
    try {
      O.getDlInfo(item, (info, err) => {
        if (!D.active || D.sid !== sid) return
        if (err || !info || !info.url) {
          fail(null, 'no_url', err || '这首歌取不到下载地址', false)
          return
        }
        beginState(item, sid, info)
      })
    } catch (e) {
      fail(null, 'ask_failed', '向手机要下载地址失败', false)
    }
    return true
  }

  /** 手机主动推来直链（手机「发送到手表」/兜底重取直链）：直接进入下载，不再向手机发 online_dl */
  function startWithInfo(item, info) {
    if (!item || !info || !info.url) return false
    const sid = arm(item)
    if (!sid) return false
    try {
      beginState(item, sid, info)
    } catch (e) {
      fail(null, 'init', '准备下载失败', true)
      return false
    }
    return true
  }

  function begin(s) {
    currentS = s
    const info = s.info || {}
    const ext = P.normalizeExt(extFromUrl(info.url, info.ext)) || 'mp3'
    s.ext = ext
    s.url = String(info.url)
    s.finalUri = P.musicUri(s.sid, ext)
    s.partUri = s.finalUri + '.part'
    D.state = 'run'
    notify(true)
    pReadText(DL_MARK).then((text) => {
      if (!s.alive) return
      let mark = null
      try { mark = JSON.parse(String(text || '') || '{}') } catch (e) { mark = null }
      const same = !!(mark && mark.sid === s.sid && mark.ext === ext)
      return pGetInfo(s.partUri).then((fi) => {
        if (!s.alive) return
        let existing = same && fi && fi.type !== 'dir' ? Number(fi.length) || 0 : 0
        const knownTotal = same ? Number(mark.total) || 0 : 0
        let stale = !same
        if (knownTotal > 0 && existing > knownTotal) {
          // 盘上的 .part 比服务器报的总长还大：坏文件，删掉从头下
          existing = 0
          stale = true
        }
        s.total = knownTotal
        s.received = existing
        D.total = knownTotal
        D.received = existing
        updatePercent(s)
        const prep = stale
          ? pDelete(s.partUri).then(() => pWriteText(DL_MARK, JSON.stringify({ sid: s.sid, ext: ext, total: knownTotal })))
          : Promise.resolve(true)
        return prep.then(() => {
          if (!s.alive) return
          precheck(s)
        })
      })
    }).catch((e) => {
      if (s.alive) fail(s, 'init', (e && e.message) || '准备下载失败', true)
    })
  }

  /** 开下之前先看空间：至少要留出「预留余量 + 一段」 */
  function precheck(s) {
    pStorage().then((st) => {
      if (!s.alive) return
      const free = st && st.free ? Number(st.free) : 0
      if (free > 0 && free < P.STORAGE_RESERVE + CHUNK) {
        fail(s, 'no_space', '手表剩余空间不足', false)
        return
      }
      pump(s)
    })
  }

  function pump(s) {
    if (!s.alive) return
    if (s.total > 0 && s.received >= s.total) { finalize(s); return }
    // 总长刚知道时再核一次空间（剩余要传的 + 预留余量）
    if (s.total > 0 && !s.spaceOk) {
      pStorage().then((st) => {
        if (!s.alive) return
        s.spaceOk = true
        const free = st && st.free ? Number(st.free) : 0
        const need = Math.max(0, s.total - s.received) + P.STORAGE_RESERVE
        if (free > 0 && free < need) {
          fail(s, 'no_space', '手表剩余空间不足', false)
          return
        }
        pump(s)
      })
      return
    }
    const rng = nextRange(s.received, s.total, CHUNK)
    // 每发一次请求领一个代号：看门狗/亮屏唤起重发后，旧请求迟到的回调直接作废，
    // 免得旧响应写进已经往前走的 .part（或把已经重新开始的下载判死）
    const gen = ++s.gen
    s.lastAt = now()
    fetchBinary(s.url, { Range: rangeHeader(rng.start, rng.end), 'User-Agent': UA, Accept: '*/*' }, REQ_TIMEOUT)
      .then((res) => {
        if (!s.alive || gen !== s.gen) return
        onResponse(s, rng, res)
      })
      .catch((e) => {
        if (!s.alive || gen !== s.gen) return
        onNetError(s, e)
      })
  }

  function onNetError(s, e) {
    if (!s.alive) return
    s.lastAt = now()
    const code = (e && e.code) || 'net'
    if (code === 'no_fetch') {
      fail(s, 'no_fetch', '当前手表无法直接下载', true)
      return
    }
    s.tries = (s.tries || 0) + 1
    if (s.tries > MAX_RETRY) {
      fail(s, code === 'timeout' ? 'timeout' : 'network', code === 'timeout' ? '下载超时' : '网络错误', true)
      return
    }
    const wait = 400 * s.tries
    setT(() => { if (s.alive) pump(s) }, wait)
  }

  /** res = { code, headers, bytes: Uint8Array|null }（fetchBinary 的产物） */
  function onResponse(s, rng, res) {
    if (!s.alive) return
    const code = Number(res && res.code) || 0
    const bytes0 = (res && res.bytes) || null
    const headers = (res && res.headers) || {}
    if (code === 206) {
      const cr = parseContentRange(headerGet(headers, 'content-range'))
      if (!cr) { fail(s, 'bad_range', '下载数据异常，请重试', true); return }
      if (cr.total > 0) s.total = cr.total
      if (cr.start !== rng.start) {
        // 服务器没按我们要的起点给（除了「从头开始」且本地也是从头的情况）都不认，避免写空洞
        if (!(cr.start === 0 && s.received === 0)) {
          fail(s, 'bad_range', '下载数据异常，请重试', true)
          return
        }
      }
      if (!bytes0) { fail(s, 'bad_body', '下载数据为空', true); return }
      const last = Math.min(cr.end, s.total > 0 ? s.total - 1 : cr.end)
      const expect = last - cr.start + 1
      const take = Math.min(bytes0.length, expect)
      if (take <= 0) { fail(s, 'bad_body', '下载数据为空', true); return }
      const buf = exactCopy(take === bytes0.length ? bytes0 : bytes0.slice(0, take))
      s.tries = 0
      writeChunk(s, buf, cr.start)
      return
    }
    if (code === 200) {
      // 服务器忽略 Range，把整首塞回来了：整包会先全部进 JS 内存（手表内存很紧），
      // 只接受很小的整包（MAX_WHOLE_BYTES），大文件直接回落，不拿闪退冒险
      if (!bytes0 || !bytes0.length) { fail(s, 'bad_body', '下载数据为空', true); return }
      if (bytes0.length > MAX_WHOLE_BYTES) {
        fail(s, 'too_large_whole', '歌曲文件较大，暂时无法下载', true)
        return
      }
      writeWhole(s, bytes0)
      return
    }
    fail(s, 'http_' + (code || 0), code ? '下载失败，请稍后重试' : '下载地址没有响应，请检查网络', true)
  }

  /** 206 正常分段：写到 part 的 pos 处 */
  function writeChunk(s, buf, pos) {
    pWriteAt(s.partUri, buf, pos).then((ok) => {
      if (!s.alive) return
      if (!ok) { fail(s, 'write_failed', '写入失败（存储可能已满）', false); return }
      const endPos = pos + buf.length
      if (endPos > s.received) s.received = endPos
      s.tries = 0
      D.received = s.received
      if (s.total > 0) D.total = s.total
      updatePercent(s)
      afterWrite(s)
    })
  }

  /** 200 整包：先删旧 .part，再按 128KB 分段覆盖写 */
  function writeWhole(s, bytes0) {
    const len = bytes0.length
    s.total = len
    s.received = 0
    s.spaceOk = true
    D.total = len
    D.received = 0
    const check = (() => {
      const need = len + P.STORAGE_RESERVE
      return pStorage().then((st) => {
        const free = st && st.free ? Number(st.free) : 0
        return !(free > 0 && free < need)
      })
    })()
    check.then((spaceOk) => {
      if (!s.alive) return
      if (!spaceOk) { fail(s, 'no_space', '手表剩余空间不足', false); return }
      pDelete(s.partUri).then(() => {
        if (!s.alive) return
        let off = 0
        const step = () => {
          if (!s.alive) return
          if (off >= len) {
            s.received = len
            D.received = len
            updatePercent(s)
            finalize(s)
            return
          }
          const end = Math.min(len, off + CHUNK)
          const piece = exactCopy(bytes0.slice(off, end))
          pWriteAt(s.partUri, piece, off).then((ok) => {
            if (!s.alive) return
            if (!ok) { fail(s, 'write_failed', '写入失败（存储可能已满）', false); return }
            off = end
            s.received = off
            D.received = off
            s.lastAt = now()
            updatePercent(s)
            notify()
            setT(step, 0)
          })
        }
        step()
      })
    })
  }

  /** 写完一段之后：让出事件循环 → 记标记 → 报进度 → 继续下一段 */
  function afterWrite(s) {
    setT(() => {
      if (!s.alive) return
      s.chunks = (s.chunks || 0) + 1
      if (s.chunks % 4 === 0) runGC()
      if (s.total > 0 && s.markedTotal !== s.total) {
        s.markedTotal = s.total
        pWriteText(DL_MARK, JSON.stringify({ sid: s.sid, ext: s.ext, total: s.total }))
      }
      notify()
      pump(s)
    }, 0)
  }

  /** 下载完成：核对长度 → move 成正式文件 → 存封面/歌词 → 登记进歌库 */
  function finalize(s) {
    if (!s.alive) return
    s.alive = false
    stopWatch()
    pGetInfo(s.partUri).then((fi) => {
      const size = fi && fi.type !== 'dir' ? Number(fi.length) || 0 : 0
      if (!isComplete(size, s.total) || (s.total > 0 && size !== s.total)) {
        s.alive = true
        fail(s, 'verify', '下载数据不完整', true)
        return
      }
      return pDelete(s.finalUri)
        .then(() => pMove(s.partUri, s.finalUri))
        .then((ok) => {
          if (ok) return true
          // 少数固件 move 不好使：复制 + 删源
          return pCopy(s.partUri, s.finalUri).then((ok2) => (ok2 ? pDelete(s.partUri) : false))
        })
        .then((ok) => {
          if (!ok) { s.alive = true; fail(s, 'move_failed', '保存下载文件失败', false); return }
          return saveAssets(s).then((assets) => {
            pDelete(DL_MARK)
            const entry = {
              id: s.sid,
              name: s.name,
              singer: s.singer,
              source: String((s.item && s.item.source) || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8),
              ext: s.ext,
              size: size,
              uri: s.finalUri,
              addedAt: now(),
              hasCover: !!assets.hasCover,
              hasLyric: !!assets.hasLyric,
              hasBg: !!assets.hasBg
            }
            if (currentS === s) currentS = null
            D.state = 'done'
            D.received = size
            D.total = size
            D.percent = 100
            D.err = ''
            D.canFallback = false
            D.at = now()
            D.active = false
            try {
              register(entry, () => { notify(true) })
            } catch (e) {}
            notify(true)
          })
        })
    }).catch(() => {
      s.alive = true
      fail(s, 'verify', '下载数据不完整', true)
    })
  }

  /**
   * 封面 / 歌词：失败不影响歌曲本身（和旧通道「附属文件有没有都能听」一致）。
   * 下载直链是「拿到 URL 立刻回包」，封面地址/歌词随后以 online_dl_meta 补帧到达，
   * 收尾时从 online 模块把那帧补进来（online_dl_res 里已经带了就不覆盖）。
   * 注意：这里不再把封面原图直接写进 <sid>-bg.jpg 当背景 —— pBg 没有模糊滤镜，
   * 原图当背景会清晰过亮、还吃内存；模糊背景只认手机端烘好的 online_bg 小图。
   */
  function saveAssets(s) {
    const info = Object.assign({}, s.info || {})
    try {
      const O = getOnline()
      if (O && typeof O.getDlAssets === 'function') {
        const late = O.getDlAssets(s.sid)
        if (late) {
          if (late.picUrl && !info.picUrl) info.picUrl = String(late.picUrl)
          if (late.lyric && !info.lyric) info.lyric = String(late.lyric)
        }
      }
    } catch (e) {}
    const out = { hasCover: false, hasLyric: false, hasBg: false }
    const lyric = String(info.lyric || '')
    const pic = String(info.picUrl || '')
    let chain = Promise.resolve()
    if (lyric) {
      chain = chain.then(() => pWriteText(P.lyricUri(s.sid), lyric).then((ok) => { if (ok) out.hasLyric = true }))
    }
    if (/^https?:\/\//i.test(pic)) {
      chain = chain.then(() => fetchAsset(pic).then((bytes) => {
        if (!bytes || !bytes.length) return false
        return pWriteBuf(P.coverUri(s.sid), exactCopy(bytes))
      }).then((ok) => {
        // 封面写成了才算有封面；「以前已经写过的封面」在上面删旧条目的流程里不会被删，不必据此标记
        if (ok) out.hasCover = true
      }))
    }
    return chain.then(() => pAccess(P.bgUri(s.sid)))
      .then((hasBg) => { out.hasBg = !!hasBg; return out }, () => out)
  }

  function fetchAsset(url) {
    return fetchBinary(url, { 'User-Agent': UA, Accept: 'image/*,*/*' }, ASSET_TIMEOUT).then((res) => {
      const code = Number(res && res.code) || 0
      if (code !== 200 && code !== 206) return null
      const b = res && res.bytes
      if (!b || b.length < 200 || b.length > MAX_ASSET_BYTES) return null
      // 只认图片 magic（JPEG / PNG / WebP），防止拿到的是错误页
      const h0 = b[0]
      const h1 = b[1]
      const h2 = b[2]
      const jpg = h0 === 0xff && h1 === 0xd8
      const png = h0 === 0x89 && h1 === 0x50 && h2 === 0x4e
      const webp = b.length > 12 && h0 === 0x52 && h1 === 0x49 && h2 === 0x46
      if (!jpg && !png && !webp) return null
      return b
    }).catch(() => null)
  }

  function cancel() {
    if (!D.active) return
    stopWatch()
    D.active = false
    if (currentS) currentS.alive = false
    currentS = null
    D.state = 'idle'
    D.err = ''
    D.at = now()
    notify(true)
  }

  /**
   * 亮屏/回到前台时叫醒下载：把当前这一段作废重发一次（旧请求很可能随息屏被系统掐了），
   * 盘上已落的部分不动，接着从 s.received 继续。下载没在跑时什么也不做。
   */
  function kick() {
    if (!D.active || D.state !== 'run' || !currentS || !currentS.alive) return false
    const s = currentS
    s.tries = 0
    s.lastAt = now()
    startWatch()
    pump(s)
    return true
  }

  return {
    start,
    startWithInfo,
    cancel,
    kick,
    getState: snapshot,
    subscribe,
    init() {}
  }
}

/**
 * 生产实例挂在 globalThis.__lxDl：Vela 把不同页面打成独立 bundle，
 * 模块级变量不共享；挂全局能保证所有页面用的是同一个下载器、同一份状态。
 * （createDownloader(自定义 deps) 仍给每个测试/调用方独立实例，不受影响。）
 */
function sharedDirect() {
  try {
    if (root.__lxDl) return root.__lxDl
    root.__lxDl = createDownloader({})
    return root.__lxDl
  } catch (e) {
    return createDownloader({})
  }
}

export const direct = sharedDirect()
/** 默认导出就是生产实例：页面里 `import direct from '../../utils/dl.js'` 拿到它 */
export default direct