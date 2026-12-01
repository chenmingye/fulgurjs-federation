/**
 * 生产构建产物后处理（generateBundle post 阶段）：
 * 1) BLD-007 共享 provider chunk 静态依赖环拦截；
 * 2) expose 对应 chunk 与静态 CSS 依赖收集；
 * 3) remoteEntry 失败重试穿透（__fgR）与 Vite 8 Rolldown CSS-only 预载过滤；
 * 4) 声明 bundle 生成（fulgurjs-types/*）与 fulgurjs-manifest.json 资产输出。
 */
import type { NormalizedOptions } from './options'
import { genProdManifest, genProdRetryHelper, type ManifestExposeEntry } from './virtual'
import { generateTypesBundle } from './dts-generate'
import { formatFulgurjsDiagnostic, debugLog } from './diagnostics'

export interface GenerateBundleState {
  normalized?: NormalizedOptions
  command: 'serve' | 'build'
  rolldownBuild: boolean
  exposeAbsPaths: Record<string, string>
  exposeFiles: Record<string, ManifestExposeEntry>
}

export interface GenerateBundlePluginContext {
  error(message: string): never
  emitFile(asset: { type: 'asset'; fileName: string; source: string }): unknown
}

export async function runGenerateBundlePost(
  ctx: GenerateBundlePluginContext,
  bundle: Record<string, any>,
  state: GenerateBundleState,
): Promise<void> {
  const n = state.normalized
  // BLD-007：fulgurjs-provider-* chunk 静态环拦截（消费方/提供方通用）。
  if (state.command === 'build' && n) {
    const providerGraph = new Map<string, string[]>()
    for (const [fileName, item] of Object.entries(bundle)) {
      if (item.type !== 'chunk' || !fileName.includes('fulgurjs-provider-')) continue
      const edges = [...(item.imports ?? [])].filter(
        (imp: string) => imp.includes('fulgurjs-provider-') && imp !== fileName,
      )
      if (edges.length > 0) providerGraph.set(fileName, edges)
    }
    const visitState = new Map<string, 0 | 1 | 2>()
    const visitPath: string[] = []
    let providerCycle: string[] | null = null
    const detectCycle = (node: string): void => {
      if (providerCycle) return
      const mark = visitState.get(node) ?? 0
      if (mark === 1) {
        providerCycle = [...visitPath.slice(visitPath.indexOf(node)), node]
        return
      }
      if (mark === 2) return
      visitState.set(node, 1)
      visitPath.push(node)
      for (const next of providerGraph.get(node) ?? []) detectCycle(next)
      visitPath.pop()
      visitState.set(node, 2)
    }
    for (const node of providerGraph.keys()) {
      detectCycle(node)
      if (providerCycle) break
    }
    if (providerCycle) {
      const ring = (providerCycle as string[]).map((f) => f.split('/').pop()).join(' → ')
      ctx.error(
        formatFulgurjsDiagnostic({
          code: 'BLD-007',
          symptom: `共享 provider chunk 之间存在静态依赖环：${ring}。`,
          cause:
            '多个 shared 键的本地副本闭包在分块期交错，公共传递依赖被首占归组进其中一个 provider chunk，另一个 provider chunk 反向静态依赖它，形成环。此类产物在浏览器按特定求值序加载时报 undefined/TDZ（如 TypeError: Cannot read properties of undefined），没有对应的 pageerror 级线索。',
          fix: '把环上的其中一个 shared 键改为消费方本地依赖：从双方 federation({ shared }) 移除该键，消费方直接安装并在应用上注册（模板标签按消费方全局注册表解析，语义不变；仅失去该库的跨应用实例收敛——UI 组件库通常不需要）。或减少共享键使闭包不再交错。改完后重新构建。',
        }),
      )
    }
  }
  if (state.command !== 'build' || !n || n.exposes.length === 0 || !n.manifest) return

  // Vite 在 post 阶段补齐 importedCss；样式也可能归属静态依赖 chunk，而非 expose facade。
  const collectStaticCss = (entryFile: string): string[] => {
    const visited = new Set<string>()
    const cssFiles = new Set<string>()
    const visit = (fileName: string) => {
      if (visited.has(fileName)) return
      visited.add(fileName)
      const chunk = bundle[fileName]
      if (!chunk || chunk.type !== 'chunk') return
      const viteMeta = (chunk as unknown as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata
      for (const css of viteMeta?.importedCss ?? []) cssFiles.add(css)
      for (const importedFile of chunk.imports) visit(importedFile)
    }
    visit(entryFile)
    return [...cssFiles]
  }

  const facadeToChunk: Record<string, { file: string; css: string[] }> = {}
  for (const [fileName, chunk] of Object.entries(bundle)) {
    if (chunk.type !== 'chunk') continue
    const facade = chunk.facadeModuleId?.split('?')[0]
    if (facade) {
      facadeToChunk[facade] = {
        file: fileName,
        css: collectStaticCss(fileName),
      }
    }
  }
  // rolldown（vite 8）分块兜底：expose 模块被并入其他 chunk（无独立 facadeModuleId）时按 chunk.modules 反查。
  const moduleToChunk = new Map<string, string>()
  for (const [fileName, chunk] of Object.entries(bundle)) {
    if (chunk.type !== 'chunk') continue
    for (const moduleId of Object.keys((chunk as { modules?: Record<string, unknown> }).modules ?? {})) {
      if (!moduleToChunk.has(moduleId)) moduleToChunk.set(moduleId, fileName)
    }
  }
  for (const e of n.exposes) {
    const abs = state.exposeAbsPaths[e.import]
    const hit = abs ? facadeToChunk[abs] : undefined
    if (hit) {
      state.exposeFiles[e.name] = hit
      continue
    }
    const merged = abs ? moduleToChunk.get(abs) : undefined
    if (merged) {
      state.exposeFiles[e.name] = { file: merged, css: collectStaticCss(merged) }
    }
  }

  const entryChunkName = Object.keys(bundle).find((k) => bundle[k].type === 'chunk' && k === n.filename)
  // 失败重试穿透（prod）：字面量 import 改写为 __fgR(url)，失败后的下一次调用变更 URL 穿透负缓存。
  const entryChunk = entryChunkName ? bundle[entryChunkName] : undefined
  if (entryChunk && entryChunk.type === 'chunk' && /import\((['"`])[^'"`)]+\1\)/.test(entryChunk.code)) {
    const helper = genProdRetryHelper()
    entryChunk.code = entryChunk.code.replace(
      /import\((['"`])([^'"`)]+)\1\)/g,
      (_m: string, q: string, u: string) => `__fgR(${q}${u}${q})`,
    )
    // rolldown 专属：expose loader 的 __vite__mapDeps 依赖预载过滤为仅 CSS。
    if (state.rolldownBuild) {
      const depsArrayMatch = /__vite__mapDeps=\(i,m=__vite__mapDeps,d=\(m\.f\|\|\(m\.f=(\[[^\]]*\])\)\)\)=>/.exec(
        entryChunk.code,
      )
      if (depsArrayMatch) {
        try {
          const deps: string[] = JSON.parse(depsArrayMatch[1].replace(/`/g, '"').replace(/'/g, '"'))
          const cssOnly = new Set(deps.map((d, i) => (/\.(css|scss|less)$/.test(d) ? i : -1)).filter((i) => i >= 0))
          entryChunk.code = entryChunk.code.replace(/__vite__mapDeps\(\[([\d,\s]*)\]\)/g, (_m: string, list: string) => {
            const kept = list
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean)
              .map(Number)
              .filter((i) => cssOnly.has(i))
            return `__vite__mapDeps([${kept.join(',')}])`
          })
          debugLog('manifest', { stage: 'generateBundle', mapDepsCssOnly: true, kept: cssOnly.size, total: deps.length })
        } catch {
          // deps 数组解析失败（产物形态变化）：保持原生预载，行为退回重试仅变换入口 URL
        }
      }
    }
    entryChunk.code = `${helper}\n${entryChunk.code}`
    debugLog('manifest', { stage: 'generateBundle', retryBust: 'remoteEntry loaders wrapped' })
  }

  // ---- 类型资源随构建输出（6.5.0）：声明 bundle → fulgurjs-types/ 资产 + manifest 定位 ----
  let typesRevision: string | undefined
  if (n.dts && n.exposes.some((e) => !e.internal)) {
    let typesResult: Awaited<ReturnType<typeof generateTypesBundle>>
    try {
      typesResult = await generateTypesBundle({
        root: n.root,
        exposes: n.exposes.filter((e) => !e.internal).map((e) => ({ name: e.name, import: e.import })),
        pluginVersion: n.pluginVersion,
      })
    } catch (e) {
      typesResult = {
        ok: false,
        diagnostics: [`声明生成发生未预期异常（已拦截，构建继续）：${(e as Error).message}`],
      }
    }
    if (typesResult.ok) {
      for (const [rel, content] of typesResult.files) {
        ctx.emitFile({ type: 'asset', fileName: `fulgurjs-types/${rel}`, source: content })
      }
      typesRevision = typesResult.index.revision
      debugLog('types', {
        stage: 'generateBundle',
        tool: typesResult.tool,
        files: typesResult.fileCount,
        revision: typesRevision,
      })
    } else {
      console.warn(
        formatFulgurjsDiagnostic({
          code: 'TYP-001',
          symptom: `构建产物不包含远程类型资源（宿主类型同步将提示未提供）：${n.name}`,
          cause: typesResult.diagnostics.join('\n'),
          fix: '修复暴露闭包内的编译错误后重新构建；严格门禁可在 CI 运行 npx @fulgurjs/federation types（失败非零退出）；确需跳过可 dts: false',
        }),
      )
    }
  }

  const manifest = genProdManifest(n, state.exposeFiles, entryChunkName ?? n.filename, typesRevision)
  debugLog('manifest', {
    stage: 'generateBundle',
    exposes: Object.keys(state.exposeFiles).length,
    exposesWithCss: Object.values(state.exposeFiles).filter((e) => e.css.length > 0).length,
  })
  ctx.emitFile({
    type: 'asset',
    fileName: 'fulgurjs-manifest.json',
    source: JSON.stringify(manifest, null, 2),
  })
}
