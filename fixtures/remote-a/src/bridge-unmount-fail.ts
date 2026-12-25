/**
 * 卸载失败故障注入契约（用于真实浏览器验证 MFU-016 卸载失败后容器持久封锁）。
 * mount 正常渲染内容；unmount 主动抛出错误，触发宿主封锁容器（隐藏重试按钮，仅保留整页刷新）。
 */
import type { BridgeApp } from '@fulgurjs/federation/vue'

let mountCount = 0

const contract: BridgeApp = {
  mount(el) {
    mountCount++
    el.innerHTML = `<div data-testid="unmount-fail-mounted" data-mounts="${mountCount}">unmount-fail-app-mounted#${mountCount}</div>`
  },
  unmount() {
    throw new Error('E2E_UNMOUNT_BOOM')
  },
}

export default contract
