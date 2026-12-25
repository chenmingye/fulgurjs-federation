/**
 * React 子应用的组件文件（BR10 Fast Refresh 载体）。
 * 只导出组件——本文件的兼容修改可 Fast Refresh 到宿主页面并保留子应用本地状态；
 * 契约模块（bridge.tsx，默认导出非组件）的修改按 plugin-react 规则自动整页刷新。
 */
import { useEffect, useState } from 'react'
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom'

/** 挂载即回调（BR05：函数引用跨 root 传递验证） */
export function OnReady({ onReady }: { onReady?: () => void }) {
  useEffect(() => {
    onReady?.()
    // 挂载回调只触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return null
}

export function Counter() {
  const [n, setN] = useState(0)
  return (
    <button data-testid="bridge-react-counter" onClick={() => setN(n + 1)}>count:{n}</button>
  )
}

export function BridgeRoot(props: Record<string, unknown>) {
  const location = useLocation()
  const navigate = useNavigate()
  const ctx = props.bridgeCtx as
    | {
        isActive?: () => boolean
        onActiveChange?: (fn: (active: boolean) => void) => () => void
        capture?: () => () => boolean
        createScope?: <K>(initial?: K) => { capture: () => () => boolean; setKey: (k: K) => void }
      }
    | undefined
  const [taskResult, setTaskResult] = useState('idle')
  const [activeLog, setActiveLog] = useState<string[]>([])
  const [scope] = useState(() => ctx?.createScope?.('A'))

  useEffect(() => {
    return ctx?.onActiveChange?.((next) => {
      setActiveLog((prev) => [...prev, String(next)])
    })
  }, [ctx])

  const runCapturedTask = () => {
    const isCurrent = ctx?.capture?.()
    setTaskResult('captured:pending')
    setTimeout(() => {
      if (isCurrent && !isCurrent()) return
      setTaskResult('captured:committed')
    }, 450)
  }

  const runScopedTask = () => {
    const isCurrent = scope?.capture()
    setTaskResult('scoped:pending')
    setTimeout(() => {
      if (isCurrent && !isCurrent()) return
      setTaskResult('scoped:committed')
    }, 450)
  }

  const triggerScopeAba = () => {
    scope?.setKey('B')
    scope?.setKey('A')
  }

  return (
    <div data-bridge-root="remote-react">
      <p data-testid="bridge-react-props">{`react-bridge-props:${JSON.stringify({ label: (props as any).label ?? '', nested: (props as any).nested ?? null })}`}</p>
      <p data-testid="bridge-react-route">{`route:${location.pathname}`}</p>
      <p data-testid="bridge-task-result">{taskResult}</p>
      <p data-testid="bridge-active-log">{activeLog.join(',')}</p>
      <nav>
        <button data-testid="bridge-react-go-about" onClick={() => navigate('/about')}>到 about 页</button>
        <button data-testid="bridge-react-go-home" onClick={() => navigate('/')}>到 home 页</button>
        <button data-testid="start-captured-task" onClick={runCapturedTask}>启动 capture 任务</button>
        <button data-testid="start-scoped-task" onClick={runScopedTask}>启动 scope 任务</button>
        <button data-testid="scope-aba" onClick={triggerScopeAba}>scope A→B→A</button>
      </nav>
      <Routes>
        <Route path="/" element={<p data-testid="bridge-react-page">page:home</p>} />
        <Route path="/about" element={<p data-testid="bridge-react-page">page:about</p>} />
      </Routes>
    </div>
  )
}
