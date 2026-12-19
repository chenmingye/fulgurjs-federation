// @vitest-environment jsdom
/**
 * F01 / F02 / F03 / F07 多实例上下文隔离、激活/失活生命周期、跨框架并发与超时回归。
 */
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue'
import { createApp } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import React, { StrictMode, act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearAppContext, getAppContext, provideAppContext } from '../src/context'
import { defineBridgeApp as defineVueBridgeApp, defineApplication as defineVueApplication, type VueBridgeAppContext } from '../src/bridge-app-vue'
import { defineBridgeApp as defineReactBridgeApp, type ReactBridgeAppContext } from '../src/bridge-app-react'
import { createVueBridgeAppWithLoader } from '../src/bridge-host-vue'
import { createReactBridgeAppWithLoader } from '../src/bridge-host-react'
import { createVueBridgeNavigation } from '../src/bridge-router-vue'

const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

beforeEach(() => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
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
})

describe('F01 & F03: 多实例上下文与回调隔离（Vue/React 跨框架与并发）', () => {
  it('复现实验A：getContext 同名回调在双实例并发下互相覆盖，而 appProps 完全隔离（含慢A快B、反向关闭、显式undefined）', async () => {
    const records: Record<string, {
      mountCtxCb?: () => string
      readCtxCb: () => string | undefined
      propsCb?: () => string
      signal?: AbortSignal
    }> = {}

    let releaseA!: () => void
    const gateA = new Promise<void>((r) => { releaseA = r })

    const makeRemoteContract = (slowKey?: string) => defineVueBridgeApp<{ id: string; onClose: () => string }>(async (props, ctx) => {
      if (slowKey && props.id === slowKey) await gateA
      const mountCtx = getAppContext()
      records[props.id] = {
        mountCtxCb: mountCtx.onClose as (() => string) | undefined,
        readCtxCb: () => (getAppContext().onClose as (() => string) | undefined)?.(),
        propsCb: props.onClose,
        signal: ctx?.signal,
      }
      return createApp({ render: () => h('div', { 'data-id': props.id }, props.id) })
    })

    // 场景1：A先挂载，B后挂载，卸载B保留A
    const contract1 = makeRemoteContract()
    const loader1 = vi.fn(async () => ({ default: contract1 }))
    const HostA = createVueBridgeAppWithLoader(loader1)<{ id: string; onClose: () => string }>('r/modal', {
      getContext: () => ({ sessionKey: 's1', user: { name: 'u1' }, onClose: () => 'ctx-A' }),
    })
    const HostB = createVueBridgeAppWithLoader(loader1)<{ id: string; onClose: () => string }>('r/modal', {
      getContext: () => ({ sessionKey: 's1', user: { name: 'u1' }, onClose: () => 'ctx-B' }),
    })

    const elA = document.createElement('div')
    const elB = document.createElement('div')
    document.body.append(elA, elB)
    const appA = createApp({ render: () => h(HostA, { sessionKey: 's1', appProps: { id: 'A', onClose: () => 'props-A' } }) })
    appA.mount(elA)
    await flush()
    expect(records.A.mountCtxCb?.()).toBe('ctx-A')
    expect(records.A.propsCb?.()).toBe('props-A')

    const appB = createApp({ render: () => h(HostB, { sessionKey: 's1', appProps: { id: 'B', onClose: () => 'props-B' } }) })
    appB.mount(elB)
    await flush()
    // 页面级 AppContext 浅合并：A 再读全局回调变成 ctx-B，但 appProps 仍精确归属 A/B
    expect(records.A.readCtxCb()).toBe('ctx-B')
    expect(records.A.propsCb?.()).toBe('props-A')
    expect(records.B.propsCb?.()).toBe('props-B')

    // 卸载 B，保留 A：B signal 中止，A signal 仍存活，appProps 仍隔离
    appB.unmount()
    await flush()
    expect(records.B.signal?.aborted).toBe(true)
    expect(records.A.signal?.aborted).toBe(false)
    expect(records.A.propsCb?.()).toBe('props-A')

    // 场景2：B 显式传 undefined 覆盖全局键，appProps 不受影响
    const HostBUndef = createVueBridgeAppWithLoader(loader1)<{ id: string; onClose: () => string }>('r/modal', {
      getContext: () => ({ sessionKey: 's1', user: { name: 'u1' }, onClose: undefined }),
    })
    const appBUndef = createApp({ render: () => h(HostBUndef, { sessionKey: 's1', appProps: { id: 'BU', onClose: () => 'props-BU' } }) })
    appBUndef.mount(elB)
    await flush()
    expect(records.A.readCtxCb()).toBeUndefined()
    expect(records.A.propsCb?.()).toBe('props-A')
    appBUndef.unmount()
    appA.unmount()

    // 场景3：慢A快B（A延迟加载，B先挂载完成再放行A）
    const contractSlow = makeRemoteContract('slowA')
    const loaderSlow = vi.fn(async () => ({ default: contractSlow }))
    const SlowA = createVueBridgeAppWithLoader(loaderSlow)<{ id: string; onClose: () => string }>('r/slow', {
      getContext: () => ({ sessionKey: 's1', user: { name: 'u1' }, onClose: () => 'ctx-slowA' }),
    })
    const FastB = createVueBridgeAppWithLoader(loaderSlow)<{ id: string; onClose: () => string }>('r/slow', {
      getContext: () => ({ sessionKey: 's1', user: { name: 'u1' }, onClose: () => 'ctx-fastB' }),
    })
    const appSlowA = createApp({ render: () => h(SlowA, { sessionKey: 's1', appProps: { id: 'slowA', onClose: () => 'props-slowA' } }) })
    const appFastB = createApp({ render: () => h(FastB, { sessionKey: 's1', appProps: { id: 'fastB', onClose: () => 'props-fastB' } }) })
    appSlowA.mount(elA)
    await flush()
    appFastB.mount(elB)
    await flush()
    releaseA()
    await flush()
    // 慢A挂载时读到的全局回调已是 fastB，但 appProps 仍精确是 props-slowA
    expect(records.slowA.mountCtxCb?.()).toBe('ctx-fastB')
    expect(records.slowA.propsCb?.()).toBe('props-slowA')
    expect(records.fastB.propsCb?.()).toBe('props-fastB')
    appSlowA.unmount()
    appFastB.unmount()
  })

  it('跨框架多实例（Vue宿主→React子应用、React宿主→Vue子应用、React宿主→React子应用）appProps 回调完全隔离', async () => {
    const calls: string[] = []
    const reactChild = defineReactBridgeApp<{ tag: string; onConfirm: (v: string) => void }>((props) => {
      return React.createElement('button', {
        'data-tag': props.tag,
        onClick: () => props.onConfirm(props.tag),
      }, props.tag)
    })
    const vueChild = defineVueBridgeApp<{ tag: string; onConfirm: (v: string) => void }>((props) => {
      return createApp({
        render: () => h('button', {
          'data-tag': props.tag,
          onClick: () => props.onConfirm(props.tag),
        }, props.tag),
      })
    })

    // Vue 宿主同时挂载两个 React 子应用实例
    const VueHostReact = createVueBridgeAppWithLoader(async () => ({ default: reactChild }))<{ tag: string; onConfirm: (v: string) => void }>('rx/app')
    const vueEl = document.createElement('div')
    document.body.append(vueEl)
    const vApp = createApp({
      render: () => h('div', [
        h(VueHostReact, { appProps: { tag: 'VR-1', onConfirm: (v) => calls.push(`host1:${v}`) } }),
        h(VueHostReact, { appProps: { tag: 'VR-2', onConfirm: (v) => calls.push(`host2:${v}`) } }),
      ]),
    })
    vApp.mount(vueEl)
    await vi.waitFor(() => {
      expect(vueEl.querySelector('button[data-tag="VR-1"]')).not.toBeNull()
      expect(vueEl.querySelector('button[data-tag="VR-2"]')).not.toBeNull()
    })
    ;(vueEl.querySelector('button[data-tag="VR-1"]') as HTMLButtonElement).click()
    ;(vueEl.querySelector('button[data-tag="VR-2"]') as HTMLButtonElement).click()
    expect(calls).toEqual(['host1:VR-1', 'host2:VR-2'])
    vApp.unmount()

    // React 宿主同时挂载 Vue 子应用与 React 子应用
    calls.length = 0
    const ReactHostVue = createReactBridgeAppWithLoader(async () => ({ default: vueChild }))<{ tag: string; onConfirm: (v: string) => void }>('vx/app')
    const ReactHostReact = createReactBridgeAppWithLoader(async () => ({ default: reactChild }))<{ tag: string; onConfirm: (v: string) => void }>('rx/app')
    const rEl = document.createElement('div')
    document.body.append(rEl)
    const rRoot = createRoot(rEl)
    await act(async () => {
      rRoot.render(React.createElement(StrictMode, null,
        React.createElement(ReactHostVue, { appProps: { tag: 'RV-1', onConfirm: (v) => calls.push(`rv:${v}`) } }),
        React.createElement(ReactHostReact, { appProps: { tag: 'RR-1', onConfirm: (v) => calls.push(`rr:${v}`) } }),
      ))
    })
    await flush(12)
    ;(rEl.querySelector('button[data-tag="RV-1"]') as HTMLButtonElement).click()
    ;(rEl.querySelector('button[data-tag="RR-1"]') as HTMLButtonElement).click()
    expect(calls).toEqual(['rv:RV-1', 'rr:RR-1'])
    await act(async () => { rRoot.unmount() })
  })
})

