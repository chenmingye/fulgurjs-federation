# Test Coverage and Regression Verification Matrix

> This document transparently tracks the automated verification status of every public capability in `@fulgurjs/federation`: **what is automatically guarded by GitHub Actions CI, what is only partially covered by unit/jsdom tests, and what is not yet automated**.
>
> Policy: **only real automated tests and CI pipelines count as regression protection.** Unit tests do not substitute for real browser E2E, and one-off manual checks do not count as permanent CI coverage. Update this matrix whenever a feature or test suite changes.

## Status legend

| Badge | Meaning | Regression protection |
|---|---|---|
| ✅ Fully guarded in CI | Covered by both unit tests and real-browser Playwright E2E (dev / prod or multi-Vite matrix) on every push/PR in GitHub Actions | High: regressions fail CI and block merge/release |
| 🟡 Partially covered | Covered by Vitest unit / jsdom tests or static gates, but **not yet exercised in GitHub Actions Playwright Chromium E2E** (or only on a subset of frameworks/Vite versions) | Medium: core logic is verified, while real browser CSS, cross-origin bundles, or third-party Vite middleware chains may still slip |
| ⚪ Not automated in CI | Not executed automatically in CI (relies on ad-hoc manual verification, or explicitly outside supported scope) | Low: verify manually before release or add automated coverage first |

---

## 1. Automated CI Pipelines

Every push to `master`, pull request, and GitHub Release executes the following workflows (defined in [`.github/workflows/ci.yml`](../../../.github/workflows/ci.yml) and [`.github/workflows/publish.yml`](../../../.github/workflows/publish.yml)):

| CI job | Runner & versions | What actually runs | Protects |
|---|---|---|---|
| `test` | Ubuntu · Node 24 | `npm run build` (gzip / tree-shaking / 3-way error-code / template-version gates) + Jeecg TinyMCE lifecycle regression + full Vitest suite (117+ files / 1240+ tests) + `tsc` (pinned TS & latest TS) | Core logic, bundle budgets, public types, error-code parity |
| `examples-catalog` | Ubuntu · Node 24 | `npm run test:examples` (catalog parity, relative links, port parity, launcher failure & process-tree cleanup) | Standalone copyability of all 5 templates and demos |
| `vite5` | Ubuntu · Node 24 · Vite `5.1.8` | 10 Playwright dev/fault/bridge/router/dev-inspect Chromium E2E suites (94 tests) | Minimum supported Vite 5.1 baseline |
| `e2e` | Ubuntu · Node 24 · Vite `6.4.3` / `7.3.6` / `8.3.2` | 10 Playwright dev/fault/bridge/router/dev-inspect Chromium E2E suites (94 tests) | Vue/React dev flows, fault recovery, cross- & same-framework bridges, URL sync, white-screen sentinel & 30-round stability |
| `prod-e2e` | Ubuntu · Node 24 · Vite `6.4.3` / `7.3.6` / `8.3.2` + isolated NGINX | Production build + dual-port real NGINX + live `fulgurjs doctor` + `prod` / `prod-react` / `bridge-prod` browser E2E (36 tests) | Rollup / Rolldown output, SPA fallback, CSS 503 recovery, cross-origin CDN rollout/rollback, retry cache-busting & site diagnostics |
| `cross-browser` | Ubuntu · Node 24 · Firefox + WebKit | `firefox-smoke` + `webkit-smoke` (38 non-Chromium real browser E2E tests) | Firefox & Safari (WebKit) cross-engine compatibility |
| `bridge-versions` | Ubuntu · Node 24 · Vite `6.4.3` / `8.3.2` | `examples/demos/react-versions` (dev + prod browser acceptance) | React 18/19 multi-version isolation and Vue-host mixed bridges |
| `tarball` | Ubuntu · Node 24 | `e2e/scripts/pack-smoke.mjs` (`npm pack` tarball installed in a clean temp consumer: exports, types, Vue+React dev/build, `fulgurjs create vue-vue` scaffolding) | Published tarball integrity without `link:` dependencies & CLI template creation |
| `node-vite-compat` | Node `18.20.8`×Vite `5.1.8`/`6.4.3`; Node `20.19.0`×Vite `7.3.6`/`8.3.2` | `e2e/scripts/node-vite-compat-smoke.mjs` | Supported Node × Vite installation and dual-app loading |
| `windows-compat` | Windows · Node 24 | Full build + all gates + `catalog.test.mjs` + `dev-runner.test.mjs` + 12 core unit suites + Windows Chromium 19-test E2E | Windows paths, symlinks/junctions, dev launcher & real browser flows |
| `publish` | Triggered by GitHub Release | Build + gates + full unit tests + tag/version match check + OIDC `--provenance` npm publish | Prevents broken or version-mismatched packages from reaching npm |

