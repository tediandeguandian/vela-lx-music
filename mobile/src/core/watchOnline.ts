/**
 * 手表端「我喜欢（手机收藏）/ 实时播放 / 下载到手表」的手机侧承接。
 *
 * 手表跑不了洛雪的音源脚本，所以收藏列表、取直链都在手机做：
 *   手表发 online_love / online_url / online_dl / online_send → 这里取数据 → 用 sendRawToWatch 回包。
 *   online_url 回包后还会补一帧 online_meta（picUrl + 截断歌词），给实时播放的界面在内存里显示，不落盘。
 *   online_dl 是路线 A：只把直链（+ 封面地址 + 截断的歌词）给手表，音频由手表自己 fetch 下载；
 *   online_send 是兜底通道（手表直连失败时让手机按分块通道推一遍）。
 * 撤回功能：手表端 home.ux / online.js 里去掉相关入口，手机侧停掉 startWatchOnline() 即可。
 */
import { getMusicUrl } from '@/core/music'
import { search } from '@/core/search/music'
import type { Source } from '@/store/search/music/state'
import { collectWatchAssets, getPushedWatchInfo, pushDirectToWatch, watchSongId } from '@/core/watchSend'
import { LIST_IDS } from '@/config/constant'
import { getListMusics } from '@/utils/listManage'
import { toast } from '@/utils/tools'
import { addWatchIncomingListener, isWatchBridgeAvailable, sendRawToWatch } from '@/utils/watchBridge'

const APP_ID = 'lx-watch'
const SEARCH_LIMIT = 20
/** 一次最多推多少首「我的收藏」：手表内存有限，收藏多的只显示前 N 首（total 会告诉手表总数） */
const LOVE_LIMIT = 200

/** 手表只拿得到 id，这里按 id 记住歌曲信息，取直链/发送时要用（搜索与收藏共用，LRU） */
const cache = new Map<string, LX.Music.MusicInfoOnline>()
const CACHE_MAX = 400

/** 手表搜索分页缓存：一次 search 拿回来的一整页（各音源累计）按 20 首切片给手表翻页，避免每次翻页重新请求/重复 */
interface SearchEntry { at: number, items: Array<Record<string, any>>, list: LX.Music.MusicInfoOnline[] }
const searchCache = new Map<string, SearchEntry>()
const SEARCH_CACHE_MAX = 6
const SEARCH_CACHE_TTL = 5 * 60 * 1000

let started = false

const remember = (list: LX.Music.MusicInfoOnline[]) => {
  for (const item of list) {
    if (!item?.id) continue
    cache.delete(item.id)
    cache.set(item.id, item)
  }
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest == null) break
    cache.delete(oldest)
  }
}

const reply = async(obj: Record<string, any>) => {
  try {
    await sendRawToWatch(obj)
  } catch (e: any) {
    console.log('[watchOnline] reply failed:', e?.message ?? e)
  }
}

const extOf = (url: string) => {
  const m = /\.(mp3|flac|m4a|aac|wav|ogg|ape)(?:$|\?)/i.exec(url || '')
  return m ? m[1].toLowerCase() : 'mp3'
}

const handleSearch = async(msg: any) => {
  const q = String(msg.q ?? '').trim()
  const page = Number(msg.page) || 1
  const source = String(msg.source || 'all')
  if (!q) {
    await reply({ type: 'online_search_res', q, items: [], err: '没有关键字' })
    return
  }
  try {
    const key = source + '|' + q
    let entry = searchCache.get(key)
    if (entry && Date.now() - entry.at > SEARCH_CACHE_TTL) {
      searchCache.delete(key)
      entry = undefined
    }
    if (!entry) {
      const list = await search(q, 1, source as Source)
      remember(list)
      const mapped = list.map((it) => ({
        id: it.id,
        name: it.name,
        singer: it.singer,
        source: it.source,
        interval: (it as any).interval ?? '',
        // 手表端落盘 id（和「我喜欢」一致）：手表拿它对照本地歌库判断「已下载」
        sid: watchSongId(it),
      }))
      entry = { at: Date.now(), items: mapped, list }
      searchCache.set(key, entry)
      while (searchCache.size > SEARCH_CACHE_MAX) {
        const oldest = searchCache.keys().next().value
        if (oldest == null) break
        searchCache.delete(oldest)
      }
    }
    remember(entry.list)
    const start = Math.max(0, (page - 1) * SEARCH_LIMIT)
    const items = entry.items.slice(start, start + SEARCH_LIMIT)
    const hasMore = entry.items.length > start + SEARCH_LIMIT
    await reply({ type: 'online_search_res', q, items, hasMore })
  } catch (e: any) {
    const msgText = e?.message ?? '搜索失败'
    console.log('[watchOnline] search failed:', msgText)
    await reply({ type: 'online_search_res', q, items: [], err: msgText })
  }
}

/** 手机端「我的收藏」（洛雪的 loveList）→ 推给手表 */
const handleLove = async() => {
  try {
    const list = await getListMusics(LIST_IDS.LOVE)
    // 本地文件（source=local）在手表端没法取直链也没法发送，先不给手表
    const onlineList = (list || []).filter((it): it is LX.Music.MusicInfoOnline =>
      !!it && (it.source as string) !== 'local')
    const slice = onlineList.slice(0, LOVE_LIMIT)
    remember(slice)
    await reply({
      type: 'online_love_res',
      total: onlineList.length,
      items: slice.map((it) => ({
        id: it.id,
        name: it.name,
        singer: it.singer,
        source: it.source,
        interval: it.interval ?? '',
        // 手表端落盘 id：和发送通道一致，手表拿它对照本地歌库判断“已下载”
        sid: watchSongId(it),
      })),
    })
  } catch (e: any) {
    const msgText = e?.message ?? '读取收藏失败'
    console.log('[watchOnline] love failed:', msgText)
    await reply({ type: 'online_love_res', items: [], total: 0, err: msgText })
  }
}

