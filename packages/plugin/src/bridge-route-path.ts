/**
 * 通用桥接路由路径解析工具（框架无关，可 Tree Shaking）。
 *
 * 解决宿主浏览器路径（如 /main/lowcode/form/123）、子应用独立部署路径（/lowcode/form/123）
 * 与子应用内部路由（/form/123）之间的安全换算：
 * - 按路径段最长前缀优先匹配，绝不误裁相似前缀（如 /lowcode 不会裁 /lowcode-v2）；
 * - 最多剥离一次，避免业务路径恰好包含同名片段时被重复裁剪；
 * - 完整保留合法 query（含中文编码、重复键）与合法 hash；
 * - 支持带域名的历史地址（受 allowedOrigins 校验，外部域名不误裁）。
 */

export interface ResolveBridgeRoutePathOptions {
  /** 需剥离的宿主/独立部署前缀列表（自动按路径段数与长度降序匹配，如 ['/main/lowcode', '/lowcode']） */
  prefixes?: readonly string[]
  /** 输入为完整 http(s) URL 时允许剥离前缀的来源列表；默认取当前 location.origin（支持 '*' 显式放行） */
  allowedOrigins?: readonly string[]
  /** 是否移除非根路径尾部斜杠（默认 false，保留原样） */
  stripTrailingSlash?: boolean
}

export interface ResolvedBridgeRoutePath {
  /** 是否命中任意前缀 */
  matched: boolean
  /** 命中的规范化前缀；未命中时为 null */
  matchedPrefix: string | null
  /** 输入是否为不被 allowedOrigins 覆盖的外部域名 URL */
  external: boolean
  /** 换算后的子应用内部 pathname（始终以 / 开头） */
  pathname: string
  /** 原始 query（'' 或以 ? 开头，保留编码与重复键） */
  search: string
  /** 原始 hash（'' 或以 # 开头） */
  hash: string
  /** 组合后的内部完整路径 pathname + search + hash */
  fullPath: string
}

function normalizePrefix(prefix: string): string | null {
  const trimmed = prefix.trim()
  if (!trimmed || /^\/+$/.test(trimmed)) return null
  const withLead = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withLead.endsWith('/') ? withLead.slice(0, -1) : withLead
}

function segmentMatch(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + '/')
}

/**
 * 将宿主地址、独立部署地址或历史完整 URL 规范换算为子应用内部路径。
 */
export function resolveBridgeRoutePath(
  input: string,
  options: ResolveBridgeRoutePathOptions = {},
): ResolvedBridgeRoutePath {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) {
    return { matched: false, matchedPrefix: null, external: false, pathname: '/', search: '', hash: '', fullPath: '/' }
  }

  let pathname: string
  let search: string
  let hash: string
  let external = false

  if (/^(?:https?:)?\/\//i.test(raw)) {
    let parsed: URL
    try {
      const protocol = typeof location !== 'undefined' && location.protocol && location.protocol !== 'about:' ? location.protocol : 'http:'
      parsed = new URL(raw.startsWith('//') ? `${protocol}${raw}` : raw)
    } catch {
      return { matched: false, matchedPrefix: null, external: true, pathname: '/', search: '', hash: '', fullPath: '/' }
    }
    const allowed = options.allowedOrigins
    const currentOrigin = typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : undefined
    const isAllowed = allowed
      ? allowed.includes('*') || allowed.includes(parsed.origin)
      : currentOrigin !== undefined && parsed.origin === currentOrigin
    pathname = parsed.pathname || '/'
    search = parsed.search
    hash = parsed.hash
    if (!isAllowed) {
      external = true
      return {
        matched: false,
        matchedPrefix: null,
        external: true,
        pathname,
        search,
        hash,
        fullPath: pathname + search + hash,
      }
    }
  } else {
    const hashIdx = raw.indexOf('#')
    const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw
    hash = hashIdx >= 0 ? raw.slice(hashIdx) : ''
    const queryIdx = withoutHash.indexOf('?')
    const rawPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash
    search = queryIdx >= 0 ? withoutHash.slice(queryIdx) : ''
    pathname = rawPath ? (rawPath.startsWith('/') ? rawPath : `/${rawPath}`) : '/'
  }

  const normalizedPrefixes = (options.prefixes ?? [])
    .map(normalizePrefix)
    .filter((p): p is string => p !== null)
    .sort((a, b) => b.length - a.length)

  let matchedPrefix: string | null = null
  for (const prefix of normalizedPrefixes) {
    if (segmentMatch(pathname, prefix)) {
      matchedPrefix = prefix
      pathname = pathname === prefix ? '/' : pathname.slice(prefix.length) || '/'
      break
    }
  }

  if (options.stripTrailingSlash && pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1)
  }

  return {
    matched: matchedPrefix !== null,
    matchedPrefix,
    external,
    pathname,
    search,
    hash,
    fullPath: pathname + search + hash,
  }
}
