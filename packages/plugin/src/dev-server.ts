/**
 * 开发服务编排：dev 中间件（remoteEntry / manifest / 类型资源）、
 * 远程类型预热与关停生命周期、宿主远程类型后台同步、启动探针与共享路径预扫描。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ViteDevServer } from 'vite'
import type { NormalizedOptions } from './options'
import { genDevManifest, genDevRemoteEntry } from './virtual'
import { createDevTypesServer, isTypesInputChange, type DevTypesServer } from './dts-serve'
import { startRemoteTypesSyncLoop, removeGeneratedTypes } from './dts-sync'
import { probeRemotesAndBuildSchema, genEmptyRemoteSchemaModule, genRemoteSchemaModule } from './remote-schema'
import { formatFulgurjsDiagnostic } from './diagnostics'
import {
  DEV_INSPECT_PATH,
  buildDevInspectPayload,
  genDevInspectHtml,
  probeDevRemotes,
} from './dev-inspect'
import { corsHeadersFor } from './dev-cors'

export interface DevServerContext {
  normalized?: NormalizedOptions
  command: 'serve' | 'build'
  base: string
  resolvedSharedPaths: Map<string, string | null>
}

export interface DevServerController {
  /** 在 config 预热或 configureServer 阶段获取/复用 dev 类型服务实例 */
  prepareTypes(normalized: NormalizedOptions): DevTypesServer
  /** 释放 config 预热租约、watcher 与编译子进程（含 vueCompiler） */
  stopEarlyTypes(): void
  /** 读取或触发 dev 远程 schema 探针模块（供 virtual:fulgurjs-remote-schema 复用） */
  loadRemoteSchema(normalized: NormalizedOptions): Promise<string>
  /** 挂载 Vite dev server 中间件、类型服务/同步、启动探针与 404 诊断 */
  configureServer(server: ViteDevServer, ctx: DevServerContext): (() => void) | undefined
}

// 仅收集参与共享改写的物理路径；不能在入口扫描前向Vite登记优化依赖。
function warmResolvedSharedPaths(
  server: ViteDevServer,
  normalized: NormalizedOptions,
  resolvedSharedPaths: Map<string, string | null>,
): void {
  if (!normalized.devSharedSelf) return
  // Vite 5–8 的容器运行时支持内部scan标记，公开类型省略了它；保留公开isEntry
  // 参数并显式标注扩展，避免普通resolveId登记missing import并提前切换优化批次。
  const resolveOptions: NonNullable<Parameters<ViteDevServer['pluginContainer']['resolveId']>[2]> & { scan: true } = {
    isEntry: false,
    scan: true,
  }
  for (const s of normalized.shared) {
    if (s.import === false) continue
    void server.pluginContainer
      .resolveId(s.import, path.join(normalized.root, 'index.html'), resolveOptions)
      .then((r) => {
        if (r?.id) resolvedSharedPaths.set(r.id.split('?')[0], s.configKey)
      })
      .catch(() => {})
  }
}

