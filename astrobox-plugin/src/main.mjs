/**
 * LX Music 伴侣 · AstroBox 插件后端（API Level 5 / Wasm 组件）
 *
 * 手表快应用（com.tddgd.velalxmusic）在连接 AstroBox 时，把 online_* 消息经
 * Interconnect 发给本插件；插件用 WASI HTTP 搜歌/取直链/取封面歌词，再把结果
 * 按手机端相同的协议回传给手表。手表端无需任何修改。
 */
import { getConnectedDeviceList } from 'astrobox:psys-host-v4/device'
import { registerInterconnectRecv } from 'astrobox:psys-web-v5/register'
import { sendQaicMessage } from 'astrobox:psys-host-v4/interconnect'
import { emit } from 'astrobox:psys-web-v5/host'
import { setTimeout as hostSetTimeout } from 'astrobox:psys-host-v4/timer'
import { SOURCES, SOURCE_NAMES, extOf, getMeta, getPlayUrl, searchSongs, sidOf, truncateUtf8 } from './sources.mjs'
import { makeBlurBg } from './bg.mjs'

const PKG = 'com.tddgd.velalxmusic'
const APP_ID = 'lx-watch'
const VERSION = '0.0.6'
const SEARCH_PAGE = 20
const CACHE_MAX = 400
const SEARCH_CACHE_TTL = 5 * 60 * 1000

let sourcePref = 'all'
let watchEnabled = false
const registered = new Set()
const songCache = new Map()
const cacheById = new Map()
const searchCache = new Map()
const logs = []

function addLog(text, kind = 'info') {
  logs.unshift({ at: Date.now(), kind, text: String(text) })
  if (logs.length > 40) logs.length = 40
  emitState()
}

function recordSong(it) {
  if (!it || !it.id) return
  const sid = it.sid || sidOf(it.source, it.id)
  const full = { ...it, sid }
  songCache.delete(sid)
  songCache.set(sid, full)
  cacheById.delete(String(full.id))
  cacheById.set(String(full.id), sid)
  while (songCache.size > CACHE_MAX) {
    const oldest = songCache.keys().next().value
    if (oldest == null) break
    songCache.delete(oldest)
  }
}

function findSong(msg) {
  const sid = msg?.sid != null ? String(msg.sid) : ''
  if (sid && songCache.has(sid)) return songCache.get(sid)
  const id = msg?.id != null ? String(msg.id) : ''
  if (id) {
    const mapped = cacheById.get(id)
    if (mapped && songCache.has(mapped)) return songCache.get(mapped)
    if (songCache.has(id)) return songCache.get(id)
  }
  return undefined
}

let cachedDevices = []
let watchLib = { at: 0, total: 0, items: [] }
let watchLibReqId = 0

// 注意：getConnectedDeviceList 会触发宿主 "device" 权限请求并无限等待前端响应，
// 在插件页刷新/搜索路径上调用会卡死整个后端事件循环，所以只缓存结果，不主动调用。
function deviceList() {
  return Array.isArray(cachedDevices) ? cachedDevices : []
}

async function registerAddr(addr) {
  const key = addr == null ? '' : String(addr)
  if (registered.has(key)) return true
  try {
    await registerInterconnectRecv(key, PKG)
    registered.add(key)
    addLog('已开始接收手表「LX Music 伴侣」发来的消息')
    return true
  } catch (e) {
    addLog(`连接手表失败：${e?.message || e}`, 'warn')
    return false
  }
}

function refreshDevices(announce = false) {
  // 不再自动调用权限接口；同时没有已登记监听时也不主动注册，避免未连接手表时
  // 卡在宿主权限请求上（搜索/状态刷新必须保持无权限依赖）。
  const list = deviceList()
  if (announce) addLog(`当前已连接手表：${list.length} 台`)
  return list
}

async function enableWatch() {
  // 仅在用户明确点击时申请权限并启用监听
  watchEnabled = true
  try {
    const list = await getConnectedDeviceList()
    cachedDevices = Array.isArray(list) ? list : []
    addLog(`发现 ${cachedDevices.length} 台已连接的手表`)
  } catch (e) {
    addLog(`读取已连接手表失败：${e?.message || e}`, 'warn')
  }
  await registerAddr('')
  for (const d of cachedDevices) await registerAddr(d.addr)
  addLog(`已刷新手表连接（${cachedDevices.length} 台）`)
  return status()
}

