/**
 * fulgurjs-federation 主入口。
 * 一套 API 两个引擎：serve → 双 dev-server 协作；build → 构建期改写（Rollup/Rolldown）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { Plugin, ViteDevServer } from 'vite'
import { tagVueRuntime } from './vue-runtime-evidence'
import {
  normalizeOptions,
  readInstalledVersion,
  RESOLVED,
  INIT_VIRTUAL_ID,
  RUNTIME_PROXY_VIRTUAL_ID,
  RUNTIME_VIRTUAL_ID,
  SHARED_NS_FACADE_PREFIX,
  type NormalizedOptions,
  type NormalizedShared,
  type FederationOptions,
} from './options'
import {
  getFacadeEntry,
  isTransformableId,
  transformModule,
  serializeShareCallForFacade,
  isExposeTargetFile,
  rewriteRuntimeEntryImports,
} from './transform'
import {
  genApiFacade,
  genBindingFacade,
  genRuntimeProxyModule,
  genBuildRemoteEntry,
  genDevProvides,
  genInitModule,
  genAsyncBootstrap,
  genReactRefreshShim,
  genRemoteBindingFacade,
  genCjsNsFacade,
  genSharedFacade,
  genSharedNsFacade,
  genBindingFacadeSync,
  genSharedNsFacadeSync,
  REACT_REFRESH_SHIM_URL,
  type ManifestExposeEntry,
} from './virtual'
import { genEmptyRemoteSchemaModule } from './remote-schema'
import { formatFulgurjsDiagnostic, debugLog, redactModulePath } from './diagnostics'
import { isNonLoopbackHost } from './dev-cors'
import { createDevServerController } from './dev-server'
import { DEV_INSPECT_VIRTUAL_ID, genDevInspectClientScript } from './dev-inspect'
import {
  configureBuildManualChunks,
  configureRolldownOutputOptions,
  createProviderClosureState,
  type ProviderRoot,
} from './build-chunking'
import { runGenerateBundlePost } from './build-bundle'
import { createDevClientCompatPlugin, createReactRefreshPublisherPlugin } from './dev-compat'
import { syncViteCacheMarker } from './vite-cache'
import { repairRolldownAsyncMarks } from './async-mark-repair'

// 运行时代码由构建脚本生成（src/runtime-code.gen.ts），内联进插件产物，无文件定位问题
import runtimeCode from './runtime-code.gen'
function readRuntimeCode(): string {
  return runtimeCode
}

function normalizeBase(base: string): string {
  if (!base || base === '/') return '/'
  return base.endsWith('/') ? base : `${base}/`
}

/** 预构建外部化桩模块的 esbuild namespace（配合 fulgurjs-stub: 路径前缀使用） */
const FULGURJS_STUB_NAMESPACE = 'fulgurjs-opt-stub'

/**
 * 枚举本机安装包 CJS 入口的全部命名导出（预构建协商门面的命名导出清单生成用）。
 * ESM 无法动态枚举，必须在 dev server 进程里从真实包取。ESM-only 包（无 CJS 入口）
 * 返回空数组：门面降级为仅 default 导出并保持可用（消费方解构出 undefined 属可容忍降级，非静默失败）。
 */
function createCjsExportEnumerator(): (packageName: string, appRoot: string) => string[] {
  const nsExportCache = new Map<string, string[]>()
  return (packageName: string, appRoot: string): string[] => {
    const cacheKey = `${appRoot}\0${packageName}`
    const cached = nsExportCache.get(cacheKey)
    if (cached) return cached
    let names: string[] = []
    try {
      const appRequire = createRequire(path.join(appRoot, 'package.json'))
      const mod = appRequire(packageName) as Record<string, unknown>
      names = Object.keys(mod)
    } catch {
      console.warn(
        `[fulgurjs] 无法枚举共享依赖 "${packageName}" 的 CJS 导出，预构建门面只会提供默认导出。` +
          `如果业务代码需要具名导出，请将该依赖加入 optimizeDeps.exclude，使其经过联邦转换流程。`,
      )
    }
    nsExportCache.set(cacheKey, names)
    return names
  }
}

