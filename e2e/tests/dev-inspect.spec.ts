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
