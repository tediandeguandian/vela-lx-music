/**
 * @system.* 接口在这块固件上有两种形态：
 *   1. 老式 success/fail 回调；
 *   2. 只返回 Promise，传了 success 也不回调（实测拿不到任何 success）。
 * 这里统一成 (ok, data) 回调，两种形态都能拿到结果；调用抛错也走 fail 分支。
 */
export function invoke(fn, obj, cb) {
  let done = false
  const doneOk = (data) => { if (!done) { done = true; cb(true, data) } }
  const doneFail = (data) => { if (!done) { done = true; cb(false, data) } }
  const opts = Object.assign({}, obj || {})
  opts.success = (d) => doneOk(d)
  opts.fail = (d, code) => doneFail({ data: d, code })
  try {
    const r = fn(opts)
    if (r && typeof r.then === 'function') {
      r.then((d) => doneOk(d)).catch((e) => doneFail(e))
    }
  } catch (e) {
    doneFail(e)
  }
}
