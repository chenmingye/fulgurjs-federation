/**
 * F04 / F06: doctor 静态诊断增强与低误报回归测试。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runSourceDoctor } from '../src/doctor-source'

const dirs: string[] = []
function makeFixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-doctor-f04-'))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  return path.join(dir, 'fulgurjs.config.ts')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('F04 & F06: doctor-source 迁移风险诊断与低误报校验', () => {
  it('命中旧微前端全局变量、parent.postMessage、getContext 实例回调、index.html 非 module 脚本、Worker 相对路径及双入口分叉', async () => {
    const configPath = makeFixture({
      'fulgurjs.config.ts': `export default { name: 'legacy-remote', exposes: { './bridge': './src/bridge.ts' } }\n`,
      'vite.config.ts': `import { federation } from '@fulgurjs/federation'\nexport default { plugins: [federation({})] }\n`,
      'index.html': `<!doctype html><html><body><script src="/legacy-global.js"></script><script type="module" src="/src/main.ts"></script></body></html>\n`,
      'src/main.ts': `import { createApp } from 'vue'\ncreateApp({}).mount('#app')\n`,
      'src/bridge.ts': `
        import { defineBridgeApp, provideAppContext } from '@fulgurjs/federation/vue'
        export default defineBridgeApp(() => {
          const r = (window as any).mainRouter
          window.parent.postMessage({ type: 'close' }, '*')
          provideAppContext({ onClose: () => {}, user: { name: 'a' } })
          const w = new Worker('/workers/calc.js')
          return { r, w } as any
        })
      `,
    })
    const report = await runSourceDoctor(configPath)
    const symptoms = report.checks.map((c) => c.symptom)
    expect(symptoms.some((s) => s.includes('旧微前端/宿主全局变量'))).toBe(true)
    expect(symptoms.some((s) => s.includes('parent/top 发送 postMessage'))).toBe(true)
    expect(symptoms.some((s) => s.includes('getContext / provideAppContext 中传入弹窗或实例级回调'))).toBe(true)
    expect(symptoms.some((s) => s.includes('非 module 脚本'))).toBe(true)
    expect(symptoms.some((s) => s.includes('相对或根路径字符串创建 Worker'))).toBe(true)
    expect(symptoms.some((s) => s.includes('未复用 defineApplication 统一装配'))).toBe(true)
  })

  it('规范接入（defineApplication + appProps 回调 + new URL Worker + 合法 getContext）零误报', async () => {
    const configPath = makeFixture({
      'fulgurjs.config.ts': `export default { name: 'clean-remote', exposes: { './bridge': './src/app.ts' } }\n`,
      'vite.config.ts': `import { federation } from '@fulgurjs/federation'\nexport default { plugins: [federation({})] }\n`,
      'index.html': `<!doctype html><html><body><script type="module" src="/src/main.ts"></script></body></html>\n`,
      'src/main.ts': `import app from './app'\napp.start('#app')\n`,
      'src/app.ts': `
        import { defineApplication, provideAppContext } from '@fulgurjs/federation/vue'
        export default defineApplication((props: { onClose?: () => void }) => {
          provideAppContext({ user: { name: 'u' }, getToken: () => 't' })
          const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
          props.onClose?.()
          return { w } as any
        })
      `,
    })
    const report = await runSourceDoctor(configPath)
    const symptoms = report.checks.map((c) => c.symptom)
    expect(symptoms.some((s) => s.includes('旧微前端/宿主全局变量'))).toBe(false)
    expect(symptoms.some((s) => s.includes('parent/top 发送 postMessage'))).toBe(false)
    expect(symptoms.some((s) => s.includes('getContext / provideAppContext 中传入弹窗或实例级回调'))).toBe(false)
    expect(symptoms.some((s) => s.includes('非 module 脚本'))).toBe(false)
    expect(symptoms.some((s) => s.includes('相对或根路径字符串创建 Worker'))).toBe(false)
    expect(symptoms.some((s) => s.includes('未复用 defineApplication 统一装配'))).toBe(false)
  })
})
