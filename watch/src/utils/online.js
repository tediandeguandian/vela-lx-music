/**
 * 手机端收藏（我喜欢）/ 实时播放 / 下载到手表（经手机中转）。
 *
 * 设计前提：手表端不内置任何音乐源（洛雪的音源脚本跑不了），
 * 所以搜歌/取直链/下载都由手机端完成，手表只负责界面 + 播放 + 让手机把歌推下来。
 *
 * 协议（app 固定 'lx-watch'，与歌单同步同一通道，靠 type 区分）：
 *   手表 → 手机  { type:'online_love' }                      要手机端「我的收藏」
 *   手机 → 手表  { type:'online_love_res', items:[{id,name,singer,source,interval,sid}], total }
 *   手表 → 手机  { type:'online_url', id, sid, source }      取实时播放直链
 *   手机 → 手表  { type:'online_url_res', id, sid, url, ext }  直链（url 为空 = 取不到）
 *   手机 → 手表  { type:'online_meta', id, sid, picUrl, lyric }  实时播放的封面地址/截断歌词（直链回包后补发）
 *   手机 → 手表  { type:'online_send', id, sid, source }     让手机重新取直链推给手表（兜底通道）
 *   手机 → 手表  { type:'online_send_res', id, sid, ok, accepted } 手机先回「已受理」，处理完再回 final 帧
 *   手表 → 手机  { type:'online_dl', id, sid, source }       路线 A：只要下载直链，音频由手表自己 fetch
 *   手机 → 手表  { type:'online_dl_res', id, sid, url, ext, err }  只带下载直链（拿到 URL 立刻回，不等封面/歌词）
 *   手机 → 手表  { type:'online_dl_meta', id, sid, picUrl, lyric }  下载直链回包之后补发的封面地址/歌词
 *   手表 → 手机  { type:'online_search', q, page, source, reqId }  搜索（reqId 单调递增，用来丢弃迟到/重复回包）
 *   手机 → 手表  { type:'online_search_res', q, page, reqId, items, hasMore, err }
 *   手机 → 手表  { type:'online_search_patch', q, items }     先到先出后，慢音源后到的结果增量补发（按 sid 去重拼接）
 *   手机 → 手表  { type:'online_bg', sid, data }            模糊背景（base64 JPEG，约 2–4KB）：落盘成 <sid>-bg.jpg
 *   手机 → 手表  { type:'online_lib_req', reqId }           读取手表已有歌曲（插件页查询本地歌库）
 *   手表 → 手机  { type:'online_lib_res', reqId, items:[{sid,name,singer,source,ext}], total }
 *
 * 查找键：有 sid（手机端发送通道里的落盘 id = hash(source_id)）就用 sid，没有才退回 id。
 * 不同音源的纯数字 id 会撞车，只用 id 会串歌（点 A 源播成 B 源）或回调互相覆盖。
 *
 * 状态挂在 globalThis.__lxOnline：Vela 会把 app.ux 和每个页面分别打成独立 bundle，
 * 模块变量不共享；挂全局 + init() 只订阅一次，避免多 bundle 时每条回包被处理两遍。
 */
import { sendRaw, onRaw, getState as getWatchState } from './receiver.js'

const APP_ID = 'lx-watch'
const VERSION = 1
const REQ_TIMEOUT = 12000
/** 要下载直链放宽一点：手机端 getMusicUrl 要跑音源脚本再发请求 */
const DL_TIMEOUT = 30000
/** 兜底通道 online_send：手机要先取直链（最多约 8s）再拉起手表等 ack（最长 11s），等 20s 对齐 */
const SEND_TIMEOUT = 20000

const root =
  typeof globalThis !== 'undefined'
    ? globalThis
    : typeof global !== 'undefined'
      ? global
      : {}

