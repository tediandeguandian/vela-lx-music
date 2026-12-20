/**
 * @system.file 的薄封装：全部走 invoke（回调 / Promise 两种固件形态都兼容），
 * 失败统一降级为 null/false，不让单点 I/O 失败崩掉接收流程。
 */
import file from '@system.file'
import { invoke } from './api.js'

export function mkdir(uri, cb) {
  invoke(file.mkdir, { uri, recursive: true }, (ok) => { if (cb) cb(ok) })
}

export function getInfo(uri, cb) {
  invoke(file.get, { uri }, (ok, data) => { if (cb) cb(ok ? (data || null) : null) })
}

export function access(uri, cb) {
  invoke(file.access, { uri }, (ok) => { if (cb) cb(ok) })
}

/**
 * 追加写二进制块（append=true 时 position 无效）。
 * buffer 必须是 Uint8Array。
 */
export function appendBuffer(uri, buffer, cb) {
  invoke(file.writeArrayBuffer, { uri, buffer, append: true }, (ok) => { if (cb) cb(ok) })
}

/** 覆盖写二进制（从 0 开始） */
export function writeBuffer(uri, buffer, cb) {
  invoke(file.writeArrayBuffer, { uri, buffer, position: 0 }, (ok) => { if (cb) cb(ok) })
}

export function writeText(uri, text, cb) {
  invoke(file.writeText, { uri, text }, (ok) => { if (cb) cb(ok) })
}

export function readText(uri, cb) {
  invoke(file.readText, { uri }, (ok, data) => {
    if (!ok) { if (cb) cb(null); return }
    if (cb) cb(data && data.text ? data.text : '')
  })
}

export function deleteFile(uri, cb) {
  invoke(file.delete, { uri }, (ok) => { if (cb) cb(ok) })
}

/** 复制文件（srcUri 可以是应用资源路径，比如 /common/selftest.mp3） */
export function copy(srcUri, dstUri, cb) {
  invoke(file.copy, { srcUri, dstUri }, (ok) => { if (cb) cb(ok) })
}

export function listDir(uri, cb) {
  invoke(file.list, { uri }, (ok, data) => {
    if (!ok) { if (cb) cb([]); return }
    if (cb) cb((data && data.fileList) || [])
  })
}
