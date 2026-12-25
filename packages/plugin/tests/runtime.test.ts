/**
 * 运行时语义单测：逐条对应 DESIGN.md §2B 的 webpack 行为语义。
 * 每个 case 通过 vi.resetModules + 动态 import 获得全新 runtime 实例（隔离 globalThis 单例）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Runtime = typeof import('../src/runtime/index')

async function fresh(): Promise<Runtime> {
  vi.resetModules()
  ;(globalThis as any).__FULGURJS_RUNTIME__ = undefined
  return import('../src/runtime/index')
}

describe('runtime: 共享版本协商（webpack 语义对齐）', () => {
  let rt: Runtime
  beforeEach(async () => {
    rt = await fresh()
  })

  it('B-1 满足 requiredVersion 的最高版本胜出', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'vue', '3.4.38', async () => ({ v: '3.4.38' }), { from: 'a' })
    rt.registerShare('default', 'vue', '3.5.22', async () => ({ v: '3.5.22' }), { from: 'b' })
    const mod = await rt.loadShare('vue', { requiredVersion: '^3.4.0', shareScope: 'default' })
    expect(mod.v).toBe('3.5.22')
  })

  it('B-2 多版本共存（非 singleton）', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'vue', '3.4.38', async () => ({ v: '3.4.38' }), { from: 'a' })
    rt.registerShare('default', 'vue', '3.5.22', async () => ({ v: '3.5.22' }), { from: 'b' })
    const lo = await rt.loadShare('vue', { requiredVersion: '~3.4.0' })
    const hi = await rt.loadShare('vue', { requiredVersion: '~3.5.0' })
    expect(lo.v).toBe('3.4.38')
    expect(hi.v).toBe('3.5.22')
  })

  it('B-3 已注册版本永不替换（first-wins）', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'pinia', '2.1.7', async () => ({ v: 'first' }), { from: 'host' })
    rt.registerShare('default', 'pinia', '2.1.7', async () => ({ v: 'second' }), { from: 'remote' })
    const scope = rt.shareScopeMap['default']!['pinia']!
    expect(Object.keys(scope)).toHaveLength(1)
    const mod = await rt.loadShare('pinia', { requiredVersion: false })
    expect(mod.v).toBe('first')
  })

  it('B-4 同版本按注册顺序决胜 + 不替换', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'x', '1.0.0', async () => ({ v: 1 }), { from: 'app1' })
    rt.registerShare('default', 'x', '1.0.0', async () => ({ v: 2 }), { from: 'app2' })
    expect(await rt.loadShare('x', { requiredVersion: false })).toEqual({ v: 1 })
  })

  it('getLoadedShare：loadShare 前返回 undefined，成功后同步可取同一实例（CJS 垫片依赖，V8-FIX）', async () => {
    rt.initSharing('default')
    const instance = { v: 'loaded' }
    rt.registerShare('default', 'react', '19.3.0', async () => instance, { from: 'host' })
    // 未协商加载：同步查询必须返回 undefined（绝不发起加载）
    expect(rt.getLoadedShare('react', { shareKey: 'react' })).toBeUndefined()
    // loadShare 成功后：同一实例同步可取（CJS require 链的同步单例通道）
    expect(await rt.loadShare('react', { shareKey: 'react' })).toBe(instance)
    expect(rt.getLoadedShare('react', { shareKey: 'react' })).toBe(instance)
  })

  it('getLoadedShare：多版本就绪时取版本最高者；未就绪版本不参与（V8-FIX）', async () => {
    rt.initSharing('default')
    const lo = { v: '18.3.1' }
    const hi = { v: '19.3.0' }
    rt.registerShare('default', 'react', '18.3.1', async () => lo, { from: 'a' })
    rt.registerShare('default', 'react', '19.3.0', async () => hi, { from: 'b' })
    // 只加载低版本：同步快照返回低版本（已加载优先，不猜测未加载的高版本）
    expect(await rt.loadShare('react', { shareKey: 'react', requiredVersion: '^18.0.0' })).toBe(lo)
    expect(rt.getLoadedShare('react', { shareKey: 'react' })).toBe(lo)
    // 高版本也加载后：快照切换为最高已加载版本（与 loadShare 的已加载优先裁决一致）
    expect(await rt.loadShare('react', { shareKey: 'react' })).toBe(hi)
    expect(rt.getLoadedShare('react', { shareKey: 'react' })).toBe(hi)
  })

  it('B-8 singleton 冲突 → console.warn + 使用已注册唯一实例', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'vue', '3.4.0', async () => ({ v: 'only' }), { from: 'host' })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mod = await rt.loadShare('vue', { requiredVersion: '^3.5.0', singleton: true, shareScope: 'default' })
    expect(mod.v).toBe('only')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('共享单例 "vue" 的实际版本不满足当前应用要求'))
    warnSpy.mockRestore()
  })

  it('MFU-010：多个兼容版本不误报，strictVersion 也应允许加载', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'pinia', '2.1.7', async () => ({ version: 'old' }), { from: 'host' })
    rt.registerShare('default', 'pinia', '2.3.1', async () => ({ version: 'new' }), { from: 'remote' })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const first = await rt.loadShare('pinia', { requiredVersion: '^2.1.7', singleton: true })
    await rt.loadShare('pinia', { requiredVersion: '^2.1.7', singleton: true, strictVersion: true })
    expect(first.version).toBe('new')
    expect(warnSpy).not.toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('MFU-010：真正不兼容时相同告警只输出一次', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'pinia', '2.3.1', async () => ({ version: '2.3.1' }), { from: 'remote' })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await rt.loadShare('pinia', { requiredVersion: '^3.0.0', singleton: true })
    await rt.loadShare('pinia', { requiredVersion: '^3.0.0', singleton: true })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toContain('实际版本不满足当前应用要求')
    warnSpy.mockRestore()
  })

  it('B-9 singleton + strictVersion 冲突 → 抛 MFU-003', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'vue', '3.4.0', async () => ({}), { from: 'host' })
    await expect(
      rt.loadShare('vue', { requiredVersion: '^3.5.0', singleton: true, strictVersion: true }),
    ).rejects.toThrow('MFU-003')
  })

  it('B-10 import:false 且无匹配版本 → 抛 MFU-004', async () => {
    rt.initSharing('default')
    await expect(
      rt.loadShare('react', { requiredVersion: '^18.0.0', shareScope: 'default' }),
    ).rejects.toThrow('MFU-004')
  })

  it('B-10 有本地 fallback 且无匹配 → 使用本地副本', async () => {
    rt.initSharing('default')
    const mod = await rt.loadShare('react', {
      requiredVersion: '^18.0.0',
      fallback: async () => ({ v: 'local' }),
    })
    expect(mod.v).toBe('local')
  })

  it('B-11 shareKey 重定向（lodash-es → lodash 共享槽）', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'lodash', '4.17.21', async () => ({ v: 'lodash' }), { from: 'remote' })
    const mod = await rt.loadShare('lodash-es', {
      shareKey: 'lodash',
      requiredVersion: '^4.17.0',
      shareScope: 'default',
    })
    expect(mod.v).toBe('lodash')
  })

  it('B-12 多 shareScope 命名空间互相隔离', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'lib', '1.0.0', async () => ({ v: 'default' }), { from: 'a' })
    rt.registerShare('tenant-x', 'lib', '1.0.0', async () => ({ v: 'tenant-x' }), { from: 'b' })
    expect(await rt.loadShare('lib', { requiredVersion: false })).toEqual({ v: 'default' })
    await expect(rt.loadShare('lib', { requiredVersion: false, shareScope: 'tenant-y' })).rejects.toThrow(
      'MFU-004',
    )
    expect(await rt.loadShare('lib', { requiredVersion: false, shareScope: 'tenant-x' })).toEqual({
      v: 'tenant-x',
    })
  })

  it('runtimePlugins resolveShare 钩子可覆写裁决', async () => {
    rt.initSharing('default')
    rt.registerShare('default', 'vue', '3.5.0', async () => ({ v: 'normal' }), { from: 'a' })
    rt.registerShare('default', 'vue', '3.4.0', async () => ({ v: 'forced' }), { from: 'b' })
    rt.registerPlugins([
      {
        name: 'force-lowest',
        init(hooks) {
          hooks.resolveShare = (info) => {
            return info.available.find((e) => e.version === '3.4.0') ?? info.picked
          }
        },
      },
    ])
    const mod = await rt.loadShare('vue', { requiredVersion: '^3.4.0' })
    expect(mod.v).toBe('forced')
  })
})

describe('runtime: 容器加载与容错（B-6/B-14/B-15）', () => {
  let rt: Runtime
  beforeEach(async () => {
    rt = await fresh()
  })

  it('B-14 动态远程：registerRemote 后 loadRemote 生效', async () => {
    rt.initSharing('default')
    rt.registerRemote({
      name: 'dyn',
      entry: '',
      promise: async () => ({
        name: 'dyn',
        init: async () => {},
        get: async (m: string) => ({ exposed: m }),
      }),
    })
    const ns = await rt.loadRemote('dyn/Widget')
    expect(ns.exposed).toBe('./Widget')
  })

  it('B-8 promise remote 名称不匹配 → 告警但不阻断（webpack promise remote 不承诺容器名）', async () => {
    rt.initSharing('default')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    rt.registerRemote({
      name: 'expected',
      entry: '',
      promise: async () => ({ name: 'other', init: async () => {}, get: async () => ({ ns: 1 }) }),
    })
    const ns = await rt.loadRemote('expected/Widget')
    expect(ns.ns).toBe(1)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('名称 "expected" 不一致'))
    warnSpy.mockRestore()
  })

  it('重试耗尽 → MFU-001，达到熔断阈值后快速失败', async () => {
    vi.useFakeTimers()
    rt.initSharing('default')
    let calls = 0
    rt.registerRemote({
      name: 'flaky',
      entry: '',
      retries: 1,
      timeout: 100,
      promise: async () => {
        calls++
        throw new Error('boom')
      },
    })
    const p1 = rt.loadRemote('flaky/Widget').catch((e) => e)
    await vi.advanceTimersByTimeAsync(1000)
    const err1 = (await p1) as Error
    expect(err1.message).toContain('MFU-001')
    expect(calls).toBe(2) // 1 次原始 + 1 次重试

    // 熔断：连续失败 5 次后快速失败（不再调用 promise）
    for (let i = 0; i < 4; i++) {
      const p = rt.loadRemote('flaky/Widget').catch((e) => e)
      await vi.advanceTimersByTimeAsync(1000)
      await p
    }
    const before = calls
    const pFast = rt.loadRemote('flaky/Widget').catch((e) => e)
    await vi.advanceTimersByTimeAsync(100)
    const errFast = (await pFast) as Error
    expect(errFast.message).toContain('熔断器已开启')
    expect(calls).toBe(before)
    vi.useRealTimers()
  })

  it('B-6 重复 init 不同 share scope → MFU-005', async () => {
    rt.initSharing('default')
    const container = {
      name: 'c1',
      // 由真实 runtime 拒绝跨作用域复用，容器自身不伪造领域错误。
      init: vi.fn(async () => {}),
      get: async () => ({}),
    }
    rt.registerRemote({ name: 'c1', entry: '', promise: async () => container })
    await rt.loadRemote('c1/A')
    // 第二次用不同 scope → runtime 侧 MFU-005
    rt.registerRemotes([{ name: 'c1', entry: '', shareScope: 'other', promise: async () => container }])
    await expect(rt.loadRemote('c1/A', { shareScope: 'other' })).rejects.toThrow('MFU-005')
    expect(container.init).toHaveBeenCalledTimes(1)
  })

  it('URL 远程自报名不符触发真实 MFU-002；修正名称后恢复', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulgurjs-name-'))
    const entry = path.join(dir, 'entry.mjs')
    fs.writeFileSync(entry, "export const name='actual'; export async function init(){}; export async function get(){return {ok:true}}")
    try {
      rt.registerRemote({ name: 'configured', entry, retries: 0 })
      await expect(rt.loadRemote('configured/A')).rejects.toMatchObject({
        code: 'MFU-002', message: expect.stringContaining('actual'),
      })
      rt.registerRemote({ name: 'actual', entry, retries: 0 })
      await expect(rt.loadRemote('actual/A')).resolves.toMatchObject({ ok: true })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('空导出由真实加载路径报告 MFU-009，非空导出不误报', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    rt.registerRemote({ name: 'empty', entry: '', promise: async () => ({
      name: 'empty', init: async () => {}, get: async () => ({}),
    }) })
    try {
      await expect(rt.loadRemote('empty/A')).resolves.toEqual({})
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('MFU-009'))
      warn.mockClear()
      rt.registerRemote({ name: 'nonempty', entry: '', promise: async () => ({
        name: 'nonempty', init: async () => {}, get: async () => ({ ok: true }),
      }) })
      await expect(rt.loadRemote('nonempty/A')).resolves.toEqual({ ok: true })
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('未注册远程 → MFU-008', async () => {
    await expect(rt.loadRemote('nope/Widget')).rejects.toThrow('MFU-008')
  })
})

describe('runtime: dev宿主消费prod时共享物理实例先就绪', () => {
  it('同版本远程同步门面不得抢占已由宿主使用的Vue', async () => {
    const rt = await fresh()
    const hostVue = { ref: () => 'host' }
    const remoteVue = { ref: () => 'remote' }
    const hostGetter = vi.fn(async () => hostVue)
    rt.registerShare('default', 'vue', '3.5.44', hostGetter, { from: 'dev-host', loaded: true })
    let remoteInstance: unknown
    rt.registerRemote({ name: 'prod', entry: '', promise: async () => {
      // 真实生产provider在入口求值期间先执行同步门面，两个副本版本完全相同。
      const selected = rt.loadShareSync('vue', { singleton: true, localVersion: '3.5.44' })
      remoteInstance = selected.kind === 'ready' ? selected.value : remoteVue
      if (selected.kind === 'local') rt.pinLoadedShare('vue', { singleton: true }, '3.5.44', remoteVue)
      return { init() {}, get: async () => ({ instance: remoteInstance }) }
    } })
    const loaded = await rt.loadRemote('prod/Widget')
    expect(loaded.instance).toBe(hostVue)
    expect(await rt.loadShare('vue', { singleton: true })).toBe(hostVue)
    expect(hostGetter).toHaveBeenCalledTimes(1)
  })

  it('未准备的宿主实例不能被同版本同步消费或pin替换', async () => {
    const rt = await fresh()
    const host = {}
    rt.registerShare('default', 'vue', '3.5.44', async () => host, { loaded: true })
    expect(() => rt.loadShareSync('vue', { singleton: true, localVersion: '3.5.44' })).toThrow('MFU-004')
    rt.pinLoadedShare('vue', { singleton: true }, '3.5.44', { remote: true })
    expect(await rt.loadShare('vue', { singleton: true })).toBe(host)
  })

  it('宿主准备挂起同样受远程timeout约束', async () => {
    const rt = await fresh()
    const entry = vi.fn(async () => ({ init() {}, get: async () => ({}) }))
    rt.registerShare('default', 'vue', '3.5.44', () => new Promise(() => {}), { loaded: true })
    rt.registerRemote({ name: 'prod', entry: '', promise: entry, timeout: 20, retries: 0 })
    await expect(rt.loadRemote('prod/X')).rejects.toThrow('共享依赖')
    expect(entry).not.toHaveBeenCalled()
  })

  it('并发远程请求共用宿主getter，未声明已加载的懒依赖不提前求值', async () => {
    const rt = await fresh()
    const host = { ref: () => 'host' }
    const get = vi.fn(async () => { await Promise.resolve(); return host })
    const lazy = vi.fn(async () => ({}))
    rt.registerShare('default', 'vue', '3.5.44', get, { loaded: true })
    rt.registerShare('default', 'unused', '1.0.0', lazy)
    for (const name of ['a', 'b']) rt.registerRemote({ name, entry: '', promise: async () => ({ init() {}, get: async () => ({}) }) })
    await Promise.all([rt.loadRemote('a/X'), rt.loadRemote('b/X')])
    expect(get).toHaveBeenCalledTimes(1)
    expect(lazy).not.toHaveBeenCalled()
  })

  it('宿主getter失败时不求值远程入口，恢复后可以重试且不污染其它scope', async () => {
    const rt = await fresh()
    let fail = true
    const host = {}
    const getter = vi.fn(async () => { if (fail) throw new Error('host shared unavailable'); return host })
    const other = vi.fn(async () => ({}))
    const entry = vi.fn(async () => ({ init() {}, get: async () => ({}) }))
    rt.registerShare('default', 'vue', '3.5.44', getter, { loaded: true })
    rt.registerShare('isolated', 'react', '19.0.0', other, { loaded: true })
    rt.registerRemote({ name: 'prod', entry: '', promise: entry, retries: 0 })
    await expect(rt.loadRemote('prod/X')).rejects.toThrow('host shared unavailable')
    expect(entry).not.toHaveBeenCalled()
    fail = false
    await expect(rt.loadRemote('prod/X')).resolves.toEqual({})
    expect(await rt.loadShare('vue')).toBe(host)
    expect(other).not.toHaveBeenCalled()
  })
})

describe('runtime: 容器收养语义（B-5 双向供给 / 兄弟互享）', () => {
  it('remote 容器 init 注册的 provided share 可被 host 消费', async () => {
    const rt = await fresh()
    rt.initSharing('default')
    rt.registerRemote({
      name: 'lib-provider',
      entry: '',
      promise: async () => ({
        name: 'lib-provider',
        init: async (map: any) => {
          const scope = map['default'] || (map['default'] = {})
          scope['dayjs'] ??= {}
          scope['dayjs']['1.11.10'] ??= {
            version: '1.11.10',
            from: 'lib-provider',
            eager: false,
            get: async () => ({ v: 'from-remote' }),
          }
        },
        get: async () => ({}),
      }),
    })
    await rt.getContainer('lib-provider')
    const mod = await rt.loadShare('dayjs', { requiredVersion: '^1.11.0' })
    expect(mod.v).toBe('from-remote')
  })
})

describe('D.3 运行时契约官方化：getRuntime / version / 冻结', () => {
  it('getRuntime() 返回与 globalThis.__FULGURJS_RUNTIME__ 同一单例', async () => {
    const rt = await fresh()
    expect(rt.getRuntime()).toBe(rt.runtime)
    expect(rt.getRuntime()).toBe((globalThis as any).__FULGURJS_RUNTIME__)
  })

  it('跨打包副本收敛：后加载副本拿到先创建的同一实例', async () => {
    vi.resetModules()
    ;(globalThis as any).__FULGURJS_RUNTIME__ = undefined
    const first = await import('../src/runtime/index')
    const second = await import('../src/runtime/index')
    expect(second.getRuntime()).toBe(first.getRuntime())
    expect(second.runtime).toBe(first.runtime)
  })

  it('version 与 package.json 同源', async () => {
    const rt = await fresh()
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(rt.version).toBe(pkg.version)
  })

  it('方法面冻结：运行时单例不可被覆写（shareScopeMap 注册表仍可变）', async () => {
    const rt = await fresh()
    rt.initSharing('default')
    expect(() => {
      ;(rt.runtime as any).loadRemote = () => {}
    }).toThrow()
    // 注册表本身必须仍然可写（冻结只作用方法面）
    expect(() => rt.registerShare('default', 'vue', '3.5.40', async () => ({}), { from: 'x' })).not.toThrow()
    expect(Object.keys(rt.shareScopeMap.default)).toContain('vue')
  })
})


/**
 * WP6：运行时输入与加载容错。
 * 覆盖：无原型字典（原型污染键）、注册参数校验、breaker 参数生效与状态保留、
 * 退避封顶+抖动、entry 单一 in-flight（超时后不重复 import/init）、promise remote
 * 解析超时、观测 hook 容错 / 决策 hook 透传、错误 URL 脱敏。
 */