const S =
  root.__lxOnline ||
  (root.__lxOnline = {
    inited: false,
    love: [],
    loveTotal: 0,
    loveBusy: false,
    loveErr: '',
    loveAt: 0,
    playingId: '',
    pushingId: '',
    /** 旧版手机回包只带 id 时用来匹配 pushingId 的原始 id */
    pushRawId: '',
    /** 最近一次兜底请求的序号：旧请求的补发/超时不能清掉新请求的状态 */
    pushSeq: 0,
    status: '',
    unsub: null,
    listeners: [],
    /** key（sid，缺省用 id）→ waiter(url, err, meta) */
    urls: {},
    /** id → key 的兼容索引（旧版手机回包只带 id 时也能找回 waiter） */
    urlById: {},
    /** 最近一次实时播放的封面/歌词（内存里留着给页面显示，不落盘） */
    meta: null,
    /** 最近一次手机补发的模糊背景（base64 JPEG），页面拿去落盘 */
    bg: null,
    /** 路线 A：等下载直链的回调，按 key（sid，缺省用 id）存一个 */
    dlWaiters: {},
    dlById: {},
    /** 直连下载的封面/歌词补帧（online_dl_meta）：key 是 sid，dl.js 收尾时来取 */
    dlAssets: {},
    /** 手机主动推送的直链下载任务：只留最近一次，页面按 at 认出新任务 */
    dlPush: null,
    dlPushAt: 0,
    dlPushSeen: '',
    /** 搜索：最近一次关键字 / 页码 / 结果（只在内存，不落盘） */
    searchQ: '',
    searchPage: 1,
    searchItems: [],
    searchHasMore: false,
    searchBusy: false,
    searchErr: '',
    searchAt: 0,
    searchAppend: false,
    /** 本次搜索已因超时重发过几次（手机 JS 被系统挂起/消息丢了时自动补发一次） */
    searchTries: 0,
    /** 当前在途的搜索请求 { reqId, page, q, append }：只认这一份的回包 */
    searchPending: null,
    searchReqId: 0,
    searchSource: 'all',
    /** 补传封面歌词状态 */
    assetBusy: false,
    assetMsg: '',
    assetOk: false,
    assetAt: 0,
    timers: {}
  })

/** 手机端每页搜索条数（watchOnline.ts SEARCH_LIMIT），用来判断还有没有下一页 */
const SEARCH_PAGE = 20

/** 搜索状态时间戳：单调递增（同一毫秒内连续两次变化也能让页面察觉） */
function searchStamp() {
  S.searchAt = Math.max(Date.now(), (S.searchAt || 0) + 1)
  return S.searchAt
}

/** 查找键：有 sid 用 sid，没有才退回 id */
function keyOf(item) {
  if (!item) return ''
  const sid = item.sid != null ? String(item.sid) : ''
  if (sid) return sid
  return item.id != null ? String(item.id) : ''
}

/** 回包匹配 waiter：优先 sid，其次 id；旧版手机回包只带 id 时靠 id→key 索引兜底 */
function waiterKey(map, msg, byId) {
  const sid = msg && msg.sid != null ? String(msg.sid) : ''
  if (sid && map[sid] !== undefined) return sid
  const id = msg && msg.id != null ? String(msg.id) : ''
  if (id && map[id] !== undefined) return id
  if (id && byId && byId[id] !== undefined && map[byId[id]] !== undefined) return byId[id]
  return ''
}

/** 搜索结果去重拼接：按 sid（没有 sid 时用 source_id）判重 */
function appendUnique(base, items) {
  const out = Array.isArray(base) ? base.slice() : []
  const seen = {}
  for (let i = 0; i < out.length; i++) {
    const it = out[i]
    if (!it) continue
    seen[String(it.sid || (String(it.source || '') + '_' + String(it.id || '')))] = 1
  }
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (!it) continue
    const k = String(it.sid || (String(it.source || '') + '_' + String(it.id || '')))
    if (seen[k]) continue
    seen[k] = 1
    out.push(it)
  }
  return out
}

function notify() {
  const list = S.listeners.slice()
  for (let i = 0; i < list.length; i++) {
    try { list[i](getState()) } catch (e) {}
  }
}

export function getState() {
  return {
    love: S.love,
    loveTotal: S.loveTotal,
    loveBusy: S.loveBusy,
    loveErr: S.loveErr,
    loveAt: S.loveAt,
    playingId: S.playingId,
    pushingId: S.pushingId,
    status: S.status,
    meta: S.meta,
    bg: S.bg,
    dlPush: S.dlPush,
    searchQ: S.searchQ,
    searchPage: S.searchPage,
    searchItems: S.searchItems,
    searchHasMore: S.searchHasMore,
    searchBusy: S.searchBusy,
    searchErr: S.searchErr,
    searchAt: S.searchAt,
    assetBusy: S.assetBusy,
    assetMsg: S.assetMsg,
    assetOk: S.assetOk,
    assetAt: S.assetAt
  }
}

