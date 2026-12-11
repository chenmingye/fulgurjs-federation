/**
 * Node + Vite 最低支持组合自动化冒烟脚本。
 *
 * 验证在指定 Node 与 VITE_VERSION 下，从正式形态 tarball（非 link:）安装 @fulgurjs/federation：
 * 1. 创建独立的 remote 与 host 工程，安装本轮打包的 .tgz 与 vite@${VITE_VERSION}；
 * 2. remote 执行一次真实 vite build，确认产出 fulgurjs-remoteEntry.js 与 fulgurjs-manifest.json；
 * 3. 同时启动 remote 与 host 的 Vite dev server；
 * 4. 使用 Playwright Chromium 打开 host 页面，真实从 remote 加载暴露模块并校验页面渲染结果。
 *
 * 用法：
 *   VITE_VERSION=5.1.8 SKIP_PLUGIN_BUILD=1 node e2e/scripts/node-vite-compat-smoke.mjs
 */
import { execSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(SCRIPT_DIR, '../..')
const PLUGIN_DIR = path.join(REPO, 'packages/plugin')
const VITE_VERSION = process.env.VITE_VERSION || '6.4.3'
const NODE_MAJOR = Number(process.versions.node.split('.')[0])

const require = createRequire(import.meta.url)

function findChromiumBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean)
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  // 查找 Playwright 已缓存的 headless shell / chrome
  const cacheDirs = [
    path.join(os.homedir(), 'Library/Caches/ms-playwright'),
    path.join(os.homedir(), '.cache/ms-playwright'),
  ]
  for (const dir of cacheDirs) {
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith('chromium')) continue
      for (const rel of [
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-linux/chrome',
        'chrome-linux64/chrome',
      ]) {
        const p = path.join(dir, entry, rel)
        if (fs.existsSync(p)) return p
      }
    }
  }
  return null
}

async function verifyInBrowser(hostUrl, expectedText) {
  const pwEntry = path.join(REPO, 'e2e/node_modules/@playwright/test')
  if (NODE_MAJOR >= 20 && fs.existsSync(pwEntry)) {
    const { chromium } = require(pwEntry)
    const browser = await chromium.launch({ headless: true })
    try {
      const page = await browser.newPage()
      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(String(e)))
      await page.goto(hostUrl, { waitUntil: 'domcontentloaded' })
      await page.waitForFunction(
        (expected) => document.getElementById('result')?.textContent === expected,
        expectedText,
        { timeout: 15_000 },
      )
      const text = await page.locator('#result').textContent()
      if (pageErrors.length > 0) fail(`pageerror: ${pageErrors.join('; ')}`)
      return text
    } finally {
      await browser.close()
    }
  }
  // Node 18 或未安装 e2e/Playwright 时，直接调用本地 Chrome/Chromium --dump-dom 验证真实浏览器执行远程模块
  const chromeBin = findChromiumBinary()
  if (!chromeBin) fail('未找到可用的 Chrome/Chromium 可执行文件')
  const res = spawnSync(
    chromeBin,
    ['--headless', '--disable-gpu', '--no-sandbox', '--virtual-time-budget=8000', '--dump-dom', hostUrl],
    { encoding: 'utf8', timeout: 30_000 },
  )
  if (res.status !== 0) fail(`headless chromium failed: ${res.stderr}`)
  if (!res.stdout.includes(expectedText)) {
    fail(`browser DOM missing expected remote output "${expectedText}"; got: ${res.stdout.slice(0, 500)}`)
  }
  return expectedText
}

const log = (msg) => console.log(`[node-vite-compat ${process.version} / vite@${VITE_VERSION}] ${msg}`)
const fail = (msg) => {
  console.error(`[node-vite-compat ${process.version} / vite@${VITE_VERSION}] FAIL: ${msg}`)
  process.exit(1)
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

async function waitForHttp(url, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2500) })
      if (res.ok) return res
    } catch {
      /* waiting */
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`timeout waiting for ${url}`)
}

