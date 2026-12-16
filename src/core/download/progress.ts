export interface ExportProgress {
  id: string
  name: string
  // 0 ~ 1，无法获取文件大小时为 0
  progress: number
}

type Listener = (info: ExportProgress | null) => void

let current: ExportProgress | null = null
const listeners = new Set<Listener>()

export const getExportProgress = () => current

export const setExportProgress = (info: ExportProgress | null) => {
  current = info
  listeners.forEach(listener => { listener(info) })
}

export const subscribeExportProgress = (listener: Listener) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