/** 直连下载的封面/歌词补帧（online_dl_meta）：dl.js 收尾写封面/歌词、补封面时来取 */
export function getDlAssets(sid) {
  const key = String(sid || '')
  if (!key || !S.dlAssets) return null
  return S.dlAssets[key] || null
}

export function subscribe(cb) {
  if (typeof cb !== 'function') return () => {}
  S.listeners.push(cb)
  return () => {
    const i = S.listeners.indexOf(cb)
    if (i >= 0) S.listeners.splice(i, 1)
  }
}

function send(obj) {
  return sendRaw(Object.assign({ app: APP_ID, v: VERSION }, obj))
}

function setStatus(t) {
  S.status = t || ''
}

function clearTimer(key) {
  const t = S.timers[key]
  if (t) {
    clearTimeout(t)
    delete S.timers[key]
  }
}

function sendSearchReq() {
  const p = S.searchPending
  if (!p) return
  // 超时补发沿用同一个 reqId：手机端按关键字缓存，重复请求不会重新联网
  send({ type: 'online_search', q: p.q, page: p.page, source: p.source || 'all', reqId: p.reqId })
}

function armTimer(key, ms) {
  clearTimer(key)
  S.timers[key] = setTimeout(() => {
    delete S.timers[key]
    if (key === 'love') {
      S.loveBusy = false
      S.loveErr = '手机没有回应（确认手机端 LX音乐 已连接手表）'
      notify()
    } else if (key.indexOf('url:') === 0) {
      const k = key.slice(4)
      const waiter = S.urls[k]
      delete S.urls[k]
      if (waiter) waiter('', '手机没有回应')
    } else if (key.indexOf('dl:') === 0) {
      const k = key.slice(3)
      const waiter = S.dlWaiters[k]
      delete S.dlWaiters[k]
      if (waiter) waiter(null, '手机没有回应')
    } else if (key === 'asset') {
      S.assetBusy = false
      S.assetOk = false
      S.assetMsg = '手机没有回应，补传超时'
      S.assetAt = Math.max(Date.now(), (S.assetAt || 0) + 1)
      notify()
    } else if (key === 'search') {
      if (!S.searchBusy || !S.searchPending) return
      if (S.searchTries < 1 && S.searchQ) {
        S.searchTries++
        sendSearchReq()
        armTimer('search', REQ_TIMEOUT)
        return
      }
      S.searchBusy = false
      S.searchPending = null
      S.searchErr = '手机没有回应（确认手机端 LX音乐 已连接手表）'
      searchStamp()
      notify()
    }
  }, ms)
}

