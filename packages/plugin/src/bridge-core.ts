/**
 * 桥接核心（框架无关）：契约类型、契约校验（MFU-015）、页面级会话登记与
 * AppContext 生成代次校验（MFU-016/017）。
 *
 * 两个宿主适配器（bridge-host-vue/react）与两个子应用适配器（bridge-app-vue/react）
 * 共用本模块；本文件不得 import vue/react/react-dom（导入图隔离，BR12 断言），
 * 也不 import 运行时内核——宿主适配器只接收注入的 loadRemote。
 */
import { clearAppContext } from './context'
import type { AppContext } from './context'
import {
  bridgeLifecycleError,
  bridgeSessionMismatchError,
  invalidBridgeContractError,
  invalidSessionKeyError,
} from './bridge-errors'
import type { BridgeLifecycleSource, BridgeMountOptions, BridgeRoutingProtocol } from './bridge-router-core'

/** 业务记录/任务作用域：以单调递增代次彻底防止 A -> B -> A（即使中间从未调用守卫）及同记录重开误复用 */
export interface BridgeTaskScope<K = unknown> {
  /** 读取当前作用域记录键 */
  getKey(): K
  /** 更新当前业务记录键：与当前键不同（!Object.is）时同步推进代次并使旧守卫永久失效；相同值重复赋值不触发失效 */
  setKey(nextKey: K): void
  /** 主动推进代次，使本作用域此前所有守卫永久失效（适用于同记录重新打开为新业务实例或手动取消在途结果） */
  invalidate(): void
  /** 捕获当前作用域与实例生命周期快照，返回永久失效语义的守卫函数（零新增监听器） */
  capture(options?: { allowInactive?: boolean }): () => boolean
  /** 永久销毁当前作用域并使该作用域下全部守卫永久失效 */
  dispose(): void
}

/** 子应用实例生命周期能力（由桥接/独立启动上下文提供；支持 KeepAlive 失活感知与异步结果守卫） */
export interface BridgeLifecycle {
  /** 当前实例是否尚未卸载/作废（缓存失活时仍为 true，真正卸载或换会话后为 false） */
  isMounted(): boolean
  /** 当前实例是否已挂载且处于激活（前台可见）状态；失活或卸载后为 false */
  isActive(): boolean
  /** 订阅激活/失活状态切换（仅在真实变化时触发；卸载时自动清理全部监听） */
  onActiveChange(listener: (active: boolean) => void): () => void
  /**
   * 捕获当前实例快照（可选传入业务主键 getter），在异步操作完成后判断结果是否仍有效：
   * - 默认前台任务要求未卸载、创建时处于激活态、且期间未发生过失活/重激活（失活后即使重激活也不得复活）；
   * - 传入 `{ allowInactive: true }` 时允许跨失活/重激活存活，但仍受卸载、换会话与业务主键变化约束；
   * - 任一守卫一旦失效（卸载、失活或观测到业务主键变化）即永久保持 false；
   * - 注意：普通无状态 getter 只能在调用守卫时读取瞬时值，无法感知两次读取之间未观测到的 A -> B -> A 切换；
   *   需要防止 A -> B -> A 或同记录重开时，请使用 `createScope(initialKey)` 并通过 `setKey()` / `invalidate()` 推进代次。
   */
  capture(getKey?: () => unknown, options?: { allowInactive?: boolean }): () => boolean
  /** 创建受当前实例生命周期托管的业务任务作用域（支持显式 setKey / invalidate 防止 A -> B -> A 与同记录重开） */
  createScope<K = unknown>(): BridgeTaskScope<K | undefined>
  createScope<K>(initialKey: K): BridgeTaskScope<K>
}

export interface BridgeActivationController extends BridgeLifecycleSource {
  setActive(active: boolean): void
  dispose(): void
}

