/**
 * 使用提供方的官方 Vue 映射生成隔离声明程序。
 *
 * 使用提供方自己的官方 SFC 类型映射；静态闭包保留诊断门禁，仅对公开声明依赖请求 emit。
 * 以正经 TypeScript 模块实现并由 dts-vue-program-worker 独立打包，提供静态类型检查与可调试性。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type * as TS from 'typescript'
import type { TypesInputSnapshot } from './dts-cache'
import { createContractBoundary, createContractProjection } from './dts-contract'
import { installTypesInputRecorder, type RecorderGenerationInput } from './dts-input-recorder'
import { readRealPath } from './dts-realpath'

export interface VueDeclarationGenerationInput extends RecorderGenerationInput {
  closure: string[]
  entries: string[]
  contractSources?: Record<string, string>
  contractTypeNames?: Record<string, string[] | null>
  ambientSources?: Record<string, { original: string; text: string }>
  contractOnly?: boolean
  projectVue?: boolean
  vue?: boolean
}

export interface VueProgramReusableState {
  reusable?: boolean
  key?: string
  files?: Map<string, { source: TS.SourceFile; stat: fs.Stats; real: string; input?: TypesInputSnapshot['files'][string] }>
  program?: TS.Program
  packageInputs?: Map<string, TypesInputSnapshot['files'][string]>
  factory?: (request: TS.CreateProgramOptions) => TS.Program
  host?: TS.CompilerHost
  resolution?: { clear?: () => void }
  options?: TS.CompilerOptions
}

const stampEqual = (a: fs.Stats, b: fs.Stats): boolean =>
  a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino

/** 定位打包后的编译子进程脚本（支持打包后的 dist/ 与 Vitest 直跑 src/ 两种位置） */
export function resolveVueProgramWorker(): string {
  const self = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url)
  const directory = path.dirname(self)
  const found = [
    path.join(directory, 'dts-vue-program-worker.cjs'),
    path.join(directory, '../dist/dts-vue-program-worker.cjs'),
  ].find((candidate) => fs.existsSync(candidate))
  if (!found) throw new Error('Vue 声明编译工作程序缺失（dist/dts-vue-program-worker.cjs），请重新构建或安装插件')
  return found
}

