/**
 * 开发态白屏哨兵与诊断面板生成器（仅 serve 模式生效，生产构建零字节引入）。
 *
 * 提供三部分能力：
 * 1. `virtual:fulgurjs-dev-inspect` 浏览器脚本：注册 `window.__FULGURJS_DIAGNOSE__()`
 *    并运行轻量的白屏哨兵（检测桥接容器长期 idle、长期 pending、ready 但高度塌陷 0px、
 *    ready 但无任何可见内容四类静默白屏，每种状态仅告警一次不刷屏）。
 * 2. `/@fulgurjs-inspect` 独立诊断页面：展示当前应用的联邦角色、远程清单、导出项、
 *    共享依赖配置，并实时探测各远程 dev 入口连通性；也支持读取主页面运行态报告并一键复制。
 * 3. `/@fulgurjs-inspect?format=json` JSON 诊断接口：供页面与外部工具读取配置及远程连通性。
 */
import type { NormalizedOptions } from './options'

export const DEV_INSPECT_VIRTUAL_ID = 'virtual:fulgurjs-dev-inspect'
export const DEV_INSPECT_PATH = '/@fulgurjs-inspect'

export interface DevRemoteProbeResult {
  name: string
  entry: string
  manifestUrl: string | null
  ok: boolean
  status?: number
  latencyMs: number
  exposesCount?: number
  error?: string
}

export interface DevInspectPayload {
  app: {
    name: string
    role: 'host' | 'remote' | 'dual' | 'standalone'
    base: string
    pluginVersion: string
    shareScope: string
    inspectUrl: string
  }
  remotes: Array<{
    name: string
    entry: string
    manifestUrl: string | null
    shareScope: string
    promise: boolean
  }>
  exposes: Array<{ name: string; import: string }>
  shared: Array<{
    key: string
    version: string
    shareScope: string
    singleton: boolean
    strictVersion: boolean
    requiredVersion: string | false
    eager: boolean
  }>
  probes?: DevRemoteProbeResult[]
  checkedAt: string
}

function normalizeBase(base: string): string {
  const b = base || '/'
  return b.endsWith('/') ? b : `${b}/`
}

function devManifestUrlOf(entry: string): string | null {
  if (!entry) return null
  try {
    const u = new URL(entry, 'http://fulgurjs.invalid')
    if (u.pathname.includes('@fulgurjs-entry.js')) {
      u.pathname = u.pathname.replace('@fulgurjs-entry.js', '@fulgurjs-manifest.json')
    } else {
      u.pathname = u.pathname.replace(/[^/]*$/, '') + '@fulgurjs-manifest.json'
    }
    return /^[a-z][a-z\d+.-]*:/i.test(entry) ? u.href : `${u.pathname}${u.search}${u.hash}`
  } catch {
    return null
  }
}

export function buildDevInspectPayload(options: NormalizedOptions, base: string): DevInspectPayload {
  const baseNorm = normalizeBase(base)
  const hasRemotes = options.remotes.length > 0
  const hasExposes = options.exposes.some((e) => !e.internal)
  const role: DevInspectPayload['app']['role'] =
    hasRemotes && hasExposes ? 'dual' : hasRemotes ? 'host' : hasExposes ? 'remote' : 'standalone'

  return {
    app: {
      name: options.name,
      role,
      base: baseNorm,
      pluginVersion: options.pluginVersion,
      shareScope: options.shareScope,
      inspectUrl: `${baseNorm}@fulgurjs-inspect`,
    },
    remotes: options.remotes.map((r) => ({
      name: r.name,
      entry: r.devEntry,
      manifestUrl: r.promise ? null : devManifestUrlOf(r.devEntry),
      shareScope: r.shareScope,
      promise: Boolean(r.promise),
    })),
    exposes: options.exposes
      .filter((e) => !e.internal)
      .map((e) => ({ name: e.name, import: e.import })),
    shared: options.shared.map((s) => ({
      key: s.shareKey,
      version: s.version,
      shareScope: s.shareScope,
      singleton: s.singleton,
      strictVersion: s.strictVersion,
      requiredVersion: s.requiredVersion,
      eager: s.eager,
    })),
    checkedAt: new Date().toISOString(),
  }
}

