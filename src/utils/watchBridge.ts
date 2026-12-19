import { NativeModules, DeviceEventEmitter, type EmitterSubscription } from 'react-native'

export interface WatchStatus {
  sdk: boolean
  host: boolean
  connected: boolean
  name: string
  nodeId: string
}

export interface WatchSong {
  id: string
  name?: string
  singer?: string
  ext?: string
  size?: number
  uri?: string
  addedAt?: number
}

export interface WatchSendProgress {
  id: string
  name?: string
  phase: 'download' | 'send' | 'done' | 'error'
  percent: number
  received: number
  size: number
  error?: string
  /** 实时速率（KB/s），仅 send 阶段有 */
  kbps?: number
}

export interface WatchConnectionEvent {
  state: 'connected' | 'disconnected' | 'connecting'
  name?: string
  message?: string
}

interface WatchBridgeNative {
  getStatus: () => Promise<WatchStatus>
  connect: () => Promise<string>
  disconnect: () => Promise<boolean>
  ping: () => Promise<string>
  listSongs: () => Promise<string>
  removeSong: (id: string) => Promise<boolean>
  cancelSend: () => Promise<boolean>
  sendSong: (opts: { url?: string, localPath?: string, name: string, singer: string, id?: string, ext?: string }) => Promise<string>
  pickLocalAudio: () => Promise<string>
  getKeepAliveInfo: () => Promise<{ service: boolean, ignoringBattery: boolean, enabled: boolean }>
  setKeepAlive: (enabled: boolean) => Promise<boolean>
  getWatchStorage: () => Promise<string>
  requestIgnoreBatteryOptimizations: () => Promise<boolean>
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
const native = (NativeModules as any).WatchBridge as WatchBridgeNative | undefined

export const isWatchBridgeAvailable = !!native

const parseJson = <T>(raw: string, fallback: T): T => {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export const getWatchStatus = async(): Promise<WatchStatus> => {
  if (!native) return { sdk: false, host: false, connected: false, name: '', nodeId: '' }
  try {
    return await native.getStatus()
  } catch {
    return { sdk: false, host: false, connected: false, name: '', nodeId: '' }
  }
}

export const connectWatch = async(): Promise<{ connected: boolean, name?: string, nodeId?: string }> => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  return parseJson(await native.connect(), { connected: false })
}

export const disconnectWatch = async() => {
  if (!native) return
  await native.disconnect()
}

export const pingWatch = async(): Promise<{ ok: boolean, rtt: number }> => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  return parseJson(await native.ping(), { ok: false, rtt: 0 })
}

export const listWatchSongs = async(): Promise<WatchSong[]> => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  const raw = await native.listSongs()
  const list = parseJson<WatchSong[]>(raw, [])
  return Array.isArray(list) ? list : []
}

export const removeWatchSong = async(id: string) => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  await native.removeSong(id)
}

/** 取消当前这次发送（手表会同时清掉半截文件） */
export const cancelWatchSend = async() => {
  if (!native) return
  try {
    await native.cancelSend()
  } catch {}
}

export interface LocalAudioFile {
  /** content:// 或 file:// */
  uri: string
  name: string
  size: number
  ext: string
}

export const sendSongToWatch = async(opts: {
  url?: string
  /** 本地文件（content:// / file://）：与 url 二选一，直接读本地文件发给手表 */
  localPath?: string
  name: string
  singer: string
  id?: string
  ext?: string
}): Promise<{ ok: boolean, size?: number, skipped?: boolean }> => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  return parseJson(await native.sendSong(opts), { ok: false })
}

/** 打开系统文件选择器挑本地音频；用户取消返回空数组 */
export const pickLocalAudioFiles = async(): Promise<LocalAudioFile[]> => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  // 系统选择器没回调（极少数机型会吞掉 onActivityResult）时别把界面卡在“正在处理”
  const raw = await Promise.race([
    native.pickLocalAudio(),
    new Promise<string>((_resolve, reject) => {
      setTimeout(() => { reject(new Error('打开文件选择器超时，请重试')) }, 180_000)
    }),
  ])
  const list = parseJson<LocalAudioFile[]>(raw, [])
  return Array.isArray(list) ? list : []
}

export interface WatchKeepAliveInfo {
  service: boolean
  ignoringBattery: boolean
  /** 后台保活开关（打开后不连手表也常驻） */
  enabled: boolean
  /** 原生侧当前是否连着手表（仅参考，开关本身与连接无关） */
  connected?: boolean
}

/** 手表存储空间（字节）；total/free 为 0 表示固件没上报 */
export interface WatchStorage {
  total: number
  free: number
  used: number
  libraryUsed?: number
  songs?: number
}

/** 后台保活状态：前台服务是否在跑、是否已加入电池优化白名单 */
export const getWatchKeepAliveInfo = async(): Promise<WatchKeepAliveInfo> => {
  if (!native) return { service: false, ignoringBattery: false, enabled: false }
  try {
    return await native.getKeepAliveInfo()
  } catch {
    return { service: false, ignoringBattery: false, enabled: false }
  }
}

/** 后台保活开关：不需要连接手表就能开 */
export const setWatchKeepAlive = async(enabled: boolean): Promise<boolean> => {
  if (!native) return false
  return await native.setKeepAlive(enabled)
}

/** 手表存储空间，手表读 @system.device 后回包 */
export const getWatchStorage = async(): Promise<WatchStorage> => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  const raw = await native.getWatchStorage()
  return parseJson<WatchStorage>(raw, { total: 0, free: 0, used: 0 })
}

/** 弹系统「允许后台运行」授权框；返回 true 表示已放行或已跳转到设置页 */
export const requestIgnoreBatteryOptimizations = async(): Promise<boolean> => {
  if (!native) return false
  try {
    return await native.requestIgnoreBatteryOptimizations()
  } catch {
    return false
  }
}

export const addWatchConnectionListener = (cb: (evt: WatchConnectionEvent) => void): EmitterSubscription =>
  DeviceEventEmitter.addListener('WatchConnection', cb)

export const addWatchSendProgressListener = (cb: (evt: WatchSendProgress) => void): EmitterSubscription =>
  DeviceEventEmitter.addListener('WatchSendProgress', cb)

export const addWatchIncomingListener = (cb: (evt: { raw?: string, json?: string }) => void): EmitterSubscription =>
  DeviceEventEmitter.addListener('WatchIncoming', cb)
