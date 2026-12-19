/**
 * Vue 应用统一入口（/vue）。
 *
 * 一个入口覆盖 Vue 应用代码需要的全部能力：
 * - 框架无关运行时（loadRemote/loadShare/上下文/页面表契约——与 /runtime 同一份单例）；
 * - Vue 组件与页面适配（remoteComponent/createHostPages）；
 * - Vue 统一装配与子应用桥接契约（defineApplication / defineBridgeApp，远程 ./bridge 模块默认导出）；
 * - Vue 宿主桥接工厂（createVueBridgeApp）；
 * - Vue 路由同步（createVueBridgeNavigation 宿主端口 + connectVueBridgeRouter 子应用接线）。
 *
 * 可选依赖边界：vue-router 为可选——只加载 Vue 组件/模块、不用路由同步的工程不因本入口
 * 被强制安装/解析 vue-router（bridge-router-vue 仅类型导入 vue-router；
 * tests/runtime-entry-graph 守护导入图）。
 */
export {
  initSharing, registerShare, registerRemotes, registerRemote, registerPlugins,
  loadShare, loadRemote, getLoadedShare, pinLoadedShare, getContainer,
  preloadRemote, parseSpec, getRuntime, shareScopeMap, unwrapDefault, version,
  clearSessionState,
} from './runtime/index'
export type {
  ShareEntry, ShareScope, ShareScopeMap, RemoteConfig,
  LoadShareOptions, LoadRemoteOptions, PreloadRemoteOptions,
  RuntimePlugin, RuntimeHooks, RemoteDebugInfo, FgRuntime,
  RemoteSetupContext, RemoteSetupModule,
} from './runtime/index'
export { provideAppContext, getAppContext, requireAppContext, clearAppContext } from './context'
export type { AppContext } from './context'
export { definePages, validatePages } from './pages'
export type { PageRouteLike, PagesOptions, PageViolation, RemoteSchemaEntry } from './pages'
// 远程类型注册表（与 /runtime、/react 共享同一声明；见 runtime-entry 的注册表说明）。
// 包自引用保证 dist 各入口引用同一个可增强接口（相对路径会被 dts 打包内联成私有副本）
export type { FgRemoteTypes, FgStaticEntry, FgRemoteModule } from '@fulgurjs/federation/internal/registry.js'
export type { FgComponentEntry, FgBridgeEntry, FgBridgeAppProps, FgBridgePropsOf } from './remote-types'

import { loadRemote } from './runtime/index'
import { createRemoteComponent, createHostPages as createHostPagesWithLoader } from './vue-adapter'
import { defineBridgeApp as defineVueBridgeApp } from './bridge-app-vue'
import { createVueBridgeAppWithLoader } from './bridge-host-vue'
import { createVueBridgeNavigation, connectVueBridgeRouter, installVueBridgeRouter, type VueBridgeRouterConnection } from './bridge-router-vue'
import { createBridgeSession, type BridgeSession } from './bridge-session'
import { createAutomaticBridgeSession } from './bridge-session-auto'
import { hasBridgeMount } from './bridge-core'
import type { BridgeHostRouting } from './bridge-router-core'

export type { RemoteComponentOptions, HostPagesOptions, HostPages, ResolvedHostPage, FgRemoteVueComponent, FgVueRemoteProps } from './vue-adapter'
export type { BridgeApp, BridgeLifecycle, BridgeTaskScope, VueBridgeAppFactory, VueBridgeAppContext, VueBridgeAppSetup } from './bridge-app-vue'
export type { VueBridgeAppOptions, FgVueBridgeWrapper } from './bridge-host-vue'
export type { BridgeHostNavigation } from './bridge-router-core'
export { resolveBridgeRoutePath } from './bridge-route-path'
export type { ResolveBridgeRoutePathOptions, ResolvedBridgeRoutePath } from './bridge-route-path'
export type { VueBridgeRouterConnection, BridgeHostRouting }
export type { BridgeSession }

// 这些工厂仅返回绑定 loader 的闭包；不访问 DOM、不加载远程。未使用的绑定可安全裁剪。
export const remoteComponent = /*#__PURE__*/ createRemoteComponent(loadRemote)
/** 宿主页面适配器（绑定本包运行时的 loadRemote；选项与返回值类型见 vue-adapter） */
export function createHostPages(options: Parameters<typeof createHostPagesWithLoader>[0]) {
  return createHostPagesWithLoader(options, loadRemote)
}
/** Vue 子应用桥接契约（远程 ./bridge 模块默认导出） */
export const defineBridgeApp = defineVueBridgeApp
export { defineApplication } from './bridge-app-vue'
export type { VueApplicationFactory, VueApplicationContext, VueApplicationSetup, DefineVueBridgeAppOptions } from './bridge-app-vue'
export type { Application, ApplicationHandle } from './application-core'
export { bindStoreToApp } from './vue-store'
/** Vue 宿主桥接工厂：返回 `{ appProps: P; sessionKey?: string | null }` 形态的包装组件 */
export const createVueBridgeApp = /*#__PURE__*/ createVueBridgeAppWithLoader(loadRemote, createAutomaticBridgeSession)
/** 宿主导航端口（URL 同步）：包住宿主 vue-router 实例，传给桥接组件的 routing prop */
export { createVueBridgeNavigation }
/** 子应用侧 memory router 接线（await connection.ready 后再 app.use(router)） */
export { connectVueBridgeRouter }
/**
 * 子应用路由接线一次完成（校验宿主通道 MFU-034 → connect → await ready → app.use(router)）：
 * 需要在初始路由就绪后继续装配时使用；一般工厂返回 { app, router } 自动接线。
 */
export { installVueBridgeRouter }
/** 宿主会话代次管理器（sessionKey 生成/持久化/renew/clear；绑定桥接组件 :session-key） */
export { createBridgeSession }
/** 判断指定应用或工厂上下文是否属于桥接形态。 */
export { hasBridgeMount }

import type { RemoteSchemaEntry } from './pages'
export type RemoteSchema = Record<string, RemoteSchemaEntry>
/** 无插件转换的场景（构建、Node 导入）如实返回空清单。 */
export const remoteSchema: RemoteSchema = {}