---

## 2. Capability-by-Capability Coverage Matrix

### 2.1 Module Loading & Component Consumption (Vue / React / Plain TS)

| Capability | Status | Automated coverage | Known gaps |
|---|---|---|---|
| `loadRemote` plain TS/JS modules (including cross-framework plain modules) | ✅ | `runtime.test.ts` + Playwright `dev.spec.ts` / `react-dev.spec.ts` (R12) / `prod*.spec.ts` | None notable |
| Vue `remoteComponent` rendering, props, events, KeepAlive, HMR | ✅ | `vue.test.ts` / `vue-recovery.test.ts` + Playwright `dev.spec.ts` / `prod.spec.ts` | — |
| React `remoteComponent` rendering, ref, Hooks, Context, Fast Refresh | ✅ | `react-adapter.test.ts` + Playwright `react-dev.spec.ts` / `react-prod.spec.ts` | — |
| React `useLoadRemote` race guards, spec switching, reload, unmount cancellation | ✅ | `react-adapter.test.ts` + Playwright `react-dev.spec.ts` (R09) / `react-prod.spec.ts` | — |
| Per-page integration (`definePages` + `createHostPages` / `createReactHostPages`) | ✅ | `pages.test.ts` / `host-pages*.test.ts` + Playwright `dev.spec.ts` / `react-dev.spec.ts` (R03) / `prod*.spec.ts` | — |
| Remote `setup` / `onSession`, global components/directives, `pageProviders` | ✅ | `setup-feature.test.ts` / `global-components.test.ts` + Playwright `dev.spec.ts` / `react-dev.spec.ts` (R06/R07) / `prod*.spec.ts` | — |
| Remote CSS preload failure `<link>` cleanup, `MFU-007` reporting & `fulgurjs_retry` recovery | ✅ | `runtime-preload.test.ts` + real NGINX Playwright `prod.spec.ts` (GAP-07: 503 cleanup + `fulgurjs_retry=1` recovery) | — |
| Same-name remote re-registration (`registerRemote` target switch epoch isolation) | ✅ | `runtime.test.ts` / `lifecycle.test.ts` + Playwright `dev-inspect.spec.ts` (same remote name switched from `5101` to `5103` with zero stale cache) | — |
| Entry tree-shaking & cross-framework isolation | ✅ | `check-tree-shaking.mjs` (real esbuild bundle gate) + `runtime-entry-graph.test.ts` | — |

### 2.2 Shared Dependency Negotiation

