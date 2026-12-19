import { useCallback, useEffect, useRef, useState } from 'react'
import { Image, ScrollView, Switch, TouchableOpacity, View } from 'react-native'
import Text from '@/components/common/Text'
import { useTheme } from '@/store/theme/hook'
import { createStyle, toast } from '@/utils/tools'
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
import { matchWatchArt } from './watchArt'

const emptyStatus: WatchStatus = { sdk: false, host: false, connected: false, name: '', nodeId: '' }
const emptyKeepAlive: WatchKeepAliveInfo = { service: false, ignoringBattery: false, enabled: false }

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
    case 'done': return '已发送到手表'
    case 'error': return `发送失败：${p.error ?? '未知错误'}`
    default: return ''
  }
}

/** 兜底手表示意：设备名没匹配到机型图时用 View 画一个（按 432×514 长方圆角屏比例），不依赖图片资源 */
const WatchFallback = ({ theme, connected, songCount }: { theme: LX.ActiveTheme, connected: boolean, songCount: number }) => {
  const strapColor = theme['c-border-background']
  const screenBg = connected ? '#0c1a12' : '#101215'
  const barColor = connected ? '#245239' : '#212529'
  return (
    <View style={styles.art}>
      <View style={{ ...styles.strap, backgroundColor: strapColor }} />
      <View style={{ ...styles.body, borderColor: connected ? theme['c-primary'] : strapColor }}>
        <View style={{ ...styles.screen, backgroundColor: screenBg }}>
          <View style={styles.screenTop}>
            <View style={{ ...styles.screenDot, backgroundColor: connected ? '#57d68d' : '#4a4a4a' }} />
            <Text size={8} color={connected ? '#9fe0bf' : '#7a7a7a'}>{connected ? '在线' : '离线'}</Text>
          </View>
          <View style={{ ...styles.screenBar, width: 40, backgroundColor: barColor }} />
          <View style={{ ...styles.screenBar, width: 30, backgroundColor: barColor }} />
          <View style={{ ...styles.screenBar, width: 36, backgroundColor: barColor }} />
          <Text size={8} color={connected ? '#7fbf9c' : '#6c6c6c'} style={styles.screenCount}>{songCount} 首</Text>
        </View>
      </View>
      <View style={{ ...styles.strap, height: 26, backgroundColor: strapColor }} />
    </View>
  )
}