describe('F02: KeepAlive 失活/重激活、active 控制与异步任务守卫', () => {
  it('Vue KeepAlive 缓存期间：子应用通过 ctx.isActive/onActiveChange/capture 感知失活，不卸载、重激活恢复并同步路由', async () => {
    const events: string[] = []
    let capturedCtx: VueBridgeAppContext | undefined
    const childRouter = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { render: () => h('div', 'home') } },
        { path: '/detail/:id', component: { render: () => h('div', 'detail') } },
      ],
    })
    const contract = defineVueBridgeApp((_props, ctx) => {
      capturedCtx = ctx
      ctx?.onActiveChange?.((active) => {
        events.push(active ? 'activated' : 'deactivated')
      })
      return {
        app: createApp({ render: () => h('div', 'child-page') }),
        router: childRouter,
      }
    }, { routing: true })

    const hostRouter = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/sub/:pathMatch(.*)*', component: { render: () => h('div') } },
        { path: '/other', component: { render: () => h('div') } },
      ],
    })
    await hostRouter.push('/sub/detail/1')
    await hostRouter.isReady()
    const nav = createVueBridgeNavigation(hostRouter)

    const RemotePage = createVueBridgeAppWithLoader(async () => ({ default: contract }))('sub/bridge')
    const CachedView = defineComponent({
      name: 'CachedView',
      setup() {
        return () => h(RemotePage, { routing: { basePath: '/sub', navigation: nav } })
      },
    })
    const OtherView = defineComponent({ name: 'OtherView', render: () => h('div', 'other-tab') })

    const currentTab = ref<'remote' | 'other'>('remote')
    const el = document.createElement('div')
    document.body.append(el)
    const hostApp = createApp({
      setup() {
        return () => h(KeepAlive, null, {
          default: () => currentTab.value === 'remote' ? h(CachedView) : h(OtherView),
        })
      },
    })
    hostApp.mount(el)
    await flush(10)

    expect(capturedCtx).toBeDefined()
    expect(capturedCtx!.isMounted?.()).toBe(true)
    expect(capturedCtx!.isActive?.()).toBe(true)
    expect(capturedCtx!.signal?.aborted).toBe(false)

    // 捕获一个前台任务守卫和一个允许后台完成的守卫
    let currentRecord = 'REC-1'
    const fgGuard = capturedCtx!.capture!(() => currentRecord)
    const bgGuard = capturedCtx!.capture!(() => currentRecord, { allowInactive: true })
    expect(fgGuard()).toBe(true)
    expect(bgGuard()).toBe(true)

    // 切走页签（KeepAlive 失活，但不卸载）
    currentTab.value = 'other'
    await flush(6)
    expect(capturedCtx!.isMounted?.()).toBe(true)
    expect(capturedCtx!.isActive?.()).toBe(false)
    expect(capturedCtx!.signal?.aborted).toBe(false)
    expect(fgGuard()).toBe(false) // 失活期间迟到前台回包被拦截
    expect(bgGuard()).toBe(true)  // 允许后台完成的任务仍有效
    expect(events).toEqual(['deactivated'])

    // 缓存期间宿主路由切到 /sub/detail/2，然后重新激活
    await hostRouter.push('/sub/detail/2')
    currentTab.value = 'remote'
    await flush(10)
    expect(capturedCtx!.isActive?.()).toBe(true)
    expect(events).toEqual(['deactivated', 'activated'])
    await vi.waitFor(() => {
      expect(childRouter.currentRoute.value.fullPath).toBe('/detail/2')
    })

    // 场景一（P0 整改）：曾因失活而失效的旧前台守卫，重新激活后不得复活
    expect(fgGuard()).toBe(false)
    // 允许后台完成的任务在未卸载且记录未变时仍有效
    expect(bgGuard()).toBe(true)

    // 新激活期间创建的新前台守卫可正常生效
    const freshFgGuard = capturedCtx!.capture!(() => currentRecord)
    expect(freshFgGuard()).toBe(true)

    // 场景二（P0 整改）：记录从 A -> B -> A，旧守卫一旦失效不得因切回 A 而重新返回 true
    currentRecord = 'REC-2'
    expect(freshFgGuard()).toBe(false)
    expect(bgGuard()).toBe(false)
    currentRecord = 'REC-1'
    expect(freshFgGuard()).toBe(false)
    expect(bgGuard()).toBe(false)

    // 真正卸载：signal 中止、isMounted/isActive 为 false、监听器清理
    const postReactivateGuard = capturedCtx!.capture!(() => currentRecord, { allowInactive: true })
    expect(postReactivateGuard()).toBe(true)
    hostApp.unmount()
    await flush(6)
    expect(capturedCtx!.signal?.aborted).toBe(true)
    expect(capturedCtx!.isMounted?.()).toBe(false)
    expect(capturedCtx!.isActive?.()).toBe(false)
    expect(postReactivateGuard()).toBe(false)
  })

  it('失活期间创建的前台守卫在重激活后不得生效；allowInactive 仅在未卸载且记录未变时有效；同态切换不误失效', async () => {
    const events: boolean[] = []
    let capturedCtx: VueBridgeAppContext | undefined
    const activeProp = ref(true)
    const contract = defineVueBridgeApp((_props, ctx) => {
      capturedCtx = ctx
      ctx?.onActiveChange?.((next) => events.push(next))
      return createApp({ render: () => h('div', 'active-prop-child') })
    })
    const Host = createVueBridgeAppWithLoader(async () => ({ default: contract }))('sub/active-prop')
    const el = document.createElement('div')
    document.body.append(el)
    const hostApp = createApp({
      setup: () => () => h(Host, { active: activeProp.value }),
    })
    hostApp.mount(el)
    await flush(8)

    const initialGuard = capturedCtx!.capture!()
    // 同态重复赋值（true -> true）不得触发多余通知或误失效守卫
    activeProp.value = true
    await flush(4)
    expect(events).toEqual([])
    expect(initialGuard()).toBe(true)

    // 切到失活态
    activeProp.value = false
    await flush(4)
    expect(events).toEqual([false])
    expect(initialGuard()).toBe(false)

    // 场景三（P0 整改）：在失活期间创建前台任务与后台任务
    const createdWhileInactiveFg = capturedCtx!.capture!()
    const createdWhileInactiveBg = capturedCtx!.capture!(undefined, { allowInactive: true })
    expect(createdWhileInactiveFg()).toBe(false)
    expect(createdWhileInactiveBg()).toBe(true)

    // 重新激活：失活期间创建的前台任务与失活前的旧前台任务都不得复活
    activeProp.value = true
    await flush(4)
    expect(events).toEqual([false, true])
    expect(initialGuard()).toBe(false)
    expect(createdWhileInactiveFg()).toBe(false)
    expect(createdWhileInactiveBg()).toBe(true)

    // 激活后新创建的前台任务正常生效
    const afterReactivateFg = capturedCtx!.capture!()
    expect(afterReactivateFg()).toBe(true)

    hostApp.unmount()
    await flush(4)
    expect(createdWhileInactiveBg()).toBe(false)
    expect(afterReactivateFg()).toBe(false)
  })

  it('React 宿主支持 active prop 切换激活/失活而不重挂子应用，且旧前台守卫重激活后不复活', async () => {
    const events: string[] = []
    let mountCount = 0
    let capturedCtx: ReactBridgeAppContext | undefined
    const child = defineReactBridgeApp((_props, ctx) => {
      mountCount++
      capturedCtx = ctx
      ctx?.onActiveChange?.((active) => events.push(active ? 'on' : 'off'))
      return React.createElement('div', null, 'react-child')
    })

    const RemoteApp = createReactBridgeAppWithLoader(async () => ({ default: child }))('rx/keep')
    const el = document.createElement('div')
    document.body.append(el)
    const root = createRoot(el)

    await act(async () => {
      root.render(React.createElement(RemoteApp, { active: true }))
    })
    await flush(10)
    expect(mountCount).toBe(1)
    expect(capturedCtx?.isActive?.()).toBe(true)
    const guard = capturedCtx!.capture!()
    expect(guard()).toBe(true)

    await act(async () => {
      root.render(React.createElement(RemoteApp, { active: false }))
    })
    await flush(6)
    expect(mountCount).toBe(1) // 未重挂
    expect(capturedCtx?.isMounted?.()).toBe(true)
    expect(capturedCtx?.isActive?.()).toBe(false)
    expect(guard()).toBe(false)
    expect(events).toEqual(['off'])

    await act(async () => {
      root.render(React.createElement(RemoteApp, { active: true }))
    })
    await flush(6)
    expect(mountCount).toBe(1)
    expect(capturedCtx?.isActive?.()).toBe(true)
    expect(events).toEqual(['off', 'on'])
    // 重激活后旧前台守卫仍保持失效，新守卫正常生效
    expect(guard()).toBe(false)
    expect(capturedCtx!.capture!()()).toBe(true)

    await act(async () => { root.unmount() })
    expect(capturedCtx?.isMounted?.()).toBe(false)
    expect(capturedCtx?.isActive?.()).toBe(false)
  })

  it('独立运行（defineApplication）也提供一致的 isActive/isMounted/capture 生命周期', async () => {
    let capturedCtx: VueBridgeAppContext | undefined
    const appContract = defineVueApplication((_props, ctx) => {
      capturedCtx = ctx
      return createApp({ render: () => h('div', 'standalone') })
    })
    const el = document.createElement('div')
    document.body.append(el)
    const handle = await appContract.start(el)
    expect(capturedCtx?.isMounted?.()).toBe(true)
    expect(capturedCtx?.isActive?.()).toBe(true)
    const valid = capturedCtx!.capture!()
    expect(valid()).toBe(true)
    handle.unmount()
    expect(capturedCtx?.isMounted?.()).toBe(false)
    expect(capturedCtx?.isActive?.()).toBe(false)
    expect(valid()).toBe(false)
  })
})

