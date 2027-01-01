/**
 * 手表端「我喜欢（手机收藏）/ 实时播放 / 下载到手表」的手机侧承接。
 *
 * 手表跑不了洛雪的音源脚本，所以收藏列表、取直链都在手机做：
 *   手表发 online_love / online_url / online_dl / online_send → 这里取数据 → 用 sendRawToWatch 回包。
 *   online_url 回包后还会补一帧 online_meta（picUrl + 截断歌词）+ online_bg（模糊背景），给实时播放的界面用。
 *   online_dl 是路线 A：拿到直链立刻回 online_dl_res，封面地址/截断歌词随后补一帧 online_dl_meta，
 *   模糊背景补 online_bg；音频由手表自己 fetch 下载。
 *   online_send 是兜底通道（手表直连失败时让手机重新取直链推给手表）：先回「已受理」，处理完再回 final 帧。
 *   搜索先到先出：1.2s 内出齐就立刻回，否则第一个结果到达后再等 0.7s 合并已到结果先回包，
 *   慢音源结果随后以 online_search_patch 增量补发（手表按 sid 去重拼接）。
 *   查找歌曲一律用 sid（hash(source_id)）当 key：不同音源的纯数字 id 会撞车，只用 id 会串歌。
 * 撤回功能：手表端 home.ux / online.js 里去掉相关入口，手机侧停掉 startWatchOnline() 即可。
 */
import { collectWatchAssets, getMusicUrlWithin, getPushedWatchInfo, pushDirectToWatch, timeoutOf, watchSongId } from '@/core/watchSend'
import { LIST_IDS } from '@/config/constant'
import { getListMusics } from '@/utils/listManage'
import { toNewMusicInfo } from '@/utils'
import musicSdk from '@/utils/musicSdk'
import { toast } from '@/utils/tools'
import { addWatchIncomingListener, isWatchBridgeAvailable, listWatchSongs, makeWatchBg, sendAssetsToWatch, sendRawToWatch } from '@/utils/watchBridge'

const APP_ID = 'lx-watch'
const SEARCH_LIMIT = 20
/** 单个音源搜索的等待上限：某个音源卡住/重试不能拖死整次搜索（手表 12s 就超时了） */
const SEARCH_SOURCE_TIMEOUT = 6500
/** 第一个音源出结果后再宽限这么久：把「同批很快就回来」的音源一起合并，慢音源随后增量补发 */
const SEARCH_GRACE_MS = 700
/** 每个音源各取多少条（与手机端「全部」搜索的 limit 一致） */
const SEARCH_SOURCE_LIMIT = 30
/** 搜索一次最多返回多少条（手机端按 20 首一页切片翻页） */
const SEARCH_MAX_ITEMS = 80
/** 一次最多推多少首「我的收藏」：手表内存有限，收藏多的只显示前 N 首（total 会告诉手表总数） */
const LOVE_LIMIT = 200
/** getMusicUrl 的等待上限：音源脚本/接口卡住时明确回超时，别让手表干等到 12s 超时才收到「手机没有回应」 */
const URL_TIMEOUT = 8000
/** 封面/歌词是附属品：拿到直链立刻回包，它们最多再收集这么久 */
const ASSET_TIMEOUT = 3200

/**
 * 手表只拿得到 id（+ sid），这里按 sid 记住歌曲信息，取直链/发送时要用（搜索与收藏共用，LRU）。
 * 另留一份 id→sid 索引：旧版手表请求只带 id 时兜底用。
 */
const cache = new Map<string, LX.Music.MusicInfoOnline>()
const cacheByRawId = new Map<string, string>()
const CACHE_MAX = 400
const cacheKeyOf = (item: { source?: string, id?: string }) => watchSongId(item)

let started = false

const remember = (list: LX.Music.MusicInfoOnline[]) => {
  for (const item of list) {
    if (!item?.id) continue
    const sid = cacheKeyOf(item)
    cache.delete(sid)
    cache.set(sid, item)
    cacheByRawId.delete(item.id)
    cacheByRawId.set(item.id, sid)
  }
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest == null) break
    cache.delete(oldest)
  }
}