| Capability | Status | Automated coverage | Known gaps |
|---|---|---|---|
| `singleton` / `requiredVersion` / `strictVersion` / `shareScope` / `eager` | ✅ | `share-selection.test.ts` / `semver.test.ts` / `sync-facade-exec.test.ts` + Playwright `dev.spec.ts` / `prod.spec.ts` / `bridge-versions` | — |
| Vite 8 Rolldown sync shared facade (anti-TLA cycle deadlock) | ✅ | `build-provider-cycle.test.ts` / `async-mark-repair.test.ts` + `prod-e2e (8.3.2)` | — |
| `unplugin-auto-import` post-plugin shared import rerouting | ✅ | `dev-auto-import.test.ts` + Playwright `dev.spec.ts` / `prod.spec.ts` (`host-auto` / `remote-auto`) | — |
| React 18 / 19 multi-version isolation & renderer identity | ✅ | `bridge-versions` CI job (Vite 6/8 × dev + prod real browser) | — |
| User `manualChunks` compatibility with shared facades | ✅ | `build-facade-chunk.test.ts` / `build-chunk-graph.test.ts` + `prod-e2e` | — |
| Vue runtime dual-instance detection (`MFU-019` compiled SFC import evidence) | ✅ | `diagnostics-vue-identity.test.ts` / `vue-runtime-evidence.test.ts` + Playwright `dev-inspect.spec.ts` (`host-vue@3.5` rendering `remote-b@3.4` triggers real `MFU-019`) | — |

### 2.3 Full Sub-App Bridge

| Capability | Status | Automated coverage | Known gaps |
|---|---|---|---|
| Vue host ↔ React child / React host ↔ Vue child mount & unmount | ✅ | `bridge.test.ts` / `bridge-host.test.ts` + Playwright `bridge-dev.spec.ts` / `bridge-react-dev.spec.ts` / `bridge-prod.spec.ts` | — |
| Multi-instance isolation, props snapshots, React StrictMode remount safety | ✅ | `bridge-multi-instance-lifecycle.test.ts` / `bridge-react-unmount-races.test.ts` + Playwright `bridge-*dev.spec.ts` | — |
| Manually controlled `sessionKey` (A → logout → B, stale async cancellation) | ✅ | `bridge-host.test.ts` + Playwright `bridge-dev.spec.ts` / `bridge-fault.spec.ts` / `bridge-prod.spec.ts` | — |
| Vue host automatic `session` + `sessionStorageKey` | ✅ | `bridge-session-auto.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-04: mount / reload reuse / switch user / logout clear) | — |
| React host automatic `session` + `sessionStorageKey` | ✅ | `bridge-session-auto-react.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-04: mount / reload reuse / switch user / logout clear) | — |
| Unified `defineApplication` (standalone + bridge shared assembly) | ✅ | `application-lifecycle.test.ts` / `application-react.test.ts` + Playwright `dev-inspect.spec.ts` (same `app-unified` verified in both standalone & bridged modes) | — |
| Activation & async task guards (`active` / `onActiveChange` / `capture` / `createScope` A→B→A) | ✅ | `bridge-multi-instance-lifecycle.test.ts` / `bridge-task-scope-aba.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-05) | — |
| Unmount-failure container quarantine (`MFU-016` blocked container) | ✅ | `bridge-host.test.ts` / `bridge-multi-instance-lifecycle.test.ts` + Playwright `dev-inspect.spec.ts` (retry hidden; relogin/switch never revives quarantined container) | — |
| Repeated mount/unmount stability | ✅ | `bridge-stability-30rounds.test.ts` + Playwright `dev-inspect.spec.ts` (30 consecutive real-browser cycles across Chromium/Firefox/WebKit, zero errors & bounded DOM nodes) | — |

### 2.4 Routing & URL Synchronization

| Capability | Status | Automated coverage | Known gaps |
|---|---|---|---|
| Vue host × React child two-way URL sync (deep links / refresh / history / query+hash / CJK) | ✅ | `bridge-router.test.ts` + Playwright `bridge-router.spec.ts` / `bridge-prod.spec.ts` (U08) | — |
| React host × Vue child two-way URL sync (including blocker cancellation) | ✅ | `bridge-router.test.ts` / `bridge-router-regressions.test.ts` + Playwright `bridge-router-react.spec.ts` | — |
| Same-framework (Vue host × Vue child) URL sync | ✅ | `bridge-router.test.ts` / `bridge-router-regressions.test.ts` + Playwright `dev-inspect.spec.ts` (deep link + query + hash, child nav, back, guard cancel) | — |
| Pure path utility `resolveBridgeRoutePath` | ✅ | `bridge-route-path.test.ts` + exercised on every navigation in `bridge-router*.spec.ts` & `dev-inspect.spec.ts` | — |

### 2.5 Error Experience, Recovery & Anti-White-Screen Diagnostics

| Capability | Status | Automated coverage | Known gaps |
|---|---|---|---|
| Default loading error card (plain summary + Retry + Reload page + collapsible `<details>`) | ✅ | `vue-recovery.test.ts` / `react-adapter.test.ts` / `bridge-host.test.ts` + Playwright `fault*.spec.ts` / `prod*.spec.ts` / `dev-inspect.spec.ts` (GAP-03) | — |
| 3-way error-code parity (source ⊆ registry = docs) & secret redaction | ✅ | `check-manual-codes.mjs` (build gate) + `code-registry.test.ts` / `diagnostic-redaction.test.ts` | — |
| Console error ring buffer `window.__FULGURJS_INFO__.errors` (last 50 redacted entries) | ✅ | `runtime.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-06: real fault recording & secret redaction) | — |
| Dev white-screen sentinel (4 checks: `idle` / `pending` / `0px height collapse` / `empty ready`) + `display: none` non-false-positive | ✅ | `dev-inspect.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-01, runs in `vite5` & `e2e` matrix) | — |
| Vue child unmatched route (`matched.length === 0`) white-screen warning | ✅ | `dev-inspect.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-01: cross-origin React host × Vue child) | — |
| Dev inspect dashboard `/@fulgurjs-inspect` (remote probes, JSON endpoint, `window.open` opener sync & SPA fallback coexistence) | ✅ | `dev-inspect-server.test.ts` (including `vite-plugin-html` stack order) + Playwright `dev-inspect.spec.ts` (GAP-02) | — |
| `window.__FULGURJS_DIAGNOSE__()` console diagnostic helper | ✅ | `dev-inspect.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-01) | — |
| Vue `MFU-020` render error visibility & `renderErrorComponent: true` built-in card recovery | ✅ | `vue-render-observation.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-03: render fault → click retry recovery) | — |
| Cross-app / cross-chunk `FgError` preservation (e.g. `MFU-034` not miswrapped as `MFU-016`) | ✅ | `dev-inspect.test.ts` + Playwright `dev-inspect.spec.ts` (GAP-03: real cross-origin React 5106 × Vue 5101) | — |

