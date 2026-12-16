import RNFS from 'react-native-fs'
import { getMusicUrl } from '@/core/music'
import { getSelectedManagedFolder, setSelectedManagedFolder } from '@/utils/data'
import {
  existsFile,
  mkdir,
  moveFile,
  selectManagedFolder,
  privateStorageDirectoryPath,
  stat,
  unlink,
} from '@/utils/fs'
import { toast } from '@/utils/tools'
import { log } from '@/utils/log'
import settingState from '@/store/setting/state'
import { setExportProgress } from './progress'

export { subscribeExportProgress, getExportProgress } from './progress'
export type { ExportProgress } from './progress'

// 音质 -> 文件后缀，用于 URL 里取不到后缀时兜底
const qualityExtMap: Partial<Record<LX.Quality, string>> = {
  '128k': 'mp3',
  '192k': 'mp3',
  '320k': 'mp3',
  flac: 'flac',
  flac24bit: 'flac',
  ape: 'ape',
  wav: 'wav',
}

const urlExtRxp = /\.(mp3|flac|m4a|aac|wav|ape|ogg)(?:$|\?)/i
const illegalNameRxp = /[\\/:*?"<>|\r\n]/g

// 防止同一首歌被重复点下载
const exportingIds = new Set<string>()

const getExt = (url: string, quality: LX.Quality) => {
  const match = urlExtRxp.exec(url)
  if (match) return match[1].toLowerCase()
  return qualityExtMap[quality] ?? 'mp3'
}

const getFileName = (musicInfo: LX.Music.MusicInfo) => {
  const template = settingState.setting['download.fileName'] ?? '歌名 - 歌手'
  const name = musicInfo.name || '未知歌曲'
  // 多个歌手用「、」连接，避免文件名里出现斜杠
  const singer = (musicInfo.singer || '未知歌手').replace(/\s*\/\s*/g, '、')
  let fileName: string
  switch (template) {
    case '歌名':
      fileName = name
      break
    case '歌手 - 歌名':
      fileName = `${singer} - ${name}`
      break
    default:
      fileName = `${name} - ${singer}`
      break
  }
  return fileName.replace(illegalNameRxp, '_').trim().slice(0, 120)
}

// 取保存目录，没有授权过就让用户选一次，并持久化授权
const getSaveDir = async() => {
  let dir = await getSelectedManagedFolder()
  if (dir) return dir

  const uri = await selectManagedFolder(true)
  if (!uri || !uri.isDirectory || !uri.path) throw new Error('NO_SAVE_DIR')
  dir = uri.path
  await setSelectedManagedFolder(dir)
  return dir
}

const downloadFile = async(url: string, targetPath: string, musicInfo: LX.Music.MusicInfo) => {
  const { promise } = RNFS.downloadFile({
    fromUrl: url,
    toFile: targetPath,
    headers: {
      // 部分音源会校验 UA，带上一个常规浏览器的
      'User-Agent': 'Mozilla/5.0 (Linux; Android 12; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    },
    progressInterval: 300,
    progress: ({ contentLength, bytesWritten }) => {
      setExportProgress({
        id: musicInfo.id,
        name: musicInfo.name,
        progress: contentLength > 0 ? bytesWritten / contentLength : 0,
      })
    },
  })

  const result = await promise
  if (result.statusCode && (result.statusCode < 200 || result.statusCode >= 300)) {
    throw new Error(`HTTP_${result.statusCode}`)
  }
  const file = await stat(targetPath)
  if (!file.size) throw new Error('FILE_EMPTY')
  return file.size
}

export interface ExportMusicOptions {
  musicInfo: LX.Music.MusicInfo
  // 不传则跟随「设置 -> 播放设置 -> 音质」里的选择
  quality?: LX.Quality
}

/**
 * 把指定歌曲下载到用户选定的目录（SAF），返回最终文件名
 */
export const exportMusic = async({ musicInfo, quality }: ExportMusicOptions): Promise<string> => {
  const t = (key: Parameters<typeof global.i18n.t>[0]) => global.i18n.t(key)

  if (musicInfo.source == 'local') {
    toast(t('download_local_tip'))
    return ''
  }
  if (exportingIds.has(musicInfo.id)) {
    toast(t('download_ing_tip'))
    return ''
  }

  exportingIds.add(musicInfo.id)
  const qualityValue = quality ?? settingState.setting['player.playQuality']
  let tempFile = ''

  try {
    const saveDir = await getSaveDir()

    let url = await getMusicUrl({ musicInfo, quality: qualityValue })
    const fileName = `${getFileName(musicInfo)}.${getExt(url, qualityValue)}`

    const tempDir = `${privateStorageDirectoryPath}/download`
    if (!await existsFile(tempDir)) await mkdir(tempDir)
    tempFile = `${tempDir}/${fileName}`
    if (await existsFile(tempFile)) await unlink(tempFile)

    setExportProgress({ id: musicInfo.id, name: musicInfo.name, progress: 0 })

    try {
      await downloadFile(url, tempFile, musicInfo)
    } catch (err) {
      // 直链带时效，大文件下到一半可能 403/断链，刷新链接后重试一次
      log.warn('exportMusic download failed, retry with fresh url: ' + (err as Error).message)
      url = await getMusicUrl({ musicInfo, quality: qualityValue, isRefresh: true })
      await downloadFile(url, tempFile, musicInfo)
    }

    // 移动到用户选的目录，SAF 目标形如 content://.../tree/xxx/文件名
    await moveFile(tempFile, `${saveDir}/${fileName}`)
    tempFile = ''

    log.info('exportMusic success: ' + fileName)
    toast(`${t('download_success_tip')}: ${fileName}`, 'long')
    return fileName
  } catch (err) {
    const message = (err as Error).message
    log.warn('exportMusic failed: ' + message)
    toast(message == 'NO_SAVE_DIR' ? t('download_no_dir_tip') : `${t('download_failed_tip')}: ${message}`, 'long')
    return ''
  } finally {
    exportingIds.delete(musicInfo.id)
    setExportProgress(null)
    if (tempFile && await existsFile(tempFile)) void unlink(tempFile)
  }
}