function emitState() {
  try {
    const r = emit('lx.state', JSON.stringify(status()))
    if (r && typeof r.then === 'function') r.catch(() => {})
  } catch {}
}

function status() {
  const devs = deviceList().map((d) => ({ addr: d.addr, name: d.name || d.addr }))
  return {
    ok: true,
    version: VERSION,
    source: sourcePref,
    sources: SOURCES,
    devices: devs,
    registered: [...registered],
    watchEnabled,
    watchLibAt: watchLib.at,
    watchLibTotal: watchLib.total,
    logs: logs.slice(0, 20),
  }
}

function send(addr, obj) {
  if (!addr) return false
  const text = JSON.stringify({ app: APP_ID, v: 1, ...obj })
  try {
    const r = sendQaicMessage(addr, PKG, text)
    if (r && typeof r.then === 'function') r.catch((e) => addLog(`发送失败：${e?.message || e}`, 'warn'))
    return true
  } catch (e) {
    addLog(`发送失败：${e?.message || e}`, 'warn')
    return false
  }
}

function echoIds(msg) {
  const out = {}
  if (msg?.id != null && msg.id !== '') out.id = msg.id
  if (msg?.sid != null && msg.sid !== '') out.sid = msg.sid
  if (msg?.reqId != null && msg.reqId !== '') out.reqId = msg.reqId
  return out
}

/* ---------------- 手表协议处理 ---------------- */

async function searchFor(q, source, page) {
  const key = `${source}|${q}`
  let entry = searchCache.get(key)
  if (entry && Date.now() - entry.at > SEARCH_CACHE_TTL) {
    searchCache.delete(key)
    entry = null
  }
  if (!entry) {
    const r = await searchSongs(q, source)
    entry = { at: Date.now(), items: r.items, err: r.err }
    for (const it of r.items) recordSong(it)
    searchCache.set(key, entry)
    while (searchCache.size > 6) {
      const oldest = searchCache.keys().next().value
      if (oldest == null) break
      searchCache.delete(oldest)
    }
  }
  const start = Math.max(0, (page - 1) * SEARCH_PAGE)
  return {
    items: entry.items.slice(start, start + SEARCH_PAGE),
    hasMore: entry.items.length > start + SEARCH_PAGE,
    err: entry.err,
  }
}

async function handleSearch(addr, msg) {
  const q = String(msg.q ?? '').trim()
  const page = Math.max(1, Number(msg.page) || 1)
  const src = String(msg.source || 'all')
  const source = src === 'all' ? (sourcePref === 'all' ? 'all' : sourcePref) : src
  const echo = echoIds(msg)
  if (!q) {
    send(addr, { type: 'online_search_res', q, page, ...echo, items: [], err: '没有关键字' })
    return
  }
  try {
    const r = await searchFor(q, source, page)
    const payload = { type: 'online_search_res', q, page, ...echo, items: r.items, hasMore: r.hasMore }
    if (!r.items.length && page === 1 && r.err) payload.err = r.err
    if (payload.err) payload.err = String(payload.err).startsWith('搜索失败') ? payload.err : `搜索失败：${payload.err}`
    send(addr, payload)
    addLog(`搜索「${q}」→ ${r.items.length} 首${r.err ? `（${r.err}）` : ''}`)
  } catch (e) {
    send(addr, { type: 'online_search_res', q, page, ...echo, items: [], err: `搜索失败：${e?.message || e}` })
  }
}

async function pushStreamMeta(addr, info, sid, kind) {
  try {
    const meta = await getMeta(info)
    const picUrl = meta.picUrl && /^https?:\/\//i.test(meta.picUrl) ? meta.picUrl : ''
    const lyric = meta.lyric ? truncateUtf8(meta.lyric, 8000) : ''
    if (picUrl || lyric) {
      send(addr, { type: kind, ...(kind === 'online_meta' ? { id: info.id } : { id: info.id }), sid, picUrl, lyric })
    }
    // 单独一帧发模糊背景（与手机端 online_bg 协议一致），失败不影响播放/下载
    if (picUrl) {
      const bg = await makeBlurBg(picUrl)
      if (bg) send(addr, { type: 'online_bg', sid, data: bg })
    }
  } catch (e) {
    addLog(`获取封面/歌词失败：${e?.message || e}`, 'warn')
  }
}

