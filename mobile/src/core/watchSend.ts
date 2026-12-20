import { getMusicUrl } from '@/core/music'
import { toast } from '@/utils/tools'
import { isWatchBridgeAvailable, sendSongToWatch, type LocalAudioFile } from '@/utils/watchBridge'

const sendingIds = new Set<string>()
const urlExtRxp = /\.(mp3|flac|m4a|aac|wav|ogg|ape)(?:$|\?)/i

/** 简单的 32 位 FNV-1a，把 LX 歌曲 id 压成手表协议允许的 [A-Za-z0-9_-] 且稳定（同一首歌重复发送会命中手表已有文件） */
const hashId = (input: string) => {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return 'lx' + (h >>> 0).toString(36)
}

const guessExt = (url: string) => {
  const m = urlExtRxp.exec(url)
  return m ? m[1].toLowerCase() : 'mp3'
}

export interface InterruptedSend {
  /** 在线歌曲（在线源）；与 localFile 二选一 */
  musicInfo?: LX.Music.MusicInfo
  /** 本地文件（从手机上传的） */
  localFile?: LocalAudioFile
  /** 手表协议里的稳定 id（hash 过），重复发送才能续传 */
  id: string
  name: string
  singer: string
  /** 中断原因，直接显示给用户 */
  reason: string
  at: number
}

let interrupted: InterruptedSend | null = null
const interruptedListeners = new Set<() => void>()

const emitInterrupted = () => {
  interruptedListeners.forEach(fn => {
    try {
      fn()
    } catch {}
  })
}

/** 上一次中断的传输（设备页重挂载也还在，可以一键续传） */
export const getInterruptedSend = () => interrupted

export const addInterruptedSendListener = (listener: () => void) => {
  interruptedListeners.add(listener)
  return {
    remove() {
      interruptedListeners.delete(listener)
    },
  }
}

export const dismissInterruptedSend = () => {
  interrupted = null
  emitInterrupted()
}

const reasonOf = (e: any) => {
  const code: string = e?.code ?? ''
  const msg: string = e?.message ?? String(e)
  switch (code) {
    case 'not_connected': return '手表未连接，连上后可继续'
    case 'timeout': return '手表没有回应（确认手表端 LX音乐 正在运行）'
    case 'canceled': return '已取消这次同步'
    case 'download_incomplete': return '音频没下载完'
    case 'too_large': return '文件超过 32 MB，手表端不支持'
    case 'no_space': return '手表剩余空间不足，先删几首歌再试'
    case 'busy': return '手表正在接收另一首歌，请稍后再试'
    case 'signature_mismatch': return '签名校验失败：手机与手表签名不一致'
    default: return msg || '未知错误'
  }
}

/**
 * 真正发送：先取音频地址，再发给手表。
 * 音频在手机侧缓存在 watch_send/<id>.<ext>（原生用 Range 续传），手表侧按已写长度回 seq，
 * 所以只要 id 不变，再发一次就是两端都从断点续传。
 */
const runSend = async(musicInfo: LX.Music.MusicInfo, quiet = false) => {
  if (!isWatchBridgeAvailable) {
    toast('当前安装包没有手表桥接模块，无法发送')
    return
  }
  if (musicInfo.source === 'local') {
    toast('本地歌曲暂不支持发送到手表')
    return
  }
  const info = musicInfo
  const id = hashId(`${info.source}_${info.id}`)
  if (sendingIds.has(id)) {
    toast('这首歌正在发送到手表')
    return
  }
  sendingIds.add(id)
  const name = info.name || '未知歌曲'
  const singer = info.singer || '未知歌手'
  if (!quiet) toast(`正在获取音频：${name}`)
  try {
    const url = await getMusicUrl({ musicInfo })
    if (!url) throw new Error('没有拿到播放地址')
    const res = await sendSongToWatch({ id, url, name, singer, ext: guessExt(url) })
    // 传完（含“手表上已有”）就不再提示续传
    if (interrupted?.id === id) {
      interrupted = null
      emitInterrupted()
    }
    toast(res.skipped ? '手表上已有这首歌' : '已发送到手表，可在设备页查看')
  } catch (e: any) {
    const reason = reasonOf(e)
    interrupted = { musicInfo, id, name, singer, reason, at: Date.now() }
    emitInterrupted()
    toast(`发送未完成：${reason}，可在设备页点「重新传输」续传`)
  } finally {
    sendingIds.delete(id)
  }
}

export const sendMusicToWatch = async({ musicInfo }: { musicInfo: LX.Music.MusicInfo }) => {
  await runSend(musicInfo)
}

/** 本地文件名常见写法「歌手 - 歌名.mp3」，拆不开就整体当歌名 */
const splitLocalName = (fileName: string) => {
  const base = fileName.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim()
  const m = /^(.+?)\s+-\s+(.+)$/.exec(base)
  if (m) return { singer: m[1].trim(), name: m[2].trim() }
  return { singer: '本地文件', name: base || '本地音频' }
}

const runLocalSend = async(file: LocalAudioFile, quiet = false) => {
  if (!isWatchBridgeAvailable) {
    toast('当前安装包没有手表桥接模块，无法发送')
    return false
  }
  const id = hashId(`local_${file.uri}_${file.size}`)
  if (sendingIds.has(id)) {
    toast(`《${splitLocalName(file.name).name}》正在发送到手表`)
    return false
  }
  sendingIds.add(id)
  const { name, singer } = splitLocalName(file.name)
  if (!quiet) toast(`正在读取本地文件：${name}`)
  try {
    const res = await sendSongToWatch({
      id,
      localPath: file.uri,
      name,
      singer,
      ext: file.ext || guessExt(file.name),
    })
    if (interrupted?.id === id) {
      interrupted = null
      emitInterrupted()
    }
    toast(res.skipped ? `手表上已有《${name}》` : `已发送《${name}》到手表`)
    return true
  } catch (e: any) {
    const reason = reasonOf(e)
    interrupted = { localFile: file, id, name, singer, reason, at: Date.now() }
    emitInterrupted()
    toast(`《${name}》发送未完成：${reason}，可在设备页点「重新传输」续传`)
    return false
  } finally {
    sendingIds.delete(id)
  }
}

/** 从本地选文件并逐个发送（多选会排队） */
export const sendLocalAudioFilesToWatch = async(files: LocalAudioFile[]) => {
  if (files.length === 0) return
  let ok = 0
  for (const file of files) {
    // 逐首串行：手表端同一时间只处理一路同步
    // eslint-disable-next-line no-await-in-loop
    if (await runLocalSend(file, files.length > 1)) ok++
  }
  if (files.length > 1) toast(`本地音乐：成功 ${ok}/${files.length}，失败的可在设备页续传`)
}

/** 续传上一次中断的那首：重取地址（旧链接可能已过期），id 不变 → 手机缓存 Range + 手表 seq 双端续传 */
export const resumeInterruptedSend = async() => {
  const task = interrupted
  if (!task) return
  if (task.localFile) await runLocalSend(task.localFile, true)
  else if (task.musicInfo) await runSend(task.musicInfo, true)
}
