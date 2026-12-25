/**
 * 代码改写器（dev 与 prod 共用，保证两环境行为一致）。
 *
 * 架构（v2：绑定门面）：
 * 1. shared 依赖的静态导入 → 保留 import 语句形态，仅把 specifier 原位替换为"绑定门面"虚拟模块
 *    （门面内做 loadShare 协商并转发所请求的绑定；消费方保持同步求值——
 *     兼容 auto-import / qiankun 等会在其后注入 import 的插件，也不改变大型工程循环依赖的求值顺序）
 * 2. shared 的动态导入 / 命名空间导入 → `loadShare(...)`（TLA，仅这两种少见形态落在消费方）
 * 3. remote 导入（'remote-a/Button'）→ 绑定门面（静态）/ `loadRemote(...)`（动态）
 */
import { init as initLexer, parse } from 'es-module-lexer'
import MagicString from 'magic-string'
import { transform as parseTypeScript } from 'esbuild'
import path from 'node:path'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import type { NormalizedOptions, NormalizedShared } from './options'
import { SHARED_FACADE_PREFIX } from './options'
import { INIT_MODULE_MARKER } from './virtual'

let lexerReady: Promise<unknown> | null = null
function ensureLexer() {
  lexerReady ??= initLexer
  return lexerReady
}

/** 在分析副本中标记导入，再让 TS 解析器擦除类型；保留下来的标记才是运行时调用。
 * 不靠 typeof/冒号猜测类型位置，不改最终源码，也不解析或下载目标模块。
 */
async function runtimeDynamicImportStarts(
  code: string,
  id: string,
  imports: Awaited<ReturnType<typeof parse>>[0],
): Promise<Set<number> | null> {
  const clean = id.split('?')[0]
  const typed = /\.[cm]?tsx?$/i.test(clean) || /[?&]lang\.tsx?(?:&|$)/i.test(id)
  if (!typed) return null
  const source = new MagicString(code)
  const starts = new Map<string, number>()
  for (const item of imports) {
    if (item.d < 0 || item.n === undefined) continue
    const marker = `fulgurjs-type-analysis:${item.ss}`
    source.overwrite(item.s, item.e, JSON.stringify(marker))
    starts.set(marker, item.ss)
  }
  if (starts.size === 0) return new Set()
  const result = await parseTypeScript(source.toString(), {
    loader: /\.tsx(?:$|[?&])/i.test(id) ? 'tsx' : 'ts',
    target: 'esnext', jsx: 'preserve', treeShaking: false,
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
  })
  const runtime = new Set<number>()
  for (const item of parse(result.code)[0]) {
    const start = item.n === undefined ? undefined : starts.get(item.n)
    if (item.d >= 0 && start !== undefined) runtime.add(start)
  }
  return runtime
}

