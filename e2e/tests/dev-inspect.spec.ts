/**
 * P0 / P1 防白屏、诊断面板、报错卡片交互、自动会话与激活态任务守卫真实浏览器 E2E（GAP-01 ~ GAP-06）。
 *
 * 复用现有 dev fixtures（5100 host-vue / 5101 remote-a / 5103 remote-react /
 * 5105 host-bridge-vue / 5106 host-bridge-react），零新增常驻服务进程。
 */
import { expect, test } from '@playwright/test'

const HOST_VUE = 'http://localhost:5100'
const REMOTE_A = 'http://localhost:5101'
const BRIDGE_VUE = 'http://localhost:5105'
const BRIDGE_REACT = 'http://localhost:5106'

test.describe('GAP-01：开发态 5 类白屏判断 + display:none 防误报（真实 Chromium）', () => {
  test('白屏 #1（idle > 1.5s）与去重：登出停在 idle 仅告警 1 次且 __FULGURJS_DIAGNOSE__ 标注待命', async ({ page }) => {
    const warns: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'warning') warns.push(m.text())
    })
    await page.goto(`${BRIDGE_VUE}/?multi=0`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')

    await page.click('[data-testid="act-logout"]')
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'idle')

    // 等待超过 idle 1.5s 阈值 + 额外 2 个轮询周期，核实告警出现且仅 1 次（不刷屏）
    await page.waitForTimeout(3800)
    const idleWarns = warns.filter((w) => w.includes('[fulgurjs 白屏哨兵]') && w.includes('idle'))
    expect(idleWarns).toHaveLength(1)

    const diag = await page.evaluate(() => (window as any).__FULGURJS_DIAGNOSE__?.({ silent: true }))
    expect(diag.bridges[0].status).toBe('idle')
    expect(diag.bridges[0].suspectWhiteScreen).toContain('idle')
  })

  test('白屏 #2（pending > 2.5s）：延迟远程加载触发 pending 哨兵仅 1 次，放行后自动恢复 ready', async ({ page }) => {
    const warns: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'warning') warns.push(m.text())
    })
    let releaseBridge!: () => void
    const gate = new Promise<void>((r) => { releaseBridge = r })
    let held = 0
    await page.route(/5103\/(@fulgurjs-entry\.js|src\/bridge\.tsx)/, async (route) => {
      const resp = await route.fetch()
      if (held++ === 0) await gate
      await route.fulfill({ response: resp })
    })
    await page.goto(`${BRIDGE_VUE}/?multi=0`, { waitUntil: 'domcontentloaded' })
    await expect.poll(
      () => warns.filter((w) => w.includes('[fulgurjs 白屏哨兵]') && w.includes('pending')).length,
      { timeout: 8000 },
    ).toBe(1)

    // 再等 2 个轮询周期，验证去重（仍只告警 1 次）
    await page.waitForTimeout(2200)
    const pendingWarns = warns.filter((w) => w.includes('[fulgurjs 白屏哨兵]') && w.includes('pending'))
    expect(pendingWarns).toHaveLength(1)

    const diag = await page.evaluate(() => (window as any).__FULGURJS_DIAGNOSE__?.({ silent: true }))
    expect(diag.bridges[0].status).toBe('pending')
    expect(diag.bridges[0].suspectWhiteScreen).toContain('pending')

    releaseBridge()
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'ready', { timeout: 15000 })
  })

  test('白屏 #3（0px 高度塌陷）与防误报对照（display:none 隐藏 Tab 零告警）', async ({ page }) => {
    const warns: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'warning') warns.push(m.text())
    })
    await page.goto(`${BRIDGE_VUE}/?multi=0&hidden-tab=1`, { waitUntil: 'networkidle' })
    const visibleRoot = page.locator('[data-fulgurjs-bridge-root]').first()
    await expect(visibleRoot).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')

    // 压扁可见容器高度至 0px，同时保留 display:none 的第二个容器
    await page.evaluate(() => {
      const el = document.querySelector('[data-fulgurjs-bridge-root]') as HTMLElement
      el.style.height = '0px'
      el.style.overflow = 'hidden'
    })
    await page.waitForTimeout(3200)

    const zeroWarns = warns.filter((w) => w.includes('[fulgurjs 白屏哨兵]') && w.includes('高度为 0px'))
    expect(zeroWarns).toHaveLength(1)

    const diag = await page.evaluate(() => (window as any).__FULGURJS_DIAGNOSE__?.({ silent: true }))
    expect(diag.bridges).toHaveLength(2)
    expect(diag.bridges[0].height).toBe(0)
    expect(diag.bridges[0].suspectWhiteScreen).toContain('高度塌陷')
    // 第二个容器处于 display:none，绝不误报
    expect(diag.bridges[1].suspectWhiteScreen).toBeNull()
  })

  test('白屏 #4（ready 空容器）与白屏 #5（Vue 子应用路由未匹配 matched 为空）真实跨端口触发', async ({ page }) => {
    const warns: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'warning') warns.push(m.text())
    })
    // host-bridge-react (5106) 承载 remote-a/bridge-routed (5101)，该子应用无通配符 404 路由
    await page.goto(`${BRIDGE_REACT}/approval/no-such-child-404?routed=1`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root="remote-a/bridge-routed"]')).toHaveAttribute(
      'data-fulgurjs-bridge-status',
      'ready',
      { timeout: 15000 },
    )
    // 等待哨兵检测空容器（> 1s）
    await page.waitForTimeout(2500)

    const route404Warns = warns.filter((w) => w.includes('[fulgurjs 白屏提示]') && w.includes('未匹配到任何路由记录'))
    const emptyWarns = warns.filter((w) => w.includes('[fulgurjs 白屏哨兵]') && w.includes('没有任何可见内容'))
    expect(route404Warns.length).toBeGreaterThanOrEqual(1)
    expect(emptyWarns).toHaveLength(1)

    const diag = await page.evaluate(() => (window as any).__FULGURJS_DIAGNOSE__?.({ silent: true }))
    expect(diag.bridges[0].suspectWhiteScreen).toContain('容器为空')
  })
})

