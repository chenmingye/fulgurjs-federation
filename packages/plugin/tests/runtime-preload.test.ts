import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('runtime: loadRemote exposes manifest CSS before resolving the module', () => {
  it('resolves a root-relative manifest and waits for only the requested expose stylesheet', async () => {
    vi.resetModules()
    ;(globalThis as any).__FULGURJS_RUNTIME__ = undefined

    const links: Array<{
      rel: string
      href: string
      sheet: object | null
      listeners: Map<string, () => void>
      addEventListener: (type: string, listener: () => void) => void
      removeEventListener: (type: string, listener: () => void) => void
    }> = []
    const document = {
      baseURI: 'https://host.example.test/main/',
      getElementsByTagName: () => links,
      createElement() {
        const listeners = new Map<string, () => void>()
        return {
          rel: '',
          href: '',
          sheet: null,
          listeners,
          addEventListener(type: string, listener: () => void) {
            listeners.set(type, listener)
          },
          removeEventListener(type: string, listener: () => void) {
            if (listeners.get(type) === listener) listeners.delete(type)
          },
        }
      },
      head: {
        appendChild(link: (typeof links)[number]) {
          links.push(link)
          if (link.rel === 'stylesheet') {
            queueMicrotask(() => {
              link.sheet = {}
              link.listeners.get('load')?.()
            })
          }
          return link
        },
      },
    }
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        exposes: {
          './federatedBoot': { file: 'assets/boot.js', css: ['assets/global.css'] },
          './Other': { file: 'assets/other.js', css: ['assets/other.css'] },
        },
      }),
    }))
    vi.stubGlobal('document', document)
    vi.stubGlobal('fetch', fetchMock)

    const { registerRemote, loadRemote } = await import('../src/runtime/index')
    registerRemote({
      name: 'styled',
      entry: '/lowcode/fulgurjs-remoteEntry.js',
      manifestUrl: '/lowcode/fulgurjs-manifest.json',
      promise: async () => ({
        name: 'styled',
        init: async () => {},
        get: async (module: string) => {
          expect(module).toBe('./federatedBoot')
          return { default: 'loaded' }
        },
      }),
    })

    const namespace = await loadRemote('styled/federatedBoot')

    expect(namespace.default).toBe('loaded')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(links.map((link) => link.href)).toContain('https://host.example.test/lowcode/assets/global.css')
    expect(
      links.find((link) => link.href === 'https://host.example.test/lowcode/assets/global.css')?.sheet,
    ).toBeTruthy()
    expect(links.map((link) => link.href)).not.toContain('https://host.example.test/lowcode/assets/other.css')
  })
})

