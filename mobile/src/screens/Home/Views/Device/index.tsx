import { useCallback, useEffect, useRef, useState } from 'react'
import { Image, ScrollView, Switch, TouchableOpacity, View } from 'react-native'
import Text from '@/components/common/Text'
import { useTheme } from '@/store/theme/hook'
import { createStyle, toast, isHorizontalMode } from '@/utils/tools'
import { useWindowSize } from '@/utils/hooks'
import {
  addWatchConnectionListener,
  addWatchSendProgressListener,
  cancelWatchSend,
  connectWatch,
  disconnectWatch,
  getWatchKeepAliveInfo,
  getWatchStatus,
  getWatchStorage,
  isWatchBridgeAvailable,
  listWatchSongs,
  pickLocalAudioFiles,
  pingWatch,
  removeWatchSong,
  requestIgnoreBatteryOptimizations,
  setWatchKeepAlive,
  type WatchKeepAliveInfo,
  type WatchSendProgress,
  type WatchSong,
  type WatchStatus,
  type WatchStorage,
} from '@/utils/watchBridge'
import { matchWatchArt, DEFAULT_WATCH_ART } from './watchArt'
import { autoConnectWatch, resumeWatchAutoConnect, suppressWatchAutoConnect } from '@/core/watchAutoConnect'
import { repairWatchAssets } from '@/core/watchOnline'
import {
  addInterruptedSendListener,
  dismissInterruptedSend,
  getInterruptedSend,
  resumeInterruptedSend,
  sendLocalAudioFilesToWatch,
  type InterruptedSend,
} from '@/core/watchSend'

const emptyStatus: WatchStatus = { sdk: false, host: false, connected: false, name: '', nodeId: '' }
const emptyKeepAlive: WatchKeepAliveInfo = { service: false, ignoringBattery: false, enabled: false }

/**
 * 页面级缓存：设备页切走再切回会整个重挂载，数据都放在模块作用域里，
 * 重新进入时可以直接画出上次的内容（先渲染缓存，再后台刷新），不再白屏等手表回包。
 */
const cache = {
  status: emptyStatus,
  songs: [] as WatchSong[],
  storage: null as WatchStorage | null,
  keepAlive: emptyKeepAlive,
  songsAt: 0,
  storageAt: 0,
}
/** 曲库和容量的刷新节流：短时间内重复切页不再真的去问手表 */
const SONGS_TTL = 8000
const STORAGE_TTL = 30000

