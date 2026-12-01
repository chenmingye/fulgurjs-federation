/**
 * fulgurjs 浏览器运行时内核。
 *
 * 设计要点（与 webpack MF 语义对齐）：
 * - share scope 为普通对象：scopeName -> name -> version -> { get, from, eager, loaded }，
 *   容器 init 时按引用"收养"传入的 scope map，双向供给、兄弟 remote 互享。
 * - 版本裁决：满足 requiredVersion 的最高版本胜出；已注册/已加载版本永不替换（first-wins）；
 *   singleton 冲突警告并使用唯一实例；strictVersion 冲突抛错。
 * - 页面级单例：通过 globalThis.__FULGURJS_RUNTIME__ 保证宿主与远程各自打包的运行时副本
 *   在同一页面只实例化一次。
 * - 自包含容器协议：remoteEntry 导出 { name, init(shareScopeMap), get(module) }，不 import 运行时。
 */
import { satisfies, compareVersions } from '../semver'
import { FgError, ErrorCodes, markRemoteErrorReported, diagnosticUrl, diagnosticMessage } from './errors'
import { RUNTIME_VERSION } from '../version'
// 类型-only 包自引用（编译期擦除，无运行时导入）：远程类型注册表声明在公共 /runtime
// 入口。必须用包名而非相对路径——各入口的 dts 打包会把相对引用内联成私有副本，
// 注册表增强（declare module '@fulgurjs/federation/runtime'）就到不了这些副本；
// 包自引用 + tsup --external 让 dist 里各入口共享同一个可增强接口声明。
import type { FgStaticEntry, FgRemoteModule, FgTypeAuto } from '@fulgurjs/federation/internal/registry.js'

export interface ShareEntry {
  version: string
  get: () => Promise<any>
  from: string
  eager: boolean
  loaded?: boolean
  /** 首次 loadShare 成功后缓存的实例值；getLoadedShare 同步查询与 CJS 垫片依赖它 */
  value?: any
  /** 进行中的 get()：并发 loadShare 共享同一次加载，落定后清除（失败后允许重新加载） */
  pendingGet?: Promise<any>
}

export type ShareScope = Record<string, Record<string, ShareEntry>>
export type ShareScopeMap = Record<string, ShareScope>

export interface RemoteConfig {
  name: string
  entry: string
  shareScope?: string
  /**
   * 加载超时 ms，默认 15000。注意：超时只代表"调用方不再等待"，浏览器不会取消已发出的
   * 动态 import——下一次调用复用同一条 in-flight 记录，不会重复初始化同一容器。
   */
  timeout?: number
  /** 失败重试次数，默认 2（上限 10；配置期与运行时注册均校验，非法当场抛错） */
  retries?: number
  /** 备用 remoteEntry 地址（首个失败后依次尝试） */
  fallback?: string[]
  breaker?: { threshold?: number; resetMs?: number }
  /** promise-based remote：运行时解析出容器或容器地址（其解析同样受 timeout 约束） */
  promise?: () => Promise<any>
  /** 内部：远程自报的发布路径（preload 用） */
  manifestUrl?: string
}

export interface LoadRemoteOptions {
  shareScope?: string
  retries?: number
  fallbackModule?: () => any
  /**
   * 发起本次加载的消费方应用实例（框架适配器自动传入，业务代码不用手填）：
   * Vue 侧 remoteComponent 捕获当前渲染 app；远程 setup 声明的
   * globalComponents 会在每次加载时幂等注册到它（桥接子应用每次挂载新建 app 也能拿到注册）。
   * 宿主页面适配器（createHostPages）、React 侧与手动 loadRemote 均不传——
   * 页面场景组件解析走宿主自身全局注册表，React 无全局注册表概念。
   * 运行时只在当次调用内消费该引用，不保存、不感知具体框架类型。
   */
  consumerApp?: unknown
}

export interface PreloadRemoteOptions {
  mode?: 'preload' | 'prefetch'
}

export interface LoadShareOptions {
  requiredVersion?: string | false
  singleton?: boolean
  strictVersion?: boolean
  shareKey?: string
  shareScope?: string
  /** 本地副本兜底（webpack shared.import） */
  fallback?: () => Promise<any>
  /** 内部：本地副本的版本号（fallback 回写共享作用域与 CJS 垫片 pin 使用；不参与快照键） */
  localVersion?: string
}

export interface RuntimePlugin {
  name?: string
  init?: (hooks: RuntimeHooks) => void
}

export interface RuntimeHooks {
  /** 覆写共享版本裁决结果：返回 ShareEntry 即生效 */
  resolveShare?: (shareInfo: {
    shareKey: string
    shareScope: string
    requiredVersion?: string | false
    picked?: ShareEntry
    available: ShareEntry[]
  }) => Promise<ShareEntry | void> | ShareEntry | void
  beforeLoadRemote?: (info: { remote: string; module: string }) => void
  afterLoadRemote?: (info: { remote: string; module: string; module_ns?: any }) => void
  onRemoteError?: (info: { remote: string; error: FgError }) => void
}

export interface RemoteDebugInfo {
  entry: string
  status: 'idle' | 'loading' | 'loaded' | 'failed'
  lastLoadMs?: number
  error?: string
  /** setup 生命周期状态（§3.3.1）：none=未配置 / pending=执行中 / ready=应用级已完成 / failed=失败可重试 */
  setup?: 'none' | 'pending' | 'ready' | 'failed'
}

/**
 * 远程初始化上下文（federation({ setup }) 模块的默认导出与具名 onSession 收到的参数）。
 * appContext 是调用时从页面级 AppContext 取得的当前快照（不缓存旧引用）；
 * signal 在登录代次变化或退出清理时失效，业务异步写回前必须检查 aborted。
 */
export interface RemoteSetupContext {
  appContext: Readonly<Record<string, any>>
  sessionKey?: string
  signal: AbortSignal
}

/** setup 模块至少声明一项能力；无应用级副作用时不要求手写空默认函数。 */
export interface RemoteSetupModule {
  default?: (ctx: RemoteSetupContext) => void | Promise<void>
  onSession?: (ctx: RemoteSetupContext) => void | Promise<void>
  /**
   * 远程暴露面依赖的「宿主全局注册组件」声明（键=组件注册名，值=组件对象或零参 loader）：
   * 组件联邦（remoteComponent）把远程组件渲染进消费方 app 上下文，模板里的
   * 字符串标签（如 <a-divider>）按消费方 app 的全局注册表解析——消费方没注册就
   * 渲染成死元素。提供方在此声明后，运行时在每次 loadRemote 时把它们幂等注册到
   * 当次传入的 consumerApp 上；无 consumerApp（无组件上下文的手动加载）时静默跳过。
   * 值推荐「零参 loader（() => import('./X.vue')）」：setup 模块保持零重依赖，
   * 组件只在本框架消费方真实渲染时才加载——Vue 适配器注册时自动包 defineAsyncComponent；
   * 静态组件值仍支持；函数有 displayName/props/emits 时保留组件身份，未标记零参函数按 loader 处理。运行时对值原样透传。
   */
  globalComponents?: Record<string, unknown>
  /**
   * 远程组件被消费方渲染时的「祖先 Provider」声明（数组，外→内顺序包裹）：
   * 与 globalComponents 互补且不可互相替代——注册解决模板字符串标签解析，Provider
   * 解决 provide/inject 链（主题 prefixCls、UI 配置注入等）。提供方在此声明一次，
   * 消费方 remoteComponent/createHostPages 渲染本远程的任意组件时自动包裹，暴露页
   * 组件自身保持纯业务（不再每页手写 Provider 包装与异步装配）。
   * 项 = 组件对象（选项组件）或零参 loader（() => import(...).then(m => m.AppProvider)；
   * 与 globalComponents 的零参 loader 判定同口径：无组件元数据的零参函数按 loader 处理）。
   * 运行时只校验数组形态与项类型（函数/对象），逐项解析由消费方框架适配器完成；
   * 手动 loadRemote / useLoadRemote（返回模块、用户自行渲染）不自动应用。
   */
  pageProviders?: unknown[]
}

/** 每个远程的初始化状态（应用级 setup 一次；会话级 onSession 按 sessionKey 去重） */
interface LifecycleState {
  setupPromise?: Promise<void>
  setupExports?: Record<string, any>
  globalComponents?: Record<string, unknown>
  pageProviders?: unknown[]
  sessionKey?: string
  sessionPromise?: Promise<void>
  controller?: AbortController
}

/**
 * 容器上的 setup 元数据字段名（dev/prod 容器入口一致导出；与 src/options.ts 的
 * SETUP_CONTAINER_KEY 同值——运行时 bundle 自包含，不能反向 import node 侧模块，
 * 一致性由 tests/virtual.test.ts 守护）。
 */
const SETUP_META_KEY = '__fulgurjsSetup'
/** AppContext 页面级镜像对象键（跨版本互操作契约，见 context.ts） */
const APP_CONTEXT_GLOBAL_KEY = '__FULGURJS_APP_CONFIG__'

