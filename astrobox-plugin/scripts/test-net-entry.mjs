import { searchSongs, getPlayUrl, getMeta } from '../src/sources.mjs'
export async function run(q, source) {
  try {
    const r = await searchSongs(q, source || 'all')
    const first = r.items && r.items[0]
    let url = ''
    let lyric = 0
    let pic = false
    if (first) {
      url = await getPlayUrl(first)
      const m = await getMeta(first)
      lyric = (m.lyric || '').length
      pic = !!m.picUrl
    }
    return JSON.stringify({ ok: true, count: r.items.length, err: r.err || '', first: first && { name: first.name, source: first.source }, url: !!url, lyric, pic })
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e && e.stack || e) })
  }
}
