/**
 * 开发态兼容插件（post 阶段）：
 * 1) fulgurjs:react-refresh-publisher：页面级 react-refresh 单例发布与跨框架 preamble 注入；
 * 2) fulgurjs:dev-client-compat：react-refresh 导入改写到单例 shim，以及 Vite 5 双 client 错误浮层修复。
 */
import type { Plugin } from 'vite'
import type { NormalizedOptions } from './options'
import {
  genReactRefreshPublisherScript,
  REACT_REFRESH_GLOBAL_KEY,
  REACT_REFRESH_SHIM_URL,
} from './virtual'

export interface DevCompatState {
  command: 'serve' | 'build'
  normalized?: NormalizedOptions
}

export function createReactRefreshPublisherPlugin(state: DevCompatState): Plugin {
  // D3：页面级 react-refresh 单例发布（跨源 Fast Refresh 的宿主侧）。post 阶段执行：
  // @vitejs/plugin-react 的 preamble 注入在 normal 阶段（晚于本插件 pre 钩子），只有
  // post 能看到最终的 preamble 内联脚本。脚本插在 preamble 之后、应用模块之前执行。
  return {
    name: 'fulgurjs:react-refresh-publisher',
    enforce: 'post',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (state.command !== 'serve' || !state.normalized) return html
        if (!html.includes('/@react-refresh')) {
          // 5.3.0 / 5.3.1 / 5.4.2 / 5.5.2：宿主未装 @vitejs/plugin-react（如 Vue 宿主消费 React 桥接远程）
          const hostConsumesReact = state.normalized.shared.some(
            (s) => s.shareKey === 'react' || s.shareKey === 'react-dom',
          )
          if (!hostConsumesReact) return html
          const httpOrigins = state.normalized.remotes
            .map((r) => {
              try {
                return new URL(r.devEntry).origin
              } catch {
                return null
              }
            })
            .filter((o): o is string => o !== null && /^https?:/.test(o ?? ''))
          if (httpOrigins.length === 0) return html
          const remoteOrigin = httpOrigins.length === 1 ? httpOrigins[0] : null
          if (!remoteOrigin) {
            return (
              `<script type="module">` +
              'window.$RefreshReg$ = () => {};window.$RefreshSig$ = () => (type) => type;window.__vite_plugin_react_preamble_installed__ = true;' +
              `</script>` +
              html
            )
          }
          return (
            `<script type="module">` +
            'window.$RefreshReg$ = () => {};window.$RefreshSig$ = () => (type) => type;window.__vite_plugin_react_preamble_installed__ = true;' +
            `(async () => { try { const __fulgurjs_rr = await import(${JSON.stringify(`${remoteOrigin}/@react-refresh`)});` +
            `try { __fulgurjs_rr.default?.injectIntoGlobalHook?.(window); } catch {}` +
            `(globalThis).${REACT_REFRESH_GLOBAL_KEY} ??= __fulgurjs_rr; } catch {} })();` +
            `</script>` +
            html
          )
        }
        const lastRef = html.lastIndexOf('/@react-refresh')
        const scriptEnd = html.indexOf('</script>', lastRef)
        if (scriptEnd === -1) return html
        return (
          html.slice(0, scriptEnd + '</script>'.length) +
          genReactRefreshPublisherScript() +
          html.slice(scriptEnd + '</script>'.length)
        )
      },
    },
  }
}

export function createDevClientCompatPlugin(state: DevCompatState): Plugin {
  // D3 + D4：dev client 双实例兼容（post 阶段，转换一次对所有消费方生效）。
  return {
    name: 'fulgurjs:dev-client-compat',
    enforce: 'post',
    transform(code, id) {
      if (state.command !== 'serve' || !state.normalized) return null
      const clean = id.split('?')[0]
      let rewritten = code
      // shim 自身不得参与改写，避免自引用 + 顶层 await 死锁
      if (clean !== '\0virtual:fulgurjs-react-refresh-shim' && code.includes('"/@react-refresh"')) {
        rewritten = rewritten
          .split('from "/@react-refresh"')
          .join(`from "${REACT_REFRESH_SHIM_URL}"`)
          .split('import("/@react-refresh")')
          .join(`import("${REACT_REFRESH_SHIM_URL}")`)
      }
      if (clean.includes('vite/dist/client/client') && rewritten.includes('new ErrorOverlay(')) {
        rewritten = rewritten
          .split('new ErrorOverlay(')
          .join('new (customElements.get(overlayId) ?? ErrorOverlay)(')
      }
      if (rewritten === code) return null
      return { code: rewritten, map: null }
    },
  }
}