/**
 * 实时播放的封面地址/截断歌词：直链回包之后再补一帧 online_meta。
 * 不挡起播（取封面/歌词要额外请求，等它们会让「正在取播放地址」变慢）；
 * 手表只把这两样放内存里显示，不落盘。
 */
const pushStreamMeta = async(id: string, info: LX.Music.MusicInfoOnline) => {
  try {
    const assets = await collectWatchAssets(info)
    const picUrl = assets.picUrl && /^https?:\/\//i.test(assets.picUrl) ? assets.picUrl : ''
    const lyric = assets.lyric ? truncateUtf8(assets.lyric, 8000) : ''
    if (!picUrl && !lyric) return
    await reply({ type: 'online_meta', id, picUrl, lyric })
  } catch (e: any) {
    console.log('[watchOnline] meta failed:', e?.message ?? e)
  }
}

const handleUrl = async(msg: any) => {
  const id = String(msg.id ?? '')
  const info = cache.get(id)
  if (!info) {
    await reply({ type: 'online_url_res', id, url: '', err: '歌曲信息已过期，请重新搜索或回到「我喜欢」刷新一下' })
    return
  }
  try {
    const url = await getMusicUrl({ musicInfo: info })
    await reply({ type: 'online_url_res', id, url, ext: extOf(url) })
    if (url) void pushStreamMeta(id, info)
  } catch (e: any) {
    const msgText = e?.message ?? '取播放地址失败'
    console.log('[watchOnline] url failed:', msgText)
    await reply({ type: 'online_url_res', id, url: '', err: msgText })
  }
}

/** 单帧安全线约 12KB：歌词按 UTF-8 字节截到 8KB 以内再发给手表（超出部分手表也显示不了） */
const truncateUtf8 = (s: string, maxBytes: number) => {
  let out = ''
  let bytes = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)!
    const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    if (bytes + size > maxBytes) break
    out += ch
    bytes += size
  }
  return out
}

/** 路线 A：只回直链 + 封面地址 + 歌词，音频由手表自己用系统 fetch 下载并落盘 */
const handleDl = async(msg: any) => {
  const id = String(msg.id ?? '')
  const info = cache.get(id)
  if (!info) {
    await reply({ type: 'online_dl_res', id, url: '', err: '歌曲信息已过期，请重新搜索或回到「我喜欢」刷新一下' })
    return
  }
  try {
    const [url, assets] = await Promise.all([
      getMusicUrl({ musicInfo: info }),
      collectWatchAssets(info),
    ])
    if (!url) {
      await reply({ type: 'online_dl_res', id, url: '', err: '没有拿到下载地址' })
      return
    }
    const picUrl = assets.picUrl && /^https?:\/\//i.test(assets.picUrl) ? assets.picUrl : ''
    const lyric = assets.lyric ? truncateUtf8(assets.lyric, 8000) : ''
    await reply({ type: 'online_dl_res', id, url, ext: extOf(url), picUrl, lyric })
  } catch (e: any) {
    const msgText = e?.message ?? '取下载地址失败'
    console.log('[watchOnline] dl failed:', msgText)
    await reply({ type: 'online_dl_res', id, url: '', err: msgText })
  }
}

/**
 * 手表直连下载失败后的兜底：不再用手机蓝牙分块推文件，而是重新取一条直链再推给手表
 * （同一首只让手表自动兜底一次，避免死循环）。
 */
const handleSend = async(msg: any) => {
  const id = String(msg.id ?? '')
  const info = cache.get(id) ?? getPushedWatchInfo(id)
  if (!info) {
    await reply({ type: 'online_send_res', id, ok: false, err: '歌曲信息已过期，请重新搜索或回到「我喜欢」刷新一下' })
    toast('手表要的那首歌信息已过期，请回到「我喜欢」重新刷新')
    return
  }
  try {
    await pushDirectToWatch(info)
    await reply({ type: 'online_send_res', id, ok: true })
  } catch (e: any) {
    const msgText = e?.message ?? '取下载地址失败'
    console.log('[watchOnline] resend direct failed:', msgText)
    await reply({ type: 'online_send_res', id, ok: false, err: msgText })
  }
}

const onIncoming = (evt: { raw?: string, json?: string }) => {
  const raw = evt?.json ?? evt?.raw
  if (!raw) return
  let msg: any
  try {
    msg = JSON.parse(raw)
  } catch {
    return
  }
  if (!msg || msg.app !== APP_ID) return
  const type = String(msg.type || '')
  if (!type.startsWith('online_') || type.endsWith('_res')) return
  switch (type) {
    case 'online_search':
      void handleSearch(msg)
      break
    case 'online_love':
      void handleLove()
      break
    case 'online_url':
      void handleUrl(msg)
      break
    case 'online_dl':
      void handleDl(msg)
      break
    case 'online_send':
      void handleSend(msg)
      break
    default:
      break
  }
}

/** 启动监听（进程内只挂一次） */
export const startWatchOnline = () => {
  if (started || !isWatchBridgeAvailable) return
  started = true
  addWatchIncomingListener(onIncoming)
}