test.describe('GAP-02：开发态诊断面板 /@fulgurjs-inspect 与 window.open 运行态联动', () => {
  test('宿主与远程直访 /@fulgurjs-inspect 零控制台错误，实时探测远程在线并支持 JSON 接口', async ({ page }) => {
    const errors: string[] = []
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    page.on('pageerror', (e) => errors.push(e.message))

    for (const target of [`${HOST_VUE}/@fulgurjs-inspect`, `${BRIDGE_VUE}/@fulgurjs-inspect`, `${REMOTE_A}/@fulgurjs-inspect`]) {
      await page.goto(target, { waitUntil: 'networkidle' })
      await expect(page.locator('h1')).toContainText('Fulgurjs 联邦诊断面板')
    }
    expect(errors).toEqual([])

    const res = await page.request.get(`${BRIDGE_VUE}/@fulgurjs-inspect?format=json`)
    expect(res.ok()).toBe(true)
    const data = await res.json()
    expect(data.app.name).toBe('host-bridge-vue')
    expect(data.probes.some((p: any) => p.name === 'remote-react' && p.ok === true && p.status === 200)).toBe(true)
  })

  test('主页面 window.open("/@fulgurjs-inspect") 自动联动读取主页面桥接容器状态', async ({ page, context }) => {
    await page.goto(`${BRIDGE_VUE}/?multi=0`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')

    const [popup] = await Promise.all([
      context.waitForEvent('page'),
      page.evaluate(() => {
        window.open('/@fulgurjs-inspect', '_blank')
      }),
    ])
    await popup.waitForLoadState('networkidle')
    await expect(popup.locator('#runtime-box')).toContainText('remote-react/bridge')
    await expect(popup.locator('#runtime-box')).toContainText('ready')
    await expect(popup.locator('#runtime-box')).toContainText('正常')
    await popup.close()
  })
})

test.describe('GAP-03 & GAP-06：折叠错误卡片、Vue renderErrorComponent: true、跨端 MFU-034 与 __FULGURJS_INFO__.errors', () => {
  test('默认错误卡片采用白话摘要 + 默认折叠 <details>，点击 summary 展开完整技术详情', async ({ page }) => {
    await page.goto(`${BRIDGE_VUE}/?spec=broken`, { waitUntil: 'networkidle' })
    const card = page.locator('[data-fulgurjs-error="MFU-015"]')
    await expect(card).toBeVisible()
    await expect(card).toContainText('子应用入口未导出合法的桥接契约')

    const details = card.locator('details')
    expect(await details.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false)
    await card.locator('details > summary').click()
    expect(await details.evaluate((el: HTMLDetailsElement) => el.open)).toBe(true)
    await expect(details).toContainText('defineBridgeApp')
  })

  test('Vue remoteComponent({ renderErrorComponent: true }) 渲染 MFU-020 卡片并支持点击重试恢复', async ({ page }) => {
    await page.goto(`${HOST_VUE}/#/render-error`, { waitUntil: 'networkidle' })
    const card = page.locator('[data-fulgurjs-error="MFU-020"]')
    await expect(card).toBeVisible({ timeout: 15000 })
    await expect(card).toContainText('远程组件渲染出错（错误码 MFU-020）')
    await expect(card).toContainText('远程模块已加载成功，但组件内部执行报错导致无法渲染')

    const details = card.locator('details')
    expect(await details.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false)
    await card.locator('details > summary').click()
    expect(await details.evaluate((el: HTMLDetailsElement) => el.open)).toBe(true)
    await expect(details).toContainText('E2E_BROKEN_RENDER')

    // 放行恢复条件后点击卡片「重试加载」，真实重挂并恢复页面内容
    await page.click('[data-testid="fix-render"]')
    await card.locator('[data-fulgurjs-retry]').click()
    await expect(page.getByTestId('broken-render-ok')).toHaveText('render-recovered', { timeout: 15000 })
    await expect(page.locator('[data-fulgurjs-error]')).toHaveCount(0)
  })

  test('跨端口宿主未传 routing：React 宿主 (5106) 挂载 Vue 路由子应用 (5101) 原样显示 MFU-034 而非 MFU-016', async ({ page }) => {
    await page.goto(`${BRIDGE_REACT}/?spec=routed`, { waitUntil: 'networkidle' })
    const card = page.locator('[data-fulgurjs-error="MFU-034"]')
    await expect(card).toBeVisible({ timeout: 15000 })
    await expect(card).toContainText('桥接应用加载失败（错误码 MFU-034）')
    await expect(card).toContainText('子应用要求路由同步，但宿主桥接组件未传入 routing 属性')
  })

  test('GAP-06：真实加载失败后 window.__FULGURJS_INFO__.errors 记录脱敏错误摘要', async ({ page }) => {
    await page.goto(`${HOST_VUE}/#/error`, { waitUntil: 'networkidle' })
    await page.click('[data-testid="load-missing"]')
    await expect(page.getByTestId('error-box')).toContainText('MFU-006')

    // 再触发一次带敏感 query 的远程加载失败，校验脱敏
    await page.evaluate(async () => {
      const rt = (window as any).__FULGURJS_RUNTIME__
      rt.registerRemote({
        name: 'redact-err-probe',
        entry: 'http://127.0.0.1:1/entry.js?token=TOP_SECRET_123',
        retries: 0,
        timeout: 1200,
      })
      try {
        await rt.loadRemote('redact-err-probe/Mod')
      } catch {
        /* 预期失败 */
      }
    })

    const errors = await page.evaluate(() => (window as any).__FULGURJS_INFO__?.errors ?? [])
    expect(errors.some((e: any) => e.code === 'MFU-006')).toBe(true)
    const mfu001 = errors.find((e: any) => e.remote === 'redact-err-probe')
    expect(mfu001).toBeTruthy()
    expect(mfu001.code).toBe('MFU-001')
    expect(String(mfu001.message)).not.toContain('TOP_SECRET_123')
  })
})

test.describe('GAP-04：Vue 与 React 宿主自动会话（session + sessionStorageKey）真实浏览器 E2E', () => {
  test('Vue 宿主自动会话：挂载 → 刷新保留同代次 → 换号 bob 重挂 → 登出卸载并清空上下文', async ({ page }) => {
    await page.goto(`${BRIDGE_VUE}/?auto-session=1`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')
    const firstKey = await page.evaluate(() => (globalThis as any).__FULGURJS_APP_CONFIG__?.sessionKey)
    expect(typeof firstKey).toBe('string')
    expect(firstKey.length).toBeGreaterThan(0)

    // 刷新页面：同身份 alice 复用 sessionStorage 中的同一代次
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')
    const afterReloadKey = await page.evaluate(() => (globalThis as any).__FULGURJS_APP_CONFIG__?.sessionKey)
    expect(afterReloadKey).toBe(firstKey)

    // 换号 bob：生成新代次并重新挂载
    await page.click('[data-testid="auto-user-bob"]')
    await expect(page.locator('[data-testid="bridge-react-props"]')).toContainText('auto-bob', { timeout: 15000 })
    const bobKey = await page.evaluate(() => (globalThis as any).__FULGURJS_APP_CONFIG__?.sessionKey)
    expect(bobKey).not.toBe(firstKey)

    // 登出：立即卸载回 idle，且清空上下文
    await page.click('[data-testid="auto-user-logout"]')
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'idle')
    expect(await page.evaluate(() => (globalThis as any).__FULGURJS_APP_CONFIG__)).toBeUndefined()
  })

  test('React 宿主自动会话：挂载 → 刷新保留同代次 → 换号 bob 重挂 → 登出卸载并清空上下文', async ({ page }) => {
    await page.goto(`${BRIDGE_REACT}/?auto-session=1`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')
    const firstKey = await page.evaluate(() => (globalThis as any).__FULGURJS_APP_CONFIG__?.sessionKey)
    expect(typeof firstKey).toBe('string')
    expect(firstKey.length).toBeGreaterThan(0)

    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')
    const afterReloadKey = await page.evaluate(() => (globalThis as any).__FULGURJS_APP_CONFIG__?.sessionKey)
    expect(afterReloadKey).toBe(firstKey)

    await page.click('[data-testid="auto-user-bob"]')
    await expect(page.locator('[data-testid="bridge-vue-props"]')).toContainText('auto-bob', { timeout: 15000 })
    const bobKey = await page.evaluate(() => (globalThis as any).__FULGURJS_APP_CONFIG__?.sessionKey)
    expect(bobKey).not.toBe(firstKey)

    await page.click('[data-testid="auto-user-logout"]')
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'idle')
    expect(await page.evaluate(() => (globalThis as any).__FULGURJS_APP_CONFIG__)).toBeUndefined()
  })
})

test.describe('GAP-05：激活态（active）与异步任务守卫（capture / createScope A→B→A）真实浏览器 E2E', () => {
  test('失活拦截 capture 迟到写回；createScope A→B→A 使旧代次永久失效；正常激活态正常写回', async ({ page }) => {
    await page.goto(`${BRIDGE_VUE}/?multi=0&activation=1`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root]')).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')

    // 1) 启动 450ms capture 任务后立刻失活（active=false）→ 迟到结果不得写回
    await page.click('[data-testid="start-captured-task"]')
    await expect(page.getByTestId('bridge-task-result')).toHaveText('captured:pending')
    await page.click('[data-testid="act-toggle-active"]')
    await expect(page.getByTestId('act-toggle-active')).toHaveText('active:false')
    await page.waitForTimeout(700)
    await expect(page.getByTestId('bridge-task-result')).toHaveText('captured:pending')

    // 2) 重新激活并验证 onActiveChange 已记录 false,true，且正常 capture 任务可顺利提交
    await page.click('[data-testid="act-toggle-active"]')
    await expect(page.getByTestId('act-toggle-active')).toHaveText('active:true')
    await expect(page.getByTestId('bridge-active-log')).toHaveText('false,true')
    await page.click('[data-testid="start-captured-task"]')
    await expect(page.getByTestId('bridge-task-result')).toHaveText('captured:committed', { timeout: 5000 })

    // 3) 启动 450ms scope 任务后立刻触发 A→B→A 切回同 key → 旧代次仍必须被拦截，不得写回
    await page.click('[data-testid="start-scoped-task"]')
    await expect(page.getByTestId('bridge-task-result')).toHaveText('scoped:pending')
    await page.click('[data-testid="scope-aba"]')
    await page.waitForTimeout(700)
    await expect(page.getByTestId('bridge-task-result')).toHaveText('scoped:pending')
  })
})