/** 按 sid 找歌曲；旧版手表请求只带 id（没 sid）时走 id→sid 索引兜底 */
const lookupSong = (msg: any): LX.Music.MusicInfoOnline | undefined => {
  const sid = String(msg?.sid ?? '')
  if (sid) {
    const hit = cache.get(sid)
    if (hit) return hit
  }
  const id = String(msg?.id ?? '')
  if (!id) return undefined
  const mapped = cacheByRawId.get(id)
  if (mapped) {
    const hit = cache.get(mapped)
    if (hit) return hit
  }
  return cache.get(id)
}

const reply = async(obj: Record<string, any>) => {
  try {
    await sendRawToWatch(obj)
  } catch (e: any) {
    console.log('[watchOnline] reply failed:', e?.message ?? e)
  }
}

/** 回包原样带回请求里的 id / sid / reqId（手表按它们匹配在途请求） */
const echoIds = (msg: any): Record<string, any> => {
  const out: Record<string, any> = {}
  if (msg?.id != null && msg.id !== '') out.id = msg.id
  if (msg?.sid != null && msg.sid !== '') out.sid = msg.sid
  if (msg?.reqId != null && msg.reqId !== '') out.reqId = msg.reqId
  return out
}

const extOf = (url: string) => {
  const m = /\.(mp3|flac|m4a|aac|wav|ogg|ape)(?:$|\?)/i.exec(url || '')
  return m ? m[1].toLowerCase() : 'mp3'
}

/** 可用音源 id 列表（kw/kg/tx/wy/mg） */
const searchSourceIds = (): string[] => {
  const src = (musicSdk as any).sources
  const ids: string[] = []
  if (!Array.isArray(src)) return ids
  for (const s of src) {
    const id = String(s?.id ?? '')
    if (!id) continue
    const ms = (musicSdk as any)[id]?.musicSearch
    if (typeof ms?.search !== 'function') continue
    ids.push(id)
  }
  return ids
}

const errText = (e: unknown): string => {
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return typeof e === 'string' ? e : 'error'
}

/**
 * 搜单个音源：带超时上限，任何异常（同步抛错 / 拒绝 / 卡住）都折算成空列表，绝不拖死整次搜索。
 * 不走 @/core/search/music 的 search('all')：那里 Promise.all 等所有音源，只要有一个音源卡住
 * （默认请求超时 15s+ 重试），手表 12s 就超时了，表现就是「已连接但搜不到东西」。
 */
const searchOneSource = async(source: string, q: string): Promise<{ list: LX.Music.MusicInfoOnline[], err: string }> => new Promise((resolve) => {
  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const finish = (list: LX.Music.MusicInfoOnline[], err = '') => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    resolve({ list, err })
  }
  timer = setTimeout(() => { finish([], 'timeout') }, SEARCH_SOURCE_TIMEOUT)
  try {
    const ms = (musicSdk as any)[source]?.musicSearch
    const ret = ms?.search?.(q, 1, SEARCH_SOURCE_LIMIT)
    if (!ret || typeof ret.then !== 'function') {
      finish([], 'no_result')
      return
    }
    ret.then((data: any) => {
      const raw = Array.isArray(data?.list) ? data.list : []
      const out: LX.Music.MusicInfoOnline[] = []
      for (const it of raw) {
        try {
          const info = toNewMusicInfo(it) as LX.Music.MusicInfoOnline
          if (info?.id) out.push(info)
        } catch {}
      }
      finish(out)
    }).catch((e: unknown) => {
      const m = errText(e)
      console.log(`[watchOnline] search ${source} failed:`, m)
      finish([], m)
    })
  } catch (e: unknown) {
    const m = errText(e)
    console.log(`[watchOnline] search ${source} threw:`, m)
    finish([], m)
  }
})

/* ---------------- 搜索：先到先出 + 短宽限窗 + 慢音源增量补发 ---------------- */

interface SearchEntry {
  at: number
  q: string
  /** 给手表的条目（含 sid），按「每源轮流取」合并去重 */
  items: Array<Record<string, any>>
  list: LX.Music.MusicInfoOnline[]
  err: string
  /** 所有音源都已结束（false = 还在等慢音源，后到的结果会以 online_search_patch 补发） */
  done: boolean
  /** 已经随回包/补帧发出去过的 sid（补帧只发还没发过的） */
  sent: Record<string, 1>
  /** 首个快照（可能是先到先出的部分结果）就绪 */
  ready: Promise<void>
  /** 是否已经回过表（补帧必须在首次回包之后发，否则会被手表端整表覆盖） */
  replied: boolean
  patching: boolean
  patchAgain: boolean
}