/** 在隔离编译进程中运行单次声明程序（由 dts-vue-program-worker 调用） */
export function runVueDeclarationProgram(
  configFile: string,
  inputFile: string,
  options: {
    programState?: VueProgramReusableState
    moduleCache?: Record<string, NodeModule | undefined>
    ignoreRuntimeFile?: string
  } = {},
): void {
  const { programState, moduleCache, ignoreRuntimeFile } = options
  const timingsOn = !!process.env.FG_DTS_TIMINGS
  const timingStart = performance.now()
  const timings: Record<string, number> = {}
  const mark = (name: string): void => {
    if (timingsOn) timings[name] = Math.round(performance.now() - timingStart)
  }

  const req = createRequire(path.join(process.cwd(), 'package.json'))
  const ts = req('typescript') as typeof TS
  const generationInput = JSON.parse(fs.readFileSync(inputFile, 'utf8')) as VueDeclarationGenerationInput
  const vue = generationInput.vue === false
    ? { createProgram: (request: TS.CreateProgramOptions) => ts.createProgram(request) }
    : (req('vue-tsc') as { createProgram?: (request: TS.CreateProgramOptions) => TS.Program })
  const closure = new Set(generationInput.closure.map((file) => path.resolve(file)))
  const realpath = (file: string): string => readRealPath(fs, file)

  const recorder = installTypesInputRecorder({
    ts: ts as unknown as Parameters<typeof installTypesInputRecorder>[0]['ts'],
    generationInput,
    req,
    moduleCache,
    ignoreRuntimeFile,
  })
  const { snapshot } = recorder

  const parseVue = generationInput.projectVue
    ? (req('vue/compiler-sfc') as { parse: (text: string) => unknown }).parse
    : undefined
  const projectContract = createContractProjection(ts, parseVue, generationInput.contractTypeNames ?? {})
  const contractBoundary = generationInput.contractOnly
    ? createContractBoundary(projectContract, generationInput.ambientSources)
    : undefined
  const projectedFiles = new Set<string>()

  // 投影只改变隔离声明程序的读取；输入记录器仍读取/校验真实源码。
  if (generationInput.contractOnly && contractBoundary) {
    const original = ts.sys.readFile
    const projectedReads = new Map<string, { text: string | undefined; next: string | undefined }>()
    ts.sys.readFile = (file: string, encoding?: string) => {
      const text = original(file, encoding)
      const previous = projectedReads.get(file)
      if (previous && previous.text === text) return previous.next
      // 从本次真实读取投影；不能把父进程预扫时的旧文本覆盖到新源码上。
      const next = contractBoundary.read(file, text, true)
      projectedReads.set(file, { text, next })
      if (next !== undefined && next !== text) projectedFiles.add(path.resolve(file))
      return next
    }
  }

  const raw = ts.readConfigFile(configFile, ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(
    raw.config,
    ts.sys,
    path.dirname(configFile),
    undefined,
    configFile,
    undefined,
    [{ extension: '.vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }],
  )
  // 不把 Vue 的映射后诊断序列化到 TS buildinfo；有损的位置不能用于闭包门禁。
  parsed.options.incremental = false
  // 允许已由 Vue 语言插件识别的非 TS 根文件；映射和诊断仍交给官方工具。
  parsed.options.allowNonTsExtensions = true
  delete parsed.options.tsBuildInfoFile

  const formatHost: TS.FormatDiagnosticsHost = {
    getCurrentDirectory: () => process.cwd(),
    getCanonicalFileName: (file) => file,
    getNewLine: () => '\n',
  }
  const diagnostics: TS.Diagnostic[] = [...(raw.error ? [raw.error] : []), ...parsed.errors]
  mark('config')

  if (!diagnostics.length) {
    const legacyProgram = typeof vue.createProgram === 'function'
    const reusableState = !legacyProgram ? programState : undefined
    let factory = vue.createProgram
    let vueOptions: { plugins?: unknown[]; hooks?: unknown[] } | undefined
    let core: {
      createParsedCommandLine: (t: typeof TS, sys: TS.System, cfg: string) => { vueOptions: { plugins?: unknown[]; hooks?: unknown[] } }
      createVueLanguagePlugin: (t: typeof TS, opts: TS.CompilerOptions, vOpts: unknown, asFileName: (id: string) => string) => unknown
    } | undefined
    let volar: {
      proxyCreateProgram: (
        t: typeof TS,
        create: typeof TS.createProgram,
        getLanguagePlugins: (t: typeof TS, opts: TS.CreateProgramOptions) => { languagePlugins: unknown[] },
      ) => (request: TS.CreateProgramOptions) => TS.Program
    } | undefined

    if (!legacyProgram) {
      const toolReq = createRequire(req.resolve('vue-tsc'))
      volar = toolReq('@volar/typescript')
      core = toolReq('@vue/language-core')
      vueOptions = core!.createParsedCommandLine(ts, ts.sys, configFile).vueOptions
      if (vueOptions.plugins?.length || vueOptions.hooks?.length) {
        recorder.invalidateTrace()
        if (reusableState) reusableState.reusable = false
      }
    }

    const state = reusableState
    const parentFiles = generationInput.parentInputs?.files ?? {}
    const parentLinks = generationInput.parentInputs?.links ?? {}
    if (state) {
      if (state.packageInputs) {
        for (const [file, before] of state.packageInputs) {
          try {
            const now = fs.statSync(file)
            if (now.ctimeMs === before.ctime && now.mtimeMs === before.mtime && now.size === before.size && now.ino === before.ino) continue
          } catch { /* stat failed -> invalidate */ }
          state.key = undefined
          break
        }
      }
      const packages = Object.entries(parentFiles)
        .filter(([file]) => path.basename(file) === 'package.json' || /(?:lock|workspace)\.(?:json|ya?ml|lock)$/.test(file))
        .map(([file, value]) => [file, value.hash])
      const key = JSON.stringify([
        parsed.options,
        vueOptions,
        parsed.fileNames,
        generationInput.closure,
        generationInput.contractOnly,
        generationInput.contractSources,
        generationInput.contractTypeNames,
        parentLinks,
        packages,
      ])
      if (state.key !== key) {
        state.key = key
        state.files = new Map()
        state.program = undefined
        state.packageInputs = undefined
        state.factory = undefined
        state.host = undefined
        state.resolution = undefined
        state.options = undefined
      } else {
        state.resolution?.clear?.()
      }
      parsed.options = state.options ?? parsed.options
      state.options = parsed.options
    }

    if (!factory) {
      factory = state?.factory ?? volar!.proxyCreateProgram(ts, ts.createProgram, (t, opts) => ({
        languagePlugins: [core!.createVueLanguagePlugin(t, opts.options, vueOptions, (id) => id)],
      }))
      if (state) state.factory = factory
    }

    const freshHost = ts.createCompilerHost(parsed.options)
    const host = state?.host ?? freshHost
    if (state) {
      Object.assign(host, freshHost)
      state.host = host
    }
    const readSource = host.getSourceFile.bind(host)
    // TS 官方增量主机也使用 ParseForTypeErrors。这里只用于第三方声明文件：
    // 保留正确类型诊断所需的 JSDoc，业务源码、JS、SFC 和公开声明展示仍完整解析文档。
    const jsDocParsingMode = (ts as unknown as { JSDocParsingMode?: { ParseForTypeErrors?: number } }).JSDocParsingMode
    if (!legacyProgram && !vueOptions?.plugins?.length && !vueOptions?.hooks?.length && typeof jsDocParsingMode?.ParseForTypeErrors === 'number') {
      host.getSourceFile = (file, language, ...rest) => {
        const declaration = /\.d\.[cm]?ts$/.test(file) && file.replace(/\\/g, '/').includes('/node_modules/')
        const mode = declaration
          ? ({ ...(typeof language === 'object' ? language : { languageVersion: language }), jsDocParsingMode: jsDocParsingMode.ParseForTypeErrors } as TS.CreateSourceFileOptions)
          : language
        return readSource(file, mode, ...rest)
      }
    }

    const baseGetSourceFile = host.getSourceFile.bind(host)
    if (state) {
      // 缓存原始 AST；Volar 仍负责生成/更新 SFC 映射，诊断不跨进程序列化。
      host.getSourceFile = (file, language, ...rest) => {
        const key = path.resolve(file)
        let before: fs.Stats
        try { before = fs.statSync(file) } catch {
          state.files?.delete(key)
          return baseGetSourceFile(file, language, ...rest)
        }
        const cached = state.files?.get(key)
        if (cached && stampEqual(cached.stat, before) && cached.real === realpath(file)) {
          if (cached.input) snapshot.files[key] = { ...cached.input }
          snapshot.links[key] = cached.real
          return cached.source
        }
        const source = baseGetSourceFile(file, language, ...rest)
        if (source) {
          ;(source as TS.SourceFile & { version?: string }).version = crypto.createHash('sha256').update(source.text).digest('hex')
          try {
            const after = fs.statSync(file)
            if (stampEqual(before, after)) {
              state.files?.set(key, { source, stat: after, real: realpath(file), input: snapshot.files[key] })
            } else {
              state.files?.delete(key)
            }
          } catch {
            state.files?.delete(key)
          }
        }
        return source
      }
      // 每轮重新裁决解析，不能因 AST 复用忽略新出现的优先文件或 package.json 变化。
      ;(host as TS.CompilerHost & { hasInvalidatedResolutions?: () => boolean }).hasInvalidatedResolutions = () => true
    }

    const writeFile = host.writeFile.bind(host)
    host.writeFile = (fileName, text, writeByteOrderMark, onError, sourceFiles, data) => {
      let target = fileName
      if (sourceFiles?.length === 1 && sourceFiles[0].fileName.endsWith('.vue') && target.endsWith('.d.ts') && !target.endsWith('.vue.d.ts')) {
        target = target.slice(0, -5) + '.vue.d.ts'
      }
      return writeFile(target, text, writeByteOrderMark, onError, sourceFiles, data)
    }

    const request: TS.CreateProgramOptions = {
      rootNames: parsed.fileNames,
      options: parsed.options,
      host,
      ...(state?.program ? { oldProgram: state.program } : {}),
    }
    mark('beforeProgram')
    const program = factory(request)
    if (projectedFiles.size) process.stderr.write(`FG_DTS_CONTRACT ${projectedFiles.size}\n`)
    contractBoundary?.validateProgram(program.getSourceFiles())
    mark('program')

    if (state) {
      state.program = program
      state.resolution = (request.host as TS.CompilerHost & { getModuleResolutionCache?: () => { clear?: () => void } | undefined })?.getModuleResolutionCache?.()
      const packageInputs = new Map(state.packageInputs ?? [])
      for (const [file, value] of packageInputs) {
        if (!snapshot.files[file]) snapshot.files[file] = { ...value }
      }
      for (const [file, value] of Object.entries(snapshot.files)) {
        if (path.basename(file) === 'package.json') packageInputs.set(file, value)
      }
      state.packageInputs = packageInputs
    }

    if (!contractBoundary?.errors.size) {
      diagnostics.push(...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics())
      mark('globals')
      const sources = program.getSourceFiles().filter((file) => {
        const original = file.fileName.replace(/(\.vue)\.[cm]?[jt]sx?$/, '$1')
        return closure.has(path.resolve(original))
      })
      if (timingsOn) {
        process.stderr.write(
          'FG_DTS_GRAPH ' +
            JSON.stringify({
              programFiles: program.getSourceFiles().length,
              checkedFiles: sources.length,
              projectedFiles: projectedFiles.size,
              declarationFiles: program.getSourceFiles().filter((f) => f.isDeclarationFile).length,
              vueFiles: program.getSourceFiles().filter((f) => /\.vue(?:\.[cm]?[jt]sx?)?$/.test(f.fileName)).length,
            }) +
            '\n',
        )
      }
      // 诊断门禁仍覆盖完整静态闭包；只把公开声明实际引用的文件送入 emit。
      for (const file of sources) {
        diagnostics.push(...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file))
      }
      mark('diagnostics')

      const normalize = (file: string): string => path.resolve(file.replace(/(\.vue)\.[cm]?[jt]sx?$/, '$1'))
      const sourceMap = new Map(sources.map((source) => [normalize(source.fileName), source]))
      const pending = legacyProgram ? [...sourceMap.keys()] : generationInput.entries.map(normalize)
      const emittedFiles = new Set<string>()
      const resolutionHost: TS.ModuleResolutionHost = {
        ...ts.sys,
        fileExists: (file) => ts.sys.fileExists(file) || (file.endsWith('.vue.ts') && ts.sys.fileExists(file.slice(0, -3))),
      }
      const follow = (specifier: string, from: string): void => {
        const resolved = ts.resolveModuleName(specifier, from, parsed.options, resolutionHost).resolvedModule?.resolvedFileName
        if (resolved && sourceMap.has(normalize(resolved))) pending.push(normalize(resolved))
      }
      while (pending.length) {
        const name = pending.pop()!
        if (emittedFiles.has(name)) continue
        emittedFiles.add(name)
        const file = sourceMap.get(name)
        if (!file || file.fileName.endsWith('.json')) continue
        if (file.isDeclarationFile) {
          for (const imported of ts.preProcessFile(file.text, true, true).importedFiles) follow(imported.fileName, name)
          continue
        }
        const emitted = program.emit(
          file,
          legacyProgram
            ? undefined
            : (out, text, writeByteOrderMark, onError, sourceFiles) => {
                host.writeFile(out, text, writeByteOrderMark, onError, sourceFiles)
                if (!out.endsWith('.d.ts')) return
                const info = ts.preProcessFile(text, true, true)
                for (const imported of info.importedFiles) follow(imported.fileName, name)
                for (const ref of info.referencedFiles) {
                  const source = path.resolve(path.dirname(name), ref.fileName)
                  if (sourceMap.has(source)) pending.push(source)
                }
              },
          undefined,
          true,
        )
        diagnostics.push(...emitted.diagnostics)
        if (emitted.emitSkipped) {
          diagnostics.push({
            file: undefined,
            start: undefined,
            length: undefined,
            category: ts.DiagnosticCategory.Error,
            code: 90001,
            messageText: '暴露模块声明 emit 被编译器跳过：' + file.fileName,
          })
        }
      }
    }
  }

  mark('emit')
  if (contractBoundary?.errors.size) {
    if (programState) programState.reusable = false
    const boundaryText = [...contractBoundary.errors].join('\n')
    process.stderr.write(`FG_DTS_BOUNDARY ${boundaryText}\n`)
    diagnostics.push({
      file: undefined,
      start: undefined,
      length: undefined,
      category: ts.DiagnosticCategory.Error,
      code: 90002,
      messageText: boundaryText,
    })
  }

  const errors = diagnostics.filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
  // 读取视图下的诊断也须校验输入；失败记录只用于监听与重检，不会成为成功缓存。
  if (!errors.length || generationInput.cacheCompilerReads) recorder.finish()
  mark('trace')
  if (timingsOn) process.stderr.write(`FG_DTS_TIMINGS ${JSON.stringify(timings)}\n`)
  if (programState && generationInput.traceFile && !fs.existsSync(generationInput.traceFile)) {
    programState.reusable = false
  }
  if (errors.length) {
    process.stdout.write(ts.formatDiagnostics(errors, formatHost))
    process.exitCode = 1
  }
}