async function resolveForWatch(addr, msg, kind) {
  const echo = echoIds(msg)
  const info = findSong(msg)
  const resType = kind === 'online_url' ? 'online_url_res' : 'online_dl_res'
  if (!info) {
    send(addr, { type: resType, ...echo, url: '', err: '歌曲信息已过期，请重新搜索一下' })
    return
  }
  const sid = String(msg.sid || info.sid || sidOf(info.source, info.id))
  try {
    const url = await getPlayUrl(info)
    if (!url) {
      send(addr, { type: resType, id: msg.id ?? info.id, sid, url: '', err: '这首歌暂时取不到播放地址（可能受版权限制），换一首试试' })
      addLog(`没能找到《${info.name}》的播放地址（${info.singer}）`, 'warn')
      return
    }
    const ext = extOf(url)
    send(addr, { type: resType, ...(kind === 'online_dl' ? { id: msg.id ?? info.id } : echo), sid, url, ext })
    addLog(`已把《${info.name}》的${kind === 'online_url' ? '播放' : '下载'}地址发给手表`)
    await pushStreamMeta(addr, info, sid, kind === 'online_url' ? 'online_meta' : 'online_dl_meta')
  } catch (e) {
    send(addr, { type: resType, ...echo, url: '', err: `取播放地址失败：${e?.message || e}` })
  }
}

async function handleSend(addr, msg) {
  const echo = echoIds(msg)
  const info = findSong(msg)
  if (!info) {
    send(addr, { type: 'online_send_res', ...echo, ok: false, err: '歌曲信息已过期，请重新搜索一下' })
    return
  }
  const sid = String(msg.sid || info.sid || sidOf(info.source, info.id))
  send(addr, { type: 'online_send_res', id: msg.id ?? info.id, sid, ok: true, accepted: true })
  try {
    const url = await getPlayUrl(info)
    if (!url) {
      send(addr, { type: 'online_send_res', id: msg.id ?? info.id, sid, ok: false, final: true, err: '取不到下载地址' })
      return
    }
    const pushId = `p${Date.now().toString(36)}`
    send(addr, {
      type: 'online_dl_push',
      pushId,
      id: info.id,
      sid,
      source: info.source,
      name: info.name,
      singer: info.singer,
      url,
      ext: extOf(url),
    })
    send(addr, { type: 'online_send_res', id: msg.id ?? info.id, sid, ok: true, final: true })
    addLog(`已把《${info.name}》发送到手表`)
    await pushStreamMeta(addr, info, sid, 'online_dl_meta')
  } catch (e) {
    send(addr, { type: 'online_send_res', id: msg.id ?? info.id, sid, ok: false, final: true, err: `取下载地址失败：${e?.message || e}` })
  }
}

async function handleWatchMessage(addr, msg) {
  if (!msg || typeof msg !== 'object') return
  if (msg.app && msg.app !== APP_ID) return
  const type = String(msg.type || '')
  if (!type.startsWith('online_')) return
  switch (type) {
    case 'online_ping':
      send(addr, { type: 'online_pong' })
      break
    case 'online_search':
      await handleSearch(addr, msg)
      break
    case 'online_love':
      send(addr, {
        type: 'online_love_res',
        items: [],
        total: 0,
        err: 'AstroBox 插件暂不支持同步「我喜欢」，请用手机端 LX Music 伴侣 APK',
      })
      break
    case 'online_url':
    case 'online_dl':
      await resolveForWatch(addr, msg, type)
      break
    case 'online_send':
      await handleSend(addr, msg)
      break
    case 'online_asset_req':
      send(addr, {
        type: 'online_asset_res',
        ok: false,
        count: 0,
        msg: 'AstroBox 插件暂不支持给手表本地歌曲补传封面/歌词',
      })
      break
    case 'online_dl_push_ack':
      break
    case 'online_lib_res': {
      const raw = Array.isArray(msg.items) ? msg.items : []
      const items = raw.slice(0, 200).map((it) => ({
        sid: String(it.sid || it.id || ''),
        name: String(it.name || ''),
        singer: String(it.singer || ''),
        source: String(it.source || ''),
        ext: String(it.ext || ''),
      })).filter((it) => it.sid)
      const total = Number(msg.total)
      watchLib = { at: Date.now(), total: Number.isFinite(total) && total >= items.length ? total : items.length, items }
      addLog(`读取到手表已有歌曲：${watchLib.total} 首`)
      emitState()
      break
    }
    default:
      break
  }
}

