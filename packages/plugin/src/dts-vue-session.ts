/**
 * 单个 dev 服务独占的类型编译进程（Vue 及纯 TS 合同生成共用隔离协议）。
 * 请求串行，现代 Vue 保留官方 Program 的内存状态；
 * 关闭/取消直接终止自有子进程，CLI/build 不使用本会话。
 * 子进程入口为独立打包的 dist/dts-vue-program-worker.cjs，不再通过 --eval 拼接字符串脚本。
 */
import { spawn, type ChildProcess, type ExecFileException } from 'node:child_process'
import { resolveVueProgramWorker } from './dts-vue-program'

export interface VueCompileResult { err: ExecFileException | null; stdout: string; stderr: string }
export interface VueCompileRequest {
  root: string
  /** 'program' 运行编译好的正式声明生成逻辑；否则运行自定义隔离脚本（测试使用） */
  mode?: 'program'
  script?: string
  args: string[]
  nodeArgs: string[]
  timeout: number
  signal?: AbortSignal
}
export interface VueCompilerSession {
  /** 冷路径并行载入提供方工具，不编译源码；已有进程或已关闭时不启动。 */
  prime(root: string): number | undefined
  run(request: VueCompileRequest): Promise<VueCompileResult>
  dispose(): void
}

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024
const TRUNCATED_NOTICE = '\n[fulgurjs] 编译输出超过上限已截断。'

function appendCapped(current: string, chunk: string): string {
  if (!chunk || current.endsWith(TRUNCATED_NOTICE)) return current
  const remaining = MAX_CAPTURE_BYTES - Buffer.byteLength(current)
  if (Buffer.byteLength(chunk) <= remaining) return current + chunk
  const prefix = new TextDecoder().decode(Buffer.from(chunk).subarray(0, Math.max(0, remaining)), { stream: true })
  return current + prefix + TRUNCATED_NOTICE
}

