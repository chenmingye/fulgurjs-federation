# 功能测试覆盖与回归验证矩阵

> 本文档如实记录 `@fulgurjs/federation` 每一项公开功能的自动化测试覆盖状态：**哪些已经由 GitHub Actions CI 自动守门、哪些只停留在单测/模拟环境、哪些尚未自动化覆盖**。
>
> 维护原则：**只认真实执行的自动化测试与 CI 流水线，不把单测通过等同于真实浏览器 E2E 通过，不把手工测过当作永久防回归。** 每次新增能力或补齐测试，必须同步更新本表。

## 状态图例

| 标识 | 含义 | 防回归保障程度 |
|---|---|---|
| ✅ 已全自动守护 | 同时具备单元测试 + 真实浏览器 Playwright E2E（覆盖 dev / prod 或多 Vite 版本），每次 push / PR 在 GitHub Actions 自动执行 | 高：改坏即红 CI，直接阻断合并与发版 |
| 🟡 部分覆盖 | 具备 Vitest 单测 / jsdom 断言或静态门禁，但**尚未进入 GitHub Actions 真实浏览器 Playwright E2E**（或仅覆盖了部分框架/部分 Vite 版本） | 中：核心逻辑有保障，但跨应用/真实样式/真实 Vite 插件链仍可能漏检 |
| ⚪ 未自动化覆盖 | 当前 CI 未自动运行验证（依赖按需手工实测，或属于明确不支持边界） | 低：改动相关代码前必须人工实测或先补自动化用例 |

---

## 一、CI 自动化流水线总览