function requestWatchLib() {
  const targets = deviceList().map((d) => d.addr).filter(Boolean)
  if (!targets.length) return 0
  watchLibReqId = (watchLibReqId + 1) % 1000000 || 1
  let sent = 0
  for (const addr of targets) {
    if (send(addr, { type: 'online_lib_req', reqId: watchLibReqId })) sent++
  }
  if (sent) addLog(`正在读取手表里的歌曲（${sent} 台手表）`)
  return sent
}

/* ---------------- Web 界面接口 ---------------- */

async function webRequest(method, payload) {
  switch (method) {
    case 'status':
    case 'refresh': {
      refreshDevices(false)
      return status()
    }
    case 'enableWatch': {
      const st = await enableWatch()
      requestWatchLib()
      return status()
    }
    case 'readWatch': {
      const sent = requestWatchLib()
      if (!sent) throw new Error('没有检测到已连接的手表：请先点击「刷新手表连接」并连接手表')
      return { ...status(), requested: true, sent }
    }
    case 'watchLibrary': {
      return { ok: true, at: watchLib.at, total: watchLib.total, items: watchLib.items }
    }
    case 'setConfig': {
      const next = String(payload?.source || 'all')
      if (!['all', ...SOURCES].includes(next)) throw new Error(`不支持的歌曲来源：${next}`)
      sourcePref = next
      addLog(`歌曲来源已切换为：${sourcePref === 'all' ? '全部来源' : (SOURCE_NAMES[sourcePref] || sourcePref)}`)
      return status()
    }
    case 'search': {
      const q = String(payload?.q || '').trim()
      if (!q) throw new Error('请输入歌名或歌手')
      const src = payload?.source && payload.source !== 'all' ? String(payload.source) : sourcePref
      addLog(`开始搜索「${q}」（来源：${src === 'all' ? '全部来源' : (SOURCE_NAMES[src] || src)}）`)
      const r = await searchSongs(q, src)
      for (const it of r.items) recordSong(it)
      addLog(r.items.length ? `搜索「${q}」→ ${r.items.length} 首` : `搜索「${q}」无结果：${r.err || '空'}`, r.items.length ? 'info' : 'warn')
      return { ok: true, q, source: src, items: r.items.slice(0, 20), total: r.items.length, err: r.err || '' }
    }
    case 'sendToWatch': {
      const sidIn = String(payload?.sid || '')
      const info = findSong(payload) || (sidIn ? songCache.get(sidIn) : undefined)
      if (!info) throw new Error('歌曲已过期，请重新搜索一下')
      const targets = deviceList().map((d) => d.addr).filter(Boolean)
      if (!targets.length) {
        throw new Error('没有检测到已连接的手表：请先在插件页点击「刷新手表连接」并连接手表')
      }
      const sid = String(info.sid || sidOf(info.source, info.id))
      const hit = watchLib.items.find((x) => x.sid === sid || x.name === info.name && x.singer === info.singer)
      if (hit) {
        addLog(`手表已有《${info.name}》，跳过重复下载`)
        return { ok: true, exists: true, skipped: true, sid, name: info.name, singer: info.singer }
      }
      const baseMeta = { picUrl: info.picUrl || '', lyric: '' }
      // 封面/歌词最多等 4.5s（酷我歌词接口单独就要约 2s）；直链先推给手表起下载，
      // 元数据好了再单独发一帧 online_dl_meta（手表 dl.js 收尾时会合并落盘）。
      const metaP = Promise.race([
        getMeta(info).catch(() => baseMeta),
        new Promise((resolve) => setTimeout(() => resolve(baseMeta), 4500)),
      ])
      const url = await getPlayUrl(info)
      if (!url) throw new Error('取不到播放地址（可能受版权限制），换一首试试')
      const pushId = `p${Date.now().toString(36)}`
      const msg = {
        type: 'online_dl_push',
        pushId,
        id: info.id,
        sid,
        source: info.source,
        name: info.name,
        singer: info.singer,
        url,
        ext: extOf(url),
        picUrl: info.picUrl || '',
        lyric: '',
      }
      let sent = 0
      for (const addr of targets) {
        if (send(addr, msg)) sent++
      }
      if (!sent) throw new Error('发送到手表失败，请检查手表是否已连接')
      let meta = baseMeta
      try {
        const m = await metaP
        if (m) meta = m
      } catch {}
      const lyric = meta.lyric ? truncateUtf8(meta.lyric, 8000) : ''
      const picUrl = meta.picUrl && /^https?:\/\//i.test(meta.picUrl) ? meta.picUrl : ''
      if (lyric || picUrl) {
        for (const addr of targets) {
          send(addr, { type: 'online_dl_meta', id: info.id, sid, picUrl, lyric })
        }
      }
      addLog(`已发送《${info.name}》到手表（${info.singer}）${lyric ? '，含歌词' : '，暂无歌词'}`)
      return { ok: true, sent, pushId, sid, name: info.name, singer: info.singer, hasLyric: !!lyric }
    }
    case 'resolve': {
      const sid = String(payload?.sid || '')
      const info = findSong(payload) || (sid ? songCache.get(sid) : undefined)
      if (!info) throw new Error('歌曲已过期，请重新搜索')
      const url = await getPlayUrl(info)
      const meta = url ? await getMeta(info) : { picUrl: info.picUrl || '', lyric: '' }
      return {
        ok: !!url,
        sid: info.sid,
        url: url || '',
        ext: extOf(url || ''),
        picUrl: meta.picUrl || '',
        lyric: meta.lyric || '',
        err: url ? '' : '取不到播放地址（可能受版权限制）',
      }
    }
    case 'clearLogs': {
      logs.length = 0
      emitState()
      return status()
    }
    default:
      throw new Error(`未知操作：${method}`)
  }
}

