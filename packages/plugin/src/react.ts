/**
 * React 应用统一入口（/react）。
 *
 * 一个入口覆盖 React 应用代码需要的全部能力：
 * - 框架无关运行时（loadRemote/loadShare/上下文/页面表契约——与 /runtime 同一份单例）；
 * - React 组件与页面适配（remoteComponent/useLoadRemote/RemoteErrorBoundary/createReactHostPages）；
 * - React 统一装配与子应用桥接契约（defineApplication / defineBridgeApp，远程 ./bridge 模块默认导出）；
 * - React 宿主桥接工厂（createReactBridgeApp）；
 * - React 路由同步（createReactBridgeNavigation 宿主端口 + createReactBridgeRouter 子应用接线）。
 *
 * 可选依赖边界：react-router-dom 为可选——只加载 React 组件/模块、不用路由同步的工程
 * 不因本入口被强制安装/解析 react-router-dom（bridge-router-react 对 react-router-dom
 * 仅类型导入 + 模块级按需预热；tests/runtime-entry-graph 守护导入图）。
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
// 远程类型注册表（与 /runtime、/vue 共享同一声明；见 runtime-entry 的注册表说明）。
// 包自引用保证 dist 各入口引用同一个可增强接口（相对路径会被 dts 打包内联成私有副本）
export type { FgRemoteTypes, FgStaticEntry, FgRemoteModule } from '@fulgurjs/federation/internal/registry.js'
export type { FgComponentEntry, FgBridgeEntry, FgBridgeAppProps, FgBridgePropsOf } from './remote-types'
import { loadRemote } from './runtime/index'
import {
  RemoteErrorBoundary,
  createRemoteComponent,
  createReactHostPages as createReactHostPagesWithLoader,
  createUseLoadRemote,
} from './react-adapter'
import { defineBridgeApp as defineReactBridgeApp } from './bridge-app-react'
import { createReactBridgeAppWithLoader } from './bridge-host-react'
import { createReactBridgeNavigation, createReactBridgeRouter, type ReactBridgeCancelPolicy, type ReactBridgeRouterConnection, type BridgeHostRouting } from './bridge-router-react'
import { hasBridgeMount } from './bridge-core'

export { RemoteErrorBoundary }
// 这些工厂仅返回绑定 loader 的闭包；不访问 DOM、不加载远程。未使用的绑定可安全裁剪。
export const remoteComponent = /*#__PURE__*/ createRemoteComponent(loadRemote)
export const useLoadRemote = /*#__PURE__*/ createUseLoadRemote(loadRemote)
/** React 子应用桥接契约（远程 ./bridge 模块默认导出） */
export const defineBridgeApp = defineReactBridgeApp
export { defineApplication } from './bridge-app-react'
export type { ReactApplicationContext, ReactApplicationFactory, ReactApplicationSetup, DefineReactBridgeAppOptions } from './bridge-app-react'
export type { Application, ApplicationHandle } from './application-core'
/** React 宿主桥接工厂：返回 `ComponentType<{ appProps: P; sessionKey?: string | null }>` */
export const createReactBridgeApp = /*#__PURE__*/ createReactBridgeAppWithLoader(loadRemote)
/** 宿主导航端口（URL 同步）：包住宿主 data router，传给桥接组件的 routing prop */
export { createReactBridgeNavigation }
/** 子应用侧受控 memory data router（返回 { element, dispose }，element 直接作为工厂返回值） */
export { createReactBridgeRouter }
/** 判断指定应用或工厂上下文是否属于桥接形态。 */
export { hasBridgeMount }
/** 宿主桥接组件 routing prop 的类型（宿主启用 URL 同步时传入） */
export type { BridgeHostNavigation } from './bridge-router-core'
export type { BridgeHostRouting }
/** 宿主导航可取消预判 */
export type { ReactBridgeCancelPolicy }
export type { ReactBridgeRouterConnection }
/** 宿主桥接工厂选项与宿主入口 */
export type { ReactBridgeAppOptions, BridgeErrorFallback } from './bridge-host-react'
/** 宿主页面适配器（绑定本包运行时的 loadRemote；选项与返回值类型见 react-adapter） */
export function createReactHostPages(options: Parameters<typeof createReactHostPagesWithLoader>[0]) {
  return createReactHostPagesWithLoader(options, loadRemote)
}
export type {
  ReactRemoteComponentOptions, RemoteErrorFallback,
  UseLoadRemoteOptions, UseLoadRemoteResult,
  RemoteErrorBoundaryProps,
  ReactHostPagesOptions, ReactHostPages, ResolvedHostPage, FgReactRemoteProps,
} from './react-adapter'
export type { BridgeApp, BridgeLifecycle, BridgeTaskScope, ReactBridgeAppFactory, ReactBridgeAppContext } from './bridge-app-react'
export { resolveBridgeRoutePath } from './bridge-route-path'
export type { ResolveBridgeRoutePathOptions, ResolvedBridgeRoutePath } from './bridge-route-path'
import type { RemoteSchemaEntry } from './pages'
export type RemoteSchema = Record<string, RemoteSchemaEntry>
/** 无插件转换的场景（构建、Node 导入）如实返回空清单。 */
export const remoteSchema: RemoteSchema = {}
