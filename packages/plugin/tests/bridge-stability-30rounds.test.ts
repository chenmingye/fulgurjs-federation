// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref } from 'vue'
import { clearAppContext, provideAppContext } from '../src/context'
import { defineBridgeApp } from '../src/bridge-app-vue'
import { createVueBridgeAppWithLoader } from '../src/bridge-host-vue'

const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('F03 / REG: 同 Document 连续 30 轮挂载/失活/重激活/换单/卸载稳定性', () => {
  beforeEach(() => {
    ;(globalThis as any).__FULGURJS_RUNTIME__ = {
      loadRemote: vi.fn(),
      clearSessionState: vi.fn(),
    }
    clearAppContext()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    clearAppContext()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('连续 30 轮不刷新页面，无回调泄漏、无监听器残留、无迟到结果越界', async () => {
    let activeMounts = 0
    let maxConcurrentMounts = 0
    let activeChangeEvents = 0
    let preDeactivateBlocked = 0
    let staleBlocked = 0
    let validCommitted = 0
    const closeCalls: number[] = []
    const preDeactivateResolvers: Array<() => void> = []
    const createPostReactivateTask: Array<() => () => void> = []

    const contract = defineBridgeApp<{ round: number; onClose: (round: number) => void }>(
      (props, ctx) => {
        activeMounts += 1
        maxConcurrentMounts = Math.max(maxConcurrentMounts, activeMounts)
        const unsub = ctx?.onActiveChange?.(() => {
          activeChangeEvents += 1
        })
        let currentKey = `round-${props.round}`
        // 失活前创建的前台任务：失活→重激活后必须永久失效
        const preGuard = ctx!.capture!(() => currentKey)
        preDeactivateResolvers.push(() => {
          if (preGuard()) {
            props.onClose(-props.round)
          } else {
            preDeactivateBlocked += 1
          }
        })
        // 重激活后创建的新前台任务：激活期内可提交，卸载后被拦截
        createPostReactivateTask.push(() => {
          const postGuard = ctx!.capture!(() => currentKey)
          return () => {
            if (postGuard()) {
              validCommitted += 1
              props.onClose(props.round)
            } else {
              staleBlocked += 1
            }
          }
        })

        const app = createApp({
          render: () => h('div', { 'data-round': String(props.round) }, `round-${props.round}`),
        })
        const origUnmount = app.unmount.bind(app)
        app.unmount = () => {
          unsub?.()
          activeMounts -= 1
          return origUnmount()
        }
        return app
      },
    )

    provideAppContext({ sessionKey: 'sess-stability-30', user: { id: 'u-30' } })
    const HostBridge = createVueBridgeAppWithLoader(async () => ({ default: contract }))<{
      round: number
      onClose: (round: number) => void
    }>('stability30/bridge')

    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)

    const mounted = ref(false)
    const active = ref(true)
    const round = ref(0)

    const HostRoot = defineComponent({
      setup() {
        return () =>
          mounted.value
            ? h(HostBridge, {
                key: `r-${round.value}`,
                sessionKey: 'sess-stability-30',
                active: active.value,
                appProps: {
                  round: round.value,
                  onClose: (r: number) => closeCalls.push(r),
                },
              })
            : h('div', { 'data-empty': 'true' })
      },
    })

    const hostApp = createApp(HostRoot)
    hostApp.mount(hostEl)

    const ROUNDS = 30
    const startMs = performance.now()
    for (let i = 1; i <= ROUNDS; i++) {
      round.value = i
      active.value = true
      mounted.value = true
      await flush(8)

      expect(hostEl.textContent).toContain(`round-${i}`)
      expect(activeMounts).toBe(1)

      // 失活 → 重激活
      active.value = false
      await flush(4)
      active.value = true
      await flush(4)

      // 失活前创建的旧守卫在重激活后必须永久失效（不得复活）
      preDeactivateResolvers.shift()!()

      // 重激活后创建的新守卫：奇数轮激活期内提交，偶数轮先卸载再触发迟到返回
      const triggerNew = createPostReactivateTask.shift()!()
      if (i % 2 === 1) {
        triggerNew()
        mounted.value = false
        await flush(4)
      } else {
        mounted.value = false
        await flush(4)
        triggerNew()
      }
      expect(activeMounts).toBe(0)
    }
    const elapsedMs = Math.round(performance.now() - startMs)

    expect(maxConcurrentMounts).toBe(1)
    expect(activeMounts).toBe(0)
    expect(activeChangeEvents).toBe(ROUNDS * 2)
    expect(preDeactivateBlocked).toBe(ROUNDS)
    expect(validCommitted).toBe(15)
    expect(staleBlocked).toBe(15)
    expect(closeCalls).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29])
    expect(hostEl.querySelectorAll('[data-round]').length).toBe(0)
    expect(elapsedMs).toBeLessThan(15000)

    hostApp.unmount()
  })
})
