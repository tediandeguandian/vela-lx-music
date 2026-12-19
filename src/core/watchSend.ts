import { getMusicUrl } from '@/core/music'
import { toast } from '@/utils/tools'
import { isWatchBridgeAvailable, sendSongToWatch } from '@/utils/watchBridge'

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

export const sendMusicToWatch = async({ musicInfo }: { musicInfo: LX.Music.MusicInfo }) => {
  if (!isWatchBridgeAvailable) {
    toast('当前安装包没有手表桥接模块，无法发送')
    return
  }
  if (musicInfo.source === 'local') {
    toast('本地歌曲暂不支持发送到手表')
    return
  } const info = musicInfo
  const id = hashId(`${info.source}_${info.id}`)
  if (sendingIds.has(id)) {
    toast('这首歌正在发送到手表')
    return
  }
  sendingIds.add(id)
  toast(`正在获取音频：${info.name}`)
  try {
    const url = await getMusicUrl({ musicInfo })
    if (!url) throw new Error('没有拿到播放地址')
    const res = await sendSongToWatch({
      id,
      url,
      name: info.name || '未知歌曲',
      singer: info.singer || '未知歌手',
      ext: guessExt(url),
    })
    toast(res.skipped ? '手表上已有这首歌' : '已发送到手表，可在设备页查看')
  } catch (e: any) {
    const code: string = e?.code ?? ''
    const msg: string = e?.message ?? String(e)
    if (code === 'not_connected') toast('手表未连接，请先到「设备」页连接手表')
    else if (code === 'timeout') toast('手表没有回应，确认手表端 LX音乐 正在运行')
    else if (code === 'canceled') toast('已取消这次同步')
    else if (code === 'download_incomplete') toast('音频没下载完，再发一次会从断点继续')
    else if (code === 'too_large') toast('文件超过 32 MB，手表端不支持')
    else if (code === 'signature_mismatch') toast('签名校验失败：手机与手表签名不一致')
    else toast('发送到手表失败：' + msg)
  } finally {
    sendingIds.delete(id)
  }
}
