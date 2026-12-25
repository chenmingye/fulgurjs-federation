/**
 * 开发态防白屏哨兵、window.__FULGURJS_DIAGNOSE__()、可折叠错误卡片与
 * Vue 子应用路由 404 告警专项回归测试（jsdom 浏览器环境）。
 */
// @vitest-environment jsdom
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { normalizeOptions } from '../src/options'
import { genDevInspectClientScript } from '../src/dev-inspect'
import { defineBridgeApp } from '../src/bridge-app-vue'
import { createVueBridgeAppWithLoader } from '../src/bridge-host-vue'
import { createRemoteComponent as createVueRemoteComponent } from '../src/vue-adapter'

const ROOT = path.resolve(process.cwd())

function runDevInspectScript(scriptCode: string): void {
  const runnable = scriptCode.replace(/if\s*\(import\.meta\.hot\)\s*\{[\s\S]*?\}\s*\n/m, '')
  new Function(runnable)()
}

afterEach(() => {
  ;(globalThis as any).__FULGURJS_STOP_SENTINEL__?.()
  delete (globalThis as any).__FULGURJS_STOP_SENTINEL__
  delete (globalThis as any).__FULGURJS_DEV__
  delete (globalThis as any).__FULGURJS_DEV_INSPECT_INSTALLED__
  delete (globalThis as any).__FULGURJS_DIAGNOSE__
  delete (globalThis as any).__FULGURJS_SENTINEL_CONFIG__
  delete (globalThis as any).__FULGURJS_INFO__
  delete (globalThis as any).__FULGURJS_SCOPE__
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('白屏哨兵与 window.__FULGURJS_DIAGNOSE__()', () => {
  it('能生成结构化诊断报告，并对 4 类静默白屏仅告警一次不刷屏（且不误报 display:none）', () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    ;(globalThis as any).__FULGURJS_SENTINEL_CONFIG__ = {
      idleMs: 200,
      pendingMs: 300,
      readyCheckMs: 100,
      intervalMs: 100,
    }
    ;(globalThis as any).__FULGURJS_INFO__ = {
      errors: [{ remote: 'bpm', code: 'MFU-001', message: 'failed to fetch', time: 1700000000000 }],
    }
    ;(globalThis as any).__FULGURJS_SCOPE__ = {
      default: {
        vue: {
          '3.5.0': { from: 'host', loaded: true },
          '3.4.0': { from: 'bpm', loaded: false },
        },
      },
    }

    // 1) idle 容器
    const idleEl = document.createElement('div')
    idleEl.setAttribute('data-fulgurjs-bridge-root', 'bpm/App')
    idleEl.setAttribute('data-fulgurjs-bridge-status', 'idle')
    document.body.appendChild(idleEl)

    // 2) pending 容器
    const pendingEl = document.createElement('div')
    pendingEl.setAttribute('data-fulgurjs-bridge-root', 'lowcode/App')
    pendingEl.setAttribute('data-fulgurjs-bridge-status', 'pending')
    document.body.appendChild(pendingEl)

    // 3) ready 但 0px 高度塌陷容器（有子元素、宽度>0、高度=0）
    const zeroHeightEl = document.createElement('div')
    zeroHeightEl.setAttribute('data-fulgurjs-bridge-root', 'report/App')
    zeroHeightEl.setAttribute('data-fulgurjs-bridge-status', 'ready')
    zeroHeightEl.appendChild(document.createElement('section'))
    vi.spyOn(zeroHeightEl, 'getBoundingClientRect').mockReturnValue({
      width: 1200, height: 0, top: 0, left: 0, right: 1200, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)
    document.body.appendChild(zeroHeightEl)

    // 4) ready 但内部为空的可见容器（模拟子应用路由 404 白屏）
    const emptyReadyEl = document.createElement('div')
    emptyReadyEl.setAttribute('data-fulgurjs-bridge-root', 'empty/App')
    emptyReadyEl.setAttribute('data-fulgurjs-bridge-status', 'ready')
    vi.spyOn(emptyReadyEl, 'getBoundingClientRect').mockReturnValue({
      width: 1200, height: 600, top: 0, left: 0, right: 1200, bottom: 600, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)
    document.body.appendChild(emptyReadyEl)

    // 5) 故意隐藏的 tab（display: none）绝不能误报
    const hiddenEl = document.createElement('div')
    hiddenEl.setAttribute('data-fulgurjs-bridge-root', 'hidden/App')
    hiddenEl.setAttribute('data-fulgurjs-bridge-status', 'ready')
    hiddenEl.style.display = 'none'
    hiddenEl.appendChild(document.createElement('div'))
    vi.spyOn(hiddenEl, 'getBoundingClientRect').mockReturnValue({
      width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)
    document.body.appendChild(hiddenEl)

    const opts = normalizeOptions(
      { name: 'demo-host', remotes: { bpm: { dev: 'http://127.0.0.1:5101/@fulgurjs-entry.js' } } },
      ROOT,
      'serve',
    )
    runDevInspectScript(genDevInspectClientScript(opts, '/'))

    expect((globalThis as any).__FULGURJS_DEV__).toBe(true)
    const report = (globalThis as any).__FULGURJS_DIAGNOSE__({ silent: true })
    expect(report.app.name).toBe('demo-host')
    expect(report.bridges).toHaveLength(5)
    expect(report.bridges.find((b: any) => b.spec === 'report/App')?.suspectWhiteScreen).toContain('高度塌陷')
    expect(report.bridges.find((b: any) => b.spec === 'empty/App')?.suspectWhiteScreen).toContain('容器为空')
    expect(report.bridges.find((b: any) => b.spec === 'hidden/App')?.suspectWhiteScreen).toBeNull()
    expect(report.shared[0]).toMatchObject({ scope: 'default', pkg: 'vue', versionCount: 2, multiVersion: true })
    expect(report.errors).toHaveLength(1)

    // 推进时间触发 4 类哨兵告警，再继续推进确认不重复刷屏
    vi.advanceTimersByTime(1000)
    const warnings = warnSpy.mock.calls.map((c) => String(c[0]))
    expect(warnings.filter((w) => w.includes('bpm/App') && w.includes('idle'))).toHaveLength(1)
    expect(warnings.filter((w) => w.includes('lowcode/App') && w.includes('pending'))).toHaveLength(1)
    expect(warnings.filter((w) => w.includes('report/App') && w.includes('高度为 0px'))).toHaveLength(1)
    expect(warnings.filter((w) => w.includes('empty/App') && w.includes('没有任何可见内容'))).toHaveLength(1)
    expect(warnings.some((w) => w.includes('hidden/App'))).toBe(false)
  })
})

describe('Vue 子应用路由未匹配（404）白屏提示与可折叠报错卡片', () => {
  it('Vue defineBridgeApp 挂载后若子路由 matched 为空，立即输出中文白屏提示', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/only-known', component: defineComponent({ render: () => h('p', 'ok') }) }],
    })
    await router.push('/missing-route')
    const contract = defineBridgeApp(
      () => ({ app: createApp(defineComponent({ render: () => h('div') })), router }),
      { routing: true },
    )
    const el = document.createElement('div')
    document.body.appendChild(el)
    await contract.mount(el, {}, {
      routing: {
        spec: 'sub/App',
        basePath: '/sub',
        getLocation: () => ({ pathname: '/missing-route', search: '', hash: '' }),
        subscribe: () => () => {},
        navigate: async () => ({ status: 'committed', location: { pathname: '/missing-route', search: '', hash: '' } }),
        go: () => {},
      } as any,
    })
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('未匹配到任何路由记录'))).toBe(true)
    contract.unmount(el)
  })

  it('Vue 远程组件与桥接宿主默认报错卡片均采用“白话摘要 + 可折叠 details 技术详情”布局', async () => {
    const err = Object.assign(new Error('network down'), { code: 'MFU-001' })
    const RC = createVueRemoteComponent(async () => { throw err })('r/Widget')
    const el1 = document.createElement('div')
    document.body.appendChild(el1)
    createApp({ render: () => h(RC) }).mount(el1)
    await new Promise((r) => setTimeout(r, 10))
    await nextTick()
    const card1 = el1.querySelector('[data-fulgurjs-error="MFU-001"]')
    expect(card1?.textContent).toContain('无法连接到远程应用或入口文件加载失败')
    expect(card1?.querySelector('details > summary')?.textContent).toContain('展开技术详情与排障步骤')

    const Bridge = createVueBridgeAppWithLoader(async () => { throw err })('sub/App')
    const el2 = document.createElement('div')
    document.body.appendChild(el2)
    createApp({ render: () => h(Bridge) }).mount(el2)
    await new Promise((r) => setTimeout(r, 10))
    await nextTick()
    const card2 = el2.querySelector('[data-fulgurjs-error="MFU-001"]')
    expect(card2?.textContent).toContain('无法连接到子应用或入口文件加载失败')
    expect(card2?.querySelector('details > summary')?.textContent).toContain('展开技术详情与排障步骤')
  })

  it('跨模块/跨应用抛出的结构化 FgError（如 MFU-034）在宿主桥接边界不被二次误包为 MFU-016', async () => {
    const crossRealmFgError = Object.assign(
      new Error('宿主未提供路由通道'),
      { name: 'FgError', code: 'MFU-034' },
    )
    const Bridge = createVueBridgeAppWithLoader(async () => ({
      default: {
        routing: { protocol: 1 },
        mount: () => { throw crossRealmFgError },
        unmount: () => {},
      },
    }))('sub/NeedRouting')
    const el = document.createElement('div')
    document.body.appendChild(el)
    createApp({ render: () => h(Bridge) }).mount(el)
    await new Promise((r) => setTimeout(r, 20))
    await nextTick()
    const card = el.querySelector('[data-fulgurjs-error="MFU-034"]')
    expect(card).toBeTruthy()
    expect(card?.textContent).toContain('桥接应用加载失败（错误码 MFU-034）')
    expect(card?.textContent).toContain('子应用要求路由同步，但宿主桥接组件未传入 routing 属性')
  })
})