const formatSize = (bytes?: number) => {
  const n = bytes ?? 0
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

const errMsg = (e: unknown, fallback: string) => {
  const msg = (e as { message?: string } | null | undefined)?.message
  return typeof msg === 'string' && msg.length > 0 ? msg : fallback
}

const phaseText = (p: WatchSendProgress) => {
  switch (p.phase) {
    case 'download': return `正在下载音频 ${p.percent}%${p.kbps != null && p.kbps > 0 ? ` · ${p.kbps} KB/s` : ''}`
    case 'send': return `正在发送到手表 ${p.percent}%${p.kbps ? ` · ${p.kbps} KB/s` : ''}`
    case 'asset': return `歌曲已就位 · 正在补封面歌词 ${p.percent}%`
    case 'done': return `已发送到手表${p.kbps ? ` · 平均 ${p.kbps} KB/s` : ''}${p.detail ? ` · 手表写盘 ${p.detail}` : ''}`
    case 'error': return `发送失败：${p.error ?? '未知错误'}`
    default: return ''
  }
}

export default () => {
  const theme = useTheme()
  // 横屏（宽高比 > 1.2）时内容居中并限宽：不然卡片会被拉到一整块屏幕宽，字排一行太长
  const win = useWindowSize()
  const wide = isHorizontalMode(win.width, win.height)
  const [status, setStatus] = useState<WatchStatus>(() => cache.status)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  // 掉线原因：很久没收到手表回包且连接已断时显示「已断开连接，可能重启」
  const [downMsg, setDownMsg] = useState('')
  const [songs, setSongs] = useState<WatchSong[]>(() => cache.songs)
  const [songsLoading, setSongsLoading] = useState(false)
  const [progress, setProgress] = useState<WatchSendProgress | null>(null)
  // 上次中断的传输：留在设备页下方，可一键断点续传
  const [interrupted, setInterrupted] = useState<InterruptedSend | null>(() => getInterruptedSend())
  const [resumeBusy, setResumeBusy] = useState(false)
  const [keepAlive, setKeepAlive] = useState<WatchKeepAliveInfo>(() => cache.keepAlive)
  const [keepAliveBusy, setKeepAliveBusy] = useState(false)
  const [localBusy, setLocalBusy] = useState(false)
  const [filter, setFilter] = useState<'all' | 'cover' | 'lyric'>('all')
  const [singerIdx, setSingerIdx] = useState(-1)
  const [repairBusy, setRepairBusy] = useState(false)
  const [storage, setStorage] = useState<WatchStorage | null>(() => cache.storage)
  const connectedRef = useRef(cache.status.connected)
  const songsBusyRef = useRef(false)
  const clearTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const loadSongs = useCallback(async() => {
    if (!connectedRef.current || songsBusyRef.current) return
    songsBusyRef.current = true
    setSongsLoading(true)
    try {
      const list = await listWatchSongs()
      setSongs(list)
      cache.songs = list
      cache.songsAt = Date.now()
      setError('')
    } catch (e: unknown) {
      setError(errMsg(e, '读取手表歌曲列表失败'))
    } finally {
      songsBusyRef.current = false
      setSongsLoading(false)
    }
  }, [])

  const refreshStorage = useCallback(async() => {
    if (!connectedRef.current) return
    try {
      const st = await getWatchStorage()
      cache.storage = st
      cache.storageAt = Date.now()
      setStorage(st)
    } catch {
      // 老固件不支持就保持上一次的数值，不弹错
    }
  }, [])

  const keepAliveBusyRef = useRef(false)
  const refreshKeepAlive = useCallback(async() => {
    try {
      const info = await getWatchKeepAliveInfo()
      // 正在切换开关时不回写：否则轮询拿到的旧状态会把刚拨过去的开关盖回来
      if (keepAliveBusyRef.current) return
      cache.keepAlive = info
      setKeepAlive(info)
    } catch {
      // 读不到就保留上一次的值，不要因为一次失败把开关画成“关闭”
    }
  }, [])

  const refreshStatus = useCallback(async(loadList = true) => {
    const st = await getWatchStatus()
    connectedRef.current = st.connected
    cache.status = st
    setStatus(st)
    void refreshKeepAlive()
    if (st.connected) {
      const now = Date.now()
      // 缓存在有效期内就直接用，避免每次切回来都串行等两个手表回包
      if (loadList && now - cache.songsAt > SONGS_TTL) void loadSongs()
      if (now - cache.storageAt > STORAGE_TTL) void refreshStorage()
    } else {
      setSongs([])
      setStorage(null)
      cache.songs = []
      cache.storage = null
      cache.songsAt = 0
      cache.storageAt = 0
    }
  }, [loadSongs, refreshKeepAlive, refreshStorage])

  // 状态变化统一回写缓存，删除/断连等路径不用各自维护
  useEffect(() => { cache.status = status }, [status])
  useEffect(() => { cache.songs = songs }, [songs])
  useEffect(() => { cache.storage = storage }, [storage])

  useEffect(() => {
    void refreshStatus()
    // 进入设备页还没连上：自动尝试连一次，用户不用再点“连接手表”
    void autoConnectWatch().then(ok => {
      if (ok) void refreshStatus()
    })
    const connSub = addWatchConnectionListener((evt) => {
      if (evt.state === 'connected') {
        setDownMsg('')
        void refreshStatus()
      } else if (evt.state === 'disconnected') {
        connectedRef.current = false
        setStatus(prev => ({ ...prev, connected: false }))
        setSongs([])
        setStorage(null)
        setDownMsg(evt.message || '已断开连接，可能重启')
        void refreshKeepAlive()
        if (evt.message) setError(evt.message)
      }
    })
    const progSub = addWatchSendProgressListener((evt) => {
      setProgress(evt)
      if (evt.phase === 'done' || evt.phase === 'error') {
        if (clearTimer.current) clearTimeout(clearTimer.current)
        clearTimer.current = setTimeout(() => {
          setProgress(null)
        }, 4000)
        if (evt.phase === 'done') {
          setTimeout(() => {
            void loadSongs()
            void refreshStorage()
          }, 600)
        }
        if (evt.phase === 'error') setError(`发送失败：${evt.error ?? '未知错误'}`)
      }
    })
    return () => {
      connSub.remove()
      progSub.remove()
      if (clearTimer.current) clearTimeout(clearTimer.current)
    }
  }, [refreshStatus, loadSongs, refreshStorage])

  const handleConnect = useCallback(async() => {
    if (busy) return
    resumeWatchAutoConnect()
    setBusy('connect')
    setError('')
    try {
      await connectWatch()
      await refreshStatus()
    } catch (e: unknown) {
      setError(errMsg(e, '连接失败'))
      await refreshStatus(false)
    } finally {
      setBusy('')
    }
  }, [busy, refreshStatus])

  const handleDisconnect = useCallback(async() => {
    // 手动断开：本次运行不要再自动连回来
    suppressWatchAutoConnect()
    try {
      await disconnectWatch()
    } catch {}
    await refreshStatus(false)
  }, [refreshStatus])

  const handleAllowBackground = useCallback(async() => {
    const ok = await requestIgnoreBatteryOptimizations()
    if (!ok) toast('没打开系统授权页，请到「设置-应用-LX音乐-省电策略」选无限制')
    setTimeout(() => { void refreshKeepAlive() }, 1200)
  }, [refreshKeepAlive])

  const handleToggleKeepAlive = useCallback(async(next: boolean) => {
    if (keepAliveBusyRef.current) return
    keepAliveBusyRef.current = true
    setKeepAliveBusy(true)
    // 先乐观把开关拨过去，再等原生确认；失败/超时就拨回来并提示，不会出现「点了开关纹丝不动」
    setKeepAlive(prev => ({ ...prev, enabled: next }))
    try {
      const on = await Promise.race([
        setWatchKeepAlive(next),
        new Promise<boolean>((_, reject) => {
          setTimeout(() => { reject(new Error('手表桥接模块 2 秒没响应，请重试')) }, 2000)
        }),
      ])
      cache.keepAlive = { ...cache.keepAlive, enabled: on }
      setKeepAlive(prev => ({ ...prev, enabled: on }))
    } catch (e: unknown) {
      setKeepAlive(prev => ({ ...prev, enabled: !next }))
      toast(errMsg(e, '切换后台保活失败'))
    } finally {
      keepAliveBusyRef.current = false
      setKeepAliveBusy(false)
      // 服务拉起/停止有一点延迟，稍后把真实状态（含前台服务）再读回来
      setTimeout(() => { void refreshKeepAlive() }, 350)
    }
  }, [refreshKeepAlive])

  /** 从手机本地选音频文件发给手表（可多选，逐首串行发送） */
  const handlePickLocal = useCallback(async() => {
    if (localBusy) return
    if (!status.connected) {
      toast('请先连接手表')
      return
    }
    setLocalBusy(true)
    setError('')
    try {
      const files = await pickLocalAudioFiles()
      if (files.length === 0) return
      const tooLarge = files.filter(f => f.size > 32 * 1024 * 1024)
      const usable = files.filter(f => f.size <= 32 * 1024 * 1024)
      if (tooLarge.length > 0) toast(`${tooLarge.length} 首超过 32 MB，已跳过`)
      if (usable.length > 0) await sendLocalAudioFilesToWatch(usable)
    } catch (e: unknown) {
      setError(errMsg(e, '选择本地音乐失败'))
    } finally {
      setLocalBusy(false)
    }
  }, [localBusy, status.connected])

  const handlePing = useCallback(async() => {
    try {
      const res = await pingWatch()
      toast(res.ok ? `手表已回应，往返 ${res.rtt} ms` : '手表没有回应')
    } catch (e: unknown) {
      toast(errMsg(e, '探测失败'))
    }
  }, [])

  // 订阅「上一次传输中断」，发送失败在别的页面也能反映到这里
  useEffect(() => {
    setInterrupted(getInterruptedSend())
    const sub = addInterruptedSendListener(() => { setInterrupted(getInterruptedSend()) })
    return () => { sub.remove() }
  }, [])

  /** 断点续传上一次中断的那首：id 不变，手机端走 Range、手表端从已写长度接着写 */
  const handleResumeSend = useCallback(async() => {
    if (resumeBusy) return
    setResumeBusy(true)
    setError('')
    try {
      await resumeInterruptedSend()
      setInterrupted(getInterruptedSend())
      setTimeout(() => {
        void loadSongs()
        void refreshStorage()
      }, 600)
    } finally {
      setResumeBusy(false)
    }
  }, [resumeBusy, loadSongs, refreshStorage])

  const handleCancelSend = useCallback(async() => {
    await cancelWatchSend()
    toast('已请求取消，手表会回到列表')
  }, [])

  const handleRemove = useCallback(async(id: string) => {
    try {
      await removeWatchSong(id)
      setSongs(prev => prev.filter(s => s.id !== id))
      void refreshStorage()
      toast('已从手表删除')
    } catch (e: unknown) {
      toast(errMsg(e, '删除失败'))
    }
  }, [refreshStorage])

  const stateLabel = status.connected
    ? '已连接'
    : busy === 'connect'
      ? '连接中…'
      : downMsg
        ? '已断开连接'
        : '未连接'
  const stateColor = status.connected ? theme['c-primary-font'] : theme['c-font-label']
  const bridgeMissing = !isWatchBridgeAvailable

  // 按 SDK 上报的设备名匹配机型图与展示名；未连接或还没拿到名字时沿用上次连接的机型（默认 REDMI Watch 5）
  const watchArt = matchWatchArt(status.name) ?? DEFAULT_WATCH_ART
  const watchType = watchArt?.displayName ?? (status.name || '未知手表')
  const songsTotal = songs.reduce((sum, item) => sum + (item.size ?? 0), 0)
  const usedBytes = storage ? (storage.used ?? 0) : songsTotal
  const totalBytes = storage?.total ?? 0
  const storagePct = totalBytes > 0 ? Math.max(2, Math.min(100, Math.round((usedBytes / totalBytes) * 100))) : 0

  const singers = Array.from(new Set(songs.map(s => s.singer ?? '未知歌手')))
  const activeSinger = singerIdx >= 0 && singerIdx < singers.length ? singers[singerIdx] : ''
  const shownSongs = songs.filter(item => {
    if (activeSinger && (item.singer ?? '未知歌手') !== activeSinger) return false
    if (filter === 'cover') return !item.hasCover
    if (filter === 'lyric') return !item.hasLyric
    return true
  })
  const missingCount = songs.filter(item => !item.hasCover || !item.hasLyric || !item.hasBg).length

  const handleRepairAssets = useCallback(async() => {
    if (repairBusy) return
    if (!status.connected) {
      toast('请先连接手表')
      return
    }
    if (!missingCount) {
      toast('手表歌曲的封面、歌词和背景都齐了')
      return
    }
    setRepairBusy(true)
    try {
      const r = await repairWatchAssets(songs)
      const parts: string[] = []
      if (r.okCount) parts.push(`已补全 ${r.okCount} 首`)
      if (r.miss) parts.push(`${r.miss} 首无在线缓存`)
      if (r.fail) parts.push(`${r.fail} 首未取到资源`)
      toast(parts.length ? parts.join('，') : '没有需要补传的歌曲')
      if (r.okCount) await loadSongs()
    } catch (e: unknown) {
      toast(errMsg(e, '补全封面背景歌词失败'))
    } finally {
      setRepairBusy(false)
    }
  }, [repairBusy, status.connected, missingCount, songs, loadSongs])

  return (
    <ScrollView
      style={{ ...styles.container, backgroundColor: theme['c-content-background'] }}
      contentContainerStyle={wide ? { ...styles.content, ...styles.contentWide } : styles.content}
    >
      {/* 顶部 Hero：左侧机型外观 + 手表种类，右侧连接状态与操作；同一张卡，避免两栏高度不齐 */}
      <View style={{ ...styles.card, ...styles.heroCard, backgroundColor: theme['c-primary-background'] }}>
        <View style={styles.heroRow}>
          <View style={styles.heroLeft}>
            {watchArt
              ? <Image source={watchArt.src} style={styles.artImg} resizeMode="contain" />
              : null}
            <Text size={12} color={theme['c-font']} style={styles.artName} numberOfLines={1}>{watchType}</Text>
            <View style={{
              ...styles.artChip,
              backgroundColor: status.connected ? 'rgba(87, 214, 141, 0.18)' : theme['c-border-background'],
            }}>
              <Text size={10} color={status.connected ? theme['c-primary-font'] : theme['c-font-label']} numberOfLines={1}>
                {status.connected ? '已连接' : '未连接'}
              </Text>
            </View>
          </View>

          <View style={styles.heroRight}>
            <View style={styles.statusRow}>
              <View style={{ ...styles.dot, backgroundColor: status.connected ? theme['c-primary'] : theme['c-font-label'] }} />
              <Text style={{ ...styles.statusText, color: stateColor }} size={17}>{stateLabel}</Text>
            </View>
            <Text style={styles.hint} size={11} color={theme['c-font-label']}>
              {status.connected
                ? '可查看、删除手表本地的歌曲'
                : downMsg
                  ? downMsg
                  : '先在小米运动健康连接手表，再点下方按钮'}
            </Text>
            {error
              ? <Text style={styles.error} size={11} color="#ff6b6b">{error}</Text>
              : null}
            {bridgeMissing
              ? <Text style={styles.error} size={11} color="#ff6b6b">当前安装包没有手表桥接模块（WatchBridge）</Text>
              : null}
            {!bridgeMissing && !status.sdk && busy === ''
              ? <Text style={styles.error} size={11} color="#ffb020">安装包未检测到小米穿戴 SDK</Text>
              : null}

            <View style={styles.btnCol}>
              <TouchableOpacity
                style={{ ...styles.btn, ...styles.btnPrimary, backgroundColor: theme['c-primary'], opacity: busy === 'connect' ? 0.6 : 1 }}
                disabled={busy === 'connect'}
                onPress={() => { void handleConnect() }}
              >
                <Text size={12} color="#ffffff">{status.connected ? '重新连接' : (busy === 'connect' ? '连接中…' : '连接手表')}</Text>
              </TouchableOpacity>
              {status.connected
                ? <View style={styles.btnRowSmall}>
                    <TouchableOpacity style={{ ...styles.btnSmall, backgroundColor: theme['c-border-background'] }} onPress={() => { void handlePing() }}>
                      <Text size={11} color={theme['c-font']}>测试</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={{ ...styles.btnSmall, backgroundColor: theme['c-border-background'] }} onPress={() => { void handleDisconnect() }}>
                      <Text size={11} color={theme['c-font']}>断开</Text>
                    </TouchableOpacity>
                  </View>
                : null}
            </View>
          </View>
        </View>
      </View>

      {/* 手表存储：一行数字 + 占用条，未上报容量时显示破折号 */}
      <View style={{ ...styles.card, ...styles.storageCard, backgroundColor: theme['c-primary-background'] }}>
        <View style={styles.storageHead}>
          <Text size={12} color={theme['c-font-label']} numberOfLines={1}>手表存储</Text>
          <Text size={14} color={theme['c-font']} style={styles.storageValue} numberOfLines={1}>
            {storage && (totalBytes > 0 || usedBytes > 0) ? formatSize(usedBytes) : (songsTotal > 0 ? formatSize(songsTotal) : '—')}
          </Text>
        </View>
        {totalBytes > 0
          ? <View style={{ ...styles.storageTrack, backgroundColor: theme['c-border-background'] }}>
              <View style={{ ...styles.storageFill, width: `${storagePct}%`, backgroundColor: theme['c-primary'] }} />
            </View>
          : null}
        <Text size={11} color={theme['c-font-label']} style={styles.storageSub} numberOfLines={1}>
          {totalBytes > 0
            ? `总 ${formatSize(totalBytes)} · 可用 ${formatSize(storage?.free ?? 0)}`
            : status.connected
              ? `${songs.length} 首本地歌曲 · 手表未上报容量`
              : '连接手表后显示'}
        </Text>
      </View>

      <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
        <View style={styles.statusRow}>
          <Text style={{ ...styles.statusText, color: theme['c-font'] }} size={15}>后台保活</Text>
          <View style={styles.switchWrap}>
            <Switch
              value={keepAlive.enabled}
              disabled={keepAliveBusy}
              onValueChange={(v) => { void handleToggleKeepAlive(v) }}
              trackColor={{ false: theme['c-border-background'], true: theme['c-primary'] }}
              thumbColor="#ffffff"
            />
          </View>
        </View>
        <Text style={styles.hint} size={12} color={keepAlive.enabled && !keepAlive.service ? '#ffb020' : theme['c-font-label']}>
          {!keepAlive.enabled
            ? '已关闭，只在实际传输时临时保活'
            : keepAlive.service
              ? '后台常驻运行中（仅传输时唤醒 CPU，空闲自动休眠）'
              : '前台服务未在跑，把开关关再打开即可重新拉起'}
        </Text>
        {keepAlive.ignoringBattery
          ? null
          : <TouchableOpacity style={styles.linkRow} onPress={() => { void handleAllowBackground() }}>
              <Text size={12} color={theme['c-primary-font']}>电池优化未放行，点此允许后台运行</Text>
            </TouchableOpacity>}
      </View>

      {progress
        ? <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
            <Text style={styles.sectionTitle} size={14} color={theme['c-font']} numberOfLines={1}>
              {progress.name ? `《${progress.name}》` : '歌曲传输'}
            </Text>
            <Text style={styles.hint} size={12} color={progress.phase === 'error' ? '#ff6b6b' : theme['c-font-label']}>
              {phaseText(progress)}
            </Text>
            <View style={{ ...styles.progressTrack, backgroundColor: theme['c-border-background'] }}>
              <View
                style={{
                  ...styles.progressFill,
                  width: `${progress.phase === 'done' ? 100 : Math.max(2, Math.min(100, progress.percent))}%`,
                  backgroundColor: progress.phase === 'error' ? '#ff6b6b' : theme['c-primary'],
                }}
              />
            </View>
            {progress.phase === 'download' || progress.phase === 'send'
              ? <View style={styles.btnRow}>
                  <TouchableOpacity style={{ ...styles.btn, backgroundColor: theme['c-border-background'] }} onPress={() => { void handleCancelSend() }}>
                    <Text size={12} color={theme['c-font']}>取消发送</Text>
                  </TouchableOpacity>
                </View>
              : null}
            {progress.phase === 'error' && interrupted
              ? <View style={styles.btnRow}>
                  <TouchableOpacity
                    style={{ ...styles.btn, backgroundColor: theme['c-primary'], opacity: resumeBusy ? 0.6 : 1 }}
                    disabled={resumeBusy}
                    onPress={() => { void handleResumeSend() }}
                  >
                    <Text size={12} color="#ffffff">{resumeBusy ? '正在续传…' : '重新传输'}</Text>
                  </TouchableOpacity>
                </View>
              : null}
          </View>
        : null}

      {interrupted && !(progress && progress.phase !== 'error')
        ? <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
            <Text style={styles.sectionTitle} size={14} color={theme['c-font']} numberOfLines={1}>
              {`上次未传完：《${interrupted.name}》`}
            </Text>
            <Text style={styles.hint} size={12} color="#ffb020" numberOfLines={2}>
              {interrupted.reason}
            </Text>
            <View style={styles.btnRow}>
              <TouchableOpacity
                style={{ ...styles.btn, backgroundColor: theme['c-primary'], opacity: resumeBusy ? 0.6 : 1 }}
                disabled={resumeBusy}
                onPress={() => { void handleResumeSend() }}
              >
                <Text size={13} color="#ffffff">{resumeBusy ? '正在续传…' : '重新传输（断点续传）'}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{ ...styles.btn, backgroundColor: theme['c-border-background'] }}
                onPress={() => { dismissInterruptedSend(); setInterrupted(null) }}
              >
                <Text size={12} color={theme['c-font']}>忽略</Text>
              </TouchableOpacity>
            </View>
          </View>
        : null}

      <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
        <Text style={styles.sectionTitle} size={14} color={theme['c-font']}>
          从手机本地添加
        </Text>
        <Text style={styles.hint} size={12} color={theme['c-font-label']}>
          选择手机里的音频文件直接传进手表，支持 MP3 / FLAC / M4A / AAC / WAV / OGG / APE，单首不超过 32 MB
        </Text>
        <TouchableOpacity
          style={{
            ...styles.btn,
            ...styles.btnPrimary,
            marginTop: 10,
            paddingVertical: 9,
            backgroundColor: status.connected ? theme['c-primary'] : theme['c-border-background'],
            opacity: localBusy ? 0.6 : 1,
          }}
          disabled={localBusy || !status.connected}
          onPress={() => { void handlePickLocal() }}
        >
          <Text size={13} color={status.connected ? '#ffffff' : theme['c-font-label']}>
            {localBusy ? '正在发送…' : '选择本地音乐'}
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle} size={15} color={theme['c-font']}>
          手表已下载歌曲{songs.length > 0 ? `（${songs.length}）` : ''}
        </Text>
        <TouchableOpacity
          style={styles.refreshBtn}
          disabled={!status.connected || songsLoading}
          onPress={() => {
            void loadSongs()
            void refreshStorage()
          }}
        >
          <Text size={13} color={status.connected ? theme['c-primary-font'] : theme['c-font-label']}>
            {songsLoading ? '读取中…' : '刷新'}
          </Text>
        </TouchableOpacity>
      </View>

      {status.connected && songs.length > 0
        ? <View style={styles.filterBar}>
            {([['all', `全部 ${songs.length}`], ['cover', `缺封面 ${songs.filter(x => !x.hasCover).length}`], ['lyric', `缺歌词 ${songs.filter(x => !x.hasLyric).length}`]] as const).map(([key, label]) => (
              <TouchableOpacity
                key={key}
                style={{ ...styles.filterChip, backgroundColor: filter === key ? theme['c-primary'] : theme['c-primary-background'] }}
                onPress={() => { setFilter(key) }}
              >
                <Text size={12} color={filter === key ? '#ffffff' : theme['c-font']}>{label}</Text>
              </TouchableOpacity>
            ))}
            <TouchableOpacity
              style={{ ...styles.filterChip, backgroundColor: activeSinger ? theme['c-primary'] : theme['c-primary-background'] }}
              onPress={() => {
                setSingerIdx(prev => {
                  const next = prev + 1
                  return next >= singers.length ? -1 : next
                })
              }}
            >
              <Text size={12} color={activeSinger ? '#ffffff' : theme['c-font']} numberOfLines={1}>
                歌手：{activeSinger || '全部'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={{ ...styles.filterChip, backgroundColor: theme['c-primary'] }}
              disabled={repairBusy || !status.connected || !missingCount}
              onPress={() => { void handleRepairAssets() }}
            >
              <Text size={12} color="#ffffff">{repairBusy ? '补全中…' : `批量补全封面/背景/歌词（${missingCount}）`}</Text>
            </TouchableOpacity>
          </View>
        : null}
      {!status.connected
        ? <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
            <Text style={styles.empty} size={13} color={theme['c-font-label']}>连接手表后可在这里查看手表本地的歌曲</Text>
          </View>
        : songs.length === 0 && !songsLoading
          ? <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
              <Text style={styles.empty} size={13} color={theme['c-font-label']}>暂无歌曲。可以点上面的「选择本地音乐」，或在歌曲菜单里点「发送到手表」</Text>
            </View>
          : shownSongs.length === 0
            ? <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
                <Text style={styles.empty} size={13} color={theme['c-font-label']}>当前筛选条件下没有歌曲</Text>
              </View>
            : shownSongs.map(item => (
              <View key={item.id} style={{ ...styles.songRow, backgroundColor: theme['c-primary-background'] }}>
                <View style={styles.songMain}>
                  <Text style={styles.songName} size={15} color={theme['c-font']} numberOfLines={1}>{item.name ?? '未知歌曲'}</Text>
                  <Text style={styles.songSub} size={12} color={theme['c-font-label']} numberOfLines={1}>
                    {item.singer ?? '未知歌手'} · {formatSize(item.size)} · {(item.ext ?? '').toUpperCase()}
                    {` · ${item.hasCover ? '有封面' : '无封面'}/${item.hasLyric ? '有歌词' : '无歌词'}/${item.hasBg ? '有背景' : '无背景'}`}
                  </Text>
                </View>
                <TouchableOpacity style={styles.delBtn} onPress={() => { void handleRemove(item.id) }}>
                  <Text size={12} color="#ff6b6b">删除</Text>
                </TouchableOpacity>
              </View>
            ))}

      <Text style={styles.footer} size={12} color={theme['c-font-label']}>
        发送歌曲：在搜索 / 歌单 / 我的列表里打开歌曲菜单，选择「发送到手表」。在线歌曲只把直链发给手表，由手表自己下载（手表上会显示全屏进度）。上面的「选择本地音乐」才走蓝牙分块把本地文件传进手表。
      </Text>
    </ScrollView>
  )
}