const searchCache = new Map<string, SearchEntry>()
const SEARCH_CACHE_MAX = 6
const SEARCH_CACHE_TTL = 5 * 60 * 1000

const toWatchItem = (it: LX.Music.MusicInfoOnline): Record<string, any> => ({
  id: it.id,
  name: it.name,
  singer: it.singer,
  source: it.source,
  interval: (it as any).interval ?? '',
  // 手表端落盘 id（和「我喜欢」一致）：手表拿它对照本地歌库判断「已下载」，也当全链路的查找键
  sid: watchSongId(it),
})

/** 慢音源后到：把条目里还没发给手表的增量补过去（同一 reqId 的搜索才由手表接收） */
const flushPatch = async(entry: SearchEntry) => {
  if (entry.patching) {
    entry.patchAgain = true
    return
  }
  entry.patching = true
  try {
    do {
      entry.patchAgain = false
      if (!entry.replied || !entry.items.length) break
      const added = entry.items.filter((it) => !entry.sent[String(it.sid)])
      if (!added.length) break
      for (const it of added) entry.sent[String(it.sid)] = 1
      // eslint-disable-next-line no-await-in-loop
      await reply({ type: 'online_search_patch', q: entry.q, items: added })
    } while (entry.patchAgain)
  } finally {
    entry.patching = false
  }
}

/**
 * 起一次搜索（同步返回 entry，首个快照就绪后 resolve 它的 ready）：
 *  - 所有音源一起发；
 *  - 某个音源先出结果后，再宽限 SEARCH_GRACE_MS 合并「同批很快回来」的音源，然后先回包；
 *  - 还没回来的慢音源（最长 SEARCH_SOURCE_TIMEOUT）随后陆续到达时，增量补发 online_search_patch。
 * 预期：正常 1~2s 出结果，不再每次都卡满最慢音源的 6.5s。
 */
const startSearch = (key: string, q: string, onlySource?: string): SearchEntry => {
  let ids = searchSourceIds()
  if (onlySource && onlySource !== 'all') ids = ids.filter(id => id === onlySource)
  const entry: SearchEntry = {
    at: Date.now(),
    q,
    items: [],
    list: [],
    err: '',
    done: false,
    sent: {},
    ready: Promise.resolve(),
    replied: false,
    patching: false,
    patchAgain: false,
  }
  if (!ids.length) {
    entry.done = true
    entry.err = '手机端没有可用音源'
    searchCache.set(key, entry)
    return entry
  }
  const slots = new Map<string, { list: LX.Music.MusicInfoOnline[], err: string }>()
  let pending = ids.length
  let released = false
  let grace: ReturnType<typeof setTimeout> | null = null
  let resolveReady: () => void = () => {}
  entry.ready = new Promise<void>((resolve) => { resolveReady = resolve })

  /** 按「每源轮流取」合并当前已到结果的音源，去重并封顶 SEARCH_MAX_ITEMS */
  const mergedNow = (): LX.Music.MusicInfoOnline[] => {
    const arrs: LX.Music.MusicInfoOnline[][] = []
    for (const id of ids) {
      const s = slots.get(id)
      if (s?.list.length) arrs.push(s.list)
    }
    const merged: LX.Music.MusicInfoOnline[] = []
    const seen: Record<string, 1> = {}
    let maxLen = 0
    for (const a of arrs) maxLen = Math.max(maxLen, a.length)
    for (let i = 0; i < maxLen && merged.length < SEARCH_MAX_ITEMS; i++) {
      for (const a of arrs) {
        const it = a[i]
        if (!it) continue
        const k = `${it.source}_${it.id}`
        if (seen[k]) continue
        seen[k] = 1
        merged.push(it)
        if (merged.length >= SEARCH_MAX_ITEMS) break
      }
    }
    return merged
  }

  const rebuild = () => {
    const merged = mergedNow()
    entry.list = merged
    entry.items = merged.map(toWatchItem)
    return merged
  }

  const errSummary = (): string => {
    const errs: string[] = []
    for (const id of ids) {
      const s = slots.get(id)
      if (s) errs.push(s.err)
    }
    const firstErr = errs.find(e => e && e !== 'no_result' && e !== 'timeout')
    const timedOut = errs.some(e => e === 'timeout')
    return firstErr
      ? `手机端搜索失败：${firstErr}`
      : (timedOut ? '手机端搜索超时（音源没响应，试试切网络/代理后重搜）' : '各音源都没搜到结果，换个关键词试试')
  }

  const release = (allDone: boolean) => {
    if (released) return
    released = true
    const merged = rebuild()
    if (!merged.length) entry.err = errSummary()
    if (allDone) entry.done = true
    resolveReady()
  }

  const onSettled = (id: string, r: { list: LX.Music.MusicInfoOnline[], err: string }) => {
    if (slots.has(id)) return
    slots.set(id, r)
    pending--
    if (!released) {
      if (pending === 0) {
        if (grace) {
          clearTimeout(grace)
          grace = null
        }
        release(true)
        return
      }
      // 第一份非空结果到达：开短宽限窗合并其他快音源；全是空/失败时不开窗，等所有音源都结束再报原因
      if (r.list.length && !grace) {
        grace = setTimeout(() => {
          grace = null
          if (!released && pending > 0) release(false)
        }, SEARCH_GRACE_MS)
      }
      return
    }
    // 已经先到先出回过包：慢音源的结果到了，合进条目并增量补发
    rebuild()
    if (pending === 0) entry.done = true
    void flushPatch(entry)
  }

  searchCache.set(key, entry)
  while (searchCache.size > SEARCH_CACHE_MAX) {
    const oldest = searchCache.keys().next().value
    if (oldest == null) break
    searchCache.delete(oldest)
  }
  for (const id of ids) {
    void searchOneSource(id, q).then((r) => { onSettled(id, r) })
  }
  return entry
}