interface RemoteInternal extends Omit<RemoteConfig, 'breaker'> {
  state: 'idle' | 'loading' | 'loaded' | 'failed'
  container?: any
  containerPromise?: Promise<any>
  lastLoadMs?: number
  /** WP6：按 remote 生效的熔断参数（注册时从 breaker 配置归一；重复注册时刷新参数、保留状态） */
  breakerThreshold: number
  breakerResetMs: number
  breakerState: { fails: number; openUntil: number }
  /** WP6：entry 动态 import 的单一 in-flight 记录（按 URL；超时不清除——import 无法取消） */
  entryInflight: Map<string, Promise<any>>
  /** entry URL 的连续失败计数：浏览器 module map 会缓存 import 失败（同 URL 再 import 直接
   *  拒绝且零网络请求），失败后的下一次尝试必须变更 URL（fulgurjs_retry query）才能真重试 */
  entryFailCounts: Map<string, number>
  debug: RemoteDebugInfo
}

const DEFAULT_TIMEOUT = 15000
const DEFAULT_RETRIES = 2
const BREAKER_THRESHOLD = 5
const BREAKER_RESET_MS = 30000
/** WP6：重试退避上限与抖动系数（指数退避 200ms 起，封顶 4s，±20% 抖动） */
const BACKOFF_MAX_MS = 4000
const BACKOFF_JITTER = 0.2

