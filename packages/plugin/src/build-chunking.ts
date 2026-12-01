/**
 * 构建分包与 chunk 保护：Rollup manualChunks 包装注入与 Vite 8 Rolldown codeSplitting 保护组。
 * 保持纯宿主、纯远程、双向应用与 devSharedSelf 四种角色的既有分包优先级完全一致。
 */
import type { UserConfig } from 'vite'
import { SHARED_FACADE_PREFIX, type NormalizedOptions } from './options'
import { formatFulgurjsDiagnostic, debugLog } from './diagnostics'

/**
 * D6（2026-09-22）：门面/运行时虚拟模块的强制分组与判定。
 */
const RUNTIME_CHUNK_NAME = 'fulgurjs-runtime'
const REMOTE_FACADE_CHUNK_NAME = 'fulgurjs-remote-facades'

export interface ProviderRoot {
  root: string
  shareKey: string
  entryId?: string
}

interface ChunkingMeta {
  getModuleInfo?: (id: string) => { importedIds: readonly string[] } | null
}

export interface ProviderClosureState {
  cache: Map<string, string | undefined>
  built: boolean
}

export interface BuildChunkingState {
  facadeDynamic: boolean
  rolldownBuild: boolean
  manualChunkSpecsPending?: Array<[group: string, specifier: string]>
  manualChunkGroups: Map<string, string>
  providerRoots: ProviderRoot[]
  providerEntrySeeds: string[]
}

export function createProviderClosureState(): ProviderClosureState {
  return { cache: new Map(), built: false }
}

/**
 * V8-FIX / 20261001：门面、运行时与 preload-helper 的专属分包映射。
 */
export function facadeChunkOf(id: string): string | null {
  if (id.includes('preload-helper')) return 'fulgurjs-preload-helper'
  const bare = id.replace(/^\0/, '').split('?')[0]
  if (bare === 'virtual:fulgurjs-runtime' || bare === 'virtual:fulgurjs-runtime-proxy') {
    return RUNTIME_CHUNK_NAME
  }
  if (bare.startsWith('virtual:fulgurjs-shared:')) {
    const body = bare.slice('virtual:fulgurjs-shared:'.length)
    // 远程绑定门面（__remote__/<name>/<expose>）：按 remote 名一组
    if (body.startsWith('__remote__/')) {
      const remoteName = body.slice('__remote__/'.length).split('/')[0] || 'unknown'
      return REMOTE_FACADE_CHUNK_NAME + '-' + remoteName.replace(/[^A-Za-z0-9_-]/g, '_')
    }
    const keyName = (key: string) => key.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown'
    const shareKey = body.split('?')[0]
    if (id.includes('?f=')) return 'fulgurjs-shared-' + keyName(shareKey)
    return 'fulgurjs-provider-' + keyName(shareKey)
  }
  if (bare.startsWith('virtual:fulgurjs-shared-ns:') || bare.startsWith('virtual:fulgurjs-cjs-ns:')) {
    const prefix = bare.startsWith('virtual:fulgurjs-shared-ns:')
      ? 'virtual:fulgurjs-shared-ns:'
      : 'virtual:fulgurjs-cjs-ns:'
    const shareKey = bare.slice(prefix.length)
    const keyName = shareKey.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown'
    // CJS 垫片与物理包同组（fulgurjs-provider-<key>），避免自引用跨 chunk TDZ
    if (bare.startsWith('virtual:fulgurjs-cjs-ns:')) return 'fulgurjs-provider-' + keyName
    return 'fulgurjs-shared-' + keyName
  }
  return null
}

/** 插件自身包内的模块（adapters/bridge-host 等）豁免用户 manualChunks 分组 */
export function isOwnPackageModule(id: string): boolean {
  return id.includes('/node_modules/@fulgurjs/federation/')
}

