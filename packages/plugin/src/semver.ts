/**
 * 紧凑版 semver 实现（浏览器运行时与 Node 构建端共用同一份，保证协商结果一致）。
 * 支持 npm 主流语法：精确版本、部分版本(1.2)、x/* 通配、^、~、比较器(>=,>,<=,<,=)、
 * 连字符范围(1.2.3 - 2.3.4)、||(组合)、prerelease。URL/git 形式的 requiredVersion 视为接受任意版本。
 */
export interface SemVer {
  major: number
  minor: number
  patch: number
  pre: string[]
}

const VERSION_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-((?:[0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/

/** 解析具体版本号；解析失败返回 null */
export function parseVersion(input: string): SemVer | null {
  const m = VERSION_RE.exec(String(input).trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    pre: m[4] ? m[4].split('.') : [],
  }
}

function preCompare(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  // 无 prerelease 的版本更高
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d
    } else if (xn !== yn) {
      // 数字标识符低于字母标识符
      return xn ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function compareSemVer(va: SemVer, vb: SemVer): number {
  return va.major - vb.major || va.minor - vb.minor || va.patch - vb.patch || preCompare(va.pre, vb.pre)
}

/** 完整版本比较：a>b 返回 1，a<b 返回 -1，相等返回 0 */
export function compareVersions(a: string, b: string): number {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va || !vb) return a < b ? -1 : a > b ? 1 : 0
  return compareSemVer(va, vb)
}

interface Comparator {
  op: '>=' | '>' | '<' | '<=' | '='
  ver: SemVer
}

const mkVer = (major: number, minor = 0, patch = 0): SemVer => ({ major, minor, patch, pre: [] })

const ANY_RANGE = /^[a-z]+[+:-]/i // git+ssh:, url: 等形式

/** 版本是否满足 semver range；无法识别的 range 视为满足任意版本 */
export function satisfies(version: string, range: string | false | undefined | null): boolean {
  if (range === false || range == null || range === '') return true
  const rangeStr = String(range).trim()
  if (!rangeStr || rangeStr === '*' || rangeStr === 'latest' || ANY_RANGE.test(rangeStr)) return true
  return rangeStr.split('||').some((part) => satisfiesSet(version, part.trim()))
}

function satisfiesSet(version: string, set: string): boolean {
  if (!set || set === '*') return !parseVersion(version)?.pre.length
  // 连字符范围
  const hyphen = set.split(/\s+-\s+/)
  if (hyphen.length === 2) {
    return satisfies(version, `>=${hyphen[0].trim()}`) && satisfies(version, `<=${hyphen[1].trim()}`)
  }
  const v = parseVersion(version)
  if (!v) return false
  const comps = parseComparators(set)
  if (comps === null) return true // 无法解析的语法，放行（与 webpack 对未知 requiredVersion 的宽容策略一致）
  for (const c of comps) {
    if (!testComparator(v, c)) return false
  }
  // prerelease 默认不匹配任何 range，除非 range 中存在同主版本号的 prerelease
  if (v.pre.length > 0 && !comps.some((c) => c.ver.pre.length > 0)) {
    const tupleMatch = comps.some(
      (c) => c.ver.major === v.major && c.ver.minor === v.minor && c.ver.patch === v.patch,
    )
    if (!tupleMatch) return false
  }
  return true
}

function parseComparators(set: string): Comparator[] | null {
  const comps: Comparator[] = []
  const tokens = set.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  for (const token of tokens) {
    const m = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(token)
    if (!m) return null
    const c = buildComparator(m[1], m[2])
    if (c === null) return null
    comps.push(...c)
  }
  return comps
}

function buildComparator(op: string | undefined, raw: string): Comparator[] | null {
  const parsed = parseLoose(raw)
  if (!parsed) return null
  const { ver, partial } = parsed
  const nextMinor = () => mkVer(ver.major, ver.minor + 1)
  const nextMajor = () => mkVer(ver.major + 1)
  switch (op) {
    case '^': {
      const upper = ver.major > 0 ? nextMajor() : ver.minor > 0 ? mkVer(0, ver.minor + 1) : mkVer(0, 0, ver.patch + 1)
      return [{ op: '>=', ver }, { op: '<', ver: upper }]
    }
    case '~':
      return [{ op: '>=', ver }, { op: '<', ver: partial >= 2 ? nextMinor() : nextMajor() }]
    case '>=':
    case '<=':
      return [{ op, ver }]
    case '>':
      if (partial === 1) return [{ op: '>=', ver: nextMajor() }]
      if (partial === 2) return [{ op: '>=', ver: nextMinor() }]
      return [{ op: '>', ver }]
    case '<':
      if (partial === 1) return [{ op: '<', ver: mkVer(ver.major) }]
      if (partial === 2) return [{ op: '<', ver: mkVer(ver.major, ver.minor) }]
      return [{ op: '<', ver }]
    case '=':
    case undefined:
      if (partial === 1) return [{ op: '>=', ver }, { op: '<', ver: nextMajor() }]
      if (partial === 2) return [{ op: '>=', ver }, { op: '<', ver: nextMinor() }]
      return [{ op: '=', ver }]
    default:
      return null
  }
}

/** 解析可能带 x/* 的版本；返回 partial 表示给出了几段数字（1/2/3） */
function parseLoose(raw: string): { ver: SemVer; partial: number } | null {
  const cleaned = raw.replace(/^v/, '').trim()
  if (!cleaned || cleaned === '*' || cleaned === 'x' || cleaned === 'X') {
    return { ver: mkVer(0), partial: 0 }
  }
  const parts = cleaned.split('.')
  const nums: number[] = []
  let partial = 0
  for (const p of parts.slice(0, 3)) {
    if (/^\d+$/.test(p)) {
      nums.push(Number(p))
      partial++
    } else break
  }
  const rest = cleaned.split('-')
  const pre = rest.length > 1 ? rest.slice(1).join('-').split('+')[0].split('.') : []
  if (partial === 0 && pre.length === 0) return { ver: mkVer(0), partial: 0 }
  return {
    ver: { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre },
    partial,
  }
}

function testComparator(v: SemVer, c: Comparator): boolean {
  const cmp = compareSemVer(v, c.ver)
  const ok = c.op === '>=' ? cmp >= 0 : c.op === '>' ? cmp > 0 : c.op === '<' ? cmp < 0 : c.op === '<=' ? cmp <= 0 : cmp === 0
  // 带 prerelease 的比较器要求目标也有 prerelease（npm 语义简化）
  if (c.ver.pre.length > 0 && v.pre.length === 0 && (c.op === '>' || c.op === '<')) return false
  return ok
}