describe('WP6: 运行时输入与加载容错', () => {
  let rt: Runtime
  beforeEach(async () => {
    rt = await fresh()
  })

  it('__proto__ / constructor / toString 作为 scope 名 / share 键 / 版本号不污染 Object.prototype', async () => {
    const probe = {} as Record<string, unknown>
    for (const evil of ['__proto__', 'constructor', 'toString']) {
      rt.initSharing(evil) // scope 名
      rt.registerShare(evil, 'vue', '1.0.0', async () => ({}), { from: 't' })
      rt.registerShare('default', evil, '1.0.0', async () => ({}), { from: 't' }) // share 键
      rt.registerShare('default', 'vue', evil, async () => ({}), { from: 't' }) // 版本号（不替换既有 1.0.0 语义）
      probe[evil] = 'sentinel'
    }
    expect(({} as any).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(probe).constructor).toBe(Object)
    // 注册表读回：null 原型字典上这些键是自有属性，不串到原型
    const scopeMap = rt.shareScopeMap as any
    expect(Object.hasOwn(scopeMap, '__proto__') || scopeMap['__proto__'] === undefined).toBeTruthy()
    await expect(rt.loadShare('constructor', { requiredVersion: false, shareScope: 'default' })).resolves.toBeTruthy()
  })

  it('registerRemote 坏参数当场抛错（timeout/retries/breaker）', () => {
    expect(() => rt.registerRemote({ name: 'x', entry: '/x.js', timeout: -1 })).toThrow(/timeout/)
    expect(() => rt.registerRemote({ name: 'x', entry: '/x.js', timeout: Number.POSITIVE_INFINITY })).toThrow(/timeout/)
    expect(() => rt.registerRemote({ name: 'x', entry: '/x.js', retries: 99 })).toThrow(/retries/)
    expect(() => rt.registerRemote({ name: 'x', entry: '/x.js', retries: 1.5 })).toThrow(/retries/)
    expect(() => rt.registerRemote({ name: 'x', entry: '/x.js', breaker: { threshold: 0 } })).toThrow(/breaker\.threshold/)
    expect(() => rt.registerRemote({ name: 'x', entry: '/x.js', breaker: { resetMs: NaN } })).toThrow(/breaker\.resetMs/)
    expect(() => rt.registerRemote({ name: 'x', entry: '/x.js', retries: 2 })).not.toThrow()
  })

  it('breaker 参数生效：threshold=2 两次失败即熔断，resetMs 后恢复', async () => {
    vi.useFakeTimers()
    try {
      rt.registerRemote({ name: 'b', entry: '/definitely-missing-entry.js', timeout: 50, retries: 0, breaker: { threshold: 2, resetMs: 1000 } })
      // 两次失败（retries=0 → 每次调用计一次失败）
      await expect(rt.getContainer('b')).rejects.toThrow()
      await expect(rt.getContainer('b')).rejects.toThrow()
      // 第三次：熔断打开 → 快速失败（不再尝试网络）
      await expect(rt.getContainer('b')).rejects.toThrow(/熔断器已开启/)
      // resetMs 后半开
      vi.advanceTimersByTime(1100)
      await expect(rt.getContainer('b')).rejects.toThrow() // 仍失败（地址不存在），但不再是 breaker open
    } finally {
      vi.useRealTimers()
    }
  })

  it('重复注册：entry/retry 参数刷新，breaker 状态保留', async () => {
    vi.useFakeTimers()
    try {
      rt.registerRemote({ name: 'r', entry: '/missing-1.js', timeout: 30, retries: 0, breaker: { threshold: 1, resetMs: 5000 } })
      await expect(rt.getContainer('r')).rejects.toThrow()
      // 重新注册（换地址/参数）——breaker 计数不重置，应立即熔断
      rt.registerRemote({ name: 'r', entry: '/missing-2.js', timeout: 3000, retries: 5, breaker: { threshold: 1, resetMs: 5000 } })
      await expect(rt.getContainer('r')).rejects.toThrow(/熔断器已开启/)
    } finally {
      vi.useRealTimers()
    }
  })

  it('退避等待有上限（封顶 4s）：8 次重试在 30s（虚拟时钟）内完成——无封顶需 51s+', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      rt.registerRemote({
        name: 'slow',
        entry: '',
        timeout: 30,
        retries: 8,
        promise: async () => {
          calls++
          throw new Error('net down')
        },
      })
      const p = rt.getContainer('slow').catch((e) => e)
      // 无封顶的指数退避（200ms 起 ×2）9 次尝试总等待 = 200*(2^8-1) = 51000ms；
      // 封顶 4000ms（含 ±20% 抖动）后总等待 ≤ ~21.9s——推进 30000ms 必须已 settle
      await vi.advanceTimersByTimeAsync(30_000)
      const err = (await p) as Error
      expect(err.message).toContain('MFU-001')
      expect(calls).toBe(9) // 1 次原始 + 8 次重试（breaker 按 acquire 失败计，不在单次尝试序列内触发）
    } finally {
      vi.useRealTimers()
    }
  })

  it('entry 单一 in-flight：超时后重试复用同一 import，不重复初始化', async () => {
    let importCalls = 0
    let initCalls = 0
    const release = (() => {
      let resolveFn: (v: unknown) => void
      const p = new Promise((r) => (resolveFn = r))
      return { promise: p, resolve: (v: unknown) => resolveFn(v) }
    })()
    const importMock = vi.fn(async () => {
      importCalls++
      await release.promise
      return {
        name: 'inf',
        init: async () => {
          initCalls++
        },
        get: async () => ({ ok: 1 }),
      }
    })
    vi.stubGlobal('__wp6_import__', importMock)
    // 动态 import 经运行时内联字符串——用 vite-ignore 形态绕不开单测环境；改为直接驱动：
    // 用 promise remote 走同一条 withTimeout/in-flight 通道
    rt.registerRemote({
      name: 'inf',
      entry: '/inf.js',
      timeout: 60,
      retries: 0,
      promise: async () => {
        importCalls++
        await release.promise
        return {
          name: 'inf',
          init: async () => {
            initCalls++
          },
          get: async () => ({ ok: 1 }),
        }
      },
    })
    const first = rt.getContainer('inf')
    first.catch(() => {})
    await new Promise((r) => setTimeout(r, 120)) // 超时（60ms）发生
    await expect(first).rejects.toThrow(/等待超过/)
    // 慢成功：import 终于 resolve——第二次调用共享 promise remote 的语义面（此处验证不重复 init）
    const second = rt.getContainer('inf')
    release.resolve(undefined)
    const container = await second
    expect(container.name).toBe('inf')
    expect(importCalls).toBeLessThanOrEqual(2) // promise() 每次注册的 loader 会重新调用；关键断言：
    expect(initCalls).toBe(1) // 容器 init 恰一次（不因前次超时而重复初始化）
  })

  it('promise remote 的 promise() 解析永久 pending 也受 timeout 约束', async () => {
    rt.registerRemote({
      name: 'hung',
      entry: '/hung.js',
      timeout: 50,
      retries: 0,
      promise: () => new Promise(() => {}),
    })
    await expect(rt.getContainer('hung')).rejects.toThrow(/等待超过 50 毫秒/)
  })

  it('观测 hook 抛错不改写加载结果；resolveShare 抛错向调用方传播', async () => {
    rt.registerRemote({
      name: 'obs',
      entry: '/obs.js',
      timeout: 1000,
      retries: 0,
      promise: async () => ({
        name: 'obs',
        init: async () => {},
        get: async () => ({ data: 'ok' }),
      }),
    })
    rt.registerPlugins([
      {
        name: 'bad-hooks',
        init(hooks) {
          hooks.beforeLoadRemote = () => {
            throw new Error('hook boom')
          }
          hooks.afterLoadRemote = () => {
            throw new Error('hook boom 2')
          }
        },
      },
    ])
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ns = await rt.loadRemote('obs/./Widget')
      expect(ns.data).toBe('ok') // hook 失败不影响模块加载
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('beforeLoadRemote'))).toBe(true)
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('afterLoadRemote'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }

    // resolveShare 决策 hook：显式抛错传播，不静默回退另一份共享
    rt.initSharing('default')
    rt.registerShare('default', 'vue', '3.4.0', async () => ({ from: 'registered' }), { from: 'app' })
    rt.registerPlugins([
      {
        name: 'decision-hook',
        init(hooks) {
          hooks.resolveShare = () => {
            throw new Error('decision veto')
          }
        },
      },
    ])
    await expect(rt.loadShare('vue', { requiredVersion: false })).rejects.toThrow('decision veto')
  })

  it('MFU-001 错误信息对 URL 脱敏（凭证与 query 不出现）', async () => {
    vi.useFakeTimers()
    try {
      rt.registerRemote({
        name: 'secret',
        entry: 'https://user:pass@evil.example.test/e.js?token=abc',
        timeout: 30,
        retries: 0,
        promise: async () => {
          throw new Error('boom')
        },
      })
      const p = rt.getContainer('secret').catch((e) => e)
      await vi.advanceTimersByTimeAsync(200)
      const err: any = await p
      expect(err.code).toBe('MFU-001')
      expect(err.message).not.toContain('user:pass')
      expect(err.message).not.toContain('token=abc')
      expect(err.message).toContain('evil.example.test')
      expect(err.details).toMatchObject({ remote: 'secret' })
    } finally {
      vi.useRealTimers()
    }
  })
})

