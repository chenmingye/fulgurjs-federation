/**
 * 宿主页面表纯解析核心（框架无关）。
 *
 * 5.1.0 从 vue-adapter 提取：definePages 校验接入、最长前缀远程归属、缺省 spec 推导、
 * base 剥离、段式参数匹配——Vue 与 React 适配器共用同一份解析，组件缓存/错误边界/
 * 保活策略由各框架适配器自行负责（不把 Vue 的卸载策略强加给 React，反之亦然）。
 */
import { definePages, type PageRouteLike, type RemoteSchemaEntry } from './pages'
// 码值常量与安全文本提取（不引 FgError 类）：host-pages-core 同时进 Vue/React 适配器 bundle，
// react-adapter 的 gzip 预算余量极小；错误形态沿用 runtime MFU-002 先例（Error + code/details）。
import { ErrorCodes, diagnosticMessage } from './runtime/errors'

/** 页面表数据项（两个框架适配器共用；展示项 fallback/error 等在各适配器定义） */
export interface HostPagesCoreOptions {
  /** 页面表（宿主路由与布局共用的唯一数据源；definePages R1–R5 校验照常执行） */
  pages: PageRouteLike[]
  /** 路由前缀 → remote 名（最长前缀匹配；页面路由无匹配前缀时创建期即报错） */
  remotePrefixes: Record<string, string>
  /** 缺省 spec 推导（缺省 = 去首段前缀 + 剥 :参数 段，同 definePages 默认） */
  deriveSpec?: (route: string) => string
  /** 远程 exposes 清单（dev 由 remoteSchema 提供；build 为空表时按语义诚实降级） */
  schema?: Record<string, RemoteSchemaEntry>
  /** ERROR 级校验失败是否 throw（默认 true） */
  strict?: boolean
  /** 站点 base 前缀（如 '/main'）：resolve 时先剥离再匹配路由空间 */
  base?: string
}

export interface ResolvedHostPage {
  /** 原页面记录（含宿主自由扩展字段 name/title/keepAlive/...） */
  page: PageRouteLike
  /** 命中的 remote 名 */
  remote: string
  /** 完整加载 spec（`<remote>/<exposes 键>`，loadRemote 直用） */
  spec: string
  /** 路径参数（解码失败只让该次匹配失败，不让页面初始化崩溃） */
  params: Record<string, string>
}

export interface HostPagesCore {
  /** 原页面记录 */
  pages: PageRouteLike[]
  /** 路径 → 页面解析（兼容 base 前缀与深链；无匹配返回 null） */
  resolve(rawPath: string): ResolvedHostPage | null
  /** 路由 → remote 名（创建期已校验全部命中；此处为内部确定性查询） */
  remoteOf(route: string): string
  /** 页面记录 → 完整加载 spec */
  specOf(page: PageRouteLike): string
}

/** 组件包装器命名的 spec 净化（Vue 的 KeepAlive include 与 React 的 displayName 共用） */
export const cleanCompName = (spec: string): string => 'Fulgurjs_' + spec.replace(/[^A-Za-z0-9_-]/g, '_')

/** 缺省 spec 推导（与 pages.ts 默认一致）：去首段（远程前缀）+ 剥 :参数 段 */
export function defaultDeriveSpec(route: string): string {
  return route
    .split('/')
    .filter(Boolean)
    .slice(1)
    .filter((seg) => !seg.startsWith(':'))
    .join('/')
}

/** 读取页面级 AppContext 镜像上的当前登录代次（无则 undefined） */
export function readSessionKey(): string | undefined {
  const sk = ((globalThis as any).__FULGURJS_APP_CONFIG__ ?? {}).sessionKey
  return typeof sk === 'string' && sk !== '' ? sk : undefined
}

/**
 * 组件代次缓存重置判定：只在「新的非空 sessionKey 出现」时返回 true（换账号/重登）。
 * 登出（sessionKey 变 undefined）不重置——Vue 侧是 KeepAlive deactivate 竞态实测教训
 * （见 vue-adapter 注释），React 侧遵循同一会话语义：onSession 的去重由 runtime 在
 * loadRemote 时按当前 sessionKey 判定，缓存不重置不影响换号正确性。
 */
export function shouldResetSessionCache(sessionKey: string | undefined, cached: string | undefined): boolean {
  return sessionKey !== undefined && sessionKey !== cached
}

/**
 * 远程模块在组件消费边界无可渲染导出（MFU-018）。
 * 触发条件：remoteComponent / hostPages 已取得远程模块导出，但实测形态不是当前框架
 * 可渲染组件（null/undefined、原始值、无 render/setup/template 的普通对象等）。
 * 证据来源：适配器对「实际导出值」的运行时形态检查——不是猜测 exposes 配置。
 * 合法例外：loadRemote/loadModule 直接消费普通 JS 模块不经组件适配器，不会触发本错误。
 */
