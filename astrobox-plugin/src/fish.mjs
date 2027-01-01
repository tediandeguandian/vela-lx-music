/**
 * fish_music 洛雪音源适配层（构建期转写）。
 * 原脚本只依赖 globalThis.lx 的 request/on/send/env/version，这里把 request 映射到 WASI fetch。
 */
import { runFishSource } from './fish-script.generated.mjs'
import { fetchAny } from './fetch-compat.mjs'

let runtime = null

function mapHeaders(headers) {
  const out = {}
  if (!headers) return out
  try {
    if (typeof headers.forEach === 'function') {
      headers.forEach((v, k) => { out[String(k).toLowerCase()] = String(v) })
      return out
    }
    for (const [k, v] of Object.entries(headers)) if (v != null) out[String(k).toLowerCase()] = String(v)
  } catch {}
  return out
}

function fishRequest(url, opts = {}, callback = null) {
  const method = String(opts.method || 'GET').toUpperCase()
  const timeout = Math.max(1000, Number(opts.timeout) || 8000)
  let body = opts.body
  if (opts.form && typeof opts.form === 'object') {
    const usp = new URLSearchParams()
    for (const [k, v] of Object.entries(opts.form)) if (v != null) usp.append(k, String(v))
    body = usp.toString()
  }
  if (body != null && typeof body !== 'string') {
    try { body = typeof body === 'object' && !(body instanceof ArrayBuffer) ? JSON.stringify(body) : String(body) } catch { body = String(body) }
  }
  const headers = mapHeaders(opts.headers)
  if (method === 'GET' || method === 'HEAD') body = undefined

  let finished = false
  let timer = null
  const ctrl = new AbortController()
  const finish = (err, resp) => {
    if (finished) return
    finished = true
    if (timer) clearTimeout(timer)
    if (typeof callback === 'function') {
      try { callback(err, resp) } catch {}
    }
  }

  const run = async (useHeaders) => {
    const h = useHeaders ? headers : {}
    const res = await fetchAny(url, { method, headers: h, body, redirect: 'follow', signal: ctrl.signal })
    const text = opts.binary ? await res.text() : await res.text()
    return { statusCode: res.status, status: res.status, headers: mapHeaders(res.headers), body: text }
  }

  timer = setTimeout(() => {
    try { ctrl.abort() } catch {}
    finish(new Error(`request timeout: ${timeout}ms`))
  }, timeout)

  ;(async () => {
    try {
      let resp
      try {
        resp = await run(true)
      } catch (e) {
        // 个别 fetch 实现不允许设置 Cookie/Referer 等头时去掉自定义头再试一次
        if (String(e?.name || '') === 'AbortError' || !Object.keys(headers).length) throw e
        resp = await run(false)
      }
      finish(null, resp)
    } catch (e) {
      finish(e)
    }
  })()
}

function createRuntime() {
  let requestHandler = null
  let inited = null
  const lx = {
    EVENT_NAMES: { request: 'request', inited: 'inited', updateAlert: 'updateAlert' },
    on(name, handler) {
      if (name === 'request' && typeof handler === 'function') requestHandler = handler
    },
    send(name, data) {
      if (name === 'inited') inited = data || null
    },
    request: fishRequest,
    env: 'desktop',
    version: '2.0.0',
  }
  runFishSource(lx)
  if (!requestHandler || !inited?.sources) throw new Error('fish_music 音源初始化失败')
  return { sources: inited.sources, requestHandler }
}

export function getFish() {
  if (!runtime) {
    try { runtime = createRuntime() } catch (e) {
      runtime = { error: String(e?.message || e || 'fish_music 初始化失败'), sources: {}, requestHandler: null }
    }
  }
  return runtime
}

export function fishSourceIds() {
  return Object.keys(getFish().sources || {})
}

export function fishSourceNames() {
  const out = {}
  for (const [id, meta] of Object.entries(getFish().sources || {})) out[id] = String(meta?.name || id)
  return out
}

function fishMusicInfo(item, source) {
  const id = String(item.id ?? '')
  const name = String(item.name || '')
  const singer = String(item.singer || '')
  const base = { ...item, id, name, singer }
  if (source === 'kw') return { ...base, songmid: String(item.songmid || id) }
  if (source === 'wy') return { ...base, songmid: String(item.songmid || id), id }
  if (source === 'kg') return { ...base, hash: String(item.hash || id), filename: String(item.filename || `${name} - ${singer}`) }
  if (source === 'tx') return { ...base, songmid: String(item.songmid || id) }
  if (source === 'mg') return { ...base, copyrightId: String(item.copyrightId || id), songmid: String(item.songmid || id) }
  return base
}

/** 调 fish_music 的 musicUrl action；返回可直接播放的 URL 字符串 */
export async function fishPlayUrl(item, quality = '128k') {
  const rt = getFish()
  if (!rt?.requestHandler) throw new Error(rt?.error || 'fish_music 未初始化')
  const source = String(item?.source || '')
  const info = fishMusicInfo(item, source)
  const types = [quality, '320k', '128k'].filter((v, i, a) => a.indexOf(v) === i)
  let lastErr = null
  for (const type of types) {
    let timer = null
    try {
      const p = Promise.resolve(rt.requestHandler({
        action: 'musicUrl',
        source,
        info: { type, musicInfo: info },
      }))
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`fish_music 解析超时（${source}/${type}）`)), 9000)
      })
      const url = await Promise.race([p, timeout])
      if (url && /^https?:\/\//i.test(String(url))) return String(url)
      lastErr = new Error('fish_music 未返回有效直链')
    } catch (e) {
      lastErr = e
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  throw lastErr || new Error('fish_music 解析失败')
}
