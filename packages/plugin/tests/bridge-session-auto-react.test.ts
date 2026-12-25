// @vitest-environment jsdom
/**
 * React 宿主自动会话回归（与 Vue 自动会话共用 bridge-session-auto-core）：
 * 覆盖登录→挂载、登出→卸载并清上下文、同账号重登生成新代次、同身份 token 轮换不重挂、
 * A→B 换号、undefined 恢复中保留记录、getter 非法返回/抛错、session 与 sessionKey prop 冲突、
 * 选项非法 TypeError、React StrictMode 幂等，以及与 Vue 共用命名空间互通。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { act, createElement, StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createReactBridgeAppWithLoader } from '../src/bridge-host-react'
import { createAutomaticBridgeSession } from '../src/bridge-session-auto'

const g = globalThis as any

beforeEach(() => {
  g.IS_REACT_ACT_ENVIRONMENT = true
  delete g.__FULGURJS_APP_CONFIG__
  g.__FULGURJS_RUNTIME__ = { loadRemote: vi.fn(), clearSessionState: vi.fn() }
  sessionStorage.clear()
})

afterEach(() => {
  delete g.__FULGURJS_APP_CONFIG__
  delete g.__FULGURJS_RUNTIME__
  sessionStorage.clear()
  vi.restoreAllMocks()
})

function fakeContract(tag: string) {
  const mounts: Array<Record<string, unknown>> = []
  const unmounts: HTMLElement[] = []
  const mod = {
    default: {
      mount(el: HTMLElement, props?: Record<string, unknown>) {
        mounts.push(props ?? {})
        const node = document.createElement('div')
        node.setAttribute('data-testid', `content-${tag}`)
        el.appendChild(node)
      },
      unmount(el: HTMLElement) {
        unmounts.push(el)
        el.textContent = ''
      },
    },
  }
  return { mod, mounts, unmounts }
}

function statusOf(root: HTMLElement): string {
  return root.querySelector('[data-fulgurjs-bridge-root]')?.getAttribute('data-fulgurjs-bridge-status') ?? 'missing'
}

describe('createReactBridgeApp 自动会话集成', () => {
  it('非法 session / sessionStorageKey 选项在工厂期立即抛出 TypeError', () => {
    const factory = createReactBridgeAppWithLoader(async () => ({}))
    expect(() => factory('a/bridge', { session: 'u1' as never })).toThrow(TypeError)
    expect(() => factory('a/bridge', { sessionStorageKey: 'k' })).toThrow(TypeError)
    expect(() => factory('a/bridge', { session: () => 'u1', sessionStorageKey: '   ' })).toThrow(TypeError)
  })

  it('登录→挂载、同身份 token 轮换不重挂、A→B 换号、undefined 保留记录、null 登出清上下文、同账号重登新代次', async () => {
    const fake = fakeContract('react-auto')
    const factory = createReactBridgeAppWithLoader(async () => fake.mod)
    let currentUser: string | null | undefined = 'u1'
    let currentToken = 'tok-1'
    const Comp = factory('react-auto/bridge', {
      session: () => currentUser,
      getContext: () => ({ getToken: () => currentToken }),
    })

    let rerender!: () => void
    function Host() {
      const [, setTick] = useState(0)
      rerender = () => setTick((n) => n + 1)
      return createElement(Comp, { appProps: { from: 'host' } })
    }

    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const root: Root = createRoot(hostEl)

    await act(async () => { root.render(createElement(Host)) })
    await vi.waitFor(() => expect(statusOf(hostEl)).toBe('ready'))
    expect(fake.mounts).toHaveLength(1)
    const firstSk = g.__FULGURJS_APP_CONFIG__?.sessionKey
    expect(typeof firstSk).toBe('string')
    expect((g.__FULGURJS_APP_CONFIG__?.getToken as () => string)()).toBe('tok-1')

    // 同身份 token 轮换触发父组件重渲染：不重挂，getToken 读最新值
    currentToken = 'tok-2'
    await act(async () => { rerender() })
    expect(fake.mounts).toHaveLength(1)
    expect(fake.unmounts).toHaveLength(0)
    expect(g.__FULGURJS_APP_CONFIG__?.sessionKey).toBe(firstSk)
    expect((g.__FULGURJS_APP_CONFIG__?.getToken as () => string)()).toBe('tok-2')

    // 短暂恢复中 undefined：卸载但不抹除 sessionStorage 记录；恢复原身份复用原代次
    currentUser = undefined
    await act(async () => { rerender() })
    await vi.waitFor(() => expect(statusOf(hostEl)).toBe('idle'))
    expect(fake.unmounts).toHaveLength(1)
    expect(sessionStorage.getItem('fulgurjs-bridge-session:auto')).toContain('"u1"')

    currentUser = 'u1'
    await act(async () => { rerender() })
    await vi.waitFor(() => expect(statusOf(hostEl)).toBe('ready'))
    expect(fake.mounts).toHaveLength(2)
    expect(g.__FULGURJS_APP_CONFIG__?.sessionKey).toBe(firstSk)

    // A → B 换号：卸载旧实例、生成新代次并重挂
    currentUser = 'u2'
    await act(async () => { rerender() })
    await vi.waitFor(() => expect(fake.mounts).toHaveLength(3))
    expect(fake.unmounts).toHaveLength(2)
    const secondSk = g.__FULGURJS_APP_CONFIG__?.sessionKey
    expect(secondSk).not.toBe(firstSk)

    // null 登出：清空存储与自有上下文、卸载子应用
    currentUser = null
    await act(async () => { rerender() })
    await vi.waitFor(() => expect(statusOf(hostEl)).toBe('idle'))
    expect(fake.unmounts).toHaveLength(3)
    expect(sessionStorage.getItem('fulgurjs-bridge-session:auto')).toBeNull()
    expect(g.__FULGURJS_APP_CONFIG__).toBeUndefined()
    expect(g.__FULGURJS_RUNTIME__.clearSessionState).toHaveBeenCalled()

    // 同账号再次登录：生成全新代次
    currentUser = 'u2'
    await act(async () => { rerender() })
    await vi.waitFor(() => expect(fake.mounts).toHaveLength(4))
    expect(g.__FULGURJS_APP_CONFIG__?.sessionKey).not.toBe(secondSk)

    await act(async () => { root.unmount() })
    hostEl.remove()
  })

  it('session 与 sessionKey prop 冲突、getter 抛错或返回非法值 → 错误态且不加载远程，恢复后可正常挂载', async () => {
    const fake = fakeContract('react-err')
    const loader = vi.fn(async () => fake.mod)
    const factory = createReactBridgeAppWithLoader(loader)
    let identity: unknown = ''
    const Comp = factory('react-err/bridge', { session: () => identity as string })

    let setManual!: (v: string | undefined) => void
    let bump!: () => void
    function Host() {
      const [manual, setM] = useState<string | undefined>('manual-key')
      const [, setTick] = useState(0)
      setManual = setM
      bump = () => setTick((n) => n + 1)
      return createElement(Comp, { sessionKey: manual })
    }

    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const root: Root = createRoot(hostEl)

    // 1) session + sessionKey prop 冲突
    await act(async () => { root.render(createElement(Host)) })
    await vi.waitFor(() => expect(statusOf(hostEl)).toBe('error'))
    expect(loader).not.toHaveBeenCalled()
    expect(hostEl.textContent).toContain('不能同时设置')

    // 2) 移除 sessionKey prop，但 getter 返回空字符串（非法值）
    await act(async () => { setManual(undefined) })
    await vi.waitFor(() => expect(statusOf(hostEl)).toBe('error'))
    expect(loader).not.toHaveBeenCalled()
    expect(hostEl.textContent).toContain('非空用户标识')

    // 3) 身份恢复合法 → 自动恢复正常挂载
    identity = 'u9'
    await act(async () => { bump() })
    await vi.waitFor(() => expect(statusOf(hostEl)).toBe('ready'))
    expect(loader).toHaveBeenCalledTimes(1)

    await act(async () => { root.unmount() })
    hostEl.remove()
  })

  it('React StrictMode 下双渲染/双 effect 幂等，且与 Vue 自动会话共用同一命名空间代次', async () => {
    const vueSession = createAutomaticBridgeSession(() => 'shared-user', 'shared-ns')
    const expectedSk = vueSession.sessionKey.value
    expect(expectedSk).toMatch(/^s-/)

    const fake = fakeContract('react-strict')
    const factory = createReactBridgeAppWithLoader(async () => fake.mod)
    const Comp = factory('react-strict/bridge', {
      session: () => 'shared-user',
      sessionStorageKey: 'shared-ns',
    })

    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const root: Root = createRoot(hostEl)

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Comp)))
    })
    await vi.waitFor(() => expect(statusOf(hostEl)).toBe('ready'))
    // 复用了 Vue 侧已登记的同一代次，不会因 StrictMode 重渲染生成新代次
    expect(g.__FULGURJS_APP_CONFIG__?.sessionKey).toBe(expectedSk)

    await act(async () => { root.unmount() })
    hostEl.remove()
  })
})