function onMessage(msg) {
  if (!msg) return
  switch (msg.type) {
    case 'online_lib_req': {
      // 插件/手机查询手表本地歌库：把 library 压缩成精简列表回过去（最多 100 首，避免超帧）
      let lib = []
      try { lib = getWatchState().library || [] } catch (e) {}
      const items = lib.slice(0, 100).map((it) => ({
        sid: String(it.id || ''),
        name: String(it.name || ''),
        singer: String(it.singer || ''),
        source: String(it.source || ''),
        ext: String(it.ext || '')
      }))
      send({ type: 'online_lib_res', reqId: msg.reqId || 0, items, total: lib.length })
      break
    }
    case 'online_love_res': {
      clearTimer('love')
      S.loveBusy = false
      S.love = Array.isArray(msg.items) ? msg.items : []
      S.loveTotal = Number(msg.total) || S.love.length
      S.loveErr = msg.err || ''
      S.loveAt = Date.now()
      notify()
      break
    }
    case 'online_url_res': {
      const key = waiterKey(S.urls, msg, S.urlById)
      if (!key) break
      clearTimer('url:' + key)
      const waiter = S.urls[key]
      delete S.urls[key]
      if (!waiter) break
      if (!msg.url) waiter('', msg.err || '这首歌取不到播放地址，可先下载到手表', null)
      else waiter(String(msg.url), '', null)
      break
    }
    case 'online_meta': {
      // 封面/歌词后补：只更新内存里的 meta 并通知页面，不影响正在播的 url
      S.meta = {
        id: String(msg.id || ''),
        sid: String(msg.sid || ''),
        picUrl: msg.picUrl || '',
        lyric: msg.lyric || '',
        at: Date.now()
      }
      notify()
      break
    }
    case 'online_pong': {
      // 探活回执：link 已经由 receiver 收到消息时置 1，这里不用再做什么
      break
    }
    case 'online_asset_res': {
      clearTimer('asset')
      S.assetBusy = false
      S.assetOk = !!msg.ok
      S.assetMsg = String(msg.msg || msg.err || (msg.ok ? '封面歌词已补传' : '补传失败'))
      S.assetAt = Math.max(Date.now(), (S.assetAt || 0) + 1)
      notify()
      break
    }
    case 'online_bg': {
      // 手机端烘好的模糊背景（base64 JPEG）：和 online_meta 一样单独一帧，避免把 dl_res 撑过单帧 12KB 安全线
      const sid = String(msg.sid || '')
      const data = String(msg.data || '')
      if (!sid || !data) break
      S.bg = { sid: sid, data: data, at: Math.max(Date.now(), ((S.bg && S.bg.at) || 0) + 1) }
      notify()
      break
    }
    case 'online_dl_res': {
      const key = waiterKey(S.dlWaiters, msg, S.dlById)
      if (!key) break
      clearTimer('dl:' + key)
      const waiter = S.dlWaiters[key]
      delete S.dlWaiters[key]
      if (!waiter) break
      if (!msg.url) {
        waiter(null, msg.err || '这首歌取不到下载地址')
        break
      }
      waiter({
        url: String(msg.url),
        ext: msg.ext || '',
        picUrl: msg.picUrl || '',
        lyric: msg.lyric || ''
      }, '')
      break
    }
    case 'online_dl_meta': {
      // 下载直链先回包、封面/歌词后补：按 sid 记下来，dl.js 收尾时（saveAssets）来取
      const sid = String(msg.sid || msg.id || '')
      if (!sid) break
      if (!S.dlAssets) S.dlAssets = {}
      S.dlAssets[sid] = {
        picUrl: String(msg.picUrl || ''),
        lyric: String(msg.lyric || ''),
        at: Date.now()
      }
      // 只留最近 12 条，别让内存常驻太多歌词
      const keys = Object.keys(S.dlAssets)
      if (keys.length > 12) {
        keys.sort((a, b) => (S.dlAssets[a].at || 0) - (S.dlAssets[b].at || 0))
        for (let i = 0; i < keys.length - 12; i++) delete S.dlAssets[keys[i]]
      }
      break
    }
    case 'online_dl_push': {
      // 手机主动推来的直链（手机点「发送到手表」或手表兜底重取直链）：
      // 先回 ack，手机据此停止重发；同一个 pushId 重发只 ack 不再触发下载。
      const pushId = String(msg.pushId || '')
      if (pushId) send({ type: 'online_dl_push_ack', pushId })
      if (pushId && S.dlPushSeen === pushId) break
      const sid = String(msg.sid || '')
      const url = String(msg.url || '')
      const name = String(msg.name || '未知歌曲')
      const singer = String(msg.singer || '未知歌手')
      const item = {
        id: String(msg.id || sid),
        sid: sid,
        source: String(msg.source || ''),
        title: name,
        name: name,
        singer: singer
      }
      S.dlPushAt = Math.max(Date.now(), (S.dlPushAt || 0) + 1)
      S.dlPushSeen = pushId
      S.dlPush = {
        at: S.dlPushAt,
        pushId: pushId,
        item: item,
        info: url ? {
          url: url,
          ext: String(msg.ext || ''),
          picUrl: String(msg.picUrl || ''),
          lyric: String(msg.lyric || '')
        } : null,
        err: msg.err ? String(msg.err) : (url ? '' : '没有拿到下载地址')
      }
      notify()
      break
    }
    case 'online_search_res': {
      // 只认当前关键字的回包：用户连着改了关键字时，旧关键字的回包直接丢掉
      const q = String(msg.q || '')
      if (q !== S.searchQ) break
      const pend = S.searchPending
      if (pend) {
        // 新手机端会原样带回 reqId / page：只认当前在途请求那一份，迟到的旧请求/重复重发不叠加
        if (msg.reqId != null && msg.reqId !== '' && String(msg.reqId) !== String(pend.reqId)) break
        if (msg.page != null && Number(msg.page) !== Number(pend.page)) break
      }
      clearTimer('search')
      const items = Array.isArray(msg.items) ? msg.items : []
      S.searchBusy = false
      S.searchPending = null
      S.searchErr = msg.err || ''
      const append = pend ? pend.append : S.searchAppend
      if (append) S.searchItems = appendUnique(S.searchItems, items)
      else S.searchItems = appendUnique([], items)
      // 手机端明确给了 hasMore 就听它的（分页缓存切片）；否则退回「满一页才认为还有下一页」
      S.searchHasMore = typeof msg.hasMore === 'boolean' ? (!msg.err && msg.hasMore) : (!msg.err && items.length >= SEARCH_PAGE)
      S.searchAppend = false
      searchStamp()
      notify()
      break
    }
    case 'online_search_patch': {
      // 先到先出后，慢音源后到的结果增量补发：同一关键字才拼接，按 sid 去重
      const q = String(msg.q || '')
      if (q !== S.searchQ) break
      const items = Array.isArray(msg.items) ? msg.items : []
      if (!items.length) break
      S.searchItems = appendUnique(S.searchItems, items)
      searchStamp()
      notify()
      break
    }
    case 'online_send_res': {
      // 手机收到 online_send 先回「已受理」帧（清掉 pushingId）；处理完的 final 帧只用来带出失败原因
      const sid = msg.sid != null ? String(msg.sid) : ''
      const id = msg.id != null ? String(msg.id) : ''
      const hit = !!S.pushingId && ((sid && sid === S.pushingId) || id === S.pushingId || (!!S.pushRawId && id === S.pushRawId))
      if (msg.final) {
        if (msg.err) setStatus(String(msg.err))
        notify()
        break
      }
      if (hit) {
        clearTimer('send')
        S.pushingId = ''
        S.pushRawId = ''
        if (msg.err) setStatus(String(msg.err))
        notify()
      }
      break
    }
    default:
      break
  }
}

