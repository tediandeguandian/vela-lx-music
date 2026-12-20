/**
 * 存储空间查询：走 @system.device 的 getTotalStorage / getAvailableStorage。
 * 写法参照 MiBandBox 的 storage.ux：
 *  - 两个接口串行调用，不在原生回调里直接发起下一次原生调用（用 setTimeout 0 让出桥接），
 *    避免部分固件上并行/重入调用直接丢回调；
 *  - 不依赖 complete（有的固件只回 success / fail），拿到结果就收尾；
 *  - 加 1.8s 兜底定时器：两个接口都不回调时也要把结果交回去，否则调用方的消息队列会被卡死。
 * 固件不支持时 total/free 返回 0，调用方退化为「只报已用」。
 */
import device from '@system.device'

const num = (v) => {
  const n = Number(v)
  return isFinite(n) && n >= 0 ? n : 0
}

export function getStorage(cb) {
  let total = 0
  let free = 0
  let finished = false
  let timer = null

  const finish = () => {
    if (finished) return
    finished = true
    if (timer != null) {
      clearTimeout(timer)
      timer = null
    }
    if (cb) cb({ total, free })
  }

  // 兜底：超时直接按未上报处理
  try { timer = setTimeout(finish, 1800) } catch (e) {}

  const probeAvailable = () => {
    try {
      if (!device || typeof device.getAvailableStorage !== 'function') {
        finish()
        return
      }
      device.getAvailableStorage({
        success(d) {
          free = num(d && d.availableStorage)
          finish()
        },
        fail() { finish() }
      })
    } catch (e) {
      finish()
    }
  }

  try {
    if (!device || typeof device.getTotalStorage !== 'function') {
      finish()
      return
    }
    device.getTotalStorage({
      success(t) {
        total = num(t && t.totalStorage)
        // 下一个 tick 再调第二个接口，避免在原生回调栈里重入桥接
        setTimeout(probeAvailable, 0)
      },
      fail() { finish() }
    })
  } catch (e) {
    finish()
  }
}

export function usedOf(total, free) {
  if (total > 0 && free >= 0) return Math.max(0, total - free)
  return 0
}