export function createVueCompilerSession(): VueCompilerSession {
  let child: ChildProcess | null = null
  let identity = ''
  let startupOut = ''
  let startupErr = ''
  let disposed = false
  let reusable = true
  let serial = 0
  let active: {
    id: number
    timeout: number
    timer: ReturnType<typeof setTimeout>
    resolve(result: VueCompileResult): void
    stdout: string
    stderr: string
    aborted: boolean
    timedOut: boolean
    toolChanged?: boolean
    cleanup(): void
  } | null = null
  // 同一服务只允许一个编译子进程；并发请求排队而不是把合法重检变成 TYP-001。
  let idleWaiters: (() => void)[] = []
  const notifyIdle = (): void => { const waiters = idleWaiters; idleWaiters = []; for (const wake of waiters) wake() }
  const finish = (result: VueCompileResult): void => {
    const request = active
    active = null
    if (request) {
      request.cleanup()
      request.resolve(result)
    }
    notifyIdle()
  }
  const terminateWithFallback = (running: ChildProcess, graceMs: number): void => {
    try { running.kill('SIGTERM') } catch { /* 进程可能已退出 */ }
    const killTimer = setTimeout(() => {
      try { if (running.exitCode === null && running.signalCode === null) running.kill('SIGKILL') } catch { /* 已退出 */ }
    }, graceMs)
    killTimer.unref?.()
    running.once('close', () => clearTimeout(killTimer))
  }
  const startChild = (root: string, nodeArgs: string[]): ChildProcess => {
    const workerFile = resolveVueProgramWorker()
    const running = spawn(process.execPath, [...nodeArgs, workerFile, '--session'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    child = running
    startupOut = ''
    startupErr = ''
    reusable = true
    running.stdout!.setEncoding('utf8').on('data', (value: string) => {
      if (child === running) {
        if (active) active.stdout = appendCapped(active.stdout, value)
        else startupOut = appendCapped(startupOut, value)
      }
    })
    running.stderr!.setEncoding('utf8').on('data', (value: string) => {
      if (child === running) {
        if (active) active.stderr = appendCapped(active.stderr, value)
        else startupErr = appendCapped(startupErr, value)
      }
    })
    running.on('message', (message: { id: number; restart?: boolean; code?: number; stdout?: string; stderr?: string; reusable?: boolean }) => {
      if (child !== running || active?.id !== message.id) return
      // 取消/超时后可能仍有已排队的完成消息；必须等 close 再释放会话，
      // 否则下一轮会向正在退出的进程发送请求。
      if (active.aborted || active.timedOut || active.toolChanged) return
      if (message.restart) {
        // 标记为受控失败，生成器下一次尝试会以新进程加载工具；忽略 SIGTERM 时有界强杀兜底。
        reusable = false
        active.toolChanged = true
        clearTimeout(active.timer)
        const graceMs = Math.min(1000, Math.max(50, Math.floor(active.timeout / 2)))
        terminateWithFallback(running, graceMs)
        return
      }
      reusable = message.reusable !== false
      const err = message.code ? Object.assign(new Error('Vue声明编译失败'), { code: message.code }) as ExecFileException : null
      finish({ err, stdout: appendCapped(active.stdout, message.stdout ?? ''), stderr: appendCapped(active.stderr, message.stderr ?? '') })
    })
    running.on('error', (error) => {
      if (child === running) {
        child = null
        finish({ err: error as ExecFileException, stdout: active?.stdout ?? '', stderr: active?.stderr ?? '' })
      }
    })
    running.on('close', (code, signal) => {
      if (child !== running) return
      child = null
      if (!active) return
      const err = Object.assign(
        new Error(active.aborted ? 'Vue声明编译已取消' : active.timedOut ? 'Vue声明编译超时' : 'Vue编译进程已退出'),
        {
          code: active.aborted ? 'ABORT_ERR' : active.toolChanged ? 'FG_COMPILER_TOOL_CHANGED' : code ?? undefined,
          signal,
          killed: active.aborted || active.timedOut,
        },
      ) as ExecFileException
      finish({ err, stdout: active.stdout, stderr: active.stderr })
    })
    return running
  }

  const runRequest = (request: VueCompileRequest): Promise<VueCompileResult> => {
    if (disposed || request.signal?.aborted) {
      return Promise.resolve({ err: Object.assign(new Error('Vue编译会话已取消'), { code: 'ABORT_ERR' }), stdout: '', stderr: '' })
    }
    // 排队：调用方在上一轮取消/超时后立即重检属于正常生命周期，不能变成“必须串行”编译失败；
    // 排队期间若外部取消，立即返回 ABORT_ERR，不阻塞等待前序请求结束。
    if (active) {
      return new Promise<VueCompileResult>((resolve) => {
        let settled = false
        const onQueuedAbort = (): void => {
          if (settled) return
          settled = true
          const idx = idleWaiters.indexOf(start)
          if (idx >= 0) idleWaiters.splice(idx, 1)
          resolve({ err: Object.assign(new Error('Vue编译会话已取消'), { code: 'ABORT_ERR' }), stdout: '', stderr: '' })
        }
        const start = (): void => {
          if (settled) return
          settled = true
          request.signal?.removeEventListener('abort', onQueuedAbort)
          if (disposed || request.signal?.aborted) {
            resolve({ err: Object.assign(new Error('Vue编译会话已取消'), { code: 'ABORT_ERR' }), stdout: '', stderr: '' })
          } else {
            resolve(runRequest(request))
          }
        }
        request.signal?.addEventListener('abort', onQueuedAbort, { once: true })
        idleWaiters.push(start)
      })
    }
    const key = JSON.stringify([request.root, request.nodeArgs, request.mode ?? '', request.script ?? ''])
    const primedKey = JSON.stringify([request.root, request.nodeArgs, '', ''])
    if (child && ((key !== identity && identity !== primedKey) || !reusable)) {
      child.kill('SIGKILL')
      child = null
    }
    identity = key
    if (!child) startChild(request.root, request.nodeArgs)
    return new Promise((resolve) => {
      const id = ++serial
      const running = child!
      const graceMs = Math.min(1000, Math.max(50, Math.floor(request.timeout / 2)))
      const abort = (): void => { if (active?.id === id) { active.aborted = true; running.kill('SIGKILL') } }
      const timer = setTimeout(() => { if (active?.id === id) { active.timedOut = true; terminateWithFallback(running, graceMs) } }, request.timeout)
      active = {
        id,
        timeout: request.timeout,
        timer,
        resolve,
        stdout: startupOut,
        stderr: startupErr,
        aborted: false,
        timedOut: false,
        cleanup() {
          clearTimeout(timer)
          request.signal?.removeEventListener('abort', abort)
        },
      }
      startupOut = ''
      startupErr = ''
      request.signal?.addEventListener('abort', abort, { once: true })
      if (request.signal?.aborted) { abort(); return }
      running.send({ id, mode: request.mode, script: request.script, args: request.args }, (error) => {
        if (error && active?.id === id) {
          if (active.aborted || active.timedOut || active.toolChanged) return
          running.kill('SIGKILL')
          child = null
          finish({ err: error as ExecFileException, stdout: active.stdout, stderr: active.stderr })
        }
      })
    })
  }

  return {
    prime(root) {
      if (disposed || child || active) return undefined
      identity = JSON.stringify([root, [], '', ''])
      return startChild(root, []).pid
    },
    run: runRequest,
    dispose() {
      if (disposed) return
      disposed = true
      if (active) active.aborted = true
      child?.kill('SIGKILL')
      notifyIdle()
    },
  }
}