function splitNamedImportBindings(inner: string): string[] {
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    if (inner.startsWith('/*', i)) {
      const end = inner.indexOf('*/', i + 2)
      i = end < 0 ? inner.length : end + 1
    } else if (inner.startsWith('//', i)) {
      const end = inner.indexOf('\n', i + 2)
      i = end < 0 ? inner.length : end
    } else if (inner[i] === ',') {
      parts.push(inner.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(inner.slice(start).trim())
  return parts.filter(Boolean)
}

/** 浏览器公开入口 → expose 目标的内部代理门面（dev 转换用；见 virtual.ts genApiFacade） */
const ENTRY_FACADES: Record<string, string> = {
  '@fulgurjs/federation/runtime': 'virtual:fulgurjs-api-facade',
  '@fulgurjs/federation/vue': 'virtual:fulgurjs-api-facade-vue',
  '@fulgurjs/federation/react': 'virtual:fulgurjs-api-facade-react',
}

/**
 * 开发态将公开入口的静态 schema 绑定拆出，并让 expose 使用页面级代理。
 * 覆盖浏览器入口（/runtime、/vue、/react 统一三类）：remoteSchema 绑定拆到虚拟 schema 模块，
 * expose 目标整条导入改写到对应框架门面；宿主端导入保持原 specifier（node_modules 包）。
 */
export async function rewriteRuntimeEntryImports(code: string, exposeTarget: boolean): Promise<string | null> {
  if (
    !code.includes('@fulgurjs/federation/runtime') &&
    !code.includes('@fulgurjs/federation/vue') &&
    !code.includes('@fulgurjs/federation/react')
  ) return null
  await ensureLexer()
  const [imports] = parse(code)
  const out = new MagicString(code)
  let changed = false
  for (const imp of imports) {
    const facade = ENTRY_FACADES[imp.n ?? '']
    if (!facade || imp.d !== -1) continue
    const statement = code.slice(imp.ss, imp.se)
    if (/^\s*import\s+type\b/.test(statement)) continue
    const destination = exposeTarget ? facade : imp.n!
    const braces = statement.match(/\{([\s\S]*?)\}/)
    if (braces && /^\s*import\b/.test(statement)) {
      const parts = splitNamedImportBindings(braces[1])
      const normalized = parts.map((x) => x.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').trim())
      const schema = normalized.filter((x) => /^remoteSchema(?:\s+as\s+[A-Za-z_$][\w$]*)?$/.test(x))
      if (schema.length) {
        const rest = parts.filter((_, i) => !schema.includes(normalized[i]))
        const before = statement.slice(0, statement.indexOf('{')).trim()
        const defaultBinding = before.replace(/^import\s*/, '').replace(/,\s*$/, '').trim()
        const replacement = [
          ...(rest.length || defaultBinding ? [`import ${defaultBinding ? defaultBinding + (rest.length ? ', ' : '') : ''}${rest.length ? `{ ${rest.join(', ')} }` : ''} from ${JSON.stringify(destination)};`] : []),
          `import { ${schema.join(', ')} } from "virtual:fulgurjs-remote-schema";`,
        ].join('\n')
        const end = code[imp.se] === ';' ? imp.se + 1 : imp.se
        out.overwrite(imp.ss, end, replacement)
        changed = true
        continue
      }
    }
    if (exposeTarget) {
      out.overwrite(imp.s, imp.e, destination)
      changed = true
    }
  }
  return changed ? out.toString() : null
}

/**
 * 判断被 transform 的文件是否为 exposes 目标源文件（联邦远程页面的入口）。
 * exposes 声明可省略扩展名（'./src/x' → x.ts/.vue/...），故逐个候选扩展名比对；
 * cleanPath 已剥离 query（.vue 的 script 子请求 clean 后与主请求同路径，同样命中）。
 */
export function isExposeTargetFile(cleanPath: string, root: string, exposes: { import: string }[]): boolean {
  const normalizedClean = cleanPath.replace(/\\/g, '/')
  const normalizedRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
  for (const e of exposes) {
    const raw = e.import.replace(/\\/g, '/')
    const abs = /^(?:\/|[A-Za-z]:\/)/.test(raw)
      ? path.posix.normalize(raw)
      : path.posix.normalize(`${normalizedRoot}/${raw.replace(/^\.\//, '')}`)
    if (normalizedClean === abs) return true
    for (const ext of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue']) {
      if (normalizedClean === abs + ext) return true
    }
  }
  return false
}

/**
 * D.1 守卫报错文案（三段式：现象 → 根因 → 修法）。
 * exposes 目标文件静态导入虚拟运行时是明确误用：该文件必然被宿主跨源加载，
 * 导入会改由远程 dev server 求值，在远程模块图内实例化第二份运行时副本，
 * 破坏渲染上下文（resolveComponent / withDirectives / ref owner 告警、内容区空白）。
 */

interface SharedMatcher {
  exact: Map<string, NormalizedShared>
  prefixes: Array<{ prefix: string; item: NormalizedShared }>
}

function buildSharedMatcher(shared: NormalizedShared[]): SharedMatcher {
  const exact = new Map<string, NormalizedShared>()
  const prefixes: Array<{ prefix: string; item: NormalizedShared }> = []
  for (const s of shared) {
    // 别名（configKey / import / packageName）都指向同一共享项：
    // 覆盖 vue 等插件注入的 helper import（如 remote-b 场景下 helper 从 'vue' 导入）
    for (const alias of s.aliases) {
      if (!exact.has(alias)) exact.set(alias, s)
    }
    if (s.configKey.endsWith('/')) prefixes.push({ prefix: s.configKey, item: s })
  }
  return { exact, prefixes }
}

function matchShared(spec: string, matcher: SharedMatcher): NormalizedShared | null {
  const exact = matcher.exact.get(spec)
  if (exact) return exact
  for (const p of matcher.prefixes) {
    if (spec.startsWith(p.prefix)) return p.item
  }
  return null
}

/** loadShare 调用参数序列化（运行时协商所需的全部 webpack 语义）。fallbackUrl 覆盖默认的命名空间门面地址 */
export function serializeShareCallForFacade(item: NormalizedShared, fallbackUrl?: string): string {
  const opts: string[] = []
  opts.push(`shareScope: ${JSON.stringify(item.shareScope)}`)
  opts.push(`shareKey: ${JSON.stringify(item.shareKey)}`)
  if (item.requiredVersion !== false) opts.push(`requiredVersion: ${JSON.stringify(item.requiredVersion)}`)
  if (item.singleton) opts.push('singleton: true')
  if (item.strictVersion) opts.push('strictVersion: true')
  opts.push(`localVersion: ${JSON.stringify(item.version)}`)
  if (item.import !== false) {
    const facadeUrl = fallbackUrl ?? SHARED_FACADE_PREFIX + item.shareKey
    opts.push(`fallback: () => import(${JSON.stringify(facadeUrl)})`)
  }
  return `__fulgurjs_loadShare(${JSON.stringify(item.shareKey)}, { ${opts.join(', ')} })`
}

function serializeShareCall(item: NormalizedShared, devUrls?: TransformContext['devUrls']): string {
  const opts: string[] = []
  opts.push(`shareScope: ${JSON.stringify(item.shareScope)}`)
  opts.push(`shareKey: ${JSON.stringify(item.shareKey)}`)
  if (item.requiredVersion !== false) opts.push(`requiredVersion: ${JSON.stringify(item.requiredVersion)}`)
  if (item.singleton) opts.push('singleton: true')
  if (item.strictVersion) opts.push('strictVersion: true')
  opts.push(`localVersion: ${JSON.stringify(item.version)}`)
  if (item.import !== false) {
    const facadeUrl = devUrls ? devUrls.namespaceFacade(item.shareKey) : SHARED_FACADE_PREFIX + item.shareKey
    opts.push(`fallback: () => import(${JSON.stringify(facadeUrl)})`)
  }
  return `__fulgurjs_loadShare(${JSON.stringify(item.shareKey)}, { ${opts.join(', ')} })`
}

interface Binding {
  imported: string
  local: string
  isDefault: boolean
}

function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

function parseBindings(inner: string): Binding[] {
  const out: Binding[] = []
  for (const piece of stripComments(inner).split(',')) {
    const raw = piece.trim()
    if (!raw) continue
    if (/^type\s/.test(raw)) continue // inline type 标识符
    const asMatch = raw.match(/^(.*?)\s+as\s+(.+)$/)
    const imported = asMatch ? asMatch[1].trim() : raw
    const local = asMatch ? asMatch[2].trim() : raw
    out.push({ imported, local, isDefault: imported === 'default' })
  }
  return out
}

/** 解析 `import <clause> from` 中的 clause（已去掉 'from' 尾巴） */
function parseImportClause(clause: string) {
  const nsMatch = clause.match(/\*\s+as\s+(\w+)/)
  const braceStart = clause.indexOf('{')
  const bindings = braceStart !== -1 ? parseBindings(clause.slice(braceStart + 1, clause.lastIndexOf('}'))) : null
  let head = clause.replace(/^\s*import\s*/, '')
  if (braceStart !== -1) head = head.slice(0, head.indexOf('{'))
  if (nsMatch) head = head.slice(0, head.indexOf('*'))
  const defaultLocal = head.replace(/,\s*$/, '').trim() || null
  return { ns: nsMatch?.[1] ?? null, bindings, defaultLocal }
}

export interface TransformContext {
  options: NormalizedOptions
  /** dev post 阶段：把 vite 依赖预构建 URL 映射回包名；prod 直接用原始 specifier */
  remapSpecifier?: (spec: string) => string | null
  /** 是否改写本应用源码中的 shared 导入（dev 宿主为 false，remote/build 为 true） */
  rewriteShared: boolean
  /**
   * 是否改写 node_modules 内的模块（远程应用需要：依赖包（element-plus 等）对 shared 键的
   * 导入也必须走门面，否则依赖 chunk 内联本地 shared 副本，与宿主形成双运行时——
   * 典型症状：宿主渲染远程组件时 element-plus 的 renderSlot 读到 null 实例）。
   * dev 下配合 optimizeDeps.exclude 使用（预构建产物内联代码无法改写）。
   */
  allowNodeModules?: boolean
  /**
   * build 专用：CJS/UMD 文本里的 require(<shared>) 重定向到 CJS 垫片虚拟模块
   * （赶在 vite:commonjs 转换前，防依赖子树内联第二份 vue 运行时）。
   * dev 不启用——dev 的 CJS 依赖走 optimizeDeps 预构建外部化。
   */
  cjsRequireRewrite?: boolean
  /**
   * D6：shared 键本体闭包目录（仅 devSharedSelf 宿主传入；纯 remote 不传，行为不变）。
   * 闭包内的模块（如 vue-router 包内部）对 shared 键的导入不做门面化：同一 provide 闭包
   * 天然同实例，静态引用即可。若也门面化，会形成「门面 chunk fallback 动态 import 本体
   * chunk + 本体 chunk 内消费方静态 import 门面 chunk」的 TLA 混合环 → 页面死锁（零报错）。
   */
  sharedClosureRoots?: Array<{ root: string; keys: Set<string> }>
  /** dev post 阶段：生成的运行时/门面引用必须是最终 URL（importAnalysis 已跑过） */
  devUrls?: {
    runtime: string
    namespaceFacade: (shareKey: string) => string
    bindingFacade: (facadeId: string) => string
  }
  /**
   * WP1：改写生效时回调一次（index.ts 据此登记已改写模块；后续该模块内新出现的裸
   * shared specifier = 后置插件注入，由 resolveId 期兜底改道，见 index.ts resolveId）。
   */
  onRewrite?: () => void
}

export interface TransformResult {
  code: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  map: any
}

const JS_EXT_RE = /\.(m|c)?[jt]sx?$/

/** D6：当前模块是否位于任一 shared 键的本体闭包目录内（即它是某个 provide 键的本体文件） */
function inSharedClosure(
  moduleId: string,
  roots?: Array<{ root: string; keys: Set<string> }>,
): boolean {
  if (!roots || roots.length === 0) return false
  return roots.some((r) => moduleId.startsWith(r.root))
}

export function isTransformableId(id: string, allowNodeModules = false): boolean {
  const clean = id.split('?')[0]
  // 插件自身的虚拟模块（门面/垫片/运行时）不参与改写：相对路径 share 键带 .ts/.js
  // 扩展时（virtual:fulgurjs-shared:./src/x.ts），虚拟 id 会通过下方扩展名检查——
  // 门面内的 `export * from '<相对 share>'` 即被自家 transform 拒绝（20261001 实测）。
  if (clean.startsWith('virtual:fulgurjs-')) return false
  if (!JS_EXT_RE.test(clean) && !clean.endsWith('.vue')) return false
  if (clean.includes('node_modules') && !allowNodeModules) return false
  return true
}

/**
 * 判定模块是否已含插件生成物（代理化运行时导入 / 改写助手 / 构建入口 init 注入）。
 * post 阶段据此跳过，防双重生成。不能按「含 virtual:fulgurjs-runtime 字样」一刀切：
 * 用户源码本可合法直接导入该虚拟模块（README §2 标准用法），同文件再写远程导入属正常混用
 * （回归：宿主页面混用两者时远程导入被跳过改写，vite:import-analysis 报 500）。
 */
export function isPluginProcessedModule(code: string): boolean {
  return (
    code.includes('virtual:fulgurjs-runtime-proxy') ||
    code.includes('__fulgurjs_loadRemote') ||
    code.includes('__fulgurjs_loadShare') ||
    code.includes(INIT_MODULE_MARKER)
  )
}

/**
 * 绑定门面注册表：完整绑定集不入 id（避免产物文件名超长），仅登记短签名。
 * transform 时注册，load 时反查。
 */
const facadeRegistry = new Map<string, { bindings: string[]; shareKey?: string; remoteName?: string; exposeName?: string }>()

function shortSig(kind: string, key: string, bindings: string[]): string {
  // 签名必须确定性：同 key+绑定集恒得同签名。dev 下签名进入源码转换产物并被
  // moduleGraph/浏览器持有，若掺入进程内状态（自增序号），dev server 重启或模块
  // 重转换后签名漂移，旧引用全部 404（element-plus 源码经改写管线时必现）
  const full = kind + '|' + key + '|' + bindings.join('|')
  let h = 5381
  for (let i = 0; i < full.length; i++) h = ((h << 5) + h + full.charCodeAt(i)) | 0
  // 绑定集长度入签名，降低不同绑定集哈希碰撞同 id 的概率
  const id = (h >>> 0).toString(36) + bindings.length.toString(36)
  facadeRegistry.set(id, kind === 'shared' ? { bindings, shareKey: key } : { bindings, remoteName: key })
  return id
}

export function getFacadeEntry(id: string) {
  return facadeRegistry.get(id)
}

/** 绑定门面虚拟 id：共享键 + 短签名（消费方 import 语句直接指向它） */
function canonicalBindings(bindings: string[]): string[] {
  const names = new Set<string>()
  let hasDefault = false
  for (const bRaw of bindings) {
    if (bRaw === 'default') {
      hasDefault = true
      continue
    }
    const asMatch = bRaw.match(/^(.*?)\s+as\s+(.+)$/)
    names.add((asMatch ? asMatch[1] : bRaw).trim())
  }
  if (names.size > 0) return [...names].sort()
  // 纯 default（import X from / export { default as X } from）：必须保留非空签名——
  // 空签名会退化为无 ?f= 的本地 provider 门面（直连本应用副本、绕过 loadShare 协商），
  // 远程消费方即出现单例双实例（20261001 补修轮实测发现）。genBindingFacade 对 default
  // 绑定仅产出 export default（unwrap 转发），命名绑定为空不影响其他消费方复用同门面。
  return hasDefault ? ['default'] : []
}

function bindingFacadeId(item: NormalizedShared, bindings: string[]): string {
  const canonical = canonicalBindings(bindings)
  const sig = canonical.length ? `?f=${shortSig('shared', item.shareKey, canonical)}` : ''
  return `${SHARED_FACADE_PREFIX}${item.shareKey}${sig}`
}

function facadeSpecFor(ctx: TransformContext, item: NormalizedShared, bindings: string[]): string {
  const id = bindingFacadeId(item, bindings)
  return ctx.devUrls ? ctx.devUrls.bindingFacade(id) : id
}

function remoteBindingFacadeId(remoteName: string, exposeName: string, bindings: string[]): string {
  const canonical = canonicalBindings(bindings)
  const sig = canonical.length ? `?f=${shortSig('remote', `${remoteName}/${exposeName}`, canonical)}` : ''
  return `${SHARED_FACADE_PREFIX}__remote__${remoteName}/${exposeName}${sig}`
}

function remoteFacadeSpecFor(
  ctx: TransformContext,
  remoteName: string,
  exposeName: string,
  bindings: string[],
): string {
  const id = remoteBindingFacadeId(remoteName, exposeName, bindings)
  return ctx.devUrls ? ctx.devUrls.bindingFacade(id) : id
}

/** 主改写函数。返回 null 表示无需改写 */
export async function transformModule(
  code: string,
  id: string,
  ctx: TransformContext,
): Promise<TransformResult | null> {
  const { options } = ctx
  const clean = id.split('?')[0].replace(/^\0/, '')
  // 声明文件描述类型，不包含运行时导入；业务 glob 误收集时也不能改写其类型语法。
  if (/\.d\.[cm]?ts$/i.test(clean)) return null
  // 插件生成的虚拟模块（pre/post 两个钩子都会到达这里）一律不改写：相对路径 share 键
  // 带 .ts/.js 扩展时虚拟 id 能通过扩展名检查（含 \0 前缀形态），门面内的 export *
  // 即被自家 transform 拒绝
  if (clean.startsWith('virtual:fulgurjs-')) return null
  if (options.shared.length === 0 && options.remotes.length === 0) return null

  // 快速预检：源码必须包含某个 shared 键或 remote 键，否则跳过（性能）
  const candidates: string[] = []
  for (const s of options.shared) candidates.push(s.configKey.replace(/\/$/, ''))
  for (const r of options.remotes) candidates.push(r.key)
  if (!candidates.some((c) => code.includes(c))) return null

  // ---- CJS/UMD 依赖的 require(<shared>) 重定向（avue UMD、element-plus lib 等）----
  // 必须赶在 vite:commonjs 转换之前：commonjs 会把 require("vue") 解析为本地模块导入，
  // 把整条依赖子树钉死在第二份 vue 运行时上（联邦渲染即 'ce'/renderSlot null 崩溃）。
  // 这里把 require("vue") 重写为 require("virtual:fulgurjs-cjs-ns:vue")——保持 require 调用
  // 形态，commonjs 插件才会继续转换本模块（ESM import 前置会把文件变成 mixed 而被跳过，
  // module.exports 语义即断裂），并对垫片虚拟模块做 CJS→ESM interop。
  // 提供闭包的自引用保持原生 require；跨共享键（react-dom → react）仍走同步垫片，
  // 否则宿主 renderer 固定本地 React，而组件可能协商到远程 React，破坏单例身份。
  // 仅 build 启用；dev 的 CJS 依赖走 optimizeDeps 预构建（fulgurjs:optimize-shared-external）。
  if (ctx.cjsRequireRewrite && /require\s*\(\s*["']/.test(code)) {
    const sharedByAlias = new Map<string, NormalizedShared>()
    for (const s of options.shared) {
      if (s.import === false) continue
      for (const a of s.aliases) if (!a.includes('/')) sharedByAlias.set(a, s)
    }
    let cjsEdited = false
    for (const [alias, item] of sharedByAlias) {
      if (ctx.sharedClosureRoots?.some((root) => clean.startsWith(root.root) && root.keys.has(item.shareKey))) continue
      const re = new RegExp(`require\\((["'])${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\)`, 'g')
      if (!re.test(code)) continue
      code = code.replace(re, `require(${JSON.stringify(`virtual:fulgurjs-cjs-ns:${item.shareKey}`)})`)
      cjsEdited = true
    }
    if (!cjsEdited) return null
    // 继续走 ESM 词法分析无意义（CJS 文本），直接以纯文本改写结果返回
    ctx.onRewrite?.()
    return { code, map: null }
  }

  await ensureLexer()
  let imports: Awaited<ReturnType<typeof parse>>[0]
  try {
    ;[imports] = parse(code)
  } catch {
    return null
  }

  const runtimeImports = await runtimeDynamicImportStarts(code, id, imports)
  const matcher = ctx.rewriteShared ? buildSharedMatcher(options.shared) : null
  const remotesByKey = new Map(options.remotes.map((r) => [r.key, r]))
  const s = new MagicString(code)
  let edited = false
  let usesRuntimeHelpers = false
  const tlaLines: string[] = [] // namespace / export * as 等少见形态的 TLA 兜底
  let tempIdx = 0
  const genTemp = () => `__fulgurjs_m${tempIdx++}`

  const remap = (spec: string): string => ctx.remapSpecifier?.(spec) ?? spec

  const remoteExposeName = (spec: string, remoteKey: string): string | null => {
    if (!spec.startsWith(`${remoteKey}/`)) return null
    const exposeRaw = spec.slice(remoteKey.length + 1)
    if (!exposeRaw) return null
    return exposeRaw.startsWith('.') ? exposeRaw : `./${exposeRaw}`
  }

  const bindingsOf = (clause: ReturnType<typeof parseImportClause>): string[] => [
    ...(clause.defaultLocal ? ['default'] : []),
    ...(clause.bindings ?? []).map((b) => (b.imported === b.local ? b.imported : `${b.imported} as ${b.local}`)),
  ]

  /** namespace / export * as 等 TLA 兜底：生成 await loadShare/loadRemote 声明 */
  const genTlaOverwrite = (
    stmtStart: number,
    stmtEnd: number,
    shared: NormalizedShared | null,
    remoteName: string | null,
    exposeName: string | null,
    clauseRaw: string,
    clause: ReturnType<typeof parseImportClause>,
  ) => {
    usesRuntimeHelpers = true
    const call = shared
      ? serializeShareCall(shared, ctx?.devUrls)
      : `__fulgurjs_loadRemote(${JSON.stringify(`${remoteName}/${exposeName}`)})`
    const nsAs = clauseRaw.match(/export\s+\*\s+as\s+(\w+)\s+from/)
    if (nsAs) {
      s.overwrite(stmtStart, stmtEnd, `const ${nsAs[1]} = await ${call};\nexport { ${nsAs[1]} };`)
      return
    }
    if (!clause.ns && !clause.bindings && !clause.defaultLocal) {
      s.overwrite(stmtStart, stmtEnd, `await ${call};`)
      return
    }
    const tmp = genTemp()
    const parts: string[] = [`${tmp} = await ${call}`]
    if (clause.ns) parts.push(`${clause.ns} = ${tmp}`)
    if (clause.defaultLocal) parts.push(`${clause.defaultLocal} = __fulgurjsU(${tmp})`)
    const named = clause.bindings?.filter((b) => !b.isDefault) ?? []
    if (named.length) {
      const destructure = named.map((b) => (b.imported === b.local ? b.local : `${b.imported}: ${b.local}`))
      parts.push(`{ ${destructure.join(', ')} } = ${tmp}`)
    }
    for (const b of clause.bindings?.filter((x) => x.isDefault) ?? []) {
      parts.push(`${b.local} = __fulgurjsU(${tmp})`)
    }
    s.overwrite(stmtStart, stmtEnd, `const ${parts.join(', ')}`)
  }

  for (const imp of imports) {
    const { d } = imp
    if (d === -2) continue // import.meta

    if (d === -1) {
      // 静态 import / export-from
      const rawSpec = code.slice(imp.s, imp.e).replace(/['"]/g, '')
      const spec = remap(rawSpec)
      const stmtStart = imp.ss
      let stmtEnd = imp.se
      while (code[stmtEnd] === ';') stmtEnd++

      const head = code.slice(stmtStart, stmtStart + 24)
      if (/^\s*(import|export)\s+type[\s{]/.test(head)) continue // 仅类型导入

      const matched = matcher ? matchShared(spec, matcher) : null
      // D6：本模块若位于任一 shared 键的本体闭包内，其对 shared 键的导入跳过门面化（见 ctx 注释）
      const shared =
        matched && inSharedClosure(clean, ctx.sharedClosureRoots) ? null : matched
      const firstSeg = spec.split('/')[0]
      const remote = remotesByKey.get(firstSeg)
      const exposeName = remote ? remoteExposeName(spec, remote.key) : null

      if (!shared && !(remote && exposeName)) continue
      edited = true

      // ss..s 覆盖 `import ... from '`（含开头引号），解析子句
      const clauseRaw = code.slice(stmtStart, imp.s).replace(/['"]\s*$/, '')
      const isImport = clauseRaw.trimStart().startsWith('import')
      const clause = parseImportClause(clauseRaw.replace(/\bfrom\s*$/, ''))

      // namespace / export * as：需要完整命名空间 → TLA 兜底（少见形态）
      if (clause.ns || /export\s+\*\s+as\s+\w+\s+from/.test(clauseRaw)) {
        genTlaOverwrite(stmtStart, stmtEnd, shared, remote?.name ?? null, exposeName, clauseRaw, clause)
        continue
      }

      if (!isImport) {
        // export { a, b } from 'shared'
        const inner = clauseRaw.slice(clauseRaw.indexOf('{') + 1, clauseRaw.lastIndexOf('}'))
        if (/export\s+\*/.test(clauseRaw) && !clauseRaw.includes('{')) {
          // 通配符转发层展开（vue-demi 等常见形态）：构建期从 shared 包入口静态收集导出名，
          // 把 `export * from 'vue'` 改写为显式命名导出的门面转发。收集失败（入口缺失/
          // 过深转发）保留原硬报错——宁可采用明确修法也不交付静默缺导出的产物。
          const names = collectPackageExportNames(spec, id)
          if (names && names.length > 0) {
            const facadeSpec = shared
              ? facadeSpecFor(ctx, shared, names)
              : remoteFacadeSpecFor(ctx, remote!.name, exposeName!, names)
            s.overwrite(stmtStart, stmtEnd, `export { ${names.join(', ')} } from ${JSON.stringify(facadeSpec)}`)
            continue
          }
          throw new Error(
            `[fulgurjs] 共享模块不支持 "export * from '${spec}'"：ESM 无法为动态协商的模块创建通配符导出绑定。` +
              `请改为明确列出名称："export { a, b } from '${spec}'"。`,
          )
        }
        const bindings = parseBindings(inner).map((b) => (b.imported === 'default' ? 'default' : b.imported))
        const facadeSpec = shared
          ? facadeSpecFor(ctx, shared, bindings)
          : remoteFacadeSpecFor(ctx, remote!.name, exposeName!, bindings)
        s.overwrite(imp.s, imp.e, facadeSpec)
        continue
      }

      // 静态 import：保留整条语句，仅原位替换 specifier → 绑定门面
      const facadeSpec = shared
        ? facadeSpecFor(ctx, shared, bindingsOf(clause))
        : remoteFacadeSpecFor(ctx, remote!.name, exposeName!, bindingsOf(clause))
      s.overwrite(imp.s, imp.e, facadeSpec)
      continue
    }

    // 动态 import('...')：d 指向左括号，s/e 为带引号的字符串字面量
    const specExpr = code.slice(imp.s, imp.e).trim()
    const literal = specExpr.match(/^['"](.*)['"]$/s)
    if (!literal) continue
    if (runtimeImports && !runtimeImports.has(imp.ss)) continue
    const spec = remap(literal[1])
    const matched = matcher ? matchShared(spec, matcher) : null
    const shared =
      matched && inSharedClosure(clean, ctx.sharedClosureRoots) ? null : matched
    const firstSeg = spec.split('/')[0]
    const remote = remotesByKey.get(firstSeg)
    const exposeName = remote ? remoteExposeName(spec, remote.key) : null

    if (!shared && !(remote && exposeName)) continue
    edited = true
    usesRuntimeHelpers = true
    const callStart = code.lastIndexOf('import', d)
    const closeParen = code.indexOf(')', imp.e)
    if (shared) {
      // 动态导入返回完整命名空间 → loadShare（Promise 语义一致）
      s.overwrite(callStart, closeParen + 1, serializeShareCall(shared, ctx?.devUrls))
    } else if (remote && exposeName) {
      s.overwrite(
        callStart,
        closeParen + 1,
        `__fulgurjs_loadRemote(${JSON.stringify(`${remote.name}/${exposeName}`)})`,
      )
    }
  }

  if (!edited) return null
  ctx.onRewrite?.()

  if (usesRuntimeHelpers) {
    const runtimeSpec = JSON.stringify(ctx.devUrls?.runtime ?? 'virtual:fulgurjs-runtime')
    s.prepend(
      `import { loadShare as __fulgurjs_loadShare, loadRemote as __fulgurjs_loadRemote, unwrapDefault as __fulgurjsU } from ${runtimeSpec};\n`,
    )
  }
  // 不生成 sourcemap：hires 映射在 3 万模块级工程会占用数 GB 内存；本插件仅做语句级改写
  return { code: s.toString(), map: null }
}

// ── 通配符转发层展开（2026-10-22 构建 BI-FIX）：`export * from '<shared>'` 的静态展开 ──
//
// 背景：vue-demi 等转发包（pinia/@vueuse/vxe 等的传递依赖）用 `export * from 'vue'`
// 转出全部 Vue API。此类模块进入 expose 门面改写闭包时，ESM 无法为动态协商的共享模块
// 创建通配符绑定，此前直接硬报错（用户只能手工改第三方包）。构建期 shared 包的入口与
// 导出面是静态已知的——这里从被改写模块出发解析 shared 包入口，收集其命名导出（不含
// default：`export *` 语义本就不转出 default），把通配符改写为显式命名门面转发。
// 收集失败时保留原硬报错（明确修法），不静默交付缺导出的产物。

const packageExportNamesCache = new Map<string, string[] | null>()

/** 解析包的 ESM 入口（package.json 的 exports.import 优先，module/main 兜底）；裸 resolve 走 require 条件会拿到 CJS，故必须经 package.json 判入口 */
function resolveEsmEntryFrom(spec: string, fromFile: string): string | null {
  try {
    const req = createRequire(fromFile)
    const pkgJsonPath = req.resolve(`${spec}/package.json`)
    const pkgRoot = path.dirname(pkgJsonPath)
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'))
    const exportsField = (pkg.exports as Record<string, unknown> | undefined)?.['.']
    let entry: string | undefined
    if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
      const cond = exportsField as { import?: unknown; module?: unknown; default?: unknown }
      const picked = cond.import ?? cond.module ?? cond.default
      if (typeof picked === 'string') entry = picked
      else if (picked && typeof picked === 'object') {
        const inner = picked as { node?: unknown; default?: unknown }
        const leaf = inner.default ?? inner.node
        if (typeof leaf === 'string') entry = leaf
      }
    }
    if (!entry) entry = (pkg.module as string) || (pkg.main as string) || 'index.js'
    return path.resolve(pkgRoot, entry)
  } catch {
    return null
  }
}

/** 解析 shared 包入口文件路径（从被改写模块出发） */
function resolvePackageEntry(spec: string, importerFile: string): string | null {
  return resolveEsmEntryFrom(spec, importerFile)
}

/** 扫描单个 ESM 文件的命名导出；`export * from '...'`（相对与包名）递归收集 */
function scanEsmNamedExports(file: string, depth: number, seen: Set<string>): { names: Set<string>; reExports: string[] } {
  const names = new Set<string>()
  const reExports: string[] = []
  if (seen.has(file) || depth > 4) return { names, reExports }
  seen.add(file)
  let code: string
  try {
    code = fs.readFileSync(file, 'utf-8')
  } catch {
    return { names, reExports }
  }
  // export { a, b as c } [from ...]（无 from 时为本地导出，同样计入名字面）
  for (const m of code.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const seg = part.trim()
      if (!seg) continue
      const asMatch = seg.match(/^(?:\w+|\$[\w$]+|default)\s+as\s+([\w$]+)$/)
      if (asMatch) {
        // import 语义的 "x as y"：对外名字是 y；default as X 需要排除（export * 不转出 default）
        if (!/^default\s+as\s/.test(seg)) names.add(asMatch[1])
      } else if (/^(?:\w+|\$[\w$]+|default)$/.test(seg) && seg !== 'default') {
        names.add(seg)
      } else if (/^default$/.test(seg)) {
        // export { default } 本地形态不常见于转发层；忽略（default 不经通配符语义）
      }
    }
  }
  // export * from '...'：相对路径直接递归；包名转发（如 vue → @vue/runtime-dom）经
  // createRequire 从当前文件解析后递归（同包内部转发链是 shared 本体的一部分）
  for (const m of code.matchAll(/export\s*\*\s*from\s*['"]([^'"]+)['"]/g)) {
    const spec = m[1]
    if (spec.startsWith('.')) {
      reExports.push(path.resolve(path.dirname(file), spec))
    } else {
      const esmEntry = resolveEsmEntryFrom(spec, file)
      if (esmEntry) reExports.push(esmEntry)
    }
  }
  // 声明式导出（dist 打包通常不用，兜底）
  for (const m of code.matchAll(/export\s+(?:const|let|var|function|class)\s+([\w$]+)/g)) names.add(m[1])
  return { names, reExports }
}

/** 收集 shared 包的命名导出（含 default:false 语义）；失败返回 null */
function collectPackageExportNames(spec: string, importerFile: string): string[] | null {
  const cacheKey = `${spec}|${importerFile}`
  if (packageExportNamesCache.has(cacheKey)) return packageExportNamesCache.get(cacheKey) ?? null
  let result: string[] | null = null
  const entry = resolvePackageEntry(spec, importerFile)
  if (entry) {
    const seen = new Set<string>()
    const all = new Set<string>()
    let queue: string[] = [entry]
    let depth = 0
    while (queue.length && depth <= 4) {
      const next: string[] = []
      for (const f of queue) {
        const { names, reExports } = scanEsmNamedExports(f, depth, seen)
        for (const n of names) all.add(n)
        next.push(...reExports)
      }
      queue = next
      depth++
    }
    result = all.size > 0 ? [...all].sort() : null
  }
  packageExportNamesCache.set(cacheKey, result)
  return result
}
