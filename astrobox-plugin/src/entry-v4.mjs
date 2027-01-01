// API Level 4（AstroBox 2.2.x）入口：导出 lifecycle / event 两个接口
import { backend } from './main.mjs'
import { Element, render } from 'astrobox:psys-host-v4/ui'

export const lifecycle = {
  async onLoad() {
    await backend.onLoad()
  },
}

export const event = {
  async onEvent(kind, payload) {
    await backend.onEvent(kind, payload)
    return ''
  },
  async onUiEvent(id, evt, payload) {
    return ''
  },
  async onUiRender(id) {
    const root = new Element('div', null).flex().flexDirection('column')
    const title = new Element('p', 'LX Music 伴侣已加载')
    render(id, root.child(title))
  },
  async onCardRender(id) {},
}
