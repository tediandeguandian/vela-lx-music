/**
 * 插件内置音源：酷我（kw）与网易云（wy）。
 * 纯 JS，不依赖 DOM / Node，可在 ComponentizeJS（SpiderMonkey）与 Node 18+ 中运行。
 * 只负责搜歌、取直链、取封面/歌词，不涉及任何登录态或付费接口。
 */

import { fishPlayUrl } from './fish.mjs'
import { fetchAny } from './fetch-compat.mjs'

export const SOURCES = ['kw', 'wy', 'kg', 'tx', 'mg']
export const SOURCE_NAMES = { kw: '酷我音乐', wy: '网易音乐', kg: '酷狗音乐', tx: 'QQ音乐', mg: '咪咕音乐' }

const UA_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/** 32 位 FNV-1a，与手机端 watchSongId 完全一致：'lx' + base36 */
export function sidOf(source, id) {
  const input = `${source ?? ''}_${id ?? ''}`
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return 'lx' + (h >>> 0).toString(36)
}

export function formatInterval(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

export function extOf(url) {
  const m = /\.(mp3|flac|m4a|aac|wav|ogg|ape)(?:$|\?)/i.exec(String(url || ''))
  return m ? m[1].toLowerCase() : 'mp3'
}

/** 按 UTF-8 字节截断（手表单帧约 12KB，歌词最多 8000 字节） */
export function truncateUtf8(s, maxBytes = 8000) {
  const str = String(s ?? '')
  let out = ''
  let bytes = 0
  for (const ch of str) {
    const cp = ch.codePointAt(0)
    const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    if (bytes + size > maxBytes) break
    out += ch
    bytes += size
  }
  return out
}

function withTimeout(promise, ms, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label || `请求超时（${ms}ms）`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

async function httpText(url, { headers = {}, timeout = 6500, redirect = 'follow', method = 'GET' } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeout)
  try {
    let res
    try {
      res = await fetchAny(url, { method, headers, redirect, signal: ctrl.signal })
    } catch (e) {
      // 个别运行时禁止设置 User-Agent/Referer；去掉自定义头再试一次
      if (Object.keys(headers).length) {
        res = await fetchAny(url, { method, headers: {}, redirect, signal: ctrl.signal })
      } else {
        throw e
      }
    }
    const text = await res.text()
    return { res, text }
  } finally {
    clearTimeout(timer)
  }
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
}

/** 酷我搜索接口返回的是单引号伪 JSON；转成严格 JSON 后解析 */
export function parseLooseJson(text) {
  const src = String(text ?? '').trim()
  if (!src) throw new Error('空响应')
  try {
    return JSON.parse(src)
  } catch {}
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === "'") {
      let j = i + 1
      let s = '"'
      let closed = false
      while (j < src.length) {
        const d = src[j]
        if (d === '\\') {
          const n = src[j + 1]
          if (n === "'") { s += "'"; j += 2; continue }
          if (n === '"') { s += '\\"'; j += 2; continue }
          s += '\\' + (n ?? '')
          j += 2
          continue
        }
        if (d === "'") { s += '"'; j++; closed = true; break }
        if (d === '"') { s += '\\"'; j++; continue }
        if (d === '\n') { s += '\\n'; j++; continue }
        if (d === '\r') { j++; continue }
        s += d
        j++
      }
      if (!closed) s += '"'
      out += s
      i = j
    } else {
      out += c
      i++
    }
  }
  return JSON.parse(out)
}

function cleanName(s) {
  return decodeEntities(s).replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
}

function absUrl(base, u) {
  try { return new URL(u, base).href } catch { return u || '' }
}

/* ---------------- 酷我 ---------------- */