export function init() {
  if (S.inited) return
  S.inited = true
  // 状态挂在 globalThis 上：多个 bundle 各自 import 时只有第一个真正订阅，避免重复处理
  S.unsub = onRaw(onMessage)
}

/** 探活：发一条 online_ping，手机回 online_pong（手表收到任何消息都会把 link 置 1） */
export function ping() {
  init()
  send({ type: 'online_ping' })
}

/** 向手机要「我的收藏」（进我喜欢页面时调用） */
export function requestLove() {
  init()
  S.loveBusy = true
  S.loveErr = ''
  notify()
  send({ type: 'online_love' })
  armTimer('love', REQ_TIMEOUT)
}

/**
 * 实时播放取直链：向手机要这首歌的播放地址，回调 (url, err)。
 * url 为空表示拿不到（没联网 / 源不给地址 / 手机没回应）。
 */
export function getUrl(item, cb) {
  init()
  if (!item || !item.id) {
    if (cb) cb('', '缺少歌曲信息')
    return
  }
  const id = String(item.id)
  const sid = item.sid != null ? String(item.sid) : ''
  const key = keyOf(item)
  // 同一首重复点（或上次回调没人收）：旧 waiter 明确以「被新请求替代」回调，别让它一直挂着
  const old = S.urls[key]
  if (old) {
    delete S.urls[key]
    try { old('', '已发起新的播放请求') } catch (e) {}
  }
  S.playingId = key
  S.urls[key] = (url, err, meta) => {
    if (S.playingId === key) S.playingId = ''
    notify()
    if (cb) cb(url, err || '', meta || null)
  }
  if (sid) S.urlById[id] = key
  notify()
  send({ type: 'online_url', id, sid, source: item.source || '' })
  armTimer('url:' + key, REQ_TIMEOUT)
}

/**
 * 路线 A：只要下载直链，音频、封面、歌词都由手表自己拉（dl.js 用）。
 * 回调 (info, err)：info = { url, ext, picUrl, lyric }；拿不到时 info=null、err 有原因。
 * 封面/歌词可能随后以 online_dl_meta 补帧到达（dl.js 收尾时用 getDlAssets 取）。
 * 和 getUrl 分开走（不复用 urls / playingId），正在实时播放一首的同时也能下载另一首。
 */