export function noRenderableExportError(spec: string, inner: unknown): Error {
  const shape = inner === null ? 'null'
    : typeof inner === 'object' ? `普通对象（键：${Object.keys(inner as object).slice(0, 5).join('、') || '空'}）`
      : typeof inner
  return Object.assign(
    new Error(
      `现象：远程模块 "${spec}" 已加载成功，但它导出的内容不是可渲染组件（实际形态：${shape}）。\n` +
        `根因：该 exposes 指向的文件导出的是普通模块/常量，或 default 导出被写成了不可渲染的值；模块加载成功不等于组件可用。\n` +
        `修法：核对远程 exposes["${spec.slice(spec.indexOf('/') + 1)}"] 指向的文件——组件场景应 export default 一个组件（Vue：defineComponent/<script setup> 组件或函数式组件；React：函数组件或 memo/forwardRef）；若本意是消费普通模块/函数，请改用 loadRemote 而不是 remoteComponent。`,
    ),
    {
      code: ErrorCodes.COMPONENT_EXPORT_INVALID,
      details: { remote: spec.slice(0, spec.indexOf('/')) || spec, module: spec.slice(spec.indexOf('/') + 1) || undefined, exportShape: typeof inner },
    },
  )
}

/**
 * 适配器边界的远程错误观测上报（P03 通路统一）。
 *
 * 优先经运行时单例 reportRemoteError（onRemoteError hook + fulgurjs:error 事件 +
 * 同一错误对象的全页去重）；单例不可用（纯适配器单测等场景）时直接派发窗口事件，
 * 不静默丢失。error 建议为带 code/details 的 Error（原始异常放 cause），
 * remote/module/phase 等上下文放 details——报告不吞错、不改变原失败/成功语义。
 */
export function reportRemoteObservation(info: { remote: string; error: unknown }): void {
  const rt = (globalThis as { __FULGURJS_RUNTIME__?: { reportRemoteError?: (i: { remote: string; error: unknown }) => void } }).__FULGURJS_RUNTIME__
  if (typeof rt?.reportRemoteError === 'function') {
    try {
      rt.reportRemoteError(info)
      return
    } catch {
      /* 上报自身异常不改变业务语义，落到窗口事件直发 */
    }
  }
  try {
    ;(globalThis as { dispatchEvent?: (e: Event) => boolean }).dispatchEvent?.(
      new CustomEvent('fulgurjs:error', { detail: info }),
    )
  } catch {
    /* 无事件循环环境（SSR/单测）静默跳过：观测失败不引入新异常 */
  }
}

/** spec 拆出 remote 名（无分隔符时整体视为 remote） */
export const remoteNameOf = (spec: string): string => spec.slice(0, spec.indexOf('/')) || spec

/** spec 拆出 module 名（无分隔符时 undefined） */
export const moduleNameOf = (spec: string): string | undefined =>
  spec.includes('/') ? spec.slice(spec.indexOf('/') + 1) : undefined

const REMOTE_ERROR_SUMMARIES: Record<string, string> = {
  'MFU-001': '无法连接到远程应用或入口文件加载失败，请确认远程服务已启动、地址和网络正常。',
  'MFU-003': '宿主与远程的共享依赖版本不兼容，请检查双方 shared 配置与依赖版本。',
  'MFU-006': '远程应用未导出该模块，请核对远程 exposes 名称与此处引用是否一致。',
  'MFU-008': '未找到该远程应用的注册配置，请核对宿主 remotes 中的名称拼写。',
  'MFU-018': '远程模块已加载，但默认导出不是合法组件，请检查该文件的 export default。',
  'MFU-019': '远程组件与宿主使用了不同的框架运行时实例，请检查 shared 配置。',
  'MFU-020': '远程模块已加载成功，但组件内部执行报错导致无法渲染，请查看控制台调用栈。',
}

