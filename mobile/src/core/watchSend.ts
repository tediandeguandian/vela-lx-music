import { getMusicUrl, getPicPath, getLyricInfo } from '@/core/music'
import { toast } from '@/utils/tools'
import { addWatchIncomingListener, isWatchBridgeAvailable, makeWatchBg, sendRawToWatch, sendSongToWatch, wakeWatch, type LocalAudioFile } from '@/utils/watchBridge'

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

/**
 * 这首歌在手表端的落盘 id：与发送通道（runSend）用的是同一个，不能改。
 * 手表端用它在「我喜欢」列表里判断这首歌是否已经下载到本地。
 */
export const watchSongId = (info: { source?: string, id?: string }) => hashId(`${info.source ?? ''}_${info.id ?? ''}`)

const guessExt = (url: string) => {
  const m = urlExtRxp.exec(url)
  return m ? m[1].toLowerCase() : 'mp3'
}

/**
 * 给 Promise 加硬超时：超时以 reject(Error(msg)) 结束。
 * 封面/歌词/取直链都可能被音源接口卡住，没有上限就会把整次回包拖到手表超时。
 */
export const timeoutOf = async<T>(p: Promise<T>, ms: number, msg: string): Promise<T> => {
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(msg))
    }, ms)
    p.then((v) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }, (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    })
  })
}

/** 取播放地址（带硬超时）：音源响应慢时明确回超时原因，别让手表空等 12s */
export const getMusicUrlWithin = async(info: LX.Music.MusicInfo, ms: number, msg: string): Promise<string> => {
  const p = (async() => await getMusicUrl({ musicInfo: info }))()
  return await timeoutOf(p, ms, msg)
}

/** 取歌词（带硬超时）：常规请求 / 强制刷新各自的等待上限 */
const getLyricWithin = async(musicInfo: LX.Music.MusicInfo, isRefresh: boolean, ms: number) => {
  const p = (async() => await getLyricInfo({ musicInfo, isRefresh } as any))()
  return await timeoutOf(p, ms, 'lyric_timeout')
}

/** 取播放地址的等待上限：音源响应慢时明确回超时原因，别让手表空等 12s */
const URL_TIMEOUT_MS = 8000
/** 封面/歌词是附属品：总共最多收集这么久，超时就当没有 */
const ASSET_TIMEOUT_MS = 3200
/** 歌词：常规请求 / 缓存为空时强制刷新再拉一次，各自的等待上限 */
const LYRIC_TIMEOUT_MS = 3000
const LYRIC_REFRESH_TIMEOUT_MS = 2500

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
 * 把原文 LRC 和翻译 LRC 合成一份：同时间戳的两行相邻放置，
 * 手表端解析器会把「同一时刻的第二条」当成翻译行（sub），不用额外协议。
 */
