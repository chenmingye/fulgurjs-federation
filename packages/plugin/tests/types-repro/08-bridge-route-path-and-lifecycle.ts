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
  const scope: BridgeTaskScope = lc.createScope('rec-1')
  const key: unknown = scope.getKey()
  scope.setKey('rec-2')
  scope.invalidate()
  const scopeGuard: () => boolean = scope.capture({ allowInactive: true })
  scope.dispose()
  void mounted
  void active
  void off
  void guard
  void key
  void scopeGuard
  // @ts-expect-error capture 选项只接受 allowInactive
  lc.capture(() => 'rec-1', { keepAlive: true })
  // @ts-expect-error scope.capture 选项只接受 allowInactive
  scope.capture({ keepAlive: true })
  return createApp({ render: () => null })
})
void app