describe('F07: 远程入口挂起超时不再在单次加载内重复空等并支持恢复', () => {
  it('挂起入口在 retries=2 时按单次 timeout 有界失败而非 3x 超时，恢复后可正常加载且不重复 init', async () => {
    vi.resetModules()
    ;(globalThis as any).__FULGURJS_RUNTIME__ = undefined
    const rt = await import('../src/runtime/index')
    vi.useFakeTimers()
    try {
      let calls = 0
      let initCalls = 0
      let hang = true
      rt.registerRemote({
        name: 'hang-remote',
        entry: '',
        timeout: 100,
        retries: 2,
        promise: () => {
          calls++
          if (hang) return new Promise(() => {})
          return Promise.resolve({
            name: 'hang-remote',
            init: async () => { initCalls++ },
            get: async () => ({ ok: true }),
          })
        },
      })

      const start = Date.now()
      const p = rt.loadRemote('hang-remote/App').catch((e) => e)
      // 推进 150ms（超过单次 100ms，但远小于 3x=300ms）
      await vi.advanceTimersByTimeAsync(150)
      const err = await p
      const elapsed = Date.now() - start
      expect(err).toBeInstanceOf(Error)
      expect(err.code).toBe('MFU-001')
      // 单次超时应立即停止重复等待挂起任务，而不是空等 3 倍超时
      expect(calls).toBe(1)
      expect(elapsed).toBeLessThan(200)

      // 故障恢复后，用户显式重试应立即成功且仅初始化一次
      hang = false
      const mod = await rt.loadRemote('hang-remote/App')
      expect(mod).toEqual({ ok: true })
      expect(initCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('外部错误对象携带 _t 字段不会误触发超时短路，仍正常走 retries；并发双消费者共享单次初始化', async () => {
    vi.resetModules()
    ;(globalThis as any).__FULGURJS_RUNTIME__ = undefined
    const rt = await import('../src/runtime/index')
    vi.useFakeTimers()
    try {
      let attempts = 0
      let initCalls = 0
      rt.registerRemote({
        name: 'ext-err-remote',
        entry: '',
        timeout: 500,
        retries: 2,
        promise: () => {
          attempts++
          if (attempts < 3) {
            return Promise.reject(Object.assign(new Error('network blip'), { _t: 1 }))
          }
          return Promise.resolve({
            name: 'ext-err-remote',
            init: async () => { initCalls++ },
            get: async (m: string) => ({ mod: m }),
          })
        },
      })
      const p1 = rt.loadRemote('ext-err-remote/A')
      const p2 = rt.loadRemote('ext-err-remote/B')
      await vi.advanceTimersByTimeAsync(2000)
      const [m1, m2] = await Promise.all([p1, p2])
      expect(attempts).toBe(3)
      expect(initCalls).toBe(1)
      expect(m1).toEqual({ mod: './A' })
      expect(m2).toEqual({ mod: './B' })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('F03: 完整多实例/并发/嵌套/会话/异常封锁矩阵', () => {
  it('嵌套弹窗（外层弹窗内打开内层弹窗）与页面+弹窗共存：关闭顺序（先关内/先关外）互不干扰', async () => {
    const closed: string[] = []
    const innerContract = defineVueBridgeApp<{ id: string; onClose: () => void }>((props) =>
      createApp({ render: () => h('button', { 'data-inner': props.id, onClick: props.onClose }, props.id) }),
    )
    const InnerHost = createVueBridgeAppWithLoader(async () => ({ default: innerContract }))<{ id: string; onClose: () => void }>('nested/inner')

    const outerContract = defineVueBridgeApp<{ id: string; onClose: () => void }>((props) =>
      createApp({
        setup() {
          const openInner = ref(true)
          return () => h('div', [
            h('button', { 'data-outer': props.id, onClick: props.onClose }, props.id),
            openInner.value
              ? h(InnerHost, { appProps: { id: `${props.id}-child`, onClose: () => { closed.push(`${props.id}-child`); openInner.value = false } } })
              : null,
          ])
        },
      }),
    )
    const OuterHost = createVueBridgeAppWithLoader(async () => ({ default: outerContract }))<{ id: string; onClose: () => void }>('nested/outer')

    const el = document.createElement('div')
    document.body.append(el)
    const showOuter = ref(true)
    const host = createApp({
      setup() {
        return () => showOuter.value
          ? h(OuterHost, { appProps: { id: 'M1', onClose: () => { closed.push('M1'); showOuter.value = false } } })
          : null
      },
    })
    host.mount(el)
    await flush(10)
    ;(el.querySelector('button[data-inner="M1-child"]') as HTMLButtonElement).click()
    await flush()
    expect(closed).toEqual(['M1-child'])
    expect(el.querySelector('button[data-outer="M1"]')).not.toBeNull()
    ;(el.querySelector('button[data-outer="M1"]') as HTMLButtonElement).click()
    await flush()
    expect(closed).toEqual(['M1-child', 'M1'])
    host.unmount()
  })

  it('初始化过程中立即关闭 + 关闭后立即重开：旧代次迟到结果被丢弃，新代次正常挂载', async () => {
    const mountedIds: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => { releaseFirst = r })
    let count = 0
    const contract = defineVueBridgeApp<{ runId: string }>(async (props) => {
      if (props.runId === 'first') await firstGate
      mountedIds.push(props.runId)
      return createApp({ render: () => h('div', { 'data-run': props.runId }, props.runId) })
    })
    const Host = createVueBridgeAppWithLoader(async () => { count++; return { default: contract } })<{ runId: string }>('r/reopen')

    const el = document.createElement('div')
    document.body.append(el)
    const phase = ref<'first' | 'closed' | 'second'>('first')
    const app = createApp({
      setup() {
        return () => phase.value === 'closed'
          ? null
          : h(Host, { key: phase.value, appProps: { runId: phase.value } })
      },
    })
    app.mount(el)
    await flush(4)
    // 初始化尚未完成即关闭
    phase.value = 'closed'
    await flush(4)
    // 立即重开新代次
    phase.value = 'second'
    await flush(8)
    // 放行旧代次：不得复活占用容器
    releaseFirst()
    await flush(8)
    expect(el.querySelector('[data-run="second"]')).not.toBeNull()
    expect(el.querySelector('[data-run="first"]')).toBeNull()
    expect(count).toBeGreaterThanOrEqual(2)
    app.unmount()
  })

  it('同一会话 token 轮换不重挂；登出/换号/同账号重登正确卸载重挂且不残留旧回调', async () => {
    let mountCount = 0
    let activeToken = 'tok-1'
    const seenSessions: string[] = []
    const sessionKey = ref<string | null>('userA-1')
    const contract = defineVueBridgeApp((_props, _ctx) => {
      mountCount++
      seenSessions.push(String(getAppContext().sessionKey ?? ''))
      return createApp({ render: () => h('div', 'session-child') })
    })
    const Host = createVueBridgeAppWithLoader(async () => ({ default: contract }))('r/sess', {
      getContext: () => ({ sessionKey: sessionKey.value ?? undefined, getToken: () => activeToken }),
    })

    const el = document.createElement('div')
    document.body.append(el)
    const app = createApp({
      setup() {
        return () => h(Host, { sessionKey: sessionKey.value })
      },
    })
    app.mount(el)
    await flush(8)
    expect(mountCount).toBe(1)
    expect((getAppContext().getToken as () => string)()).toBe('tok-1')

    // 同会话 token 轮换：不重挂，实时 getter 读到新 token
    activeToken = 'tok-2'
    await flush(4)
    expect(mountCount).toBe(1)
    expect((getAppContext().getToken as () => string)()).toBe('tok-2')

    // 登出：卸载并进入空容器
    sessionKey.value = null
    await flush(6)
    expect(el.textContent).toBe('')

    // 换账号登录：重挂新代次
    sessionKey.value = 'userB-1'
    await flush(8)
    expect(mountCount).toBe(2)
    expect(seenSessions).toEqual(['userA-1', 'userB-1'])

    // 同账号重新登录（新 sessionKey）：重挂新代次
    sessionKey.value = 'userB-2'
    await flush(8)
    expect(mountCount).toBe(3)
    app.unmount()
  })

  it('卸载抛错后容器持久封锁：不再提供重试加载按钮，换会话也不在污染容器重挂', async () => {
    const brokenContract = {
      mount(el: HTMLElement) {
        el.innerHTML = '<span>dirty</span>'
      },
      unmount() {
        throw new Error('unmount boom')
      },
    }
    const sessionKey = ref<string | null>('s1')
    const Host = createVueBridgeAppWithLoader(async () => ({ default: brokenContract }))('r/broken-unmount', {
      getContext: () => ({ sessionKey: sessionKey.value ?? undefined }),
    })
    const el = document.createElement('div')
    document.body.append(el)
    const app = createApp({
      setup() {
        return () => h(Host, { sessionKey: sessionKey.value })
      },
    })
    app.mount(el)
    await flush(8)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      sessionKey.value = 's2'
      await flush(8)
      // 容器进入 error 态且封锁：无重试按钮，仅保留刷新页面按钮
      expect(el.querySelector('[data-fulgurjs-error="MFU-016"]')).not.toBeNull()
      expect(el.querySelector('[data-fulgurjs-retry]')).toBeNull()
      expect(el.querySelector('[data-fulgurjs-reload]')).not.toBeNull()
    } finally {
      spy.mockRestore()
    }
    app.unmount()
  })
})