/** 远程组件默认错误卡片的统一文案（Vue/React 适配器共用：白话摘要 + 可折叠技术详情） */
export function describeRemoteError(error: unknown, phase: 'load' | 'render' = 'load'): {
  code: string
  title: string
  summary: string
  message: string
  guide: string
  recoverHint: string
} {
  const err = error as (Error & { code?: string }) | undefined
  const code = err?.code ?? (phase === 'render' ? ErrorCodes.REMOTE_RENDER_ERROR : 'UNKNOWN')
  const title = phase === 'load' ? `远程组件加载失败（错误码 ${code}）` : `远程组件渲染出错（错误码 ${code}）`
  const summary =
    phase === 'render'
      ? REMOTE_ERROR_SUMMARIES['MFU-020']
      : REMOTE_ERROR_SUMMARIES[code] ?? '未能完成远程组件加载，请先点击重试或展开下方技术详情排查。'
  const message = diagnosticMessage(err ?? error ?? 'unknown error')
  const guide =
    phase === 'render'
      ? '修法：查看浏览器 console 中的组件调用栈定位远程组件内部的渲染异常（错误抛自远程代码本身，与网络加载无关）。'
      : '修法：① 核对 spec 的「远程名/expose 名」与远程应用 exposes 是否一致（MFU-006/008/018）；② 核对 remotes 地址端口与远程服务可达性、remoteEntry 是否可访问（MFU-001）；③ 查看 window 的 fulgurjs:error 事件与 console 同源错误，开发态可在控制台运行 __FULGURJS_DIAGNOSE__()。'
  const recoverHint =
    '「重试加载」在当前页面重建加载；若浏览器已缓存失败的模块（如远程静态子依赖曾加载失败），请用「刷新页面重试」——它会整页刷新（保留当前地址），未保存的页面状态会丢失。'
  return { code, title, summary, message, guide, recoverHint }
}

export function createHostPagesCore(options: HostPagesCoreOptions): HostPagesCore {
  const { pages, remotePrefixes, deriveSpec, schema, strict, base } = options
  // definePages 复用：剥参冲突（R1）/重复 spec（R2）/spec 存在性（R3，dev schema 可用时）/
  // 路由遮蔽（R4）/重名（R5）——校验行为与独立使用完全一致
  definePages(pages, { deriveSpec, remotes: remotePrefixes, schema, strict })

  const prefixes = Object.entries(remotePrefixes)
    .map(([p, name]) => [p.endsWith('/') ? p : `${p}/`, name] as [string, string])
    .sort((a, b) => b[0].length - a[0].length) // 最长前缀优先
  const remoteOf = (route: string): string => {
    for (const [prefix, name] of prefixes) {
      if (route.startsWith(prefix) || `${route}/` === prefix) return name
    }
    throw new Error(
      `[fulgurjs] 页面路由 "${route}" 未匹配任何 remotePrefixes：{ ${Object.entries(remotePrefixes).map(([k, v]) => `'${k}': '${v}'`).join(', ')} }\n` +
        `  根因: 页面表条目的路由不在任何已声明的远程前缀下。\n` +
        `  修法: 在 remotePrefixes 补充该路由前缀 → 远程名的映射，或修正页面表 route。`,
    )
  }
  // 创建期即校验每条页面都能归属远程（fail fast，不留到运行时）
  for (const page of pages) remoteOf(page.route)
  const specOf = (page: PageRouteLike): string => {
    const s = page.spec ?? (deriveSpec ? deriveSpec(page.route) : defaultDeriveSpec(page.route))
    return `${remoteOf(page.route)}/${String(s).replace(/^[./]+/, '')}`
  }

  const baseNorm = base && base !== '/' ? (base.endsWith('/') ? base : `${base}/`) : ''
  const matchSegments = (pattern: string, path: string): Record<string, string> | null => {
    const patSegs = pattern.split('/').filter(Boolean)
    const pathSegs = path.split('/').filter(Boolean)
    if (patSegs.length !== pathSegs.length) return null
    const params: Record<string, string> = {}
    for (let i = 0; i < patSegs.length; i++) {
      const seg = patSegs[i]!
      if (seg.startsWith(':')) {
        try {
          params[seg.slice(1)] = decodeURIComponent(pathSegs[i]!)
        } catch {
          // 参数解码失败（坏 % 序列等）：只让该条匹配失败，不让整表解析崩溃
          return null
        }
      } else if (seg !== pathSegs[i]) {
        return null
      }
    }
    return params
  }

  const resolve = (rawPath: string): ResolvedHostPage | null => {
    let clean = String(rawPath ?? '')
    if (baseNorm) {
      if (clean === baseNorm.replace(/\/$/, '')) clean = '/'
      else if (clean.startsWith(baseNorm)) clean = `/${clean.slice(baseNorm.length)}`
    }
    clean = (clean.replace(/\/+$/, '') || '/').split('?')[0].split('#')[0]
    for (const page of pages) {
      const params = matchSegments(page.route, clean)
      if (params) return { page, remote: remoteOf(page.route), spec: specOf(page), params }
    }
    return null
  }

  return { pages, resolve, remoteOf, specOf }
}
