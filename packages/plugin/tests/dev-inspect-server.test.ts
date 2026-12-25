/**
 * 开发态 /@fulgurjs-inspect 诊断面板中间件与 dev/build 注入边界（Node 环境）。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { federation } from '../src/index'
import { normalizeOptions } from '../src/options'
import { genInitModule } from '../src/virtual'
import { DEV_INSPECT_VIRTUAL_ID } from '../src/dev-inspect'

const ROOT = path.resolve(process.cwd())

describe('开发态注入边界（零生产体积开销）', () => {
  it('genInitModule 仅在 serve 注入 virtual:fulgurjs-dev-inspect，build 零注入', () => {
    const opts = normalizeOptions(
      { name: 'host-app', remotes: { sub: { dev: 'http://127.0.0.1:5101/@fulgurjs-entry.js' } } },
      ROOT,
      'serve',
    )
    const devInit = genInitModule(opts, 'serve')
    const prodInit = genInitModule(opts, 'build')
    expect(devInit).toContain(`import "${DEV_INSPECT_VIRTUAL_ID}";`)
    expect(prodInit).not.toContain(DEV_INSPECT_VIRTUAL_ID)
  })
})

describe('/@fulgurjs-inspect 开发态诊断面板中间件', () => {
  it('支持纯宿主与远程直接访问 HTML 面板，并通过 ?format=json 实时探测远程连通性', async () => {
    const remoteServer = http.createServer((req, res) => {
      if (req.url === '/@fulgurjs-manifest.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            name: 'sub-app',
            exposes: [{ name: './App', file: '/src/App.vue' }],
          }),
        )
        return
      }
      res.statusCode = 404
      res.end('not found')
    })
    await new Promise<void>((resolve) => remoteServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = remoteServer.address() as { port: number }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-inspect-'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'host-inspect', private: true }))
      const plugins = federation({
        name: 'host-inspect',
        remotes: {
          onlineSub: { dev: `http://127.0.0.1:${addr.port}/@fulgurjs-entry.js` },
          offlineSub: { dev: 'http://127.0.0.1:1/@fulgurjs-entry.js' },
        },
        shared: {},
      })
      const pre = plugins[0] as any
      await pre.config({ root, base: '/portal/' }, { command: 'serve' })
      pre.configResolved({ base: '/portal/', plugins: [], logger: { warn: () => {} } })
      const middlewares: Array<(req: any, res: any, next: () => void) => void> = []
      pre.configureServer({
        middlewares: { use: (m: never) => middlewares.push(m as never) },
        httpServer: { once: () => {} },
        pluginContainer: { resolveId: async () => null },
      })
      expect(middlewares.length).toBeGreaterThanOrEqual(1)

      const dispatch = (url: string, method = 'GET') =>
        new Promise<{ statusCode: number; headers: Record<string, string>; body: string; ended: boolean }>((resolve) => {
          const headers: Record<string, string> = {}
          const res = {
            statusCode: 200,
            setHeader: (k: string, v: string) => {
              headers[k.toLowerCase()] = String(v)
            },
            end: (body = '') => resolve({ statusCode: res.statusCode, headers, body: String(body), ended: true }),
          }
          let idx = 0
          const step = () => {
            const mw = middlewares[idx++]
            if (!mw) {
              resolve({ statusCode: 404, headers, body: '', ended: false })
              return
            }
            mw({ url, method, headers: {} }, res, step)
          }
          step()
        })

      const htmlRes = await dispatch('/portal/@fulgurjs-inspect')
      expect(htmlRes.ended).toBe(true)
      expect(htmlRes.statusCode).toBe(200)
      expect(htmlRes.headers['content-type']).toContain('text/html')
      expect(htmlRes.body).toContain('Fulgurjs 联邦诊断面板')
      expect(htmlRes.body).toContain('host-inspect')
      expect(htmlRes.body).toContain('__FULGURJS_DIAGNOSE__()')

      const jsonRes = await dispatch('/portal/@fulgurjs-inspect?format=json')
      expect(jsonRes.ended).toBe(true)
      expect(jsonRes.statusCode).toBe(200)
      expect(jsonRes.headers['content-type']).toContain('application/json')
      const data = JSON.parse(jsonRes.body)
      expect(data.app.name).toBe('host-inspect')
      expect(data.app.role).toBe('host')
      expect(data.probes).toHaveLength(2)
      const online = data.probes.find((p: any) => p.name === 'onlineSub')
      const offline = data.probes.find((p: any) => p.name === 'offlineSub')
      expect(online).toMatchObject({ ok: true, status: 200, exposesCount: 1 })
      expect(offline.ok).toBe(false)
    } finally {
      warnSpy.mockRestore()
      remoteServer.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('当 Connect 中间件栈前面已有 SPA historyApiFallback（如 vite-plugin-html）时，/@fulgurjs-inspect 仍优先命中且自带空 favicon', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-inspect-spa-'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'jeecg-host', private: true }))
      const plugins = federation({
        name: 'jeecg-host',
        remotes: { bpm: { dev: 'http://127.0.0.1:38721/flowable' } },
        shared: {},
      })
      const pre = plugins[0] as any
      await pre.config({ root, base: '/main/' }, { command: 'serve' })
      pre.configResolved({ base: '/main/', plugins: [], logger: { warn: () => {} } })

      // 模拟靠前注册的 vite-plugin-html SPA 回退中间件：遇到 Accept: text/html 就直接返回主应用 index.html
      const stack: Array<{ route: string; handle: (req: any, res: any, next: () => void) => void }> = [
        {
          route: '',
          handle: (req, res, next) => {
            if (String(req.headers?.accept ?? '').includes('text/html')) {
              res.setHeader('Content-Type', 'text/html')
              res.end('<html><title>SPA Index</title></html>')
              return
            }
            next()
          },
        },
      ]
      pre.configureServer({
        middlewares: {
          stack,
          use: (handle: any) => stack.push({ route: '', handle }),
        },
        httpServer: { once: () => {} },
        pluginContainer: { resolveId: async () => null },
      })

      const hit = (url: string, headers: Record<string, string>) =>
        new Promise<{ body: string }>((resolve) => {
          const res = {
            statusCode: 200,
            setHeader: () => {},
            end: (body = '') => resolve({ body: String(body) }),
          }
          let idx = 0
          const step = () => {
            const layer = stack[idx++]
            if (!layer) return resolve({ body: '' })
            layer.handle({ url, originalUrl: url, method: 'GET', headers }, res, step)
          }
          step()
        })

      const res = await hit('/main/@fulgurjs-inspect', { accept: 'text/html,application/xhtml+xml' })
      expect(res.body).toContain('Fulgurjs 联邦诊断面板 · jeecg-host')
      expect(res.body).toContain('<link rel="icon" href="data:," />')
      expect(res.body).not.toContain('SPA Index')

      // 普通业务路由仍正常落回 SPA fallback
      const normalRes = await hit('/main/dashboard/analysis', { accept: 'text/html' })
      expect(normalRes.body).toContain('SPA Index')
    } finally {
      warnSpy.mockRestore()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
