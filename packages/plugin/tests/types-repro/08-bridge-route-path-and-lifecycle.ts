/**
 * F02 / F05 公开 API 正负类型守卫：
 * - resolveBridgeRoutePath 传入未声明选项（如 baseOrigin）必须编译期报错（@ts-expect-error）；
 * - allowedOrigins 传错类型必须报错；
 * - BridgeLifecycle.capture / onActiveChange / isActive / isMounted 签名完整。
 */
import {
  resolveBridgeRoutePath,
  defineApplication,
  type ResolveBridgeRoutePathOptions,
  type ResolvedBridgeRoutePath,
  type BridgeLifecycle,
  type BridgeTaskScope,
} from '@fulgurjs/federation/vue'
import { resolveBridgeRoutePath as resolveFromRuntime } from '@fulgurjs/federation/runtime'
import { createApp } from 'vue'

// 正向：合法选项与完整返回结构
const validOpts: ResolveBridgeRoutePathOptions = {
  prefixes: ['/main/lowcode', '/lowcode'],
  allowedOrigins: ['https://example.com'],
  stripTrailingSlash: true,
}
const resolved: ResolvedBridgeRoutePath = resolveBridgeRoutePath('/main/lowcode/form/1?x=1#top', validOpts)
const matched: boolean = resolved.matched
const matchedPrefix: string | null = resolved.matchedPrefix
const external: boolean = resolved.external
const fullPath: string = resolved.fullPath
void matched
void matchedPrefix
void external
void fullPath

const fromRuntime: ResolvedBridgeRoutePath = resolveFromRuntime('/lowcode/form/2', { prefixes: ['/lowcode'] })
void fromRuntime

// 负向：传入不存在的 baseOrigin（P0 真实踩坑回归）必须在编译期报错
resolveBridgeRoutePath('/main/lowcode/form/1', {
  prefixes: ['/main/lowcode'],
  // @ts-expect-error baseOrigin 不是合法选项，应使用 allowedOrigins
  baseOrigin: 'https://example.com',
})

// 负向：allowedOrigins 必须是字符串数组而非单个字符串
resolveBridgeRoutePath('/main/lowcode/form/1', {
  // @ts-expect-error allowedOrigins 必须为 readonly string[]
  allowedOrigins: 'https://example.com',
})

// 负向：stripTrailingSlash 必须是 boolean
resolveBridgeRoutePath('/main/lowcode/form/1', {
  // @ts-expect-error stripTrailingSlash 必须为 boolean
  stripTrailingSlash: 'yes',
})

// F02 BridgeLifecycle & BridgeTaskScope 签名正负校验
const app = defineApplication((_props, ctx) => {
  const lc: BridgeLifecycle = ctx
  const mounted: boolean = lc.isMounted()
  const active: boolean = lc.isActive()
  const off: () => void = lc.onActiveChange((next: boolean) => { void next })
  const guard: () => boolean = lc.capture(() => 'rec-1', { allowInactive: true })
  const scope: BridgeTaskScope<string> = lc.createScope('rec-1')
  const key: string = scope.getKey()
  scope.setKey('rec-2')
  // @ts-expect-error 字符串作用域不接受数字键
  scope.setKey(123)
  scope.invalidate()
  const scopeGuard: () => boolean = scope.capture({ allowInactive: true })
  scope.dispose()

  // 显式联合类型（含 null / undefined）、对象引用与无参默认 unknown
  const nullableScope = lc.createScope<string | null>(null)
  nullableScope.setKey('rec-3')
  nullableScope.setKey(null)
  // @ts-expect-error string | null 作用域不接受数字键
  nullableScope.setKey(42)

  const optionalScope = lc.createScope<string | undefined>(undefined)
  optionalScope.setKey('rec-4')
  optionalScope.setKey(undefined)

  const objScope = lc.createScope({ id: 1 })
  objScope.setKey({ id: 2 })
  // @ts-expect-error 对象作用域不接受字符串键
  objScope.setKey('bad')

  const defaultScope: BridgeTaskScope = lc.createScope()
  const defaultKey: unknown = defaultScope.getKey()
  defaultScope.setKey('any')
  defaultScope.setKey(123)

  void mounted
  void active
  void off
  void guard
  void key
  void scopeGuard
  void defaultKey
  // @ts-expect-error capture 选项只接受 allowInactive
  lc.capture(() => 'rec-1', { keepAlive: true })
  // @ts-expect-error scope.capture 选项只接受 allowInactive
  scope.capture({ keepAlive: true })
  return createApp({ render: () => null })
})
void app