const handleSearch = async(msg: any) => {
  const q = String(msg.q ?? '').trim()
  const page = Math.max(1, Number(msg.page) || 1)
  const source = String(msg.source || 'all')
  const echo = echoIds(msg)
  if (!q) {
    await reply({ type: 'online_search_res', q, page, ...echo, items: [], err: '没有关键字' })
    return
  }
  try {
    const key = source + '|' + q
    let entry = searchCache.get(key)
    if (entry && Date.now() - entry.at > SEARCH_CACHE_TTL) {
      searchCache.delete(key)
      entry = undefined
    }
    if (!entry) entry = startSearch(key, q, source)
    const cur = entry
    await cur.ready
    remember(cur.list)
    const start = Math.max(0, (page - 1) * SEARCH_LIMIT)
    const items = cur.items.slice(start, start + SEARCH_LIMIT)
    for (const it of items) cur.sent[String(it.sid)] = 1
    const hasMore = cur.items.length > start + SEARCH_LIMIT
    const payload: Record<string, any> = { type: 'online_search_res', q, page, ...echo, items, hasMore }
    // 一页都没有时把原因带给手表（音源报错/超时/确实没结果），手表提示里能直接看到
    if (!items.length && page === 1 && cur.err) payload.err = cur.err
    await reply(payload)
    if (!cur.replied) {
      cur.replied = true
      // 首次回包之后把「先到先出」期间刚好又到的慢音源结果补发出去
      void flushPatch(cur)
    }
  } catch (e: any) {
    const msgText = e?.message ?? '搜索失败'
    console.log('[watchOnline] search failed:', msgText)
    await reply({ type: 'online_search_res', q, page, ...echo, items: [], err: msgText })
  }
}

/** 给手表已有歌曲补传封面/模糊背景/歌词（只发附属文件，不动音频） */
const handleAssetReq = async(msg: any) => {
  const items: any[] = Array.isArray(msg.items) ? msg.items : []
  let okCount = 0
  let miss = 0
  let fail = 0
  for (const it of items) {
    const sid = String(it?.sid || it?.id || '')
    if (!sid) continue
    const info = lookupSong({ sid, id: it?.id ?? sid })
    if (!info) { miss++; continue }
    try {
      const assets = await collectAssetsWithin(info)
      const picUrl = assets.picUrl && /^https?:\/\//i.test(assets.picUrl) ? assets.picUrl : ''
      const lyric = assets.lyric || ''
      if (!picUrl && !lyric) { fail++; continue }
      const r = await sendAssetsToWatch({
        id: sid,
        name: String(it?.name || info.name || '未知歌曲'),
        singer: String(it?.singer || info.singer || '未知歌手'),
        picUrl,
        lyric,
      })
      if (r.ok) okCount++
      else fail++
    } catch (e: any) {
      fail++
      console.log('[watchOnline] asset fix failed:', e?.message ?? e)
    }
  }
  const parts: string[] = []
  if (okCount) parts.push(`已补全 ${okCount} 首`)
  if (miss) parts.push(`${miss} 首信息过期需重新搜索`)
  if (fail) parts.push(`${fail} 首无可用资源`)
  await reply({
    type: 'online_asset_res',
    ok: okCount > 0,
    count: okCount,
    msg: parts.length ? parts.join('，') : '没有需要补传的歌曲',
  })
}

