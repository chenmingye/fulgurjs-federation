// @vitest-environment jsdom
/**
 * 回归测试：覆盖 5.5 真实业务全量实测发现的 4 项插件缺陷修复：
 * 1. Vue/React 桥接宿主错误（MFU-015/016/017/031/034 等）统一经 reportRemoteObservation 上报，
 *    保证 __FULGURJS_INFO__.errors、__FULGURJS_DIAGNOSE__() 与 /@fulgurjs-inspect 不再漏记；
 * 2. loadRemote / preloadRemote / getContainer 抛出 MFU-008 时同步进入 emitError；
 * 3. RoutingChannel 构造期 host.subscribe 抛错时回滚释放 basePath，不再永久锁死 MFU-030；
 * 4. 开发与生产 remoteEntry 的 MFU-006 错误明确给出中文现象/可用 exposes 列表/修法。
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { createVueBridgeAppWithLoader } from '../src/bridge-host-vue'
import { createReactBridgeAppWithLoader } from '../src/bridge-host-react'
import { RoutingChannel } from '../src/bridge-router-core'
import { genDevRemoteEntry, genBuildRemoteEntry } from '../src/virtual'
import { normalizeOptions } from '../src/options'

async function createFreshRuntime() {
  delete (globalThis as any).__FULGURJS_RUNTIME__
  delete (window as any).__FULGURJS_INFO__
  vi.resetModules()
  const rtMod = await import('../src/runtime')
  return rtMod.getRuntime()
}

describe('error observability, routing rollback & MFU-006 hints', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    delete (globalThis as any).__FULGURJS_RUNTIME__
    delete (window as any).__FULGURJS_INFO__
  })

  it('records MFU-008 in runtime errors on unknown remote loadRemote / preloadRemote / getContainer', async () => {
    const rt = await createFreshRuntime()
    const observed: Array<{ remote: string; code: string }> = []
    rt.registerPlugins([
      {
        name: 'obs',
        init(hooks) {
          hooks.onRemoteError = ({ remote, error }) => {
            observed.push({ remote, code: error.code })
          }
        },
      },
    ])

    await expect(rt.loadRemote('ghost-a/Mod')).rejects.toMatchObject({ code: 'MFU-008' })
    await expect(rt.preloadRemote('ghost-b/Mod')).rejects.toMatchObject({ code: 'MFU-008' })
    expect(() => rt.getContainer('ghost-c')).toThrow(/MFU-008/)

    expect(observed).toEqual([
      { remote: 'ghost-a', code: 'MFU-008' },
      { remote: 'ghost-b', code: 'MFU-008' },
      { remote: 'ghost-c', code: 'MFU-008' },
    ])
    const recordedCodes = ((window as any).__FULGURJS_INFO__.errors as Array<{ remote: string; code: string }>).map(
      (e) => `${e.remote}:${e.code}`,
    )
    expect(recordedCodes).toEqual(['ghost-a:MFU-008', 'ghost-b:MFU-008', 'ghost-c:MFU-008'])
  })

  it('reports Vue bridge host errors (MFU-015 / MFU-016) into global __FULGURJS_INFO__.errors', async () => {
    await createFreshRuntime()

    const createVueBridgeApp = createVueBridgeAppWithLoader(async (spec) => {
      if (spec === 'bad-remote/NotContract') return { default: { notMount: true } }
      return {
        default: {
          mount() {
            throw new Error('boom during vue mount')
          },
          unmount() {},
        },
      }
    })

    const el = document.createElement('div')
    document.body.appendChild(el)
    const Bad15 = createVueBridgeApp('bad-remote/NotContract')
    const Bad16 = createVueBridgeApp('bad-remote/MountCrash')
    const app = createApp({
      render: () => h('div', [h(Bad15), h(Bad16)]),
    })
    app.mount(el)
    await nextTick()
    await new Promise((r) => setTimeout(r, 40))
    app.unmount()

    const errors = (window as any).__FULGURJS_INFO__.errors as Array<{ remote: string; code: string }>
    expect(errors.some((e) => e.remote === 'bad-remote' && e.code === 'MFU-015')).toBe(true)
    expect(errors.some((e) => e.remote === 'bad-remote' && e.code === 'MFU-016')).toBe(true)
  })

  it('reports React bridge host errors (MFU-016) into global __FULGURJS_INFO__.errors', async () => {
    await createFreshRuntime()

    const createReactBridgeApp = createReactBridgeAppWithLoader(async () => ({
      default: {
        mount() {
          throw new Error('boom during react mount')
        },
        unmount() {},
      },
    }))

    const el = document.createElement('div')
    document.body.appendChild(el)
    const BadReact = createReactBridgeApp('react-bad/Crash')
    const root = createRoot(el)
    root.render(createElement(BadReact))
    await new Promise((r) => setTimeout(r, 60))
    root.unmount()
    await new Promise((r) => setTimeout(r, 20))

    const errors = (window as any).__FULGURJS_INFO__.errors as Array<{ remote: string; code: string }>
    expect(errors.some((e) => e.remote === 'react-bad' && e.code === 'MFU-016')).toBe(true)
  })

  it('releases acquired basePath when host.subscribe throws inside RoutingChannel constructor', () => {
    const badHost = {
      getLocation: () => ({ pathname: '/rollback-test/a', search: '', hash: '' }),
      navigate: () => {},
      subscribe: () => {
        throw new Error('subscribe failed')
      },
    }
    expect(() => new RoutingChannel('ch-1', '/rollback-test', badHost as any, 'r/bridge')).toThrow(/subscribe failed/)

    // Prefix must NOT stay leaked — creating a valid channel on the same basePath must succeed!
    const goodHost = {
      getLocation: () => ({ pathname: '/rollback-test/a', search: '', hash: '' }),
      navigate: () => {},
      subscribe: () => () => {},
    }
    const ch = new RoutingChannel('ch-2', '/rollback-test', goodHost as any, 'r/bridge')
    expect(ch.basePath).toBe('/rollback-test')
    ch.dispose()
  })

  it('generates clear Chinese MFU-006 message listing available exposes in dev and prod remote entries', () => {
    const opts = normalizeOptions(
      {
        name: 'demo-remote',
        exposes: {
          './Button': './src/Button.vue',
          './bridge': './src/bridge.ts',
        },
      },
      process.cwd(),
    )
    const devCode = genDevRemoteEntry(opts, '/')
    const prodCode = genBuildRemoteEntry(opts, {
      './src/Button.vue': '/abs/Button.vue',
      './src/bridge.ts': '/abs/bridge.ts',
    })
    for (const code of [devCode, prodCode]) {
      expect(code).toContain('[fulgurjs:MFU-006]')
      expect(code).toContain('Object.keys(exposes)')
      expect(code).toContain("err.code = 'MFU-006'")
    }
  })
})