export async function searchKw(q, limit = 20) {
  const url = `https://search.kuwo.cn/r.s?all=${encodeURIComponent(q)}&ft=music&itemset=web_2013&client=kt&pn=0&rn=${limit}&rformat=json&encoding=utf8`
  const { text } = await httpText(url, {
    headers: { 'User-Agent': UA_MOBILE, Referer: 'https://www.kuwo.cn/' },
    timeout: 5500,
  })
  const data = parseLooseJson(text)
  const list = Array.isArray(data?.abslist) ? data.abslist : []
  const out = []
  for (const it of list) {
    const rawRid = String(it.MUSICRID || it.DC_TARGETID || it.MP3RID || '')
    const id = rawRid.replace(/^MUSIC_/i, '').replace(/^MP3_/i, '').trim()
    if (!id) continue
    const name = cleanName(it.NAME || it.SONGNAME || '')
    const singer = cleanName(it.ARTIST || '')
    if (!name) continue
    const picShort = String(it.web_albumpic_short || '').replace(/^\/+/, '')
    out.push({
      id,
      name,
      singer: singer || '未知歌手',
      source: 'kw',
      interval: formatInterval(it.DURATION),
      sid: sidOf('kw', id),
      picUrl: picShort ? `https://img1.kuwo.cn/star/albumcover/${picShort}` : '',
    })
  }
  return out
}