/* ---------------- 生命周期 ---------------- */

export const backend = {
  async onLoad() {
    // 安装阶段不能直接调设备/权限接口（会阻塞 onLoad 导致安装失败）；
    // 用宿主 timer 在安装结束后 2 秒触发一次通配监听注册（timer 接口无需权限，不阻塞加载）。
    console.log('LX Music 伴侣插件已加载（搜索就绪）')
  },

  async onEvent(kind, payload) {
    const k = String(kind || '')
    if (k === 'interconnect-message' || k === 'interconnectMessage') {
      let evt = null
      try { evt = typeof payload === 'string' ? JSON.parse(payload) : payload } catch { return }
      if (!evt || typeof evt !== 'object') return
      const addr = String(evt.addr || evt.deviceAddr || '')
      const pkg = String(evt.pkgName || evt.packageName || '')
      if (pkg && pkg !== PKG) return
      if (addr && !registered.has('')) await registerAddr(addr)
      const raw = evt.payloadText ?? evt.text ?? evt.payload ?? evt.data ?? ''
      if (!raw) return
      let msg = null
      try { msg = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return }
      addLog('收到手表发来的消息')
      await handleWatchMessage(addr, msg)
      return
    }
    if (k === 'timer') {
      if (String(payload || '').includes('register')) {
        await registerAddr('')
      }
      return
    }
    if (k === 'device-action' && watchEnabled) {
      try {
        const list = await getConnectedDeviceList()
        cachedDevices = Array.isArray(list) ? list : []
        for (const d of cachedDevices) await registerAddr(d.addr)
        addLog(`手表连接变化：当前 ${cachedDevices.length} 台`)
      } catch (e) {
        addLog(`刷新手表连接失败：${e?.message || e}`, 'warn')
      }
    } else if (k === 'plugin-message') {
      refreshDevices(true)
    }
  },

  async onWebRequest(method, payload) {
    let body = {}
    if (typeof payload === 'string' && payload.trim()) {
      try { body = JSON.parse(payload) } catch { body = {} }
    } else if (payload && typeof payload === 'object') {
      body = payload
    }
    try {
      const result = await webRequest(String(method || ''), body)
      return JSON.stringify(result)
    } catch (e) {
      throw new Error(String(e?.message || e || 'plugin error'))
    }
  },
}