function createRuntime() {
  // WP6：注册表全部使用无原型字典——scope 名 / share 键 / 版本号来自外部输入（配置或
  // 远程 manifest），'__proto__'/'constructor' 一类键在普通对象上会命中原型链（读污染
  // 判定、写污染原型），null 原型从根上消除该类歧义。
  const shareScopeMap: ShareScopeMap = Object.create(null)
  // loaded:true的注册表示宿主已在使用该物理副本；getter尚未回填不等于可被同版本远程接管。
  const hostShareReservations = new WeakSet<ShareEntry>()
  const remotes = new Map<string, RemoteInternal>()
  /** 同一版本组合只告警一次，避免多个页面重复导入共享依赖时刷屏。 */
  const reportedSingletonSkews = new Set<string>()
  // 同一消费条件的已完成裁决；value 未就绪时供 provider 内同步依赖复用决策。
  const resolvedShareSnapshots = new Map<string, ShareEntry>()
  const shareRequestKey = (name: string, opts: LoadShareOptions) => JSON.stringify([
    opts.shareScope || 'default', opts.shareKey || name, opts.requiredVersion ?? null,
    !!opts.singleton, !!opts.strictVersion,
  ])
  const loadedModules = new Map<string, Promise<any>>()
  const remoteManifests = new Map<string, Promise<any | undefined>>()
  const stylesheetLoads = new WeakMap<HTMLLinkElement, Promise<void>>()
  const containerInitScopes = new WeakMap<object, string>()

  // 观测钩子失败仅输出脱敏摘要，不改变业务加载结果。
  const warnObserver = (name: string, error: unknown): void => {
    console.warn(`[fulgurjs] ${name} 钩子失败（不影响加载），请检查：`, diagnosticMessage(error))
  }

  const initializedPlugins = new WeakSet<RuntimePlugin>()
  const hookLists: { [K in keyof RuntimeHooks]-?: NonNullable<RuntimeHooks[K]>[] } = {
    resolveShare: [], beforeLoadRemote: [], afterLoadRemote: [], onRemoteError: [],
  }
  const { resolveShare } = hookLists
  function observe<K extends 'beforeLoadRemote' | 'afterLoadRemote' | 'onRemoteError'>(
    key: K, info: Parameters<NonNullable<RuntimeHooks[K]>>[0],
  ): void {
    for (const hook of hookLists[key] as Array<(value: typeof info) => void>) {
      try { hook(info) } catch (error) { if (key !== 'onRemoteError') warnObserver(key, error) }
    }
  }
  const shareInfo = (name: string, opts: LoadShareOptions, picked?: ShareEntry) => {
    const shareScope = opts.shareScope || 'default'
    const shareKey = opts.shareKey || name
    return { shareKey, shareScope, requiredVersion: opts.requiredVersion, picked, available: Object.values(getScope(shareScope)[shareKey] || {}) }
  }
  const resolveAsync = async (info: ReturnType<typeof shareInfo>): Promise<ShareEntry | void> => {
    for (const hook of resolveShare) {
      const picked = await hook(info)
      if (picked) return picked
    }
  }

  // ── setup/onSession 生命周期（§3.3.1）───────────────────────────────────────
  const lifecycleStates = new Map<string, LifecycleState>()
  /** setup/onSession 同步执行段标记：该段内对同一远程的 loadRemote 即自递归（MFU-014） */
  let lifecycleSyncRemote: string | undefined
  const lifecycleOf = (name: string): LifecycleState => {
    let st = lifecycleStates.get(name)
    if (!st) lifecycleStates.set(name, (st = {}))
    return st
  }
  const currentAppContext = (): Record<string, any> =>
    ((globalThis as any)[APP_CONTEXT_GLOBAL_KEY] ?? {}) as Record<string, any>

  /** 执行 setup/onSession：同步段守递归；执行失败包装为 MFU-012（带 remote/阶段/修法） */
  async function invokeLifecycleFn(
    remoteName: string,
    fn: (ctx: RemoteSetupContext) => void | Promise<void>,
    ctx: RemoteSetupContext,
    phase: 'setup' | 'onSession',
  ): Promise<void> {
    const wrap = (err: unknown): FgError => {
      if (err instanceof FgError) {
        emitError({ remote: remoteName, error: err })
        return err
      }
      const fgErr = new FgError(
        ErrorCodes.SETUP_RUN_FAILED,
        `现象：远程应用 "${remoteName}" 的 ${phase} 初始化失败。\n` +
          `原因：${diagnosticMessage(err)}\n` +
          `修法：检查并修复该 ${phase} 函数后重新加载；失败缓存已清除，可以直接重试。`,
        { remote: remoteName, phase },
        { cause: err },
      )
      emitError({ remote: remoteName, error: fgErr })
      return fgErr
    }
    lifecycleSyncRemote = remoteName
    let result: void | Promise<void>
    try {
      result = fn(ctx)
    } catch (err) {
      // 同步抛出与异步拒绝统一包装（业务侧 sync throw 不经 await 路径）
      throw wrap(err)
    } finally {
      // 同步段结束：fn 返回（或同步抛出）后，后续异步续体不再归属本调用——
      // 同窗口内的并发 loadRemote 是合法并发（T3），不能误报递归
      lifecycleSyncRemote = undefined
    }
    try {
      await result
    } catch (err) {
      throw wrap(err)
    }
  }

  /** 应用级 setup：容器 init 后执行一次；并发共享同一 Promise，失败清缓存可重试 */
  async function runSetupPhase(remote: RemoteInternal, container: any, setupKey: string, st: LifecycleState): Promise<void> {
    remote.debug.setup = 'pending'
    try {
      // 预载 setup 资源（其 CSS 在 manifest exposes 中，随 preload 注入；失败不阻断）
      if (remote.manifestUrl) {
        try {
          await preloadRemote(`${remote.name}/${setupKey}`)
        } catch {
          /* 预载失败由 MFU-007 通道上报，不阻断 setup 模块导入 */
        }
      }
      const mod = await container.get(setupKey)
      const setupFn = mod?.default
      const hasDeclaration = mod?.onSession !== undefined || mod?.globalComponents !== undefined || mod?.pageProviders !== undefined
      if ((setupFn !== undefined && typeof setupFn !== 'function') || (!setupFn && !hasDeclaration)) {
        throw new FgError(
          ErrorCodes.SETUP_INVALID_EXPORT,
          `现象：远程应用 "${remote.name}" 的 setup 模块 "${setupKey}" 无法初始化。\n` +
            `原因：默认导出类型为 ${mod == null ? String(mod) : typeof setupFn}，且模块不满足初始化声明契约。\n` +
            `修法：默认导出初始化函数，或只声明 onSession/globalComponents/pageProviders；空模块与非函数默认导出无效。`,
          { remote: remote.name, module: setupKey },
        )
      }
      if (mod.onSession !== undefined && typeof mod.onSession !== 'function') {
        throw new FgError(
          ErrorCodes.SETUP_INVALID_EXPORT,
          `现象：远程应用 "${remote.name}" 的 setup 模块 "${setupKey}" 无法初始化。\n` +
            `原因：onSession 导出类型为 ${typeof mod.onSession}，应为函数。\n` +
            `修法：将 onSession 改为具名导出的函数，或删除该导出。`,
          { remote: remote.name, module: setupKey },
        )
      }
      st.setupExports = mod
      if (mod.globalComponents !== undefined) {
        // 契约校验：必须是普通对象（键=注册名 → 值=组件）；值的具体形状由消费方框架判定
        if (typeof mod.globalComponents !== 'object' || mod.globalComponents === null || Array.isArray(mod.globalComponents)) {
          throw new FgError(
            ErrorCodes.SETUP_INVALID_EXPORT,
            `现象：远程应用 "${remote.name}" 的 setup 模块 "${setupKey}" 无法初始化。\n` +
              `原因：globalComponents 导出类型为 ${Array.isArray(mod.globalComponents) ? 'array' : typeof mod.globalComponents}，应为对象（键=组件注册名，值=组件）。\n` +
              `修法：改为 export const globalComponents = { 组件注册名: 组件 } 形态，或删除该导出。`,
            { remote: remote.name, module: setupKey },
          )
        }
        st.globalComponents = mod.globalComponents as Record<string, unknown>
      }
      if (mod.pageProviders !== undefined) {
        // 契约校验（与 globalComponents 同口径：导出形态在 runtime 校验，项的内容由
        // 消费方适配器在解析时校验）：必须是数组（每项=组件对象或函数，外→内顺序）
        if (!Array.isArray(mod.pageProviders)) {
          throw new FgError(
            ErrorCodes.SETUP_INVALID_EXPORT,
            `现象：远程应用 "${remote.name}" 的 setup 模块 "${setupKey}" 无法初始化。\n` +
              `原因：pageProviders 导出类型为 ${typeof mod.pageProviders}，应为数组（每项=组件或零参 loader）。\n` +
              `修法：改为 export const pageProviders = [AppProvider] 或 [() => import('./X').then((m) => m.AppProvider)] 形态，或删除该导出。`,
            { remote: remote.name, module: setupKey },
          )
        }
        st.pageProviders = mod.pageProviders
      }
      if (setupFn) await invokeLifecycleFn(
        remote.name,
        setupFn,
        { appContext: currentAppContext(), signal: (st.controller ??= new AbortController()).signal },
        'setup',
      )
      remote.debug.setup = 'ready'
    } catch (err) {
      remote.debug.setup = 'failed'
      // 统一通知（P03）：MFU-011 校验失败与 MFU-012 执行失败都在此边界可见；
      // MFU-012 已在 invokeLifecycleFn 包装时报告过 → 同一对象去重跳过
      if ((err as any)?.code) emitError({ remote: remote.name, error: err as FgError })
      // 只清应用级缓存：onSession 语义不存在，重试从 setup 重新开始
      st.setupExports = undefined
      st.globalComponents = undefined
      st.pageProviders = undefined
      throw err
    }
  }

  /** 会话级 onSession：按非敏感 sessionKey 去重；换代先作废旧信号再串行衔接 */
  async function ensureSessionPhase(remote: RemoteInternal, st: LifecycleState, onSession: (ctx: RemoteSetupContext) => void | Promise<void>): Promise<void> {
    const appContext = currentAppContext()
    const sessionKey = appContext?.sessionKey
    if (typeof sessionKey !== 'string' || sessionKey === '') {
      const err = new FgError(
        ErrorCodes.SETUP_SESSION_KEY_MISSING,
        `现象：远程应用 "${remote.name}" 声明了 onSession，但宿主尚未提供有效的 AppContext.sessionKey。\n` +
          `原因：当前值为 ${sessionKey === undefined ? '缺失' : JSON.stringify(sessionKey)}。\n` +
          `修法：宿主每次登录或重登时生成新的非敏感登录代次 ID，并在加载远程页面前调用 provideAppContext({ ..., sessionKey: '登录代次 ID' })；不要使用 token 原文。`,
        { remote: remote.name },
      )
      emitError({ remote: remote.name, error: err })
      throw err
    }
    if (st.sessionPromise && st.sessionKey === sessionKey) return st.sessionPromise
    // 新登录代次：先作废旧信号（业务代码在 await 后写状态前检查 aborted），再串行衔接旧调用
    st.controller?.abort()
    const controller = new AbortController()
    st.controller = controller
    st.sessionKey = sessionKey
    const prev = st.sessionPromise ? st.sessionPromise.catch(() => {}) : Promise.resolve()
    const run = (async () => {
      await prev
      if (controller.signal.aborted) return
      await invokeLifecycleFn(remote.name, onSession, { appContext, sessionKey, signal: controller.signal }, 'onSession')
    })()
    st.sessionPromise = run
    run.catch(() => {
      // 失败只清当前代次的缓存（支持重试）；更高代次已接管时不动其状态
      if (st.sessionKey === sessionKey) {
        st.sessionKey = undefined
        st.sessionPromise = undefined
      }
    })
    return run
  }

  /** 取得容器（init 完成）之后、返回业务模块之前执行：无 setup 元数据时零开销直返 */
  async function ensureLifecycle(remote: RemoteInternal, container: any): Promise<void> {
    const setupKey = container?.[SETUP_META_KEY]
    if (typeof setupKey !== 'string' || setupKey === '') return
    const st = lifecycleOf(remote.name)
    if (!st.setupPromise) {
      st.setupPromise = runSetupPhase(remote, container, setupKey, st).catch((err) => {
        st.setupPromise = undefined
        throw err
      })
    }
    await st.setupPromise
    const onSession = st.setupExports?.onSession
    if (typeof onSession === 'function') {
      await ensureSessionPhase(remote, st, onSession)
    }
  }

  /** 退出清理（clearAppContext 调用）：作废全部会话信号、失效 onSession 去重状态。
   *  应用级 setup 与容器/共享模块保留——重新登录只重跑会话级初始化。 */
  function clearSessionState(): void {
    for (const st of lifecycleStates.values()) {
      try {
        st.controller?.abort()
      } catch {
        /* 极端环境 AbortController 异常不阻断清理 */
      }
      st.sessionKey = undefined
      st.sessionPromise = undefined
    }
  }

  const getScope = (name: string): ShareScope => (shareScopeMap[name] ??= Object.create(null))

  /**
   * 远程错误统一通知出口（P03）：onRemoteError hook + fulgurjs:error 窗口事件。
   * 同一错误对象全页只报告一次（跨边界去重，见 errors.markRemoteErrorReported）：
   * 一条失败流经多个边界（运行时抛出 → 适配器 UI 占位）不重复刷屏；
   * 每次新尝试的新错误对象各自可见。hook 自身抛错被吞掉且不改变原失败语义。
   */
  function emitError(info: { remote: string; error: FgError }) {
    if (markRemoteErrorReported(info.error)) return
    observe('onRemoteError', info)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('fulgurjs:error', { detail: info }))
    }
  }

  function initSharing(scopeName = 'default'): ShareScopeMap {
    getScope(scopeName)
    return shareScopeMap
  }

  function registerShare(
    scopeName: string,
    name: string,
    version: string,
    get: () => Promise<any>,
    opts: { from?: string; eager?: boolean; loaded?: boolean } = {},
  ): void {
    const scope = getScope(scopeName || 'default')
    // own-property 判定 + null 原型字典：'__proto__'/'constructor' 等键不误读/误写原型
    const own = Object.hasOwn(scope, name) ? scope[name] : undefined
    let byName: Record<string, ShareEntry> = own && typeof own === 'object' ? (own as Record<string, ShareEntry>) : undefined as never
    if (!byName) {
      byName = Object.create(null)
      scope[name] = byName
    }
    if (Object.hasOwn(byName, version) && byName[version]) {
      // 已注册版本永不替换（webpack 语义：first-wins）
      return
    }
    byName[version] = { version, get, from: opts.from ?? 'unknown', eager: !!opts.eager, loaded: !!opts.loaded }
    if (opts.loaded) hostShareReservations.add(byName[version])
  }

  /** WP6：运行时注册参数校验（配置期 CFG-009 之外的直连防线）——坏数值当场抛错 */
  function assertRemoteParams(r: RemoteConfig): void {
    const check = (v: unknown, name: string, int10?: boolean) => {
      if (v === undefined) return
      const ok = typeof v === 'number' && (int10 ? Number.isInteger(v) && v >= 0 && v <= 10 : Number.isFinite(v) && v > 0)
      if (!ok) {
        throw new Error(
          `[fulgurjs] 远程应用 "${r.name}" 的 ${name} 配置无效：当前为 ${String(v)}，应为${int10 ? ' 0 到 10 的整数' : '大于 0 的有限数字'}。请修正 registerRemote 配置。`,
        )
      }
    }
    check(r.timeout, 'timeout')
    check(r.retries, 'retries', true)
    if (r.breaker) {
      check(r.breaker.threshold, 'breaker.threshold')
      check(r.breaker.resetMs, 'breaker.resetMs')
    }
  }

  function registerRemotes(list: RemoteConfig[]): void {
    for (const r of list) {
      assertRemoteParams(r)
      const prev = remotes.get(r.name)
      remotes.set(r.name, {
        timeout: DEFAULT_TIMEOUT,
        retries: DEFAULT_RETRIES,
        ...prev,
        ...r,
        // 熔断参数随最新配置刷新；计数状态（fails/openUntil）跨注册保留——半开窗口不被重置
        breakerThreshold: r.breaker?.threshold ?? prev?.breakerThreshold ?? BREAKER_THRESHOLD,
        breakerResetMs: r.breaker?.resetMs ?? prev?.breakerResetMs ?? BREAKER_RESET_MS,
        state: prev?.state ?? 'idle',
        breakerState: prev?.breakerState ?? { fails: 0, openUntil: 0 },
        entryInflight: prev?.entryInflight ?? new Map(),
        entryFailCounts: prev?.entryFailCounts ?? new Map(),
        debug: prev?.debug ?? { entry: sanitizeUrl(r.entry), status: 'idle', setup: 'none' },
      })
    }
  }

  function registerRemote(remote: RemoteConfig): void {
    registerRemotes([remote])
  }

  function registerPlugins(list: RuntimePlugin[]): void {
    resolvedShareSnapshots.clear()
    for (const plugin of list) {
      if (initializedPlugins.has(plugin)) continue
      initializedPlugins.add(plugin)
      const hooks: RuntimeHooks = {}
      try { plugin.init?.(hooks) }
      catch (error) { console.warn('[fulgurjs] 扩展初始化失败，请检查：', plugin.name, diagnosticMessage(error)) }
      for (const key of Object.keys(hookLists) as Array<keyof RuntimeHooks>) {
        const hook = hooks[key]
        if (typeof hook === 'function') (hookLists[key] as typeof hook[]).push(hook)
      }
    }
  }

  function selectShareEntry(name: string, opts: LoadShareOptions, readyOnly = false): ShareEntry | undefined {
    const scopeName = opts.shareScope || 'default'
    const shareKey = opts.shareKey || name
    const scope = getScope(scopeName)
    const byName = scope[shareKey] || {}
    const versions = Object.keys(byName).filter((v) => !readyOnly || opts.singleton || byName[v].value !== undefined)
    if (readyOnly && versions.length === 0) return undefined
    const req = opts.requiredVersion

    const satisfying = versions.filter(
      (v) => req === undefined || req === false || satisfies(v, req),
    )

    let pick: string | undefined
    if (opts.singleton && versions.length > 0) {
      // webpack 语义：singleton 忽略 requiredVersion 的过滤作用——无论消费方要求什么版本，
      // 都使用作用域中的版本（保证全页单实例）。requiredVersion 只影响冲突告警与
      // strictVersion 抛错。
      // 优先选择已加载的版本（webpack 2B-3：已加载版本永不替换）——dev 宿主自身源码
      // 不经 share 通道（其应用实例已初始化 pinia/router 等全局状态），必须让远程协商
      // 命中宿主正在使用的这份，否则双实例导致 getActivePinia/inject 断链。
      // scope 为空（versions.length === 0，如容器 init 前的 loadShare）不在此分支，
      // 落到下方通用路径走 fallback/报错。
      const loadedVersions = versions.filter((v) => byName[v].loaded)
      pick = [...(loadedVersions.length ? loadedVersions : versions)].sort(compareVersions).pop()
      // 多个候选版本共存并不代表冲突；只在最终复用的单例不满足消费方要求时提示。
      if (!satisfying.includes(pick!)) {
        const entry0 = byName[pick!]
        const msg = `现象：共享单例 "${shareKey}" 的实际版本不满足当前应用要求。\n` +
          `原因：要求 ${req ?? '任意版本'}，作用域中有 ${versions.join('、')}；单例候选为 ${entry0.from} 提供的 ${pick}。\n` +
          (opts.strictVersion
            ? `结果：strictVersion 已开启，本次加载已拒绝，未交付不兼容实例。\n`
            : `结果：复用此单例；请确认两端 API 兼容。\n`) +
          `修法：统一宿主与远程的依赖版本，或核对后调整 shared.requiredVersion。`
        if (opts.strictVersion) {
          const err = new FgError(ErrorCodes.SHARE_STRICT_VERSION, msg, {
            shareKey,
            requiredVersion: req,
          })
          emitError({ remote: entry0.from, error: err })
          throw err
        }
        // MFU-010：singleton 版本漂移告警（消费方要求与作用域实际提供不一致时的可诊断性）
        const warningKey = `${scopeName}|${shareKey}|${req ?? '*'}|${pick}|${versions.join(',')}`
        if (!reportedSingletonSkews.has(warningKey)) {
          reportedSingletonSkews.add(warningKey)
          console.warn(`[fulgurjs:MFU-010] ${msg}`)
        }
      }
    } else {
      pick = [...satisfying].sort(compareVersions).pop()
      if (!pick) {
        if (opts.strictVersion) {
          const err = new FgError(
            ErrorCodes.SHARE_STRICT_VERSION,
            `现象：共享作用域 "${scopeName}" 中找不到符合要求的 "${shareKey}"。\n原因：要求版本 ${req}，当前可用版本为 ${versions.join('、') || '无'}。\n修法：统一宿主与远程的依赖版本，或修正 shared.requiredVersion。`,
          )
          emitError({ remote: shareKey, error: err })
          throw err
        }
        return undefined
      }
    }

    return byName[pick!]
  }

  /**
   * 门面 fallback 的实例回写（20261001 补修轮）：生产构建中入口的静态 import（门面 TLA）
   * 先于入口体内联 init 求值，宿主自己的门面协商发生在空作用域上、只能 fallback 本地
   * 副本——若不回写，该实例对作用域不可见：远程的 CJS 垫片会 miss 并 pin 另一份本地
   * 副本，宿主树（早期 fallback 实例）与远程消费（pin 的实例）即单例双实例
   * （react-host 生产实测 useContext/useEffect 读到 null dispatcher）。
   * 回写规则：作用域已有同键版本表时按相同消费条件回填未就绪、未被宿主占用的条目；
   * 完全空表（init 尚未注册）时新建 loaded 条目——后续 init 的同版本 registerShare 被
   * first-wins 跳过，远程协商与同步查询都命中这份本地副本。
   */
  function registerFallbackInstance(name: string, opts: LoadShareOptions, instance: unknown): void {
    const localVersion = opts.localVersion
    if (!localVersion || instance === undefined) return
    const scopeName = opts.shareScope || 'default'
    const key = opts.shareKey || name
    const scope = getScope(scopeName)
    const byName = Object.hasOwn(scope, key) ? (scope[key] as Record<string, ShareEntry>) : undefined
    if (byName && Object.keys(byName).length > 0) {
      try {
        const pick = selectShareEntry(name, opts)
        if (pick && pick.value === undefined && !hostShareReservations.has(pick)) {
          if (pick.version === localVersion) {
            // 未保留宿主物理副本时，首个本地消费者锁定该版本实例；相同版本号本身不证明引用相同。
            pick.value = instance
            pick.loaded = true
          } else if (opts.singleton && !pick.pendingGet) {
            // singleton + 选中条目未就绪：首个消费者以本地版本接管（webpack「首个消费者
            // 定单例」语义）。非 strict 的版本漂移已由 loadShareSync 告警（MFU-010）；
            // strictVersion 冲突在 selectShareEntry 阶段抛出，到不了这里。
            // 实例必须登记在其真实版本下；否则后续 strictVersion 会把本地 18
            // 当成槽位声明的 19，错误地放行不兼容消费。
            registerShare(scopeName, key, localVersion, () => Promise.resolve(instance), {
              from: 'fulgurjs:local-fallback', loaded: true,
            })
            const local = scope[key][localVersion]
            local.value = instance
            local.loaded = true
          }
          // 非 singleton + 版本不一致：不回填（多版本各自持有，不污染他版本槽位）
        }
      } catch {
        /* strictVersion 拒绝等：回写不改变错误语义 */
      }
      return
    }
    registerShare(scopeName, key, localVersion, () => Promise.resolve(instance), {
      from: 'fulgurjs:local-fallback',
      loaded: true,
    })
    const fresh = (scope[key] as Record<string, ShareEntry>)?.[localVersion]
    if (fresh) fresh.value = instance
  }

  async function loadShare(name: string, opts: LoadShareOptions = {}): Promise<any> {
    const scopeName = opts.shareScope || 'default'
    const shareKey = opts.shareKey || name
    const requestKey = shareRequestKey(name, opts)
    const snapshot = resolveShare.length ? resolvedShareSnapshots.get(requestKey) : undefined
    let entry = snapshot || selectShareEntry(name, opts)
    if (!entry) {
      if (opts.fallback) {
        const instance = await opts.fallback()
        registerFallbackInstance(name, opts, instance)
        return instance
      }
      const err = new FgError(
        ErrorCodes.SHARE_NOT_AVAILABLE,
        `现象：无法加载共享依赖 "${shareKey}"。\n原因：作用域 "${scopeName}" 中没有符合 ${opts.requiredVersion ?? '任意版本'} 要求的版本，且未配置本地副本。\n修法：在宿主或远程注册该依赖，或为 shared 配置可用的本地副本。`,
        { shareKey, requiredVersion: opts.requiredVersion },
      )
      emitError({ remote: shareKey, error: err })
      throw err
    }
    if (resolveShare.length && !snapshot) {
      const picked = await resolveAsync(shareInfo(name, opts, entry))
      if (picked) entry = picked
      // 异步决策先于 provider 求值发布；provider 内的同步 CJS 消费可复用
      // 同一决策，不会重新执行异步 hook。
      resolvedShareSnapshots.set(requestKey, entry)
    }
    // value 已就绪（含 CJS 垫片 pin 的本地副本与先完成的协商）：直接复用，不再重复
    // get()——保证任何消费者都不会绕过已确定的实例拿到第二份。
    if (entry.value !== undefined) {
      resolvedShareSnapshots.set(requestKey, entry)
      return entry.value
    }
    entry.loaded = true
    // 并发的 loadShare 共享同一次 get()（条目级 in-flight）：重复触发加载可能产生
    // 第二份实例并浪费请求；落定后清除 pendingGet，失败可重新加载。
    if (!entry.pendingGet) {
      try {
        entry.pendingGet = entry.get()
      } catch (e) {
        entry.pendingGet = Promise.reject(e)
      }
    }
    const pending = entry.pendingGet
    let instance: any
    try {
      instance = await pending
    } catch (e) {
      // getter 失败：若等待期间 CJS 垫片已 pin 本地实例，收敛到它（它已是同步消费者
      // 手中的事实实例）；否则回滚 loaded，后续 loadShare 可重新加载。
      if (entry.value !== undefined) {
        resolvedShareSnapshots.set(shareRequestKey(name, opts), entry)
        return entry.value
      }
      entry.loaded = false
      if (resolvedShareSnapshots.get(requestKey) === entry) resolvedShareSnapshots.delete(requestKey)
      throw e
    } finally {
      if (entry.pendingGet === pending) entry.pendingGet = undefined
    }
    // 实例所有权 first-wins：await 期间 pinLoadedShare 可能已把本地副本登记为该条目
    // 的实例（同步 CJS 消费者已持有它）。协商结果不得覆盖——否则同步与异步消费者各持
    // 一份实例（单例双实例）。让位于先写入者，全体消费者收敛同一实例。
    if (entry.value === undefined) entry.value = instance
    resolvedShareSnapshots.set(shareRequestKey(name, opts), entry)
    return entry.value
  }

  /**
   * CJS 垫片同步查询，不发起加载。非单例按版本范围筛选已就绪实例；
   * 单例复用 loadShare 的已加载优先、版本告警与 strictVersion 规则。
   * 自定义 resolveShare 只能复用同一消费条件下的成功结果，不能同步猜测异步 hook。
   */
  function getLoadedShare(name: string, opts: LoadShareOptions = {}): any {
    if (resolveShare.length) return resolvedShareSnapshots.get(shareRequestKey(name, opts))?.value
    return selectShareEntry(name, opts, true)?.value
  }

  /**
   * CJS 垫片未命中同步快照时的登记（20261001 补修轮）：把本地副本登记为「将被选中」的
   * 共享条目实例。场景：jsx-runtime 等深路径把 provider chunk（内含垫片）拖进消费方静态
   * 依赖链，垫片先于 TLA 协商门面求值——若不登记，垫片冻结本地副本而后续协商选中另一份
   * 注册实例，即单例双实例（react 组件与 react-dom 分属两份 React，useEffect 读到 null
   * dispatcher，vite5-7 生产实测）。登记后 loadShare 的 value 快路径与 singleton 已加载
   * 优先都收敛到同一份，与求值顺序解耦。
   * 守卫：仅当选中条目尚未就绪（不抢占已加载实例=「不擅自换实例」语义）且条目版本与
   * 本地副本一致（不掩盖版本冲突=strictVersion/告警语义不受影响）时登记。
   */
  function pinLoadedShare(name: string, opts: LoadShareOptions, localVersion: string, instance: unknown): void {
    // provider 闭包可能早于入口 init 求值：空作用域也登记同步副本，
    // 与异步 fallback 使用同一 first-wins/版本守卫，后续 provider 不得替换它。
    registerFallbackInstance(name, { ...opts, localVersion }, instance)
  }

  /**
   * 同步协商（V8-SYNC-FACADE 语义补修，2026-10-03）：同步静态导入门面（vite8 绑定/
   * 命名空间门面与 CJS 垫片）的统一决策入口。与异步 loadShare 共用同一选择器
   * （selectShareEntry，全注册版本），仅「实例能否立即交付」不同。
   *
   * 返回：`{ kind: 'ready', value }` = 已就绪共享实例；`{ kind: 'local' }` = 使用门面
   * 本地副本（调用方负责 pinLoadedShare 登记）。抛出 = 明确拒绝（不吞）：
   * - MFU-003：strictVersion 版本冲突（与异步语义一致，不得被本地 fallback 掩盖）；
   * - MFU-004 + details.syncUnsupported：resolveShare 返回 Promise / 选中未就绪的
   *   他人版本——同步求值期无法等待，明确拒绝而非静默跳过 hook 或分裂单例；
   * - hook 自身抛出：原样传播（决策失败）。
   *
   * hook 契约（resolveShare）在同步路径的参与方式：
   * 1. 该消费条件已有成功快照 → 无条件复用（既有契约，含异步 loadShare 写入的）；
   * 2. 已完成异步裁决但实例尚未就绪 → 复用该条目，不重复执行 hook；
   *    无裁决 → 同步调用 hook：返回 picked（ShareEntry）则按其决策交付（选中条目
   *    已就绪或恰为本应用本地版本时），决策写入快照供后续消费复用；
   * 3. hook 返回 falsy = 不干预 → 走默认选择。
   * 「kind: 'local'」的两种合法形态：非宿主占用条目的版本 === 本地版本，
   * 或无满足版本且未开 strictVersion
   * （对齐异步 fallback 语义）。两种形态都必须 pin，使作用域与后续协商收敛同一实例。
   */
  function loadShareSync(name: string, opts: LoadShareOptions): { kind: 'ready' | 'local'; value?: any } {
    const scopeName = opts.shareScope || 'default'
    const shareKey = opts.shareKey || name
    if (resolveShare.length) {
      const snapKey = shareRequestKey(name, opts)
      const snap = resolvedShareSnapshots.get(snapKey)
      if (snap && snap.value !== undefined) return { kind: 'ready', value: snap.value }
      let pickedRaw: unknown = snap
      if (!snap) {
        const info = shareInfo(name, opts, selectShareEntry(name, opts))
        for (const hook of resolveShare) {
          pickedRaw = hook(info)
          if (pickedRaw) break
        }
      }
      // thenable 检测先于类型窄化：hook 返回 Promise = 同步路径不可等待的决策（明确拒绝）
      if (pickedRaw && typeof (pickedRaw as { then?: unknown }).then === 'function') {
        // 诊断已经同步交付；仍须接管异步结果，避免 hook 后续拒绝变成
        // 第二个未处理异常。拒绝不写快照，不 pin 本地实例。
        void Promise.resolve(pickedRaw).catch(() => {})
        throw new FgError(
          ErrorCodes.SHARE_NOT_AVAILABLE,
          `现象：同步导入 "${shareKey}" 时 resolveShare 返回 Promise。\n` +
            `原因：模块求值期无法等待异步裁决。\n` +
            `修法：使用 Vite 8 HTML 入口，或先 await loadShare(...) 再导入，也可让该键同步返回 picked。`,
          { shareKey, requiredVersion: opts.requiredVersion, syncUnsupported: true },
        )
      }
      const picked = pickedRaw as ShareEntry
      if (picked) {
        if (picked.value !== undefined) {
          resolvedShareSnapshots.set(snapKey, picked)
          return { kind: 'ready', value: picked.value }
        }
        if (picked.version !== undefined && picked.version === opts.localVersion && !hostShareReservations.has(picked)) return { kind: 'local' }
        throw new FgError(
          ErrorCodes.SHARE_NOT_AVAILABLE,
          `现象：resolveShare 为 "${shareKey}" 选择了未就绪的 ${picked.version ?? '条目'}。\n` +
            `原因：同步消费不能等待加载。\n修法：先动态 loadShare 再导入消费者，或选择已就绪实例/本地版本 ${opts.localVersion ?? '未声明'}。`,
          { shareKey, requiredVersion: opts.requiredVersion, syncUnsupported: true },
        )
      }
      // falsy = 不干预，继续默认选择
    }
    const entry = selectShareEntry(name, opts)
    if (!entry) return { kind: 'local' } // 无满足版本：strictVersion 已在 selector 抛出；非 strict 对齐异步 fallback
    if (entry.value !== undefined) return { kind: 'ready', value: entry.value }
    if (entry.version !== undefined && entry.version === opts.localVersion && !hostShareReservations.has(entry)) return { kind: 'local' }
    if (opts.singleton || (opts.strictVersion && opts.requiredVersion &&
      (!opts.localVersion || !satisfies(opts.localVersion, opts.requiredVersion)))) {
      if (opts.strictVersion || entry.pendingGet || hostShareReservations.has(entry)) {
        // 另一版本的 getter 已有消费者等待时，不能再 pin 本地实例，
        // 否则异步与同步消费者会各持一份单例。
        // strictVersion：选中版本不满足自身要求时已在 selectShareEntry 抛出；此处是
        // 「选中条目尚未加载且非本地版本」——同步路径无法等待，拒绝而非静默改用本地
        throw new FgError(
          ErrorCodes.SHARE_NOT_AVAILABLE,
          `现象：共享 "${shareKey}" 的 ${entry.from}@${entry.version} 未就绪。\n` +
            `原因：同步导入不能等待或替换实例。\n修法：先 await loadShare(...) 再导入。`,
          { shareKey, requiredVersion: opts.requiredVersion, syncUnsupported: true },
        )
      }
      // 非 strict：作用域中无任何已加载实例时，本消费者是「首个消费者」——webpack 语义
      // 由首个消费者确定单例实例（本地交付 + pin 接管，registerFallbackInstance 放行
      // 未就绪条目的 singleton 接管并告警版本漂移），后续消费者按已加载优先收敛。
      const warnKey = `${scopeName}|${shareKey}|${entry.version}|${opts.localVersion}`
      if (!reportedSingletonSkews.has(warnKey)) {
        reportedSingletonSkews.add(warnKey)
        console.warn(
          `[fulgurjs:MFU-010] 共享单例 "${shareKey}"：作用域中 ${entry.from} 提供的 ${entry.version} 尚未加载，首个消费者以本地版本 ${opts.localVersion ?? ''} 接管（后续消费者按已加载优先收敛到该实例）。`,
        )
      }
      return { kind: 'local' }
    }
    // 非 singleton：本地版本同样满足 requiredVersion（多版本共存允许各自持有），
    // 静态消费交付本地；动态消费仍按异步语义选择，无单实例承诺
    console.warn(
      `[fulgurjs] 共享 "${shareKey}"：非单例同步消费使用本地 ${opts.localVersion ?? ''}，远程 ${entry.version} 尚未就绪。`,
    )
    return { kind: 'local' }
  }

  /** 内部入口屏障：先完成所有 hook 决策，再加载 provider，最后执行消费者。 */
  async function prepareShares(requests: Array<{ name: string; opts: LoadShareOptions }>): Promise<void> {
    if (!resolveShare.length) return
    for (const { name, opts } of requests) {
      const key = shareRequestKey(name, opts)
      if (resolvedShareSnapshots.has(key)) continue
      const entry = selectShareEntry(name, opts)
      const picked = await resolveAsync(shareInfo(name, opts, entry)) || entry
      if (picked) resolvedShareSnapshots.set(key, picked)
    }
    for (const { name, opts } of requests) await loadShare(name, opts)
  }

  /** WP6：错误信息用的 URL 脱敏——去凭证（user:pass@）与 query/hash */
  function sanitizeUrl(u = ''): string {
    return diagnosticUrl(u).split(/[?#]/, 1)[0]
  }

  function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`等待超过 ${ms} 毫秒：${label}`)), ms)
      p.then(
        (v) => {
          clearTimeout(t)
          resolve(v)
        },
        (e) => {
          clearTimeout(t)
          reject(e)
        },
      )
    })
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

  /** Promise 远程名称不匹配告警去重：同一（配置名↔自报名）对只告警一次（重试/恢复不重复刷屏） */
  const nameMismatchWarned = new Set<string>()

  function validateContainerInterface(container: any, remote: RemoteInternal): void {
    if (!container || typeof container.get !== 'function') {
      throw new Error(
        `远程应用 "${remote.name}" 的 remoteEntry 未导出容器接口。请确认入口导出了 get()，并检查该地址是否返回正确的联邦入口 JS。`,
      )
    }
    // webpack promise-based remote 不承诺容器名：名称不匹配仅告警；URL 型 remoteEntry 严格校验
    if (container.name && remote.name && container.name !== remote.name) {
      const msg = `远程入口自报名称 "${container.name}" 与宿主配置名称 "${remote.name}" 不一致。请统一两侧 federation({ name }) 与 remotes 的名称。`
      if (remote.promise) {
        const key = `${remote.name}↔${container.name}`
        if (!nameMismatchWarned.has(key)) {
          nameMismatchWarned.add(key)
          console.warn(`[fulgurjs] ${msg} 当前是动态 Promise 远程，继续加载。`)
        }
      } else {
        throw Object.assign(new Error(msg), { code: ErrorCodes.REMOTE_NAME_MISMATCH })
      }
    }
  }

  async function importEntry(url: string, remote: RemoteInternal): Promise<any> {
    // WP6：单一 in-flight 记录——动态 import 无法取消，调用方超时只代表不再等待；
    // 后续调用（含超时后的重试）复用同一条 promise，绝不重复发起同一 URL 的 import。
    // 请求层失败（fetch error）后清除记录以允许真实重试。
    // 失败缓存穿透：浏览器 module map 缓存 import 失败（同 URL 再 import 直接拒绝、零网络
    // 请求），失败后的下一次尝试在 URL 上追加 fulgurjs_retry=<n> 才能穿透到网络层。
    const fails = remote.entryFailCounts.get(url) ?? 0
    const attemptUrl = fails > 0 ? `${url}${url.includes('?') ? '&' : '?'}fulgurjs_retry=${fails}` : url
    const cached = remote.entryInflight.get(url)
    const inflight = cached ?? import(/* @vite-ignore */ attemptUrl)
    if (!cached) {
      remote.entryInflight.set(url, inflight)
      inflight.catch(() => {
        remote.entryInflight.delete(url)
        remote.entryFailCounts.set(url, (remote.entryFailCounts.get(url) ?? 0) + 1)
      })
    }
    return withTimeout(inflight, remote.timeout ?? DEFAULT_TIMEOUT, `加载远程入口 ${sanitizeUrl(url)}`)
  }

  async function acquireContainer(remote: RemoteInternal, overrides?: { retries?: number }): Promise<any> {
    const scopeKey = remote.shareScope || 'default'
    if (remote.container) {
      // 缓存路径同样校验：对已 init 的容器换 scope → MFU-005（webpack 语义）
      const prevScope = containerInitScopes.get(remote.container)
      if (prevScope && prevScope !== scopeKey) {
        throw new FgError(
          ErrorCodes.CONTAINER_REINIT_CONFLICT,
          `远程容器 "${remote.name}" 已使用共享作用域 "${prevScope}" 初始化，不能再以 "${scopeKey}" 初始化。请统一 shareScope 配置。`,
        )
      }
      return remote.container
    }
    if (remote.containerPromise) return remote.containerPromise

    // 熔断：连续失败达到阈值后快速失败
    const b = remote.breakerState
    if (b.openUntil > Date.now()) {
      const err = new FgError(
        ErrorCodes.REMOTE_LOAD_FAILED,
        `远程应用 "${remote.name}" 连续加载失败，熔断器已开启；将在 ${new Date(b.openUntil).toISOString()} 后允许重试。请先检查远程入口服务和网络。`,
        { remote: remote.name, stage: 'container' },
      )
      emitError({ remote: remote.name, error: err })
      throw err
    }

    remote.state = 'loading'
    remote.debug.status = 'loading'
    const containerPromise = (async () => {
      // dev宿主已实际使用本地依赖，但惰性getter未必已被loadShare调用。
      // 必须先回填这些已使用实例，再求值prod入口（其同步门面可能立即pin同版本本地副本）。
      // 不触碰其它scope或尚未使用的lazy共享，失败沿原请求返回并允许下一次重试。
      // URL 与 promise-based remote 统一走重试/超时/fallback 通道
      const loaders: Array<() => Promise<any>> = []
      if (remote.promise) {
        loaders.push(async () => {
          // WP6：promise() 的异步解析同样受 timeout 约束（否则 promise remote 可永久 pending）
          const resolved = await withTimeout(
            remote.promise!(),
            remote.timeout ?? DEFAULT_TIMEOUT,
            `解析动态远程应用 "${remote.name}"`,
          )
          const container = typeof resolved === 'string' ? await importEntry(resolved, remote) : resolved
          validateContainerInterface(container, remote)
          return container
        })
      } else {
        for (const url of [remote.entry, ...(remote.fallback ?? [])]) {
          loaders.push(async () => {
            const container = await importEntry(url, remote)
            validateContainerInterface(container, remote)
            return container
          })
        }
      }

      let container: any
      let lastErr: unknown
      let succeeded = false
      const maxRetries = overrides?.retries ?? remote.retries ?? DEFAULT_RETRIES
      for (const loader of loaders) {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          const start = performance.now()
          try {
            // 已使用的宿主共享先就绪；进入同一重试/超时/错误通知通道。
            await withTimeout(Promise.all(Object.entries(getScope(scopeKey)).flatMap(([name, versions]) =>
              Object.values(versions).some((entry) => hostShareReservations.has(entry) && entry.value === undefined)
                ? [loadShare(name, { shareScope: scopeKey })] : [],
            )), remote.timeout ?? DEFAULT_TIMEOUT, '共享依赖')
            container = await loader()
            remote.lastLoadMs = Math.round(performance.now() - start)
            remote.debug.lastLoadMs = remote.lastLoadMs
            succeeded = true
            break
          } catch (err) {
            lastErr = err
            // 领域错误（带 code）不重试，直接失败
            if ((err as any)?.code) throw err
            if (attempt < maxRetries) {
              // WP6：指数退避封顶 + 随机抖动（防同批失败的重试风暴整齐共振）
              await sleep(Math.min(BACKOFF_MAX_MS, 200 * 2 ** attempt) * (1 - BACKOFF_JITTER * (1 - 2 * Math.random())))
            }
          }
        }
        if (succeeded) break
      }
      if (!succeeded || !container) {
        // WP6：错误信息中的 URL 脱敏——去用户名/密码与 query 参数（凭证可能藏在 query），
        // 诊断保留 remote 名与 origin
        const shown = sanitizeUrl(remote.entry)
        const hints: string[] = []
        if (/^https?:\/\//.test(remote.entry) && typeof location !== 'undefined') {
          hints.push(`1. 在浏览器打开 ${shown}，确认远程开发服务已启动，并返回 JS 而非 HTML。`)
          hints.push(`2. 核对 federation({ remotes }) 中的地址；开发和生产地址可以不同。`)
          hints.push(`3. 若跨域，检查远程开发服务的 server.cors 配置。`)
        } else {
          hints.push(`1. 在浏览器打开 ${shown}，确认远程应用已部署，且入口返回 JS。`)
          hints.push(`2. 检查 Nginx/CDN 的入口路径映射；该地址不能回退到 index.html。`)
        }
        throw new FgError(
          ErrorCodes.REMOTE_LOAD_FAILED,
          `现象：无法从 ${shown} 加载远程应用 "${remote.name}"。\n` +
            `原因：${diagnosticMessage(lastErr)}\n修法：\n${hints.join('\n')}`,
          { remote: remote.name, stage: 'container' },
          { cause: lastErr },
        )
      }

      validateContainerInterface(container, remote)

      // init：容器收养整个 share scope map（按引用），注册自己的 provided modules
      // 模块命名空间对象是密封的，init scope 标记存 WeakMap
      const prevScope = containerInitScopes.get(container)
      if (prevScope && prevScope !== scopeKey) {
        throw new FgError(
          ErrorCodes.CONTAINER_REINIT_CONFLICT,
          `远程容器 "${remote.name}" 已使用共享作用域 "${prevScope}" 初始化，不能再以 "${scopeKey}" 初始化。请统一 shareScope 配置。`,
        )
      }
      if (typeof container.init === 'function') {
        await container.init(shareScopeMap)
      }
      containerInitScopes.set(container, scopeKey)
      remote.container = container
      remote.state = 'loaded'
      remote.debug.status = 'loaded'
      b.fails = 0
      return container
    })()

    remote.containerPromise = containerPromise
    try {
      return await containerPromise
    } catch (err) {
      remote.containerPromise = undefined
      remote.state = 'failed'
      remote.debug.status = 'failed'
      remote.debug.error = diagnosticMessage(err)
      b.fails += 1
      if (b.fails >= remote.breakerThreshold) {
        b.openUntil = Date.now() + remote.breakerResetMs
        b.fails = 0
      }
      if (err instanceof FgError) {
        emitError({ remote: remote.name, error: err })
        throw err
      }
      // 带 code 的领域错误（如 MFU-002 名称不匹配）原样穿透，不重包装为 MFU-001
      if ((err as any)?.code) {
        emitError({ remote: remote.name, error: err as FgError })
        throw err
      }
      const wrapped = new FgError(ErrorCodes.REMOTE_LOAD_FAILED, `远程应用 "${remote.name}" 加载失败。底层原因：${diagnosticMessage(err)}。请检查远程入口、网络及共享依赖。`, {
        remote: remote.name,
        stage: 'container',
      }, { cause: err })
      emitError({ remote: remote.name, error: wrapped })
      throw wrapped
    }
  }

  function parseSpec(spec: string): { remote: string; module: string } {
    const idx = spec.indexOf('/')
    if (idx === -1) return { remote: spec, module: '' }
    return { remote: spec.slice(0, idx), module: normalizeModuleName(spec.slice(idx + 1)) }
  }

  function normalizeModuleName(m: string): string {
    if (!m) return ''
    return m.startsWith('.') ? m : `./${m}`
  }

  async function loadRemote<T = FgTypeAuto, S extends string = string>(
    // 泛型顺序兼容老用法：显式 loadRemote<MyModule>(spec) 的类型绑定第一个参数（用户接管，
    // 此时入口检查退化为 string）；未给泛型时 T=FgTypeAuto → 按注册表推导（已同步入口获得
    // 模块类型，未登记字面量在调用点报错，动态 string 放行 unknown）。见 types/registry.d.ts
    spec: S & FgStaticEntry<S>,
    opts?: LoadRemoteOptions,
  ): Promise<T extends FgTypeAuto ? FgRemoteModule<S> : T> {
    const { remote: name, module } = parseSpec(spec)
    // MFU-014：setup/onSession 同步执行段内递归 loadRemote 同一远程（自等待死锁的显式报错）
    if (module && lifecycleSyncRemote === name) {
      throw new FgError(
        ErrorCodes.SETUP_RECURSION,
        `现象："${spec}" 的 setup/onSession 同步加载自身模块。\n` +
          `原因：初始化等待自身完成，形成循环。\n修法：将同一远程的加载移到页面组件，或通过 context 解耦。`,
        { remote: name },
      )
    }
    // WP6：观测 hook 自身抛错不把成功的模块加载改成失败（仅告警）
    observe('beforeLoadRemote', { remote: name, module })
    const remote = remotes.get(name)
    if (!remote) {
      throw new FgError(
        ErrorCodes.REMOTE_UNKNOWN,
        `未知远程应用 "${name}"。请在 federation({ remotes }) 中配置，或在加载前调用 registerRemote()。`,
        { remote: name },
      )
    }
    let container: any
    try {
      const stylesReady = module && remote.manifestUrl ? preloadRemote(spec) : Promise.resolve()
      ;[container] = await Promise.all([acquireContainer(remote, { retries: opts?.retries }), stylesReady])
    } catch (err) {
      if (opts?.fallbackModule) {
        console.error(`[fulgurjs] 远程模块 "${spec}" 加载失败；使用配置的 fallbackModule。摘要：`, diagnosticMessage(err))
        emitError({ remote: name, error: err as FgError })
        return await opts.fallbackModule()
      }
      throw err
    }
    if (!module) return container
    // setup/onSession 生命周期：容器 init（shared 作用域收养）完成后、返回业务模块前执行；
    // 已缓存的业务模块同样经过此处——换账号后打开已加载过的页面仍会触发新代次的 onSession
    await ensureLifecycle(remote, container)
    // 全局注册组件安装：远程 setup 声明的 globalComponents 幂等注册到本次消费方 app。
    // 每次加载都执行（不随 setup 只跑一次）——桥接子应用每次挂载新建 app 实例，
    // 一次性注册会漏掉重进；app.component 同名覆盖天然幂等，重复注册无副作用。
    const gc = lifecycleOf(name).globalComponents
    const consumerApp = opts?.consumerApp as { component?: (n: string, c: unknown) => unknown; directive?: (n: string, d: unknown) => unknown; pageProviders?: (list: unknown[]) => void } | undefined
    if (gc && consumerApp && typeof consumerApp.component === 'function') {
      for (const compName of Object.keys(gc)) {
        // 指令按约定键交付（"directive:名称"）：ElementPlus/Avue 等带指令的库经组件捕获器
        // 安装时，指令只能走单独通道；消费方注册器实现了 directive 即真注册，否则跳过
        // （不可把指令对象误注册为组件——名字不会作为标签使用，但会污染注册表语义）。
        if (compName.startsWith('directive:')) {
          if (typeof consumerApp.directive === 'function') consumerApp.directive(compName.slice('directive:'.length), gc[compName])
          continue
        }
        consumerApp.component(compName, gc[compName])
      }
    }
    // 祖先 Provider 交付：消费方适配器经 consumerApp.pageProviders 捕获后在自己的组件
    // 提取点包裹（与 globalComponents 同一 consumerApp 协议；Vue/React remoteComponent 与
    // 宿主页面适配器传入，手动 loadRemote / useLoadRemote 不传即不应用）
    const pp = lifecycleOf(name).pageProviders
    if (pp && pp.length > 0 && typeof consumerApp?.pageProviders === 'function') {
      consumerApp.pageProviders(pp)
    }
    const cacheKey = `${name}@${remote.shareScope || 'default'}#${module}`
    if (!loadedModules.has(cacheKey)) {
      loadedModules.set(
        cacheKey,
        container.get(module).catch((err: unknown) => {
          loadedModules.delete(cacheKey)
          if (err instanceof FgError || (err as any)?.code) {
            // 带 code 的领域错误原样穿透，但同样纳入统一通知（P03：expose 拒绝可见）
            emitError({ remote: name, error: err as FgError })
            throw err
          }
          const wrapped = new FgError(
            ErrorCodes.REMOTE_LOAD_FAILED,
            `无法从远程应用 "${name}" 加载模块 "${module}"。底层原因：${diagnosticMessage(err)}。请核对 exposes 键和远程构建产物。`,
            { remote: name, module, stage: 'expose' },
            { cause: err },
          )
          emitError({ remote: name, error: wrapped })
          throw wrapped
        }),
      )
    }
    let ns: any
    try {
      ns = await loadedModules.get(cacheKey)
    } catch (err) {
      if (opts?.fallbackModule) {
        console.error(`[fulgurjs] 远程模块 "${spec}" 加载失败；使用配置的 fallbackModule。摘要：`, diagnosticMessage(err))
        emitError({ remote: name, error: err as FgError })
        return await opts.fallbackModule()
      }
      throw err
    }
    observe('afterLoadRemote', { remote: name, module, module_ns: ns })
    // MFU-009：加载到的模块没有任何导出——exposes 指向了不导出内容的文件（误导出/空文件）。
    // 仅告警不抛错：命名空间为空对调用方必然不可用，但保留返回值避免破坏既有容错路径
    if (ns && typeof ns === 'object' && Object.keys(ns).length === 0) {
      const err = new FgError(
        ErrorCodes.EMPTY_EXPORTS,
        `远程应用 "${name}" 的模块 "${module}" 没有任何导出。请检查 exposes 指向的文件及其 export 声明。`,
        { remote: name, module },
      )
      emitError({ remote: name, error: err })
      console.error(err.message)
    }
    return ns
  }

  function getContainer(name: string): Promise<any> {
    const remote = remotes.get(name)
    if (!remote) {
      throw new FgError(ErrorCodes.REMOTE_UNKNOWN, `未知远程应用 "${name}"。请先注册该远程应用。`, { remote: name })
    }
    return acquireContainer(remote)
  }

  async function preloadRemote(
    spec: string,
    opts: PreloadRemoteOptions = {},
  ): Promise<void> {
    const { remote: name, module } = parseSpec(spec)
    const remote = remotes.get(name)
    if (!remote) {
      throw new FgError(ErrorCodes.REMOTE_UNKNOWN, `未知远程应用 "${name}"。请先注册该远程应用。`, { remote: name })
    }
    const mode = opts.mode ?? 'preload'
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
          emitError({
            remote: name,
            error: new FgError(ErrorCodes.PRELOAD_FAILED, `远程应用 "${name}" 的样式资源加载失败：${href}。请检查文件是否存在以及跨域和缓存配置。`, {
              remote: name,
            }),
          })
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
        existing => existing.rel === rel && existing.href === link.href,
      )
      if (existing) {
        // Only wait on stylesheets whose load event this runtime tracks; an unrelated existing
        // link may have completed before listeners could be attached.
        return as === 'style' && mode === 'preload'
          ? (stylesheetLoads.get(existing) ?? Promise.resolve())
          : Promise.resolve()
      }
      if (mode === 'prefetch') {
        // prefetch 语义：低优先级，等浏览器空闲
        ;(link as any).fetchPriority = 'low'
      }
      const loaded = as === 'style' ? waitForStylesheet(link, href) : Promise.resolve()
      document.head.appendChild(link)
      return as === 'style' && mode === 'preload' ? loaded : Promise.resolve()
    }

    const resolveAssetUrl = (asset: string) => {
      const pageUrl = typeof document !== 'undefined' ? document.baseURI : undefined
      const base = new URL(remote.entry, pageUrl || 'http://fulgurjs.invalid/')
      // URL 相对基准 = entry 所在目录（manifest 契约）。entry 是文件（…/remoteEntry.js）时
      // URL() 天然取其目录；entry 是目录形态（'/remote-a'，根相对配置）时补尾斜杠，
      // 否则 'assets/x.js' 会被解析到站点根（404）。
      if (!base.pathname.endsWith('/') && !base.pathname.split('/').pop()!.includes('.')) {
        base.pathname += '/'
      }
      return new URL(asset, base).href
    }

    try {
      if (remote.manifestUrl) {
        let manifestPromise = remoteManifests.get(remote.manifestUrl)
        if (!manifestPromise) {
          // WP6：manifest fetch 带超时（不设超时的 fetch 可能让 preloadRemote 永久 pending）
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
          // WP4 契约：未知主版本拒绝消费（不静默当空 manifest），降级为仅预载 entry
          const sv = (manifest as { schemaVersion?: unknown }).schemaVersion
          if (typeof sv === 'number' && (!Number.isInteger(sv) || sv > 1)) {
            emitError({
              remote: name,
              error: new FgError(ErrorCodes.PRELOAD_FAILED, `远程应用 "${name}" 的 manifest 协议版本为 ${String(sv)}，当前仅支持版本 1。请统一宿主和远程的插件版本。`, {
                remote: name,
              }),
            })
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
      // 预加载失败不阻断业务，仅上报
      emitError({
        remote: name,
        error: new FgError(ErrorCodes.PRELOAD_FAILED, `远程应用 "${name}" 预加载失败。底层原因：${diagnosticMessage(err)}。请检查 manifest 和资源地址。`, {
          remote: name,
        }),
      })
    }
  }

  // 调试出口：window.__FULGURJS_SCOPE__ / __FULGURJS_INFO__
  const attachDebug = () => {
    if (typeof window === 'undefined') return
    ;(window as any).__FULGURJS_SCOPE__ = shareScopeMap
    ;(window as any).__FULGURJS_INFO__ = {
      get remotes() {
        const out: Record<string, RemoteDebugInfo> = {}
        for (const [k, v] of remotes) {
          out[k] = { ...v.debug, entry: sanitizeUrl(v.entry) }
        }
        return out
      },
      errors: [] as unknown[],
    }
  }
  attachDebug()
  // setup 状态变化不重挂 debug 对象：remotes getter 每次展开最新 debug（含 setup 字段）

  return {
    shareScopeMap,
    initSharing,
    registerShare,
    registerRemotes,
    registerRemote,
    registerPlugins,
    loadShare,
    loadShareSync,
    prepareShares,
    getLoadedShare,
    pinLoadedShare,
    loadRemote,
    getContainer,
    preloadRemote,
    parseSpec,
    clearSessionState,
    /** 适配器边界的观测上报入口（P03）：与运行时内部 emitError 同一通路、hook 与全页去重 */
    reportRemoteError: (info: { remote: string; error: unknown }) => { emitError(info as { remote: string; error: FgError }) },
  }
}

export type FgRuntime = ReturnType<typeof createRuntime>

const g = globalThis as any
export const runtime: FgRuntime = g.__FULGURJS_RUNTIME__ ?? createRuntime()
g.__FULGURJS_RUNTIME__ = runtime

// 运行时单例契约固化：跨源消费方（远程页面/最小宿主）只允许经 globalThis.__FULGURJS_RUNTIME__
// 或 getRuntime() 取这份实例；方法面冻结防意外覆写（shareScopeMap 注册表本身仍可变）。
// 冻结的是单例本体——无论它由哪份打包副本先创建，后续副本拿到的都是同一个冻结对象。
try {
  Object.freeze(runtime)
} catch {
  /* 极端环境（不可冻结）静默降级：契约仍由文档与 getRuntime 保证 */
}

/** 插件版本（与 package.json 同步维护于 src/version.ts，测试拦截漂移；用于跨源副本一致性诊断） */
export const version: string = RUNTIME_VERSION

/**
 * 取当前页面生效的运行时单例（与 globalThis.__FULGURJS_RUNTIME__ 同一实例）。
 *
 * 远程页面禁止静态 import 'virtual:fulgurjs-runtime'——该虚拟模块由远程 dev server
 * 求值，会在远程模块图内实例化独立的运行时副本，破坏渲染上下文
 * （resolveComponent / withDirectives / ref owner 告警、内容区空白）。
 * 跨源取运行时一律用本入口，或直接读全局单例。
 */
export function getRuntime(): FgRuntime {
  return runtime
}

export const initSharing = runtime.initSharing
export const registerShare = runtime.registerShare
export const registerRemotes = runtime.registerRemotes
export const registerRemote = runtime.registerRemote
export const registerPlugins = runtime.registerPlugins
export const loadShare = runtime.loadShare
/** 同步读取已就绪共享实例（高级诊断用，公开导出；CJS 垫片同源复用） */
export const getLoadedShare = runtime.getLoadedShare
/** 同步静态导入门面的统一协商入口（V8-SYNC-FACADE；内部使用，不进公开入口壳清单） */
// 页面先加载旧版本内核时不能替换冻结的单例；用既有异步 API 完成准备，
// 保持补丁版本远程与旧宿主的协议兼容。完整两阶段屏障由 5.7.1 内核提供。
export const prepareShares = runtime.prepareShares || (async (requests: Array<{ name: string; opts: LoadShareOptions }>) => {
  for (const { name, opts } of requests) await runtime.loadShare(name, opts)
})
export const loadShareSync = runtime.loadShareSync
export const pinLoadedShare = runtime.pinLoadedShare
export const loadRemote = runtime.loadRemote
export const getContainer = runtime.getContainer
export const preloadRemote = runtime.preloadRemote
export const parseSpec = runtime.parseSpec
/** 退出清理的运行时侧：作废全部远程的会话信号与 onSession 去重状态（clearAppContext 调用） */
export const clearSessionState = runtime.clearSessionState
export const shareScopeMap = runtime.shareScopeMap

/** default 导出 interop：ESM 取 .default；CJS 命名空间回退整体 */
export function unwrapDefault(ns: any): any {
  if (ns && typeof ns === 'object' && 'default' in ns) {
    const d = ns.default
    return d !== undefined ? d : ns
  }
  return ns
}

export default runtime