describe('runtime: preloadRemote manifest 契约（WP4/WP6 对齐）', () => {
  /** 与 runtime-preload 首个用例同款的最小 DOM/fetch 环境 */
  function setupEnv(manifestJson: () => unknown) {
    vi.resetModules()
    ;(globalThis as any).__FULGURJS_RUNTIME__ = undefined
    const links: Array<{ rel: string; href: string; sheet: object | null }> = []
    const document = {
      baseURI: 'https://host.example.test/main/',
      getElementsByTagName: () => links,
      createElement() {
        return { rel: '', href: '', sheet: null }
      },
      head: {
        appendChild(link: (typeof links)[number]) {
          links.push(link)
          return link
        },
      },
    }
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => manifestJson() }))
    vi.stubGlobal('document', document)
    vi.stubGlobal('fetch', fetchMock)
    return { links, fetchMock }
  }

  it.each([true, false])('切换同名远程后旧清单迟到（成功=%s）不会插入资源或清除新快照', async (oldSuccess) => {
    const { links, fetchMock } = setupEnv(() => ({ exposes: { './New': { file: 'assets/new.js' } } }))
    let finishOld!: (result: { ok: boolean; json: () => Promise<unknown> }) => void
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    const manifestUrl = '/shared/manifest.json'
    registerRemote({ name: 'remote', entry: '/old/entry.js', manifestUrl })
    const oldLoad = preloadRemote('remote')
    registerRemote({ name: 'remote', entry: '/new/entry.js', manifestUrl })
    await preloadRemote('remote')
    finishOld({ ok: oldSuccess, json: async () => ({ exposes: { './Old': { file: 'assets/old.js' } } }) })
    await oldLoad
    await preloadRemote('remote')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(links.map(link => link.href)).toEqual(['/new/entry.js', 'https://host.example.test/new/assets/new.js'])
  })

  it('entry 为目录形态（/remote-a，根相对配置）时资产相对 entry 目录解析', async () => {
    const { links } = setupEnv(() => ({
      schemaVersion: 1,
      exposes: { './Boot': { file: 'assets/boot.js', css: ['assets/boot.css'] } },
    }))
    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    registerRemote({ name: 'dir-entry', entry: '/remote-a', manifestUrl: '/remote-a/fulgurjs-manifest.json' })
    await preloadRemote('dir-entry')
    const hrefs = links.map((l) => l.href)
    expect(hrefs).toContain('https://host.example.test/remote-a/assets/boot.js')
    expect(hrefs).toContain('https://host.example.test/remote-a/assets/boot.css')
    // 不得解析到站点根（修复前的缺陷形态）
    expect(hrefs).not.toContain('https://host.example.test/assets/boot.js')
  })

  it('manifest schemaVersion=2 拒绝消费：降级为仅预载 entry 并上报 MFU-007', async () => {
    const { links } = setupEnv(() => ({ schemaVersion: 2, exposes: { './Boot': { file: 'assets/boot.js' } } }))
    let reported: any
    const window = {
      dispatchEvent: (e: any) => {
        reported = e.detail
      },
    }
    vi.stubGlobal('window', window)
    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    registerRemote({ name: 'future', entry: '/remote-a/fulgurjs-remoteEntry.js', manifestUrl: '/remote-a/fulgurjs-manifest.json' })
    await preloadRemote('future')
    const hrefs = links.map((l) => l.href)
    // entry 本体按配置原样注入（根相对地址在页面同源下可直接请求）
    expect(hrefs).toContain('/remote-a/fulgurjs-remoteEntry.js')
    expect(hrefs).not.toContain('https://host.example.test/remote-a/assets/boot.js')
    expect(reported.error.code).toBe('MFU-007')
    expect(String(reported.error.message)).toContain('协议版本为 2')
  })

  it('manifest fetch 超时不再永久挂起（AbortSignal.timeout 语义）', async () => {
    vi.resetModules()
    ;(globalThis as any).__FULGURJS_RUNTIME__ = undefined
    const links: Array<{ rel: string; href: string; sheet: object | null }> = []
    vi.stubGlobal('document', {
      baseURI: 'https://host.example.test/',
      getElementsByTagName: () => links,
      createElement: () => ({ rel: '', href: '', sheet: null }),
      head: { appendChild: (l: (typeof links)[number]) => (links.push(l), l) },
    })
    const fetchMock = vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
      expect(init?.signal).toBeTruthy()
      return { ok: false }
    })
    vi.stubGlobal('fetch', fetchMock)
    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    registerRemote({ name: 'hung', entry: '/x/fulgurjs-remoteEntry.js', manifestUrl: '/x/fulgurjs-manifest.json' })
    await preloadRemote('hung')
    expect(links.map((l) => l.href)).toContain('/x/fulgurjs-remoteEntry.js')
  })
})

it.each(['?x=\\data', '?x="quoted"'])('样式 URL %s 按规范地址和用途去重', async (query) => {
  vi.resetModules()
  vi.stubGlobal('__FULGURJS_RUNTIME__', undefined)
  const { window } = new JSDOM('', { url: 'https://host.example.test/' })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  const asset = '/remote/page.css' + query
  const early = window.document.createElement('link')
  early.rel = 'modulepreload'
  early.href = asset
  window.document.head.appendChild(early)
  const errors = vi.fn()
  window.addEventListener('fulgurjs:error', errors)
  vi.stubGlobal('fetch', async () => ({
    ok: true, json: async () => ({ exposes: { './Page': { css: [asset] } } }),
  }))
  try {
    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    registerRemote({ name: 'remote', entry: '/remote/entry.js', manifestUrl: '/remote/manifest.json' })
    await preloadRemote('remote/Page', { mode: 'prefetch' })
    await preloadRemote('remote/Page', { mode: 'prefetch' })
    const styles = window.document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')
    expect(styles).toHaveLength(1)
    expect(styles[0].href).toBe(early.href)
    expect(errors).not.toHaveBeenCalled()
  } finally {
    window.close()
  }
})

