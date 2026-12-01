/**
 * 远程声明生成的工具与配置解析（内部模块，由 dts-generate.ts 调用）：
 * - 从提供方工程解析 typescript / vue-tsc 及安装提示；
 * - 读取并解析 tsconfig（含 extends 继承键与 .vue 扩展登记）；
 * - 构造模块解析器、types 条目展开、.vue 扫描、公共 rootDir 与编译错误文件解析。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

export type TsModule = typeof import('typescript')

export interface TsConfigContext {
  ts: TsModule
  compilerOptions: import('typescript').CompilerOptions
  /** tsconfig 文件里的原始 compilerOptions JSON（vue-tsc 临时配置使用） */
  rawOptions: Record<string, unknown>
  /** 工程全部输入文件（绝对路径，非 .d.ts）——rootDir 与 vue 需求判定用 */
  projectFiles: string[]
  /** 工程自身的 ambient 声明输入（.d.ts，绝对路径） */
  ambientInputs: string[]
  tsconfigFile: string | null
}

/** 从提供方工程解析指定包（typescript / vue-tsc）；npm 生态三种包管理器布局兼容 */
export function resolveFromRoot(root: string, pkg: string): string | null {
  const req = createRequire(path.join(root, 'package.json'))
  let resolved: string | null = null
  for (const spec of [`${pkg}/package.json`, pkg]) {
    try {
      resolved = req.resolve(spec)
      break
    } catch {
      /* 尝试下一个形态 */
    }
  }
  if (!resolved) return null
  // 裸名解析可能落在包内文件（如旧版 vue-tsc 的 main=out/index.js）——向上爬升找包根
  let dir = path.dirname(resolved)
  for (let i = 0; i < 5 && !fs.existsSync(path.join(dir, 'package.json')); i++) {
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return fs.existsSync(path.join(dir, 'package.json')) ? dir : null
}

export function installHint(root: string, pkg: string): string {
  const pkgManager = (() => {
    if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm'
    if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn'
    return 'npm'
  })()
  const devFlag = pkgManager === 'pnpm' ? '-D' : '--save-dev'
  const run = pkgManager === 'npm' ? `npm install ${devFlag} ${pkg}` : `${pkgManager} add ${devFlag} ${pkg}`
  return `请在提供方工程安装 ${pkg}（${run}）；它是声明生成工具，不进入浏览器运行时。`
}

/**
 * rawOptions（子配置原文）缺失的继承键从 parsed options 补齐，只合并非枚举键。
 */
const INHERITABLE_KEYS = [
  'paths', 'baseUrl', 'typeRoots', 'types', 'lib', 'rootDirs',
  'allowImportingTsExtensions', 'useDefineForClassFields', 'esModuleInterop',
  'allowSyntheticDefaultImports', 'allowJs', 'checkJs', 'skipLibCheck', 'strict',
  'experimentalDecorators', 'emitDecoratorMetadata', 'verbatimModuleSyntax',
  'isolatedModules', 'resolveJsonModule', 'jsxImportSource', 'allowUmdGlobalAccess',
] as const

export function rawOptionsWithInherited(ctx: TsConfigContext): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...ctx.rawOptions }
  for (const key of INHERITABLE_KEYS) {
    if (merged[key] === undefined && ctx.compilerOptions[key] !== undefined) {
      merged[key] = ctx.compilerOptions[key]
    }
  }
  return merged
}

/** 从编译器 stdout 解析出错文件集合（file(line,col): error TSxxxx；相对路径按 root 归一） */
export function parseErrorFiles(stdout: string, root: string): Set<string> {
  const out = new Set<string>()
  for (const line of stdout.split('\n')) {
    const m = line.match(/^([^)(]+)\((\d+),(\d+)\): error TS/)
    if (m) out.add(path.resolve(root, m[1]!.trim()))
  }
  return out
}

/**
 * 解析 compilerOptions.types 条目为具体 .d.ts 文件（相对路径/包子路径），并从
 * baseCo 中移除 types。解析失败的条目移除并记录诊断。
 */
export function resolveTypesEntries(root: string, baseCo: Record<string, unknown>, diagnostics: string[]): string[] {
  const raw = baseCo.types
  if (raw === undefined) return []
  baseCo.types = []
  if (!Array.isArray(raw)) return []
  const req = createRequire(path.join(root, 'package.json'))
  const out: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0) continue
    const direct = [
      path.resolve(root, `${entry}.d.ts`),
      path.resolve(root, entry, 'index.d.ts'),
      path.resolve(root, 'node_modules', `${entry}.d.ts`),
      path.resolve(root, 'node_modules', entry, 'index.d.ts'),
      path.resolve(root, 'node_modules/@types', entry, 'index.d.ts'),
    ]
    let hit = direct.find((c) => fs.existsSync(c))
    if (!hit && !entry.startsWith('.') && !path.isAbsolute(entry)) {
      try {
        const r = req.resolve(entry)
        for (const c of [r.replace(/\.js$/, '.d.ts'), `${r}.d.ts`, r]) {
          if (c.endsWith('.d.ts') && fs.existsSync(c)) {
            hit = c
            break
          }
        }
      } catch {
        /* 包形态解析失败 → 丢弃并记录 */
      }
    }
    if (hit) out.push(hit)
    else diagnostics.push(`compilerOptions.types 条目 "${entry}" 无法解析为类型文件，已从声明生成程序中排除（不影响应用构建）。`)
  }
  return out
}

