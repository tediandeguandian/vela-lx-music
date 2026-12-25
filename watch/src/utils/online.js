/**
 * 手机端收藏（我喜欢）/ 实时播放 / 下载到手表（经手机中转）。
 *
 * 设计前提：手表端不内置任何音乐源（洛雪的音源脚本跑不了），
 * 所以搜歌/取直链/下载都由手机端完成，手表只负责界面 + 播放 + 让手机把歌推下来。
 *
 * 协议（app 固定 'lx-watch'，与歌单同步同一通道，靠 type 区分）：
 *   手表 → 手机  { type:'online_love' }                      要手机端「我的收藏」
 *   手机 → 手表  { type:'online_love_res', items:[{id,name,singer,source,interval,sid}], total }
 *   手表 → 手机  { type:'online_url', id, source }          取实时播放直链
 *   手机 → 手表  { type:'online_url_res', id, url, ext }    直链（url 为空 = 取不到）
 *   手机 → 手表  { type:'online_meta', id, picUrl, lyric }  实时播放的封面地址/截断歌词（直链回包后补发，不挡起播，手表只在内存显示、不写盘）
 *   手表 → 手机  { type:'online_send', id, source }         让手机按现有分块通道把歌推到手表（＝下载到本地）
 *   手机 → 手表  { type:'online_send_res', id, ok }         手机侧是否受理（可选提示）
 *   手表 → 手机  { type:'online_dl', id, source }           路线 A：只要下载直链，音频由手表自己 fetch
 *   手机 → 手表  { type:'online_dl_res', id, url, ext, picUrl, lyric, err }  直链 + 封面地址 + 截断后的歌词
 *
 * sid 是手机端发送通道里这首歌的落盘 id（hash(source_id)），
 * 手表拿它和本地歌库比对就能知道「这首已经下载到手表了」。
 */
import { sendRaw, onRaw } from './receiver.js'

const APP_ID = 'lx-watch'
const VERSION = 1
const REQ_TIMEOUT = 12000
/** 要下载直链放宽一点：手机端 getMusicUrl 要跑音源脚本再发请求 */
const DL_TIMEOUT = 30000

const S = {
  inited: false,
  love: [],
  loveTotal: 0,
  loveBusy: false,
  loveErr: '',
  loveAt: 0,
  playingId: '',
  pushingId: '',
  status: '',
  unsub: null,
  listeners: [],
  urls: {},
  /** 最近一次实时播放的封面/歌词（内存里留着给页面显示，不落盘） */
  meta: null,
  /** 路线 A：等下载直链的回调，按歌曲 id 存一个 */
  dlWaiters: {},
  /** 手机主动推送的直链下载任务（手机点「发送到手表」/兜底重取直链）：只留最近一次，页面按 at 认出新任务 */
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
  timers: {}
}

/** 手机端每页搜索条数（watchOnline.ts SEARCH_LIMIT），用来判断还有没有下一页 */
const SEARCH_PAGE = 20

/** 搜索状态时间戳：单调递增（同一毫秒内连续两次变化也能让页面察觉） */
function searchStamp() {
  S.searchAt = Math.max(Date.now(), (S.searchAt || 0) + 1)
  return S.searchAt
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
    dlPush: S.dlPush,
    searchQ: S.searchQ,
    searchPage: S.searchPage,
    searchItems: S.searchItems,
    searchHasMore: S.searchHasMore,
    searchBusy: S.searchBusy,
    searchErr: S.searchErr,
    searchAt: S.searchAt
  }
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

function armTimer(key, ms) {
  clearTimer(key)
  S.timers[key] = setTimeout(() => {
    delete S.timers[key]
    if (key === 'love') {
      S.loveBusy = false
      S.loveErr = '手机没有回应（确认手机端 LX音乐 已连接手表）'
      notify()
    } else if (key.indexOf('url:') === 0) {
      const id = key.slice(4)
      const waiter = S.urls[id]
      delete S.urls[id]
      if (waiter) waiter('', '手机没有回应')
    } else if (key.indexOf('dl:') === 0) {
      const id = key.slice(3)
      const waiter = S.dlWaiters[id]
      delete S.dlWaiters[id]
      if (waiter) waiter(null, '手机没有回应')
    } else if (key === 'search') {
      if (!S.searchBusy) return
      S.searchBusy = false
      S.searchErr = '手机没有回应（确认手机端 LX音乐 已连接手表）'
      searchStamp()
      notify()
    }
  }, ms)
}

