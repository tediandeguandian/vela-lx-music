import { AppState, type AppStateStatus } from 'react-native'
import { connectWatch, getWatchStatus, isWatchBridgeAvailable } from '@/utils/watchBridge'
import { bootLog } from '@/utils/bootLog'
import { startWatchOnline } from '@/core/watchOnline'

// App 启动 / 回到前台时自动连一次手表，失败不打扰用户（进设备页仍可手动连）
const BOOT_RETRY_DELAYS = [0, 3000, 8000]
const FOREGROUND_COOLDOWN = 20_000

let started = false
/** 环境缺 SDK / 没装小米运动健康：本进程内不再反复尝试 */
let unavailable = false
/** 上一次尝试连接的时间，用于前台恢复时的冷却 */
let lastTryAt = 0
/** 正在进行的连接任务，避免并发发起多次 */
let inflight: Promise<boolean> | null = null
/** 用户主动断开后，本次运行不再自动连（下次打开 App 恢复） */
let suppressed = false

/** 用户手动断开/关闭连接：暂停自动连接 */
export const suppressWatchAutoConnect = () => { suppressed = true }
/** 用户手动点“连接手表”：重新允许自动连接 */
export const resumeWatchAutoConnect = () => { suppressed = false }

const delay = async(ms: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, ms)
})

const runConnect = async(): Promise<boolean> => {
  lastTryAt = Date.now()
  try {
    const st = await getWatchStatus()
    if (st.connected) return true
    bootLog('Watch auto connect...')
    const res = await connectWatch()
    bootLog(`Watch auto connect result: ${res.connected ? 'connected' : 'failed'}`)
    return !!res.connected
  } catch (e: unknown) {
    const msg = (e as Error)?.message ?? 'unknown'
    bootLog(`Watch auto connect failed: ${msg}`)
    if (/sdk_unavailable|app_not_installed|未内置小米穿戴|未安装小米运动健康/.test(msg)) unavailable = true
    return false
  }
}

/**
 * 静默连接手表：已连接直接返回 true；失败只记日志，不抛错、不弹提示。
 */
export const autoConnectWatch = async(): Promise<boolean> => {
  if (!isWatchBridgeAvailable || unavailable || suppressed) return Promise.resolve(false)
  if (inflight) return inflight
  const task = runConnect()
  const tracked = task.finally(() => {
    inflight = null
  })
  inflight = tracked
  return tracked
}

const runBootSequence = async() => {
  for (let i = 0; i < BOOT_RETRY_DELAYS.length; i++) {
    if (i > 0) await delay(BOOT_RETRY_DELAYS[i] - BOOT_RETRY_DELAYS[i - 1])
    if (unavailable) return
    if (await autoConnectWatch()) return
  }
}

let appState: AppStateStatus = AppState.currentState

const handleAppStateChange = (next: AppStateStatus) => {
  const prev = appState
  appState = next
  if (next !== 'active' || prev === 'active') return
  // 回到前台：如果还没连上，冷却一小会儿再试，避免频繁唤醒穿戴服务
  if (Date.now() - lastTryAt < FOREGROUND_COOLDOWN) return
  void autoConnectWatch()
}

/**
 * 启动自动连接（每个进程只初始化一次）。用户同意协议后再调用。
 */
export const startWatchAutoConnect = () => {
  if (started || !isWatchBridgeAvailable) return
  started = true
  // 手表端「我喜欢（手机收藏）」/取直链/请求下载的入口
  startWatchOnline()
  AppState.addEventListener('change', handleAppStateChange)
  void runBootSequence()
}
