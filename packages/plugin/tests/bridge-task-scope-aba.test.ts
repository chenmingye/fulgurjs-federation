// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, KeepAlive, nextTick, ref, watch } from 'vue'
import React, { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { clearAppContext, provideAppContext } from '../src/context'
import { createBridgeActivation, createBridgeLifecycle, type BridgeTaskScope } from '../src/bridge-core'
import { defineBridgeApp as defineVueBridgeApp } from '../src/bridge-app-vue'
import { createVueBridgeAppWithLoader } from '../src/bridge-host-vue'
import { defineBridgeApp as defineReactBridgeApp } from '../src/bridge-app-react'
import { createReactBridgeAppWithLoader } from '../src/bridge-host-react'

const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('P0-R3 GREEN：BridgeTaskScope / createScope 彻底防 A -> B -> A 与全生命周期回归', () => {
  beforeEach(() => {
    ;(globalThis as any).__FULGURJS_RUNTIME__ = {
      loadRemote: vi.fn(),
      clearSessionState: vi.fn(),
    }
    clearAppContext()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    clearAppContext()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('1. 前台任务 A -> B -> A（中间从未调用守卫）永久返回 false', () => {
    const ac = new AbortController()
    const activation = createBridgeActivation(true)
    const lifecycle = createBridgeLifecycle(ac.signal, activation)

    const scope = lifecycle.createScope('A')
    const guard = scope.capture()
    scope.setKey('B')
    scope.setKey('A')

    expect(scope.getKey()).toBe('A')
    expect(guard()).toBe(false)
    expect(guard()).toBe(false)
  })

  it('2. A -> B -> A（中间调用守卫）在 B 期与切回 A 后均返回 false', () => {
    const ac = new AbortController()
    const activation = createBridgeActivation(true)
    const lifecycle = createBridgeLifecycle(ac.signal, activation)

    const scope = lifecycle.createScope('A')
    const guard = scope.capture()
    scope.setKey('B')
    expect(guard()).toBe(false)
    scope.setKey('A')
    expect(guard()).toBe(false)
  })

  it('3. 后台任务（allowInactive: true）A -> B -> A（中间不调用守卫）永久返回 false，且跨失活仍正常存活', () => {
    const ac = new AbortController()
    const activation = createBridgeActivation(true)
    const lifecycle = createBridgeLifecycle(ac.signal, activation)

    const scope = lifecycle.createScope('A')
    const bgGuardSameRecord = scope.capture({ allowInactive: true })
    activation.setActive(false)
    expect(bgGuardSameRecord()).toBe(true)
    activation.setActive(true)
    expect(bgGuardSameRecord()).toBe(true)

    const bgGuardSwitched = scope.capture({ allowInactive: true })
    scope.setKey('B')
    scope.setKey('A')
    expect(bgGuardSwitched()).toBe(false)
    expect(bgGuardSameRecord()).toBe(false)
  })

  it('4. 同一事件循环同步切换 A -> B -> A 与连续切换 A -> B -> C -> A', () => {
    const ac = new AbortController()
    const lifecycle = createBridgeLifecycle(ac.signal, createBridgeActivation(true))

    const scope = lifecycle.createScope('A')
    const g1 = scope.capture()
    scope.setKey('B')
    scope.setKey('A')
    expect(g1()).toBe(false)

    const g2 = scope.capture()
    scope.setKey('B')
    scope.setKey('C')
    scope.setKey('A')
    expect(g2()).toBe(false)

    const g3 = scope.capture()
    expect(g3()).toBe(true)
  })

  it('5. 跨多个异步任务 A -> B -> A，旧请求晚于新请求返回时仅新请求提交', async () => {
    const ac = new AbortController()
    const lifecycle = createBridgeLifecycle(ac.signal, createBridgeActivation(true))
    const scope = lifecycle.createScope('A')
    const committed: string[] = []

    let resolveOldA!: () => void
    let resolveNewA!: () => void

    const gOldA = scope.capture()
    const pOldA = new Promise<void>((r) => { resolveOldA = r }).then(() => {
      if (gOldA()) committed.push('old-A')
    })

    scope.setKey('B')
    scope.setKey('A')

    const gNewA = scope.capture()
    const pNewA = new Promise<void>((r) => { resolveNewA = r }).then(() => {
      if (gNewA()) committed.push('new-A')
    })

    // 新请求先返回，旧请求晚返回
    resolveNewA()
    await pNewA
    resolveOldA()
    await pOldA

    expect(committed).toEqual(['new-A'])
  })

  it('6. 相同记录值重复赋值（含 NaN）不误失效；同记录重新打开为新业务实例用 invalidate() 精确失效', () => {
    const ac = new AbortController()
    const lifecycle = createBridgeLifecycle(ac.signal, createBridgeActivation(true))
    const scope = lifecycle.createScope('A')

    const g1 = scope.capture()
    scope.setKey('A')
    expect(g1()).toBe(true)

    // 同记录重新打开为新业务实例
    scope.invalidate()
    expect(g1()).toBe(false)
    const g2 = scope.capture()
    expect(g2()).toBe(true)

    // NaN 重复赋值
    const numScope = lifecycle.createScope<number>(Number.NaN)
    const gNan = numScope.capture()
    numScope.setKey(Number.NaN)
    expect(gNan()).toBe(true)
  })

  it('7. 失活与换单同时发生、失活态创建前台任务、dispose 与卸载后均永久失效', () => {
    const ac = new AbortController()
    const activation = createBridgeActivation(true)
    const lifecycle = createBridgeLifecycle(ac.signal, activation)
    const scope = lifecycle.createScope('A')

    const gFg = scope.capture()
    activation.setActive(false)
    scope.setKey('B')
    // 失活期间创建前台任务
    const gInactiveCreated = scope.capture()
    activation.setActive(true)
    scope.setKey('A')

    expect(gFg()).toBe(false)
    expect(gInactiveCreated()).toBe(false)

    // dispose 永久销毁作用域
    const gBeforeDispose = scope.capture({ allowInactive: true })
    scope.dispose()
    expect(gBeforeDispose()).toBe(false)
    expect(scope.capture({ allowInactive: true })()).toBe(false)

    // 卸载（signal.abort）永久销毁另一作用域的前台与后台任务
    const scope2 = lifecycle.createScope('X')
    const gBg = scope2.capture({ allowInactive: true })
    ac.abort()
    expect(gBg()).toBe(false)
    expect(scope2.capture({ allowInactive: true })()).toBe(false)
  })

  it('8. 高频 capture(5000 次) 不累积任何监听器，卸载后 activation 监听归零', () => {
    const ac = new AbortController()
    const rawActivation = createBridgeActivation(true)
    let activeListeners = 0
    const spySource = {
      isActive: () => rawActivation.isActive(),
      onActiveChange(fn: (active: boolean) => void) {
        activeListeners += 1
        const off = rawActivation.onActiveChange(fn)
        return () => {
          activeListeners -= 1
          off()
        }
      },
    }
    const lifecycle = createBridgeLifecycle(ac.signal, spySource)
    expect(activeListeners).toBe(1)

    const scope = lifecycle.createScope('rec-1')
    const guards: Array<() => boolean> = []
    for (let i = 0; i < 5000; i++) {
      guards.push(scope.capture())
    }
    // 5000 次 capture 不新增任何监听器
    expect(activeListeners).toBe(1)

    scope.setKey('rec-2')
    scope.setKey('rec-1')
    expect(guards.every((g) => g() === false)).toBe(true)

    ac.abort()
    expect(activeListeners).toBe(0)
  })

  it('9. Vue KeepAlive + 响应式 watch(flush: sync) + 同账号重登/换账号切回原账号', async () => {
    const scopes: BridgeTaskScope<string>[] = []
    const recordRef = ref('A')

    const contract = defineVueBridgeApp((_props, ctx) => {
      const scope = ctx!.createScope!(recordRef.value)
      scopes.push(scope)
      const stopWatch = watch(recordRef, (next) => scope.setKey(next), { flush: 'sync' })
      const app = createApp({ render: () => h('div', `rec-${recordRef.value}`) })
      const origUnmount = app.unmount.bind(app)
      app.unmount = () => {
        stopWatch()
        scope.dispose()
        return origUnmount()
      }
      return app
    })

    provideAppContext({ sessionKey: 'sess-user-A', user: { id: 'uA' } })
    const HostBridge = createVueBridgeAppWithLoader(async () => ({ default: contract }))('aba-vue/bridge')

    const showRemote = ref(true)
    const sessionKey = ref<string>('sess-user-A')

    const RemoteTab = defineComponent({
      name: 'RemoteTab',
      setup() {
        return () => h(HostBridge, { sessionKey: sessionKey.value, appProps: {} })
      },
    })
    const OtherTab = defineComponent({ name: 'OtherTab', setup: () => () => h('div', 'other') })

    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const hostApp = createApp({
      setup() {
        return () => h(KeepAlive, null, { default: () => (showRemote.value ? h(RemoteTab) : h(OtherTab)) })
      },
    })
    hostApp.mount(hostEl)
    await flush(8)

    expect(scopes.length).toBe(1)
    const g1 = scopes[0].capture()
    // 同步 A -> B -> A，不调用守卫
    recordRef.value = 'B'
    recordRef.value = 'A'
    expect(g1()).toBe(false)

    // KeepAlive 失活再激活
    const g2 = scopes[0].capture()
    showRemote.value = false
    await flush(4)
    showRemote.value = true
    await flush(4)
    expect(g2()).toBe(false)

    // 同账号重新登录（新 sessionKey）与换账号后切回原账号
    const g3 = scopes[0].capture({ allowInactive: true })
    provideAppContext({ sessionKey: 'sess-user-B', user: { id: 'uB' } })
    sessionKey.value = 'sess-user-B'
    await flush(8)
    provideAppContext({ sessionKey: 'sess-user-A-relogin', user: { id: 'uA' } })
    sessionKey.value = 'sess-user-A-relogin'
    await flush(8)

    expect(g3()).toBe(false)
    expect(scopes.length).toBe(3)
    expect(scopes[2].capture()()).toBe(true)

    hostApp.unmount()
  })

  it('10. React active + StrictMode 与嵌套多实例隔离', async () => {
    const scopesByContainer: BridgeTaskScope<string>[] = []
    const contract = defineReactBridgeApp<{ name: string }>((props, ctx) => {
      const scope = ctx!.createScope!(`${props.name}-A`)
      scopesByContainer.push(scope)
      return React.createElement('div', { 'data-name': props.name }, props.name)
    })

    provideAppContext({ sessionKey: 'sess-react-aba', user: { id: 'uR' } })
    const HostBridge = createReactBridgeAppWithLoader(async () => ({ default: contract }))<{ name: string }>('aba-react/bridge')

    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const root = createRoot(hostEl)

    root.render(
      React.createElement(
        StrictMode,
        null,
        React.createElement(
          'div',
          null,
          React.createElement(HostBridge, { sessionKey: 'sess-react-aba', active: true, appProps: { name: 'modal-1' } }),
          React.createElement(HostBridge, { sessionKey: 'sess-react-aba', active: true, appProps: { name: 'modal-2' } }),
        ),
      ),
    )
    await new Promise((r) => setTimeout(r, 80))

    // StrictMode 下最后两个作用域分别对应两个独立容器的存活实例
    const liveScopes = scopesByContainer.slice(-2)
    expect(liveScopes.length).toBe(2)
    const g1 = liveScopes[0].capture()
    const g2 = liveScopes[1].capture()

    // modal-1 发生 A -> B -> A，不影响 modal-2
    liveScopes[0].setKey('modal-1-B')
    liveScopes[0].setKey('modal-1-A')
    expect(g1()).toBe(false)
    expect(g2()).toBe(true)

    root.unmount()
    await new Promise((r) => setTimeout(r, 30))
    expect(g2()).toBe(false)
  })

  it('11. React 宿主卸载与换会话无同步卸载警告，子应用 effect cleanup 真实执行且不误删新实例 DOM', async () => {
    const cleanups: string[] = []
    const origError = console.error
    const errorLogs: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errorLogs.push(args.map(String).join(' '))
      origError.apply(console, args)
    })

    const ChildView = ({ tag }: { tag: string }) => {
      React.useEffect(() => {
        return () => { cleanups.push(tag) }
      }, [tag])
      return React.createElement('span', { 'data-child-tag': tag }, tag)
    }
    const contract = defineReactBridgeApp<{ tag: string }>((props) => React.createElement(ChildView, { tag: props.tag }))
    provideAppContext({ sessionKey: 'sess-unmount-1', user: { id: 'u1' } })
    const HostBridge = createReactBridgeAppWithLoader(async () => ({ default: contract }))<{ tag: string }>('unmount-safe/bridge')

    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const root = createRoot(hostEl)

    root.render(React.createElement(StrictMode, null, React.createElement(HostBridge, { sessionKey: 'sess-unmount-1', appProps: { tag: 'v1' } })))
    await new Promise((r) => setTimeout(r, 80))
    expect(hostEl.querySelector('[data-child-tag="v1"]')).not.toBeNull()

    provideAppContext({ sessionKey: 'sess-unmount-2', user: { id: 'u2' } })
    root.render(React.createElement(StrictMode, null, React.createElement(HostBridge, { sessionKey: 'sess-unmount-2', appProps: { tag: 'v2' } })))
    await new Promise((r) => setTimeout(r, 80))
    expect(hostEl.querySelector('[data-child-tag="v2"]')).not.toBeNull()
    expect(hostEl.querySelector('[data-child-tag="v1"]')).toBeNull()
    expect(cleanups).toContain('v1')

    root.unmount()
    await new Promise((r) => setTimeout(r, 50))
    expect(cleanups).toContain('v2')
    expect(errorLogs.some((m) => m.includes('Attempted to synchronously unmount'))).toBe(false)
  })
})
