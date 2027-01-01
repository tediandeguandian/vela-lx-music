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
  source?: string
  ext?: string
  size?: number
  uri?: string
  addedAt?: number
  /** 手表上是否已有封面 / 歌词 / 模糊背景（老歌可能是 false） */
  hasCover?: boolean
  hasLyric?: boolean
  hasBg?: boolean
}

export interface WatchSendProgress {
  id: string
  name?: string
  phase: 'download' | 'send' | 'asset' | 'done' | 'error'
  percent: number
  received: number
  size: number
  error?: string
  /** 实时速率（KB/s），仅 send 阶段有 */
  kbps?: number
  /** 附加说明，比如手表端写盘统计「85ms×12」 */
  detail?: string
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
  sendSong: (opts: {
    url?: string
    localPath?: string
    name: string
    singer: string
    id?: string
    ext?: string
    /** 封面地址（http/file/本地路径），原生侧负责下载、缩到 200×200 并压成 JPEG */
    picUrl?: string
    /** LRC 原文，原生侧原样作为附属文件发给手表 */
    lyric?: string
    /** 本地音频 uri：封面从内嵌标签取、歌词找同名 .lrc */
    artFromPath?: string
  }) => Promise<string>
  sendAssetsOnly: (opts: { id: string, name: string, singer: string, picUrl?: string, lyric?: string, artFromPath?: string }) => Promise<string>
  pickLocalAudio: () => Promise<string>
  getKeepAliveInfo: () => Promise<{ service: boolean, ignoringBattery: boolean, enabled: boolean }>
  setKeepAlive: (enabled: boolean) => Promise<boolean>
  getWatchStorage: () => Promise<string>
  requestIgnoreBatteryOptimizations: () => Promise<boolean>
  /** 拉起手表端 LX音乐快应用（冷启动时先唤醒，再发旁路消息才收得到） */
  wakeWatch: () => Promise<boolean>
  /** 手表端收藏/在线播放等旁路消息：JS 组 JSON 直接发给手表 */
  sendRawJson: (text: string) => Promise<boolean>
  /** 生成手表用模糊背景（108×128 模糊 + 压暗 JPEG），返回 base64；失败回空串 */
  makeWatchBg: (picUrl: string) => Promise<string>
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
  picUrl?: string
  lyric?: string
  artFromPath?: string
  url?: string
  /** 本地文件（content:// / file://）：与 url 二选一，直接读本地文件发给手表 */
  localPath?: string
  name: string
  singer: string
  /** 音源代码（kg/mg/tx/wy/kw/bd/local），手表歌库保存后在播放页显示 */
  source?: string
  id?: string
  ext?: string
}): Promise<{ ok: boolean, size?: number, skipped?: boolean }> => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  return parseJson(await native.sendSong(opts), { ok: false })
}

/** 只给手表已有歌曲补传封面/模糊背景/歌词（不重发音频） */
export const sendAssetsToWatch = async(opts: {
  id: string
  name: string
  singer: string
  picUrl?: string
  lyric?: string
  artFromPath?: string
}): Promise<{ ok: boolean, detail?: string }> => {
  if (!native || typeof native.sendAssetsOnly !== 'function') return { ok: false, detail: '当前安装包未内置补传能力' }
  return parseJson(await native.sendAssetsOnly(opts), { ok: false })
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

/** 拉起手表端 LX音乐 快应用；没连手表时抛错（not_connected） */
export const wakeWatch = async(): Promise<boolean> => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  return native.wakeWatch()
}

/** 生成手表用的模糊背景（base64 JPEG）；没有桥接模块 / 取图失败都回空串 */
export const makeWatchBg = async(picUrl: string): Promise<string> => {
  if (!native || typeof native.makeWatchBg !== 'function' || !picUrl) return ''
  try {
    return String(await native.makeWatchBg(picUrl) || '')
  } catch {
    return ''
  }
}

/** 旁路消息（手机 → 手表的原始 JSON）：手表端收藏列表、取直链、请求下载等 */
export const sendRawToWatch = async(obj: Record<string, any>) => {
  if (!native) throw new Error('当前安装包未内置手表桥接模块')
  return native.sendRawJson(JSON.stringify({ app: 'lx-watch', v: 1, ...obj }))
}
