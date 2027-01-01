/** 输出增益（仅衰减）：0 dB 最大，-30 dB 最轻。线性增益 = 10^(dB/20)。 */
export const GAIN_MIN_DB = -30
export const GAIN_MAX_DB = 0
export const GAIN_PRESETS = [0, -3, -6, -9, -12, -18, -24, -30]

/** 规整到 [-30, 0] 的整数 dB；非法值回落到 0 dB */
export function clampGainDb(v) {
  const n = Number(v)
  if (!isFinite(n)) return 0
  return Math.max(GAIN_MIN_DB, Math.min(GAIN_MAX_DB, Math.round(n)))
}

/** dB → 线性幅度倍率 */
export function gainFactor(db) {
  return Math.pow(10, clampGainDb(db) / 20)
}

/** 触摸条上的横坐标 → dB（左端 -30 dB，右端 0 dB） */
export function gainFromX(x, left, width) {
  if (!(width > 0)) return 0
  const r = Math.max(0, Math.min(1, (Number(x) - Number(left)) / width))
  if (!isFinite(r)) return 0
  return clampGainDb(GAIN_MIN_DB + r * (GAIN_MAX_DB - GAIN_MIN_DB))
}

/** 增益条上的位置比例（0 = -30 dB，1 = 0 dB） */
export function gainRatio(db) {
  return (clampGainDb(db) - GAIN_MIN_DB) / (GAIN_MAX_DB - GAIN_MIN_DB)
}