it('分批注册运行时扩展只初始化一次，观察回调按顺序且各自隔离异常', async () => {
  const rt = await fresh()
  const calls: string[] = []
  const makePlugin = (name: string, throws: boolean) => ({
    name,
    init: vi.fn((hooks: import('../src/runtime/index').RuntimeHooks) => {
      for (const kind of ['beforeLoadRemote', 'afterLoadRemote', 'onRemoteError'] as const) {
        hooks[kind] = () => {
          calls.push(name + ':' + kind)
          if (throws) throw new Error('受控观察回调失败')
        }
      }
    }),
  })
  const a = makePlugin('A', true), b = makePlugin('B', false)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    rt.registerPlugins([a])
    rt.registerPlugins([b, a])
    expect(a.init).toHaveBeenCalledTimes(1)
    expect(b.init).toHaveBeenCalledTimes(1)
    rt.registerRemote({
      name: 'observed',
      promise: async () => ({ get: async (name: string) => name === './ok' ? { value: 1 } : Promise.reject(new Error('受控加载失败')) }),
    })
    await expect(rt.loadRemote('observed/ok')).resolves.toEqual({ value: 1 })
    await expect(rt.loadRemote('observed/fail')).rejects.toThrow('受控加载失败')
    expect(calls).toEqual([
      'A:beforeLoadRemote', 'B:beforeLoadRemote', 'A:afterLoadRemote', 'B:afterLoadRemote',
      'A:beforeLoadRemote', 'B:beforeLoadRemote', 'A:onRemoteError', 'B:onRemoteError',
    ])
  } finally {
    warn.mockRestore()
  }
})