/** 服务端按需探测所有静态 dev 远程的 manifest 连通性（避开浏览器跨源限制） */
export async function probeDevRemotes(
  options: NormalizedOptions,
  timeoutMs = 2000,
): Promise<DevRemoteProbeResult[]> {
  const tasks = options.remotes.map(async (r): Promise<DevRemoteProbeResult> => {
    const manifestUrl = r.promise ? null : devManifestUrlOf(r.devEntry)
    const started = Date.now()
    if (r.promise || !manifestUrl || !/^https?:\/\//i.test(manifestUrl)) {
      return {
        name: r.name,
        entry: r.devEntry,
        manifestUrl,
        ok: false,
        latencyMs: 0,
        error: r.promise ? '动态 promise 远程（仅运行时解析）' : '非 HTTP 远程地址，跳过服务端直连探测',
      }
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(manifestUrl, { signal: ctrl.signal })
      const latencyMs = Date.now() - started
      if (!res.ok) {
        return {
          name: r.name,
          entry: r.devEntry,
          manifestUrl,
          ok: false,
          status: res.status,
          latencyMs,
          error: `HTTP ${res.status}`,
        }
      }
      let exposesCount: number | undefined
      try {
        const json = (await res.json()) as { exposes?: unknown[] }
        if (Array.isArray(json?.exposes)) exposesCount = json.exposes.length
      } catch {
        /* 非 JSON 响应按可达但缺 manifest 处理 */
      }
      return {
        name: r.name,
        entry: r.devEntry,
        manifestUrl,
        ok: true,
        status: res.status,
        latencyMs,
        exposesCount,
      }
    } catch (e) {
      return {
        name: r.name,
        entry: r.devEntry,
        manifestUrl,
        ok: false,
        latencyMs: Date.now() - started,
        error: e instanceof Error && e.name === 'AbortError' ? `连接超时（>${timeoutMs}ms）` : String((e as Error)?.message ?? e),
      }
    } finally {
      clearTimeout(timer)
    }
  })
  return Promise.all(tasks)
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 生成开发态浏览器白屏哨兵与 `window.__FULGURJS_DIAGNOSE__()` 脚本（virtual:fulgurjs-dev-inspect）。
 * 仅在 dev serve 阶段注入，生产构建永不引入。
 */
export function genDevInspectClientScript(options: NormalizedOptions, base: string): string {
  const baseNorm = normalizeBase(base)
  const inspectUrl = `${baseNorm}@fulgurjs-inspect`
  const appMeta = {
    name: options.name,
    version: options.pluginVersion,
    inspectUrl,
    remotes: options.remotes.map((r) => ({ name: r.name, entry: r.devEntry })),
  }
  return `// fulgurjs dev-only white-screen sentinel & diagnostics (zero bytes in production build)
(function installFulgurjsDevInspect() {
  var g = globalThis;
  g.__FULGURJS_DEV__ = true;
  if (g.__FULGURJS_DEV_INSPECT_INSTALLED__) return;
  g.__FULGURJS_DEV_INSPECT_INSTALLED__ = true;

  var APP = ${JSON.stringify(appMeta)};

  function summarizeBridges() {
    if (typeof document === 'undefined') return [];
    var nodes = document.querySelectorAll('[data-fulgurjs-bridge-root]');
    var list = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var spec = el.getAttribute('data-fulgurjs-bridge-root') || 'unknown';
      var status = el.getAttribute('data-fulgurjs-bridge-status') || 'unknown';
      var rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 0, height: 0 };
      var style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      var display = style ? style.display : '';
      var childCount = el.childElementCount || 0;
      var textLength = (el.textContent || '').trim().length;
      var suspect = null;
      if (status === 'idle') {
        suspect = '当前处于待命状态（idle）：可能正在等待登录态或 session/sessionKey 返回了 null/undefined';
      } else if (status === 'pending') {
        suspect = '仍在加载中（pending）：请确认远程 dev 服务已启动且网络未阻塞';
      } else if (status === 'ready' && display !== 'none') {
        if (childCount > 0 && rect.width > 0 && rect.height === 0) {
          suspect = '高度塌陷（0px）：已有子元素但容器高度为 0，请给外层父容器设置明确高度或 flex:1;min-height:0';
        } else if (childCount === 0 && textLength === 0 && (rect.width > 0 || rect.height > 0 || el.offsetParent !== null)) {
          suspect = '已就绪但容器为空：常见原因为子应用路由未匹配当前路径（404）或内部渲染报错被吞掉';
        }
      }
      list.push({
        spec: spec,
        status: status,
        width: Math.round(rect.width || 0),
        height: Math.round(rect.height || 0),
        childCount: childCount,
        textLength: textLength,
        suspectWhiteScreen: suspect,
      });
    }
    return list;
  }

  function summarizeShares() {
    var scopes = g.__FULGURJS_SCOPE__;
    if (!scopes || typeof scopes !== 'object') return [];
    var rows = [];
    var scopeNames = Object.keys(scopes);
    for (var i = 0; i < scopeNames.length; i++) {
      var sName = scopeNames[i];
      var pkgs = scopes[sName] || {};
      var pkgNames = Object.keys(pkgs);
      for (var j = 0; j < pkgNames.length; j++) {
        var pkg = pkgNames[j];
        var versions = pkgs[pkg] || {};
        var verKeys = Object.keys(versions);
        rows.push({
          scope: sName,
          pkg: pkg,
          versions: verKeys.map(function (v) {
            var item = versions[v] || {};
            return v + '(' + (item.from || '?') + (item.loaded ? ',已加载' : '') + ')';
          }).join(' | '),
          versionCount: verKeys.length,
          multiVersion: verKeys.length > 1,
        });
      }
    }
    return rows;
  }

  g.__FULGURJS_DIAGNOSE__ = function fulgurjsDiagnose(opts) {
    var info = g.__FULGURJS_INFO__ || {};
    var report = {
      app: APP,
      url: typeof location !== 'undefined' ? location.href : '',
      timestamp: new Date().toISOString(),
      remotes: APP.remotes,
      bridges: summarizeBridges(),
      shared: summarizeShares(),
      errors: Array.isArray(info.errors) ? info.errors.slice() : [],
    };
    if (!opts || !opts.silent) {
      if (typeof console.group === 'function') {
        console.group('[fulgurjs 诊断报告] ' + APP.name + ' (v' + APP.version + ') · 诊断页: ' + APP.inspectUrl);
      }
      if (report.bridges.length > 0 && typeof console.table === 'function') {
        console.log('桥接子应用容器状态:');
        console.table(report.bridges);
      } else {
        console.log('桥接子应用容器: 当前页面未发现 [data-fulgurjs-bridge-root]');
      }
      if (report.shared.length > 0 && typeof console.table === 'function') {
        console.log('共享依赖表 (__FULGURJS_SCOPE__):');
        console.table(report.shared);
      }
      if (report.errors.length > 0) {
        console.warn('最近联邦错误记录 (' + report.errors.length + ' 条):', report.errors);
      } else {
        console.log('最近联邦错误记录: 无');
      }
      if (typeof console.groupEnd === 'function') console.groupEnd();
    }
    return report;
  };

  // ---- 白屏哨兵：轮询监测桥接容器静默异常，每种状态仅告警一次 ----
  if (typeof document !== 'undefined' && typeof setInterval === 'function') {
    var cfg = g.__FULGURJS_SENTINEL_CONFIG__ || {};
    var IDLE_MS = typeof cfg.idleMs === 'number' ? cfg.idleMs : 1500;
    var PENDING_MS = typeof cfg.pendingMs === 'number' ? cfg.pendingMs : 2500;
    var READY_MS = typeof cfg.readyCheckMs === 'number' ? cfg.readyCheckMs : 1000;
    var INTERVAL_MS = typeof cfg.intervalMs === 'number' ? cfg.intervalMs : 1000;
    var tracked = new WeakMap();

    var checkBridgeRoots = function () {
      var nodes = document.querySelectorAll('[data-fulgurjs-bridge-root]');
      var now = Date.now();
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        var spec = el.getAttribute('data-fulgurjs-bridge-root') || 'unknown';
        var status = el.getAttribute('data-fulgurjs-bridge-status') || 'unknown';
        var rec = tracked.get(el);
        if (!rec || rec.status !== status) {
          rec = { status: status, since: now, warned: {} };
          tracked.set(el, rec);
        }
        var elapsed = now - rec.since;

        if (status === 'idle' && elapsed >= IDLE_MS && !rec.warned.idle) {
          rec.warned.idle = true;
          console.warn(
            '[fulgurjs 白屏哨兵] 桥接子应用 "' + spec + '" 已停留在待命状态（idle）超过 ' +
              (IDLE_MS / 1000).toFixed(1) + ' 秒，目前不会发起加载。常见原因：宿主传入的 sessionKey 为 null，或自动会话 session() 返回了 null/undefined（等待登录态就绪）。可运行 __FULGURJS_DIAGNOSE__() 查看详情。'
          );
        } else if (status === 'pending' && elapsed >= PENDING_MS && !rec.warned.pending) {
          rec.warned.pending = true;
          console.warn(
            '[fulgurjs 白屏哨兵] 桥接子应用 "' + spec + '" 正在加载（pending）已超过 ' +
              (PENDING_MS / 1000).toFixed(1) + ' 秒。常见原因：远程 dev 服务未启动、首次预构建耗时较长或请求卡住。可访问 ' +
              APP.inspectUrl + ' 检查远程连通性，或运行 __FULGURJS_DIAGNOSE__()。'
          );
        } else if (status === 'ready' && elapsed >= READY_MS) {
          var style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
          if (style && style.display === 'none') continue;
          var rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 0, height: 0 };
          var childCount = el.childElementCount || 0;
          var textLength = (el.textContent || '').trim().length;
          if (childCount > 0 && rect.width > 0 && rect.height === 0 && !rec.warned.zeroHeight) {
            rec.warned.zeroHeight = true;
            console.warn(
              '[fulgurjs 白屏哨兵] 桥接子应用 "' + spec + '" 已挂载成功（ready），且容器内已有 ' + childCount +
                ' 个子元素，但挂载容器高度为 0px（宽度 ' + Math.round(rect.width) +
                'px），页面会表现为白屏！修法：给桥接组件的外层父容器设置明确高度（例如 height: 100vh 或 flex: 1; min-height: 0）。'
            );
          } else if (
            childCount === 0 &&
            textLength === 0 &&
            (rect.width > 0 || rect.height > 0 || el.offsetParent !== null) &&
            !rec.warned.emptyReady
          ) {
            rec.warned.emptyReady = true;
            console.warn(
              '[fulgurjs 白屏哨兵] 桥接子应用 "' + spec + '" 已挂载成功（ready），但挂载容器内没有任何可见内容（0 个子元素），页面会表现为白屏！常见原因：子应用内部路由未匹配当前路径（404）、首屏渲染异常被静默吞掉或业务守卫阻止了渲染。可运行 __FULGURJS_DIAGNOSE__() 查看详情。'
            );
          }
        }
      }
    };

    var timer = setInterval(checkBridgeRoots, INTERVAL_MS);
    g.__FULGURJS_STOP_SENTINEL__ = function () {
      clearInterval(timer);
      g.__FULGURJS_DEV_INSPECT_INSTALLED__ = false;
    };
    if (import.meta.hot) {
      import.meta.hot.dispose(function () {
        clearInterval(timer);
        g.__FULGURJS_DEV_INSPECT_INSTALLED__ = false;
      });
    }
  }
})();
`
}

/** 生成 `/@fulgurjs-inspect` 独立诊断页 HTML（零外部依赖，开箱即用） */
export function genDevInspectHtml(options: NormalizedOptions, base: string): string {
  const payload = buildDevInspectPayload(options, base)
  const roleLabel: Record<DevInspectPayload['app']['role'], string> = {
    host: '宿主应用（Host）',
    remote: '远程应用（Remote）',
    dual: '双向联邦（Host + Remote）',
    standalone: '独立应用（未配置远程/导出）',
  }
  const initialJson = JSON.stringify(payload).replace(/</g, '\\u003c')
  const jsonEndpoint = `${payload.app.inspectUrl}?format=json`

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:," />
  <title>Fulgurjs 联邦诊断面板 · ${escapeHtml(payload.app.name)}</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { margin: 0; padding: 24px; background: #f6f7f9; color: #1f2328; line-height: 1.6; }
    @media (prefers-color-scheme: dark) {
      body { background: #0d1117; color: #e6edf3; }
      .card { background: #161b22 !important; border-color: #30363d !important; }
      th, td { border-color: #30363d !important; }
      code, pre { background: #1f2630 !important; }
    }
    .wrap { max-width: 1080px; margin: 0 auto; }
    .header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 20px; }
    .title { margin: 0; font-size: 20px; }
    .meta { font-size: 13px; opacity: .78; margin-top: 4px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    button { padding: 6px 12px; border-radius: 6px; border: 1px solid #d0d7de; background: #fff; color: #1f2328; cursor: pointer; font-size: 13px; }
    button.primary { background: #0969da; border-color: #0969da; color: #fff; }
    button:hover { opacity: .9; }
    .card { background: #fff; border: 1px solid #d0d7de; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
    .card h2 { margin: 0 0 12px; font-size: 15px; display: flex; align-items: center; gap: 8px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #eaeef2; word-break: break-all; }
    th { font-weight: 600; opacity: .85; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 500; }
    .ok { background: #dafbe1; color: #116329; }
    .err { background: #ffebe9; color: #cf222e; }
    .warn { background: #fff8c5; color: #9a6700; }
    .muted { opacity: .7; font-size: 13px; }
    code { padding: 2px 5px; border-radius: 4px; background: #eff1f3; font-size: 12px; }
    pre { padding: 12px; border-radius: 6px; background: #eff1f3; overflow: auto; font-size: 12px; max-height: 280px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div>
        <h1 class="title">Fulgurjs 联邦诊断面板 · ${escapeHtml(payload.app.name)}</h1>
        <div class="meta">角色：${escapeHtml(roleLabel[payload.app.role])} · 插件版本：v${escapeHtml(payload.app.pluginVersion)} · Base：<code>${escapeHtml(payload.app.base)}</code> · 仅开发态可用</div>
      </div>
      <div class="actions">
        <button class="primary" id="btn-probe" type="button">重新检测远程连通性</button>
        <button id="btn-opener" type="button">读取主页面运行态</button>
        <button id="btn-copy" type="button">复制诊断报告 JSON</button>
      </div>
    </div>

    <div class="card">
      <h2>1. 远程应用连通性（remotes）</h2>
      <div id="remotes-box" class="muted">正在检测远程服务…</div>
    </div>

    <div class="card">
      <h2>2. 主页面运行态快照（白屏容器 / 共享依赖 / 最近错误）</h2>
      <div id="runtime-box" class="muted">正在检查主页面运行态…</div>
    </div>

    <div class="card">
      <h2>3. 对外导出（exposes）与共享依赖（shared）</h2>
      <div id="config-box"></div>
    </div>

    <div class="card">
      <h2>4. 白屏快速自查提示</h2>
      <ul style="margin:0;padding-left:18px;font-size:13px">
        <li>在业务页面打开浏览器控制台（F12），直接执行 <code>__FULGURJS_DIAGNOSE__()</code> 可立刻打印当前页面的所有桥接容器尺寸、状态、共享依赖版本与最近 50 条错误。</li>
        <li>开发态已自动开启白屏哨兵：如果桥接容器长期停在 <code>idle</code>（等待登录态）、长期 <code>pending</code>（远程未启动或卡住）、<code>ready</code> 但高度 0px（父容器没给高度）、或 <code>ready</code> 但容器为空（子路由 404），控制台会自动给出中文告警。</li>
      </ul>
    </div>
  </div>

  <script>
    (function () {
      var initialData = ${initialJson};
      var latestProbeData = initialData;
      var latestRuntimeData = null;

      function esc(v) {
        return String(v == null ? '' : v)
          .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      }

      function renderConfig(data) {
        var html = '';
        if (data.exposes && data.exposes.length) {
          html += '<p style="margin:0 0 6px;font-weight:600">exposes（' + data.exposes.length + ' 项）</p>';
          html += '<table><thead><tr><th>导出名</th><th>源码路径</th></tr></thead><tbody>' +
            data.exposes.map(function (e) { return '<tr><td><code>' + esc(e.name) + '</code></td><td><code>' + esc(e.import) + '</code></td></tr>'; }).join('') +
            '</tbody></table>';
        } else {
          html += '<p class="muted">无对外导出（exposes 为空）。</p>';
        }
        if (data.shared && data.shared.length) {
          html += '<p style="margin:14px 0 6px;font-weight:600">shared（' + data.shared.length + ' 项）</p>';
          html += '<table><thead><tr><th>包名</th><th>本地版本</th><th>要求范围</th><th>singleton</th><th>strictVersion</th><th>scope</th></tr></thead><tbody>' +
            data.shared.map(function (s) {
              return '<tr><td><code>' + esc(s.key) + '</code></td><td>' + esc(s.version) + '</td><td>' + esc(s.requiredVersion || '-') +
                '</td><td>' + (s.singleton ? '是' : '否') + '</td><td>' + (s.strictVersion ? '是' : '否') + '</td><td>' + esc(s.shareScope) + '</td></tr>';
            }).join('') + '</tbody></table>';
        } else {
          html += '<p class="muted">未配置共享依赖（shared 为空）。</p>';
        }
        document.getElementById('config-box').innerHTML = html;
      }

      function renderRemotes(data) {
        var box = document.getElementById('remotes-box');
        if (!data.remotes || !data.remotes.length) {
          box.innerHTML = '<p class="muted">当前应用未配置 remotes。</p>';
          return;
        }
        var probes = {};
        (data.probes || []).forEach(function (p) { probes[p.name] = p; });
        box.innerHTML = '<table><thead><tr><th>远程名</th><th>入口地址</th><th>连通状态</th><th>详情</th></tr></thead><tbody>' +
          data.remotes.map(function (r) {
            var p = probes[r.name];
            var badge = !p ? '<span class="badge warn">检测中</span>'
              : p.ok ? '<span class="badge ok">在线 (' + esc(p.status) + ' · ' + p.latencyMs + 'ms)</span>'
              : '<span class="badge err">不可达</span>';
            var detail = !p ? '-' : p.ok
              ? 'exposes: ' + (p.exposesCount != null ? p.exposesCount + ' 项' : '已响应')
              : esc(p.error || '连接失败');
            var link = r.manifestUrl ? ' <a href="' + esc(r.manifestUrl) + '" target="_blank" rel="noreferrer">manifest</a>' : '';
            return '<tr><td><code>' + esc(r.name) + '</code></td><td><code>' + esc(r.entry) + '</code>' + link + '</td><td>' + badge + '</td><td>' + detail + '</td></tr>';
          }).join('') + '</tbody></table>';
      }

      function renderRuntime() {
        var box = document.getElementById('runtime-box');
        var snap = null;
        try {
          if (window.opener && typeof window.opener.__FULGURJS_DIAGNOSE__ === 'function') {
            snap = window.opener.__FULGURJS_DIAGNOSE__({ silent: true });
          }
        } catch (e) { /* 跨源 opener 不可读 */ }
        latestRuntimeData = snap;
        if (!snap) {
          box.innerHTML = '<p class="muted">未关联到主页面运行态（直接访问本地址时无主页面 DOM）。请回到业务页面打开控制台执行 <code>__FULGURJS_DIAGNOSE__()</code>，或在业务页面用 <code>window.open("' + esc(initialData.app.inspectUrl) + '")</code> 打开本页以自动关联。</p>';
          return;
        }
        var parts = [];
        if (snap.bridges && snap.bridges.length) {
          parts.push('<p style="margin:0 0 6px;font-weight:600">桥接子应用容器（' + snap.bridges.length + ' 个）</p>' +
            '<table><thead><tr><th>spec</th><th>状态</th><th>尺寸</th><th>子元素</th><th>白屏诊断</th></tr></thead><tbody>' +
            snap.bridges.map(function (b) {
              var cls = b.suspectWhiteScreen ? 'warn' : (b.status === 'ready' ? 'ok' : 'err');
              return '<tr><td><code>' + esc(b.spec) + '</code></td><td><span class="badge ' + cls + '">' + esc(b.status) + '</span></td><td>' +
                b.width + '×' + b.height + 'px</td><td>' + b.childCount + '</td><td>' + esc(b.suspectWhiteScreen || '正常') + '</td></tr>';
            }).join('') + '</tbody></table>');
        } else {
          parts.push('<p class="muted">主页面当前没有挂载中的桥接子应用容器。</p>');
        }
        if (snap.errors && snap.errors.length) {
          parts.push('<p style="margin:14px 0 6px;font-weight:600">最近联邦错误（' + snap.errors.length + ' 条）</p>' +
            '<pre>' + esc(JSON.stringify(snap.errors, null, 2)) + '</pre>');
        } else {
          parts.push('<p class="muted">主页面最近无联邦错误记录。</p>');
        }
        box.innerHTML = parts.join('');
      }

      function runProbe() {
        fetch(${JSON.stringify(jsonEndpoint)})
          .then(function (r) { return r.json(); })
          .then(function (data) { latestProbeData = data; renderRemotes(data); })
          .catch(function (e) {
            document.getElementById('remotes-box').innerHTML = '<p class="badge err">探测请求失败：' + esc(e && e.message || e) + '</p>';
          });
      }

      document.getElementById('btn-probe').addEventListener('click', runProbe);
      document.getElementById('btn-opener').addEventListener('click', renderRuntime);
      document.getElementById('btn-copy').addEventListener('click', function () {
        var txt = JSON.stringify({ server: latestProbeData, runtime: latestRuntimeData }, null, 2);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(function () { alert('已复制诊断报告 JSON 到剪贴板'); });
        } else {
          prompt('请手动复制以下诊断报告：', txt);
        }
      });

      renderConfig(initialData);
      renderRemotes(initialData);
      renderRuntime();
      runProbe();
    })();
  </script>
</body>
</html>
`
}