if (!process.env.SKIP_PLUGIN_BUILD) {
  log('building plugin...')
  execSync('npm run build', { cwd: PLUGIN_DIR, stdio: 'inherit' })
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fulgurjs-node-vite-compat.'))
const packDir = path.join(tmp, 'pack')
const remoteDir = path.join(tmp, 'remote')
const hostDir = path.join(tmp, 'host')
fs.mkdirSync(packDir)
fs.mkdirSync(path.join(remoteDir, 'src'), { recursive: true })
fs.mkdirSync(path.join(hostDir, 'src'), { recursive: true })

let remoteProc
let hostProc

try {
  execSync(`npm pack --pack-destination "${packDir}"`, { cwd: PLUGIN_DIR, stdio: 'pipe' })
  const tgz = fs.readdirSync(packDir).find((f) => f.endsWith('.tgz'))
  if (!tgz) fail('npm pack did not emit a tarball')
  const tarballPath = path.join(packDir, tgz)
  log(`packed ${tgz}`)

  const remotePort = await getFreePort()
  const hostPort = await getFreePort()

  // 1. 准备 remote 与 host 工程
  fs.writeFileSync(
    path.join(remoteDir, 'package.json'),
    JSON.stringify({ name: 'compat-remote', private: true, type: 'module' }, null, 2),
  )
  fs.writeFileSync(
    path.join(hostDir, 'package.json'),
    JSON.stringify({ name: 'compat-host', private: true, type: 'module' }, null, 2),
  )

  const npmEnv = { ...process.env, npm_config_yes: 'true' }
  log('installing formal tarball + target vite in remote & host...')
  execSync(`npm install "${tarballPath}" "vite@${VITE_VERSION}" --no-audit --no-fund`, {
    cwd: remoteDir,
    stdio: 'pipe',
    env: npmEnv,
  })
  execSync(`npm install "${tarballPath}" "vite@${VITE_VERSION}" --no-audit --no-fund`, {
    cwd: hostDir,
    stdio: 'pipe',
    env: npmEnv,
  })

  const actualVite = JSON.parse(fs.readFileSync(path.join(remoteDir, 'node_modules/vite/package.json'), 'utf8')).version
  const actualPlugin = JSON.parse(
    fs.readFileSync(path.join(remoteDir, 'node_modules/@fulgurjs/federation/package.json'), 'utf8'),
  ).version
  log(`installed @fulgurjs/federation@${actualPlugin} + vite@${actualVite}`)

  // 2. 写入 remote 源码
  const expectedToken = `GREETING-FROM-REMOTE-VITE-${actualVite}`
  fs.writeFileSync(
    path.join(remoteDir, 'index.html'),
    '<!doctype html><html><body><div id="app">remote</div><script type="module" src="/src/main.js"></script></body></html>',
  )
  fs.writeFileSync(path.join(remoteDir, 'src/main.js'), 'export const ok = true\n')
  fs.writeFileSync(
    path.join(remoteDir, 'src/greeting.js'),
    `export function greet(name) { return '${expectedToken}:' + name }\n`,
  )
  fs.writeFileSync(
    path.join(remoteDir, 'vite.config.mjs'),
    `import { defineConfig } from 'vite'
import federation from '@fulgurjs/federation'

export default defineConfig({
  plugins: [
    federation({
      name: 'compat-remote',
      exposes: { './Greeting': './src/greeting.js' },
      dts: false,
    }),
  ],
  build: { target: 'es2022' },
})
`,
  )

  // 3. 写入 host 源码
  fs.writeFileSync(
    path.join(hostDir, 'index.html'),
    '<!doctype html><html><body><div id="result">loading</div><script type="module" src="/src/main.js"></script></body></html>',
  )
  fs.writeFileSync(
    path.join(hostDir, 'src/main.js'),
    `import { loadRemote } from '@fulgurjs/federation/runtime'
;(async () => {
  try {
    const mod = await loadRemote('compat-remote/Greeting')
    document.getElementById('result').textContent = mod.greet('host')
  } catch (err) {
    document.getElementById('result').textContent = 'ERR:' + String(err?.message || err)
  }
})()
`,
  )
  fs.writeFileSync(
    path.join(hostDir, 'vite.config.mjs'),
    `import { defineConfig } from 'vite'
import federation from '@fulgurjs/federation'

export default defineConfig({
  plugins: [
    federation({
      name: 'compat-host',
      remotes: {
        'compat-remote': {
          dev: 'http://127.0.0.1:${remotePort}',
          prod: '/compat-remote',
        },
      },
      dts: false,
    }),
  ],
  build: { target: 'es2022' },
})
`,
  )

  // 4. remote 生产构建验证
  const remoteViteBin = path.join(remoteDir, 'node_modules/.bin/vite')
  const buildRes = spawnSync(remoteViteBin, ['build'], { cwd: remoteDir, encoding: 'utf8' })
  if (buildRes.status !== 0) {
    console.error(buildRes.stdout)
    console.error(buildRes.stderr)
    fail(`remote vite build failed`)
  }
  for (const f of ['fulgurjs-remoteEntry.js', 'fulgurjs-manifest.json']) {
    if (!fs.existsSync(path.join(remoteDir, 'dist', f))) fail(`missing dist/${f}`)
  }
  log('remote vite build OK')

  // 5. 启动 remote 与 host dev server
  const hostViteBin = path.join(hostDir, 'node_modules/.bin/vite')
  remoteProc = spawn(remoteViteBin, ['--host', '127.0.0.1', '--port', String(remotePort), '--strictPort'], {
    cwd: remoteDir,
    stdio: 'ignore',
  })
  hostProc = spawn(hostViteBin, ['--host', '127.0.0.1', '--port', String(hostPort), '--strictPort'], {
    cwd: hostDir,
    stdio: 'ignore',
  })

  await waitForHttp(`http://127.0.0.1:${remotePort}/@fulgurjs-entry.js`)
  await waitForHttp(`http://127.0.0.1:${hostPort}/`)
  log(`dev servers ready (remote=${remotePort}, host=${hostPort})`)

  // 6. 浏览器端真实加载远程模块
  const text = await verifyInBrowser(`http://127.0.0.1:${hostPort}/`, `${expectedToken}:host`)
  log(`browser remote module loaded OK: "${text}"`)

  log(`PASS (node=${process.version}, vite=${actualVite}, plugin=${actualPlugin})`)
} finally {
  if (remoteProc) remoteProc.kill('SIGTERM')
  if (hostProc) hostProc.kill('SIGTERM')
  fs.rmSync(tmp, { recursive: true, force: true })
}
