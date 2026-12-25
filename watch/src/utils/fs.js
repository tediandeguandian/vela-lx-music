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

/**
 * 定位写二进制：从 position 处开始写（不 append）。
 * 续传时盘上那半截长度不是整块边界（掉电/闪退正好落在两块之间）时用它把
 * 「第一块」写回对齐位置，之后的块再 append，最终长度正好等于 size。
 * 固件没有 truncate，所以只能靠「覆盖写 + 按序追加」保证长度精确。
 */
export function writeBufferAt(uri, buffer, position, cb) {
  invoke(file.writeArrayBuffer, { uri, buffer, position: position || 0 }, (ok) => { if (cb) cb(ok) })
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

/** 移动/重命名文件（同分区）：下载先写 .part，完成后 move 成正式文件 */
export function move(srcUri, dstUri, cb) {
  invoke(file.move, { srcUri, dstUri }, (ok) => { if (cb) cb(ok) })
}

export function deleteFile(uri, cb) {
  invoke(file.delete, { uri }, (ok) => { if (cb) cb(ok) })
}

/** 复制文件（srcUri 可以是应用资源路径，比如 /common/selftest.mp3） */
export function copy(srcUri, dstUri, cb) {
  invoke(file.copy, { srcUri, dstUri }, (ok) => { if (cb) cb(ok) })
}

/**
 * 读二进制文件：成功回 Uint8Array（固件可能回 ArrayBuffer / { buffer: ArrayBuffer } / Uint8Array，
 * 统一在 dl.js 的 toU8 里转）。直连下载用 file 模式的临时文件时用它读回来。
 */
export function readArrayBuffer(uri, cb) {
  invoke(file.readArrayBuffer, { uri }, (ok, data) => { if (cb) cb(ok ? data : null) })
}

export function listDir(uri, cb) {
  invoke(file.list, { uri }, (ok, data) => {
    if (!ok) { if (cb) cb([]); return }
    if (cb) cb((data && data.fileList) || [])
  })
}
