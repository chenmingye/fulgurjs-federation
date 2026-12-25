/**
 * 在隔离的 Vue/TS 编译进程内记录实际输入，避免 dev 冷生成前再运行一套依赖扫描。
 * 以正经 TypeScript 模块实现（由 dts-vue-program-worker 打包执行），不再使用字符串模板拼接。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { TypesInputSnapshot } from './dts-cache'
import { typeInputBytes } from './dts-input-hash'
import { readRealPath } from './dts-realpath'

export interface RecorderParentInputs {
  files?: TypesInputSnapshot['files']
  changed?: boolean
  fileQueries?: TypesInputSnapshot['fileQueries']
  probes?: TypesInputSnapshot['probes']
  links?: TypesInputSnapshot['links']
  directories?: TypesInputSnapshot['directories']
}

export interface RecorderGenerationInput {
  traceFile?: string
  started?: number
  ambientInputs?: string[]
  cacheCompilerReads?: boolean
  parentInputs?: RecorderParentInputs
}

export interface TsSysLike {
  useCaseSensitiveFileNames: boolean
  readFile: (file: string, ...args: unknown[]) => string | undefined
  fileExists: (file: string) => boolean
  directoryExists: (directory: string) => boolean
  getFileSize?: (file: string) => number
  readDirectory?: (directory: string, ...args: unknown[]) => string[]
  getDirectories?: (directory: string, ...args: unknown[]) => string[]
  realpath?: (file: string) => string
}

export interface TsLikeForRecorder {
  sys: TsSysLike
  parseConfigFileTextToJson?: (fileName: string, jsonText: string) => { config?: { vueCompilerOptions?: { plugins?: unknown[]; hooks?: unknown[] } } }
}

export interface InstalledInputRecorder {
  snapshot: TypesInputSnapshot
  changed: () => boolean
  invalidateTrace: () => void
  finish: () => void
}

const declarationFile = (file: string): boolean => /\.d\.[cm]?ts$/.test(file)

export function installTypesInputRecorder(options: {
  ts: TsLikeForRecorder
  generationInput: RecorderGenerationInput
  req: NodeRequire
  moduleCache?: Record<string, NodeModule | undefined>
  ignoreRuntimeFile?: string
}): InstalledInputRecorder {
  const { ts, generationInput, req, moduleCache = typeof require !== 'undefined' ? require.cache : undefined, ignoreRuntimeFile } = options
  const realpath = (file: string): string => readRealPath(fs, file)
  const traceFile = generationInput.traceFile
  const toolStarted = Date.now() - process.uptime() * 1000
  const traceStarted = Number(generationInput.started) || toolStarted
  const parentInputs = generationInput.parentInputs ?? {}
  const ignoredRuntimeAbs = ignoreRuntimeFile ? path.resolve(ignoreRuntimeFile) : undefined

  const snapshot: TypesInputSnapshot = {
    caseSensitive: ts.sys.useCaseSensitiveFileNames,
    directoryStats: {},
    files: parentInputs.files ?? {},
    probes: parentInputs.probes ?? {},
    fileQueries: parentInputs.fileQueries ?? {},
    directories: parentInputs.directories ?? [],
    links: parentInputs.links ?? {},
    resolutions: [],
    runtimeTools: [],
  }

  const ignoredPaths = new Map<string, boolean>()
  const ignoredInput = (file: string): boolean => {
    const cached = ignoredPaths.get(file)
    if (cached !== undefined) return cached
    const abs = path.resolve(file)
    const value =
      (ignoredRuntimeAbs !== undefined && abs === ignoredRuntimeAbs) ||
      abs.split(path.sep).some((name) => name.startsWith('.fulgurjs-types-'))
    ignoredPaths.set(file, value)
    return value
  }

  const readStamp = (file: string) => {
    const before = fs.statSync(file)
    const bytes = fs.readFileSync(file)
    const after = fs.statSync(file)
    if (before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino || before.size !== after.size) {
      throw new Error('类型输入读取期间发生变化')
    }
    return {
      hash: crypto.createHash('sha256').update(typeInputBytes(file, bytes)).digest('hex'),
      size: after.size,
      mtime: after.mtimeMs,
      ctime: after.ctimeMs,
      ino: after.ino,
    }
  }

  let traceValid = !parentInputs.changed
  let inputChanged = !!parentInputs.changed

  const recordFile = (file: string): void => {
    const abs = path.resolve(file)
    if (!traceFile || ignoredInput(abs)) return
    try {
      const previous = snapshot.files[abs]
      const stat = fs.statSync(abs)
      const same =
        previous &&
        previous.ctime === stat.ctimeMs &&
        previous.mtime === stat.mtimeMs &&
        previous.ino === stat.ino &&
        previous.size === stat.size
      const next: TypesInputSnapshot['files'][string] = same ? previous : readStamp(abs)
      if (
        previous &&
        (previous.ctime !== next.ctime || previous.mtime !== next.mtime || previous.ino !== next.ino || previous.hash !== next.hash) &&
        !(declarationFile(abs) && previous.readHash === previous.hash && previous.hash === next.hash)
      ) {
        traceValid = false
        inputChanged = true
      }
      if (previous?.readHash) next.readHash = previous.readHash
      snapshot.files[abs] = next
      const real = realpath(abs)
      if (snapshot.links[abs] && snapshot.links[abs] !== real) {
        traceValid = false
        inputChanged = true
      }
      snapshot.links[abs] = real
    } catch {
      traceValid = false
    }
  }

  // 同一次解析会反复询问相同目录，缺失目录还会反复向上找父目录。
  // 首次记录已保存存在父级的时间戳；发布前照常校验查询结果与目录变化。
  // 这里只去重记录，不缓存 fileExists/directoryExists 的实际结果，避免遮住生成中的变化。
  const recordedDirectories = new Set<string>()
  const recordDirectory = (directory: string): void => {
    if (recordedDirectories.has(directory)) return
    recordedDirectories.add(directory)
    let current = path.resolve(directory)
    if (!traceFile || ignoredInput(current) || snapshot.directoryStats[current]) return
    for (;;) {
      if (snapshot.directoryStats[current]) return
      try {
        const stat = fs.statSync(current)
        if (stat.isDirectory()) {
          snapshot.directoryStats[current] = { mtime: stat.mtimeMs, ctime: stat.ctimeMs, ino: stat.ino }
        }
        return
      } catch {
        const parent = path.dirname(current)
        if (parent === current) return
        current = parent
      }
    }
  }

  if (traceFile) {
    const originalRead = ts.sys.readFile
    ts.sys.readFile = (file: string, ...args: unknown[]) => {
      let before: fs.Stats | undefined
      try { before = fs.statSync(file) } catch { /* ignore */ }
      const text = originalRead(file, ...args)
      if (text !== undefined && !ignoredInput(file)) {
        recordFile(file)
        const stamp = snapshot.files[path.resolve(file)]
        if (stamp && declarationFile(file)) {
          const actual = crypto.createHash('sha256').update(typeInputBytes(file, Buffer.from(text, 'utf8'))).digest('hex')
          // 不使用编码不一致的读入证明；有效 UTF-8 文本发生任何不同读取仍必须重检。
          if (actual === stamp.hash) {
            stamp.readHash = actual
          } else {
            delete stamp.readHash
            const raw = fs.readFileSync(file)
            const bom =
              (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) ||
              (raw[0] === 0xff && raw[1] === 0xfe) ||
              (raw[0] === 0xfe && raw[1] === 0xff)
            if (!bom && Buffer.from(raw.toString('utf8'), 'utf8').equals(raw)) {
              traceValid = false
              inputChanged = true
            }
          }
        }
        if (!before || !stamp || before.ctimeMs !== stamp.ctime || before.mtimeMs !== stamp.mtime || before.ino !== stamp.ino || before.size !== stamp.size) {
          traceValid = false
          inputChanged = true
        }
      }
      return text
    }

    const originalExists = ts.sys.fileExists
    ts.sys.fileExists = (file: string) => {
      const value = originalExists(file)
      const absolute = path.resolve(file)
      if (!ignoredInput(absolute)) {
        const directory = path.dirname(absolute)
        recordDirectory(directory)
        recordDirectory(path.dirname(directory))
        const queries = (snapshot.fileQueries[directory] ||= Object.create(null) as Record<string, boolean>)
        const name = path.basename(absolute)
        if (!absolute.split(path.sep).includes('.vue-global-types') && Object.hasOwn(queries, name) && queries[name] !== value) {
          traceValid = false
          inputChanged = true
        }
        queries[name] = value
      }
      return value
    }

    const originalSize = ts.sys.getFileSize
    if (originalSize) {
      ts.sys.getFileSize = (file: string) => {
        const value = originalSize(file)
        if (originalExists(file)) recordFile(file)
        return value
      }
    }

    const originalDirectoryExists = ts.sys.directoryExists
    ts.sys.directoryExists = (directory: string) => {
      const value = originalDirectoryExists(directory)
      const absolute = path.resolve(directory)
      if (!ignoredInput(absolute)) {
        const key = 'd:' + absolute
        if (!absolute.split(path.sep).includes('.vue-global-types') && Object.hasOwn(snapshot.probes, key) && snapshot.probes[key] !== value) {
          traceValid = false
          inputChanged = true
        }
        snapshot.probes[key] = value
        recordDirectory(absolute)
        recordDirectory(path.dirname(absolute))
      }
      return value
    }

    for (const [method, kind] of [['readDirectory', 'files'], ['getDirectories', 'dirs']] as const) {
      const original = ts.sys[method]
      if (!original) continue
      ts.sys[method] = (directory: string, ...args: unknown[]) => {
        const result = original(directory, ...args)
        if (!ignoredInput(directory)) {
          recordDirectory(directory)
          snapshot.directories.push({
            kind,
            root: directory,
            ...(kind === 'files'
              ? {
                  extensions: args[0] as readonly string[] | undefined,
                  excludes: args[1] as readonly string[] | undefined,
                  includes: args[2] as readonly string[] | undefined,
                  depth: args[3] as number | undefined,
                }
              : {}),
            result: result.filter((file) => !ignoredInput(file)).sort(),
          })
        }
        return result
      }
    }

    const originalRealpath = ts.sys.realpath
    if (originalRealpath) {
      ts.sys.realpath = (file: string) => {
        const result = originalRealpath(file)
        if (!ignoredInput(file)) {
          try {
            const key = path.resolve(file)
            const real = realpath(file)
            if (snapshot.links[key] && snapshot.links[key] !== real) {
              traceValid = false
              inputChanged = true
            }
            snapshot.links[key] = real
          } catch { /* ignore */ }
        }
        return result
      }
    }
  }

  // 仅 dev 请求启用一次编译内的读取视图。每个首次读取仍经过上面的输入记录器；
  // 服务必须校验完整输入后才能发布，无法建立/校验快照时重跑普通读取路径。
  // Vue 工具会在读取中生成 global-types，编译临时文件也会被写入，二者不能复用旧读取。
  if (traceFile && generationInput.cacheCompilerReads) {
    for (const method of ['fileExists', 'directoryExists', 'readFile', 'realpath'] as const) {
      const original = ts.sys[method] as ((file: string, ...args: unknown[]) => unknown) | undefined
      if (!original) continue
      const reads = new Map<string, unknown>()
      ;(ts.sys as unknown as Record<string, unknown>)[method] = (file: string, ...args: unknown[]) => {
        if (file.includes('.vue-global-types') || ignoredInput(file)) return original(file, ...args)
        const key = args.length ? file + '\0' + JSON.stringify(args) : file
        if (reads.has(key)) return reads.get(key)
        const value = original(file, ...args)
        reads.set(key, value)
        return value
      }
    }
  }

  const finish = (): void => {
    if (!traceFile) return
    for (const file of Object.keys(snapshot.files)) {
      if (file.endsWith('.json') && ts.parseConfigFileTextToJson) {
        try {
          const opts = ts.parseConfigFileTextToJson(file, fs.readFileSync(file, 'utf8')).config?.vueCompilerOptions
          if (opts?.plugins?.length || opts?.hooks?.length) traceValid = false
        } catch {
          traceValid = false
        }
      }
      if (file.endsWith('.vue')) {
        const sfc = req('vue/compiler-sfc') as {
          parse: (text: string) => {
            descriptor: {
              template?: { src?: string; lang?: string }
              styles: Array<{ module?: unknown; src?: string }>
            }
          }
        }
        const { descriptor } = sfc.parse(fs.readFileSync(file, 'utf8'))
        if (descriptor.template?.src || (descriptor.template?.lang && descriptor.template.lang !== 'html') || descriptor.styles.some((style) => style.module && style.src)) {
          traceValid = false
        }
      }
    }
    if (moduleCache) {
      for (const file of Object.keys(moduleCache)) {
        if (ignoredInput(file)) continue
        recordFile(file)
        snapshot.runtimeTools.push(file)
        // CJS 代码已在本进程加载，期间改动的工具不能被记作当前执行内容。
        if ((snapshot.files[file]?.ctime ?? Infinity) > toolStarted) traceValid = false
      }
      // Node 加载器不会把所有 package.json 与逻辑 node_modules 链接交给 TS host，另记实际模块父子边。
      const observedPackages = new Set<string>()
      for (const mod of Object.values(moduleCache)) {
        if (!mod || ignoredInput(mod.filename)) continue
        let directory = path.dirname(mod.filename)
        while (!observedPackages.has(directory)) {
          observedPackages.add(directory)
          const json = path.join(directory, 'package.json')
          if (fs.existsSync(json)) { recordFile(json); break }
          const parent = path.dirname(directory)
          if (parent === directory) break
          directory = parent
        }
        for (const child of mod.children) {
          const index = child.filename.lastIndexOf(path.sep + 'node_modules' + path.sep)
          if (index < 0) continue
          const parts = child.filename.slice(index + 14).split(path.sep)
          const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
          for (const base of mod.paths || []) {
            const candidate = path.join(base, name)
            let exists = false
            try { exists = fs.statSync(candidate).isDirectory() } catch { /* ignore */ }
            snapshot.probes['d:' + candidate] = exists
            recordDirectory(path.dirname(candidate))
            if (!exists) continue
            try {
              const real = realpath(candidate)
              if (snapshot.links[candidate] && snapshot.links[candidate] !== real) {
                traceValid = false
                inputChanged = true
              }
              snapshot.links[candidate] = real
              if (!(child.filename === real || child.filename.startsWith(real + path.sep))) traceValid = false
            } catch {
              traceValid = false
            }
            break
          }
        }
      }
    }
    for (const request of ['typescript', 'vue-tsc', 'vue/compiler-sfc']) {
      try {
        snapshot.resolutions.push({ from: path.join(process.cwd(), 'package.json'), request, resolved: req.resolve(request) })
      } catch { /* ignore */ }
    }
    if (!traceValid && !inputChanged) return
    try {
      fs.writeFileSync(
        traceFile,
        JSON.stringify({
          format: 1,
          changed: inputChanged,
          root: process.cwd(),
          started: traceStarted,
          ambientInputs: generationInput.ambientInputs,
          snapshot,
        }),
      )
    } catch {
      /* 类型成功仍可提供；不写缓存不能伪装成编译失败 */
    }
  }

  return {
    snapshot,
    changed: () => inputChanged,
    invalidateTrace: () => { traceValid = false },
    finish,
  }
}
