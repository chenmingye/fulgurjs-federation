/**
 * 远程声明产物收集与说明符重写（内部模块，由 dts-generate.ts 调用）：
 * - collectEmitted：收集 emit 目录内属于静态闭包的 .d.ts；
 * - emitJsonDeclarations：用提供方 TS checker 为公开 JSON 依赖产出结构类型声明；
 * - rewriteSpecifiers：AST 级改写 import/export/import()/reference 路径并登记 externals。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { TsModule } from './dts-config'

/** 收集 emit 产物 → { 绝对源文件 → 声明文本 }（.vue → .vue.d.ts；.ts/.tsx → .d.ts）。 */
export function collectEmitted(
  ts: TsModule,
  outDir: string,
  rootDir: string,
  out: Map<string, string>,
  closure: Set<string>,
): void {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const p = path.join(dir, d.name)
      return d.isDirectory() ? walk(p) : [p]
    })
  if (!fs.existsSync(outDir)) return
  for (const file of walk(outDir)) {
    if (!file.endsWith('.d.ts')) continue
    const rel = path.relative(outDir, file)
    const srcRel = rel.endsWith('.vue.d.ts') ? rel.replace(/\.d\.ts$/, '') : rel.replace(/\.d\.ts$/, '.ts')
    let srcAbs = path.join(rootDir, srcRel)
    if (!out.has(srcAbs) && !fs.existsSync(srcAbs)) {
      for (const ext of ['.tsx', '.jsx', '.mts', '.cts', '.js']) {
        const candidate = path.join(rootDir, rel.replace(/\.d\.ts$/, ext))
        if (fs.existsSync(candidate)) {
          srcAbs = candidate
          break
        }
      }
    }
    if (!closure.has(srcAbs)) continue
    out.set(srcAbs, fs.readFileSync(file, 'utf8'))
  }
  void ts
}

/** 为公开闭包内引用的 JSON 文件生成结构类型声明（不复制运行时字面量值）。 */
export function emitJsonDeclarations(ts: TsModule, closure: Set<string>, emitted: Map<string, string>): void {
  const jsonFiles = [...closure].filter((file) => file.endsWith('.json'))
  if (!jsonFiles.length) return
  const jsonProgram = ts.createProgram(jsonFiles, {
    resolveJsonModule: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    types: [],
    skipLibCheck: true,
  })
  const checker = jsonProgram.getTypeChecker()
  for (const file of jsonFiles) {
    const source = jsonProgram.getSourceFile(file)
    const first = source?.statements[0]
    if (!first || !ts.isExpressionStatement(first)) continue
    const type = checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(first.expression))
    const shape = checker.typeToString(type, first, ts.TypeFormatFlags.NoTruncation)
    emitted.set(file, `declare const value: ${shape};\nexport default value;\n`)
  }
}

/**
 * 说明符重写（AST 级）：import/export/import() 中——
 * - 相对或 paths alias 且解析到闭包内源文件 → bundle 内相对路径（去 .d.ts 后缀）；
 * - 裸包名（vue/react/…）→ 保留并登记 externals；
 * - 相对说明符解析失败 → 诊断（闭包不完整）。
 */