### 2.6 Remote Type Generation & Sync (DTS)

| Capability | Status | Automated coverage | Known gaps |
|---|---|---|---|
| Public-contract projection, TS/Vue/React declaration generation, `vue-tsc` 1.x/2.x/3.x | ✅ | `dts-contract.test.ts` / `dts-generate.test.ts` / `dts-vue-session.test.ts` / `dts-e2e.test.ts` | Build-time capability verified via real `tsc` / `vue-tsc` subprocesses |
| Cross-restart cache, watch scoping, symlink/junction realpath resolution | ✅ | `dts-cache*.test.ts` / `dts-realpath.test.ts` (including Windows CI) | — |
| Host dev type sync & `fulgurjs types` CLI | ✅ | `dts-sync.test.ts` / `dts-serve-real.test.ts` / `dts-cli.test.ts` | — |
| Multi-TS consumer checks (pinned TS / latest TS / node10 `typesVersions`) | ✅ | CI `typecheck` + `typecheck:latest` + `tarball` | — |

### 2.7 Production Build, Chunking & Gates

| Capability | Status | Automated coverage | Known gaps |
|---|---|---|---|
| Gzip size budgets (`runtime.js`, `react-adapter.js`, `bridge-host-*.js`, `bridge-router-*.js`) | ✅ | `scripts/check-gzip.mjs` (enforced on every build and CI) | — |
| Production `remoteEntry` retry cache-busting (`__fgR`) & chunk deduplication | ✅ | `prod-retry-helper.test.ts` + Playwright `prod.spec.ts` / `react-prod.spec.ts` (B1/B2/B3) | — |
| Multi-bundler production NGINX E2E (Rollup Vite 6/7 / Rolldown Vite 8) | ✅ | CI `prod-e2e (6.4.3, 7.3.6, 8.3.2)` (GAP-10 completed) | — |
| Cross-origin CDN, sub-path proxy & phased version rollout/rollback | ✅ | Dual-port isolated NGINX `prod.spec.ts` (separate CDN Origin + CORS + `no-cache` entry, full `v1 → v2 → rollback v1` E2E) | — |