/** 源码树里是否存在 .vue（有界扫描：src/ 优先，最多 2000 文件；找不到 src 扫根下一层） */
export function hasVueFilesUnderSources(root: string): boolean {
  const scan = (dir: string, budget: { left: number }): boolean => {
    if (budget.left <= 0) return false
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist') continue
      const p = path.join(dir, e.name)
      budget.left -= 1
      if (e.isFile() && e.name.endsWith('.vue')) return true
      if (e.isDirectory() && scan(p, budget)) return true
    }
    return false
  }
  const srcDir = path.join(root, 'src')
  return scan(fs.existsSync(srcDir) ? srcDir : root, { left: 2000 })
}

/** 工程文件公共目录（bundle 布局的 rootDir；避免只用 entries 时目录塌缩） */
export function commonDirOf(files: string[]): string {
  if (files.length === 0) return ''
  let dir = path.dirname(files[0]!)
  for (const f of files) {
    const rel = path.relative(dir, f)
    if (rel.startsWith('..')) {
      const parts = path.dirname(f).split(path.sep)
      const cur = dir.split(path.sep)
      let i = 0
      while (i < parts.length && i < cur.length && parts[i] === cur[i]) i++
      dir = parts.slice(0, i).join(path.sep) || path.sep
    }
  }
  return dir
}

/** 读取并解析工程 tsconfig（无 tsconfig 时合成最小默认——JS/JSDoc 暴露项场景） */
export function loadTsContext(
  root: string,
  ts: TsModule,
  diagnostics: string[],
  readFile = ts.sys.readFile,
  observedHost: Partial<import('typescript').ModuleResolutionHost> = {},
): TsConfigContext | null {
  const tsconfigFile = ts.findConfigFile(root, observedHost.fileExists ?? ts.sys.fileExists, 'tsconfig.json')
  if (!tsconfigFile) {
    const defaults = {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: false,
      allowJs: true,
      checkJs: false,
      esModuleInterop: true,
      skipLibCheck: true,
    }
    return {
      ts,
      rawOptions: defaults,
      ambientInputs: [],
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: false,
        allowJs: true,
        checkJs: false,
        esModuleInterop: true,
        skipLibCheck: true,
      },
      projectFiles: [],
      tsconfigFile: null,
    }
  }
  const raw = ts.readConfigFile(tsconfigFile, readFile)
  if (raw.error) {
    diagnostics.push(`tsconfig 解析失败（${tsconfigFile}）：${ts.flattenDiagnosticMessageText(raw.error.messageText, ' ')}`)
    return null
  }
  const parsed = ts.parseJsonConfigFileContent(
    raw.config,
    { ...ts.sys, ...observedHost, readFile, useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames },
    path.dirname(tsconfigFile),
    undefined,
    undefined,
    undefined,
    [{ extension: '.vue', isMixedContent: true, scriptKind: ts.ScriptKind.Deferred }],
  )
  const co: import('typescript').CompilerOptions = { ...parsed.options }
  if (typeof co.baseUrl === 'string' && !path.isAbsolute(co.baseUrl)) {
    co.baseUrl = path.resolve(path.dirname(tsconfigFile), co.baseUrl)
  }
  if (parsed.errors.length > 0) {
    const fatal = parsed.errors.filter((e) => e.category === ts.DiagnosticCategory.Error)
    if (fatal.length > 0) {
      diagnostics.push(
        `tsconfig 存在解析错误（${tsconfigFile}）：` +
          fatal
            .slice(0, 5)
            .map((e) => ts.flattenDiagnosticMessageText(e.messageText, ' '))
            .join('；'),
      )
      return null
    }
  }
  return {
    ts,
    compilerOptions: co,
    rawOptions: (raw.config.compilerOptions ?? {}) as Record<string, unknown>,
    projectFiles: parsed.fileNames.filter((f) => !f.endsWith('.d.ts')),
    ambientInputs: parsed.fileNames.filter((f) => f.endsWith('.d.ts') && !f.includes(`${path.sep}node_modules${path.sep}`)),
    tsconfigFile,
  }
}

/** 解析入口/依赖说明符到绝对源文件（paths alias / 相对 / node_modules 都走 TS 语义） */
export function makeResolver(
  ts: TsModule,
  co: Record<string, unknown>,
  readFile = ts.sys.readFile,
  observedHost: Partial<import('typescript').ModuleResolutionHost> = {},
  root = ts.sys.getCurrentDirectory(),
) {
  const cache = ts.createModuleResolutionCache(
    root,
    (file) => (ts.sys.useCaseSensitiveFileNames ? file : file.toLowerCase()),
    co as import('typescript').CompilerOptions,
  )
  return (spec: string, fromFile: string): { resolved: string; fromNodeModules: boolean } | null => {
    const exists = observedHost.fileExists ?? ts.sys.fileExists
    const host = {
      ...ts.sys,
      ...observedHost,
      readFile,
      fileExists: (file: string) => exists(file) || (file.endsWith('.vue.ts') && exists(file.slice(0, -3))),
    }
    const r = ts.resolveModuleName(spec, fromFile, co as never, host, cache)
    let resolved = r.resolvedModule?.resolvedFileName
    if (resolved?.endsWith('.vue.ts') && ts.sys.fileExists(resolved.slice(0, -3))) resolved = resolved.slice(0, -3)
    if (!resolved) return null
    return { resolved, fromNodeModules: resolved.includes(`${path.sep}node_modules${path.sep}`) }
  }
}
