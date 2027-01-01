/**
 * 兼容宿主的 TLS/WASI-HTTP：
 * - HTTPS 立即失败（如 NetworkError）→ 立即用同地址 http:// 重试；
 * - HTTPS 超过 1.2 秒未返回 → 并行发起 http://，两者谁先成功用谁；
 * 仅在网络层生效，不吞掉 HTTP 状态码错误。
 */
function firstSuccess(a, b) {
  return new Promise((resolve, reject) => {
    let pending = 2
    let lastErr = null
    const onOk = (v) => resolve(v)
    const onErr = (e) => {
      lastErr = e
      if (--pending === 0) reject(lastErr)
    }
    a.then(onOk, onErr)
    b.then(onOk, onErr)
  })
}

export async function fetchAny(url, opts) {
  const u = String(url)
  if (!/^https:\/\//i.test(u)) return await fetch(u, opts)
  const httpUrl = 'http://' + u.slice(8)
  const httpsP = fetch(u, opts)
  let timer = null
  try {
    const res = await Promise.race([
      httpsP,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('https-slow')), 1200)
      }),
    ])
    httpsP.catch(() => {})
    return res
  } catch {
    const httpP = fetch(httpUrl, opts)
    httpsP.catch(() => {})
    httpP.catch(() => {})
    return await firstSuccess(httpsP, httpP)
  } finally {
    if (timer) clearTimeout(timer)
  }
}