describe('runtime: 远程 CSS 等待上限、失败清理与重试', () => {
  function setupControlledDom(
    onAppend: (link: any, index: number) => void,
  ) {
    vi.resetModules()
    ;(globalThis as any).__FULGURJS_RUNTIME__ = undefined

    const links: Array<any> = []
    const errors: Array<{ remote: string; error: any }> = []
    let appendCount = 0

    const makeLink = () => {
      const listeners = new Map<string, Set<() => void>>()
      const link: any = {
        rel: '',
        href: '',
        sheet: null,
        removed: false,
        listeners,
        addEventListener(type: string, listener: () => void) {
          let set = listeners.get(type)
          if (!set) listeners.set(type, (set = new Set()))
          set.add(listener)
        },
        removeEventListener(type: string, listener: () => void) {
          listeners.get(type)?.delete(listener)
        },
        dispatch(type: string) {
          for (const fn of [...(listeners.get(type) ?? [])]) {
            fn()
          }
        },
        remove() {
          link.removed = true
          const idx = links.indexOf(link)
          if (idx !== -1) links.splice(idx, 1)
        },
      }
      return link
    }

    const document = {
      baseURI: 'https://host.example.test/main/',
      getElementsByTagName: (tag: string) => (tag === 'link' ? [...links] : []),
      createElement: () => makeLink(),
      head: {
        appendChild(link: any) {
          links.push(link)
          appendCount += 1
          onAppend(link, appendCount)
          return link
        },
      },
    }
    const window = {
      dispatchEvent: (e: any) => {
        if (e?.type === 'fulgurjs:error') errors.push(e.detail)
      },
    }
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        schemaVersion: 1,
        exposes: {
          './Page': { file: 'assets/page.js', css: ['assets/page.css'] },
        },
      }),
    }))

    vi.stubGlobal('document', document)
    vi.stubGlobal('window', window)
    vi.stubGlobal('fetch', fetchMock)
    return { links, errors, makeLink, getAppendCount: () => appendCount }
  }

  it('CSS 请求无响应时按 remote.timeout 有界结束，上报 MFU-007 并清理节点与监听', async () => {
    const appended: any[] = []
    const { links, errors } = setupControlledDom((link) => {
      if (link.rel === 'stylesheet') appended.push(link)
    })

    const { registerRemote, loadRemote } = await import('../src/runtime/index')
    registerRemote({
      name: 'slow-css',
      entry: '/slow/fulgurjs-remoteEntry.js',
      manifestUrl: '/slow/fulgurjs-manifest.json',
      timeout: 30,
      promise: async () => ({
        name: 'slow-css',
        init: async () => {},
        get: async () => ({ default: 'ok' }),
      }),
    })

    const start = Date.now()
    const raced = await Promise.race([
      loadRemote('slow-css/Page').then((ns) => ({ kind: 'resolved' as const, ns })),
      new Promise<{ kind: 'hung' }>((r) => setTimeout(() => r({ kind: 'hung' }), 250)),
    ])
    const elapsed = Date.now() - start

    expect(raced.kind).toBe('resolved')
    expect(elapsed).toBeLessThan(200)
    expect(appended).toHaveLength(1)
    expect(appended[0].removed).toBe(true)
    expect(links.filter((l) => l.rel === 'stylesheet')).toHaveLength(0)
    expect(appended[0].listeners.get('load')?.size ?? 0).toBe(0)
    expect(appended[0].listeners.get('error')?.size ?? 0).toBe(0)
    expect(errors.some((e) => e.error?.code === 'MFU-007')).toBe(true)
  })

  it('CSS 首次 error 后清理失败节点，服务恢复后再次 loadRemote 真实重试并成功应用', async () => {
    const styleLinks: any[] = []
    let styleAttempt = 0
    const { links, errors } = setupControlledDom((link) => {
      if (link.rel === 'stylesheet') {
        styleLinks.push(link)
        styleAttempt += 1
        const attempt = styleAttempt
        queueMicrotask(() => {
          if (attempt === 1) {
            link.dispatch('error')
          } else {
            link.sheet = { cssRules: [] }
            link.dispatch('load')
          }
        })
      }
    })

    const { registerRemote, loadRemote } = await import('../src/runtime/index')
    registerRemote({
      name: 'retry-css',
      entry: '/retry/fulgurjs-remoteEntry.js',
      manifestUrl: '/retry/fulgurjs-manifest.json',
      timeout: 100,
      promise: async () => ({
        name: 'retry-css',
        init: async () => {},
        get: async () => ({ default: 'page-v1' }),
      }),
    })

    await loadRemote('retry-css/Page')
    expect(styleLinks).toHaveLength(1)
    expect(styleLinks[0].removed).toBe(true)
    expect(errors.filter((e) => e.error?.code === 'MFU-007')).toHaveLength(1)

    await loadRemote('retry-css/Page')
    expect(styleLinks).toHaveLength(2)
    expect(styleLinks[1].removed).toBe(false)
    expect(styleLinks[1].sheet).toBeTruthy()
    expect(links.filter((l) => l.rel === 'stylesheet')).toHaveLength(1)
    expect(errors.filter((e) => e.error?.code === 'MFU-007')).toHaveLength(1)
  })

  it('同一 CSS 并发请求去重，只创建一个 stylesheet link', async () => {
    const styleLinks: any[] = []
    setupControlledDom((link) => {
      if (link.rel === 'stylesheet') {
        styleLinks.push(link)
        setTimeout(() => {
          link.sheet = {}
          link.dispatch('load')
        }, 20)
      }
    })

    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    registerRemote({
      name: 'dedup-css',
      entry: '/dedup/fulgurjs-remoteEntry.js',
      manifestUrl: '/dedup/fulgurjs-manifest.json',
      timeout: 200,
    })

    await Promise.all([preloadRemote('dedup-css/Page'), preloadRemote('dedup-css/Page')])
    expect(styleLinks).toHaveLength(1)
  })

  it('超时后的迟到 load/error 事件不会影响重试后的新样式状态', async () => {
    const styleLinks: any[] = []
    const { links, errors } = setupControlledDom((link) => {
      if (link.rel === 'stylesheet') {
        styleLinks.push(link)
        if (styleLinks.length === 2) {
          queueMicrotask(() => {
            link.sheet = { ok: true }
            link.dispatch('load')
          })
        }
      }
    })

    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    registerRemote({
      name: 'late-css',
      entry: '/late/fulgurjs-remoteEntry.js',
      manifestUrl: '/late/fulgurjs-manifest.json',
      timeout: 25,
    })

    await preloadRemote('late-css/Page')
    expect(styleLinks).toHaveLength(1)
    expect(errors.filter((e) => e.error?.code === 'MFU-007')).toHaveLength(1)

    await preloadRemote('late-css/Page')
    expect(styleLinks).toHaveLength(2)
    expect(styleLinks[1].sheet).toBeTruthy()

    // 模拟旧 link 迟到触发 error 和 load
    styleLinks[0].dispatch('error')
    styleLinks[0].dispatch('load')

    expect(styleLinks[1].removed).toBe(false)
    expect(links.filter((l) => l.rel === 'stylesheet')).toHaveLength(1)
    expect(errors.filter((e) => e.error?.code === 'MFU-007')).toHaveLength(1)
  })

  it('保护宿主自行管理的 stylesheet link，不移除也不重复注入', async () => {
    const styleLinks: any[] = []
    const { links, makeLink } = setupControlledDom((link) => {
      if (link.rel === 'stylesheet') styleLinks.push(link)
    })

    const hostLink = makeLink()
    hostLink.rel = 'stylesheet'
    hostLink.href = 'https://host.example.test/host-css/assets/page.css'
    hostLink.sheet = null
    links.push(hostLink)

    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    registerRemote({
      name: 'host-managed',
      entry: '/host-css/fulgurjs-remoteEntry.js',
      manifestUrl: '/host-css/fulgurjs-manifest.json',
      timeout: 25,
    })

    await preloadRemote('host-managed/Page')
    expect(styleLinks).toHaveLength(0)
    expect(hostLink.removed).toBe(false)
    expect(links).toContain(hostLink)
  })

  it('prefetch 模式不阻塞调用方，超时清理后不阻挡后续 preload 重新加载样式', async () => {
    const styleLinks: any[] = []
    const { links, errors } = setupControlledDom((link) => {
      if (link.rel === 'stylesheet') {
        styleLinks.push(link)
        if (styleLinks.length === 2) {
          queueMicrotask(() => {
            link.sheet = { prefetchedRetry: true }
            link.dispatch('load')
          })
        }
      }
    })

    const { registerRemote, preloadRemote } = await import('../src/runtime/index')
    registerRemote({
      name: 'prefetch-css',
      entry: '/prefetch/fulgurjs-remoteEntry.js',
      manifestUrl: '/prefetch/fulgurjs-manifest.json',
      timeout: 25,
    })

    const t0 = Date.now()
    await preloadRemote('prefetch-css/Page', { mode: 'prefetch' })
    expect(Date.now() - t0).toBeLessThan(20)
    expect(styleLinks).toHaveLength(1)
    expect(styleLinks[0].fetchPriority).toBe('low')

    // 等待 prefetch 样式超时自动清理
    await new Promise((r) => setTimeout(r, 45))
    expect(styleLinks[0].removed).toBe(true)
    expect(errors.filter((e) => e.error?.code === 'MFU-007')).toHaveLength(1)

    // 后续 preload 真实重试并成功
    await preloadRemote('prefetch-css/Page', { mode: 'preload' })
    expect(styleLinks).toHaveLength(2)
    expect(styleLinks[1].sheet).toBeTruthy()
    expect(links.filter((l) => l.rel === 'stylesheet')).toHaveLength(1)
  })
})
