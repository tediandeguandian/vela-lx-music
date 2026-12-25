import { httpGet } from '@/utils/request'
import { downloadFile, stopDownload, temporaryDirectoryPath } from '@/utils/fs'
import { installApk } from '@/utils/nativeModules/utils'
import {
  APP_PROVIDER_NAME,
  APP_RELEASES_URL,
  APP_UPDATE_MANIFEST_URL,
  APP_UPDATE_MANIFEST_MIRRORS,
} from '@/config/constant'

// 更新清单是我们自己仓库里的一个纯文本 json（mobile/publish/version.json），
// 内容形如 { "version": "1.0.0-beta.7", "desc": "- 修复xxx", "history": [...], "downloadUrl": "可选直链" }
// 只请求 GitHub raw + jsDelivr 镜像，不再走上游的 npm / gitee 清单。
const address = [
  APP_UPDATE_MANIFEST_URL,
  ...APP_UPDATE_MANIFEST_MIRRORS,
]

// 本包只出 arm64-v8a，APK 文件名不带 ABI 后缀，统一按 version 拼
const apkFileName = version => `lx-music-mobile-v${version}.apk`

const request = async(url, retryNum = 0) => {
  return new Promise((resolve, reject) => {
    httpGet(url, {
      timeout: 10000,
    }, (err, resp, body) => {
      if (err || resp.statusCode != 200) {
        ++retryNum >= 3
          ? reject(err || new Error(resp.statusMessage || resp.statusCode))
          : request(url, retryNum).then(resolve).catch(reject)
      } else resolve(body)
    })
  })
}

const getDirectInfo = async(url) => {
  return request(url).then(info => {
    if (info.version == null) throw new Error('failed')
    return info
  })
}

// 最近一次成功取到的清单，下载新版时用它里面的 downloadUrl（如果填了）
let lastInfo = null

export const getVersionInfo = async(index = 0) => {
  if (index >= address.length) throw new Error('failed')
  return getDirectInfo(address[index]).then(info => {
    lastInfo = info
    return info
  }).catch(err => getVersionInfo(index + 1).catch(() => { throw err }))
}

let downloadJobId = null
const noop = (total, download) => {}
let apkSavePath

export const downloadNewVersion = async(version, onDownload = noop) => {
  // 清单里给了直链就用直链（以后挂到 Cloudflare 只需改 json，不用发版），
  // 否则按约定去 GitHub Releases 取
  const url = (lastInfo?.downloadUrl && lastInfo.version == version)
    ? lastInfo.downloadUrl
    : `${APP_RELEASES_URL}/download/v${version}/${apkFileName(version)}`
  const savePath = temporaryDirectoryPath + '/lx-music-mobile.apk'

  if (downloadJobId) stopDownload(downloadJobId)

  const { jobId, promise } = downloadFile(url, savePath, {
    progressInterval: 500,
    connectionTimeout: 20000,
    readTimeout: 30000,
    begin({ statusCode, contentLength }) {
      onDownload(contentLength, 0)
    },
    progress({ contentLength, bytesWritten }) {
      onDownload(contentLength, bytesWritten)
    },
  })
  downloadJobId = jobId
  return promise.then(() => {
    apkSavePath = savePath
    return updateApp()
  })
}

export const updateApp = async() => {
  if (!apkSavePath) throw new Error('apk Save Path is null')
  await installApk(apkSavePath, APP_PROVIDER_NAME)
}
