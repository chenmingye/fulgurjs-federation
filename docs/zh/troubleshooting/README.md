# 按症状找问题

> 先对症状，再跳对应错误码与修法。所有错误码的完整三段式见[错误码总表](../reference/errors.md)；支持范围与版本边界见[兼容性](compatibility.md)。

## 远程加载失败

| 症状 | 先检查 | 深入 |
|---|---|---|
| dev 下首次加载报 manifest 拉取失败（`DEV-001`） | 远程 dev server 是否启动；`remotes[*].dev` 地址与端口 | dev 模式体检：`npx @fulgurjs/federation doctor --base http://localhost:<远程端口> --apps <子目录> --dev` |
| dev 提示端口无监听（`DEV-005`） | 远程是否改过端口而宿主未同步 | [改端口四处清单](../guide/examples.md#改端口的固定清单) |
| prod 下加载失败（`MFU-001`） | remoteEntry 是否 200、是否 JS 形态、CORS、no-cache | `npx @fulgurjs/federation doctor --base <站点> --apps <子目录,...>`；[部署指南](../guide/deployment.md) |
| 报自报名不一致（`MFU-002`） | remotes 键与容器自报名 | 字符串 `'自报名@url'` 写法显式重命名 |
| 报未知远程（`MFU-008`） | spec 前缀与 remotes 键拼写 | 动态远程先 `registerRemote` |
| 报模块未被 exposes（`MFU-006`） | `远程名/exposes 键` 是否对应 | `npx @fulgurjs/federation check-pages`（逐页接入宿主）批量核对 |
| 加载到了但没有任何导出（`MFU-009`） | expose 目标文件的导出 | 补导出 |
| 重试/熔断行为 | `timeout`/`retries`/`fallback`/`breaker` 配置 | [配置参考 · remotes](../reference/configuration.md#remotes-的四种形态) |
| 静态依赖曾失败，服务恢复后仍失败 | 浏览器缓存了依赖 URL 的失败记录 | 默认错误占位的「刷新页面重试」（保留当前地址整页刷新）；[已知边界](../reference/api.md#vue-版fulgurjsfederationvue) |

## 白屏 / 页面渲染异常

| 症状 | 先检查 | 深入 |
|---|---|---|
| dev 白屏、`Cannot destructure property 'node'` 类报错 | UMD/CJS 依赖被移出预构建 | 放回 `optimizeDeps.include`（`DEV-004`） |
| 页面渲染回旧逻辑 / 门面 404（`DEV-009`） | `.vite` 缓存漂移（常发于插件升级后） | `rm -rf node_modules/.vite` + 重启 dev server + 换浏览器 profile |
| 首次预构建伴随504/"ce"/重载（`DEV-010`） | 新依赖发现可触发重新优化，不能仅凭提示排除故障 | 保留请求与优化日志，确认页面就绪再验证；持续空白必须定位 |
| 双 Vue/双 React 崩溃（Invalid hook call / 'ce'） | shared 缺 `singleton: true`；或多版本未隔离 | [共享依赖](../guide/sharing.md)；React 18/19 分 scope（`MFU-010`） |
| 宿主/远程插件版本不一致（`DEV-006`） | 各应用 @fulgurjs/federation 版本 | 统一版本 |
| 远程页面独立直开白屏（`CC-002`） | 页面被绕过宿主直接访问 | 经宿主联邦加载 |
| JS 请求被兜成 HTML（doctor FAIL） | nginx 深链回退过宽 | 为静态资源加精确匹配；[部署指南 · SPA 回退](../guide/deployment.md#spa-回退绝不把-js-请求兜成-html) |
| 宿主白屏，console 见远程组件 setup/render 抛错（Vue） | 远程组件**渲染期**错误按 Vue 语义向宿主组件树传播——`remoteComponent` 的错误占位只覆盖**加载期**失败，不吞渲染错误 | 修复远程组件自身；宿主可配 `app.config.errorHandler` 或在外层 `onErrorCaptured` 做应用级兜底（React 侧由 `RemoteErrorBoundary`/内置边界承担该层） |
| 远程组件渲染成功但字符串标签（如 `<a-divider>`）成无样式死元素 | 消费方 app 未注册该全局组件 | 远程在 setup 模块声明 `globalComponents`（`remoteComponent` 消费时自动安装）；[API 参考 · setup/onSession](../reference/api.md#setuponsession-远程初始化生命周期) |
| 给 shared 依赖加 ESM 别名后构建报 `xxx.default.extend is not a function` | prod rollup 双重 interop | **build 必删**该别名；dev 侧若该依赖已移出预构建，其 CJS 子路径需 dev 专用别名兜住（`command==='serve'` 才注入） |
| 远程页面（exposes 目标文件）静态导入运行时，担心双实例 | — | 直接静态导入即可——插件自动改写为惰性单例代理，远程与宿主写法完全一致 |
| 保活页每次进出都重挂 / 状态丢失 | keepAlive include 名与解析后组件名不一致 | 核对 keepAliveNames 用法与解析后组件名一致 |

## 共享版本冲突

| 症状 | 先检查 | 深入 |
|---|---|---|
| `MFU-003` strictVersion 抛错 | 协商版本 vs `requiredVersion` | 对齐依赖版本，或显式放宽（确认兼容） |
| `MFU-010` 单例版本不满足告警 | 最终选中版本与某消费方要求 | 统一版本；确认告警可接受；不能接受就分 shareScope |
| `MFU-004` 共享缺失且无 fallback | 提供方是否声明该 shared 键；加载顺序 | 自定义入口先 `await loadShare` 再导入消费者 |
| 双版本组件库 CSS 互相覆盖 | `:root` 变量后加载覆盖先加载 | 主流版本变量一致则无感；升级时留意；[沙箱边界审计](../../maintainers/沙箱边界审计.md) |
| React 18/19 同页需求 | singleton 不能让 18/19 兼容 | 分 shareScope 隔离整组依赖及消费者；[版本隔离示例](../guide/sharing.md#sharescope分组隔离react-1819-同页隔离) |
| doctor 报 shared 版本 skew WARN | 各应用 manifest.shared 同键版本对比 | 统一依赖版本；singleton 场景确认告警可接受 |

## URL 前缀 / 路由同步

| 症状 | 先检查 | 深入 |
|---|---|---|
| 详情导航把子应用卸载 | 宿主路由没有后缀匹配接住子路径 | 宿主路由声明 `/approval/:pathMatch(.*)*`（Vue）或 `/approval/*`（React）；[URL 同步](../guide/url-sync.md) |
| 刷新后子应用回到首页 | 子应用未声明 `{ routing: true }`（`MFU-031`） | 两端都配置：宿主传 `routing`，子应用声明协议并接线 |
| 拼出 `/erp/erp/...` 双前缀 | 部署 base 与 bridge basePath 分层混淆 | Vite base/Router base 承担部署前缀，`basePath` 只写业务路径 |
| 守卫拒绝后 URL 变了/子应用跳了 | 取消语义未生效 | 端口观察真实 NavigationFailure/blocker；`canNavigate` 只是提前拒绝 |
| `MFU-030` basePath 非法/前缀重叠 | basePath 空/根/带 query·hash·通配；同页重叠 | 静态绝对路径；同页实例前缀不重叠 |
| `MFU-032` 非法导航 | 子应用导航越界自身前缀，或目标已含 basePath（宿主 URL 出现 `/x/x/...` 重复前缀） | 子应用只导航自己 basePath 内的**逻辑路径**（不含 basePath）；错误信息给出应改用的目标 |
| `MFU-033` 同步失败/重定向环 | 守卫异常或子应用路由循环重定向 | 修守卫；排查子应用路由定义 |
| query/hash 参数丢失 | 适配器二次编解码 | 位置三段全等是内置契约；自定义导航端口不要二次 decode/encode |

## 缓存 / 部署后旧版本

| 症状 | 先检查 | 深入 |
|---|---|---|
| 重部署后旧 hash chunk 404、全站失败 | remoteEntry 被配了 immutable 长缓存 | 三文件（remoteEntry/manifest/index.html）改 `no-cache`；doctor 对 immutable FAIL |
| 偶发部分资源 404 | 发布窗口清了旧 chunk | 在原 URL 保留旧页面仍引用的 chunk；新资源先上传再切入口，不对服务目录直接 --delete |
| 资源 200 但内容是 HTML | 回退吞 JS（状态码假象） | doctor 的 chunk 形态检查会拦；修 nginx 回退规则 |
| pnpm 装 tarball 后 `Cannot find module '@fulgurjs/federation'` | 软链断链 | 重新安装并验证目录可达 |
| 页面 404/401 资源报错，业务接口后端未实现 | 后端缺端点 | 核对真实接口、代理前缀和权限；保留实际失败并明确后端缺失，不能用空 200 伪装成功 |
| e2e 偶发被弹回登录页 | 登录异步链未完成就断言 | 等「登录表单消失」而非固定秒数；慢链留足超时 |

## 类型获取失败 / IDE 问题

| 症状 | 先检查 | 深入 |
|---|---|---|
| `remote-a/X` 导入无类型提示 | `dts` 是否被关闭；生成目录是否在 tsconfig include 内 | `dts` 默认开；生成物在 `src/fulgurjs/types/`（无 src 布局 `.fulgurjs/types`） |
| 远程类型提示未提供（TYP-004） | 远程是旧版本插件或配置了 `dts: false` | 页面正常运行；要精确类型请升级远程并保持 `dts: true`，宿主动态字符串走 unknown 边界 |
| ts(2307) 找不到 `@fulgurjs/federation/*` | IDE TS 服务缓存旧包 | `Restart TS Server`（⌘⇧P）或重开窗口 |
| 类型缺失或不生效（TYP-006） | 生成目录未被应用 tsconfig include 覆盖（exclude 或严格 `files` 白名单） | 按 TYP-006 给出的最小修法补 include；默认目录在 `src` 下无需配置 |
| React 精确类型不生效 | 声明未同步或未被有效 tsconfig 收录 | 保持 dts 开启，先运行 fulgurjs types，再按 TYP-006 修正 include；[当前类型机制](../reference/api.md#远程类型自动生成与同步) |

## 桥接 / 会话

| 症状 | 先检查 | 深入 |
|---|---|---|
| `MFU-015` 契约非法 | `./bridge` 是否用 `defineBridgeApp` 默认导出 | [子应用桥接](../guide/app-bridge.md#子应用侧definebridgeapp) |
| `MFU-016` 挂载/卸载失败 | `details.phase`；子应用原始错误 | mount 失败先清理再抛；unmount 抛错容器被持久封锁，整页刷新恢复 |
| `MFU-017` 会话不一致 | sessionKey 三态用法；同页多实例代次 | [会话触发表](../guide/app-bridge.md#会话sessionkey与-appcontext) |
| `MFU-013` 缺 sessionKey | 远程声明了 onSession 但宿主没给登录代次 | Vue 常规用 session 身份 getter；React/显式模式传同页统一的非敏感 sessionKey，禁止用 token |
| 换 props 子应用不更新 | appProps 是挂载快照（by design） | 稳定回调 / 共享 store / 换 key 重挂；[快照语义](../guide/app-bridge.md#appprops-快照语义重要) |
| 登出后子应用残留 | `sessionKey→null` 未传或缓存的私有页面未移除 | null 立即卸载；宿主 `clearAppContext()` 并移除缓存页 |
| 子应用卸载后定时器/监听重复 | 页面全局副作用未清理 | [卸载清理清单](../guide/remote-pages.md#页面卸载清理清单) |

## 通用排查工具

```bash
npx @fulgurjs/federation explain          # 配置期：角色/remotes/exposes/shared/加载链
npx @fulgurjs/federation check-pages      # 逐页接入宿主：页面表 ↔ 远程 exposes
npx @fulgurjs/federation doctor --base <URL> --apps <子目录,...>   # 部署面体检（CI 可用退出码 1）
```

浏览器侧：`window.__FULGURJS_INFO__`（各 remote 状态/耗时/setup 阶段及最近 50 条错误摘要）、`window.__FULGURJS_SCOPE__`（shared 协商）、`window.__FULGURJS_APP_CONFIG__`（AppContext 镜像）、`fulgurjs:error` 事件。

开发态排障（零生产体积开销）：浏览器访问 `<base>/@fulgurjs-inspect` 可打开内置诊断面板实时探测所有远程连通性；在业务页控制台执行 `window.__FULGURJS_DIAGNOSE__()` 可一键打印桥接容器尺寸/状态/白屏嫌疑、共享依赖表与最近错误。开发态自动开启白屏哨兵，当桥接容器长期 `idle`/`pending`、挂载后高度塌陷为 `0px` 或容器无可见内容（如子路由 404）时会在控制台自动输出中文提示。
