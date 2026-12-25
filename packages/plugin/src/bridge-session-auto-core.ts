/**
 * @author Jason.chen
 * 桥接自动登录代次（框架无关核心）：Vue 与 React 宿主共用同一份页面镜像与 sessionStorage 命名空间。
 *
 * 约定：
 * - 不观察 token：同一用户的 token 轮换不应重挂；
 * - 身份只能是非敏感业务标识（string/number），null=已退出，undefined=身份初始化中；
 * - 同页多个远程（含 Vue/React 混排宿主）共用同一命名空间记录；存储不可用时回退页面内存镜像；
 * - 登出只清理当前命名空间对应的 AppContext，避免误伤同页其他认证域。
 */
import { clearAppContext } from './context'

export type BridgeSessionIdentity = string | number | null | undefined

export interface AutomaticSessionRecord {
  identity: string
  sessionKey: string
}

export interface AutomaticSessionEvaluation {
  sessionKey: string | null
  error: unknown
}

const PAGE_RECORDS = /*#__PURE__*/ Symbol.for('@fulgurjs/federation/automatic-sessions')

function records(): Map<string, AutomaticSessionRecord> {
  const page = globalThis as typeof globalThis & { [key: symbol]: Map<string, AutomaticSessionRecord> | undefined }
  return (page[PAGE_RECORDS] ??= new Map())
}

export function normalizeBridgeSessionIdentity(value: BridgeSessionIdentity): string | null | undefined {
  if (value === null || value === undefined) return value
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    (typeof value === 'number' && !Number.isFinite(value)) ||
    !String(value).trim()
  ) {
    throw new TypeError(
      'session 必须同步返回非空用户标识（string/number）、null（已退出）或 undefined（身份初始化中）；不要返回 token、对象或 Promise。',
    )
  }
  return String(value)
}

function readRecord(key: string): AutomaticSessionRecord | undefined {
  const memory = records().get(key)
  if (memory) return memory
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (
      saved &&
      typeof saved === 'object' &&
      'identity' in saved &&
      'sessionKey' in saved &&
      typeof saved.identity === 'string' &&
      typeof saved.sessionKey === 'string' &&
      saved.sessionKey
    ) {
      const record = { identity: saved.identity, sessionKey: saved.sessionKey }
      records().set(key, record)
      return record
    }
  } catch {
    /* 隐私模式或损坏缓存不阻断登录；接下来创建新代次。 */
  }
  return undefined
}

function saveRecord(key: string, record: AutomaticSessionRecord | undefined): void {
  if (record) records().set(key, record)
  else records().delete(key)
  try {
    if (record) sessionStorage.setItem(key, JSON.stringify(record))
    else sessionStorage.removeItem(key)
  } catch {
    /* 内存镜像仍保证同页多个远程一致。 */
  }
}

function clearOwnedContext(record: AutomaticSessionRecord | undefined): void {
  // 不清其他认证命名空间的上下文；clearAppContext 同时取消旧 onSession 任务。
  const context = (globalThis as { __FULGURJS_APP_CONFIG__?: { sessionKey?: string } }).__FULGURJS_APP_CONFIG__
  if (record && context?.sessionKey === record.sessionKey) clearAppContext()
}

/** 同步求值自动会话：根据当前业务身份复用、轮换或清理代次（无框架依赖，StrictMode 多次求值幂等）。 */
export function evaluateAutomaticSession(
  getIdentity: () => BridgeSessionIdentity,
  namespace: string,
): AutomaticSessionEvaluation {
  const key = `${namespace}:auto`
  const saved = readRecord(key)
  let identity: string | null | undefined
  let error: unknown
  try {
    identity = normalizeBridgeSessionIdentity(getIdentity())
  } catch (cause) {
    error = cause ?? new Error('session getter 抛出了空错误值。')
  }
  if (error !== undefined || identity === undefined) {
    // 尚未恢复用户资料或 getter 异常时不挂载，也不抹掉刷新前保存的合法身份记录。
    clearOwnedContext(saved)
    return { sessionKey: null, error }
  }
  if (identity === null) {
    saveRecord(key, undefined)
    clearOwnedContext(saved)
    return { sessionKey: null, error: undefined }
  }
  const record =
    saved?.identity === identity
      ? saved
      : {
          identity,
          sessionKey: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        }
  if (record !== saved) saveRecord(key, record)
  return { sessionKey: record.sessionKey, error: undefined }
}