/** 物理提供包目录 → provider 组（整包与 provider 门面/CJS 垫片同 chunk；TDZ/自引用安全） */
function providerChunkOf(id: string, roots: Array<{ root: string; shareKey: string }>): string | undefined {
  if (roots.length === 0) return undefined
  const clean = id.replace(/^\0/, '').split('?')[0]
  const provider = roots.find((p) => clean.startsWith(p.root))
  if (!provider) return undefined
  return 'fulgurjs-provider-' + (provider.shareKey.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown')
}

/**
 * providerChunkOf 的闭包扩展形态（MC-FIX-2C，2026-10-04）：
 * 把 shared 本体的完整静态闭包一并划入 provider 组，避免跨 chunk 模块级环。
 */
export function providerChunkOfWithClosure(
  id: string,
  roots: ProviderRoot[],
  closure: ProviderClosureState,
  meta?: unknown,
  seeds: string[] = [],
): string | undefined {
  if (roots.length === 0) return undefined
  const clean = id.replace(/^\0/, '').split('?')[0]
  const direct = providerChunkOf(clean, roots)
  if (direct) return direct
  const getModuleInfo = (meta as ChunkingMeta | undefined)?.getModuleInfo
  if (!getModuleInfo) return undefined
  if (!closure.built) {
    // 首次调用：从各 provider 的入口模块 BFS 收集完整静态闭包
    closure.built = true
    debugLog('facade', {
      stage: 'provider-closure',
      seeds: seeds.length,
      hasGetModuleInfo: typeof getModuleInfo === 'function',
    })
    const visited = new Set<string>()
    const queue: Array<{ id: string; name: string }> = []
    const nameOf = (p: { shareKey: string }) =>
      'fulgurjs-provider-' + (p.shareKey.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown')
    for (const seed of seeds) {
      const owner = roots.find((p) => seed.replace(/^\0/, '').split('?')[0].startsWith(p.root))
      if (!owner) continue
      visited.add(seed)
      queue.push({ id: seed, name: nameOf(owner) })
    }
    for (const p of roots) {
      if (!p.entryId || visited.has(p.entryId)) continue
      visited.add(p.entryId)
      queue.push({ id: p.entryId, name: nameOf(p) })
    }
    while (queue.length > 0) {
      const { id: cur, name } = queue.shift()!
      let info: { importedIds: readonly string[] } | null = null
      try {
        info = getModuleInfo(cur)
      } catch {
        info = null
      }
      for (const dep of info?.importedIds ?? []) {
        const depClean = dep.replace(/^\0/, '').split('?')[0]
        if (depClean.startsWith('virtual:fulgurjs-')) continue // 插件虚拟模块另行归组
        if (visited.has(depClean)) continue
        const directDep = providerChunkOf(depClean, roots)
        if (directDep && directDep !== name) {
          visited.add(depClean)
          continue
        } // 其他 shareKey 的本体根
        visited.add(depClean)
        closure.cache.set(depClean, name)
        queue.push({ id: depClean, name })
      }
    }
    debugLog('facade', {
      stage: 'provider-closure-done',
      captured: closure.cache.size,
      sample: [...closure.cache.keys()].slice(0, 8).map((k) => k.slice(-60)),
    })
  }
  return closure.cache.get(clean)
}

/**
 * 在 config 阶段为 Rollup 注入门面/运行时/provider 与远程 react-dom 的 manualChunks 保护。
 */
export function configureBuildManualChunks(
  userConfig: UserConfig,
  envCommand: 'serve' | 'build',
  normalized: NormalizedOptions,
  state: BuildChunkingState,
  providerClosure: ProviderClosureState,
  extra: Record<string, unknown>,
): void {
  if (envCommand !== 'serve') {
    // D6 / BI-FIX-3：双向宿主（devSharedSelf）与凡有 remotes+exposes 的应用
    if (normalized.remotes.length > 0 && normalized.devSharedSelf) {
      state.facadeDynamic = true
    }
    if (normalized.remotes.length > 0 && (normalized.devSharedSelf || normalized.exposes.length > 0)) {
      const userMc = (userConfig.build?.rollupOptions?.output as { manualChunks?: unknown } | undefined)?.manualChunks
      debugLog('facade', {
        stage: 'config',
        facadeDynamic: true,
        manualChunks: Array.isArray(userConfig.build?.rollupOptions?.output) ? 'array' : typeof userMc,
      })
      const userOutput = userConfig.build?.rollupOptions?.output
      if (Array.isArray(userOutput)) {
        console.warn(
          formatFulgurjsDiagnostic({
            code: 'BLD-006',
            symptom: 'build.rollupOptions.output 是数组，fulgurjs 无法自动注入共享门面 chunk 防护',
            cause: 'devSharedSelf 门面化 + manualChunks 强制分组可能形成 chunk 循环依赖（运行时 TypeError：协商函数未初始化）',
            fix: `在每个 output 项的 manualChunks 最前面加分支：if (id.startsWith('virtual:fulgurjs-')) return 'fulgurjs-shared-facades'`,
          }),
        )
      } else {
        const userManualChunks = userOutput?.manualChunks
        if (typeof userManualChunks === 'function') {
          const userFn = userManualChunks
          const wrapped = (id: string, meta: unknown) => {
            const facade = facadeChunkOf(id)
            if (facade) return facade
            if (isOwnPackageModule(id)) return 'fulgurjs-internal'
            return (
              providerChunkOfWithClosure(id, state.providerRoots, providerClosure, meta, state.providerEntrySeeds) ??
              userFn(id, meta as never)
            )
          }
          const extraBuild = ((extra as any).build ??= {})
          extraBuild.rollupOptions = { ...(extraBuild.rollupOptions ?? {}), output: { manualChunks: wrapped } }
        } else if (userManualChunks && typeof userManualChunks === 'object') {
          state.manualChunkSpecsPending = Object.entries(userManualChunks as Record<string, string[]>).flatMap(
            ([group, specs]) => specs.map((s) => [group, s] as [string, string]),
          )
          const wrapped = (id: string, meta?: unknown): string | undefined => {
            const facade = facadeChunkOf(id)
            if (facade) return facade
            if (isOwnPackageModule(id)) return 'fulgurjs-internal'
            return (
              providerChunkOfWithClosure(id, state.providerRoots, providerClosure, meta, state.providerEntrySeeds) ??
              state.manualChunkGroups.get(id.split('?')[0]) ??
              state.manualChunkGroups.get(id)
            )
          }
          const extraBuild = ((extra as any).build ??= {})
          extraBuild.rollupOptions = { ...(extraBuild.rollupOptions ?? {}), output: { manualChunks: wrapped } }
        } else if (userManualChunks === undefined) {
          const extraBuild = ((extra as any).build ??= {})
          extraBuild.rollupOptions = {
            ...(extraBuild.rollupOptions ?? {}),
            output: {
              manualChunks: (id: string, meta?: unknown) => {
                const facade = facadeChunkOf(id)
                if (facade) return facade
                if (isOwnPackageModule(id)) return 'fulgurjs-internal'
                return providerChunkOfWithClosure(
                  id,
                  state.providerRoots,
                  providerClosure,
                  meta,
                  state.providerEntrySeeds,
                )
              },
            },
          }
        }
      }
    }
  }

  // 5.2.1：宿主（remotes>0）通用隔离——运行时与共享门面进插件专属 chunk。
  if (normalized.remotes.length > 0 && !state.facadeDynamic) {
    const userOutput = userConfig.build?.rollupOptions?.output as
      | { manualChunks?: unknown }
      | Array<{ manualChunks?: unknown }>
      | undefined
    const wrap =
      (userFn?: (id: string, meta: unknown) => string | undefined) => (id: string, meta: unknown) => {
        const facade = facadeChunkOf(id)
        if (facade) return facade
        if (isOwnPackageModule(id)) return 'fulgurjs-internal'
        return (
          providerChunkOfWithClosure(id, state.providerRoots, providerClosure, meta, state.providerEntrySeeds) ??
          userFn?.(id, meta)
        )
      }
    const extraBuild = ((extra as any).build ??= {})
    if (Array.isArray(userOutput)) {
      console.warn(
        formatFulgurjsDiagnostic({
          code: 'BLD-006',
          symptom: 'build.rollupOptions.output 是数组，fulgurjs 无法自动注入运行时 chunk 隔离',
          cause: '运行时代码可能被归组进大型 vendor chunk，与按 chunk 全量做 swc 变换的插件（如 vite-plugin-top-level-await）不兼容',
          fix: "在每个 output 项的 manualChunks 最前面加分支：if (id.startsWith('virtual:fulgurjs-')) return 'fulgurjs-runtime'",
        }),
      )
    } else {
      const userManualChunks = userOutput?.manualChunks
      if (typeof userManualChunks === 'function') {
        const extraBuild2 = ((extra as any).build ??= {})
        extraBuild2.rollupOptions = {
          ...(extraBuild2.rollupOptions ?? {}),
          output: { manualChunks: wrap(userManualChunks as never) },
        }
      } else if (userManualChunks && typeof userManualChunks === 'object') {
        const groups = Object.entries(userManualChunks as Record<string, string[]>).flatMap(([group, specs]) =>
          (Array.isArray(specs) ? specs : []).map((spec) => ({ group, spec })),
        )
        const groupOf = (id: string): string | undefined => {
          for (const { group, spec } of groups) {
            const marker = `/node_modules/${spec.startsWith('@') ? spec : spec.split('/')[0]}/`
            if (id.includes(marker)) return group
          }
          return undefined
        }
        const extraBuild2 = ((extra as any).build ??= {})
        extraBuild2.rollupOptions = {
          ...(extraBuild2.rollupOptions ?? {}),
          output: {
            manualChunks: (id: string, meta: unknown) => {
              const facade = facadeChunkOf(id)
              if (facade) return facade
              if (isOwnPackageModule(id)) return 'fulgurjs-internal'
              return (
                providerChunkOfWithClosure(id, state.providerRoots, providerClosure, meta, state.providerEntrySeeds) ??
                groupOf(id)
              )
            },
          },
        }
      } else {
        const extraBuild2 = ((extra as any).build ??= {})
        extraBuild2.rollupOptions = { ...(extraBuild2.rollupOptions ?? {}), output: { manualChunks: wrap() } }
      }
    }
  }

  // 5.3.0：远程（exposes>0）build 的 react-dom chunk 隔离。
  if (normalized.exposes.length > 0) {
    const userOutput3 = userConfig.build?.rollupOptions?.output as
      | { manualChunks?: unknown }
      | Array<{ manualChunks?: unknown }>
      | undefined
    const reactDomChunkOf = (id: string): string | undefined =>
      /[\\/]node_modules[\\/]react-dom[\\/]/.test(id.split('?')[0]) ? 'fulgurjs-provider-react-dom' : undefined
    if (Array.isArray(userOutput3)) {
      console.warn(
        formatFulgurjsDiagnostic({
          code: 'BLD-006',
          symptom: 'build.rollupOptions.output 是数组，fulgurjs 无法自动注入远程 react-dom chunk 隔离',
          cause: 'expose 内动态 import("react-dom/client") 的目标可能被合并进独立入口 chunk，容器加载 expose 时连带执行入口引导代码（React #299：目标容器不存在）',
          fix: "在每个 output 项的 manualChunks 最前面加分支：if (/[/\\\\]node_modules[/\\\\]react-dom[/\\\\]/.test(id)) return 'fulgurjs-remote-react-dom'",
        }),
      )
    } else {
      const extraBuild3 = ((extra as any).build ??= {})
      const previousOutput = (extraBuild3.rollupOptions as { output?: { manualChunks?: unknown } } | undefined)?.output
      const previousMc = previousOutput?.manualChunks as
        | ((id: string, meta: unknown) => string | undefined)
        | undefined
      const userManualChunks3 = userOutput3?.manualChunks
      const userFn3 =
        typeof userManualChunks3 === 'function'
          ? (userManualChunks3 as (id: string, meta: unknown) => string | undefined)
          : undefined
      const combined = (id: string, meta: unknown): string | undefined => {
        if (isOwnPackageModule(id)) return facadeChunkOf(id) ?? reactDomChunkOf(id) ?? 'fulgurjs-internal'
        const prev = previousMc?.(id, meta)
        if (prev !== undefined) return prev
        const provider = providerChunkOfWithClosure(
          id,
          state.providerRoots,
          providerClosure,
          meta,
          state.providerEntrySeeds,
        )
        if (provider) return provider
        const user = userFn3?.(id, meta)
        if (user !== undefined) return user
        const facade = facadeChunkOf(id)
        if (facade) return facade
        return reactDomChunkOf(id)
      }
      extraBuild3.rollupOptions = { ...(extraBuild3.rollupOptions ?? {}), output: { manualChunks: combined } }
    }
  }
}

/**
 * Vite 8（rolldown）生产构建：使用原生 codeSplitting 保护组隔离提供/协商/CJS 模块。
 */
export function configureRolldownOutputOptions<T extends Record<string, any>>(
  output: T,
  state: Pick<BuildChunkingState, 'rolldownBuild' | 'providerRoots'>,
  error: (message: string) => never,
): T | null {
  if (!state.rolldownBuild) return null
  // 不把 await loadShare 的消费门面和它动态加载的提供模块放进同一 chunk。
  // Rolldown 的递归捕获会重新合并这两类模块，故保护组只捕获明确命中的模块。
  const protectedChunk = (id: string): string | undefined => {
    if (id.includes('preload-helper')) return 'fulgurjs-preload-helper'
    if (isOwnPackageModule(id)) return 'fulgurjs-internal'
    const clean = id.replace(/^\0/, '').split('?')[0]
    const keyName = (key: string) => key.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown'
    if (clean.startsWith(SHARED_FACADE_PREFIX) && !id.includes('?f=')) {
      return 'fulgurjs-provider-' + keyName(clean.slice(SHARED_FACADE_PREFIX.length))
    }
    if (clean.startsWith('virtual:fulgurjs-cjs-ns:')) {
      return 'fulgurjs-cjs-' + keyName(clean.slice('virtual:fulgurjs-cjs-ns:'.length))
    }
    const provider = state.providerRoots.find((p) => clean.startsWith(p.root))
    if (provider) return 'fulgurjs-provider-' + keyName(provider.shareKey)
    return facadeChunkOf(id) ?? undefined
  }
  const native = output as T & {
    codeSplitting?: boolean | { groups?: Array<{ priority?: number; [key: string]: unknown }>; [key: string]: unknown }
    advancedChunks?: { groups?: Array<{ priority?: number; [key: string]: unknown }>; [key: string]: unknown }
    strictExecutionOrder?: boolean
  }
  if (native.codeSplitting === false || output.inlineDynamicImports || output.preserveModules) {
    error(
      '[fulgurjs] Vite 8 联邦构建需要独立的共享提供模块与协商模块。请移除 codeSplitting: false、inlineDynamicImports: true 或 preserveModules: true 后重建。',
    )
  }
  const splitting = typeof native.codeSplitting === 'object' ? native.codeSplitting : native.advancedChunks ?? {}
  const groups = splitting.groups ?? []
  const userGroups: Array<Record<string, unknown>> = [...groups]
  if (output.manualChunks && !splitting.groups) {
    const manual = output.manualChunks
    if (typeof manual === 'function') {
      userGroups.push({
        name: (id: string, ctx: { getModuleInfo: (id: string) => unknown }) =>
          protectedChunk(id) || isOwnPackageModule(id)
            ? null
            : (manual(id, { getModuleInfo: ctx.getModuleInfo } as never) ?? null),
      })
    } else {
      for (const [name, specs] of Object.entries(manual as Record<string, string[]>)) {
        userGroups.push({
          name,
          test: (id: string) =>
            !protectedChunk(id) &&
            !isOwnPackageModule(id) &&
            specs.some((spec) => id.includes('/node_modules/' + spec + '/') || id === spec),
        })
      }
    }
  }
  const priority = Math.max(0, ...groups.map((g) => g.priority ?? 0)) + 1
  return {
    ...output,
    manualChunks: undefined,
    advancedChunks: undefined,
    strictExecutionOrder: true,
    codeSplitting: {
      ...splitting,
      groups: [
        {
          name: (id: string) => protectedChunk(id)!,
          test: (id: string) => protectedChunk(id) !== undefined,
          priority,
          minSize: 0,
          minShareCount: 1,
          maxSize: Infinity,
          includeDependenciesRecursively: false,
        },
        ...userGroups,
      ],
    },
  } as T
}