/** 手机设备页「批量补全封面歌词」：用在线缓存给手表已有歌曲补发附属文件 */
export const repairWatchAssets = async(songs: Array<{ id: string, name?: string, singer?: string, hasCover?: boolean, hasLyric?: boolean, hasBg?: boolean }>): Promise<{ okCount: number, miss: number, fail: number, total: number }> => {
  let okCount = 0
  let miss = 0
  let fail = 0
  let total = 0
  for (const song of songs || []) {
    if (!song?.id || (song.hasCover && song.hasLyric && song.hasBg)) continue
    total++
    const info = lookupSong({ sid: song.id, id: song.id })
    if (!info) { miss++; continue }
    try {
      const assets = await collectAssetsWithin(info)
      const picUrl = assets.picUrl && /^https?:\/\//i.test(assets.picUrl) ? assets.picUrl : ''
      const lyric = assets.lyric ?? ''
      if (!picUrl && !lyric) { fail++; continue }
      const r = await sendAssetsToWatch({
        id: song.id,
        name: String(song.name || info.name || '未知歌曲'),
        singer: String(song.singer || info.singer || '未知歌手'),
        picUrl,
        lyric,
      })
      if (r.ok) okCount++
      else fail++
    } catch {
      fail++
    }
  }
  return { okCount, miss, fail, total }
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

/**
 * 直连下载 / 手机推送直链的歌：单独补一帧模糊背景（base64 JPEG，约 2–4KB）。
 * 蓝牙分块通道有原生 buildCover 一起发封面 + -bg；这两条新路以前只给封面地址和歌词，
 * 手表上没有 <sid>-bg.jpg，播放页/歌词页的模糊背景就没了。单独一帧避免 dl_res 超过单帧 12KB。
 */
const pushWatchBg = async(sid: string, picUrl: string) => {
  if (!sid || !picUrl || !/^https?:\/\//i.test(picUrl)) return
  try {
    const data = await makeWatchBg(picUrl)
    if (!data) return
    await reply({ type: 'online_bg', sid, data })
  } catch (e: any) {
    console.log('[watchOnline] bg failed:', e?.message ?? e)
  }
}

/** 封面/歌词收集（带总超时）：附属品，超时就当没有，绝不拖住直链回包 */
const collectAssetsWithin = async(info: LX.Music.MusicInfoOnline) => {
  try {
    return await timeoutOf(collectWatchAssets(info), ASSET_TIMEOUT, 'assets_timeout')
  } catch {
    return { picUrl: '', lyric: '' }
  }
}

/**
 * 实时播放的封面地址/截断歌词：直链回包之后再补一帧 online_meta，
 * 再用同一张封面烘一帧模糊背景 online_bg（手表落盘 <sid>-bg.jpg 当歌词页背景，不再用远程原图）。
 * 不挡起播（取封面/歌词要额外请求，等它们会让「正在取播放地址」变慢）。
 */
const pushStreamMeta = async(info: LX.Music.MusicInfoOnline, sid: string) => {
  try {
    const assets = await collectAssetsWithin(info)
    const picUrl = assets.picUrl && /^https?:\/\//i.test(assets.picUrl) ? assets.picUrl : ''
    const lyric = assets.lyric ? truncateUtf8(assets.lyric, 8000) : ''
    if (picUrl || lyric) await reply({ type: 'online_meta', id: info.id, sid, picUrl, lyric })
    if (picUrl) void pushWatchBg(sid, picUrl)
  } catch (e: any) {
    console.log('[watchOnline] meta failed:', e?.message ?? e)
  }
}

/**
 * 下载直链回包之后补发封面地址 / 歌词（online_dl_meta）+ 模糊背景（online_bg）。
 * 拿到 URL 就立刻回 online_dl_res 开始下载，这些附属文件后到，手表按 sid 存起来，收尾写盘时用。
 */
const pushDlMeta = async(info: LX.Music.MusicInfoOnline, sid: string) => {
  try {
    const assets = await collectAssetsWithin(info)
    const picUrl = assets.picUrl && /^https?:\/\//i.test(assets.picUrl) ? assets.picUrl : ''
    const lyric = assets.lyric ? truncateUtf8(assets.lyric, 8000) : ''
    if (picUrl || lyric) await reply({ type: 'online_dl_meta', id: info.id, sid, picUrl, lyric })
    if (picUrl) void pushWatchBg(sid, picUrl)
  } catch (e: any) {
    console.log('[watchOnline] dl meta failed:', e?.message ?? e)
  }
}

/** 取播放地址（带 8s 超时）：音源响应慢时明确回原因，让手表立刻提示/重试，而不是空等 12s */
const fetchMusicUrl = async(info: LX.Music.MusicInfoOnline): Promise<string> => {
  return await getMusicUrlWithin(info, URL_TIMEOUT, '取播放地址超时（音源响应慢）')
}

const handleUrl = async(msg: any) => {
  const echo = echoIds(msg)
  const info = lookupSong(msg)
  if (!info) {
    await reply({ type: 'online_url_res', ...echo, url: '', err: '歌曲信息已过期，请重新搜索或回到「我喜欢」刷新一下' })
    return
  }
  const sid = String(msg.sid || watchSongId(info))
  try {
    const url = await fetchMusicUrl(info)
    await reply({ type: 'online_url_res', id: msg.id ?? info.id, sid, url, ext: extOf(url) })
    if (url) void pushStreamMeta(info, sid)
  } catch (e: any) {
    const msgText = e?.message ?? '取播放地址失败'
    console.log('[watchOnline] url failed:', msgText)
    await reply({ type: 'online_url_res', ...echo, url: '', err: msgText })
  }
}

/** 路线 A：拿到直链立刻回包（封面/歌词/模糊背景随后补帧），音频由手表自己用系统 fetch 下载并落盘 */
const handleDl = async(msg: any) => {
  const echo = echoIds(msg)
  const info = lookupSong(msg)
  if (!info) {
    await reply({ type: 'online_dl_res', ...echo, url: '', err: '歌曲信息已过期，请重新搜索或回到「我喜欢」刷新一下' })
    return
  }
  const sid = String(msg.sid || watchSongId(info))
  try {
    const url = await fetchMusicUrl(info)
    if (!url) {
      await reply({ type: 'online_dl_res', id: msg.id ?? info.id, sid, url: '', err: '没有拿到下载地址' })
      return
    }
    // 不再等封面/歌词：以前 Promise.all 卡在歌词上（还要强刷一轮、无超时），直链明明好了手表却一直「正在向手机要下载地址」
    await reply({ type: 'online_dl_res', id: msg.id ?? info.id, sid, url, ext: extOf(url) })
    void pushDlMeta(info, sid)
  } catch (e: any) {
    const msgText = e?.message ?? '取下载地址失败'
    console.log('[watchOnline] dl failed:', msgText)
    await reply({ type: 'online_dl_res', ...echo, url: '', err: msgText })
  }
}

/**
 * 手表直连下载失败后的兜底：不再用手机蓝牙分块推文件，而是重新取一条直链再推给手表
 * （同一首只让手表自动兜底一次，避免死循环）。
 * 先立即回「已受理」（手表据此结束等待），处理完再回 final 帧带出失败原因。
 */
const handleSend = async(msg: any) => {
  const echo = echoIds(msg)
  const info = lookupSong(msg) ?? getPushedWatchInfo(String(msg.sid || msg.id || ''))
  if (!info) {
    await reply({ type: 'online_send_res', ...echo, ok: false, err: '歌曲信息已过期，请重新搜索或回到「我喜欢」刷新一下' })
    toast('手表要的那首歌信息已过期，请回到「我喜欢」重新刷新')
    return
  }
  const sid = String(msg.sid || watchSongId(info))
  await reply({ type: 'online_send_res', id: msg.id ?? info.id, sid, ok: true, accepted: true })
  try {
    await pushDirectToWatch(info)
    await reply({ type: 'online_send_res', id: msg.id ?? info.id, sid, ok: true, final: true })
  } catch (e: any) {
    const msgText = e?.message ?? '取下载地址失败'
    console.log('[watchOnline] resend direct failed:', msgText)
    await reply({ type: 'online_send_res', id: msg.id ?? info.id, sid, ok: false, final: true, err: msgText })
  }
}

/* ---------------- 自动补同步模糊背景（手机侧处理，手表只收发小帧） ---------------- */

const BG_AUTO_COOLDOWN = 15000
const BG_AUTO_MAX = 40
let bgAutoRunning = false
let bgAutoAt = 0

const normText = (s: unknown) => String(s || '').toLowerCase().replace(/\s+/g, '')
const splitSingers = (s: unknown) => String(s || '').toLowerCase().split(/[、,&;；/|,，]+/).map(normText).filter(Boolean)

const pickBgMatch = (list: LX.Music.MusicInfoOnline[], name: string, singer: string) => {
  const nn = normText(name)
  if (!nn) return null
  const st = splitSingers(singer)
  let sameName: LX.Music.MusicInfoOnline | null = null
  for (const it of list || []) {
    if (!it || normText(it.name) !== nn) continue
    if (!sameName) sameName = it
    if (!st.length) return it
    const its = String(it.singer || '').toLowerCase()
    if (st.some((x) => its.includes(x))) return it
  }
  return st.length ? null : sameName
}

/** 手机侧给手表某首缺背景的歌找封面地址：先用当前会话缓存，找不到再按歌名/歌手向音源查一次 */
const resolveBgPic = async(song: { id: string, name?: string, singer?: string, source?: string }): Promise<string> => {
  let info = lookupSong({ sid: song.id, id: song.id }) ?? getPushedWatchInfo(song.id)
  if (info) {
    const a = await collectAssetsWithin(info)
    if (a.picUrl && /^https?:\/\//i.test(a.picUrl)) return a.picUrl
  }
  const name = String(song.name || '').trim()
  const src = String(song.source || '').trim()
  if (!name || src === 'local') return ''
  const q = (name + ' ' + String(song.singer || '')).trim()
  const ids = searchSourceIds()
  const order = (src && ids.includes(src)) ? [src, ...ids.filter((x) => x !== src)] : ids
  for (const sid of order.slice(0, 3)) {
    const r = await searchOneSource(sid, q)
    const hit = pickBgMatch(r.list, name, String(song.singer || ''))
    if (!hit) continue
    const a = await collectAssetsWithin(hit)
    if (a.picUrl && /^https?:\/\//i.test(a.picUrl)) return a.picUrl
  }
  return ''
}

/**
 * 手表打开应用发 online_ping 时调用：列出表里缺背景的歌，手机上烘好模糊图后逐首补发 online_bg。
 * 只做后台小帧发送，不在手表端做图片处理/批量遍历，避免手表内存吃紧或重启。
 */
const autoSyncWatchBg = async() => {
  if (bgAutoRunning) return
  const now = Date.now()
  if (now - bgAutoAt < BG_AUTO_COOLDOWN) return
  bgAutoAt = now
  bgAutoRunning = true
  try {
    const songs = await listWatchSongs()
    const missing = (songs || []).filter((s) => s && s.id && !s.hasBg && String(s.source || '') !== 'local')
    for (const song of missing.slice(0, BG_AUTO_MAX)) {
      try {
        const picUrl = await resolveBgPic(song)
        if (!picUrl) continue
        const data = await makeWatchBg(picUrl)
        if (!data) continue
        await sendRawToWatch({ type: 'online_bg', sid: song.id, data })
        await new Promise((resolve) => setTimeout(resolve, 120))
      } catch (e: any) {
        console.log('[watchOnline] auto bg failed:', e?.message ?? e)
      }
    }
  } catch (e: any) {
    console.log('[watchOnline] auto bg list failed:', e?.message ?? e)
  } finally {
    bgAutoRunning = false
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
    case 'online_ping':
      // 手表探活/打开应用：回一帧 online_pong，并后台自动补推手表缺失的模糊背景
      void reply({ type: 'online_pong' })
      void autoSyncWatchBg()
      break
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
    case 'online_asset_req':
      void handleAssetReq(msg)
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