const styles = createStyle({
  container: {
    flex: 1,
  },
  filterBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginBottom: 8,
  },
  filterChip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 14,
    marginRight: 6,
    marginBottom: 6,
  },
  content: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 32,
  },
  // 横屏：内容区限宽居中，别把卡片拉成整块屏幕宽
  contentWide: {
    width: '100%',
    maxWidth: 720,
    alignSelf: 'center',
  },
  card: {
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 10,
  },
  heroCard: {
    paddingBottom: 14,
  },
  heroRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  heroLeft: {
    width: 104,
    marginRight: 12,
    alignItems: 'center',
  },
  heroRight: {
    flex: 1,
    justifyContent: 'space-between',
  },
  art: {
    alignItems: 'center',
  },
  strap: {
    width: 46,
    height: 20,
    borderTopLeftRadius: 8,
    borderTopRightRadius: 8,
    borderBottomLeftRadius: 4,
    borderBottomRightRadius: 4,
  },
  body: {
    width: 84,
    height: 100,
    borderRadius: 22,
    borderWidth: 3,
    padding: 3,
  },
  screen: {
    flex: 1,
    borderRadius: 17,
    paddingHorizontal: 6,
    paddingVertical: 6,
    justifyContent: 'center',
  },
  screenTop: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 5,
  },
  screenDot: {
    width: 4,
    height: 4,
    borderRadius: 2,
    marginRight: 3,
  },
  screenBar: {
    height: 5,
    borderRadius: 3,
    marginBottom: 3,
  },
  screenCount: {
    marginTop: 2,
  },
  artImg: {
    width: 84,
    height: 132,
  },
  artName: {
    marginTop: 6,
    fontWeight: '700',
  },
  artChip: {
    marginTop: 5,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
  },
  storageCard: {
    paddingVertical: 11,
  },
  storageHead: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
  },
  storageValue: {
    fontWeight: '700',
  },
  storageTrack: {
    height: 4,
    borderRadius: 2,
    marginTop: 7,
    overflow: 'hidden',
  },
  storageFill: {
    height: 4,
    borderRadius: 2,
  },
  storageSub: {
    marginTop: 6,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  switchWrap: {
    flex: 1,
    alignItems: 'flex-end',
  },
  dot: {
    width: 9,
    height: 9,
    borderRadius: 5,
    marginRight: 8,
  },
  statusText: {
    fontWeight: '700',
  },
  hint: {
    marginTop: 6,
    lineHeight: 17,
  },
  linkRow: {
    marginTop: 6,
    paddingVertical: 2,
  },
  error: {
    marginTop: 6,
    lineHeight: 17,
  },
  btnRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 10,
  },
  btnCol: {
    marginTop: 10,
  },
  btnRowSmall: {
    flexDirection: 'row',
    marginTop: 8,
  },
  btn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 16,
    marginLeft: 8,
  },
  btnSmall: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 6,
    borderRadius: 14,
    marginRight: 6,
  },
  btnPrimary: {
    alignItems: 'center',
    marginLeft: 0,
  },
  progressTrack: {
    height: 5,
    borderRadius: 3,
    marginTop: 8,
    overflow: 'hidden',
  },
  progressFill: {
    height: 5,
    borderRadius: 3,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    marginTop: 4,
    marginBottom: 8,
  },
  sectionTitle: {
    fontWeight: '700',
  },
  refreshBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  empty: {
    textAlign: 'center',
    paddingVertical: 14,
    lineHeight: 18,
  },
  songRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginBottom: 8,
  },
  songMain: {
    flex: 1,
    marginRight: 8,
  },
  songName: {
    fontWeight: '600',
  },
  songSub: {
    marginTop: 3,
  },
  delBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  footer: {
    marginTop: 8,
    lineHeight: 17,
    paddingHorizontal: 2,
  },
})