const mergeLyric = (lyric?: string | null, tlyric?: string | null) => {
  if (!lyric) return ''
  if (!tlyric) return lyric.slice(0, 65536)
  const tsRxp = /^((?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+)(.*)$/
  const trans = new Map<string, string>()
  for (const line of tlyric.split(/\r?\n/)) {
    const m = tsRxp.exec(line)
    if (m && m[2].trim()) trans.set(m[1], m[2].trim())
  }
  if (!trans.size) return lyric.slice(0, 65536)
  const out: string[] = []
  for (const line of lyric.split(/\r?\n/)) {
    out.push(line)
    const m = tsRxp.exec(line)
    if (m && m[2].trim()) {
      const t = trans.get(m[1])
      if (t) out.push(m[1] + t)
    }
  }
  return out.join('\n').slice(0, 65536)
}

/**
 * 取封面地址和歌词。两件事都是「有更好、没有也能发」的附属品，
 * 所以各自 try 掉，任何一边失败都不影响发歌本身。
 */
/** 毫秒 → [mm:ss.xx] 时间戳 */
const msToStamp = (ms: number) => {
  const v = Math.max(0, Math.round(ms))
  const m = Math.floor(v / 60000)
  const s = Math.floor((v % 60000) / 1000)
  const cs = Math.floor((v % 1000) / 10)
  return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}]`
}

/**
 * 逐字歌词（lxlyric，形如 [1234,567]字[1801,300]字）转成普通 LRC。
 * 有些源只给逐字歌词、不给整行 lrc，手表端只认 LRC，不转的话就是「暂无歌词」。
 */
const lxLyricToLrc = (src: string) => {
  if (!src) return ''
  const out: string[] = []
  for (const line of src.split(/\r?\n/)) {
    const re = /\[(\d+),(\d+)\]([^[]*)/g
    let m: RegExpExecArray | null
    let start: number | null = null
    let text = ''
    while ((m = re.exec(line))) {
      if (start == null) start = Number(m[1])
      text += m[3]
    }
    const body = text.trim()
    if (start == null || !body) continue
    out.push(msToStamp(start) + body)
  }
  return out.join('\n')
}

/** 取歌词：优先整行 lrc，其次逐字歌词转换；空的话强制刷新再拉一次（两次都有硬超时） */
const collectLyric = async(musicInfo: LX.Music.MusicInfo) => {
  const grab = async(isRefresh: boolean) => {
    try {
      const info = await getLyricWithin(musicInfo, isRefresh, isRefresh ? LYRIC_REFRESH_TIMEOUT_MS : LYRIC_TIMEOUT_MS)
      const text = mergeLyric(info.lyric, info.tlyric)
      if (text) return text
      return lxLyricToLrc((info as any).lxlyric || '')
    } catch (e) {
      return ''
    }
  }
  const cached = await grab(false)
  if (cached) return cached
  // 缓存里没有、在线也没取到：强制刷新再试一次（有些源第一次请求会漏取）
  return grab(true)
}

/** 封面地址 + 歌词：两件事都有各自超时，整体再封一个总超时，任何一边卡住都不会拖住直链回包 */
const collectAssets = async(musicInfo: LX.Music.MusicInfo) => {
  // 封面/歌词各自独立超时：以前整组 3.2s 超时会一起丢弃，歌词慢一点连 picUrl 也变空，
  // 导致手表既拿不到封面地址，手机也没法烘 online_bg 模糊背景。
  const [picUrl, lyric] = await Promise.all([
    timeoutOf((async() => {
      try {
        const p = await getPicPath({ musicInfo })
        return p && /^(https?:|file:|\/|content:)/.test(p) ? p : ''
      } catch (e) {
        return ''
      }
    })(), ASSET_TIMEOUT_MS, 'pic_timeout').catch(() => ''),
    timeoutOf(collectLyric(musicInfo), ASSET_TIMEOUT_MS, 'lyric_timeout').catch(() => ''),
  ])
  return { picUrl, lyric }
}

/**
 * 取封面地址与歌词（手表直连下载路线 A 用：随下载直链一起发给手表，由手表自己去拉封面/写歌词）。
 * 与分块发送通道共用同一套取法，保证两条路径拿到的东西一致。
 */
export const collectWatchAssets = async(musicInfo: LX.Music.MusicInfo) => collectAssets(musicInfo)

/** 单帧安全线约 12KB：歌词按 UTF-8 字节截到 8KB 以内再发给手表（超出部分手表也显示不了） */
const truncateUtf8 = (s: string, maxBytes: number) => {
  let out = ''
  let bytes = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)!
    const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    if (bytes + size > maxBytes) break
    out += ch
    bytes += size
  }
  return out
}

/**
 * 最近通过「发送到手表」推给手表的在线歌曲：手表直连失败兜底再来要直链时按 sid 找回歌曲信息。
 * 以 sid（hash(source_id)）为 key：不同音源的纯数字 id 会撞车，只用 id 会找错歌。
 * 另留一份 id→sid 索引，兼容旧版手表请求只带 id 的情况。
 */
const pushedInfoCache = new Map<string, LX.Music.MusicInfoOnline>()
const pushedInfoByRawId = new Map<string, string>()
const PUSHED_CACHE_MAX = 80
export const getPushedWatchInfo = (key: string) => {
  const hit = pushedInfoCache.get(key)
  if (hit) return hit
  const sid = pushedInfoByRawId.get(key)
  return sid ? pushedInfoCache.get(sid) : undefined
}

/** 等手表回 online_dl_push_ack 的回调表（按 pushId） */
const pushWaiters = new Map<string, () => void>()
let ackSub: ReturnType<typeof addWatchIncomingListener> | null = null
const ensureAckSub = () => {
  if (ackSub != null) return
  if (!isWatchBridgeAvailable) return
  ackSub = addWatchIncomingListener((evt) => {
    const raw = evt?.json ?? evt?.raw
    if (!raw) return
    try {
      const msg = JSON.parse(raw)
      if (!msg || msg.type !== 'online_dl_push_ack' || !msg.pushId) return
      const cb = pushWaiters.get(String(msg.pushId))
      if (cb) cb()
    } catch {}
  })
}

/** 每 1.4s 重发一次直链推送，直到收到手表 ack（手表冷启动需要几秒才注册好消息监听） */
const PUSH_RETRY_MS = 1400
const PUSH_TIMEOUT_MS = 11000
const makePushId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

/**
 * 路线 A：手机只取直链（+ 封面地址 + 截断歌词）推给手表，由手表自己用 @system.fetch 下载落盘。
 * 先拉起手表端快应用 → 发 online_dl_push → 等手表回 online_dl_push_ack，未 ack 就重发（同一 pushId 手表只受理一次）。
 */
/** 生成并单独发送模糊背景（online_bg）：失败静默，不影响下载 */
const pushWatchBg = async(sid: string, picUrl: string) => {
  try {
    const data = await makeWatchBg(picUrl)
    if (!data) return
    await sendRawToWatch({ type: 'online_bg', sid, data })
  } catch (e: any) {
    console.log('[watchSend] bg failed:', e?.message ?? e)
  }
}

export const pushDirectToWatch = async(musicInfo: LX.Music.MusicInfo) => {
  if (!isWatchBridgeAvailable) {
    const e: any = new Error('当前安装包没有手表桥接模块')
    e.code = 'no_bridge'
    throw e
  }
  const info = musicInfo as LX.Music.MusicInfoOnline
  if (!info.id || (info.source as string) === 'local') {
    const e: any = new Error('这首歌不支持手表直连下载')
    e.code = 'bad_args'
    throw e
  }
  const sidKey = watchSongId(info)
  pushedInfoCache.delete(sidKey)
  pushedInfoCache.set(sidKey, info)
  pushedInfoByRawId.delete(String(info.id))
  pushedInfoByRawId.set(String(info.id), sidKey)
  while (pushedInfoCache.size > PUSHED_CACHE_MAX) {
    const oldest = pushedInfoCache.keys().next().value
    if (oldest == null) break
    pushedInfoCache.delete(oldest)
  }
  // 只等直链（最多 8s）：以前和 collectAssets 一起 Promise.all，歌词接口慢/无超时会把「开始下载」整个拖住
  const url = await getMusicUrlWithin(musicInfo, URL_TIMEOUT_MS, '取播放地址超时（音源响应慢）')
  if (!url) throw new Error('没有拿到播放地址')
  const pushId = makePushId()
  const msg = {
    type: 'online_dl_push',
    pushId,
    id: info.id,
    sid: sidKey,
    name: info.name || '未知歌曲',
    singer: info.singer || '未知歌手',
    source: info.source || '',
    url,
    ext: guessExt(url),
    // 封面/歌词/模糊背景不挡下载开始：推送受理后由 pushDlMeta 补帧发（online_dl_meta + online_bg）
    picUrl: '',
    lyric: '',
  }
  ensureAckSub()
  // 手表快应用没在跑时消息会被丢掉：先拉起它，再靠重发等它把监听挂上
  await wakeWatch()
  let acked = false
  let notifyAck: (() => void) | null = null
  pushWaiters.set(pushId, () => {
    acked = true
    if (notifyAck) notifyAck()
  })
  const startedAt = Date.now()
  try {
    for (let i = 0; i < 10; i++) {
      if (acked || Date.now() - startedAt > PUSH_TIMEOUT_MS) break
      // eslint-disable-next-line no-await-in-loop
      await sendRawToWatch(msg)
      if (acked) break
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | null = null
        const fin = () => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          notifyAck = null
          resolve()
        }
        notifyAck = fin
        timer = setTimeout(fin, PUSH_RETRY_MS)
      })
    }
  } finally {
    pushWaiters.delete(pushId)
  }
  if (!acked) {
    const e: any = new Error('手表没有回应（确认手表端 LX音乐 正在运行）')
    e.code = 'timeout'
    throw e
  }
  // 封面地址/歌词（online_dl_meta）+ 模糊背景（online_bg）随后补帧，不挡「开始下载」
  void pushDlMeta(info, sidKey)
  return { sid: sidKey, pushId }
}

/** 下载直链推送受理后的补帧：封面地址/截断歌词（online_dl_meta）与模糊背景（online_bg） */
const pushDlMeta = async(musicInfo: LX.Music.MusicInfoOnline, sid: string) => {
  try {
    const assets = await collectAssets(musicInfo)
    const picUrl = assets.picUrl && /^https?:\/\//i.test(assets.picUrl) ? assets.picUrl : ''
    const lyric = truncateUtf8(assets.lyric || '', 8000)
    if (picUrl || lyric) {
      await sendRawToWatch({ type: 'online_dl_meta', id: musicInfo.id, sid, picUrl, lyric })
    }
    if (picUrl) void pushWatchBg(sid, picUrl)
  } catch (e: any) {
    console.log('[watchSend] dl meta failed:', e?.message ?? e)
  }
}

/**
 * 手机端「发送到手表」（在线歌曲）：改走路线 A —— 只把直链推给手表，由手表自己下载。
 * 手机不再把音频文件经蓝牙分块传给手表；蓝牙分块发送只保留给「上传本地音乐」（runLocalSend）。
 */
const runSend = async(musicInfo: LX.Music.MusicInfo, quiet = false): Promise<boolean> => {
  if (!isWatchBridgeAvailable) {
    toast('当前安装包没有手表桥接模块，无法发送')
    return false
  }
  if (musicInfo.source === 'local') {
    toast('本地歌曲请从「设备 → 选择本地音乐」上传')
    return false
  }
  const info = musicInfo
  const id = watchSongId(info)
  if (sendingIds.has(id)) {
    toast('这首歌正在发送到手表')
    return false
  }
  sendingIds.add(id)
  const name = info.name || '未知歌曲'
  const singer = info.singer || '未知歌手'
  if (!quiet) toast(`正在获取下载地址：${name}`)
  try {
    await pushDirectToWatch(info)
    if (interrupted?.id === id) {
      interrupted = null
      emitInterrupted()
    }
    toast(`已通知手表下载《${name}》，进度在手表上看`)
    return true
  } catch (e: any) {
    const reason = reasonOf(e)
    interrupted = { musicInfo, id, name, singer, reason, at: Date.now() }
    emitInterrupted()
    toast(`通知手表下载未完成：${reason}，可在设备页点「重新传输」重试`)
    return false
  } finally {
    sendingIds.delete(id)
  }
}

// 在线歌曲串行排队：连续点多首时逐首取直链推给手表，避免同时在途把蓝牙/手表下载队列塞爆
let onlineSendChain: Promise<unknown> = Promise.resolve()
const enqueueOnlineSend = async<T,>(task: () => Promise<T>): Promise<T> => {
  const next = onlineSendChain.then(async() => await task(), async() => await task())
  onlineSendChain = next.catch(() => {})
  return await next
}

export const sendMusicToWatch = async({ musicInfo }: { musicInfo: LX.Music.MusicInfo }) => {
  await enqueueOnlineSend(async() => await runSend(musicInfo))
}

/** 批量发送在线歌曲：串行排队，逐首把直链推给手表（手表端也会排队下载） */
export const sendMusicListToWatch = async(musicInfoList: LX.Music.MusicInfo[]) => {
  const list = (musicInfoList || []).filter(Boolean)
  if (!list.length) return { ok: 0, total: 0 }
  return await enqueueOnlineSend(async() => {
    let ok = 0
    for (let i = 0; i < list.length; i++) {
      if (list.length > 1) toast(`批量发送到手表 ${i + 1}/${list.length}`)
      // eslint-disable-next-line no-await-in-loop
      if (await runSend(list[i], true)) ok++
    }
    toast(`批量发送完成：${ok}/${list.length}`)
    return { ok, total: list.length }
  })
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
      source: 'local',
      ext: file.ext || guessExt(file.name),
      // 本地文件的封面在内嵌标签里、歌词通常是同名 .lrc，交给原生侧自己找
      artFromPath: file.uri,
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