export async function getKwUrl(id) {
  const rid = `MUSIC_${String(id).replace(/^MUSIC_/i, '')}`
  const url = `https://antiserver.kuwo.cn/anti.s?type=convert_url&format=mp3&response=url&rid=${encodeURIComponent(rid)}`
  const { text } = await httpText(url, { headers: { 'User-Agent': UA_MOBILE }, timeout: 5500 })
  const got = String(text || '').trim()
  if (/^https?:\/\//i.test(got)) return got
  return ''
}

function lrcFromKw(lrclist) {
  const rows = Array.isArray(lrclist) ? lrclist : []
  const lines = []
  for (const row of rows) {
    const t = Number(row?.time)
    const text = String(row?.lineLyric ?? '').trim()
    if (!Number.isFinite(t) || !text) continue
    const m = Math.floor(t / 60)
    const s = (t - m * 60).toFixed(2).padStart(5, '0')
    lines.push(`[${String(m).padStart(2, '0')}:${s}]${text}`)
  }
  return lines.join('\n')
}

export async function getKwMeta(id, fallbackItem = null) {
  const mid = String(id).replace(/^MUSIC_/i, '')
  let picUrl = ''
  let lyric = ''
  // 这个接口偶发返回 data:null，换 reqId 稍等重试 4 次；总耗时仍远小于手表 12s 超时
  for (let attempt = 0; attempt < 4 && !lyric; attempt++) {
    if (attempt > 0) { try { await new Promise((r) => setTimeout(r, 180)) } catch {} }
    try {
      const url = `https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(mid)}&httpsStatus=1&reqId=${Date.now()}_${attempt}`
      const { text } = await httpText(url, {
        headers: { 'User-Agent': UA_MOBILE, Referer: 'https://m.kuwo.cn/' },
        timeout: 4500,
      })
      const data = JSON.parse(text)?.data
      if (data) {
        picUrl = String(data.songinfo?.pic || '').trim()
        if (/starheads|star\/starhead/i.test(picUrl)) picUrl = ''
        lyric = lrcFromKw(data.lrclist)
      }
    } catch {}
  }

  // 酷我歌词接口偶尔返回空：用歌名/歌手到网易云补歌词与封面（只补附属信息，不影响播放）
  if ((!lyric || !picUrl) && fallbackItem?.name) {
    try {
      const q = `${fallbackItem.name} ${fallbackItem.singer || ''}`.trim()
      const hits = await searchWy(q, 5)
      const pick = pickBestMatch(hits, fallbackItem.name, fallbackItem.singer)
      if (pick) {
        const wy = await getWyMeta(pick.id)
        if (!lyric && wy.lyric) lyric = wy.lyric
        if (!picUrl && wy.picUrl) picUrl = wy.picUrl
      }
    } catch {}
  }
  return { picUrl, lyric: truncateUtf8(lyric, 8000) }
}

/* ---------------- 网易云 ---------------- */

export async function searchWy(q, limit = 20) {
  const url = `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=1&offset=0&total=true&limit=${limit}`
  const { text } = await httpText(url, {
    headers: { 'User-Agent': UA_PC, Referer: 'https://music.163.com/' },
    timeout: 5500,
  })
  const data = JSON.parse(text)
  const songs = Array.isArray(data?.result?.songs) ? data.result.songs : []
  const out = []
  for (const it of songs) {
    if (!it?.id) continue
    const id = String(it.id)
    const artist = Array.isArray(it.artists) ? it.artists.map((a) => a?.name).filter(Boolean).join('/') : ''
    const dur = Number(it.duration) || 0
    out.push({
      id,
      name: cleanName(it.name || ''),
      singer: cleanName(artist) || '未知歌手',
      source: 'wy',
      interval: formatInterval(dur > 10000 ? dur / 1000 : dur),
      sid: sidOf('wy', id),
      picUrl: String(it.album?.picUrl || '').replace(/^http:\/\//i, 'https://'),
    })
  }
  return out
}

export async function getWyUrl(id) {
  const sid = String(id)
  const url = `https://music.163.com/song/media/outer/url?id=${encodeURIComponent(sid)}.mp3`
  const { res } = await httpText(url, {
    headers: { 'User-Agent': UA_PC, Referer: 'https://music.163.com/' },
    timeout: 5500,
    redirect: 'manual',
  })
  const loc = res.headers.get('location') || res.headers.get('Location') || ''
  if (loc) {
    const out = absUrl(url, loc)
    if (!/music\.163\.com\/(404|error)/i.test(out)) return out
  }
  const ct = String(res.headers.get('content-type') || '').toLowerCase()
  if (res.status === 200 && /audio|mpeg|octet-stream/.test(ct)) return url
  return ''
}

export async function getWyMeta(id) {
  const sid = String(id)
  let picUrl = ''
  let lyric = ''
  const headers = { 'User-Agent': UA_PC, Referer: 'https://music.163.com/' }
  try {
    const r = await httpText(`https://music.163.com/api/song/detail?ids=%5B${encodeURIComponent(sid)}%5D`, { headers, timeout: 4500 })
    const song = JSON.parse(r.text)?.songs?.[0]
    picUrl = String(song?.album?.picUrl || '').replace(/^http:\/\//i, 'https://')
  } catch {}
  try {
    const r = await httpText(`https://music.163.com/api/song/lyric?id=${encodeURIComponent(sid)}&lv=1&tv=-1`, { headers, timeout: 4500 })
    const d = JSON.parse(r.text)
    lyric = String(d?.lrc?.lyric || '')
    if (!lyric) lyric = String(d?.klyric?.lyric || '')
  } catch {}
  return { picUrl, lyric: truncateUtf8(lyric, 8000) }
}

/* ---------------- 酷狗（kg） ---------------- */

export async function searchKg(q, limit = 20) {
  const url = `https://songsearch.kugou.com/song_search_v2?keyword=${encodeURIComponent(q)}&page=1&pagesize=${limit}&platform=WebFilter&userid=-1&clientver=2000&iscorrection=1&privilege_filter=0&filter=10&area_code=1&tag=1&sver=5`
  const { text } = await httpText(url, {
    headers: { 'User-Agent': UA_PC, Referer: 'https://www.kugou.com/' },
    timeout: 5500,
  })
  const data = JSON.parse(text)
  const list = Array.isArray(data?.data?.lists) ? data.data.lists : []
  const out = []
  for (const it of list) {
    const hash = String(it.FileHash || it.HQFileHash || it.SQFileHash || '').trim()
    if (!hash) continue
    const name = cleanName(it.SongName || it.OriSongName || '')
    if (!name) continue
    const singer = cleanName(it.SingerName || '') || '未知歌手'
    const img = String(it.Image || it.AlbumImage || '').replace(/\{size\}/g, '400').replace(/^http:\/\//i, 'https://')
    out.push({
      id: hash,
      hash,
      filename: cleanName(it.FileName || `${name} - ${singer}`),
      name,
      singer,
      source: 'kg',
      interval: formatInterval(it.Duration || it.HQDuration || it.SQDuration),
      sid: sidOf('kg', hash),
      picUrl: img,
    })
    if (out.length >= limit) break
  }
  return out
}

export async function getKgMeta(item) {
  const hash = String(item?.id || '')
  if (!hash) return { picUrl: '', lyric: '' }
  const headers = { 'User-Agent': UA_MOBILE, Referer: 'https://m.kugou.com/' }
  const [infoRes, lrcRes] = await Promise.allSettled([
    httpText(`https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${encodeURIComponent(hash)}`, { headers, timeout: 4500 }),
    httpText(`https://m.kugou.com/app/i/krc.php?cmd=100&hash=${encodeURIComponent(hash)}&timelength=240000`, { headers, timeout: 4500 }),
  ])
  let picUrl = ''
  let lyric = ''
  if (infoRes.status === 'fulfilled') {
    try {
      const data = JSON.parse(infoRes.value.text)
      picUrl = String(data?.album_img || '').replace(/\{size\}/g, '400').replace(/^http:\/\//i, 'https://')
      if (picUrl && item?.picUrl && !picUrl) picUrl = item.picUrl
    } catch {}
  }
  if (!picUrl && item?.picUrl) picUrl = item.picUrl
  if (lrcRes.status === 'fulfilled') {
    const t = String(lrcRes.value.text || '').trim()
    if (t.startsWith('[') && !/<html/i.test(t)) lyric = t
  }
  return { picUrl, lyric: truncateUtf8(lyric, 8000) }
}

/* ---------------- QQ 音乐（tx） ---------------- */

export async function searchTx(q, limit = 20) {
  const url = `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=${encodeURIComponent(q)}&format=json`
  const { text } = await httpText(url, {
    headers: { 'User-Agent': UA_PC, Referer: 'https://y.qq.com/' },
    timeout: 5500,
  })
  const data = JSON.parse(text)
  const list = Array.isArray(data?.data?.song?.itemlist) ? data.data.song.itemlist : []
  const out = []
  const seen = new Set()
  for (const it of list) {
    const mid = String(it.mid || it.songmid || '').trim()
    if (!mid || seen.has(mid)) continue
    seen.add(mid)
    const name = cleanName(it.name || '')
    if (!name) continue
    out.push({
      id: mid,
      songmid: mid,
      name,
      singer: cleanName(it.singer || '') || '未知歌手',
      source: 'tx',
      interval: '00:00',
      sid: sidOf('tx', mid),
      picUrl: '',
    })
    if (out.length >= limit) break
  }
  return out
}

const txCache = new Map()
async function getTxInfo(id) {
  const mid = String(id || '').trim()
  if (!mid) throw new Error('missing tx songmid')
  const cached = txCache.get(mid)
  if (cached && Date.now() - cached.at < 120000) return cached.data
  const url = `https://api.xunhuisi.store/API/QQMusic/Song.php?mid=${encodeURIComponent(mid)}&type=json&quality=128`
  const { text } = await httpText(url, {
    headers: { 'User-Agent': UA_PC, Referer: 'https://y.qq.com/' },
    timeout: 5500,
  })
  const data = JSON.parse(text)
  if (Number(data?.code) !== 200 || !data?.music_url) throw new Error(String(data?.msg || 'QQ 音乐暂时无法播放'))
  txCache.set(mid, { at: Date.now(), data })
  if (txCache.size > 24) {
    const first = txCache.keys().next().value
    if (first) txCache.delete(first)
  }
  return data
}

export async function getTxUrl(id) {
  const data = await getTxInfo(id)
  return String(data?.music_url || '')
}

export async function getTxMeta(item) {
  const mid = String(item?.id || '')
  let picUrl = ''
  let lyric = ''
  try {
    const data = await getTxInfo(mid)
    picUrl = String(data?.cover || '').replace(/^http:\/\//i, 'https://')
    lyric = String(data?.lyric || '')
  } catch {}
  const headers = { 'User-Agent': UA_PC, Referer: 'https://y.qq.com/' }
  if (!picUrl) {
    try {
      const r = await httpText(`https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${encodeURIComponent(mid)}&format=json`, { headers, timeout: 4500 })
      const song = JSON.parse(r.text)?.data?.[0]
      const albumMid = String(song?.album?.mid || '')
      if (albumMid) picUrl = `https://y.qq.com/music/photo_new/T002R300x300M000${albumMid}.jpg`
    } catch {}
  }
  if (!lyric) {
    try {
      const r = await httpText(`https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(mid)}&format=json&nobase64=1`, { headers, timeout: 4500 })
      lyric = String(JSON.parse(r.text)?.lyric || '')
    } catch {}
  }
  return { picUrl, lyric: truncateUtf8(lyric, 8000) }
}

/* ---------------- 咪咕音乐（mg） ---------------- */

export async function searchMg(q, limit = 20) {
  const url = `https://pd.musicapp.migu.cn/MIGUM2.0/v1.0/content/search_all.do?ua=Android_migu&version=5.0.1&text=${encodeURIComponent(q)}&pageNo=1&pageSize=${limit}&searchSwitch=%7B%22song%22%3A1%7D`
  const { text } = await httpText(url, {
    headers: { 'User-Agent': UA_PC, Referer: 'https://music.migu.cn/' },
    timeout: 5500,
  })
  const data = JSON.parse(text)
  const list = Array.isArray(data?.songResultData?.result) ? data.songResultData.result : []
  const out = []
  for (const it of list) {
    const id = String(it.copyrightId || it.id || '').trim()
    if (!id) continue
    const name = cleanName(it.name || it.songName || '')
    if (!name) continue
    const singer = Array.isArray(it.singers) ? it.singers.map((x) => cleanName(x?.name || '')).filter(Boolean).join('/') : ''
    let picUrl = ''
    const imgs = Array.isArray(it.imgItems) ? it.imgItems : []
    const pick = imgs.find((x) => /^(02|03|01)$/.test(String(x?.imgSizeType || ''))) || imgs[0]
    if (pick?.img && !/\.webp(\?|$)/i.test(pick.img)) picUrl = String(pick.img).replace(/^http:\/\//i, 'https://')
    out.push({
      id,
      copyrightId: id,
      songmid: id,
      name,
      singer: singer || '未知歌手',
      source: 'mg',
      interval: '00:00',
      sid: sidOf('mg', id),
      picUrl,
      lyricUrl: String(it.lyricUrl || ''),
    })
    if (out.length >= limit) break
  }
  return out
}

export async function getMgMeta(item) {
  let lyric = ''
  const lyricUrl = String(item?.lyricUrl || '')
  if (lyricUrl) {
    try {
      const { text } = await httpText(lyricUrl, {
        headers: { 'User-Agent': UA_MOBILE, Referer: 'https://music.migu.cn/' },
        timeout: 4500,
      })
      const t = String(text || '').trim()
      if (t.startsWith('[') && !/<html/i.test(t)) lyric = t
    } catch {}
  }
  return { picUrl: item?.picUrl || '', lyric: truncateUtf8(lyric, 8000) }
}

/* ---------------- 统一出口 ---------------- */

function normText(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, '')
}

function pickBestMatch(list, name, singer) {
  const nn = normText(name)
  const ss = String(singer || '').toLowerCase().split(/[、,&;；/|,，]+/).map(normText).filter(Boolean)
  let sameName = null
  for (const it of list || []) {
    if (!it || normText(it.name) !== nn) continue
    if (!sameName) sameName = it
    const its = String(it.singer || '').toLowerCase()
    if (ss.some((x) => its.includes(x))) return it
  }
  return sameName
}

export function mergeInterleave(lists, max = 40) {
  const out = []
  const seen = new Set()
  const maxLen = Math.max(0, ...lists.map((l) => l.length))
  for (let i = 0; i < maxLen && out.length < max; i++) {
    for (const list of lists) {
      const it = list[i]
      if (!it) continue
      const k = `${it.source}_${it.id}`
      if (seen.has(k)) continue
      seen.add(k)
      out.push(it)
      if (out.length >= max) break
    }
  }
  return out
}

/**
 * 搜索：source 可为 all / kw / wy。返回最多 40 条，由调用方按 20 条分页。
 * 单个源失败不影响另一个源；全部失败或为空时带 err 文案给手表提示。
 */
export async function searchSongs(q, source = 'all') {
  const text = String(q || '').trim()
  if (!text) return { items: [], err: '没有关键字' }
  const want = source && source !== 'all' ? [source] : SOURCES
  // 每个源单独限时，先到先得：单个源卡住不能拖垮其它源的结果
  const ONE_SOURCE_MS = 3500
  const tasks = want.map((src) => {
    const run = (async () => {
      try {
        if (src === 'kw') return { src, list: await searchKw(text, 20), err: '' }
        if (src === 'wy') return { src, list: await searchWy(text, 20), err: '' }
        if (src === 'kg') return { src, list: await searchKg(text, 20), err: '' }
        if (src === 'tx') return { src, list: await searchTx(text, 20), err: '' }
        if (src === 'mg') return { src, list: await searchMg(text, 20), err: '' }
        return { src, list: [], err: `不支持的歌曲来源：${src}` }
      } catch (e) {
        return { src, list: [], err: String(e?.message || e || '搜索失败') }
      }
    })()
    const timer = new Promise((resolve) => {
      setTimeout(() => resolve({ src, list: [], err: 'timeout' }), ONE_SOURCE_MS)
    })
    return Promise.race([run, timer])
  })
  const settled = await Promise.all(tasks)
  const good = settled.filter((r) => r.list.length)
  let items = mergeInterleave(good.map((r) => r.list), 40)
  if (items.length) return { items, err: '' }
  // 全失败时再用最简单的两源串行兜底一次（规避并发首次联网授权/连接被宿主串行化的问题）
  if (want.length > 1) {
    const fallback = []
    try { fallback.push(...await withTimeout(searchKw(text, 20), 3000, 'timeout')) } catch {}
    if (!fallback.length) {
      try { fallback.push(...await withTimeout(searchWy(text, 20), 3000, 'timeout')) } catch {}
    }
    if (fallback.length) return { items: fallback.slice(0, 20), err: '' }
  }
  const firstErr = settled.map((r) => r.err).find((e) => e && !/timeout/i.test(e))
  const anyTimeout = settled.some((r) => /timeout|超时/i.test(r.err || ''))
  const detail = settled.filter((r) => r.err).map((r) => `${SOURCE_NAMES[r.src] || r.src}:${r.err}`).join('；')
  return {
    items: [],
    err: firstErr ? `搜索失败：${detail || firstErr}` : (anyTimeout ? '搜索超时，请稍后重试' : '没有搜到相关歌曲，换个关键词试试'),
  }
}

export async function getPlayUrl(item) {
  if (!item || !item.id) return ''
  const id = String(item.id)
  const source = String(item.source || '')
  // QQ 音乐走 fish_music 同款巡回寺接口，通常 1 秒内返回，避免脚本内部多级兜底耗时过长
  if (source === 'tx') {
    try {
      const u = await getTxUrl(id)
      if (u && /^https?:\/\//i.test(u)) return u
    } catch {}
  }
  // fish_music 洛雪音源脚本（转写后）：五源统一解析
  try {
    const u = await fishPlayUrl(item, '128k')
    if (u && /^https?:\/\//i.test(u)) return u
  } catch {}
  // 兜底：插件原内置直链
  try {
    if (source === 'kw') {
      const u = await getKwUrl(id)
      if (u) return u
    }
    if (source === 'wy') return await getWyUrl(id)
  } catch {}
  return ''
}

export async function getMeta(item) {
  if (!item || !item.id) return { picUrl: '', lyric: '' }
  const source = String(item.source || '')
  try {
    if (source === 'kw') {
      const m = await withTimeout(getKwMeta(item.id, item), 6500, 'asset_timeout')
      return m
    }
    if (source === 'wy') {
      const m = await withTimeout(getWyMeta(item.id), 6000, 'asset_timeout')
      if (!m.picUrl && item.picUrl) m.picUrl = item.picUrl
      return m
    }
    if (source === 'kg') {
      const m = await withTimeout(getKgMeta(item), 6000, 'asset_timeout')
      return m
    }
    if (source === 'tx') {
      const m = await withTimeout(getTxMeta(item), 6500, 'asset_timeout')
      return m
    }
    if (source === 'mg') {
      const m = await withTimeout(getMgMeta(item), 6000, 'asset_timeout')
      return m
    }
  } catch {}
  return { picUrl: item.picUrl || '', lyric: '' }
}
