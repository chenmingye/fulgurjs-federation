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
}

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
  const stylesheetLoads = new WeakMap<HTMLLinkElement, Promise<void>>()

  return async function preloadRemote(
    spec: string,
    opts: PreloadRemoteOptions = {},
  ): Promise<void> {
    const { remote: name, module } = parseSpec(spec)
    const remote = remotes.get(name)
    if (!remote) {
      throw new FgError(ErrorCodes.REMOTE_UNKNOWN, `未知远程应用 "${name}"。请先注册该远程应用。`, { remote: name })
    }
    const mode = opts.mode ?? 'preload'
    const failPreload = (msg: string): void => {
      emitError({ remote: name, error: new FgError(ErrorCodes.PRELOAD_FAILED, msg, { remote: name }) })
    }
    const waitForStylesheet = (link: HTMLLinkElement, href: string): Promise<void> => {
      if (link.sheet) return Promise.resolve()
      const pending = stylesheetLoads.get(link)
      if (pending) return pending
      const loaded = new Promise<void>((resolve) => {
        const finish = () => {
          link.removeEventListener('load', finish)
          link.removeEventListener('error', failed)
          resolve()
        }
        const failed = () => {
          failPreload(`远程应用 "${name}" 的样式资源加载失败：${href}。请检查文件是否存在以及跨域和缓存配置。`)
          finish()
        }
        link.addEventListener('load', finish, { once: true })
        link.addEventListener('error', failed, { once: true })
        if (link.sheet) finish()
      })
      stylesheetLoads.set(link, loaded)
      return loaded
    }
    const inject = (href: string, as: 'modulepreload' | 'style'): Promise<void> => {
      if (typeof document === 'undefined') return Promise.resolve()
      const rel = as === 'style' ? 'stylesheet' : 'modulepreload'
      const link = document.createElement('link')
      link.rel = rel
      link.href = href
      const existing = Array.from(document.getElementsByTagName('link')).find(
        (el) => el.rel === rel && el.href === link.href,
      )
      if (existing) {
        return as === 'style' && mode === 'preload'
          ? (stylesheetLoads.get(existing) ?? Promise.resolve())
          : Promise.resolve()
      }
      if (mode === 'prefetch') {
        ;(link as any).fetchPriority = 'low'
      }
      const loaded = as === 'style' ? waitForStylesheet(link, href) : Promise.resolve()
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
      if (remote.manifestUrl) {
        let manifestPromise = remoteManifests.get(remote.manifestUrl)
        if (!manifestPromise) {
          manifestPromise = fetch(remote.manifestUrl, {
            cache: 'no-cache',
            signal: AbortSignal.timeout(8000),
          }).then((res) => (res.ok ? res.json() : undefined))
          remoteManifests.set(remote.manifestUrl, manifestPromise)
          manifestPromise.then(
            (manifest) => {
              if (!manifest) remoteManifests.delete(remote.manifestUrl!)
            },
            () => remoteManifests.delete(remote.manifestUrl!),
          )
        }
        const manifest = await manifestPromise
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
}
