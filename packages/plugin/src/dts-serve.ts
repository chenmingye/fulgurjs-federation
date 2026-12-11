/**
 * 提供方 dev 类型服务（6.5.0 远程类型自动生成）。
 *
 * dev server 启动后后台生成声明 bundle（单飞：并发触发只跑一次；vue-tsc 子进程可
 * 中止），内存持有产物并由远程端点中间件对外服务：
 *   GET <base>/@fulgurjs-types/index.json   类型清单（协议见 dts-shared）
 *   GET <base>/@fulgurjs-types/files/...    声明闭包（只服务清单登记过的键）
 *
 * genDevManifest 的 types.revision 取自这里（bundle 未就绪时 manifest 省略 types，
 * 宿主轮询重试）。源码变化由调用方（index.ts watcher）触发 invalidate 防抖重生成；
 * 失败经 WARN 输出一次（按错误签名去重），manifest 不带 types——绝不标记成功。
 * 重启可恢复经过输入/摘要校验的成功产物；关闭只清理服务独占的编译临时目录。
 */
import type { NormalizedOptions } from './options'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { createVueCompilerSession } from './dts-vue-session'
import { createRequire } from 'node:module'
import { generateTypesBundle, type DtsGenerateResult } from './dts-generate'
import { createTypesCacheWorker, type TypesCacheHandle } from './dts-cache-worker-client'
import { typesCachePath } from './dts-cache'

/**
 * 只响应可能改变声明的源码和配置。Vite watcher 同时观察日志、截图和文档；
 * 把这些事件排进 vue-tsc 会让一次耗时生成结束后立即再跑一轮。
 * JSON 仍是输入（resolveJsonModule 可从数据推导类型），不能一并过滤。
 * 不逐文件观察类型输出：临时配置和宿主同步声明必须排除；上游新代次完整同步
 * 后由显式回调统一 invalidate，避免写入过程和未变化轮询触发生成自循环。
 */
export function isTypesInputChange(root: string, id: string, outputDir: string): boolean {
  const relative = path.relative(root, id)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false
  if (relative.split(path.sep).some(part => part === 'node_modules' || part === '.vite')) return false
  if (path.basename(id).startsWith('.fulgurjs-types-tsconfig-')) return false
  const outputRelative = path.relative(outputDir, id)
  if (!(outputRelative.startsWith(`..${path.sep}`) || path.isAbsolute(outputRelative))) return false
  return /\.(?:[cm]?[jt]sx?|vue|json)$/i.test(id)
}

export interface ServedTypesFile {
  body: string
  contentType: string
}

export interface DevTypesServer {
  /** 当前 bundle revision（未就绪为 null——manifest 省略 types 字段） */
  revision(): string | null
  /** 服务一个已剥离 base 的路径；命中返回内容，未就绪/未知返回 null（404） */
  servePath(strippedPath: string): ServedTypesFile | null
  /** 检查输入并更新声明；未变化可复用成功缓存，生成中触发会合并排队。 */
  invalidate(): void
  /** 文件事件到达时立即标记，防止防抖期间发布旧结果。 */
  markInputChanged(): void
  /** 是否正在生成（诊断用） */
  isGenerating(): boolean
  /** 停止：中止进行中的生成并拒绝后续 invalidate */
  dispose(): void
}