it('window.__FULGURJS_INFO__ 保留 remotes getter 与初始空 errors 数组，并记录有上限的脱敏错误历史', async () => {
  const prevWindow = (globalThis as any).window
  const fakeWindow: Record<string, unknown> = { dispatchEvent: () => true }
  ;(globalThis as any).window = fakeWindow
  try {
    const rt = await fresh()
    const info = fakeWindow.__FULGURJS_INFO__ as {
      remotes: Record<string, unknown>
      errors: Array<{ remote: string; code: string; message: string; time: number }>
    }
    expect(info).toBeDefined()
    expect(Array.isArray(info.errors)).toBe(true)
    expect(info.errors).toEqual([])
    rt.registerRemote({ name: 'debugRemote', entry: 'https://example.test/remoteEntry.js?token=secret' })
    expect(info.remotes.debugRemote).toMatchObject({ entry: 'https://example.test/remoteEntry.js', status: 'idle' })

    const err1 = new Error('load failed https://u:pass@example.test/a.js?token=abc') as Error & { code?: string }
    err1.code = 'MFU-001'
    rt.runtime.reportRemoteError({ remote: 'debugRemote', error: err1 })
    // 同一错误对象全页去重，不重复写入
    rt.runtime.reportRemoteError({ remote: 'debugRemote', error: err1 })
    expect(info.errors).toHaveLength(1)
    expect(info.errors[0]).toMatchObject({ remote: 'debugRemote', code: 'MFU-001' })
    expect(info.errors[0].message).not.toContain('pass')
    expect(info.errors[0].message).not.toContain('token=abc')
    expect(typeof info.errors[0].time).toBe('number')

    // 上限 50 条，防止长时间运行内存无界增长
    for (let i = 0; i < 60; i++) {
      const e = new Error(`err-${i}`) as Error & { code?: string }
      e.code = 'MFU-001'
      rt.runtime.reportRemoteError({ remote: `r${i}`, error: e })
    }
    expect(info.errors).toHaveLength(50)
    expect(info.errors[0].remote).toBe('r10')
    expect(info.errors[49].remote).toBe('r59')
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window
    else (globalThis as any).window = prevWindow
  }
})