export function rewriteSpecifiers(
  ts: TsModule,
  text: string,
  srcAbs: string,
  srcToRel: Map<string, string>,
  resolver: (spec: string, from: string) => { resolved: string; fromNodeModules: boolean } | null,
  externals: Set<string>,
  root: string,
  diagnostics: string[],
  onDependency: (declaration: string) => void,
): string | null {
  const declRel = srcToRel.get(srcAbs)!
  let failed = false
  const fail = (spec: string): null => {
    failed = true
    diagnostics.push(
      `声明依赖不完整：${path.relative(root, srcAbs)} 的导入 "${spec}" 无法解析到工程内文件。` +
        '请检查 tsconfig paths/include 是否覆盖该依赖。',
    )
    return null
  }
  const resolveTarget = (spec: string): string | null => {
    if (!spec.startsWith('.')) {
      const r = resolver(spec, srcAbs)
      if (!r || r.fromNodeModules) return null // 外部包
      let resolved = r.resolved
      if (resolved.endsWith('.d.ts')) {
        const candidates = [
          resolved.replace(/\.d\.ts$/, '.ts'),
          resolved.replace(/\.d\.ts$/, '.tsx'),
          resolved.replace(/\.d\.ts$/, '.vue'),
        ]
        resolved = candidates.find((c) => srcToRel.has(c)) ?? resolved
      }
      const target = srcToRel.get(resolved)
      if (!target) return fail(spec)
      onDependency(target)
      return target
    }
    const r = resolver(spec, srcAbs)
    if (!r || r.fromNodeModules) return fail(spec)
    let resolved = r.resolved
    if (resolved.endsWith('.d.ts')) {
      const candidates = [
        resolved.replace(/\.d\.ts$/, '.ts'),
        resolved.replace(/\.d\.ts$/, '.tsx'),
        resolved.replace(/\.d\.ts$/, '.vue'),
      ]
      resolved = candidates.find((c) => srcToRel.has(c)) ?? resolved
    }
    const target = srcToRel.get(resolved)
    if (!target) return fail(spec)
    onDependency(target)
    return target
  }
  const rewriteTo = (targetRel: string): string => {
    const fromDir = path.posix.dirname(declRel)
    const toNoExt = targetRel.replace(/\.d\.ts$/, '')
    let rel = path.posix.relative(fromDir, toNoExt)
    if (!rel.startsWith('.')) rel = `./${rel}`
    return rel
  }

  const sfile = ts.createSourceFile(declRel, text, ts.ScriptTarget.Latest, true)
  const referenceEdits: Array<{ start: number; end: number; text: string }> = []
  for (const ref of sfile.referencedFiles) {
    const spec = ref.fileName.startsWith('.') ? ref.fileName : `./${ref.fileName}`
    const target = resolveTarget(spec)
    if (!target) return fail(spec)
    referenceEdits.push({ start: ref.pos, end: ref.end, text: rewriteTo(target) + '.d.ts' })
  }
  for (const ref of sfile.typeReferenceDirectives) {
    const spec = ref.fileName
    externals.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!)
  }
  let out = ''
  let pos = 0
  const emitRange = (node: { getStart(s: unknown): number; getEnd(): number }, replacement?: string): void => {
    const s = sfile as unknown as import('typescript').SourceFile
    if (pos < node.getStart(s)) out += text.slice(pos, node.getStart(s))
    if (replacement !== undefined) out += replacement
    pos = node.getEnd()
  }
  for (const stmt of sfile.statements) {
    const specNode: import('typescript').StringLiteral | null =
      (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier
        : ts.isImportEqualsDeclaration(stmt) &&
            ts.isExternalModuleReference(stmt.moduleReference) &&
            ts.isStringLiteral(stmt.moduleReference.expression)
          ? stmt.moduleReference.expression
          : null
    if (specNode) {
      const spec = specNode.text
      if (
        ts.isImportDeclaration(stmt) &&
        !stmt.importClause &&
        /\.(?:css|less|scss|sass|styl|stylus)(?:[?#].*)?$/.test(spec)
      ) {
        emitRange(stmt, '')
        continue
      }
      const targetRel = resolveTarget(spec)
      if (targetRel) {
        emitRange(specNode, JSON.stringify(rewriteTo(targetRel)))
        out += text.slice(pos, stmt.getEnd())
        pos = stmt.getEnd()
      } else if (spec.startsWith('.')) {
        return fail(spec)
      } else {
        externals.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!)
        if (pos < stmt.getEnd()) {
          out += text.slice(pos, stmt.getEnd())
          pos = stmt.getEnd()
        }
      }
      continue
    }
    if (pos < stmt.getEnd()) {
      if (pos < stmt.getStart(sfile)) out += text.slice(pos, stmt.getStart(sfile))
      out += text.slice(stmt.getStart(sfile), stmt.getEnd())
      pos = stmt.getEnd()
    }
  }
  out += text.slice(pos)

  const rewrittenFile = ts.createSourceFile(declRel, out, ts.ScriptTarget.Latest, true)
  const edits: Array<{ start: number; end: number; text: string }> = []
  const visit = (node: import('typescript').Node): void => {
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      const literal = node.argument.literal
      const spec = literal.text
      const viaResolver = spec.startsWith('.') ? null : resolver(spec, srcAbs)
      const isAlias = viaResolver !== null && !viaResolver.fromNodeModules
      if (!spec.startsWith('.') && !isAlias) {
        const segments = spec.split('/')
        externals.add(spec.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]!)
      } else {
        const targetRel = resolveTarget(spec)
        if (targetRel) {
          edits.push({
            start: literal.getStart(rewrittenFile),
            end: literal.end,
            text: JSON.stringify(rewriteTo(targetRel)),
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(rewrittenFile)
  if (failed) return null
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  for (const edit of referenceEdits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return out
}