function injectInitScript(html: string, scriptSrc: string): string {
  // 注入到第一个 module script 之前（执行顺序 = 文档顺序）
  const tag = `<script type="module" src="${scriptSrc}"></script>`
  const moduleScriptRe = /<script[^>]+type=["']module["'][^>]*>/
  const m = moduleScriptRe.exec(html)
  if (m) {
    return html.slice(0, m.index) + tag + html.slice(m.index)
  }
  if (html.includes('</head>')) {
    return html.replace('</head>', `${tag}\n</head>`)
  }
  return tag + html
}


/**
 * V8-SYNC-FACADE：同步门面的本体导入目标解析（裸包名 → 绝对 id）。
 * 门面是虚拟模块，proxy/commonjs 载体上下文里裸包名解析不可靠（同 genCjsNsFacade 的教训）；
 * 解析失败保留裸包名（root node_modules 兜底）。
 */
async function resolveSharedImportTarget(
  this: { resolve?: (id: string, importer?: string, opts?: { skipSelf?: boolean }) => Promise<{ id: string } | null> },
  item: NormalizedShared,
  root: string,
): Promise<string> {
  const specifier = item.import
  if (typeof specifier !== 'string') return item.shareKey
  try {
    const resolved = await this.resolve?.(specifier, path.join(root, 'package.json'), { skipSelf: true })
    if (resolved?.id) return resolved.id
  } catch {
    // 解析失败保留裸包名，行为与 CJS 垫片一致
  }
  return specifier
}

export function federation(options: FederationOptions): Plugin[] {
  const enumerateCjsExports = createCjsExportEnumerator()
  const devServer = createDevServerController()
  const providerClosure = createProviderClosureState()
  const state: {
    normalized?: NormalizedOptions
    command: 'serve' | 'build'
    base: string
    exposeAbsPaths: Record<string, string>
    exposeFiles: Record<string, ManifestExposeEntry>
    resolvedSharedPaths: Map<string, string | null>
    entryAbsPaths: Set<string>
    entryInitInjected: Set<string>
    bootstrapEntries: Set<string>
    /** D6：manualChunks 包装注入时保存的用户原始配置（对象形式 specifier 待 buildStart 解析） */
    manualChunkSpecsPending?: Array<[group: string, specifier: string]>
    /** D6：对象形式 manualChunks 解析结果（模块 id → 组名），包装函数运行时查表 */
    manualChunkGroups: Map<string, string>
    /** D6：shared 键本体闭包目录（仅 build + devSharedSelf 宿主解析填充） */
    sharedClosureRoots: Array<{ root: string; keys: Set<string> }>
    /** D6：门面形态。dynamic = devSharedSelf 宿主（build）专用：门面对运行时/本体全动态依赖
     * （配合 manualChunks 包装注入与闭包静态化）。static = 其余一切场景，产物与 2.0.0 一致。 */
    facadeDynamic: boolean
    /** Vite 8（rolldown）生产构建：使用原生 codeSplitting 分组隔离提供/协商/CJS 模块 */
    rolldownBuild: boolean
    /** Vite 8：本地提供包的物理目录（providerRoots 归组用，buildStart 填充） */
    providerRoots: ProviderRoot[]
    /** MC-FIX-2C：provider 入口模块 id（Node 解析的 CJS 链 + Vite 解析的 ESM 链都作 BFS 种子） */
    providerEntrySeeds: string[]
    /** WP1：已被本插件改写过的模块 id（含 query 与 clean 两种形态）。这些模块后续再出现
     * 裸 shared specifier = 后置插件（auto-import 等）注入，由 resolveId 期兜底改道。 */
    transformedModules: Set<string>
  } = {
    command: 'serve',
    rolldownBuild: false,
    providerRoots: [],
    providerEntrySeeds: [],
    base: '/',
    exposeAbsPaths: {},
    exposeFiles: {},
    resolvedSharedPaths: new Map(),
    entryAbsPaths: new Set(),
    bootstrapEntries: new Set(),
    entryInitInjected: new Set(),
    manualChunkGroups: new Map(),
    sharedClosureRoots: [],
    facadeDynamic: false,
    transformedModules: new Set(),
  }

  const recordRewritten = (id: string) => {
    state.transformedModules.add(id)
    state.transformedModules.add(id.split('?')[0])
  }

  const typesPreparation: Plugin = {
    name: 'fulgurjs:types-prepare',
    enforce: 'pre',
    config: {
      order: 'pre',
      handler(userConfig, env) {
        if (env.command !== 'serve' || env.isPreview) { devServer.stopEarlyTypes(); return }
        const normalized = normalizeOptions(options, path.resolve(userConfig.root ?? process.cwd()), env.command)
        if (normalized.exposes.length && normalized.dts) devServer.prepareTypes(normalized)
        else devServer.stopEarlyTypes()
      },
    },
    closeBundle() { devServer.stopEarlyTypes() },
  }

  const pre: Plugin = {
    name: 'fulgurjs:core',
    enforce: 'pre',
    async config(userConfig, env) {
      state.command = env.command
      const root = path.resolve(userConfig.root ?? process.cwd())
      const normalized = normalizeOptions(options, root, env.command)
      state.normalized = normalized
      // 类型生成只依赖源码/配置。配置解析是 dev 启动里最早能拿到 root/exposes 的时机，
      // 在此启动可让编译子进程与 Vite 其余启动工作并行，而不是等服务器就绪后才开始。
      // preview 不提供 dev 类型端点，不能只为了预演产物启动编译子进程。
      if (env.command === 'serve' && !env.isPreview && normalized.exposes.length > 0 && normalized.dts) {
        devServer.prepareTypes(normalized)
      } else {
        devServer.stopEarlyTypes()
      }
      // Vite 8（rolldown）生产构建：启用原生 codeSplitting 保护组（outputOptions 钩子）
      state.rolldownBuild = env.command === 'build' && Number((readInstalledVersion(root, 'vite') ?? '0').split('.')[0]) >= 8

      const extra: Record<string, unknown> = {}
      // 不干预 optimizeDeps 的 include/exclude：大型工程的预构建分组被额外 include 改动后，
      // 可能出现 chunk 循环求值顺序问题；shared 解析走门面虚拟模块，无需强制预构建

      // dev remote：向依赖预构建注入 shared 键外部化 resolver——CJS/UMD-only 依赖（element-plus、
      // dayjs 等 CJS/UMD 依赖）得以正常预构建（esbuild 的 CJS interop 正确保留 default 静态方法），
      // 而其内部对 shared 键（vue 等）的导入在运行时协商到联邦实例，不内联本地副本形成双运行时。
      // 作用面与改写管线的 devSharedSelf 一致：提供 exposes 的应用默认开启，纯消费方默认关闭。
      if (env.command === 'serve' && normalized.exposes.length > 0 && normalized.devSharedSelf) {
        const aliasToShare = new Map<string, (typeof normalized.shared)[number]>()
        for (const s of normalized.shared) {
          if (s.import === false) continue
          for (const a of s.aliases) if (!a.includes('/')) aliasToShare.set(a, s)
        }
        if (aliasToShare.size > 0) {
          const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          const filter = new RegExp(`^(${[...aliasToShare.keys()].map(escapeRe).join('|')})$`)
          const devBase = normalizeBase(userConfig.base ?? '/')
          const facadeUrlFor = (shareKey: string) =>
            `${devBase}@id/__x00__virtual:fulgurjs-shared-ns:${shareKey}?import`
          const sharedExternal: { name: string; setup: (build: unknown) => void } = {
            name: 'fulgurjs:optimize-shared-external',
            setup(build) {
              const b = build as {
                onResolve: (
                  opts: { filter: RegExp },
                  cb: (args: { path: string; kind: string }) => { path: string; namespace?: string; external?: boolean } | null,
                ) => void
                onLoad: (
                  opts: { filter: RegExp; namespace: string },
                  cb: (args: { path: string }) => { contents: string; loader: string } | null,
                ) => void
              }
              // 桩内容里的门面 URL（浏览器 URL，非文件系统路径）必须标记 external，
              // esbuild 原样保留为静态 import/export-from，不做文件解析
              b.onResolve({ filter: /fulgurjs-shared-ns:/ }, (args) => ({ path: args.path, external: true }))
              b.onResolve({ filter }, (args) => {
                // shared 键本身常是预构建入口（include/扫描发现）：入口解析放行走本地预构建，
                // 只有依赖包内部的 import/require 才改道协商门面（esbuild 禁止 entry point external）
                if (args.kind === 'entry-point' || args.kind === 'entry-point-render') return null
                const s = aliasToShare.get(args.path)
                if (!s) return null
                return { path: `fulgurjs-stub:${s.shareKey}`, namespace: FULGURJS_STUB_NAMESPACE }
              })
              // re-export 桩：不能直接 external——esbuild 对 CJS 依赖内部的 require(external)
              // 会生成运行时抛错的动态 require 垫片（"Dynamic require of ... is not supported"）。
              // 改道到 bundled 桩模块后，esbuild 把门面 URL 提升为 chunk 顶部的静态 import，
              // 门面（TLA 协商）先于 chunk 求值完成，CJS require 拿到的命名空间同步可用。
              b.onLoad({ filter: /^fulgurjs-stub:/, namespace: FULGURJS_STUB_NAMESPACE }, (args) => {
                const shareKey = args.path.slice('fulgurjs-stub:'.length)
                const url = facadeUrlFor(shareKey)
                return {
                  contents: `export * from ${JSON.stringify(url)};\nexport { default } from ${JSON.stringify(url)};\n`,
                  loader: 'js',
                }
              })
            },
          }
          // D05（Vite ≥ 8 rolldown 预构建器）：esbuildOptions 已废弃，其 esbuild→rolldown
          // 兼容层只执行 onResolve（产出 `<namespace>:fulgurjs-stub:<key>` 形态的虚拟 id）、
          // 不执行 onLoad → UNLOADABLE_DEPENDENCY（react 协商链全断，CI 实测）。rolldown
          // 插件按 rolldownOptions 注入同一外部化语义：resolveId 识别裸键与兼容层两种
          // 虚拟 id 形态，load 产出同款 re-export 桩；门面 URL 标记 external。Vite ≤ 7
          // 不读取 rolldownOptions（仅 esbuildOptions 生效）；Vite ≥ 8 只下发 rolldownOptions
          // （遗留 esbuildOptions 键会触发 vite 的 deprecation warning）。
          const rolldownShared = {
            name: 'fulgurjs:optimize-shared-external',
            resolveId(source: string, _importer: string | undefined, opts: { isEntry?: boolean } = {}) {
              // 桩内容里的门面 URL（浏览器 URL）保持 external，rolldown 原样保留静态 import
              if (source.includes('fulgurjs-shared-ns:')) return { id: source, external: true }
              // 兼容层产出的 namespace 前缀形态：fulgurjs-opt-stub:fulgurjs-stub:<key>
              if (source.startsWith(`${FULGURJS_STUB_NAMESPACE}:fulgurjs-stub:`)) return source.slice(FULGURJS_STUB_NAMESPACE.length + 1)
              if (source.startsWith('fulgurjs-stub:')) return source
              // shared 键本身常是预构建入口（扫描/include 发现）：放行本地预构建，
              // 只有依赖包内部的 import/require 才改道协商门面
              if (opts.isEntry) return null
              const s = aliasToShare.get(source)
              if (!s) return null
              return `fulgurjs-stub:${s.shareKey}`
            },
            load(id: string) {
              if (!id.startsWith('fulgurjs-stub:')) return null
              const url = facadeUrlFor(id.slice('fulgurjs-stub:'.length))
              return `export * from ${JSON.stringify(url)};\nexport { default } from ${JSON.stringify(url)};\n`
            },
          }
          const isVite8Prebundle = Number((readInstalledVersion(root, 'vite') ?? '0').split('.')[0]) >= 8
          ;(extra as Record<string, unknown>).optimizeDeps = {
            ...(isVite8Prebundle ? {} : { esbuildOptions: { plugins: [sharedExternal] } }),
            rolldownOptions: { plugins: [rolldownShared] },
          }
        }
      }

      if (env.command === 'serve') {
        // DEV-009 自动化：插件版本变化时自清本应用 .vite 预构建缓存（用户无需手工 rm）
        syncViteCacheMarker(root, normalized.pluginVersion, (msg) => console.warn(msg))
        // WP5：dev 跨源访问策略统一（devCorsOrigins）——插件端点与 server.cors 同一来源；
        // 用户显式配置的 server.cors 永远优先（不允许插件端点策略绕过用户配置的语义）
        const corsOption =
          normalized.devCorsOrigins && normalized.devCorsOrigins !== '*'
            ? ({ origin: normalized.devCorsOrigins } as Record<string, unknown>)
            : true
        extra.server = {
          ...(userConfig.server ?? {}),
          cors: userConfig.server?.cors ?? corsOption,
        }
        const host = userConfig.server?.host
        if (isNonLoopbackHost(host)) {
          if (!normalized.devCorsOrigins || normalized.devCorsOrigins === '*') {
            console.warn(
              formatFulgurjsDiagnostic({
                code: 'DEV-011',
                symptom: `server.host=${String(host)} 非 loopback 且 dev 跨源策略为通配（*）：任何能访问该机的来源都可拉取本应用联邦端点与源码模块`,
                cause: 'devCorsOrigins 未配置时保持现状兼容（*）；跨机开发暴露面随之扩大',
                fix: `按宿主来源显式收紧：devCorsOrigins: ['http://<host>:<port>', ...]（或确认该机处于可信网络）`,
              }),
            )
          }
        }
      } else {
        // build：TLA（自动异步边界）需要 es2022+；用户未配置时自动提升
        const userTarget = userConfig.build?.target
        if (userTarget) {
          if (/es20(0\d|1\d|20|21)/.test(String(userTarget))) {
            normalized.warnings.push(
              `build.target="${String(userTarget)}" 不支持顶层 await；fulgurjs 需要 es2022 或更高版本。请调整 build.target。`,
            )
          }
        } else {
          ;(extra as any).build = { target: 'es2022' }
        }

        // WP1（2026-09-23）：后置插件注入的 shared 导入改在 resolveId 期兜底改道（见
        // resolveId 的 transformedModules 分支）——config() 返回 plugins 不会进入 Vite
        // 管线（实测 vite 6/8 均忽略），钩子级 order:'post' 又会排到 vite:build-import-analysis
        // 之后，解析期改道是唯一与注册顺序无关的兜底位置。

      }

      configureBuildManualChunks(userConfig, env.command, normalized, state, providerClosure, extra)

      for (const w of normalized.warnings) console.warn(`[fulgurjs] ${w}`)
      return extra
    },

    configResolved(resolved) {
      // 后置自动导入插件可能排在 federation() 后面。共享改写必须读取它们的最终
      // 导入，又必须早于 Vite import-analysis（否则浏览器已绑定本地运行时）。
      const orderedPlugins = resolved.plugins as Plugin[]
      const postIndex = orderedPlugins.indexOf(post)
      if (postIndex >= 0) {
        orderedPlugins.splice(postIndex, 1)
        const analysisIndex = orderedPlugins.findIndex((plugin) => plugin.name === 'vite:import-analysis')
        if (analysisIndex >= 0) orderedPlugins.splice(analysisIndex, 0, post)
        else orderedPlugins.push(post)
      }
      state.base = normalizeBase(resolved.base)
      if ((resolved as unknown as { build?: { ssr?: boolean } }).build?.ssr) {
        console.warn('[fulgurjs] 当前版本不支持 SSR 构建；联邦插件钩子已停用。请使用客户端构建。')
      }
      // BLD-002：显式把构建目标设到 es2022 以下时，顶层 await 的共享裁决无法保证；
      // 只在用户显式设置低目标时提示，不改变 Vite 默认 target。
      const buildTarget = (resolved as unknown as { build?: { target?: string | string[] } }).build?.target
      const targets = Array.isArray(buildTarget) ? buildTarget : buildTarget ? [buildTarget] : []
      const tooLow = targets.filter((t) => typeof t === 'string' && /^es(?:5|20(?:0\d|1\d|2[01]))$/.test(t))
      if (tooLow.length > 0) {
        resolved.logger.warn(`[fulgurjs:BLD-002] 构建目标 ${tooLow.join(', ')} 低于 es2022；联邦共享裁决使用顶层 await，低目标会在初始化时 TDZ/互等。修法：提高 build.target 到 es2022+，或调整共享裁决顺序。`)
      }
      // D.5 DEV-003/004：optimizeDeps 与联邦 shared/UMD 依赖的配置矛盾，启动前显式提示
      const n0 = state.normalized
      const optimize = (resolved as unknown as { optimizeDeps?: { include?: string[]; exclude?: string[] } })
        .optimizeDeps
      if (n0 && optimize) {
        const include = optimize.include ?? []
        const exclude = optimize.exclude ?? []
        const excl = (pkg: string) => exclude.some((e) => e === pkg || e.startsWith(pkg + '/') || e.startsWith(pkg + '>'))
        const incl = (pkg: string) => include.some((e) => e === pkg || e.startsWith(pkg + '/') || e.startsWith(pkg + '>'))
        // DEV-003（shared∩exclude）撤回：shared 键由插件外部化机制支持 exclude+shared 组合，
        // 该告警曾在受支持的真实工程配置下误报（2026-09-17 实测），已撤回。代码保留于 diagnostics.ts 码表。
        // DEV-004：已知 UMD-only 依赖不在 include → 预构建内联本地 vue（双实例页面空白）
        const KNOWN_UMD = ['@smallwei/avue']
        for (const pkg of KNOWN_UMD) {
          if (n0.pkgDependencies[pkg] && !incl(pkg) && !excl(pkg)) {
            console.warn(
              formatFulgurjsDiagnostic({
                code: 'DEV-004',
                symptom: `UMD-only 依赖 "${pkg}" 不在 optimizeDeps.include`,
                cause: 'UMD 包只能经预构建消费；不声明会被裸 CJS 服务或内联本地 vue（页面空白/双实例）',
                fix: `加入 optimizeDeps.include: ['${pkg}']`,
                details: { pkg },
              }),
            )
          }
        }
      }
    },

    resolveId(source, importer) {
      // 相对路径 share 键的门面虚拟模块（virtual:fulgurjs-shared:./src/x.ts）内部
      // import 的相对 spec 无法以虚拟 id 为基准解析——统一按应用根解析（provider 门面
      // 与消费门面共用此规则；5.3.2 及之前该场景在 rollup 解析期直接失败，20261001 修复）
      if (
        state.normalized &&
        importer &&
        (importer.includes('virtual:fulgurjs-shared:') || importer.includes('virtual:fulgurjs-shared-ns:')) &&
        /^\.\.?\//.test(source) &&
        !source.startsWith('virtual:fulgurjs-')
      ) {
        const resolved = path.resolve(state.normalized.root, source)
        return resolved + (source.match(/\?[^/]*$/)?.[0] ?? '')
      }
      // 兼容三种形态：裸 specifier / __x00__ URL 编码（dev 生成代码被 importAnalysis 再解析）/ \0 历史形态；query 原样保留
      let s = source
      if (s.startsWith('/@id/')) s = s.slice(5)
      if (s.startsWith('__x00__')) s = '\0' + s.slice(7)
      const q = s.indexOf('?')
      const bare = q === -1 ? s : s.slice(0, q)
      const query = q === -1 ? '' : s.slice(q)
      const bareClean = bare.startsWith('\0') ? bare.slice(1) : bare

      // WP1（2026-09-23）：后置插件注入的 shared 导入解析期兜底改道（与插件注册顺序无关）。
      // 背景：unplugin-auto-import 的 vite 适配器硬编码 enforce:'post'；用户把它注册在
      // federation() 之后时，其注入的 `import { ref } from 'vue'` 晚于本插件全部 transform，
      // 会静态绑定本地 vue 副本 → 与协商实例形成双响应性系统（ref 赋值不触发渲染）。
      // 兜底判据：导入方是「已被本插件改写过的模块」，其最终代码里仍出现裸 shared
      // specifier——正常改写后不会存留，存留者必为后置注入 → 改道协商命名空间门面
      // （全命名空间再导出 + TLA 协商；对本地副本只有动态 fallback 边，不产生静态依赖，
      // 不破坏 devSharedSelf 的 chunk 隔离形态）。
      // 排除项：本插件自己的虚拟模块（提供方语义，shared 导入必须真身解析）、shared
      // 本体闭包内模块（闭包静态化语义）、依赖预构建产物（内部是 URL 不是裸名）、
      // 未被改写过的模块（dev 宿主自身源码不改写 = 自身 provide 语义，不得改道）。
      if (state.normalized && importer) {
        const impClean = importer.split('?')[0]
        const isOurVirtual =
          impClean.startsWith('virtual:fulgurjs-') || impClean.startsWith('\0virtual:fulgurjs-')
        if (
          !isOurVirtual &&
          !impClean.includes('/node_modules/.vite/') &&
          !state.sharedClosureRoots.some((r) => impClean.startsWith(r.root)) &&
          (state.transformedModules.has(importer) || state.transformedModules.has(impClean))
        ) {
          const hit = state.normalized.shared.find((sh) => sh.aliases.includes(bareClean))
          const providerSelf = hit && state.normalized.remotes.length > 0 &&
            state.providerRoots.some((provider) => impClean.startsWith(provider.root) && provider.shareKey === hit.shareKey)
          if (hit && !providerSelf) {
            return RESOLVED.sharedNsFacade(hit.shareKey) + query
          }
        }
      }

      if (bareClean === RUNTIME_VIRTUAL_ID) return RESOLVED.runtime
      if (bareClean === RUNTIME_PROXY_VIRTUAL_ID) return RESOLVED.runtimeProxy
      if (bareClean === INIT_VIRTUAL_ID) return RESOLVED.init
      if (bareClean === DEV_INSPECT_VIRTUAL_ID && state.command === 'serve') return '\0' + DEV_INSPECT_VIRTUAL_ID
      if (bareClean.startsWith('virtual:fulgurjs-bootstrap:')) return '\0' + bareClean
      if (bareClean === 'virtual:fulgurjs-remote-schema') return bareClean
      if (bareClean === 'virtual:fulgurjs-api-facade') return bareClean
      if (bareClean === 'virtual:fulgurjs-api-facade-vue') return bareClean
      if (bareClean === 'virtual:fulgurjs-api-facade-react') return bareClean
      if (bareClean === 'virtual:fulgurjs-provides') return RESOLVED.provides
      if (bareClean === 'virtual:fulgurjs-remote-entry') return RESOLVED.remoteEntry
      // D3：react-refresh 单例 shim（dev）。注册为可解析模块——改写后的根相对导入在
      // importAnalysis 转换期就要解析成功，不注册会直接 Failed to resolve import。
      if (state.command === 'serve') {
        const sourceNorm = source.startsWith(state.base) ? `/${source.slice(state.base.length)}` : source
        if (sourceNorm.split('?')[0] === REACT_REFRESH_SHIM_URL) return '\0virtual:fulgurjs-react-refresh-shim'
      }
      if (bareClean.startsWith(SHARED_NS_FACADE_PREFIX)) {
        return RESOLVED.sharedNsFacade(bareClean.slice(SHARED_NS_FACADE_PREFIX.length)) + query
      }
      if (bareClean.startsWith('virtual:fulgurjs-cjs-ns:')) {
        // CJS require(<shared>) 垫片：保持自身前缀——load 期为它生成同步形态垫片
        // （V8-FIX 2026-10-01：rolldown 拒绝 CJS require TLA 模块，不能复用 TLA 的
        // sharedNsFacade 同体），而非映射到 shared-ns。
        return bareClean + query
      }
      if (bareClean.startsWith('virtual:fulgurjs-shared:')) {
        // 绑定门面（?f= 绑定签名）与命名空间门面共用前缀；query 透传
        const body = bareClean.slice('virtual:fulgurjs-shared:'.length)
        return RESOLVED.sharedFacade(body) + query
      }
      return null
    },

    async load(id) {
      if (id === '\0virtual:fulgurjs-react-refresh-shim') return genReactRefreshShim()
      const raw = id.startsWith('\0') ? id.slice(1) : id
      const q = raw.indexOf('?')
      const clean = q === -1 ? raw : raw.slice(0, q)
      if (clean === 'virtual:fulgurjs-runtime') return readRuntimeCode()
      if (clean === RESOLVED.runtimeProxy || clean === RUNTIME_PROXY_VIRTUAL_ID) return genRuntimeProxyModule()
      if (clean.startsWith('virtual:fulgurjs-bootstrap:') && state.normalized) {
        return genAsyncBootstrap(state.normalized, decodeURIComponent(clean.slice('virtual:fulgurjs-bootstrap:'.length)))
      }
      if (clean === 'virtual:fulgurjs-init' && state.normalized) {
        return genInitModule(state.normalized, state.command)
      }
      if (clean === DEV_INSPECT_VIRTUAL_ID && state.command === 'serve' && state.normalized) {
        return genDevInspectClientScript(state.normalized, state.base)
      }
      if (clean === 'virtual:fulgurjs-provides' && state.normalized) {
        return genDevProvides(state.normalized)
      }
      if (clean === 'virtual:fulgurjs-api-facade' && state.command === 'serve') {
        return genApiFacade('runtime')
      }
      if (clean === 'virtual:fulgurjs-api-facade-vue' && state.command === 'serve') {
        return genApiFacade('vue')
      }
      if (clean === 'virtual:fulgurjs-api-facade-react' && state.command === 'serve') {
        return genApiFacade('react')
      }
      if (clean === 'virtual:fulgurjs-remote-schema' && state.normalized) {
        // D.2 Tier2：remote exposes 清单（dev 实测探针产出；build 诚实降级为空）
        if (state.command === 'build') return genEmptyRemoteSchemaModule()
        return devServer.loadRemoteSchema(state.normalized)
      }
      if (clean === 'virtual:fulgurjs-remote-entry' && state.normalized) {
        return genBuildRemoteEntry(state.normalized, state.exposeAbsPaths)
      }
      // CJS require(<shared>) 垫片：同步形态（V8-FIX 2026-10-01）。rolldown（vite 8）对
      // CJS require 含 TLA 的 ESM 在构建期直接拒绝（REQUIRE_TLA），react/react-dom 本体
      // （CJS）互引不能复用 TLA 的 sharedNsFacade 同体；先于 shared-ns 分支匹配。
      // vite5-7 的 rollup commonjs 插件还会为「CJS require ESM 目标」生成
      // <id>?commonjs-proxy 载体：其 load 早于该插件执行而落在本分支（id 去 query 后同前缀），
      // 因此垫片内不能留裸包名 import——proxy 虚拟 id 上下文里 vite resolver 完成不了
      // node 解析（实测 load-fallback ENOENT），本体必须在这里预先解析成绝对 id。
      if (clean.startsWith('virtual:fulgurjs-cjs-ns:') && state.normalized) {
        const body = clean.slice('virtual:fulgurjs-cjs-ns:'.length)
        const item = state.normalized.shared.find((x) => x.shareKey === body)
        if (!item || item.import === false) return null
        const names = enumerateCjsExports(item.import, state.normalized.root)
        if (item.shareKey === 'vue') {
          for (const compat of ['isVue2', 'isVue3', 'Vue2', 'set', 'del']) {
            if (!names.includes(compat)) names.push(compat)
          }
        }
        let importTarget = item.import
        try {
          const resolvedImport = await (this as any).resolve?.(item.import, path.join(state.normalized.root, 'package.json'), { skipSelf: true })
          if (resolvedImport?.id) importTarget = resolvedImport.id
        } catch {
          // 解析失败保留裸包名，行为与命名空间门面一致（root node_modules 兜底可解析）
        }
        return genCjsNsFacade(item, names, importTarget)
      }
      if (clean.startsWith(SHARED_NS_FACADE_PREFIX) && state.normalized) {
        const body = clean.slice(SHARED_NS_FACADE_PREFIX.length)
        const item = state.normalized.shared.find((x) => x.shareKey === body)
        if (!item || item.import === false) return null
        const names = enumerateCjsExports(item.import, state.normalized.root)
        // vue-demi 的 Vue2 兼容导出在依赖预构建里也被指到 'vue'（vite 生态普遍把 vue-demi
        // 解析为 vue）：缺名会让 ESM 命名导入直接致命。vue3 下 isVue2/Vue2 为假值、set/del
        // 仅 Vue2 分支调用——从协商实例取不到即为 undefined，语义正确。
        if (item.shareKey === 'vue') {
          for (const compat of ['isVue2', 'isVue3', 'Vue2', 'set', 'del']) {
            if (!names.includes(compat)) names.push(compat)
          }
        }
        // V8-SYNC-FACADE：rolldown 构建用同步 pin 形态（TLA 会把 await 传播进消费方
        // 初始化包装，循环依赖互等死锁——见 genBindingFacadeSync 注）
        if (state.rolldownBuild || (state.command === 'build' && state.normalized.exposes.length > 0 && !state.normalized.devSharedSelf)) {
          return genSharedNsFacadeSync(item, names, await resolveSharedImportTarget.call(this, item, state.normalized.root))
        }
        return genSharedNsFacade(item, serializeShareCallForFacade(item), names, state.facadeDynamic)
      }
      if (clean.startsWith('virtual:fulgurjs-shared:') && state.normalized) {
        const body = clean.slice('virtual:fulgurjs-shared:'.length)
        const f = raw.indexOf('?f=')
        if (f === -1) {
          // 命名空间门面（provide/fallback 用）：本应用自己的副本。
          // U-7：bare 包枚举式再导出（rolldown 下 export *+TLA 命名绑定全 undefined）；
          // 相对路径 import 不进 require 枚举，回退 export * 形态
          const item = state.normalized.shared.find((x) => x.shareKey === body)
          if (item && item.import !== false) {
            const names = /^(\.|\/)/.test(item.import) ? [] : enumerateCjsExports(item.import, state.normalized.root)
            return genSharedFacade(item.import, names, state.facadeDynamic && !state.rolldownBuild)
          }
          return null
        }
        // 绑定门面：短签名反查绑定集，门面内做 loadShare/loadRemote 协商并转发绑定
        const entry = getFacadeEntry(raw.slice(f + 3))
        if (!entry) return null
        if (entry.remoteName && entry.exposeName) {
          return genRemoteBindingFacade(entry.remoteName + '/' + entry.exposeName, entry.bindings, state.facadeDynamic)
        }
        const item = state.normalized.shared.find((x) => x.shareKey === entry.shareKey)
        if (!item || item.import === false) return null
        // V8-SYNC-FACADE：rolldown 构建用同步 pin 形态（消除插件注入的 TLA 及其在
        // 循环依赖里的互等死锁——见 genBindingFacadeSync 注）
        // 显式不改写本地依赖的提供方也需要同步裁决，而不是直接返回 provider 本体。
        // 同步门面保留 strictVersion/hook，并 pin 实际选中的本地实例，让后续远程消费
        // 收敛到相同 Vue/reactivity；TLA 降级后的异步赋值不能被同步业务模块提前读取。
        if (state.rolldownBuild || (state.command === 'build' && state.normalized.exposes.length > 0 && !state.normalized.devSharedSelf)) {
          return genBindingFacadeSync(item, entry.bindings, await resolveSharedImportTarget.call(this, item, state.normalized.root))
        }
        const opts = [
          'shareScope: ' + JSON.stringify(item.shareScope),
          'shareKey: ' + JSON.stringify(item.shareKey),
          ...(item.requiredVersion !== false ? ['requiredVersion: ' + JSON.stringify(item.requiredVersion)] : []),
          ...(item.singleton ? ['singleton: true'] : []),
          ...(item.strictVersion ? ['strictVersion: true'] : []),
          'localVersion: ' + JSON.stringify(item.version),
          'fallback: () => import(' + JSON.stringify(item.import) + ')',
        ]
        const call = '__fulgurjs_loadShare(' + JSON.stringify(item.shareKey) + ', { ' + opts.join(', ') + ' })'
        return genBindingFacade(item, entry.bindings, call, state.facadeDynamic)
      }
      return null
    },

    async transform(code, id) {
      if (!state.normalized) return null
      const clean = id.split('?')[0]
      // build：宿主入口模块顶部内联 init（先于一切应用代码注册 remotes/provides）。
      // 不能用独立虚拟模块：rollup 会摇树剥离其顶层调用；入口自身的顶层调用永不被剥离。
      // 曾尝试 side-effect import，后续恢复内联；新版本构建支持以实际矩阵为准。
      if (state.command === 'build' && state.entryAbsPaths.has(clean) && !state.bootstrapEntries.has(clean) && !state.entryInitInjected.has(clean)) {
        state.entryInitInjected.add(clean)
        const initCode = genInitModule(state.normalized, state.command)
        return { code: `${initCode}\n${code}`, map: null }
      }

      // node_modules 依赖是否进改写管线 = devSharedSelf || 纯 remote，与 dev post 阶段
      // （post.transform 的 devRewriteAll / rewriteShared）共用同一开关："自身源码（含依赖）
      // 参与 shared 协商就放行"。旧判定 isPureRemoteBuild 会把双向联邦（有 exposes 也有
      // remotes，如 bpm expose 组件同时消费 admin 页面）挡在管线外——依赖包（element-plus
      // 等）的 vue 导入不门面化 → prod 内联本地 vue 双实例（'ce' 错误）；dev 侧走
      // devSharedSelf 所以通，两处语义必须一致。
      const isPureRemoteBuild =
        state.normalized.exposes.length > 0 && state.normalized.remotes.length === 0
      const providerCjs = state.command === 'build' && /require\s*\(\s*["']/.test(code) &&
        state.providerRoots.some((provider) => clean.startsWith(provider.root))
      // 纯宿主仍不改写依赖的 ESM/TLA 链；提供包跨键的同步 require 单独放行。
      const allowNodeModules = state.normalized.devSharedSelf || isPureRemoteBuild || providerCjs
      const cjsClosureRoots = state.sharedClosureRoots.length > 0 || isPureRemoteBuild
        ? state.sharedClosureRoots
        : state.providerRoots.map((provider) => ({ root: provider.root, keys: new Set([provider.shareKey]) }))

      if (/\.vue(\?|$)/.test(id)) {
        // prod 构建时 vue 插件将 script 拆为 ?vue&type=script 子请求（源码 import 仍是 bare）：
        // 在 pre 阶段先行改写；其余 .vue 主请求与 template/style 子请求交给 post 阶段。
        // dev 不走这里：dev 的 .vue 全部交给 post 阶段按 dev 角色判定处理（见 post.transform）。
        if (state.command === 'build' && /type=script/.test(id)) {
          return transformModule(code, id, {
            onRewrite: () => recordRewritten(id),
            options: state.normalized,
            rewriteShared: true,
            allowNodeModules,
            cjsRequireRewrite: true,
            sharedClosureRoots: cjsClosureRoots,
          })
        }
        return null
      }
      if (!isTransformableId(id, allowNodeModules)) return null
      return transformModule(code, id, {
        onRewrite: () => {
          debugLog('transform', { stage: 'pre', mode: state.command, module: redactModulePath(id, state.normalized!.root) })
          recordRewritten(id)
        },
        options: state.normalized,
        // build：全量改写；dev：默认仅纯 remote 改写 shared（被宿主消费的组件需协商到宿主实例），
        // 双角色宿主可显式 devSharedSelf: true 参与协商
        rewriteShared: state.command === 'build' || state.normalized.devSharedSelf,
        allowNodeModules,
        cjsRequireRewrite: state.command === 'build',
        sharedClosureRoots: cjsClosureRoots,
      })
    },

    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!state.normalized) return html
        if (state.command === 'serve') {
          // 不带 base：vite dev 的 html 处理会统一解析并补 base（自带 base 会被二次前缀）
          const src = `/@id/__x00__${INIT_VIRTUAL_ID}?import`
          return injectInitScript(html, src)
        }
        // build：捕获入口模块路径，transform 阶段内联 init（见 pre.transform）
        const moduleScriptRe = /<script[^>]+type=["']module["'][^>]*>/g
        const srcRe = /src=["']([^"']+)["']/
        // HTML 插件可以注入绝对文件路径（例如主题客户端）；它不是 root-relative URL。
        // 保留已存在的物理路径，否则会重复拼接项目根，导致 bootstrap 的动态 import 失败。
        const entryPath = (src: string) => {
          const file = src.startsWith('/@fs/') ? src.slice(4) : src
          return path.isAbsolute(file) && fs.existsSync(file)
            ? file
            : path.resolve(state.normalized!.root, src.startsWith('/') ? src.slice(1) : src)
        }
        for (const tag of html.match(moduleScriptRe) ?? []) {
          const src = srcRe.exec(tag)?.[1]
          if (!src || src.startsWith('http') || src.startsWith('//') || src.startsWith('virtual:') || src.startsWith('/virtual:') || src.startsWith('/@id/')) continue
          const abs = entryPath(src)
          state.entryAbsPaths.add(abs)
        }
        debugLog('init-entry', { stage: 'capture', count: state.entryAbsPaths.size, entries: [...state.entryAbsPaths].map((p) => redactModulePath(p, state.normalized!.root)) })
        if (state.normalized.runtimePlugins.length > 0 || (state.normalized.exposes.length > 0 && !state.normalized.devSharedSelf)) {
          // 同步门面的提供方也必须先注册并准备共享，再执行业务静态依赖。
          // 初始化留在屏障自身，应用入口不重复注册插件或清除已完成的裁决。
          return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, (script) => {
            const tag = script.slice(0, script.indexOf('>') + 1)
            if (!/\btype=["']module["']/.test(tag)) return script
            const src = srcRe.exec(tag)?.[1]
            if (!src || src.startsWith('http') || src.startsWith('//') || src.startsWith('virtual:') || src.startsWith('/virtual:') || src.startsWith('/@id/')) return script
            const abs = entryPath(src)
            state.bootstrapEntries.add(abs)
            const id = 'virtual:fulgurjs-bootstrap:' + encodeURIComponent(abs)
            return tag.replace(/\s+src=["'][^"']+["']/, '') + `import ${JSON.stringify(id)};</script>`
          })
        }
        return html
      },
    },

    async buildStart() {
      if (state.command !== 'build' || !state.normalized) return
      const n = state.normalized
      // 收集本地提供包的物理目录（Vite 8 的 outputOptions 保护组与 rollup 侧 manualChunks
      // 包装共用）：整包目录与 provider 门面/CJS 垫片同 chunk——包内自引用（react-dom 的
      // require("react-dom")）不跨 chunk，杜绝 rollup const 级 interop 的 TDZ；jsx-runtime
      // 等兄弟入口会把垫片拖进消费方静态链（早于 TLA 门面求值），该场景由运行时
      // pinLoadedShare 收敛实例（见 runtime/index.ts），不依赖 chunk 顺序。
      state.providerRoots = []
      state.providerEntrySeeds = []
      providerClosure.cache.clear()
      providerClosure.built = false
      // commonjs 的 resolve 可能提前 load/transform 本体；在首个异步 resolve 前登记包根，
      // 否则 react-dom 首次变换时尚未登记自身，跨键 require 会永久漏过改写。
      const providerRequire = createRequire(path.join(n.root, 'package.json'))
      for (const item of n.shared) {
        if (item.import === false) continue
        try {
          const file = providerRequire.resolve(item.import).replace(/\\/g, '/')
          const pos = file.lastIndexOf('/node_modules/')
          if (pos < 0) continue
          const parts = file.slice(pos + '/node_modules/'.length).split('/')
          const pkg = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
          state.providerRoots.push({ root: file.slice(0, pos + '/node_modules/'.length) + pkg + '/', shareKey: item.shareKey, entryId: file })
          state.providerEntrySeeds.push(file)
        } catch { /* 别名/相对源码由后续 Vite resolve 补齐。 */ }
      }
      {
        for (const item of n.shared) {
          if (item.import === false) continue
          const resolved = await this.resolve(item.import, path.join(n.root, 'index.html'))
          const file = resolved?.id.replace(/^\0/, '').split('?')[0]
          if (!file) continue
          const marker = '/node_modules/'
          const pos = file.lastIndexOf(marker)
          if (pos === -1) continue
          const parts = file.slice(pos + marker.length).split('/')
          const pkg = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
          const root = file.slice(0, pos + marker.length) + pkg + '/'
          state.providerEntrySeeds.push(file)
          if (!state.providerRoots.some((provider) => provider.root === root && provider.shareKey === item.shareKey)) {
            state.providerRoots.push({ root, shareKey: item.shareKey, entryId: file })
          }
        }
      }
      // D6：对象形式 manualChunks 的 specifier → 模块 id 解析（此阶段 rollup 上下文可用，
      // 走完整解析管线含 alias；归组期调用包装函数时查表）。解析失败的 specifier 丢组并
      // 显式告警——行为降级可见，不静默。
      if (state.manualChunkSpecsPending) {
        for (const [group, specifier] of state.manualChunkSpecsPending) {
          try {
            const r = await this.resolve(specifier, path.join(n.root, 'index.html'))
            if (r?.id) {
              state.manualChunkGroups.set(r.id, group)
              state.manualChunkGroups.set(r.id.split('?')[0], group)
            } else {
              console.warn(
                `[fulgurjs] manualChunks 分组 "${group}" 中的模块 "${specifier}" 无法解析，已回退为自动分包；共享协商门面仍受保护。请检查模块路径。`,
              )
            }
          } catch {
            console.warn(
              `[fulgurjs] manualChunks 分组 "${group}" 中的模块 "${specifier}" 解析失败，已回退为自动分包。请检查模块路径。`,
            )
          }
        }
        state.manualChunkSpecsPending = undefined
      }
      // D6：解析 shared 键本体闭包目录。闭包内模块对 shared 键的导入跳过门面化
      // （transform.ts inSharedClosure），斩断 fallback → 本体 chunk 的 TLA 混合环
      // （详见 transform.ts TransformContext.sharedClosureRoots 注释）。
      if (n.remotes.length > 0 && n.devSharedSelf && state.sharedClosureRoots.length === 0) {
        const rootKeys = new Map<string, Set<string>>()
        const pkgRootOf = (file: string): string | null => {
          const NM = '/node_modules/'
          const i = file.lastIndexOf(NM)
          if (i === -1) return null
          const rest = file.slice(i + NM.length)
          const segs = rest.split('/')
          const pkgDir = segs[0]!.startsWith('@') ? segs.slice(0, 2).join('/') : segs[0]!
          return file.slice(0, i + NM.length) + pkgDir + '/'
        }
        for (const item of n.shared) {
          if (item.import === false) continue
          // 别名包（vue-demi 等转发层）一并纳入闭包：它们是 provide 键的一部分，
          // 且其 `export * from <key>` 无法门面化（ESM 限制），必须静态引用本体。
          // 解析顺序：先从 shared 本体文件解析（pnpm 严格布局下别名包多为传递依赖，
          // 不在应用根 node_modules——如 pinia→vue-demi），失败再从应用根解析。
          const selfFile = await this.resolve(item.import, path.join(n.root, 'index.html')).then(
            (r) => r?.id?.split('?')[0] ?? null,
          ).catch(() => null)
          for (const alias of item.aliases) {
            if (alias.endsWith('/')) continue
            let file: string | null = null
            if (selfFile) {
              // pnpm 布局：从 shared 本体文件出发解析其传递依赖（vue-demi 不在应用根 node_modules）
              try {
                const req = createRequire(selfFile)
                file = req.resolve(`${alias}/package.json`, { paths: [selfFile] }).replace(/\/package\.json$/, '')
              } catch {
                file = null
              }
            }
            if (!file) {
              file = await this.resolve(alias, path.join(n.root, 'index.html')).then(
                (r) => r?.id?.split('?')[0] ?? null,
              ).catch(() => null)
            }
            if (!file) continue
            const root = pkgRootOf(file)
            if (!root) continue
            let keys = rootKeys.get(root)
            if (!keys) rootKeys.set(root, (keys = new Set()))
            keys.add(item.shareKey)
          }
        }
        state.sharedClosureRoots = [...rootKeys.entries()].map(([root, keys]) => ({ root, keys }))
        if (state.sharedClosureRoots.length > 0) {
          debugLog('facade', {
            stage: 'buildStart',
            sharedClosureRoots: state.sharedClosureRoots.length,
            keys: [...new Set(state.sharedClosureRoots.flatMap((r) => [...r.keys]))],
          })
        }
      }
      if (n.exposes.length > 0) {
        // 解析 exposes 源模块绝对路径（容器入口与 manifest 映射依赖）
        for (const e of n.exposes) {
          const resolved = await this.resolve(e.import, path.join(n.root, 'index.html'))
          if (resolved) {
            state.exposeAbsPaths[e.import] = resolved.id.split('?')[0]
          } else {
            this.error(`[fulgurjs:BLD-001] expose "${e.import}" could not be resolved from ${n.root}`)
          }
        }
        // emitFile 固定文件名：remoteEntry URL 稳定，CDN 长缓存友好
        this.emitFile({
          type: 'chunk',
          id: 'virtual:fulgurjs-remote-entry',
          fileName: n.filename.replace(/^\//, ''),
          preserveSignature: 'allow-extension',
        })
      }
    },

    outputOptions(output) {
      return configureRolldownOutputOptions(output, state, (msg) => this.error(msg))
    },

    // V8-ASYNC-FIX：rolldown（vite 8）在「TLA 协商门面 × 用户代码循环依赖」形态下，
    // 会给循环另一侧的惰性初始化包装漏标 async（await 落在非异步函数 → esbuild 转译/
    // 浏览器解析直接失败，JeecgBoot 实测）。必须在 vite:esbuild-transpile（renderChunk
    // 同名钩子）之前抢修，故 order:'pre'。详见 async-mark-repair.ts。
    renderChunk: {
      order: 'pre',
      handler(code, chunk) {
        if (!state.rolldownBuild || state.command !== 'build') return null
        const result = repairRolldownAsyncMarks(code, chunk.fileName)
        if (!result) return null
        debugLog('v8-async-fix', { stage: 'renderChunk', file: chunk.fileName, repaired: result.repaired })
        return result.code
      },
    },

    generateBundle: {
      order: 'post',
      async handler(_opts, bundle) {
        await runGenerateBundlePost(this, bundle, state)
      },
    },

    configureServer(server: ViteDevServer): any {
      return devServer.configureServer(server, state)
    },
  }

  // .vue 编译产物处理：vue 插件输出的 JS 仍带 bare import（build）或依赖 URL（dev）
  const post: Plugin = {
    name: 'fulgurjs:vue-post',
    enforce: 'post',
    async transform(code, id) {
      if (!state.normalized) return null
      const clean = id.split('?')[0]
      // Vite 在 Windows 下给 transform 传入正斜杠 id（D:/...），而 state.normalized.root
      // 来自 path.resolve（D:\...）；两侧统一转成正斜杠后再判归属，避免 Windows 下
      // MFU-019 运行时证据注入、入口改写与 runtime-proxy 改道全部静默跳过。
      const cleanPosix = clean.replace(/\\/g, '/')
      const rootPosix = state.normalized.root.replace(/\\/g, '/').replace(/\/+$/, '')
      const isAppSource = cleanPosix.startsWith(rootPosix + '/') &&
        !cleanPosix.includes('/node_modules/') &&
        !cleanPosix.includes('/.vite/')
      // Production SFC compilation may export the component from a script subrequest.
      // Tag that actual default export as well; template/style requests carry no component.
      const evidence = isAppSource && clean.endsWith('.vue') && (!id.includes('?') || /[?&]type=script(?:&|$)/.test(id))
        ? tagVueRuntime(code, source => this.parse(source))
        : null
      if (evidence) code = evidence.code
      const entryRewrite = state.command === 'serve' && isAppSource
        ? await rewriteRuntimeEntryImports(code, isExposeTargetFile(clean, state.normalized.root, state.normalized.exposes))
        : null
      if (entryRewrite !== null) code = entryRewrite
      // 原为 D.1 硬报错（DEV-008），0.4.1 起自动化：exposes 目标文件（远程页面）静态导入
      // 虚拟运行时会被远程 dev server 求值，模块求值期拉起第二份副本链、破坏渲染上下文——
      // 改写为惰性单例委托模块（求值期零副作用、调用期转发页面级单例），用户无需再感知
      // 「宿主/远程页面取运行时的不同姿势」。build 无需处理：prod 各副本经 globalThis
      // 单例天然收敛。
      if (
        state.command === 'serve' &&
        code.includes('virtual:fulgurjs-runtime') &&
        !code.includes('virtual:fulgurjs-runtime-proxy') &&
        isExposeTargetFile(clean, state.normalized.root, state.normalized.exposes)
      ) {
        return { code: code.split('virtual:fulgurjs-runtime').join('virtual:fulgurjs-runtime-proxy'), map: null }
      }
      // 不因 pre 已改写而跳过：后置插件仍可新增 shared 导入。
      // transformModule 的门面匹配与助手生成是幂等的，dev/build 均补跑最终导入。
      // dev：所有 JS/TS/Vue 模块统一在此改写；build：.vue 主请求 + D6 兜底（见下）
      if (/type=(style|template)/.test(id)) return entryRewrite === null ? null : { code, map: null } // 样式与模板子请求不走这里
      const isJsLike = /\.(m|c)?[jt]sx?$/.test(clean) || clean.endsWith('.vue')
      if (!isJsLike) return entryRewrite === null ? null : { code, map: null }
      // dev 宿主（无 exposes 或 host+remote 双角色）：自身源码不做 shared 改写（自身 import 即
      // 自身 provide，被消费方协商到的就是这份实例；避免 TLA 改变大型工程循环依赖求值顺序）；
      // 纯 remote（有 exposes、无 remotes）全量改写，含 node_modules——依赖包对 shared 的导入
      // 必须走门面防双运行时；dev 下需配合 optimizeDeps.exclude（预构建产物内联代码无法改写）。
      const devRewriteAll = state.command === 'serve' && state.normalized.devSharedSelf
      const isPureRemoteBuild =
        state.normalized.exposes.length > 0 && state.normalized.remotes.length === 0
      if (state.command === 'serve' && clean.includes('node_modules') && !id.includes('.vite/deps') && !devRewriteAll) {
        return entryRewrite === null ? null : { code, map: null }
      }
      // D6（2026-09-23）：build 下的 post 兜底见 buildFallbackTransform（与 fulgurjs:post-last
      // 共享函数）——auto-import 类后置插件在 pre 之后注入的 shared 导入在此兜底门面化。
      if (state.command === 'build') {
        return (await buildFallbackTransform(code, id)) ?? evidence ?? (entryRewrite === null ? null : { code, map: null })
      }

      // dev 改写范围 = devSharedSelf（默认：纯 remote 为 true，有 remotes 的宿主为 false，
      // 双向联邦的宿主可显式开启）。宿主自身 import 即自身 provide，其全局状态
      // （pinia/router）已初始化在本地副本上——被消费方协商到的实例本来就是这份；
      // 且不改写可避免巨型工程引入 TLA 与循环依赖求值顺序风险。
      const rewriteShared = state.normalized.devSharedSelf
      const remapSpecifier = (spec: string): string | null => {
        // dev：依赖预构建 URL 映射回包名
        const depMatch = spec.match(/\/node_modules\/\.vite\/deps\/([^/?]+)\.js/)
        if (depMatch) {
          const depName = depMatch[1]
          return state.normalized!.shared.some((s) => s.aliases.includes(depName)) ? depName : null
        }
        // dev：非预构建依赖的真实路径映射（/@fs/ 前缀去掉）
        const cleanSpec = spec.startsWith('/@fs/') ? spec.slice(5) : spec
        const cleanPath = cleanSpec.split('?')[0]
        if (!cleanPath.startsWith('/')) return null
        return state.resolvedSharedPaths.get(cleanPath) ?? null
      }
      const transformed = await transformModule(code, id, {
        onRewrite: () => recordRewritten(id),
        options: state.normalized!,
        remapSpecifier,
        rewriteShared,
        sharedClosureRoots: state.sharedClosureRoots,
      })
      return transformed ?? (entryRewrite === null ? evidence : { code, map: null })
    },
  }


  /**
   * build 下的 post 兜底改写（D6-4 / WP1）：unplugin-auto-import 等后置插件在 pre.transform
   * 之后注入的 `import { ref } from 'vue'` 必须在此补跑门面化，否则静态绑定本地副本、
   * 与协商实例形成双响应性系统（实测：ref 赋值不触发渲染）。
   * 调用方：fulgurjs:vue-post（用户插件数组内）与 fulgurjs:post-last（config() 追加、
   * 必然位于全部用户 post 插件之后——auto-import 的 vite 适配器硬编码 enforce:'post'，
   * 用户把它注册在 federation() 之后时只有 post-last 能捕获）。transformModule 幂等。
   * allowNodeModules 与 pre.transform 同判定（devSharedSelf || 纯 remote）。
   */
  async function buildFallbackTransform(
    code: string,
    id: string,
  ): Promise<{ code: string; map: null } | null> {
    if (/type=(style|template)/.test(id)) return null
    const clean = id.split('?')[0]
    const isJsLike = /\.(m|c)?[jt]sx?$/.test(clean) || clean.endsWith('.vue')
    if (!isJsLike) return null
    const quickCheck = /require\s*\(\s*["']|(?:from|import)\s*["']/.test(code)
    if (!quickCheck) return null
    const n = state.normalized!
    const isPureRemoteBuild = n.exposes.length > 0 && n.remotes.length === 0
    // MC-FIX-1（2026-10-04）：补齐与 pre.transform 完全一致的 node_modules 闸门。
    // 此前该兜底直呼 transformModule，而 allowNodeModules 只存在于 ctx 声明、
    // transformModule 从不读取——纯宿主（remotes>0、无 exposes、devSharedSelf=false）
    // 构建里 2000+ 依赖模块（vue-router/ant-design-vue/element-plus…）对 shared 键的
    // 静态导入被错误门面化。与用户 manualChunks 分组叠加后，「消费者所在组 →静态→
    // TLA 协商门面 →fallback 动态→ 消费者所在组」成 chunk 级自等待环，页面零报错死锁
    // （MES admin vue-vendor 实测，20261004）。pre 阶段闸门不动，本兜底语义对齐。
    const providerCjs = /require\s*\(\s*["']/.test(code) &&
      state.providerRoots.some((provider) => clean.startsWith(provider.root))
    const allowNodeModules = n.devSharedSelf || isPureRemoteBuild || providerCjs
    if (!isTransformableId(id, allowNodeModules)) return null
    return transformModule(code, id, {
      onRewrite: () => {
        debugLog('transform', { stage: 'post-fallback', mode: 'build', module: redactModulePath(id, n.root) })
        recordRewritten(id)
      },
      options: n,
      rewriteShared: true,
      allowNodeModules: isPureRemoteBuild || n.devSharedSelf,
      sharedClosureRoots: state.sharedClosureRoots,
    })
  }

  // 提供方构建无法知道消费方是否传入组件 props，因此不自动发射必填参数告警。
  // 消费方参数检查由分发的远程声明承担；未使用类型时需在调用处自行保证。

  const reactRefreshPublisher = createReactRefreshPublisherPlugin(state)
  const devClientCompat = createDevClientCompatPlugin(state)

  // 独立的准备钩子只提前类型任务，不改变core对共享/分包配置的合并顺序。
  return [pre, post, devClientCompat, reactRefreshPublisher, typesPreparation]
}

export default federation
export type { FederationOptions } from './options'
// 页面表元素类型：pages 表属于构建配置（fulgurjs.config.ts / hostPages 选项），
// 配置文件按四入口合同从包根取类型（模板与快速开始的实际用法；此前仅 /vue、/react
// 导出，配置文件从包根 import 必 TS2614）。
export type { PageRouteLike } from './pages'