export function createDevTypesServer(
  options: NormalizedOptions,
  hooks: { warn?: (message: string) => void; log?: (message: string) => void } = {},
): DevTypesServer {
  const warn = hooks.warn ?? ((m: string) => console.warn(m))
  const log = hooks.log ?? ((m: string) => console.log(m))
  let activeRound: AbortController | undefined
  const ambientWatchers: fs.FSWatcher[] = []
  const vueCompiler = createVueCompilerSession()
  let files: Map<string, string> | null = null
  let revision: string | null = null
  let generating: Promise<void> | null = null
  let pendingInvalidate = false
  let disposed = false
  let lastErrorKey: string | null = null
  let incrementalDir: string | undefined

  const clearCache = (): void => {
    if (incrementalDir) fs.rmSync(incrementalDir, { recursive: true, force: true })
    incrementalDir = undefined
  }

  const publicExposes = options.exposes
    .filter((e) => !e.internal)
    .map((e) => ({ name: e.name, import: e.import }))

  const cacheInput = { root: options.root, exposes: publicExposes, pluginVersion: options.pluginVersion, dts: options.dts }
  const contractOnly = typeof options.dts !== 'object' || options.dts.devCheck !== 'implementation'
  if (contractOnly && publicExposes.length) log('[fulgurjs] 开发期只在公开合同边界内生成类型，无法提取或超预算会明确停止，不自动完整扫描；业务实现检查请运行应用 typecheck，build/fulgurjs types 仍执行完整静态闭包检查。dts.devCheck: "implementation" 可在 dev 使用完整检查。')
  // 现代Vue工具能够直接记录真实输入，无需在编译前跑第二套依赖分析。
  let compilerTracesInputs = false
  if (publicExposes.some(entry => entry.import.endsWith('.vue'))) {
    try { const req = createRequire(path.join(options.root, 'package.json')); compilerTracesInputs = Number(String(req('vue-tsc/package.json').version).split('.')[0]) >= 1 } catch { /* 缺失工具走既有诊断 */ }
  }
  else if (contractOnly) {
    try { createRequire(path.join(options.root, 'package.json')).resolve('typescript'); compilerTracesInputs = true } catch { /* 工具缺失由生成器诊断 */ }
  }
  let cacheUnavailableAnnounced = false
  let inputEpoch = 0
  const cache = createTypesCacheWorker()
  const changed = (): void => { inputEpoch++; activeRound?.abort(); void ensure() }
  const consumerDir = path.resolve(options.root, typeof options.dts === 'object' && options.dts.dir
    ? options.dts.dir : fs.existsSync(path.join(options.root, 'src')) ? 'src/fulgurjs/types' : '.fulgurjs/types')
  const observeAmbient = (inputs: string[]): void => {
    for (const watcher of ambientWatchers.splice(0)) watcher.close()
    const groups = new Map<string, Map<string, string>>()
    const stamp = (file: string): string => {
      try { const stat = fs.statSync(file); return stat.size > 512 * 1024 ? `${stat.ctimeMs}/${stat.mtimeMs}/${stat.size}` : crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
      catch { return '!missing' }
    }
    for (const file of inputs) {
      const relative = path.relative(consumerDir, file)
      if (file.split(path.sep).includes('node_modules') || (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) continue
      const directory = path.dirname(file), files = groups.get(directory) ?? new Map<string, string>()
      files.set(path.basename(file), stamp(file)); groups.set(directory, files)
    }
    for (const [directory, files] of groups) {
      try {
        const watcher = fs.watch(directory, { persistent: false }, (_event, filename) => {
          if (disposed) return
          const names = filename ? [String(filename)] : [...files.keys()]
          let updated = false
          for (const name of names) {
            if (!files.has(name) && !name.endsWith('.d.ts')) continue
            const next = stamp(path.join(directory, name))
            if (next !== files.get(name)) { files.set(name, next); updated = true; if (process.env.FG_DTS_TIMINGS) log(`[fulgurjs] 全局声明变化：${path.join(directory, name)}`) }
          }
          if (updated) changed()
        })
        watcher.on('error', () => watcher.close())
        ambientWatchers.push(watcher)
      } catch { /* 无法观察时由发布前快照校验和Vite watcher兜底。 */ }
    }
  }
  const queueRecheck = (reason?: string): void => {
    pendingInvalidate = true
    log(`[fulgurjs] 类型输入在校验/生成期间变化${reason ? `（${reason}）` : ''}，已排队重检；本轮结果不发布到缓存。`)
  }
  const run = async (): Promise<void> => {
    if (disposed) return
    // 纯TS Program是同步段；先交还调用方一次，允许刚创建即关闭的服务取消。
    if (compilerTracesInputs && !publicExposes.some(entry => entry.import.endsWith('.vue'))) {
      await Promise.resolve()
      if (disposed) return
    }
    const epoch = inputEpoch
    const started = performance.now()
    const timingStart = started
    const timing: string[] = []
    const mark = (label: string): void => {
      if (process.env.FG_DTS_TIMINGS) timing.push(`${label} ${Math.round(performance.now() - timingStart)}ms`)
    }
    let handle: TypesCacheHandle | null = null
    const round = new AbortController()
    activeRound = round
    try {
      // 冷启动（还没有成功快照文件）直接进入生成：等待 setImmediate 和后台缓存线程
      // 往返会让编译子进程排到 Vite 启动的同步工作之后，实测白等数秒。缓存文件存在时
      // 直接把读取交给后台线程，否则其他 Vite 配置钩子可能把调度拖到监听之前。
      // 恢复前仍先安装外部监听，再校验快照的真实输入。
      const hasCache = fs.existsSync(typesCachePath(options.root))
      mark(hasCache ? 'cache-file' : 'cold-start')
      try {
        if (hasCache) {
          const cached = await cache.read(cacheInput)
          mark('cache-read')
          if (disposed) return
          if (cached) {
            handle = cached
            cache.watch(cached, changed)
            mark('cache-watch')
            // 外部输入监听安装后再次校验，封闭监听建立前的窗口。
            const reason = await cache.validate(cacheInput, cached, false)
            mark('cache-validate')
            if (disposed) return
            if (epoch !== inputEpoch || pendingInvalidate) { queueRecheck(); return }
            if (!reason) {
              files = cached.result.files
              revision = cached.result.index.revision
              lastErrorKey = null
              log(`[fulgurjs] 类型缓存命中（恢复耗时 ${Math.round(performance.now() - started)}ms，${cached.result.fileCount} 个声明文件，revision ${revision}），无需重新编译。`)
              if (process.env.FG_DTS_TIMINGS) log(`[fulgurjs] 类型缓存恢复耗时：${timing.join('，')}`)
              return
            }
            // 有效旧快照不代表输入仍有效；失效后必须进入冷生成，不能反复读取同一旧快照。
            if (process.env.FG_DTS_TIMINGS) log(`[fulgurjs] 类型缓存未命中：${reason ?? '源码代次已更新'}。`)
            await cache.release(cacheInput, cached)
            handle = null
          }
        }
        if (!compilerTracesInputs) handle = await cache.capture(cacheInput)
        if (disposed) return
        if (handle) cache.watch(handle, changed)
        else if (!compilerTracesInputs && !cacheUnavailableAnnounced) {
          cacheUnavailableAnnounced = true
          log('[fulgurjs] 类型缓存：无法建立完整输入快照，使用正常编译；自定义编译插件、外部模板或工具不可读取时不复用持久缓存。')
        }
      } catch (error) {
        if (disposed) return
        if (handle) await cache.release(cacheInput, handle).catch(() => {})
        handle = null
        if (!cacheUnavailableAnnounced) {
          cacheUnavailableAnnounced = true
          warn(`[fulgurjs] 类型缓存后台检查不可用：${(error as Error).message}；已回到正常生成。请检查插件安装及缓存目录权限。`)
        }
      }
      // 缓存检查/输入捕获也可能跨过自动声明的写入窗口。已知过期的轮次
      // 必须先合并重检，不能再启动一个注定被取消的编译来耗尽启动窗口。
      if (epoch !== inputEpoch || pendingInvalidate) { queueRecheck('缓存检查期间输入变化'); return }
      mark('cache-check')
      let result: DtsGenerateResult
      const generate = (cacheCompilerReads: boolean): Promise<DtsGenerateResult> => generateTypesBundle({
        root: options.root, exposes: publicExposes, pluginVersion: options.pluginVersion,
        signal: round.signal, incrementalDir, vueCompiler, cacheCompilerReads, contractOnly, onAmbientInputs: observeAmbient,
      })
      try {
        if (!incrementalDir) {
          const cacheRoot = path.join(options.root, 'node_modules')
          fs.mkdirSync(cacheRoot, { recursive: true })
          incrementalDir = fs.mkdtempSync(path.join(cacheRoot, '.fulgurjs-types-cache-'))
        }
        // 父进程解析配置/闭包时，子进程即可并行载入工具；缓存命中不会到达此处。
        if (compilerTracesInputs && publicExposes.some(entry => entry.import.endsWith('.vue'))) vueCompiler.prime(options.root)
        const compilation = generate(compilerTracesInputs)
        // 编译已经启动，再并行预热校验线程；不能又把冷路径排到缓存往返之后。
        // 预热失败由实际capture/validate路径处理，并以普通读取安全降级。
        if (compilerTracesInputs) void cache.warmup(cacheInput).catch(() => {})
        result = await compilation
      } catch (e) {
        result = { ok: false, diagnostics: [`声明生成发生未预期异常（已拦截）：${(e as Error).stack ?? (e as Error).message}`] }
      }
      mark('generate')
      if (disposed) return
      if (round.signal.aborted) { queueRecheck('全局声明或源码已更新，已取消失效编译'); return }
      if (result.ok) for (const notice of result.notices) warn(`[fulgurjs] 类型生成提示：${notice}`)
      if (result.cacheTraceFile && !handle) {
        try {
          handle = await cache.capture(cacheInput, result.cacheTraceFile)
          if (handle) cache.watch(handle, changed)
        } catch (error) {
          if (disposed) return
          if ((error as Error).message.startsWith('输入已变化：')) { queueRecheck((error as Error).message); return }
          warn(`[fulgurjs] 编译输入记录不可用：${(error as Error).message}；本轮不写持久缓存。`)
        }
      }
      if (result.ok && compilerTracesInputs && !handle && !cacheUnavailableAnnounced) {
        cacheUnavailableAnnounced = true
        log('[fulgurjs] 类型声明已生成，但未建立可验证的编译输入记录，本轮不保存跨重启缓存；自定义Vue编译插件、外部模板或记录不可写时使用正常生成。')
      }
      let changedDuringGeneration = pendingInvalidate || epoch !== inputEpoch
      if (handle) {
        try {
          if (changedDuringGeneration) { queueRecheck(); return }
          if (result.ok) {
            const committed = await cache.commit(cacheInput, handle, result)
            if (committed.reason) { queueRecheck(committed.reason); return }
            if (committed.writeError) warn(`[fulgurjs] 类型缓存写入失败：${committed.writeError}；本轮声明正常提供，下次可能重新编译。请检查 node_modules/.cache/fulgurjs 的写入权限。`)
          } else {
            const reason = await cache.validate(cacheInput, handle, true)
            if (reason) { queueRecheck(reason); return }
          }
        }
        catch (error) {
          if (disposed) return
          warn(`[fulgurjs] 类型缓存校验失败：${(error as Error).message}；本轮不写持久缓存。`)
          await cache.release(cacheInput, handle).catch(() => {})
          handle = null
        }
      }
      if (disposed) return
      if (result.requiresInputValidation && !handle) {
        // 普通成功结果允许缓存故障降级；读取视图的结果不能未经验证直接提供。
        // 自定义Vue工具、外部模板或缓存线程故障时，以实时读取重新执行同一合同检查。
        warn('[fulgurjs] 类型读取视图无法完成输入校验，已关闭读取复用并重新生成；未验证结果不会提供。')
        try { result = await generate(false) }
        catch (error) { result = { ok: false, diagnostics: [`普通读取重试失败：${(error as Error).message}`] } }
        mark('uncached-retry')
        if (disposed) return
      }
      if (changedDuringGeneration || pendingInvalidate || epoch !== inputEpoch) { queueRecheck(); return }
      if (result.ok) {
        if (disposed) return
        if (pendingInvalidate || epoch !== inputEpoch) { queueRecheck(); return }
        files = result.files
        revision = result.index.revision
        lastErrorKey = null
        log(`[fulgurjs] 类型资源已生成（${result.tool}，${result.fileCount} 个声明文件，revision ${revision}）`
          + `${result.index.externals.length > 0 ? `；外部类型依赖：${result.index.externals.join(', ')}` : ''}。宿主将自动同步。`)
        if (process.env.FG_DTS_TIMINGS) {
          mark('publish')
          const child = result.timings?.child ? Object.entries(result.timings.child).map(([k, v]) => `${k} ${v}ms`).join('，') : ''
          log(`[fulgurjs] 类型生成耗时：本服务 ${timing.join('，')}`
            + `${result.timings ? `；生成器 ${Object.entries(result.timings.parent).map(([k, v]) => `${k} ${v}ms`).join('，')}` : ''}`
            + `${child ? `；编译进程 ${child}` : ''}`)
          if (result.graph) log(`[fulgurjs] 类型程序规模：读入 ${result.graph.programFiles}，检查 ${result.graph.checkedFiles}，投影 ${result.graph.projectedFiles} 个文件。`)
        }
      } else {
        files = null
        revision = null
        const key = result.diagnostics.join('\n')
        if (key !== lastErrorKey) {
          lastErrorKey = key
          warn(`[fulgurjs] TYP-001 远程类型资源生成失败（manifest 不携带 types，宿主类型同步将提示未提供）：\n${key}`)
        }
      }
    } finally {
      if (activeRound === round) activeRound = undefined
      if (handle) await cache.release(cacheInput, handle).catch(() => {})
    }
  }

  const ensure = async (): Promise<void> => {
    if (generating) {
      pendingInvalidate = true
      await generating
      return
    }
    // 单飞 Promise 覆盖整个补跑循环，包括合并事件的等待窗口。
    // 若在两轮之间清空 generating，迟到 invalidate 会另开循环，造成并发生成/旧结果覆盖。
    generating = Promise.resolve().then(async () => {
      for (;;) {
        pendingInvalidate = false
        await run()
        if (!pendingInvalidate || disposed) return
        await new Promise<void>(resolve => setTimeout(resolve, 80))
      }
    })
    try {
      await generating
    } finally {
      generating = null
      if (disposed) clearCache()
    }
  }

  void ensure()

  return {
    revision: () => revision,
    servePath(strippedPath: string): ServedTypesFile | null {
      if (!files) return null
      if (strippedPath === '/@fulgurjs-types/index.json') {
        return { body: files.get('index.json') ?? '', contentType: 'application/json; charset=utf-8' }
      }
      if (strippedPath.startsWith('/@fulgurjs-types/')) {
        // 只服务清单登记过的 bundle 键（内存 Map 精确匹配——无路径解析，无越界面）
        const rel = strippedPath.slice('/@fulgurjs-types/'.length)
        const body = files.get(rel)
        if (body === undefined) return null
        return { body, contentType: 'text/plain; charset=utf-8' }
      }
      return null
    },
    invalidate(): void {
      if (disposed) return
      inputEpoch++
      activeRound?.abort()
      void ensure()
    },
    markInputChanged(): void { if (!disposed) { inputEpoch++; activeRound?.abort() } },
    isGenerating: () => generating !== null,
    dispose(): void {
      disposed = true
      activeRound?.abort()
      for (const watcher of ambientWatchers.splice(0)) watcher.close()
      vueCompiler.dispose()
      cache.dispose()
      if (!generating) clearCache()
    },
  }
}