export default () => {
  const theme = useTheme()
  const [status, setStatus] = useState<WatchStatus>(emptyStatus)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [songs, setSongs] = useState<WatchSong[]>([])
  const [songsLoading, setSongsLoading] = useState(false)
  const [progress, setProgress] = useState<WatchSendProgress | null>(null)
  const [keepAlive, setKeepAlive] = useState<WatchKeepAliveInfo>(emptyKeepAlive)
  const [keepAliveBusy, setKeepAliveBusy] = useState(false)
  const [storage, setStorage] = useState<WatchStorage | null>(null)
  const connectedRef = useRef(false)
  const clearTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const loadSongs = useCallback(async() => {
    if (!connectedRef.current) return
    setSongsLoading(true)
    try {
      const list = await listWatchSongs()
      setSongs(list)
      setError('')
    } catch (e: unknown) {
      setError(errMsg(e, '读取手表歌曲列表失败'))
    } finally {
      setSongsLoading(false)
    }
  }, [])

  const refreshStorage = useCallback(async() => {
    if (!connectedRef.current) return
    try {
      setStorage(await getWatchStorage())
    } catch {
      // 老固件不支持就保持上一次的数值，不弹错
    }
  }, [])

  const refreshKeepAlive = useCallback(async() => {
    setKeepAlive(await getWatchKeepAliveInfo())
  }, [])

  const refreshStatus = useCallback(async(loadList = true) => {
    const st = await getWatchStatus()
    connectedRef.current = st.connected
    setStatus(st)
    void refreshKeepAlive()
    if (st.connected) {
      if (loadList) void loadSongs()
      void refreshStorage()
    } else {
      setSongs([])
      setStorage(null)
    }
  }, [loadSongs, refreshKeepAlive, refreshStorage])

  useEffect(() => {
    void refreshStatus()
    const connSub = addWatchConnectionListener((evt) => {
      if (evt.state === 'connected') {
        void refreshStatus()
      } else if (evt.state === 'disconnected') {
        connectedRef.current = false
        setStatus(prev => ({ ...prev, connected: false }))
        setSongs([])
        setStorage(null)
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
    if (keepAliveBusy) return
    setKeepAliveBusy(true)
    try {
      const on = await setWatchKeepAlive(next)
      setKeepAlive(prev => ({ ...prev, enabled: on }))
      setTimeout(() => { void refreshKeepAlive() }, 400)
    } catch (e: unknown) {
      toast(errMsg(e, '切换后台保活失败'))
    } finally {
      setKeepAliveBusy(false)
    }
  }, [keepAliveBusy, refreshKeepAlive])

  const handlePing = useCallback(async() => {
    try {
      const res = await pingWatch()
      toast(res.ok ? `手表已回应，往返 ${res.rtt} ms` : '手表没有回应')
    } catch (e: unknown) {
      toast(errMsg(e, '探测失败'))
    }
  }, [])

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
      : '未连接'
  const stateColor = status.connected ? theme['c-primary-font'] : theme['c-font-label']
  const bridgeMissing = !isWatchBridgeAvailable

  // 按 SDK 上报的设备名匹配机型图与展示名（无线手表 → null → 用兜底示意）
  const watchArt = matchWatchArt(status.name)
  const watchType = status.connected
    ? (watchArt?.displayName ?? (status.name || '未知手表'))
    : '等待连接'
  const songsTotal = songs.reduce((sum, item) => sum + (item.size ?? 0), 0)
  const usedBytes = storage ? (storage.used ?? 0) : songsTotal
  const totalBytes = storage?.total ?? 0
  const storagePct = totalBytes > 0 ? Math.max(2, Math.min(100, Math.round((usedBytes / totalBytes) * 100))) : 0

  return (
    <ScrollView style={{ ...styles.container, backgroundColor: theme['c-content-background'] }} contentContainerStyle={styles.content}>
      {/* 顶部 Hero：左侧机型外观 + 手表种类，右侧连接状态与操作；同一张卡，避免两栏高度不齐 */}
      <View style={{ ...styles.card, ...styles.heroCard, backgroundColor: theme['c-primary-background'] }}>
        <View style={styles.heroRow}>
          <View style={styles.heroLeft}>
            {watchArt
              ? <Image source={watchArt.src} style={styles.artImg} resizeMode="contain" />
              : <WatchFallback theme={theme} connected={status.connected} songCount={songs.length} />}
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
          <View style={{ ...styles.dot, backgroundColor: keepAlive.enabled ? theme['c-primary'] : theme['c-font-label'] }} />
          <Text style={{ ...styles.statusText, color: theme['c-font'] }} size={14}>后台保活</Text>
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
        <Text style={styles.hint} size={12} color={theme['c-font-label']}>
          {keepAlive.enabled
            ? `常驻通知 + 唤醒锁已开启${keepAlive.service ? '（运行中）' : ''}，不连手表也会在后台等着，随时可以推送歌曲。`
            : '关闭时只在传输期间临时挂前台服务；打开后退出 App 也能保持连接。'}
        </Text>
        <Text style={styles.hint} size={12} color={theme['c-font-label']}>
          电池优化：{keepAlive.ignoringBattery ? '已放行' : '未放行'}
        </Text>
        {keepAlive.ignoringBattery
          ? <Text style={styles.hint} size={12} color={theme['c-font-label']}>
              HyperOS 还需到「应用设置 - 省电策略」选「无限制」并允许自启动
            </Text>
          : <View style={styles.btnRow}>
              <TouchableOpacity style={{ ...styles.btn, backgroundColor: theme['c-border-background'] }} onPress={() => { void handleAllowBackground() }}>
                <Text size={13} color={theme['c-font']}>允许后台运行</Text>
              </TouchableOpacity>
            </View>}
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
          </View>
        : null}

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

      {!status.connected
        ? <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
            <Text style={styles.empty} size={13} color={theme['c-font-label']}>连接手表后可在这里查看手表本地的歌曲</Text>
          </View>
        : songs.length === 0 && !songsLoading
          ? <View style={{ ...styles.card, backgroundColor: theme['c-primary-background'] }}>
              <Text style={styles.empty} size={13} color={theme['c-font-label']}>暂无歌曲。在「LX Music 伴侣」里打开歌曲菜单，点「发送到手表」</Text>
            </View>
          : songs.map(item => (
              <View key={item.id} style={{ ...styles.songRow, backgroundColor: theme['c-primary-background'] }}>
                <View style={styles.songMain}>
                  <Text style={styles.songName} size={15} color={theme['c-font']} numberOfLines={1}>{item.name ?? '未知歌曲'}</Text>
                  <Text style={styles.songSub} size={12} color={theme['c-font-label']} numberOfLines={1}>
                    {item.singer ?? '未知歌手'} · {formatSize(item.size)} · {(item.ext ?? '').toUpperCase()}
                  </Text>
                </View>
                <TouchableOpacity style={styles.delBtn} onPress={() => { void handleRemove(item.id) }}>
                  <Text size={12} color="#ff6b6b">删除</Text>
                </TouchableOpacity>
              </View>
          ))}

      <Text style={styles.footer} size={12} color={theme['c-font-label']}>
        发送歌曲：在搜索 / 歌单 / 我的列表里打开歌曲菜单，选择「发送到手表」。传输期间手表会停在同步界面并保持常亮，也可以在手表扬界面点「取消同步」。下载中的音频存放于 App 缓存目录，可用「设置 - 其他 - 资源缓存」清理。
      </Text>
    </ScrollView>
  )
}

const styles = createStyle({
  container: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 32,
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
