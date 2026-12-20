// @system.device 桩：模拟 Redmi Watch 5 的存储容量
export default {
  getTotalStorage(o) {
    o && o.success && o.success({ totalStorage: 1907 * 1024 * 1024 })
    o && o.complete && o.complete()
  },
  getAvailableStorage(o) {
    o && o.success && o.success({ availableStorage: 1320 * 1024 * 1024 })
    o && o.complete && o.complete()
  }
}