/** 宿主侧按挂载代次创建的激活状态控制器（KeepAlive/active prop 变更时通知子应用，卸载时只清理一次） */
export function createBridgeActivation(initialActive = true): BridgeActivationController {
  let active = initialActive
  let disposed = false
  const listeners = new Set<(active: boolean) => void>()
  return {
    isActive: () => !disposed && active,
    onActiveChange(listener) {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setActive(next) {
      if (disposed || active === next) return
      active = next
      for (const fn of [...listeners]) {
        try { fn(active) } catch (e) { console.error('[fulgurjs] 桥接激活状态监听异常（已隔离）：', e) }
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      active = false
      listeners.clear()
    },
  }
}

/** 子应用侧生命周期视图：绑定实例 signal 与可选宿主激活源（独立启动无 source 时默认激活直到卸载） */
export function createBridgeLifecycle(signal: AbortSignal, source?: BridgeLifecycleSource): BridgeLifecycle {
  const isMounted = () => !signal.aborted
  const isActive = () => !signal.aborted && (source ? source.isActive() : true)
  // 单调递增激活代次：每次真实失活/激活切换均递增，防止失活后重激活让旧前台守卫复活；
  // 仅在 lifecycle 级注册一条共享监听并在 signal 中止时自动清理，避免高频 capture() 累积监听器。
  let activeEpoch = 0
  if (source && !signal.aborted) {
    const offEpoch = source.onActiveChange(() => { activeEpoch++ })
    signal.addEventListener('abort', offEpoch, { once: true })
  }
  const onActiveChange = (listener: (active: boolean) => void): (() => void) => {
    if (signal.aborted || !source) return () => {}
    const off = source.onActiveChange((next) => { if (!signal.aborted) listener(next) })
    const onAbort = () => off()
    signal.addEventListener('abort', onAbort, { once: true })
    return () => {
      signal.removeEventListener('abort', onAbort)
      off()
    }
  }
  const capture = (getKey?: () => unknown, options?: { allowInactive?: boolean }): (() => boolean) => {
    const allowInactive = Boolean(options?.allowInactive)
    // 创建时已卸载，或前台任务在失活期间创建：永久失效（后续重新激活不得复活）
    if (signal.aborted || (!allowInactive && !isActive())) {
      return () => false
    }
    const capturedEpoch = activeEpoch
    const expected = getKey ? getKey() : undefined
    // 单调失效锁存：一旦观测到失效（卸载、失活、激活代次漂移或业务主键变化），永久保持 false
    let invalidated = false
    return () => {
      if (invalidated) return false
      if (signal.aborted) {
        invalidated = true
        return false
      }
      if (!allowInactive && (activeEpoch !== capturedEpoch || !isActive())) {
        invalidated = true
        return false
      }
      if (getKey && !Object.is(getKey(), expected)) {
        invalidated = true
        return false
      }
      return true
    }
  }
  function createScope<K = unknown>(): BridgeTaskScope<K | undefined>
  function createScope<K>(initialKey: K): BridgeTaskScope<K>
  function createScope<K>(initialKey?: K): BridgeTaskScope<K | undefined> {
    let currentKey = initialKey
    let scopeEpoch = 0
    let disposed = false
    return {
      getKey: () => currentKey,
      setKey(nextKey: K | undefined) {
        if (disposed || signal.aborted) return
        if (Object.is(currentKey, nextKey)) return
        currentKey = nextKey
        scopeEpoch++
      },
      invalidate() {
        if (disposed || signal.aborted) return
        scopeEpoch++
      },
      capture(options?: { allowInactive?: boolean }): () => boolean {
        const allowInactive = Boolean(options?.allowInactive)
        if (disposed || signal.aborted || (!allowInactive && !isActive())) {
          return () => false
        }
        const capturedActiveEpoch = activeEpoch
        const capturedScopeEpoch = scopeEpoch
        let invalidated = false
        return () => {
          if (invalidated) return false
          if (disposed || signal.aborted || scopeEpoch !== capturedScopeEpoch) {
            invalidated = true
            return false
          }
          if (!allowInactive && (activeEpoch !== capturedActiveEpoch || !isActive())) {
            invalidated = true
            return false
          }
          return true
        }
      },
      dispose() {
        if (disposed) return
        disposed = true
        scopeEpoch++
      },
    }
  }
  return { isMounted, isActive, onActiveChange, capture, createScope }
}

/** 子应用桥接契约（远程 ./bridge 模块的默认导出；任务书 §3.2） */
export interface BridgeApp {
  /** 首次根提交完成时才算挂载成功；同一容器未卸载前重复 mount 是契约违例 */
  mount(el: HTMLElement, props?: Record<string, unknown>, options?: BridgeMountOptions): void | Promise<void>
  /** 同步使当前挂载代次失效并清理已创建的 root；未知容器为 no-op */
  unmount(el: HTMLElement): void
  /**
   * 路由协议声明（URL 同步）：defineBridgeApp(工厂, { routing: true }) 时写入
   * { protocol: 1 }。宿主启用 routing 时必须存在且 protocol === 1（MFU-031），
   * 不允许静默退回 memory 假装深链成功。
   */
  routing?: BridgeRoutingProtocol
}

/** 远程模块 → 契约校验（默认导出须含函数类型的 mount/unmount，否则 MFU-015） */
export function assertBridgeContract(spec: string, mod: unknown): BridgeApp {
  const contract = (mod as { default?: unknown } | null | undefined)?.default ?? mod
  if (
    contract === null ||
    typeof contract !== 'object' ||
    typeof (contract as BridgeApp).mount !== 'function' ||
    typeof (contract as BridgeApp).unmount !== 'function'
  ) {
    throw invalidBridgeContractError(spec, mod)
  }
  return contract as BridgeApp
}

// 应用/工厂上下文携带自己的形态，不在页面存储全局开关。
// Symbol.for 只统一标记键；值位于具体对象上，跨运行时副本也不会串应用。
const BRIDGE_MOUNT_KEY = Symbol.for('@fulgurjs/federation/bridge-mode')

/** 内部装配标记：上下文在工厂前标记，Vue app 在 mount 前标记。 */
export function markBridgeMount(target: object): void {
  Object.defineProperty(target, BRIDGE_MOUNT_KEY, { value: true })
}

/** 判断指定应用或工厂上下文的运行形态；不是页面是否存在任意子应用。 */
export function hasBridgeMount(target: object | undefined | null): boolean {
  return target != null && (target as Record<symbol, unknown>)[BRIDGE_MOUNT_KEY] === true
}

// ── 页面级桥接会话登记（同页多实例单会话约束，任务书 §4.5）──────────────────────

/** 活跃桥接实例按受控 sessionKey 计数（attempt 开始登记、unmount/失效释放） */
const activeBridgeSessions = new Map<string, number>()

/**
 * 登记一个受控会话代次；页面已有不同 sessionKey 的活跃桥接实例时拒绝（MFU-017）。
 * 同一会话的多实例并存合法（计数递增）。
 */
export function acquireBridgeSession(spec: string, sessionKey: string): void {
  for (const [active] of activeBridgeSessions) {
    if (active !== sessionKey && (activeBridgeSessions.get(active) ?? 0) > 0) {
      throw bridgeSessionMismatchError(spec, sessionKey, active, { reason: 'active-instance' })
    }
  }
  activeBridgeSessions.set(sessionKey, (activeBridgeSessions.get(sessionKey) ?? 0) + 1)
}

/** 释放一个受控会话代次（unmount/换代/失败清理时调用；幂等） */
export function releaseBridgeSession(sessionKey: string): void {
  const n = activeBridgeSessions.get(sessionKey) ?? 0
  if (n <= 1) activeBridgeSessions.delete(sessionKey)
  else activeBridgeSessions.set(sessionKey, n - 1)
}

// ── 会话与 AppContext 代次校验（任务书 §4.3）────────────────────────────────────

export interface BridgeContextResolution {
  /** 校验通过后需要由桥接层写入全局的快照；undefined = 复用现有 AppContext，无需写入 */
  provide?: Partial<AppContext> & Record<string, unknown>
}

/**
 * 挂载前同步校验会话与上下文快照；校验失败保留原上下文，确认换代后清理旧代次。
 *
 * - getter 抛错/返回非对象/thenable → MFU-016（phase: getContext）；
 * - 自动会话可补入缺省的快照sessionKey；显式矛盾仍拒绝；
 * - 受控 sessionKey 与快照或现有 AppContext 不一致 → MFU-017（不写任何全局状态）；
 * - 新会话（与全局当前 sessionKey 不同）先 clearAppContext 清旧账号残留，
 *   避免 provideAppContext 顶层 merge 留下旧账号独有字段（BR06）。
 *
 * 会话登记（acquireBridgeSession/releaseBridgeSession）由宿主适配器在代次边界管理，
 * 本函数不重复登记——重试同会话不得叠加计数。
 *
 * controlled 语义：非空字符串 = 受控校验；undefined = 不启用受控校验（快照照常提供，
 * 远程 onSession 由 runtime 按 AppContext.sessionKey 判定）；null 由调用方先行短路。
 */
export function resolveBridgeContext(
  spec: string,
  controlled: string | undefined,
  getContext: (() => Partial<AppContext> & Record<string, unknown>) | undefined,
  managedSession = false,
): BridgeContextResolution {
  // 自动会话不能把预先发布的业务上下文静默替换成只有代次的空快照。
  if (managedSession && controlled !== undefined && !getContext) {
    const existing = (globalThis as { __FULGURJS_APP_CONFIG__?: Partial<AppContext> }).__FULGURJS_APP_CONFIG__
    if (existing?.sessionKey === controlled) return {}
    if (existing && Object.keys(existing).some(key => key !== 'sessionKey')) {
      throw bridgeLifecycleError('getContext', spec, new Error(
        '自动会话发现已有宿主上下文，但未提供 getContext。请传入同步 getter，返回本次登录的 user/getToken/events 快照；原上下文已保留。'
      ))
    }
    clearAppContext()
    return { provide: { sessionKey: controlled } }
  }
  if (getContext) {
    let snapshot: Partial<AppContext> & Record<string, unknown>
    try {
      snapshot = getContext()
    } catch (e) {
      throw bridgeLifecycleError('getContext', spec, e)
    }
    if (snapshot === null || typeof snapshot !== 'object' || typeof (snapshot as { then?: unknown }).then === 'function') {
      throw bridgeLifecycleError('getContext', spec, describeContextValue(snapshot))
    }
    // 自动会话只补插件自己生成的代次；显式声明了不同代次仍按原合同拒绝，不能覆盖矛盾。
    if (managedSession && controlled !== undefined && snapshot.sessionKey === undefined) {
      snapshot = { ...snapshot, sessionKey: controlled }
    }
    if (controlled !== undefined && snapshot.sessionKey !== controlled) {
      throw bridgeSessionMismatchError(spec, controlled, snapshot.sessionKey, { reason: 'getter-snapshot' })
    }
    // 快照会话与全局当前会话不同 = 换代：先清旧账号独有字段（clear 同时作废旧会话信号），
    // 再写新快照；同会话重复 provide 幂等 merge 即可。
    const current = currentSessionKey()
    if (snapshot.sessionKey !== undefined && snapshot.sessionKey !== current) {
      clearAppContext()
    }
    return { provide: snapshot }
  }
  if (controlled !== undefined) {
    // 无 getter：校验现有 AppContext（宿主桥已 provide 过当前会话）
    const current = currentSessionKey()
    if (current !== controlled) {
      throw bridgeSessionMismatchError(spec, controlled, current, { reason: 'app-context' })
    }
  }
  return {}
}

/** 页面级 AppContext 镜像上的当前登录代次（无则 undefined；不经运行时单例） */
function currentSessionKey(): string | undefined {
  const sk = ((globalThis as any).__FULGURJS_APP_CONFIG__ ?? {}).sessionKey
  return typeof sk === 'string' && sk !== '' ? sk : undefined
}

/** getContext 非法返回值的安全描述：诊断分支不得再次触发空值访问（null/undefined 读属性即 TypeError） */
function describeContextValue(snapshot: unknown): string {
  if (snapshot === null) {
    return 'getContext 返回了 null。它必须是同步返回快照对象的纯 getter：返回值应为包含本次会话快照的对象' +
      '（受控 sessionKey 时须含相同 sessionKey），不能返回 null。'
  }
  if (snapshot === undefined) {
    return 'getContext 返回了 undefined。它必须是同步返回快照对象的纯 getter：返回值应为包含本次会话快照的对象，' +
      '请检查 getter 是否漏写 return 或返回了未初始化的变量。'
  }
  if (typeof (snapshot as { then?: unknown }).then === 'function') {
    return 'getContext 返回了 Promise/thenable。它必须是同步 getter，不得返回 Promise：异步获取用户资料请在宿主完成后再让桥接组件进入可挂载状态。'
  }
  return `getContext 返回了非对象值（${typeof snapshot}："${String(snapshot)}"）。它必须是同步返回快照对象的纯 getter，返回值应为对象而不是原始值。`
}

/** 受控 sessionKey 受控值合法性：只接受 undefined / null / 非空字符串（任务书 BN10） */
export function assertControlledSessionKey(spec: string, value: unknown): void {
  if (value === undefined || value === null) return
  if (typeof value === 'string' && value !== '') return
  throw invalidSessionKeyError(spec, value)
}

/** 适配层参数校验（与 vue/react 适配器同口径：retries 0-10 整数、timeout 正有限数） */
export function assertBridgeOptions(source: string, opts: { retries?: number; timeout?: number }): void {
  if (opts.retries !== undefined && (typeof opts.retries !== 'number' || !Number.isInteger(opts.retries) || opts.retries < 0 || opts.retries > 10)) {
    throw new Error(
      `[fulgurjs] ${source} 的 retries 配置无效：当前为 ${String(opts.retries)}，应为 0 到 10 的整数。请修正选项。`,
    )
  }
  if (opts.timeout !== undefined && (typeof opts.timeout !== 'number' || !Number.isFinite(opts.timeout) || opts.timeout <= 0)) {
    throw new Error(
      `[fulgurjs] ${source} 的 timeout 配置无效：当前为 ${String(opts.timeout)}，应为大于 0 的有限毫秒数。请修正选项。`,
    )
  }
}

/**
 * 桥接加载等待上限（与 React remoteComponent.timeout 同语义）：
 * 只结束本次等待，不取消已发出的共享 loadRemote 请求；迟到的成功/失败一律丢弃。
 */
export function withBridgeTimeout<T>(p: Promise<T>, ms: number, spec: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(
        `[fulgurjs] 桥接应用 "${spec}" 加载等待超过 ${ms} 毫秒（适配层 timeout）。` +
          '该超时只结束本次等待，不取消已发出的共享请求；可点击「重试加载」建立新的尝试。',
      ))
    }, ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}
