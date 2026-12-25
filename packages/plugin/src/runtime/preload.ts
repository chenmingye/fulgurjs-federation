/**
 * 远程预加载与 spec 解析：manifest 拉取、modulepreload / stylesheet 注入与样式加载等待。
 */
import { FgError, ErrorCodes, diagnosticMessage } from './errors'

export interface PreloadRemoteOptions {
  mode?: 'preload' | 'prefetch'
}

export interface PreloadRemoteTarget {
  name: string
  entry: string
  manifestUrl?: string
  timeout?: number
}

const DEFAULT_STYLE_TIMEOUT = 15000

export function normalizeModuleName(m: string): string {
  if (!m) return ''
  return m.startsWith('.') ? m : `./${m}`
}

export function parseSpec(spec: string): { remote: string; module: string } {
  const idx = spec.indexOf('/')
  if (idx === -1) return { remote: spec, module: '' }
  return { remote: spec.slice(0, idx), module: normalizeModuleName(spec.slice(idx + 1)) }
}

export function createPreloadRemote(
  remotes: Map<string, PreloadRemoteTarget>,
  emitError: (info: { remote: string; error: FgError }) => void,
) {
  const remoteManifests = new Map<string, Promise<any | undefined>>()
  const styleInflight = new Map<string, Promise<void>>()
  const styleLoaded = new Set<string>()
  const styleFails = new Map<string, number>()

  const preloadRemote = async function preloadRemote(
    spec: string,
    opts: PreloadRemoteOptions = {},
  ): Promise<void> {
    const { remote: name, module } = parseSpec(spec)
    const remote = remotes.get(name)
    if (!remote) {
      const err = new FgError(ErrorCodes.REMOTE_UNKNOWN, `未知远程应用 "${name}"。请先注册该远程应用。`, { remote: name })
      emitError({ remote: name, error: err })
      throw err
    }
    const mode = opts.mode ?? 'preload'
    const timeoutMs = remote.timeout ?? DEFAULT_STYLE_TIMEOUT
    const failPreload = (msg: string): void => {
      if (remotes.get(name) !== remote) return
      emitError({ remote: name, error: new FgError(ErrorCodes.PRELOAD_FAILED, msg, { remote: name }) })
    }
    const waitForStylesheet = (link: HTMLLinkElement, canonicalHref: string, reqHref: string): Promise<void> => {
      if (link.sheet) {
        styleLoaded.add(canonicalHref)
        return Promise.resolve()
      }
      const loaded = new Promise<void>((resolve) => {
        let done = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const settle = (errMsg?: string) => {
          if (done) return
          done = true
          clearTimeout(timer)
          link.removeEventListener('load', onLoad)
          link.removeEventListener('error', onError)
          if (styleInflight.get(canonicalHref) === loaded) styleInflight.delete(canonicalHref)
          if (errMsg) {
            styleFails.set(canonicalHref, (styleFails.get(canonicalHref) ?? 0) + 1)
            if (link.remove) link.remove()
            else link.parentNode?.removeChild(link)
            failPreload(errMsg)
          } else {
            styleLoaded.add(canonicalHref)
          }
          resolve()
        }
        const onLoad = () => settle()
        const onError = () => settle(`远程应用 "${name}" 的样式资源加载失败：${reqHref}。请检查文件是否存在以及跨域和缓存配置。`)
        link.addEventListener('load', onLoad, { once: true })
        link.addEventListener('error', onError, { once: true })
        if (link.sheet) return settle()
        timer = setTimeout(() => settle(`远程应用 "${name}" 的样式资源等待超过 ${timeoutMs} 毫秒：${reqHref}。`), timeoutMs)
      })
      styleInflight.set(canonicalHref, loaded)
      return loaded
    }
    const inject = (href: string, as: 'modulepreload' | 'style'): Promise<void> => {
      if (typeof document === 'undefined' || remotes.get(name) !== remote) return Promise.resolve()
      const rel = as === 'style' ? 'stylesheet' : 'modulepreload'
      const link = document.createElement('link')
      link.rel = rel
      link.href = href
      const canonicalHref = link.href
      if (as === 'style') {
        if (styleLoaded.has(canonicalHref)) return Promise.resolve()
        const inflight = styleInflight.get(canonicalHref)
        if (inflight) return mode === 'preload' ? inflight : Promise.resolve()
      }
      const existing = Array.from(document.getElementsByTagName('link')).find(
        (el) => el.rel === rel && el.href === canonicalHref,
      )
      if (existing) return Promise.resolve()
      if (as === 'style') {
        const fails = styleFails.get(canonicalHref) ?? 0
        if (fails > 0) link.href = `${href}${href.includes('?') ? '&' : '?'}fulgurjs_retry=${fails}`
      }
      if (mode === 'prefetch') {
        ;(link as any).fetchPriority = 'low'
      }
      const loaded = as === 'style' ? waitForStylesheet(link, canonicalHref, link.href) : Promise.resolve()
      document.head.appendChild(link)
      return as === 'style' && mode === 'preload' ? loaded : Promise.resolve()
    }

    const resolveAssetUrl = (asset: string) => {
      const pageUrl = typeof document !== 'undefined' ? document.baseURI : undefined
      const base = new URL(remote.entry, pageUrl || 'http://fulgurjs.invalid/')
      if (!base.pathname.endsWith('/') && !base.pathname.split('/').pop()!.includes('.')) {
        base.pathname += '/'
      }
      return new URL(asset, base).href
    }

    try {
      const manifestUrl = remote.manifestUrl
      if (manifestUrl) {
        let manifestPromise = remoteManifests.get(manifestUrl)
        if (!manifestPromise) {
          manifestPromise = fetch(manifestUrl, {
            cache: 'no-cache',
            signal: AbortSignal.timeout(8000),
          }).then((res) => (res.ok ? res.json() : undefined))
          remoteManifests.set(manifestUrl, manifestPromise)
          const forget = () => {
            // 同地址可能已由新目标发起读取，迟到的失败只能移除自己的快照。
            if (remoteManifests.get(manifestUrl) === manifestPromise) remoteManifests.delete(manifestUrl)
          }
          manifestPromise.then(
            (manifest) => { if (!manifest) forget() },
            forget,
          )
        }
        const manifest = await manifestPromise
        if (remotes.get(name) !== remote) return
        if (manifest) {
          const sv = (manifest as { schemaVersion?: unknown }).schemaVersion
          if (typeof sv === 'number' && (!Number.isInteger(sv) || sv > 1)) {
            failPreload(`远程应用 "${name}" 的 manifest 协议版本为 ${String(sv)}，当前仅支持版本 1。请统一宿主和远程的插件版本。`)
            await inject(remote.entry, 'modulepreload')
            return
          }
          await inject(remote.entry, 'modulepreload')
          const exposes = manifest.exposes
          const entries: Array<[string, any]> = Array.isArray(exposes)
            ? exposes
                .filter((item: any) => item && typeof item === 'object')
                .map((item: any) => [String(item.name ?? ''), item])
            : exposes && typeof exposes === 'object'
              ? Object.entries(exposes)
              : []
          const selected = module
            ? entries.filter(([key, item]) => normalizeModuleName(String(item?.name ?? key)) === module)
            : entries
          const cssLoads: Promise<void>[] = []
          for (const [, item] of selected) {
            if (typeof item?.file === 'string') {
              await inject(resolveAssetUrl(item.file), 'modulepreload')
            }
            if (Array.isArray(item?.css)) {
              for (const css of item.css) {
                if (typeof css !== 'string') continue
                const loading = inject(resolveAssetUrl(css), 'style')
                if (mode === 'preload') cssLoads.push(loading)
              }
            }
          }
          await Promise.all(cssLoads)
          return
        }
      }
      await inject(remote.entry, 'modulepreload')
    } catch (err) {
      failPreload(`远程应用 "${name}" 预加载失败。底层原因：${diagnosticMessage(err)}。请检查 manifest 和资源地址。`)
    }
  }

  return Object.assign(preloadRemote, {
    invalidateManifest(manifestUrl?: string) {
      if (manifestUrl) remoteManifests.delete(manifestUrl)
    },
  })
}