test.describe('补齐剩余能力真实浏览器 E2E（Vue×Vue 路由、MFU-016 封锁、动态重注册、defineApplication、MFU-019、30 轮稳定性）', () => {
  test('同框架（Vue 宿主 5105 × Vue 子应用 5101）双向 URL 同步：深链+query+hash、子路由跳转、后退与守卫取消', async ({ page }) => {
    await page.goto(`${BRIDGE_VUE}/approval/detail/42?routed=1&child=vue&tab=vue#sec1`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root="remote-a/bridge-routed"]')).toHaveAttribute(
      'data-fulgurjs-bridge-status',
      'ready',
      { timeout: 15000 },
    )
    await expect(page.getByTestId('routed-vue-page')).toContainText('vue-routed:/detail/42?routed=1&child=vue&tab=vue#sec1')
    expect(await page.evaluate(() => location.pathname + location.search + location.hash)).toBe(
      '/approval/detail/42?routed=1&child=vue&tab=vue#sec1',
    )

    // 子应用内路由跳转到 /list → 宿主浏览器 URL 同步更新
    await page.click('[data-testid="routed-vue-link-home"]')
    await expect(page.getByTestId('routed-vue-page')).toHaveText('vue-routed:/list')
    await expect.poll(() => page.evaluate(() => location.pathname)).toBe('/approval/list')

    // 子应用内尝试进入受宿主路由守卫拒绝的 /secret → URL 不跳转、仍留在 /list
    await page.click('[data-testid="routed-vue-link-secret"]')
    await page.waitForTimeout(300)
    await expect(page.getByTestId('routed-vue-page')).toHaveText('vue-routed:/list')
    expect(await page.evaluate(() => location.pathname)).toBe('/approval/list')

    // 浏览器原生后退 → 回到详情深链并保留 query 与 hash
    await page.goBack()
    await expect(page.getByTestId('routed-vue-page')).toContainText('vue-routed:/detail/42?routed=1&child=vue&tab=vue#sec1')

    // 宿主切回首页 → Vue 子应用干净卸载
    await page.click('[data-testid="routed-menu-home"]')
    await expect(page.locator('[data-fulgurjs-bridge-root="remote-a/bridge-routed"]')).toHaveCount(0)
  })

  test('卸载失败容器持久封锁（MFU-016）：unmount 抛错后隐藏重试按钮且换号/重登均不得复活旧容器', async ({ page }) => {
    await page.goto(`${BRIDGE_VUE}/?multi=0&spec=unmount-fail`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root="remote-a/bridge-unmount-fail"]')).toHaveAttribute(
      'data-fulgurjs-bridge-status',
      'ready',
      { timeout: 15000 },
    )
    await expect(page.getByTestId('unmount-fail-mounted')).toHaveAttribute('data-mounts', '1')

    // 触发登出卸载 → unmount 抛错 → 进入 MFU-016 封锁态（只有「刷新页面重试」，禁止「重试加载」）
    await page.click('[data-testid="act-logout"]')
    const card = page.locator('[data-fulgurjs-error="MFU-016"]')
    await expect(card).toBeVisible({ timeout: 10000 })
    await expect(card).toContainText('刷新页面重试')
    await expect(card.locator('[data-fulgurjs-retry]')).toHaveCount(0)
    await expect(card.locator('[data-fulgurjs-reload]')).toBeVisible()

    // 即使再点击重登 A 或切换 B，被封锁的容器也绝不能再次调用 mount（data-mounts 恒停在 1，状态保持 error）
    await page.click('[data-testid="act-relogin-a"]')
    await page.waitForTimeout(400)
    await expect(card).toBeVisible()
    await expect(page.locator('[data-fulgurjs-bridge-root="remote-a/bridge-unmount-fail"]')).toHaveAttribute(
      'data-fulgurjs-bridge-status',
      'error',
    )
    await expect(page.getByTestId('unmount-fail-mounted')).toHaveAttribute('data-mounts', '1')
    await page.click('[data-testid="act-switch-b"]')
    await page.waitForTimeout(400)
    await expect(card).toBeVisible()
    await expect(page.getByTestId('unmount-fail-mounted')).toHaveAttribute('data-mounts', '1')
  })

  test('同名远程动态重注册（registerRemote）：同一远程名切到新地址后代次隔离，返回新目标导出而非旧缓存', async ({ page }) => {
    await page.goto(`${HOST_VUE}/#/`, { waitUntil: 'networkidle' })
    const res = await page.evaluate(async () => {
      const rt = (window as any).__FULGURJS_RUNTIME__
      // remote-react 声明了 onSession，提前提供合法会话代次以满足 MFU-013 契约
      ;(globalThis as any).__FULGURJS_APP_CONFIG__ = { sessionKey: 'e2e-dyn-switch', user: { name: 'tester' } }
      // 首次指向 remote-a (5101)
      rt.registerRemote({ name: 'dyn-switch', promise: async () => 'http://localhost:5101/@fulgurjs-entry.js' })
      const modA = await rt.loadRemote('dyn-switch/utils')
      const fromA = modA.default('v1')

      // 同名重注册切到 remote-react (5103)，验证旧容器与旧模块缓存彻底失效
      rt.registerRemote({ name: 'dyn-switch', promise: async () => 'http://localhost:5103/@fulgurjs-entry.js' })
      const modB = await rt.loadRemote('dyn-switch/utils')
      const fromB = typeof modB.formatMoney === 'function' ? modB.formatMoney(12.5) : null
      const staleDefault = typeof modB.default

      return { fromA, fromB, staleDefault }
    })
    expect(res.fromA).toBe('Hello from remote-a, v1!')
    expect(res.fromB).toBe('¥12.50')
    expect(res.staleDefault).toBe('undefined')
  })

  test('统一启动工厂 defineApplication：同一份装配在独立打开与桥接嵌入两种模式下均正常运行', async ({ page }) => {
    // 1) 独立启动模式（直接访问 remote-a 5101）
    await page.goto(`${REMOTE_A}/?standalone-app=1`, { waitUntil: 'networkidle' })
    await expect(page.getByTestId('unified-mode')).toHaveText('mode:standalone', { timeout: 15000 })
    await expect(page.getByTestId('unified-origin')).toHaveText('origin:standalone')
    await page.click('[data-testid="unified-counter"]')
    await expect(page.getByTestId('unified-counter')).toHaveText('count:1')

    // 2) 桥接嵌入模式（Vue 宿主 5105 经 createVueBridgeApp 挂载同一份 app-unified）
    await page.goto(`${BRIDGE_VUE}/?multi=0&spec=vue-unified`, { waitUntil: 'networkidle' })
    await expect(page.locator('[data-fulgurjs-bridge-root="remote-a/app-unified"]')).toHaveAttribute(
      'data-fulgurjs-bridge-status',
      'ready',
      { timeout: 15000 },
    )
    await expect(page.getByTestId('unified-mode')).toHaveText('mode:bridge')
    await expect(page.getByTestId('unified-origin')).toHaveText('origin:host-bridge-vue')
    await page.click('[data-testid="unified-counter"]')
    await expect(page.getByTestId('unified-counter')).toHaveText('count:1')

    // 登出后桥接实例干净卸载
    await page.click('[data-testid="act-logout"]')
    await expect(page.locator('[data-fulgurjs-bridge-root="remote-a/app-unified"]')).toHaveAttribute(
      'data-fulgurjs-bridge-status',
      'idle',
    )
    await expect(page.getByTestId('unified-app-root')).toHaveCount(0)
  })

  test('Vue 运行时双实例检测（MFU-019）：host-vue (3.5) 经 remoteComponent 直渲染 remote-b (3.4) 真实触发 MFU-019', async ({ page }) => {
    await page.goto(`${HOST_VUE}/#/dual-vue-error`, { waitUntil: 'networkidle' })
    const card = page.locator('[data-fulgurjs-error="MFU-019"]')
    await expect(card).toBeVisible({ timeout: 15000 })
    await expect(card).toContainText('MFU-019')
    await expect(card).toContainText('不同的框架运行时实例')
  })

  test('高频反复挂载卸载稳定性：真实浏览器连续 30 轮登出/重登零报错、容器清空且 DOM 节点不泄漏', async ({ page }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    await page.goto(`${BRIDGE_VUE}/?multi=0`, { waitUntil: 'networkidle' })
    const root = page.locator('[data-fulgurjs-bridge-root]')
    await expect(root).toHaveAttribute('data-fulgurjs-bridge-status', 'ready', { timeout: 15000 })
    const baselineNodes = await page.evaluate(() => document.querySelectorAll('*').length)

    for (let i = 0; i < 30; i++) {
      await page.click('[data-testid="act-logout"]')
      await expect(root).toHaveAttribute('data-fulgurjs-bridge-status', 'idle')
      await page.click('[data-testid="act-relogin-a"]')
      await expect(root).toHaveAttribute('data-fulgurjs-bridge-status', 'ready')
    }

    await expect(page.getByTestId('host-ready-count')).toHaveText('ready-count:31')
    const afterNodes = await page.evaluate(() => document.querySelectorAll('*').length)
    expect(afterNodes - baselineNodes).toBeLessThanOrEqual(20)

    // 最后再登出一次，确认容器子节点彻底归零
    await page.click('[data-testid="act-logout"]')
    await expect(root).toHaveAttribute('data-fulgurjs-bridge-status', 'idle')
    const childCount = await root.evaluate((el) => el.childElementCount)
    expect(childCount).toBe(0)
    expect(pageErrors).toEqual([])
  })
})
