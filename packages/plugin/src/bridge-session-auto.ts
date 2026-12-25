/**
 * @author Jason.chen
 * Vue 桥接的自动登录代次。调用方只提供响应式的业务身份，生成、恢复、换号和登出由插件管理。
 *
 * 底层代次计算与存储镜像由框架无关核心 bridge-session-auto-core 统一维护；
 * 本文件仅负责 Vue effectScope/watch 生命周期绑定，使离开远程页后登出也能清理上下文。
 */
import { effectScope, ref, shallowRef, watch, type Ref, type ShallowRef } from 'vue'
import { evaluateAutomaticSession, type BridgeSessionIdentity } from './bridge-session-auto-core'

export type { BridgeSessionIdentity }
interface AutomaticSession { sessionKey: Ref<string | null>; error: ShallowRef<unknown> }
const sessions = /*#__PURE__*/ new WeakMap<() => BridgeSessionIdentity, Map<string, AutomaticSession>>()

/** 内部使用；不增加公共导入入口，不要求应用新建 session.ts。 */
export function createAutomaticBridgeSession(getIdentity: () => BridgeSessionIdentity, namespace: string): AutomaticSession {
  const key = `${namespace}:auto`
  const cached = sessions.get(getIdentity)?.get(key)
  if (cached) return cached
  const sessionKey = ref<string | null>(null)
  const error = shallowRef<unknown>()
  const state = { sessionKey, error }
  const entries = sessions.get(getIdentity) ?? new Map<string, AutomaticSession>()
  entries.set(key, state)
  sessions.set(getIdentity, entries)
  effectScope(true).run(() => watch(
    () => evaluateAutomaticSession(getIdentity, namespace),
    (result) => {
      error.value = result.error
      sessionKey.value = result.sessionKey
    },
    { immediate: true, flush: 'sync' },
  ))
  return state
}
