#!/usr/bin/env node
/**
 * 跨平台（macOS / Linux）dev E2E 服务编排器：
 * - 使用 detached: true 为每个 fixture 创建独立进程组，无需 Linux 专属 setsid；
 * - 端口冲突、子进程提前退出、就绪超时、SIGINT/SIGTERM 均自动终止全部子进程组，不留孤儿进程；
 * - 失败时输出各 fixture 日志尾部，并准确传播退出码。
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const isWin = process.platform === 'win32'
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const logDir = process.env.FULGURJS_CI_LOG_DIR || path.join(os.tmpdir(), 'fulgurjs-ci-dev')

const DEFAULT_APPS = [
  { name: 'remote-a', port: 5101 },
  { name: 'remote-b', port: 5102 },
  { name: 'remote-auto', port: 5111 },
  { name: 'host-auto', port: 5110 },
  { name: 'host-vue', port: 5100 },
  { name: 'remote-react', port: 5103 },
  { name: 'host-react', port: 5104 },
  { name: 'host-bridge-vue', port: 5105 },
  { name: 'host-bridge-react', port: 5106 },
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function killProcessGroup(pid, signal) {
  if (!pid || pid <= 0) return
  if (isWin) {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    process.kill(-pid, signal)
  } catch (e) {
    if (e && e.code !== 'ESRCH') {
      try { process.kill(pid, signal) } catch {}
    }
  }
}

function isAlive(pid) {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function cleanupChildren(children, exitCode) {
  if (exitCode !== 0) {
    try {
      for (const file of fs.readdirSync(logDir).filter((f) => f.endsWith('.log')).sort()) {
        const full = path.join(logDir, file)
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/)
        console.error(`--- ${full} ---`)
        console.error(lines.slice(-60).join('\n'))
      }
    } catch {}
  }
  for (const child of children) killProcessGroup(child.pid, 'SIGTERM')
  const deadline = Date.now() + 2500
  while (Date.now() < deadline && children.some((c) => isAlive(c.pid))) {
    await sleep(100)
  }
  for (const child of children) {
    if (isAlive(child.pid)) killProcessGroup(child.pid, 'SIGKILL')
  }
}

async function waitForUrl(url, child, name, timeoutSec = 90) {
  for (let attempt = 1; attempt <= timeoutSec; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`fixture 已提前退出：${name} (exit=${child.exitCode}, signal=${child.signalCode})`)
    }
    try {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 2000)
      const res = await fetch(url, { signal: ac.signal })
      clearTimeout(timer)
      if (res.ok) return
    } catch {}
    await sleep(1000)
  }
  throw new Error(`fixture 未就绪：${url}`)
}

function runForeground(cmd, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: rootDir, env, stdio: 'inherit', shell: isWin && cmd === 'pnpm' })
    p.on('error', reject)
    p.on('close', (code, signal) => {
      if (signal) resolve(signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)
      else resolve(code ?? 1)
    })
  })
}

async function assertPortFree(port, name) {
  for (const host of ['127.0.0.1', '::1']) {
    await new Promise((resolve, reject) => {
      const srv = net.createServer()
      srv.once('error', (err) => {
        if (err && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')) resolve()
        else reject(new Error(`端口冲突：fixture ${name} 所需端口 ${port} (${host}) 已被占用`))
      })
      srv.listen(port, host, () => srv.close(() => resolve()))
    })
  }
}

async function main() {
  fs.mkdirSync(logDir, { recursive: true })
  const appsFilter = process.env.FULGURJS_CI_APPS
    ? new Set(process.env.FULGURJS_CI_APPS.split(',').map((s) => s.trim()).filter(Boolean))
    : null
  const apps = appsFilter ? DEFAULT_APPS.filter((a) => appsFilter.has(a.name)) : DEFAULT_APPS
  for (const app of apps) await assertPortFree(app.port, app.name)

  const children = []
  let cleaned = false
  const finish = async (code) => {
    if (cleaned) return
    cleaned = true
    await cleanupChildren(children, code)
    process.exit(code)
  }

  process.on('SIGINT', () => { void finish(130) })
  process.on('SIGTERM', () => { void finish(143) })

  try {
    for (const app of apps) {
      const logPath = path.join(logDir, `${app.name}.log`)
      const logFd = fs.openSync(logPath, 'w')
      const child = spawn(
        'pnpm',
        ['--dir', `fixtures/${app.name}`, 'exec', 'vite', '--port', String(app.port), '--strictPort'],
        { cwd: rootDir, detached: !isWin, shell: isWin, stdio: ['ignore', logFd, logFd] },
      )
      fs.closeSync(logFd)
      children.push(child)
    }

    const readyTimeout = Number(process.env.FULGURJS_CI_READY_TIMEOUT || 90)
    await Promise.all(apps.map((app, idx) => {
      const suffix = app.name.startsWith('remote-') ? '/@fulgurjs-manifest.json' : ''
      const url = `http://localhost:${app.port}${suffix}`
      return waitForUrl(url, children[idx], app.name, readyTimeout)
    }))

    if (process.env.FULGURJS_CI_SKIP_WARM !== '1') {
      const warmCode = await runForeground('node', ['e2e/scripts/warm-dev.mjs'])
      if (warmCode !== 0) {
        await finish(warmCode)
        return
      }
    }

    const extraArgs = process.argv.slice(2)
    let exitCode
    if (process.env.FULGURJS_CI_TEST_CMD) {
      exitCode = await runForeground('bash', ['-c', process.env.FULGURJS_CI_TEST_CMD], {
        ...process.env,
        SKIP_DEV_SERVERS: '1',
      })
    } else {
      const pwArgs = extraArgs.length > 0
        ? ['--dir', 'e2e', 'exec', 'playwright', 'test', ...extraArgs]
        : [
            '--dir', 'e2e', 'exec', 'playwright', 'test',
            '--project=dev', '--project=fault', '--project=react-dev', '--project=react-fault',
            '--project=bridge-dev', '--project=bridge-fault', '--project=bridge-react-dev',
            '--project=bridge-router-dev', '--project=bridge-router-react-dev', '--project=dev-inspect',
            '--global-timeout=600000',
          ]
      exitCode = await runForeground('pnpm', pwArgs, { ...process.env, SKIP_DEV_SERVERS: '1' })
    }
    await finish(exitCode)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    await finish(1)
  }
}

void main()