每次向 `master` 推送、发起 PR 或发布 GitHub Release 时，仓库自动运行以下校验（源码见 [`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml) 与 [`.github/workflows/publish.yml`](../../../.github/workflows/publish.yml)）：

| CI 作业 | 运行环境 | 真实执行内容 | 守护目标 |
|---|---|---|---|
| `test` | Ubuntu · Node 24 | `npm run build`（gzip 体积 / tree-shaking / 错误码三方一致 / 模板版本 4 大门禁）+ Jeecg TinyMCE 生命周期回归 + 全量 Vitest 单测（117+ 文件 / 1240+ 用例）+ `tsc`（固定 TS 与最新 TS 双检查） | 核心逻辑、构建产物、公开类型、体积红线 |
| `examples-catalog` | Ubuntu · Node 24 | `npm run test:examples`（模板/示例编目、相对链接、端口三方一致、启动器失败与进程树清理） | 5 套模板与公开示例可独立复制运行 |
| `vite5` | Ubuntu · Node 24 · Vite `5.1.8` | 10 套 Playwright dev/fault/bridge/router/dev-inspect Chromium 浏览器 E2E（94 项） | 最低支持 Vite 5.1 兼容线 |
| `e2e` | Ubuntu · Node 24 · Vite `6.4.3` / `7.3.6` / `8.3.2` | 10 套 Playwright dev/fault/bridge/router/dev-inspect Chromium 浏览器 E2E（94 项） | Vue/React 开发态、故障恢复、跨框架与同框架桥接、URL 同步、防白屏与诊断面板、30 轮稳定性 |
| `prod-e2e` | Ubuntu · Node 24 · Vite `6.4.3` / `7.3.6` / `8.3.2` + 隔离真实 NGINX | 生产构建 + 真实双端口 NGINX 挂载 + `fulgurjs doctor` 巡检 + `prod` / `prod-react` / `bridge-prod` 浏览器 E2E（36 项） | Rollup / Rolldown 生产产物、SPA 回退、CSS 503 恢复、跨源 CDN 灰度切换/回滚、重试穿透与部署巡检 |
| `cross-browser` | Ubuntu · Node 24 · Firefox + WebKit | `firefox-smoke` + `webkit-smoke`（38 项非 Chromium 真实浏览器 E2E） | Firefox 与 Safari（WebKit）跨内核兼容 |
| `bridge-versions` | Ubuntu · Node 24 · Vite `6.4.3` / `8.3.2` | `examples/demos/react-versions`（dev + prod 浏览器验收） | React 18/19 多版本隔离与 Vue 宿主混合桥接 |
| `tarball` | Ubuntu · Node 24 | `e2e/scripts/pack-smoke.mjs`（`npm pack` 真实压缩包在干净目录安装、exports、类型、Vue+React dev/build、`fulgurjs create vue-vue` 脚手架落盘） | 正式发包不缺文件、无本地 `link:` 依赖、CLI 模板完整可创建 |
| `node-vite-compat` | Node `18.20.8`×Vite `5.1.8`/`6.4.3`；Node `20.19.0`×Vite `7.3.6`/`8.3.2` | `e2e/scripts/node-vite-compat-smoke.mjs` | 跨 Node 最低线与推荐线双端启动加载 |
| `windows-compat` | Windows · Node 24 | 全量构建 + 全部门禁 + `catalog.test.mjs` + `dev-runner.test.mjs` + 12 组核心单测 + Windows 真实 Chromium 19 项 E2E | Windows 路径分隔符、符号链接/junction、启动器与真实浏览器链路 |
| `publish` | GitHub Release 触发 | 构建 + 全部门禁 + 全量单测 + tag/版本核对 + OIDC `--provenance` 正式发包 | 防止未通过单测或版本号错配的包流入 npm |

---

## 二、按能力维度的详细测试覆盖矩阵

### 2.1 模块加载与组件消费（Vue / React / 纯 TS）

| 能力项 | 状态 | 已有自动化覆盖 | 当前缺口 / 未测到位之处 |
|---|---|---|---|
| `loadRemote` 加载远程纯 TS/JS 模块（含跨框架纯模块互调） | ✅ | 单测 `runtime.test.ts` + 浏览器 `dev.spec.ts` / `react-dev.spec.ts` (R12) / `prod.spec.ts` / `react-prod.spec.ts` | 暂无明显缺口 |
| Vue `remoteComponent` 渲染、props、事件、KeepAlive、热更新 | ✅ | 单测 `vue.test.ts` / `vue-recovery.test.ts` + 浏览器 `dev.spec.ts` / `prod.spec.ts` | — |
| React `remoteComponent` 渲染、ref、Hooks、Context、Fast Refresh | ✅ | 单测 `react-adapter.test.ts` + 浏览器 `react-dev.spec.ts` / `react-prod.spec.ts` | — |
| React `useLoadRemote` 竞态、切换、reload、卸载取消 | ✅ | 单测 `react-adapter.test.ts` + 浏览器 `react-dev.spec.ts` (R09) / `react-prod.spec.ts` | — |
| 逐页接入 `definePages` + `createHostPages` / `createReactHostPages` | ✅ | 单测 `pages.test.ts` / `host-pages.test.ts` / `host-pages-core.test.ts` + 浏览器 `dev.spec.ts` / `react-dev.spec.ts` (R03) / `prod*.spec.ts` | — |
| 远程 `setup` / `onSession` 生命周期、全局组件/指令注册、`pageProviders` | ✅ | 单测 `setup-feature.test.ts` / `global-components.test.ts` + 浏览器 `dev.spec.ts` / `react-dev.spec.ts` (R06/R07) / `prod*.spec.ts` | — |
| 远程样式（CSS）预加载失败节点清理、`MFU-007` 上报与 `fulgurjs_retry` 穿透恢复 | ✅ | 单测 `runtime-preload.test.ts` + 生产真实 NGINX 浏览器 `prod.spec.ts`（GAP-07：503 清理 + `fulgurjs_retry=1` 恢复生效） | — |
| 同名远程动态重注册（`registerRemote` 换目标代次隔离） | ✅ | 单测 `runtime.test.ts` / `lifecycle.test.ts` + 浏览器 `dev-inspect.spec.ts`（同一远程名从 `5101` 动态切到 `5103` 无旧缓存残留） | — |
| 入口按需裁剪（Tree-Shaking）与框架零串染 | ✅ | `check-tree-shaking.mjs`（真实 esbuild 打包门禁）+ `runtime-entry-graph.test.ts` | — |

### 2.2 共享依赖协商（Shared Dependencies）

| 能力项 | 状态 | 已有自动化覆盖 | 当前缺口 / 未测到位之处 |
|---|---|---|---|
| `singleton` / `requiredVersion` / `strictVersion` / `shareScope` / `eager` | ✅ | 单测 `share-selection.test.ts` / `semver.test.ts` / `sync-facade-exec.test.ts` + 浏览器 `dev.spec.ts` / `prod.spec.ts` / `bridge-versions` | — |
| Vite 8 Rolldown 同步共享门面（防 TLA 循环依赖死锁） | ✅ | 单测 `build-provider-cycle.test.ts` / `async-mark-repair.test.ts` + `prod-e2e (8.3.2)` | — |
| `unplugin-auto-import` 后置插件注入共享导入改道 | ✅ | 单测 `dev-auto-import.test.ts` + 浏览器 `dev.spec.ts` / `prod.spec.ts`（`host-auto` / `remote-auto`） | — |
| React 18 / 19 多版本隔离与 renderer 身份验证 | ✅ | `bridge-versions` CI 作业（Vite 6/8 × dev + prod 真实浏览器验收） | — |
| 用户自定义 `manualChunks` 与共享门面共存 | ✅ | 单测 `build-facade-chunk.test.ts` / `build-chunk-graph.test.ts` + `prod-e2e` | — |
| Vue 运行时双实例检测（`MFU-019` 编译后 SFC 引用证据） | ✅ | 单测 `diagnostics-vue-identity.test.ts` / `vue-runtime-evidence.test.ts` + 浏览器 `dev-inspect.spec.ts`（`host-vue@3.5` 直渲染 `remote-b@3.4` 真实触发 `MFU-019`） | — |

### 2.3 完整子应用桥接（App Bridge）

| 能力项 | 状态 | 已有自动化覆盖 | 当前缺口 / 未测到位之处 |
|---|---|---|---|
| Vue 宿主 ↔ React 子应用 / React 宿主 ↔ Vue 子应用挂载与卸载 | ✅ | 单测 `bridge.test.ts` / `bridge-host.test.ts` + 浏览器 `bridge-dev.spec.ts` / `bridge-react-dev.spec.ts` / `bridge-prod.spec.ts` | — |
| 同页多实例隔离、props 快照、StrictMode 重挂安全 | ✅ | 单测 `bridge-multi-instance-lifecycle.test.ts` / `bridge-react-unmount-races.test.ts` + 浏览器 `bridge-dev.spec.ts` / `bridge-react-dev.spec.ts` | — |
| 手动受控会话 `sessionKey`（A → 登出 → B、迟到加载作废） | ✅ | 单测 `bridge-host.test.ts` + 浏览器 `bridge-dev.spec.ts` / `bridge-fault.spec.ts` / `bridge-prod.spec.ts` | — |
| Vue 宿主自动会话 `session` + `sessionStorageKey` | ✅ | 单测 `bridge-session-auto.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-04：挂载/刷新复代/换号重挂/登出清空） | — |
| React 宿主自动会话 `session` + `sessionStorageKey` | ✅ | 单测 `bridge-session-auto-react.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-04：挂载/刷新复代/换号重挂/登出清空） | — |
| 统一启动工厂 `defineApplication`（独立/桥接共用装配） | ✅ | 单测 `application-lifecycle.test.ts` / `application-react.test.ts` + 浏览器 `dev-inspect.spec.ts`（同份 `app-unified` 独立打开 + 桥接嵌入双向实测） | — |
| 激活态与异步任务守卫（`active` / `onActiveChange` / `capture` / `createScope` A→B→A） | ✅ | 单测 `bridge-multi-instance-lifecycle.test.ts` / `bridge-task-scope-aba.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-05） | — |
| 卸载失败后容器持久封锁（`MFU-016` unmount 封锁） | ✅ | 单测 `bridge-host.test.ts` / `bridge-multi-instance-lifecycle.test.ts` + 浏览器 `dev-inspect.spec.ts`（隐藏重试按钮，重登/换号均不复活旧容器） | — |
| 高频挂载卸载稳定性 | ✅ | 单测 `bridge-stability-30rounds.test.ts` + 浏览器 `dev-inspect.spec.ts`（真实 Chromium/Firefox/WebKit 连续 30 轮登出/重登，零报错且 DOM 节点无泄漏） | — |

### 2.4 路由与 URL 同步（URL Sync）

| 能力项 | 状态 | 已有自动化覆盖 | 当前缺口 / 未测到位之处 |
|---|---|---|---|
| Vue 宿主 × React 子应用双向 URL 同步（深链/刷新/前进后退/query+hash/中文） | ✅ | 单测 `bridge-router.test.ts` + 浏览器 `bridge-router.spec.ts` / `bridge-prod.spec.ts` (U08) | — |
| React 宿主 × Vue 子应用双向 URL 同步（含守卫取消 blocker） | ✅ | 单测 `bridge-router.test.ts` / `bridge-router-regressions.test.ts` + 浏览器 `bridge-router-react.spec.ts` | — |
| 同框架（Vue 宿主 × Vue 子应用）URL 同步 | ✅ | 单测 `bridge-router.test.ts` / `bridge-router-regressions.test.ts` + 浏览器 `dev-inspect.spec.ts`（深链+query+hash、子路由跳转、后退与守卫取消） | — |
| 通用路径工具 `resolveBridgeRoutePath` | ✅ | 单测 `bridge-route-path.test.ts` + 所有 `bridge-router*.spec.ts` / `dev-inspect.spec.ts` 真实导航链调用 | — |

### 2.5 报错体验、故障恢复与防白屏诊断

| 能力项 | 状态 | 已有自动化覆盖 | 当前缺口 / 未测到位之处 |
|---|---|---|---|
| 加载失败默认报错卡片（白话摘要 + 重试加载 + 刷新页面重试 + `<details>` 折叠展开） | ✅ | 单测 `vue-recovery.test.ts` / `react-adapter.test.ts` / `bridge-host.test.ts` + 浏览器 `fault*.spec.ts` / `prod*.spec.ts` / `dev-inspect.spec.ts`（GAP-03） | — |
| 错误码三方一致性（源码 ⊆ 登记表 = 文档）与敏感信息脱敏 | ✅ | `check-manual-codes.mjs`（构建门禁）+ 单测 `code-registry.test.ts` / `diagnostic-redaction.test.ts` | — |
| 控制台错误历史 `window.__FULGURJS_INFO__.errors`（最多 50 条脱敏记录） | ✅ | 单测 `runtime.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-06：真实加载失败记录与敏感参数脱敏） | — |
| 开发态白屏哨兵 4 项监测（`idle` / `pending` / `0px 高度塌陷` / `ready 空容器`）+ `display: none` 防误报 | ✅ | 单测 `dev-inspect.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-01，随 `vite5` & `e2e` 全量矩阵自动运行） | — |
| Vue 子应用路由未匹配（`matched.length === 0`）白屏提示 | ✅ | 单测 `dev-inspect.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-01：跨端口 React 宿主 × Vue 子应用真实触发） | — |
| 开发态诊断面板 `/@fulgurjs-inspect`（离线/在线探针、JSON 接口、`window.open` 联动与 SPA 回退共存） | ✅ | 单测 `dev-inspect-server.test.ts`（含 `vite-plugin-html` 顺序模拟）+ 浏览器 `dev-inspect.spec.ts`（GAP-02） | — |
| `window.__FULGURJS_DIAGNOSE__()` 控制台诊断函数 | ✅ | 单测 `dev-inspect.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-01） | — |
| Vue `MFU-020` 渲染错观测与 `renderErrorComponent: true` 一键内置卡片恢复 | ✅ | 单测 `vue-render-observation.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-03：触发报错 → 点击重试恢复） | — |
| 跨应用/跨产物 `FgError` 保留原错误码（如 `MFU-034` 不误包为 `MFU-016`） | ✅ | 单测 `dev-inspect.test.ts` + 浏览器 `dev-inspect.spec.ts`（GAP-03：React 5106 × Vue 5101 真实跨端口验证） | — |

### 2.6 远程类型生成与自动同步（DTS）

| 能力项 | 状态 | 已有自动化覆盖 | 当前缺口 / 未测到位之处 |
|---|---|---|---|
| 公开合同投影、TS/Vue/React 声明生成、`vue-tsc` 1.x/2.x/3.x 兼容 | ✅ | 单测 `dts-contract.test.ts` / `dts-generate.test.ts` / `dts-vue-session.test.ts` / `dts-e2e.test.ts` | 属编译期能力，Vitest 直接调用真实 `tsc` / `vue-tsc` 子进程验证 |
| 跨重启缓存、真实文件监听范围、符号链接/junction 解析 | ✅ | 单测 `dts-cache.test.ts` / `dts-cache-worker.test.ts` / `dts-realpath.test.ts`（含 Windows CI） | — |
| 宿主 dev 自动拉取远程类型与 `fulgurjs types` CLI 同步 | ✅ | 单测 `dts-sync.test.ts` / `dts-serve-real.test.ts` / `dts-cli.test.ts` | — |
| 消费方多版本 TS 类型检查（固定 TS / 最新 TS / node10 `typesVersions`） | ✅ | CI `typecheck` + `typecheck:latest` + `tarball` | — |

### 2.7 生产构建、分包与打包门禁

| 能力项 | 状态 | 已有自动化覆盖 | 当前缺口 / 未测到位之处 |
|---|---|---|---|
| `runtime.js` / `react-adapter.js` / `bridge-host-*.js` / `bridge-router-*.js` gzip 体积门禁 | ✅ | `scripts/check-gzip.mjs`（每次 build 与 CI 强制执行） | — |
| 生产 `remoteEntry` 重试穿透（`__fgR`）与 chunk 去重 | ✅ | 单测 `prod-retry-helper.test.ts` + 浏览器 `prod.spec.ts` / `react-prod.spec.ts` (B1/B2/B3) | — |
| 生产多 Vite 引擎（Rollup Vite 6/7 / Rolldown Vite 8）隔离 NGINX 验证 | ✅ | CI `prod-e2e (6.4.3, 7.3.6, 8.3.2)`（GAP-10 已补齐 Vite 7） | — |
| 跨域名 CDN、子路径反代与多版本灰度切换/回滚 | ✅ | 隔离双端口 NGINX `prod.spec.ts`（独立 CDN Origin + CORS + `no-cache` 入口，真实 `v1 → v2 → 回滚 v1` 全流程） | — |

### 2.8 CLI 工具链与官方模板

| 能力项 | 状态 | 已有自动化覆盖 | 当前缺口 / 未测到位之处 |
|---|---|---|---|
| `init --plan` / `--write`（接线预览、冲突拒绝、中断恢复） | ✅ | 单测 `init-plan.test.ts` / `init-plan-cli.test.ts` | — |
| `explain` / `check-pages` / `port` / `doctor`（离线源码预检 + 站点巡检） | ✅ | 单测 `cli.test.ts` / `commands.test.ts` / `doctor*.test.ts` / `check-pages-manifest.test.ts` + CI `prod-e2e` 真实 NGINX `fulgurjs doctor` 巡检（GAP-08） | — |
| `create` 脚手架与 5 套官方模板版本/锁文件门禁 | ✅ | 单测 `create.test.ts` / `template-version-gate.test.ts` + `check-template-versions.mjs` + `test:examples` + `tarball` CI `fulgurjs create vue-vue` 落盘冒烟（GAP-09） | 脚手架落盘后尚未在 CI 内额外执行完整 `pnpm install` + 浏览器启动 |

### 2.9 环境与跨平台兼容

| 维度 | 状态 | 当前 CI 实测范围 | 当前缺口 |
|---|---|---|---|
| Node.js | ✅ | Node `18.20.8` / `20.19.0` / `24.x` | — |
| Vite | ✅ | `5.1.8` / `6.4.3` / `7.3.6` / `8.3.2`（dev 全 4 线；prod 全覆盖 `6.4.3` / `7.3.6` / `8.3.2`） | — |
| 操作系统 | ✅ | Ubuntu 全量（16 项作业）+ Windows 全链路（构建/门禁/`catalog`+`dev-runner`+12 组单测+真实 Chromium 19 项 E2E） | macOS 依赖本地实测（云端 runner 成本高，未配置独立 macOS CI 作业） |
| 浏览器引擎 | ✅ | Playwright Desktop Chromium（全矩阵）+ Firefox + WebKit / Safari 同内核（`cross-browser` 作业每次 push 自动实测 38 项） | 旧版 Chromium 108 无法在云端 runner 安装，按需在本机兼容性环境实测 |

### 2.10 明确不支持或由业务侧负责的边界（不纳入插件测试范围）

- **SSR / SSG 服务端渲染**：插件仅支持客户端构建（检测到 `build.ssr` 时显式告警停用）。
- **强隔离 JS/CSS 沙箱**：模块联邦设计为同 realm 共享运行时，不提供 Proxy 沙箱或 Shadow DOM 样式硬隔离（详见 [沙箱边界审计](../../maintainers/沙箱边界审计.md)）。
- **事件处理器与任意异步回调内部异常**：Vue/React 错误边界及 `MFU-020` 不覆盖按钮 `onClick` 或 `setTimeout` 内的业务代码异常。

---

## 三、测试缺口补齐优先级（Roadmap）

为了把上面的 `🟡` 逐步收敛为 `✅`，按对真实业务故障的影响度排序：

| 优先级 | 缺口编号 | 状态 | 自动化测试项 | 落点 |
|---|---|---|---|---|
| **P0** | GAP-01 | ✅ 已闭环 | 5 类白屏哨兵（`idle` / `pending` / `0px 塌陷` / `空容器` / `Vue 子路由 404`）+ `display: none` 防误报真实浏览器 E2E | `e2e/tests/dev-inspect.spec.ts`（纳入 `vite5` & `e2e` CI） |
| **P0** | GAP-02 | ✅ 已闭环 | `/@fulgurjs-inspect` 浏览器访问、在线探针、JSON 接口、`window.open` 运行态联动 E2E | `e2e/tests/dev-inspect.spec.ts` |
| **P0** | GAP-03 | ✅ 已闭环 | 新版折叠 `<details>` 错误卡片点击展开、Vue `renderErrorComponent: true` 点击重试恢复、跨端口 `MFU-034` 原码保留 E2E | `e2e/tests/dev-inspect.spec.ts` |
| **P0** | GAP-04 | ✅ 已闭环 | Vue / React 自动会话 `session` 换号、登出、刷新恢复真实浏览器 E2E | `e2e/tests/dev-inspect.spec.ts` |
| **P0** | GAP-05 | ✅ 已闭环 | 激活态与任务守卫（`active` / `onActiveChange` / `capture` / `createScope` A→B→A）真实浏览器 E2E | `e2e/tests/dev-inspect.spec.ts` |
| **P1** | GAP-06 | ✅ 已闭环 | `window.__FULGURJS_INFO__.errors` 真实网络故障记录与敏感参数脱敏浏览器断言 | `e2e/tests/dev-inspect.spec.ts` |
| **P1** | GAP-07 | ✅ 已闭环 | 远程 CSS 预加载 503 清理、`MFU-007` 上报与 `fulgurjs_retry=1` 恢复真实 NGINX 浏览器 E2E | `e2e/tests/prod.spec.ts` |
| **P1** | GAP-08 | ✅ 已闭环 | `fulgurjs doctor --base <URL>` 在 `prod-e2e` 真实隔离 NGINX 站点上跑端到端巡检 | `.github/workflows/ci.yml` (`prod-e2e`) |
| **P1** | GAP-09 | ✅ 已闭环 | `fulgurjs create vue-vue` 正式打包产物 CLI 脚手架落盘冒烟 | `e2e/scripts/pack-smoke.mjs`（`tarball` CI） |
| **P1** | GAP-10 | ✅ 已闭环 | `prod-e2e` 矩阵补齐 Vite `7.3.6` | `.github/workflows/ci.yml` (`prod-e2e`) |
| **P2** | GAP-11 | ✅ 已闭环 | Windows CI 补齐 `dev-runner.test.mjs` 与真实 Chromium 19 项浏览器 E2E | `.github/workflows/ci.yml` (`windows-compat`) |
| **P2** | GAP-12 | ✅ 已闭环 | Firefox / WebKit 跨内核真实浏览器 E2E（每次 push 自动运行 38 项）+ 真实浏览器 30 轮挂卸稳定性与 DOM 泄漏检查 | `.github/workflows/ci.yml` (`cross-browser`) & `e2e/tests/dev-inspect.spec.ts` |
| **P2** | GAP-13 | ✅ 已闭环 | 同框架 Vue×Vue URL 同步、`defineApplication` 独立/桥接对比、`MFU-016` 封锁、同名 `registerRemote` 动态切源、`MFU-019` 双 Vue 检测、跨源 CDN 灰度切换与回滚 | `e2e/tests/dev-inspect.spec.ts` & `e2e/tests/prod.spec.ts` |

---

## 四、每次发版防回归检查清单

每次代码修改准备发版前，按以下清单逐项核对，**任何一项红灯均不得打 Release**：

1. **本地全量验证**（改动后、提交前必跑）：
   ```bash
   npm --prefix packages/plugin run build
   npm --prefix packages/plugin test
   npm --prefix packages/plugin run typecheck
   npm --prefix packages/plugin run typecheck:latest
   npm run test:examples
   SKIP_PLUGIN_BUILD=1 node e2e/scripts/pack-smoke.mjs
   ```
2. **远端 CI 全绿**：等待 `test`、`examples-catalog`、`vite5`、`e2e (6/7/8)`、`prod-e2e (6/7/8)`、`cross-browser (Firefox+WebKit)`、`bridge-versions (6/8)`、`tarball`、`node-vite-compat (4 组)`、`windows-compat` 全部为 `success`。
3. **涉及 `🟡` / `⚪` 区域的强约束**：若本次改动触及上表标注 `🟡` 或 `⚪` 的功能，必须优先补充真实浏览器 E2E 用例（将其升级为 `✅`）或附带真实运行态复测证据，并同步更新本文档矩阵。
4. **发布后闭环核验**：确认 `publish.yml` 绿灯、`npm view @fulgurjs/federation@<版本>` 线上元数据/完整性/provenance 可查，随后同步 5 套官方模板 `pnpm-lock.yaml` 并通过 `node packages/plugin/scripts/check-template-versions.mjs --check-repo-lockfile`。
