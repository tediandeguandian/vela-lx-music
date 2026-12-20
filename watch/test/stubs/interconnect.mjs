const inst = globalThis.__icInst || (globalThis.__icInst = {
  sent: [], onmessage: null, subscribeCb: null,
  send(opt) { inst.sent.push(opt.data); if (opt.success) opt.success() },
  subscribe(cb) { inst.subscribeCb = cb }
})
export default { instance() { return inst } }
export const __inst = inst