function onMessage(msg) {
  if (!msg) return
  switch (msg.type) {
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
      const id = msg.id || ''
      clearTimer('url:' + id)
      const waiter = S.urls[id]
      delete S.urls[id]
      if (!waiter) break
      if (!msg.url) waiter('', msg.err || '这首歌取不到播放地址，可先下载到手表', null)
      else waiter(String(msg.url), '', null)
      break
    }
    case 'online_meta': {
      // 封面/歌词后补：只更新内存里的 meta 并通知页面，不影响正在播的 url
      S.meta = {
        id: String(msg.id || ''),
        picUrl: msg.picUrl || '',
        lyric: msg.lyric || '',
        at: Date.now()
      }
      notify()
      break
    }
    case 'online_dl_res': {
      const id = msg.id || ''
      clearTimer('dl:' + id)
      const waiter = S.dlWaiters[id]
      delete S.dlWaiters[id]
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
      clearTimer('search')
      const items = Array.isArray(msg.items) ? msg.items : []
      S.searchBusy = false
      S.searchErr = msg.err || ''
      if (S.searchAppend) S.searchItems = S.searchItems.concat(items)
      else S.searchItems = items
      // 手机端明确给了 hasMore 就听它的（分页缓存切片）；否则退回「满一页才认为还有下一页」
      S.searchHasMore = typeof msg.hasMore === 'boolean' ? (!msg.err && msg.hasMore) : (!msg.err && items.length >= SEARCH_PAGE)
      S.searchAppend = false
      searchStamp()
      notify()
      break
    }
    case 'online_send_res': {
      if (S.pushingId && String(msg.id || '') === String(S.pushingId)) {
        S.pushingId = ''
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
  S.unsub = onRaw(onMessage)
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
  S.playingId = id
  notify()
  S.urls[id] = (url, err, meta) => {
    S.playingId = ''
    notify()
    if (cb) cb(url, err || '', meta || null)
  }
  send({ type: 'online_url', id, source: item.source || '' })
  armTimer('url:' + id, REQ_TIMEOUT)
}

/**
 * 路线 A：只要下载直链，音频、封面、歌词都由手表自己拉（dl.js 用）。
 * 回调 (info, err)：info = { url, ext, picUrl, lyric }；拿不到时 info=null、err 有原因。
 * 和 getUrl 分开走（不复用 urls / playingId），正在实时播放一首的同时也能下载另一首。
 */
export function getDlInfo(item, cb) {
  init()
  if (!item || !item.id) {
    if (cb) cb(null, '缺少歌曲信息')
    return
  }
  const id = String(item.id)
  // 同 id 重复点：把旧的 waiter 替换掉（旧回调按超时处理，别让它一直挂着）
  const old = S.dlWaiters[id]
  if (old) {
    delete S.dlWaiters[id]
    try { old(null, '已发起新的下载请求') } catch (e) {}
  }
  S.dlWaiters[id] = cb
  send({ type: 'online_dl', id, source: item.source || '' })
  armTimer('dl:' + id, DL_TIMEOUT)
}

/** 下载到手表（兜底通道）：让手机按现有分块通道把这首歌推到手表（与手机端「发送到手表」同一条路） */
export function push(item) {
  init()
  if (!item || !item.id) return
  const id = String(item.id)
  S.pushingId = id
  S.status = ''
  notify()
  send({ type: 'online_send', id, source: item.source || '' })
  setTimeout(() => {
    if (S.pushingId === id) {
      S.pushingId = ''
      notify()
    }
  }, 6000)
}

/**
 * 搜索歌曲：发 online_search，回包后 state.searchItems 更新并通知订阅者。
 * append=true 且页码 >1 时把新一页拼到现有结果后面（「加载更多」）。
 */
export function requestSearch(q, page, append) {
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
  notify()
  send({ type: 'online_search', q: text, page: pg, source: 'all' })
  armTimer('search', REQ_TIMEOUT)
  return true
}

/** 加载下一页：沿用上一次关键字和页码，结果拼到后面 */
export function searchMore() {
  if (!S.searchQ || S.searchBusy || !S.searchHasMore) return false
  return requestSearch(S.searchQ, S.searchPage + 1, true)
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
  searchStamp()
  notify()
}

export function stopPlay() {
  S.playingId = ''
  notify()
}