### 2.8 CLI Toolchain & Official Templates

| Capability | Status | Automated coverage | Known gaps |
|---|---|---|---|
| `init --plan` / `--write` (preview, conflict refusal, rollback/recovery) | ✅ | `init-plan.test.ts` / `init-plan-cli.test.ts` | — |
| `explain` / `check-pages` / `port` / `doctor` (offline preflight & site checkup) | ✅ | `cli.test.ts` / `commands.test.ts` / `doctor*.test.ts` / `check-pages-manifest.test.ts` + live NGINX `fulgurjs doctor` in CI `prod-e2e` (GAP-08) | — |
| `create` scaffolding & 5 template version/lockfile gates | ✅ | `create.test.ts` / `template-version-gate.test.ts` + `check-template-versions.mjs` + `test:examples` + `tarball` CI `fulgurjs create vue-vue` scaffolding smoke (GAP-09) | Full `pnpm install` + browser launch on scaffolded template not yet run inside CI |

### 2.9 Environment & Platform Compatibility

| Dimension | Status | Verified in CI | Known gaps |
|---|---|---|---|
| Node.js | ✅ | Node `18.20.8` / `20.19.0` / `24.x` | — |
| Vite | ✅ | `5.1.8` / `6.4.3` / `7.3.6` / `8.3.2` (dev all 4; prod `6.4.3` / `7.3.6` / `8.3.2`) | — |
| OS | ✅ | Full Ubuntu (16 jobs) + Windows end-to-end (build/gates/`catalog`+`dev-runner`+12 unit suites+Windows Chromium 19-test E2E) | macOS verified locally (no dedicated macOS cloud CI runner) |
| Browser engines | ✅ | Playwright Desktop Chromium (full matrix) + Firefox + WebKit/Safari (`cross-browser` job runs 38 tests on every push) | Legacy Chromium 108 cannot be installed on GitHub runners; verified locally on demand |

### 2.10 Explicit Non-Goals (Out of Plugin Test Scope)

- **SSR / SSG**: Client-side builds only (`build.ssr` emits a warning and disables federation hooks).
- **Hard JS/CSS sandboxing**: Module Federation shares one browser realm by design (no Proxy sandbox or Shadow DOM enforcement).
- **Event handler / arbitrary async callback exceptions**: Vue/React render error boundaries (`MFU-020`) do not catch exceptions thrown inside DOM event listeners or detached timers.

---

## 3. Prioritized Coverage Gap Backlog

