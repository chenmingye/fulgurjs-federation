// @vitest-environment jsdom
import { createElement, StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineApplication, defineBridgeApp } from '../src/bridge-app-react'
import { createReactBridgeAppWithLoader } from '../src/bridge-host-react'
import { clearAppContext, provideAppContext } from '../src/context'

const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))

beforeEach(() => {
  ;(globalThis as any).__FULGURJS_RUNTIME__ = {
    loadRemote: vi.fn(),
    clearSessionState: vi.fn(),
  }
  clearAppContext()
  document.body.innerHTML = ''
})

afterEach(() => {
  document.body.innerHTML = ''
  clearAppContext()
  vi.restoreAllMocks()
})

describe('P1 React 桥接卸载顺序、布局透明性与旧代次竞态守卫', () => {
  it('1. 隔离 slot 使用 display:contents 且带标记属性，不破坏外层 Flex/Grid 布局', async () => {
    const app = defineBridgeApp(() => createElement('span', { className: 'child-item' }, 'hello'))
    const el = document.createElement('div')
    el.style.display = 'flex'
    document.body.appendChild(el)

    await app.mount(el)
    const slot = el.querySelector('[data-fulgurjs-react-slot]') as HTMLElement | null
    expect(slot).not.toBeNull()
    expect(slot!.style.display).toBe('contents')
    expect(el.querySelector('.child-item')?.textContent).toBe('hello')

    app.unmount(el)
    expect(el.children.length).toBe(0)
  })

  it('2. React 宿主模式下 disposeResources 严格在子组件 useEffect cleanup 之后执行', async () => {
    const order: string[] = []
    const app = defineApplication(() => {
      function Child() {
        useEffect(() => {
          order.push('effect-mount')
          return () => {
            order.push('effect-cleanup')
          }
        }, [])
        return createElement('div', null, 'child')
      }
      return {
        element: createElement(Child),
        dispose: () => {
          order.push('dispose-resources')
        },
      }
    })

    provideAppContext({ sessionKey: 's1', user: { id: 'u1' } })
    const Host = createReactBridgeAppWithLoader(async () => ({ default: app }))('remote/order')
    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const hostRoot = createRoot(hostEl)

    hostRoot.render(createElement(Host, { sessionKey: 's1' }))
    await flush(60)
    expect(order).toEqual(['effect-mount'])

    hostRoot.unmount()
    await flush(60)
    expect(order).toEqual(['effect-mount', 'effect-cleanup', 'dispose-resources'])
  })

  it('3. 非 React 宿主保持同步卸载语义：root.unmount 与 disposeResources 同步执行且异常同步抛出', async () => {
    const order: string[] = []
    const app = defineApplication(() => {
      function Child() {
        useEffect(() => {
          return () => {
            order.push('effect-cleanup')
          }
        }, [])
        return createElement('div', null, 'sync-child')
      }
      return {
        element: createElement(Child),
        dispose: () => {
          order.push('dispose-resources')
          throw new Error('sync dispose boom')
        },
      }
    })

    const el = document.createElement('div')
    document.body.appendChild(el)
    await app.mount(el)

    expect(() => app.unmount(el)).toThrow('sync dispose boom')
    expect(order).toEqual(['effect-cleanup', 'dispose-resources'])
  })

  it('4. 快速切换 sessionKey A->B 时，旧实例 A 异步卸载抛错不污染也不封锁新实例 B', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let mountCount = 0
    const app = defineApplication((props: { label?: string }) => {
      const idx = ++mountCount
      return {
        element: createElement('div', { 'data-testid': `inst-${idx}` }, props.label ?? `inst-${idx}`),
        dispose: () => {
          if (idx === 1) throw new Error('stale instance A dispose failed')
        },
      }
    })

    provideAppContext({ sessionKey: 'A', user: { id: 'uA' } })
    const Host = createReactBridgeAppWithLoader(async () => ({ default: app }))<{ label?: string }>('remote/rapid-switch')
    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const hostRoot = createRoot(hostEl)

    hostRoot.render(createElement(Host, { sessionKey: 'A', appProps: { label: 'session-A' } }))
    await flush(60)
    expect(hostEl.textContent).toContain('session-A')

    // 快速切换到 B：A 的微任务卸载抛错，但 B 应保持 ready 且容器不被误封锁
    provideAppContext({ sessionKey: 'B', user: { id: 'uB' } })
    hostRoot.render(createElement(Host, { sessionKey: 'B', appProps: { label: 'session-B' } }))
    await flush(80)

    const rootDiv = hostEl.querySelector('[data-fulgurjs-bridge-root]')
    expect(rootDiv?.getAttribute('data-fulgurjs-bridge-status')).toBe('ready')
    expect(hostEl.textContent).toContain('session-B')
    expect(hostEl.querySelector('[data-fulgurjs-error]')).toBeNull()
    expect(errSpy).toHaveBeenCalled()

    hostRoot.unmount()
    await flush(40)
  })

  it('5. React StrictMode 双重挂载/卸载只留存单一健康实例且零同步卸载警告', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = defineBridgeApp(() => createElement('div', { className: 'strict-child' }, 'strict-ok'))
    provideAppContext({ sessionKey: 'strict-1', user: { id: 'uS' } })
    const Host = createReactBridgeAppWithLoader(async () => ({ default: app }))('remote/strict')

    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const hostRoot = createRoot(hostEl)

    hostRoot.render(createElement(StrictMode, null, createElement(Host, { sessionKey: 'strict-1' })))
    await flush(80)

    expect(hostEl.querySelectorAll('.strict-child').length).toBe(1)
    const syncWarnings = errSpy.mock.calls.filter((args) =>
      args.some((a) => String(a).includes('Attempted to synchronously unmount'))
    )
    expect(syncWarnings.length).toBe(0)

    hostRoot.unmount()
    await flush(40)
    expect(hostEl.querySelectorAll('.strict-child').length).toBe(0)
  })

  it('6. React 宿主内首次渲染失败时，同样先卸载失败 root 再执行 dispose，且零同步卸载警告', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const order: string[] = []
    let shouldFail = true

    const app = defineApplication(() => {
      function Sibling() {
        useEffect(() => {
          return () => {
            order.push('effect-cleanup')
          }
        }, [])
        return createElement('div', null, 'sibling')
      }
      function Boom() {
        if (shouldFail) throw new Error('first render boom')
        return createElement('div', { 'data-testid': 'recovered' }, 'recovered-ok')
      }
      return {
        element: createElement('div', null, createElement(Sibling), createElement(Boom)),
        dispose: () => {
          order.push('dispose-resources')
        },
      }
    })

    provideAppContext({ sessionKey: 'fail-1', user: { id: 'uF' } })
    const Host = createReactBridgeAppWithLoader(async () => ({ default: app }))('remote/first-render-fail')
    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const hostRoot = createRoot(hostEl)

    hostRoot.render(createElement(Host, { sessionKey: 'fail-1' }))
    await flush(80)

    expect(hostEl.querySelector('[data-fulgurjs-error]')).not.toBeNull()
    expect(order).toContain('dispose-resources')
    if (order.includes('effect-cleanup')) {
      expect(order.indexOf('effect-cleanup')).toBeLessThan(order.indexOf('dispose-resources'))
    }
    const syncWarnings = errSpy.mock.calls.filter((args) =>
      args.some((a) => String(a).includes('Attempted to synchronously unmount'))
    )
    expect(syncWarnings.length).toBe(0)

    // 修复后点击「重试加载」应能正常恢复挂载
    shouldFail = false
    const retryBtn = hostEl.querySelector('[data-fulgurjs-retry]') as HTMLButtonElement | null
    expect(retryBtn).not.toBeNull()
    retryBtn!.click()
    await flush(80)
    expect(hostEl.textContent).toContain('recovered-ok')

    hostRoot.unmount()
    await flush(40)
  })
})