export function createDevServerController(): DevServerController {
  // dev 类型生成只依赖源码/配置，不依赖 dev server 就绪。配置解析阶段就启动，
  // 避免编译子进程排到 Vite 启动的同步工作之后（实测会白等数秒）。
  // earlyTypesServer（及其内部 vueCompiler）跨 config 预热与 configureServer 使用/关停
  // 的完整生命周期归属本控制器统一管理。
  let earlyTypesServer: DevTypesServer | null = null
  let earlyTypesKey = ''
  let earlyTypesLease: ReturnType<typeof setTimeout> | null = null
  let stopServingTypes: (() => void) | null = null
  let remoteSchemaPromise: Promise<string> | null = null

  const clearTypesLease = (): void => {
    if (earlyTypesLease) clearTimeout(earlyTypesLease)
    earlyTypesLease = null
  }

  const stopEarlyTypes = (): void => {
    clearTypesLease()
    stopServingTypes?.()
    stopServingTypes = null
    earlyTypesServer?.dispose()
    earlyTypesServer = null
    earlyTypesKey = ''
  }

  const prepareTypes = (normalized: NormalizedOptions): DevTypesServer => {
    const key = JSON.stringify([
      normalized.root,
      normalized.pluginVersion,
      normalized.dts,
      normalized.exposes.filter((expose) => !expose.internal).map(({ name, import: entry }) => [name, entry]),
    ])
    if (earlyTypesServer && key !== earlyTypesKey) stopEarlyTypes()
    if (!earlyTypesServer) {
      earlyTypesKey = key
      const owned = (earlyTypesServer = createDevTypesServer(normalized))
      // 配置解析失败时可能根本到不了configureServer。预取有界，不能让API调用者
      // 捕获其他插件的配置异常后，仍永久持有本插件的编译子进程。
      earlyTypesLease = setTimeout(() => {
        if (earlyTypesServer === owned) stopEarlyTypes()
      }, 60000)
      earlyTypesLease.unref?.()
    }
    return earlyTypesServer
  }

  const loadRemoteSchema = (normalized: NormalizedOptions): Promise<string> => {
    remoteSchemaPromise ??= probeRemotesAndBuildSchema(normalized).then(genRemoteSchemaModule)
    return remoteSchemaPromise
  }

  const configureServer = (server: ViteDevServer, ctx: DevServerContext): (() => void) | undefined => {
    const n = ctx.normalized
    if (!n) return
    warmResolvedSharedPaths(server, n, ctx.resolvedSharedPaths)

    // DEV-010仅说明预构建阶段，不能据此将持续失败归类为正常暂态。
    if (n.exposes.length > 0 || n.remotes.length > 0) {
      console.warn(
        formatFulgurjsDiagnostic({
          code: 'DEV-010',
          symptom: 'dev 首次依赖预构建：服务监听就绪不等于页面依赖图已就绪；异常请求可能报告 504 / "ce" / Outdated Optimize Dep',
          cause: '新依赖发现会触发Vite重新优化；本提示不能证明实际错误只是暂态，也不保证页面会自行恢复',
          fix: '记录失败请求与优化日志，确认预构建完成后再开始稳定性验证；持续504或空白必须继续定位，检查重复dev进程及缓存，不得用无限刷新代替修复',
        }),
      )
    }

    // ---- remote 端中间件：容器入口 / manifest / 类型资源（跨 dev-server 协作的服务面）----
    let typesServer: DevTypesServer | null = null
    if (n.exposes.length > 0 && n.dts) {
      stopServingTypes?.()
      // 已在 config 提前创建时复用同一实例（生成可能早已开始）。
      typesServer = prepareTypes(n)
      clearTypesLease()
      // 源码变化 → 防抖重生成声明 bundle（revision 变化经 manifest 轮询传导到宿主）
      let regenTimer: ReturnType<typeof setTimeout> | null = null
      const syncedTypesDir =
        typeof n.dts === 'object' && n.dts.dir
          ? path.resolve(n.root, n.dts.dir)
          : path.join(n.root, fs.existsSync(path.join(n.root, 'src')) ? 'src/fulgurjs/types' : '.fulgurjs/types')
      const scheduleRegen = (id: string): void => {
        if (!isTypesInputChange(n.root, id, syncedTypesDir)) return
        typesServer?.markInputChanged()
        if (regenTimer) clearTimeout(regenTimer)
        regenTimer = setTimeout(() => {
          regenTimer = null
          typesServer?.invalidate()
        }, 800)
      }
      server.watcher?.on('change', scheduleRegen)
      server.watcher?.on('unlink', scheduleRegen)
      server.watcher?.on('add', scheduleRegen)
      const cleanupTypes = (): void => {
        if (regenTimer) clearTimeout(regenTimer)
        server.watcher?.off('change', scheduleRegen)
        server.watcher?.off('unlink', scheduleRegen)
        server.watcher?.off('add', scheduleRegen)
        typesServer?.dispose()
        if (earlyTypesServer === typesServer) {
          earlyTypesServer = null
          earlyTypesKey = ''
        }
        if (stopServingTypes === cleanupTypes) stopServingTypes = null
      }
      stopServingTypes = cleanupTypes
      server.httpServer?.once('close', cleanupTypes)
    }

    if (n.exposes.length > 0) {
      const baseNorm = ctx.base
      server.middlewares.use((req, res, next) => {
        const raw = (req.url ?? '').split('?')[0]
        const stripped = raw.startsWith(baseNorm) ? `/${raw.slice(baseNorm.length)}` : raw
        const isTypesReq = stripped.startsWith('/@fulgurjs-types/') || stripped === '/@fulgurjs-types'
        if (stripped === '/@fulgurjs-entry.js' || stripped === '/@fulgurjs-manifest.json' || isTypesReq) {
          // WP5：端点 CORS 与 server.cors 同一来源策略（devCorsOrigins；缺省 '*' 保持现状）
          const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin
          for (const [k, v] of Object.entries(corsHeadersFor(origin, n.devCorsOrigins))) {
            res.setHeader(k, v)
          }
          res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', '*')
          if (req.method === 'OPTIONS') {
            res.statusCode = 204
            res.end()
            return
          }
          if (isTypesReq) {
            // 类型资源：bundle 就绪前 503（宿主有界重试+轮询），就绪后只服务清单登记键
            const served = typesServer?.servePath(stripped) ?? null
            if (served) {
              res.setHeader('Content-Type', served.contentType)
              res.setHeader('Cache-Control', 'no-cache')
              res.end(served.body)
            } else {
              res.statusCode = 503
              res.setHeader('Content-Type', 'application/json; charset=utf-8')
              res.end(
                JSON.stringify({
                  error: 'fulgurjs types bundle not ready (generating or failed); retry via manifest polling',
                }),
              )
            }
            return
          }
          if (stripped === '/@fulgurjs-entry.js') {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
            res.setHeader('Cache-Control', 'no-cache')
            res.end(genDevRemoteEntry(n, baseNorm))
            return
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(JSON.stringify(genDevManifest(n, baseNorm, typesServer?.revision() ?? undefined)))
          return
        }
        next()
      })
    }

    // ---- 开发态诊断面板：/@fulgurjs-inspect（HTML）与 /@fulgurjs-inspect?format=json（JSON+实时探针）----
    // 插入 Connect 中间件栈首位，防止靠前注册的 vite-plugin-html 等 SPA historyApiFallback
    // 把浏览器带 Accept: text/html 的无后缀导航提前改写回 index.html；无 stack 的单测替身回退 use()。
    {
      const baseNorm = ctx.base
      const inspectMiddleware = (req: any, res: any, next: () => void) => {
        const rawUrl = req.originalUrl ?? req.url ?? ''
        const qIdx = rawUrl.indexOf('?')
        const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
        const query = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)
        const stripped = pathname.startsWith(baseNorm) ? `/${pathname.slice(baseNorm.length)}` : pathname
        if (stripped !== DEV_INSPECT_PATH) {
          next()
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405
          res.end('Method Not Allowed')
          return
        }
        const params = new URLSearchParams(query)
        if (params.get('format') === 'json') {
          void probeDevRemotes(n)
            .then((probes) => {
              const payload = { ...buildDevInspectPayload(n, baseNorm), probes }
              res.setHeader('Content-Type', 'application/json; charset=utf-8')
              res.setHeader('Cache-Control', 'no-cache')
              res.end(JSON.stringify(payload, null, 2))
            })
            .catch((e) => {
              res.statusCode = 500
              res.setHeader('Content-Type', 'application/json; charset=utf-8')
              res.end(JSON.stringify({ error: String((e as Error)?.message ?? e) }))
            })
          return
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache')
        res.end(genDevInspectHtml(n, baseNorm))
      }
      const stack = (server.middlewares as unknown as { stack?: Array<{ route: string; handle: unknown }> }).stack
      if (Array.isArray(stack)) {
        stack.unshift({ route: '', handle: inspectMiddleware })
      } else {
        server.middlewares.use(inspectMiddleware)
      }
    }

    // ---- host 端：dev 远程类型同步（后台，不阻塞页面服务）----
    if (n.remotes.length > 0 && n.dts && ctx.command === 'serve') {
      server.httpServer?.once('listening', () => {
        const dtsOpt = n.dts === true ? true : n.dts
        const typesRoot = path.join(
          n.root,
          dtsOpt === false
            ? ''
            : (typeof dtsOpt === 'object' ? dtsOpt.dir : undefined) ??
                (fs.existsSync(path.join(n.root, 'src')) ? 'src/fulgurjs/types' : '.fulgurjs/types'),
        )
        // 清理已从配置移除的远程的旧生成物（只清插件自有账本登记的文件）
        try {
          if (fs.existsSync(typesRoot)) {
            const activeKeys = new Set(n.remotes.map((r) => r.key))
            for (const name of fs.readdirSync(typesRoot)) {
              if (!activeKeys.has(name)) removeGeneratedTypes(typesRoot, name)
            }
          }
        } catch {
          /* 清理失败不阻塞启动 */
        }
        const syncable = n.remotes.filter((r) => r.devEntry && !r.promise)
        if (syncable.length === 0) return
        const stop = startRemoteTypesSyncLoop({
          root: n.root,
          typesRoot,
          remotes: syncable.map((r) => ({ key: r.key, devEntry: r.devEntry })),
          // 消费/提供双角色的公开源码可能直接 import 上游具名类型。
          // 首轮编译早于同步时会失败；仅在新类型原子写入后重检，普通轮询不触发。
          onSynced: () => typesServer?.invalidate(),
        })
        server.httpServer?.once('close', stop)
      })
    }

    // ---- D.5 DEV-001/002/005/006 启动探针（单次快连，WARN 不阻塞）+ schema 缓存 ----
    if (n.remotes.length > 0) {
      let probeTimer: ReturnType<typeof setTimeout> | undefined
      let closed = false
      server.httpServer?.once('close', () => {
        closed = true
        if (probeTimer) {
          clearTimeout(probeTimer)
          probeTimer = undefined
        }
      })
      server.httpServer?.once('listening', () => {
        if (closed) return
        // 宽限 5s：宿主常先于 remote 启动，降低假阳性
        probeTimer = setTimeout(() => {
          probeTimer = undefined
          if (closed) return
          remoteSchemaPromise ??= probeRemotesAndBuildSchema(n)
            .then(genRemoteSchemaModule)
            .catch(() => genEmptyRemoteSchemaModule())
        }, 5000)
      })
    }

    // ---- D.5 DEV-009：联邦虚拟模块 404 拦截（.vite 缓存漂移高频坑的显式指引）----
    // configureServer 返回函数 = 内部中间件之后执行（此时仍未处理的 fulgurjs 相关请求即 404）
    return () => {
      server.middlewares.use((req: any, res: any, next: () => void) => {
        const url = req.url ?? ''
        if (req.method === 'GET' && url.includes('fulgurjs')) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end(
            formatFulgurjsDiagnostic({
              code: 'DEV-009',
              symptom: `联邦模块请求 404：${url.slice(0, 120)}`,
              cause: 'node_modules/.vite 预构建缓存与当前插件产物不一致（immutable 缓存按 ?f= 签名长期持有，插件 dist 更新后旧签名必 404）',
              fix: 'rm -rf node_modules/.vite 后重启 dev server，并更换全新浏览器 profile（浏览器也持有旧缓存）',
            }),
          )
          return
        }
        next()
      })
    }
  }

  return {
    prepareTypes,
    stopEarlyTypes,
    loadRemoteSchema,
    configureServer,
  }
}