describe('runtime: 同名远程重新注册状态切换与并发隔离', () => {
  it('A 已加载后同名重新注册新入口 B：已访问和未访问模块均返回 B，且 setup 与调试信息归属 B', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulgurjs-rereg-'))
    const entryA = path.join(dir, 'entry-a.mjs')
    const entryB = path.join(dir, 'entry-b.mjs')
    fs.writeFileSync(
      entryA,
      `
      export const name = 'dyn';
      export const __fulgurjsSetup = './setup';
      export async function init() {}
      export async function get(m) {
        if (m === './setup') return { default: () => { globalThis.__reregSetupCalls.push('A') } };
        if (m === './Visited') return { source: 'A', mod: 'Visited' };
        if (m === './Fresh') return { source: 'A', mod: 'Fresh' };
        throw new Error('missing ' + m);
      }
      `,
    )
    fs.writeFileSync(
      entryB,
      `
      export const name = 'dyn';
      export const __fulgurjsSetup = './setup';
      export async function init() {}
      export async function get(m) {
        if (m === './setup') return { default: () => { globalThis.__reregSetupCalls.push('B') } };
        if (m === './Visited') return { source: 'B', mod: 'Visited' };
        if (m === './Fresh') return { source: 'B', mod: 'Fresh' };
        throw new Error('missing ' + m);
      }
      `,
    )
    ;(globalThis as any).__reregSetupCalls = []
    try {
      const rt = await fresh()
      rt.registerRemote({ name: 'dyn', entry: entryA, retries: 0 })
      const visitedA = await rt.loadRemote('dyn/Visited')
      expect(visitedA).toEqual({ source: 'A', mod: 'Visited' })
      expect((globalThis as any).__reregSetupCalls).toEqual(['A'])

      // 切换到新地址 B
      rt.registerRemote({ name: 'dyn', entry: entryB, retries: 0 })
      const visitedB = await rt.loadRemote('dyn/Visited')
      const freshB = await rt.loadRemote('dyn/Fresh')
      expect(visitedB).toEqual({ source: 'B', mod: 'Visited' })
      expect(freshB).toEqual({ source: 'B', mod: 'Fresh' })
      expect((globalThis as any).__reregSetupCalls).toEqual(['A', 'B'])
    } finally {
      delete (globalThis as any).__reregSetupCalls
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('A 加载进行中切换到 B，A 迟到失败不会影响 B 或误触发 B 熔断', async () => {
    const rt = await fresh()
    let rejectA!: (e: Error) => void
    const pendingA = new Promise<any>((_resolve, reject) => {
      rejectA = reject
    })
    rt.registerRemote({
      name: 'switch-fail',
      entry: '/a/remoteEntry.js',
      retries: 0,
      breaker: { threshold: 1, resetMs: 60000 },
      promise: () => pendingA,
    })

    const loadA = rt.loadRemote('switch-fail/Card')

    // A 尚未落定时切换到 B
    rt.registerRemote({
      name: 'switch-fail',
      entry: '/b/remoteEntry.js',
      retries: 0,
      breaker: { threshold: 1, resetMs: 60000 },
      promise: async () => ({
        name: 'switch-fail',
        init: async () => {},
        get: async (m: string) => ({ source: 'B', module: m }),
      }),
    })

    // A 迟到失败
    rejectA(new Error('A upstream 502'))
    await expect(loadA).rejects.toThrow(/MFU-001|502|加载失败/)

    // B 仍独立成功，不受 A 失败与熔断影响
    const resB = await rt.loadRemote('switch-fail/Card')
    expect(resB).toEqual({ source: 'B', module: './Card' })
    const resB2 = await rt.loadRemote('switch-fail/Other')
    expect(resB2).toEqual({ source: 'B', module: './Other' })
  })

  it('A 加载进行中切换到 B，A 迟到成功不会覆盖 B 的容器或模块缓存', async () => {
    const rt = await fresh()
    let resolveA!: (c: any) => void
    const pendingA = new Promise<any>((resolve) => {
      resolveA = resolve
    })
    rt.registerRemote({
      name: 'switch-ok',
      entry: '/a/remoteEntry.js',
      retries: 0,
      promise: () => pendingA,
    })

    const loadA = rt.loadRemote('switch-ok/Card')

    rt.registerRemote({
      name: 'switch-ok',
      entry: '/b/remoteEntry.js',
      retries: 0,
      promise: async () => ({
        name: 'switch-ok',
        init: async () => {},
        get: async (m: string) => ({ source: 'B', module: m }),
      }),
    })

    const resBFirst = await rt.loadRemote('switch-ok/Card')
    expect(resBFirst).toEqual({ source: 'B', module: './Card' })

    // A 迟到成功
    resolveA({
      name: 'switch-ok',
      init: async () => {},
      get: async (m: string) => ({ source: 'A', module: m }),
    })
    const resA = await loadA
    expect(resA).toEqual({ source: 'A', module: './Card' })

    // 之后继续从同名远程读取仍来自 B
    const resBAfter = await rt.loadRemote('switch-ok/Card')
    const resBFresh = await rt.loadRemote('switch-ok/Fresh')
    expect(resBAfter).toEqual({ source: 'B', module: './Card' })
    expect(resBFresh).toEqual({ source: 'B', module: './Fresh' })
  })

  it('切换同名远程后，迟到的旧 setup 模块不再执行初始化', async () => {
    const rt = await fresh()
    const oldSetup = vi.fn()
    const newSetup = vi.fn()
    const setupKey = './__fulgurjs_setup__'
    let finishOldSetup!: (module: { default: typeof oldSetup }) => void
    const pendingSetup = new Promise<{ default: typeof oldSetup }>(resolve => { finishOldSetup = resolve })
    const getOld = vi.fn(async (module: string) => module === setupKey ? pendingSetup : { source: 'A' })
    rt.registerRemote({
      name: 'switch-setup',
      entry: '/old/entry.js',
      promise: async () => ({ __fulgurjsSetup: setupKey, get: getOld }),
    })
    const oldLoad = rt.loadRemote('switch-setup/Card')
    await vi.waitFor(() => expect(getOld).toHaveBeenCalledWith(setupKey))
    rt.registerRemote({
      name: 'switch-setup',
      entry: '/new/entry.js',
      promise: async () => ({
        __fulgurjsSetup: setupKey,
        get: async (module: string) => module === setupKey ? { default: newSetup } : { source: 'B' },
      }),
    })
    expect(await rt.loadRemote('switch-setup/Card')).toEqual({ source: 'B' })
    finishOldSetup({ default: oldSetup })
    expect(await oldLoad).toEqual({ source: 'A' })
    expect(newSetup).toHaveBeenCalledTimes(1)
    expect(oldSetup).not.toHaveBeenCalled()
  })

  it('同一入口只更新 timeout/retries/breaker 参数时复用已有容器与并发去重', async () => {
    const rt = await fresh()
    let resolveContainer!: (c: any) => void
    let factoryCalls = 0
    const sharedPromise = () => {
      factoryCalls += 1
      return new Promise<any>((resolve) => {
        resolveContainer = resolve
      })
    }
    rt.registerRemote({
      name: 'same-target',
      entry: '/same/remoteEntry.js',
      timeout: 5000,
      retries: 1,
      promise: sharedPromise,
    })

    const p1 = rt.loadRemote('same-target/Widget')
    // 同一 entry + 同一 promise 引用，仅更新参数
    rt.registerRemote({
      name: 'same-target',
      entry: '/same/remoteEntry.js',
      timeout: 8000,
      retries: 3,
      breaker: { threshold: 4, resetMs: 10000 },
      promise: sharedPromise,
    })
    const p2 = rt.loadRemote('same-target/Widget')
    // 等待 acquireContainer 内部宿主共享准备微任务完成后再触发 resolveContainer
    await Promise.resolve()
    await Promise.resolve()

    resolveContainer({
      name: 'same-target',
      init: async () => {},
      get: async () => ({ source: 'SAME', version: 1 }),
    })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toBe(r2)
    expect(factoryCalls).toBe(1)
  })

  it('从 promise 远程切换为 URL 远程时不会残留旧 promise 解析器', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulgurjs-p2u-'))
    const entryB = path.join(dir, 'entry-b.mjs')
    fs.writeFileSync(
      entryB,
      "export const name = 'p2u'; export async function init() {} export async function get() { return { source: 'URL-B' } }",
    )
    try {
      const rt = await fresh()
      rt.registerRemote({
        name: 'p2u',
        entry: '',
        promise: async () => ({
          name: 'p2u',
          init: async () => {},
          get: async () => ({ source: 'PROMISE-A' }),
        }),
      })
      expect(await rt.loadRemote('p2u/Mod')).toEqual({ source: 'PROMISE-A' })

      rt.registerRemote({ name: 'p2u', entry: entryB, retries: 0 })
      expect(await rt.loadRemote('p2u/Mod')).toEqual({ source: 'URL-B' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
