# @fulgurjs/federation

**Let one Vite app use components, pages, functions — or entire sub apps — provided by another.**

For example: a main system loads an independently deployed approval page, a Vue page embeds a React sub app, or several apps share one copy of a dependency. Providers and consumers can live in separate repos and build/deploy independently. Supports Vue 3 and React 18/19 on Vite 5.1–8.

[简体中文](https://github.com/chenmingye/fulgurjs-federation/blob/master/README.md) ｜ **[Documentation center](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/README.md)** (Chinese [docs/zh](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/zh/README.md) · English [docs/en](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/README.md))


Preserve existing startup and reuse initialization; see [existing application integration and preflight](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/guide/existing-apps.md).

**Expose original components directly. Complete applications preserve business startup and reuse initialization; relocating main, duplicating UI registration and adding Provider wrappers are not default requirements.**

For existing projects, `fulgurjs init --plan` previews wiring and `--write` explicitly applies it. Complex business assembly remains an explicit manual task. Unified `/vue` and `/react` imports support tree shaking without internal import paths.

For an existing complete application, follow [one end-to-end integration path](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/guide/first-integration.md) before consulting individual APIs.

## Quick start

**New project** (recommended): scaffold a fully runnable federation workspace from a template:

```bash
npx @fulgurjs/federation create vue-vue --dir my-federation
cd my-federation
pnpm dev
```

**Existing project**: install the package, register the plugin in `vite.config.ts`, and import from the unified entry for your framework:

```bash
npm add @fulgurjs/federation
```

```ts
// vite.config.ts — build config uses the package root
import federation from '@fulgurjs/federation'

export default {
  plugins: [
    // Keep the existing framework plugins.
    federation({
      name: 'host',
      remotes: { 'remote-a': { dev: 'http://localhost:5174', prod: '/remote-a' } },
      shared: { vue: { singleton: true } },
    }),
  ],
}
```

```ts
// Vue app code imports from @fulgurjs/federation/vue
import { loadRemote, remoteComponent } from '@fulgurjs/federation/vue'
const RemoteButton = remoteComponent('remote-a/Button')
const math = await loadRemote('remote-a/math')
```

```tsx
// React app code imports from @fulgurjs/federation/react
import { remoteComponent, useLoadRemote, RemoteErrorBoundary } from '@fulgurjs/federation/react'
```

```ts
// Framework-agnostic browser modules: @fulgurjs/federation/runtime (zero Vue/React)
import { loadRemote, loadShare } from '@fulgurjs/federation/runtime'
```

The configuration above illustrates wiring an existing Vue consumer: preserve its Vite/Vue plugins and business settings. remote-a must really expose ./Button and ./math and be running/deployed at the configured addresses, including its actual base. React consumers use their own shared runtime and /react APIs. Use full-app bridging for cross-framework UI, not direct rendering of another framework’s component. For a complete runnable project, use create above.

## Import entries

| Where | Entry |
|---|---|
| Vite config, `FederationOptions` types | `@fulgurjs/federation` |
| Vue app code (components/pages/bridge/router sync) | `@fulgurjs/federation/vue` |
| React app code (components/pages/bridge/router sync) | `@fulgurjs/federation/react` |
| Framework-agnostic browser modules | `@fulgurjs/federation/runtime` |

Rule of thumb: import from the entry of the framework your app runs on; framework-agnostic TS modules from `/runtime`; Vite config from the package root.

## Capabilities

- **Components & modules**: `remoteComponent` (Vue/React; Vue supports `renderErrorComponent: true` built-in render-error fallback card), `useLoadRemote`, `RemoteErrorBoundary`, `loadRemote` — explicit collapsible retryable error cards, no silent fallbacks.
- **Per-page pages**: `definePages` + `createHostPages` (host route table → remote pages) with CLI `check-pages` contract checks.
- **Full sub app bridge**: `defineApplication` (shared standalone/bridge assembly; custom contracts can use `defineBridgeApp`) + `createVueBridgeApp` / `createReactBridgeApp` (host; both Vue and React support automatic `session` identity getters); mount/unmount, session epochs, unmount-failure container quarantine.
- **URL sync**: `createVueBridgeNavigation` / `createReactBridgeNavigation` (host) + Vue factory returning `{ app, router }` / `createReactBridgeRouter` (child); deep-link refresh, guard cancellation, query/hash preservation.
- **Dev white-screen diagnostics**: built-in `/@fulgurjs-inspect` visual health panel, 5 automatic white-screen sentinels (`idle` / `pending` / `0px` height collapse / empty visible container / Vue child route 404, ignoring `display: none` hidden tabs), and one-line `window.__FULGURJS_DIAGNOSE__()`; zero bytes in production builds.
- **Shared dependencies**: singleton / requiredVersion / strictVersion / shareScope / eager, sync & async negotiation, React 18/19 multi-version isolation.
- **Remote types**: providers ship distributable declarations with the build (real SFC props/generics/overloads), hosts sync automatically in dev — plain imports and `loadRemote`/`remoteComponent`/bridge factories share one set of types, misspelled entries fail at compile time; the `types` CLI command syncs and validates for CI before typecheck. Dev generates within public-contract boundaries and fails explicitly on unsupported extraction or budget overflow without an automatic full scan; `dts.devCheck: "implementation"` enables full static implementation checking. Production build and CLI always check original source; available types do not prove application implementation correctness.
- **CLI**: `create` / `init` / `explain` / `types` / `check-pages` / `doctor` / `port`.
- **Full CI verification matrix**: 18 CI jobs covering Vite 5–8 dev & prod, Chromium / Firefox / WebKit cross-browser, native Windows compatibility, Nginx deployment doctor checks, and package smoke tests — see [Test coverage matrix](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/reference/test-coverage.md).

## Documentation

| Need | Entry |
|---|---|
| Architecture / execution flows | [Architecture diagrams](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/guide/architecture.md) |
| New project / existing project | [Getting started](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/guide/getting-started.md) |
| Vue/React components & plain modules | [Components & modules](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/guide/components-and-modules.md) |
| Full sub apps / cross-framework nesting | [App bridge](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/guide/app-bridge.md) |
| Router sync / deep links | [URL sync](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/guide/url-sync.md) |
| All options & defaults | [Configuration](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/reference/configuration.md) |
| Full API signatures & semantics | [API reference](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/reference/api.md) |
| CLI commands & exit codes | [CLI reference](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/reference/cli.md) |
| Error codes (symptom/cause/fix) | [Error code table](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/reference/errors.md) |
| Test coverage & verification matrix | [Test coverage matrix](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/reference/test-coverage.md) |
| Troubleshooting / compatibility | [Troubleshooting](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/en/troubleshooting/README.md) |
| Templates & demos | [Examples overview](https://github.com/chenmingye/fulgurjs-federation/blob/master/examples/README.md) |

## Examples

Five complete templates (`vue-vue` / `react-react` / `vue-host-react-remote` / `react-host-vue-remote` / `showcase`) plus feature demos live in [examples/](https://github.com/chenmingye/fulgurjs-federation/blob/master/examples/README.md). Each can be copied out and installed standalone.

## Contributing & security

- See [CONTRIBUTING.md](https://github.com/chenmingye/fulgurjs-federation/blob/master/CONTRIBUTING.md); architecture and release process live in [docs/maintainers/](https://github.com/chenmingye/fulgurjs-federation/blob/master/docs/maintainers/README.md).
- Please report security issues privately via [SECURITY.md](https://github.com/chenmingye/fulgurjs-federation/blob/master/SECURITY.md).

## License

[MIT](https://github.com/chenmingye/fulgurjs-federation/blob/master/LICENSE)
