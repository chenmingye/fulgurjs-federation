/**
 * 隔离类型编译子进程入口（构建打包为 dist/dts-vue-program-worker.cjs）：
 * - 直接运行：`node dist/dts-vue-program-worker.cjs <configFile> <inputFile>`（一次性 build / CLI）；
 * - 常驻会话：`node dist/dts-vue-program-worker.cjs --session`（dev 服务 IPC 串行复用，支持工具热变更检测与输出字节上限）。
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type * as TS from 'typescript'
import { runVueDeclarationProgram, type VueProgramReusableState } from './dts-vue-program'

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024
const TRUNCATED_NOTICE = '\n[fulgurjs] 编译输出超过上限已截断。'

interface SessionMessage {
  id: number
  mode?: 'program'
  script?: string
  args: string[]
}

const sameStat = (a: fs.Stats, b: fs.Stats): boolean =>
  a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.size === b.size

const workerSelfFile = typeof __filename === 'string' ? __filename : undefined

function snapshotRequireCache(): Map<string, fs.Stats> {
  const tools = new Map<string, fs.Stats>()
  for (const file of Object.keys(require.cache)) {
    if (workerSelfFile && path.resolve(file) === path.resolve(workerSelfFile)) continue
    try { tools.set(file, fs.statSync(file)) } catch { /* ignore */ }
  }
  return tools
}

function runSessionLoop(): void {
  const req = createRequire(path.join(process.cwd(), 'package.json'))
  const ts = req('typescript') as typeof TS
  try { req('vue-tsc') } catch { /* 实际生成路径负责报告工具缺失/加载错误 */ }
  const sysBackup = { ...ts.sys }
  const state: VueProgramReusableState = {}
  let tools = snapshotRequireCache()

  process.on('disconnect', () => process.exit(0))
  process.on('message', (message: SessionMessage) => {
    // require.cache 中的已加载代码不会因磁盘变化而热替换；必须换进程。
    for (const [file, before] of tools) {
      try { if (sameStat(before, fs.statSync(file))) continue } catch { /* changed/deleted */ }
      process.send?.({ id: message.id, restart: true })
      return
    }
    Object.assign(ts.sys, sysBackup)
    process.argv = [process.execPath, ...message.args]
    process.exitCode = undefined

    let stdout = ''
    let stderr = ''
    let error: string | undefined
    const output = { stdout: 0, stderr: 0 }
    const capped = (target: 'stdout' | 'stderr', text: string): string => {
      const length = output[target]
      if (length > MAX_CAPTURE_BYTES) return ''
      const bytes = Buffer.byteLength(text)
      output[target] += bytes
      if (length + bytes <= MAX_CAPTURE_BYTES) return text
      const room = Math.max(0, MAX_CAPTURE_BYTES - length)
      return new TextDecoder().decode(Buffer.from(text).subarray(0, room), { stream: true }) + TRUNCATED_NOTICE
    }

    const origStdout = process.stdout.write.bind(process.stdout)
    const origStderr = process.stderr.write.bind(process.stderr)
    const capture = (target: 'stdout' | 'stderr') =>
      ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((err?: Error | null) => void), callback?: (err?: Error | null) => void): boolean => {
        const text = typeof chunk === 'string'
          ? chunk
          : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8')
        if (target === 'stdout') stdout += capped('stdout', text)
        else stderr += capped('stderr', text)
        const done = typeof encoding === 'function' ? encoding : callback
        if (done) queueMicrotask(() => done())
        return true
      }) as typeof process.stdout.write

    process.stdout.write = capture('stdout')
    process.stderr.write = capture('stderr')
    try {
      if (message.mode === 'program') {
        runVueDeclarationProgram(message.args[0]!, message.args[1]!, {
          programState: state,
          moduleCache: require.cache,
          ignoreRuntimeFile: workerSelfFile,
        })
      } else if (typeof message.script === 'string') {
        // 隔离测试脚本模式（dts-vue-session 单测使用）
        const localReq = createRequire(path.join(process.cwd(), 'package.json'))
        new Function('require', '__fulgurjsProgramState', message.script)(localReq, state)
      }
    } catch (e) {
      error = e instanceof Error ? (e.stack || e.message) : String(e)
    } finally {
      process.stdout.write = origStdout
      process.stderr.write = origStderr
      Object.assign(ts.sys, sysBackup)
    }

    tools = snapshotRequireCache()
    const code = error ? 1 : Number(process.exitCode || 0)
    process.exitCode = undefined
    process.send?.({
      id: message.id,
      code,
      stdout,
      stderr: stderr + (error ? capped('stderr', '\n' + error) : ''),
      reusable: state.reusable !== false,
    })
  })
}

if (process.argv[2] === '--session') {
  runSessionLoop()
} else if (process.argv[2] && process.argv[3]) {
  runVueDeclarationProgram(process.argv[2], process.argv[3], {
    moduleCache: require.cache,
    ignoreRuntimeFile: workerSelfFile,
  })
}