export function getDlInfo(item, cb) {
  init()
  if (!item || !item.id) {
    if (cb) cb(null, '缺少歌曲信息')
    return
  }
  const id = String(item.id)
  const sid = item.sid != null ? String(item.sid) : ''
  const key = keyOf(item)
  // 同一首重复点：把旧的 waiter 替换掉（旧回调按被替换处理，别让它一直挂着）
  const old = S.dlWaiters[key]
  if (old) {
    delete S.dlWaiters[key]
    try { old(null, '已发起新的下载请求') } catch (e) {}
  }
  S.dlWaiters[key] = cb
  if (sid) S.dlById[id] = key
  send({ type: 'online_dl', id, sid, source: item.source || '' })
  armTimer('dl:' + key, DL_TIMEOUT)
}

/** 下载到手表（兜底通道）：让手机重新取直链推回手表（与手机端「发送到手表」同一条路） */
export function push(item) {
  init()
  if (!item || !item.id) return
  const id = String(item.id)
  const sid = item.sid != null ? String(item.sid) : ''
  const key = keyOf(item)
  S.pushingId = key
  S.pushRawId = id
  S.status = ''
  S.pushSeq = (S.pushSeq || 0) + 1
  const token = S.pushSeq
  notify()
  send({ type: 'online_send', id, sid, source: item.source || '' })
  // 等待上限要和手机端处理上限对齐：取直链（≤8s）+ 拉起手表等 ack（≤11s）
  clearTimer('send')
  S.timers['send'] = setTimeout(() => {
    delete S.timers['send']
    if (S.pushSeq === token && S.pushingId === key) {
      S.pushingId = ''
      S.pushRawId = ''
      notify()
    }
  }, SEND_TIMEOUT)
}

/**
 * 搜索歌曲：发 online_search，回包后 state.searchItems 更新并通知订阅者。
 * append=true 且页码 >1 时把新一页拼到现有结果后面（「加载更多」）。
 */
export function requestSearch(q, page, append, source) {
  init()
  const text = String(q == null ? '' : q).trim()
  const pg = Math.max(1, Number(page) || 1)
  if (!text) {
    S.searchQ = ''
    S.searchPage = 1
    S.searchItems = []
    S.searchHasMore = false
    S.searchBusy = false
    S.searchErr = '请输入歌名或歌手'
    S.searchAppend = false
    S.searchPending = null
    searchStamp()
    notify()
    return false
  }
  const app = !!append && pg > 1 && text === S.searchQ
  if (!app) {
    S.searchItems = []
    S.searchHasMore = false
  }
  S.searchQ = text
  S.searchPage = pg
  S.searchAppend = app
  S.searchBusy = true
  S.searchErr = ''
  S.searchTries = 0
  S.searchReqId = (S.searchReqId || 0) + 1
  const src = String(source || 'all') || 'all'
  S.searchSource = src
  S.searchPending = { reqId: S.searchReqId, page: pg, q: text, append: app, source: src }
  notify()
  sendSearchReq()
  armTimer('search', REQ_TIMEOUT)
  return true
}

/** 加载下一页：沿用上一次关键字和页码，结果拼到后面 */
export function searchMore() {
  if (!S.searchQ || S.searchBusy || !S.searchHasMore) return false
  return requestSearch(S.searchQ, S.searchPage + 1, true, S.searchSource || 'all')
}

/** 让手机给手表补传缺失的封面/歌词（items: [{sid,id,source,name,singer,needCover,needLyric}]） */
export function requestAssetFix(items) {
  init()
  if (!Array.isArray(items) || !items.length) return false
  clearTimer('asset')
  S.assetBusy = true
  S.assetMsg = '正在补传…'
  S.assetOk = false
  notify()
  send({ type: 'online_asset_req', items })
  armTimer('asset', 45000)
  return true
}

/** 清空搜索（清掉输入框时调用） */
export function clearSearch() {
  clearTimer('search')
  S.searchQ = ''
  S.searchPage = 1
  S.searchItems = []
  S.searchHasMore = false
  S.searchBusy = false
  S.searchErr = ''
  S.searchAppend = false
  S.searchTries = 0
  S.searchPending = null
  searchStamp()
  notify()
}

export function stopPlay() {
  S.playingId = ''
  notify()
}