| Priority | Gap ID | Status | Automated verification | Location |
|---|---|---|---|---|
| **P0** | GAP-01 | ✅ Closed | Playwright E2E for all 5 white-screen checks (`idle` / `pending` / `0px collapse` / `empty ready` / `Vue child route 404`) + `display: none` non-false-positive | `e2e/tests/dev-inspect.spec.ts` (`vite5` & `e2e` CI) |
| **P0** | GAP-02 | ✅ Closed | Playwright E2E for `/@fulgurjs-inspect` remote probes, JSON endpoint, and `window.open` opener sync | `e2e/tests/dev-inspect.spec.ts` |
| **P0** | GAP-03 | ✅ Closed | Playwright E2E for collapsible `<details>` error cards, Vue `renderErrorComponent: true` retry recovery, and cross-origin `MFU-034` preservation | `e2e/tests/dev-inspect.spec.ts` |
| **P0** | GAP-04 | ✅ Closed | Playwright E2E for Vue & React automatic `session` (switch user, logout, refresh restore) | `e2e/tests/dev-inspect.spec.ts` |
| **P0** | GAP-05 | ✅ Closed | Playwright E2E for activation & task guards (`active` / `onActiveChange` / `capture` / `createScope` A→B→A) | `e2e/tests/dev-inspect.spec.ts` |
| **P1** | GAP-06 | ✅ Closed | Playwright assertion for `window.__FULGURJS_INFO__.errors` recording & redaction on real network faults | `e2e/tests/dev-inspect.spec.ts` |
| **P1** | GAP-07 | ✅ Closed | Playwright E2E for remote CSS preload 503 cleanup, `MFU-007` reporting & `fulgurjs_retry=1` recovery on live NGINX | `e2e/tests/prod.spec.ts` |
| **P1** | GAP-08 | ✅ Closed | Run `fulgurjs doctor --base <URL>` against the live isolated NGINX in `prod-e2e` | `.github/workflows/ci.yml` (`prod-e2e`) |
| **P1** | GAP-09 | ✅ Closed | CI tarball smoke running `fulgurjs create vue-vue --no-install` from the packed tarball | `e2e/scripts/pack-smoke.mjs` (`tarball` CI) |
| **P1** | GAP-10 | ✅ Closed | Add Vite `7.3.6` to `prod-e2e` matrix | `.github/workflows/ci.yml` (`prod-e2e`) |
| **P2** | GAP-11 | ✅ Closed | Windows CI `dev-runner.test.mjs` + 19-test real Chromium browser E2E | `.github/workflows/ci.yml` (`windows-compat`) |
| **P2** | GAP-12 | ✅ Closed | Firefox & WebKit cross-engine E2E (38 tests on every push) + 30-round real-browser mount/unmount DOM leak check | `.github/workflows/ci.yml` (`cross-browser`) & `e2e/tests/dev-inspect.spec.ts` |
| **P2** | GAP-13 | ✅ Closed | Same-framework Vue×Vue URL sync, `defineApplication` standalone vs bridge, `MFU-016` quarantine, dynamic `registerRemote` switch, `MFU-019` dual-Vue detection, and cross-origin CDN rollout/rollback | `e2e/tests/dev-inspect.spec.ts` & `e2e/tests/prod.spec.ts` |

---

## 4. Release Regression Checklist

Before cutting any release, every check below must pass with zero failures:

1. **Local verification**:
   ```bash
   npm --prefix packages/plugin run build
   npm --prefix packages/plugin test
   npm --prefix packages/plugin run typecheck
   npm --prefix packages/plugin run typecheck:latest
   npm run test:examples
   SKIP_PLUGIN_BUILD=1 node e2e/scripts/pack-smoke.mjs
   ```
2. **All GitHub Actions CI jobs green**: `test`, `examples-catalog`, `vite5`, `e2e (6/7/8)`, `prod-e2e (6/7/8)`, `cross-browser (Firefox+WebKit)`, `bridge-versions (6/8)`, `tarball`, `node-vite-compat (4 combinations)`, and `windows-compat`.
3. **Rule for `🟡` / `⚪` areas**: Any change touching a `🟡` or `⚪` capability should either promote it to `✅` by adding Playwright E2E coverage or document explicit runtime verification evidence, and update this matrix accordingly.
4. **Post-publish closure**: Verify `publish.yml` success, `npm view @fulgurjs/federation@<version>` dist-tag/integrity/provenance, then sync all 5 template lockfiles and pass `node packages/plugin/scripts/check-template-versions.mjs --check-repo-lockfile`.
