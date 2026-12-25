# API reference

> Config default values, public entries, and types are verified against the repository source and the published package declarations; for version changes see the [CHANGELOG](../../../CHANGELOG.md). Application code imports only the four public entries and never depends on `/internal/*`. Terminology: bridge = "mounting a child app into a DOM container provided by the host"; scope = "a group of shared dependencies".

## Entry overview

| Entry | Purpose | Export surface |
|---|---|---|
| `@fulgurjs/federation` (package root) | Vite config | the `federation(options)` plugin + the `FederationOptions` type (full field set in the [configuration reference](configuration.md)) |
| `@fulgurjs/federation/vue` | **The single entry for Vue apps** | full runtime + `provideAppContext`/`getAppContext`/`requireAppContext`/`clearAppContext` + `definePages`/`validatePages` + `remoteComponent` + `bindStoreToApp` + `createHostPages` + `defineApplication` + `defineBridgeApp` + `createVueBridgeApp` + `createVueBridgeNavigation` + `connectVueBridgeRouter`/`installVueBridgeRouter` + `createBridgeSession`/`hasBridgeMount` + `remoteSchema` |
| `@fulgurjs/federation/react` | **The single entry for React apps** | the same full runtime + context + pages (`createReactHostPages`) + `remoteComponent`/`useLoadRemote`/`RemoteErrorBoundary` + `defineApplication` + `defineBridgeApp` + `createReactBridgeApp` + `createReactBridgeNavigation` + `createReactBridgeRouter` + `remoteSchema` |
| `@fulgurjs/federation/runtime` | **Framework-agnostic** | full runtime (loadRemote/loadShare/initSharing/registerRemotes/registerShare/registerRemote/registerPlugins/preloadRemote/getContainer/getLoadedShare/pinLoadedShare/parseSpec/getRuntime/shareScopeMap/unwrapDefault/version/clearSessionState) + context + pages (`definePages`/`validatePages`) + `remoteSchema`; zero Vue/React/router dependency |

<a id="runtime-api"></a>

## Runtime API (shared by all three entries)

Host pages and expose target files (remote pages) — **any file** statically imports directly — the plugin guarantees there is exactly one runtime instance per page (imports inside remote pages are automatically rewritten into a lazy singleton delegation):

```ts
// Vue apps from /vue, React apps from /react, framework-agnostic modules from /runtime — same names, same semantics
import { loadRemote } from '@fulgurjs/federation/runtime'
```

> You can still bypass the proxy and grab the global singleton directly (equivalent, for debugging): `(globalThis as any).__FULGURJS_RUNTIME__`.
> TS note: `/runtime`'s types ship with the package and resolve directly through the package's `exports` and `typesVersions`; no `client` type shim is needed.

### Function table

| Function | Signature | Purpose / boundary |
|---|---|---|
| `loadRemote` | `loadRemote(spec, opts?) => Promise<registry-inferred module>` | Loads a remote module; typing comes from the [remote type registry](#entry-checks-for-the-string-apis-type-registry): synced literals get real module types, typos error, dynamic variables yield `unknown` (explicit `T` overrides). `spec = 'remoteName/./ExposeKey'` (`./` optional). When the remote has a `setup` configured, this is the **unified trigger** of the initialization lifecycle (after container init and before returning the module, setup/onSession run); `loadRemote('remote')` only fetches the container without running initialization. See opts below |
| `loadShare` | `(name: string, opts?) => Promise<namespace>` | Shared module negotiation (highest version wins / already-loaded first / singleton convergence). opts: `{ requiredVersion?, singleton?, strictVersion?, shareKey?, shareScope?, fallback? }` |
| `preloadRemote` | `(spec: string, opts?: { mode?: 'preload' \| 'prefetch' }) => Promise<void>` | `remote/Expose` preloads just that expose's chunk + CSS; passing only the remote name preloads all its exposes. `preload` waits for CSS `load`/`error` up to the remote's `timeout` (default 15000ms); `prefetch` is low-priority and returns immediately. **Only prefetches resources, never executes modules**, and does not trigger setup/onSession; on stylesheet error or timeout, plugin-owned failed `<link>` nodes, listeners, and timers are cleaned up and `MFU-007` is reported without blocking the app, allowing a subsequent retry (host-managed `<link>` nodes are never removed) |
| `getContainer` | `(name: string) => Promise<container>` | Fetches the remote container (triggers load + init), container protocol `{ name, init, get }`; **does not run setup/onSession**. Calling `container.get()` directly likewise guarantees no initialization — any load that needs the lifecycle goes through `loadRemote` |
| `registerRemote` / `registerRemotes` | `(config \| list) => void` | Registers remotes at runtime (promise remote / dynamic addresses). `RemoteConfig`: `{ name, entry, promise?, shareScope?, timeout?, retries?, fallback?, breaker? }`. Validation: `timeout` a finite positive, `retries` an integer 0..10, `breaker.threshold/resetMs` finite positives — illegal values **throw at registration time**. Re-registering the same target (`entry`/`promise`/`shareScope`/`fallback`/`manifestUrl` unchanged) refreshes `timeout`/`retries`/`breaker` while keeping the container, in-flight deduplication, and caches. Changing any target field resets container, module cache, setup/onSession, manifest cache, and debug state for the new target (late completion or failure from the old target never overwrites the new one), while preserving breaker counters. Already-mounted components and already-loaded shared instances (first-wins) are not replaced; new loads use the new target, and re-initializing the exact same container object under a different `shareScope` throws `MFU-005` |
| `registerShare` | `(scope, name, version, get, opts?) => void` | Manually registers a shared module (normally done automatically by the init module) |
| `initSharing` | `(scopeName?) => ShareScopeMap` | Initializes the shared scope (normally done automatically by the init module) |
| `registerPlugins` | `(plugins: RuntimePlugin[]) => void` | Registers runtime plugins (below); the boundary of changing policy after the app runs is described under "synchronous vs asynchronous arbitration" |
| `getRuntime` | `() => FgRuntime` | Returns the runtime singleton itself (the same instance as `__FULGURJS_RUNTIME__`) |
| `version` | `string` | Independent runtime/plugin version export, available in dev and production (together with DEV-006) |
| `unwrapDefault` | `(ns: any) => any` | ESM/CJS default interop utility |

### `loadRemote` options

```ts
const Panel = await loadRemote('shop/Panel', {
  shareScope: 'default',       // Overrides the shareScope declared by the remote
  retries: 3,                  // Per-call override of remote.retries
  fallbackModule: () => import('./PanelFallback'),
  // Returns the fallback module on failure; the error event/console output still fires explicitly (not a silent fallback); without it, the error throws
})
```

The `consumerApp` option is passed automatically by framework adapters (Vue `remoteComponent` / `createHostPages` capture the currently rendering app); business code never sets it by hand: a remote's declared setup `globalComponents` are registered idempotently onto it on every load. A manual `loadRemote` (no component context) omits the option and skips registration.

Call timing and lifecycle: `spec` fully resolved → container load (timeout/retries/breaker) → `init(shareScope)` (shared scope adoption) → setup → onSession → business module returned. The setup module's own imports complete their shared negotiation at that stage.

### Other exported general-purpose functions

Vue imports from `/vue` (or `/runtime`), React from `/react`. Except `validatePages`, these are mainly for advanced diagnostics or custom loading, not required steps for ordinary integration.

| Name | Signature / value | Notes |
|---|---|---|
| `getLoadedShare` | `(name: string, opts?: LoadShareOptions) => any` | Synchronously reads a ready instance without downloading; returns undefined on miss; strict version conflicts can still throw. With a resolveShare policy, only the already-arbitrated result is reused |
| `pinLoadedShare` | `(name, opts: LoadShareOptions, localVersion: string, instance: unknown) => void` | Registers an already-existing local instance; preserves version, first instance, and concurrency protection; never forcibly overwrites someone else's instance. Ordinary integration leaves this to the plugin |
| `parseSpec` | `(spec: string) => { remote: string; module: string }` | Splits a remote module name; the module part is normalized to `./X`, and with only a remote name the module is empty |
| `shareScopeMap` | `ShareScopeMap` | The shared dependency registry — fine for inspection; ordinary business code must not modify it directly |
| `clearSessionState` | `() => void` | Invalidates remote onSession signals and dedup state without deleting the account context itself; logout normally calls `clearAppContext`, which clears these states too |
| `validatePages` | `(pages: PageRouteLike[], options?: PagesOptions) => PageViolation[]` | Returns the page table's R1–R5 issue list without throwing on violations; normally called by definePages/createHostPages |

### Runtime plugins

Configuration: `runtimePlugins: ['./src/fulgurjsPlugin.ts']` (relative paths resolve against the app root).

> Hook error contract: `beforeLoadRemote` / `afterLoadRemote` are **observational hooks** — their own throws only warn and never rewrite the load result; `resolveShare` is a **decision hook** — an explicit throw propagates to the caller (it never silently falls back to another shared copy).
>
Each plugin object is initialized once. Observer callbacks run in registration order, and an exception in one leaves the others running. Share decisions also use registration order. A callback that returns `undefined` defers to the next callback, and the first `ShareEntry` wins.

> **resolveShare and the consumption path**: HTML entries configured with `runtimePlugins` finish shared arbitration and loading before executing the app; remote containers likewise finish async arbitration before executing an expose. Synchronous facades reuse the decision and instance of the same consumption conditions; an async hook may choose a lower version or an entry outside the original table and is not overwritten by the local copy. The dynamic import boundary between app and provider is preserved; the consumer facade on Vite 8 still has no TLA.
>
> **Entry boundary**: library/custom entries without an HTML entry, or calling `registerPlugins` to change policy after the app runs, require first `await loadShare(name, opts)` and then dynamically importing the new consumer; already-evaluated static bindings cannot be rewritten retroactively. An unprepared synchronous consumer hitting an async hook gets `MFU-004` (`details.syncUnsupported: true`) and its late rejection is taken over. `strictVersion` conflicts give MFU-003; locally adopted instances are registered under their real version, never borrowing another version's slot to bypass checks. To use React 18/19 together, give the whole React group, renderer, and their consumers an independent `shareScope` (see [shared dependencies](../guide/sharing.md#sharescope-group-isolation-react-1819-on-the-same-page)). Runnable example: [React version isolation and recovery](https://github.com/chenmingye/fulgurjs-federation/blob/master/examples/demos/react-versions/README.md).

```ts
import type { RuntimePlugin } from '@fulgurjs/federation/runtime'

export default {
  name: 'my-plugin',
  init(hooks) {
    hooks.resolveShare = async ({ shareKey, shareScope, requiredVersion, picked, available }) => {
      // Override shared version arbitration: return a ShareEntry to take effect
    }
    hooks.beforeLoadRemote = ({ remote, module }) => {}
    hooks.afterLoadRemote = ({ remote, module, module_ns }) => {}
    hooks.onRemoteError = ({ remote, error }) => {}   // error.code ∈ error code table
  },
} satisfies RuntimePlugin
```

### Debug surfaces (no configuration, always present)

| Outlet | Content |
|---|---|
| `window.__FULGURJS_SCOPE__` | Live share scope negotiation results (key → version → `{ get, from, loaded }`) |
| `window.__FULGURJS_INFO__` | `{ remotes: { [name]: { entry, status, lastLoadMs, error, setup } }, errors: Array<{ remote, code, message, time }> }` — `setup` ∈ none/pending/ready/failed; `errors` starts empty and retains up to 50 recent redacted error summaries |
| `window.__FULGURJS_APP_CONFIG__` | Global config mirror (also the AppContext storage itself) |
| `window` event `fulgurjs:error` | `CustomEvent<{ remote, error }>`; every remote loading/sharing error emits it |
| `window.__FULGURJS_DIAGNOSE__()` (dev only) | Logs and returns live bridge container dimensions/status/white-screen hints, share scope table and recent errors; zero bytes in production builds |
| `/@fulgurjs-inspect` (dev only) | Built-in Vite dev server diagnostic page (`?format=json` returns JSON) that probes configured `remotes`, shows `exposes`/`shared` config and reads live host runtime state |

<a id="context"></a>

## AppContext — passing values and method references across apps

A page-level channel for values and callbacks. Normal bridges provide snapshots through factory `getContext`; Vue sessions should use the `session` identity getter. Do not additionally provide/renew/clear that same automatic session manually. The following is a low-level, manually managed context example for integrations without the bridge factory or with explicit ownership. Variables come from real business code; only provide fields that are actually consumed.

```ts
// ── Host bridge (host/src/fulgurjs/host/bridge.ts): login state sync (callable repeatedly, idempotent merge) ──
import { provideAppContext, clearAppContext } from '@fulgurjs/federation/vue'   // same names from /react, /runtime

provideAppContext({
  user,                                  // the host's logged-in user in its original shape (snapshot at provide time)
  getToken,                              // read the latest token value; authentication owns validity
  store: piniaInstance,                  // the host pinia: child apps call useUserStore(ctx.store) to share reactive state
  hostApp: app,                          // a host Vue App reference, not the consuming child app or its registry
  locale,                                // UI configuration (e.g. an EP locale)
  sessionKey: 's-101-1730…',             // non-sensitive login generation ID: a new value on every successful login/re-login;
                                         // kept when a token refreshes but the session does not. The remote's onSession dedupes on it;
                                         // if missing, remotes declaring onSession report MFU-013. Not a token, not an authorization credential
  events: { main: mainEvents },          // event/method pool: the host provides main; child apps register back
  // Only pass keys with real consumers. Project-specific keys are provided as needed (e.g. baseUrl: '/demo')
})

// On logout: delete the context + invalidate remote session signals/onSession dedup state
// (does not reset remote module caches, the shared module graph, or app-level setup registration)
clearAppContext()

// ── Remote setup/onSession: explicit validated consumption ──
import { requireAppContext } from '@fulgurjs/federation/vue'

const { store, user, hostApp } = requireAppContext('store', 'user', 'hostApp')
// Any missing key → [fulgurjs:CC-001] three-part error (got / expected / example pointing at the host bridge);
// no runtime singleton on the page (a remote page opened standalone) → [fulgurjs:CC-002]; fix = load through the host federation.

// ── Read points in remote pages ──
import { getAppContext } from '@fulgurjs/federation/vue'
const dict = getAppContext().events?.main?.getDictItems?.('sex')

// ── Child app registering methods back to the host (remember to remove them in the page's onUnmounted) ──
getAppContext().events!.bpm = { formEvent, formSubmitEvent }
```

### Standard field table

| Field | Type | Semantics | Writer |
|---|---|---|---|
| `user` | `Record<string, any>` | The host's logged-in user in its original shape (snapshot when provided) | Host bridge (read-only convention; re-provide to overwrite on login state change) |
| `getToken` | `() => string \| undefined` | **Fetch the latest token** (read the latest value; authentication owns expiry; the context provides no one-shot token snapshot field) | Host bridge (read-only convention) |
| `store` | `unknown` (at runtime the host pinia) | Child apps mount/read the host's shared reactive state | Host bridge (read-only convention) |
| `hostApp` | Vue App instance (same-realm direct reference) | Host app reference; consumer globals must target the actual consumer app | Host bridge (read-only convention) |
| `locale` | `unknown` | UI configuration | Host bridge (read-only convention) |
| `sessionKey` | `string` | Non-sensitive login generation ID: a new value on every successful login/re-login; kept when a token refreshes but the session does not. The remote's onSession dedupes on it (one run per generation; a new generation reruns automatically); after logout `clearAppContext` forces a rerun. Generated by the plugin in automatic Vue mode; owned by host authentication state in explicit mode; **never a real token**, and not an authorization credential | Host bridge (after login) |
| `events` | `Record<string, any>` | Event/method pool: `events.main.*` provided by the host; other prefixes registered back by child apps | Host bridge builds the pool; child apps attach |
| (extension slot) | `[key: string]: unknown` | Project-specific keys provided as needed (templates pass none by default) | Host bridge; remotes only add keys, never change host keys |

### Change semantics and the timing contract

- `provide` = top-level merge (later writes win, idempotent, callable repeatedly); the convention is "the host writes the standard fields first, remotes only add keys and never change host keys"; nested objects (like `events`) are **reference-shared** — child app property attaches are visible immediately (same-realm direct reference);
- Timing contract: **bridge (provide) → remote setup/onSession (require) → page module returned** — violating it fails explicitly at the initialization point (CC-001 / MFU-013), never silently;
- Data semantics = **snapshots plus function references, not reactive context updates**. Stable getters read current business values; an explicitly passed Vue state instance can be observed by the same runtime, while React/cross-framework consumers need an appropriate subscription adapter. Use agreed project events for active notifications. Session changes rerun onSession under the current generation; normal bridge factories own context timing, not duplicate manual provides.
- Storage note: the context's storage body is the global mirror object `window.__FULGURJS_APP_CONFIG__` (a page-level singleton, one copy shared across bundle copies; debug panels can read it directly).

### Two channels for method references

| Channel | Semantics | Applies to |
|---|---|---|
| **Function references carried on the context** | Synchronous direct call (the bridge runs before any page loads) | High-frequency hot paths (`getToken`/dictionaries/file URLs), child app back-registrations |
| **exposes method modules** | `exposes: { './api': './src/fulgurjs/exposes/api.ts' }` → `const { xxx } = await loadRemote('remote/api')` | Low-frequency/heavy cross-app calls; any expose consumed by anyone; remote types cover it automatically |

Method module conventions: export pure functions/service objects (no framework components); functions depending on host singletons (the http client going through shared etc.) are written directly — exposing a function does not guarantee the same business instance; explicitly share any required HTTP client or library and define its state ownership. End-to-end example: [loading components and modules](../guide/components-and-modules.md#option-2-loadremote--imperative-loading-any-framework-or-pure-ts).

<a id="pages-api"></a>

## `definePages` / `validatePages` / `remoteSchema` — page route table

The host hands it the "URL path → remote exposes key" mapping for validation, so silent conflicts of parameterized routes fail at startup instead of loading the wrong component at runtime:

```ts
// src/fulgurjs/host/pages.ts
import { definePages, remoteSchema } from '@fulgurjs/federation/vue'
import { pages, remotePrefixes } from './pages.data'

export const PAGES = definePages(pages, {
  remotes: remotePrefixes,
  schema: remoteSchema,
  strict: true,
})
```

Reuse the same pages.data source; React imports these APIs from /react. createHostPages/createReactHostPages already perform this validation, so normal page adapters need no extra PAGES copy. Call definePages directly for standalone validation. Without an explicit spec the default drops the first route segment and :param segments, without adding pages/. Define a custom deriveSpec once and share it between runtime and CLI if needed.

- **`definePages(pages, options?)`**: call timing = host startup (module evaluation). Returns the validated page table. Rules R1–R5: [remote page integration](../guide/remote-pages.md#define-pages); R3 depends on `schema` (the dev probe result), always an empty table in build (honest degradation).
- **`validatePages(pages, options?)`**: returns the violation list (`PageViolation[]`, with `level` and descriptions) without throwing, useful for self-testing.
- **`remoteSchema`**: the remote exposes probe the plugin fills in automatically during dev; business code only forwards it to `schema`.
- Same-subpath types: `PageRouteLike` (the route entry shape), `PagesOptions` (validation options, with `deriveSpec`/`remotes`/`schema`/`strict`), `PageViolation`, `RemoteSchemaEntry`.

## `createHostPages` (Vue) / `createReactHostPages` (React) — host page adapters

**Import location**: `createHostPages` from `@fulgurjs/federation/vue`; `createReactHostPages` from `@fulgurjs/federation/react`. For the full signature, options, returned members, and behavior contract see [remote page integration](../guide/remote-pages.md#page-adapters) (Vue and React data-item semantics are identical; React display items `fallback`/`error`/`retries`/`timeout` match the React `remoteComponent`, plus `beforeLoad`).

Call timing and lifecycle notes (identical on both ends):

- Page-table creation has zero loading side effects; components call `loadRemote(spec)` only **at render time**;
- Load order: `beforeLoad` → optional remote `setup`/`onSession` → page module; failures enter the error state with no silent fallback;
- The component cache is reused per spec and login generation: rebuilt **only when a new non-empty `sessionKey` arrives** (logout to `undefined` does not rebuild) — reloading after an account switch triggers a new `onSession` generation, while the module itself is reused from the runtime cache without re-downloading;
- Vue-only `keepAliveNames` return value and `keepAlive: true` page-level keep-alive (the host owns the actual KeepAlive, max and cache key): [remote page integration](../guide/remote-pages.md#page-adapters);
- The React side provides no `keepAliveNames` (no keep-alive promise); routing is not a runtime dependency of the plugin — the example uses React Router 7 (`path` declared in the route table, `element` rendering the `component(spec)` output; parameterized routes pass params to remote page props via `useParams`/`useSearchParams`);
- Sharing one Context object within a React tree: host and remote consumers get the same Context object through **the same expose instance** (the remote exposes `'./theme-context'` exporting a `createContext` instance; the host fetches it with `useLoadRemote` as the Provider, and the remote component reads the host's value via `useContext`); the plugin does not auto-bridge arbitrary React Contexts — the object must be shared explicitly. Separate bridge roots do not inherit the Provider; do not pass Context or ReactElement across different React renderers/versions.

## `remoteComponent` — direct rendering of remote components

### Vue version (`@fulgurjs/federation/vue`)

```ts
import { remoteComponent } from '@fulgurjs/federation/vue'

const FederatedForm = remoteComponent('remote-a/Form', {
  loadingComponent: MyLoading,   // Optional: component shown while loading
  errorComponent: MyError,       // Optional: component shown on failure (receives the error prop)
  retries: 2,                    // Optional: per-call loadRemote retry override
})
```

| Option | Type | Default | Notes |
|---|---|---|---|
| `loadingComponent` | `Component` | — | Shown while loading |
| `errorComponent` | `Component` | Built-in error placeholder | Shown on load failure (Vue receives the `error` prop). When custom, it takes over the display completely and the plugin no longer injects recovery buttons; the default placeholder includes "Retry load / Refresh page" |
| `retries` | `number` | The remote's registered value (default 2) | Passed through to `loadRemote` |
| `delay` | `number` | `200` | Wait before switching to loadingComponent (ms) |
| `timeout` | `number` | — | Timeout into the error state (ms); if unset, the runtime container timeout is the fallback |

Semantics and boundaries:

- Internally = `defineAsyncComponent({ loader: () => loadRemote(spec, opts).then(m => m.default ?? m) })`, returning a standard Vue async component; `props` pass straight through at the usage site;
- **Global-component auto-install **: a remote component renders inside the **consumer app** context, and string tags in its templates (e.g. `<a-divider>`) resolve against the consumer's global registry — the provider app's `app.use(X)` registrations do not travel with the component. When the remote declares `globalComponents` in its setup module, this factory captures the currently rendering app on load and registers them idempotently (including consumption inside bridge child apps); see Section 6 `federation({ setup })` for the globalComponents contract;
- **No fallback/degradation whatsoever** (zero silent fallback): a load failure explicitly enters the error state; without an `errorComponent`, the built-in placeholder renders (error code + root cause + fix + **Retry load / Refresh page**), and the `fulgurjs:error` event is emitted as usual by the runtime layer;
- Module dedup reuses `loadRemote`'s internal Promise cache — multiple component instances with the same spec load the container module only once;
- Call timing = zero side effects at factory declaration; loading happens at render time;
- The runtime instance is reused via the `globalThis.__FULGURJS_RUNTIME__` page-level singleton — the same destination as the `/vue` import, no extra wiring needed.

### React version (`@fulgurjs/federation/react`)

```tsx
import { remoteComponent } from '@fulgurjs/federation/react'

const RemotePanel = remoteComponent<PanelProps>('remote-a/Panel', { fallback, error, retries, timeout })
```

| Option | Type and default | Semantics |
|---|---|---|
| `fallback` | `ReactNode`, default `null` | Placeholder while this load is pending (distinct from the failure placeholder) |
| `error` | `ReactNode` or `(error, retry) => ReactNode`, default built-in placeholder | Shown on load failure or subtree render errors; the render function receives the real error and a working retry |
| `retries` | `number`, `loadRemote` default (2) | Retry count passed through (integer 0–10; illegal values throw at factory call time) |
| `timeout` | `number` (ms), no adapter timeout by default | Wait cap for this component load; a timeout only ends this wait and does **not cancel** the already-issued shared request; late success/failure never overwrites the terminal state nor produces an unhandled rejection |

- The factory and page-table declarations have **zero loading side effects**; `loadRemote` happens on first render (through container negotiation and the optional setup/onSession). **Does not use `React.lazy`**: a lazy instance caches the failed Promise, so merely resetting an error boundary cannot recover; this implementation's retry rebuilds the load attempt (already-loaded modules come from the runtime cache without re-downloading);
- Component export validation: the default export (or the module itself) must be a legal component type — a function component / class / `memo` / `forwardRef` etc.; strings, numbers, and empty namespaces error explicitly (never a blank success page);
- `ref` passthrough: a `forwardRef` export receives the ref correctly (tested on React 18/19); passing a ref to an ordinary function component follows React's standard behavior;
- Render-time exceptions are caught by the built-in boundary and **recorded and displayed separately** from network/export errors (the copy distinguishes "load failed" from "render error"); the ErrorBoundary does not catch event handler or arbitrary async callback exceptions;
- The built-in default error placeholder includes: the error code (`code` of FgError, `UNKNOWN` when absent), the real root-cause message, an actionable fix, and two recovery actions — **"Retry load"** (rebuilds the load chain on the same page) and **"Refresh page"** (a full page refresh only on user click, keeping the current address). Render-stage errors offer only "Retry load" (the error originates from remote code itself; refreshing cannot fix it);
- Failure recovery genuinely punches through the browser's ESM failure cache: the runtime changes the URL on retry after failure for both the entry URL and the container's expose loader (`fulgurjs_retry=N`); concurrent loads of the same module advance a single retry generation after failure; repeated access to already-loaded modules costs zero extra network requests;
- **Known boundary**: if a static dependency chunk of an expose (an ordinary chunk `import`ed inside the expose chunk) fails, same-page retry cannot recover — the browser's module map cached the failure for that dependency URL. Recovery needs a full page refresh — the default placeholder's "Refresh page" is exactly that path (user-click triggered, never automatic). This limitation belongs to the current native ESM loading path and must not be generalized to webpack MF (see the [comparison notes (Chinese)](../../maintainers/webpack-mf-对照与缺口.md)).

### `useLoadRemote` (`@fulgurjs/federation/react`)

```ts
const { data, error, loading, reload } = useLoadRemote<Utils>('remote-react/utils')
```

- Returns `{ data: Module | undefined, error: unknown, loading: boolean, reload: () => Promise<void> }`; `error` is always `undefined` when there is no error;
- `options`: `shareScope` / `retries` / `fallbackModule` (passed through to `loadRemote`; configuring `fallbackModule` is an explicit declaration — on failure it returns the fallback instead of writing error);
- Dependencies are compared field by field (a new options object on every render by the caller will not cause endless reloading); when spec/options change, old data is cleaned up and a new request begins;
- Each effect round and each `reload` has an independent generation: fast A→B, a slow request resolving late, consecutive reloads, resolution after unmount, and StrictMode double effects all allow only the latest valid request to write state; it is not claimed that duplicate effects never happen (the runtime cache dedupes the network and the lifecycle);
- `reload` clears old data/error and sets loading=true at start; after the current attempt succeeds it writes data, and on failure writes only error, ending loading either way. Unmount invalidates unfinished effect/reload work, and calling a saved reload after unmount issues no request. Already-cached successful modules are not re-downloaded; the `Promise<void>` settles normally (calling it from a button `onClick` produces no unhandled rejection);
- `AppContext` is not a React state subscription: when the host reads a new non-empty `sessionKey`, the **host's own state/routing** triggers the re-render.

### `RemoteErrorBoundary` (`@fulgurjs/federation/react`)

A standalone page-level fallback boundary. Props: `children`, `fallback` (a node or `({ error, reset }) => ReactNode`), `onError(error, info)`, `resetKeys` (any change resets the boundary state; the common controlled-retry form is `resetKeys={[retryEpoch]}`). `reset` only resets the boundary state; if the subtree holds a failure cache (e.g. an external `React.lazy`), the caller must also rebuild the load attempt — the plugin's own `remoteComponent` retry already does both. The error boundary built into `remoteComponent` consumes its own errors, so an outer `RemoteErrorBoundary` never sees exceptions already handled inside; to change the placeholder of a given remote component, use that component's own `error` option.

<a id="setup-on-session"></a>

## `federation({ setup })` — remote initialization lifecycle (setup/onSession)

```ts
// Remote vite.config.ts / fulgurjs.config.ts
federation({ name: 'remote-a', exposes: { /* … */ }, setup: './src/fulgurjs/setup.ts' })
```

```ts
// remote-a/src/fulgurjs/setup.ts — only the two function names below carry automatic lifecycle semantics
import type { RemoteSetupContext, RemoteSetupModule } from '@fulgurjs/federation/runtime'

export default async function setup(context: RemoteSetupContext) {
  // Container-level side effects, not initialization of every consumer app.
  // Use globalComponents/Providers for consumer globals and factories for per-instance plugins.
  // context.appContext = the AppContext snapshot at call time; context.signal = the lifecycle signal
}
export async function onSession(context: RemoteSetupContext) {
  // Session-level sync: current user, permissions, dictionaries, token-related caches
  const data = await fetchUserDicts()
  if (context.signal.aborted) return  // ← must be checked after awaits and before writing state: the account may have switched/logged out meanwhile
  writeToStores(data)
}

// 6.1.0 optional named export: the "consumer-side globally registered components" the exposed
// surface depends on (key = registered name, value = a component object or a zero-arg loader).
// For component federation (remoteComponent): the remote component renders inside the CONSUMER
// app, and string tags in its templates (e.g. <a-divider>) resolve against the consumer's
// global registry — without registration they render as unstyled literal custom elements.
// The runtime registers these idempotently onto the current consumer app on every loadRemote;
// omit for zero behavior.
export const globalComponents: RemoteSetupModule['globalComponents'] = {
  // Recommended zero-arg loader form: the setup module itself stays free of component imports,
  // so components load only when actually rendered by a same-framework consumer (the Vue
  // adapter wraps loaders with defineAsyncComponent at registration). Cross-framework
  // consumers loading pure-TS modules never pull the framework graph.
  ADivider: () => import('ant-design-vue').then((m) => m.Divider),
  // Static component values also work (one step for same-framework consumers):
  // AButton: Button,
}

// Optional named export: ancestor provider declaration (array, outer→inner).
// Components of this remote are automatically wrapped when rendered via
// remoteComponent/createHostPages — exposed pages no longer hand-write AppProvider wrappers.
// Complementary to globalComponents and not interchangeable: registration solves "string
// tag resolution", providers solve the "provide/inject chain" (prefixCls/theme/UI config).
export const pageProviders: RemoteSetupModule['pageProviders'] = [
  // Zero-arg loaders and static component values both work (same convention as globalComponents):
  () => import('../components/Application').then((m) => m.AppProvider),
]
```

`RemoteSetupContext`: `{ appContext: Readonly<AppContext>, sessionKey?: string, signal: AbortSignal }`. `appContext` is the snapshot taken from the page-level AppContext **at call time** (never a saved stale reference); `signal` is invalidated when the login generation changes or on logout cleanup.

A module with only pageProviders/globalComponents/onSession can omit the default function. With no initialization, missing registration or ancestor dependency, omit setup entirely. Reference one existing Provider directly; no wrapper file is required for ordinary components. Empty modules and non-function defaults remain invalid.

**Keep execution scopes separate**: default setup runs once per remote container; onSession once per login generation; globalComponents installation targets each actual consumer app, and pageProviders applies during component rendering. defineApplication/defineBridgeApp factories run on every mount. Create independent app/router/store instances in factories, not one-time setup. A direct static/dynamic remote import uses the plugin loading chain, but does not render the export as a component or wrap manually rendered components in Providers.

Fixed contract:

| Dimension | Semantics |
|---|---|
| Trigger entry | `loadRemote('remote/module')` is the **unified entry** (`remoteComponent` and the host page adapters share the same source). `loadRemote('remote')`, `getContainer()`, `preloadRemote()`, and calling `container.get()` directly all **do not run** initialization |
| Timing | Container acquired → `init(shareScope)` (shared scope adoption) → **setup** → **onSession** → **globalComponents install** → business module returned. The setup module's own imports complete their shared negotiation at that stage |
| Execution count (setup) | Once per container; concurrent calls share one Promise; never repeated after success. `preloadRemote` only prefetches resources and never executes |
| Execution count (globalComponents) | Declaration is extracted once with setup; **installation runs on every `loadRemote`** (idempotent — `app.component` same-name overwrite, later registration wins) so bridge child apps that create a fresh app instance per mount also receive the registration. Vue `remoteComponent` and `createHostPages` capture the consumer app automatically; a manual `loadRemote` and the React side do not automatically pass it (React has no Vue global-registry concept) — installation is skipped without error. Registrations live for the consumer app's lifetime; there is no separate uninstall API |
| Execution count (pageProviders) | Declaration is extracted once with setup; **wrapping applies on every component render** (the declared array is cached by reference, successful loader results are reused; rejected loaders evict the cache so same-page retries execute them again). Vue `remoteComponent`/`createHostPages` and React `remoteComponent`/`createReactHostPages` apply it automatically (outer→inner wrap; attrs/slots pass through to the innermost business component; providers receive no props); manual `loadRemote` and `useLoadRemote` (returning the module for self-rendering) do not — wrap yourself there |
| Execution count (onSession) | Deduplicated by the non-sensitive `sessionKey`: once per login generation; a new generation first invalidates the old `signal`, then chains the old call and the new call **serially** per remote (preventing two accounts' async writes from interleaving); `clearAppContext()` invalidates the dedup state, forcing a rerun on the next login. App-level setup does not re-run on logout/generation switch |
| sessionKey | The host login flow generates a new generation on every successful login/re-login (non-sensitive ID, never a token); kept when a token refreshes but the session does not. **onSession present but sessionKey missing → MFU-013**; identity is never guessed from a user object reference; remotes without onSession need no sessionKey |
| Export validation | At least one of default/onSession/globalComponents/pageProviders must be declared; any provided default must be a function; the named `onSession` is optional and must be a function; `globalComponents` is optional and must be an object (key = registered name, value = component); `pageProviders` is optional and must be an array (entries = component objects or zero-arg loaders; functions with parameters or `displayName`/`props`/`emits` metadata remain static components; wrap unmarked zero-argument components with `defineComponent`; entry contents are validated at consumer-side resolution). Violations → MFU-011 (reports actual type / expected signature / fix) |
| Failure and retry | setup/onSession throwing → that `loadRemote` rejects (MFU-012); **only the failed stage's cache is cleared** (after a setup failure the retry starts at setup; an onSession failure only reruns the session segment); already-successful stages are not repeated. `fallbackModule` never masks an initialization failure |
| Self-recursion | `loadRemote(same remote/…)` inside setup/onSession's synchronous segment → MFU-014 (the call waits on itself, deadlocking). Same-remote recursion inside the async segment cannot be attributed precisely and shows up as a hang — never load same-remote modules inside initialization |
| dev/prod parity | The dev container (middleware-served) and the prod container (build artifact) carry the same setup metadata (the container's `__fulgurjsSetup` field + the manifest's `setup` field); the internal expose key `./__fulgurjs_setup__` never appears in type artifacts or public exposes lists |
| Error codes | MFU-011 illegal export / MFU-012 execution failure / MFU-013 missing sessionKey / MFU-014 self-recursion; all carry the remote name, module path/stage, actual result, expectation, and fix, and never record tokens |

"`exposes` an ordinary TS bootstrap module + the host `loadRemote`s and calls it manually" is just the generic use of a normal expose + `loadRemote`, not a plugin API, and has none of `setup`/`onSession`'s once-per-app, dedup-per-session, failure-retry semantics — always use `federation({ setup })` for initialization.

<a id="bridge-api"></a>

## Bridge API — `defineBridgeApp` / `createVueBridgeApp` / `createReactBridgeApp`

**Import locations**: `defineBridgeApp` is dual-exported under the same name from `/vue` and `/react`; `createVueBridgeApp` from `/vue`, `createReactBridgeApp` from `/react`.

**Product scope**: bidirectional embedding with site-level mount/unmount — a Vue 3 host embedding a React 18/19 child app, a React host embedding a Vue 3 child app. For sub app internal routes synced with the host URL see [section 8](#url-sync-api) — explicit opt-in, off by default. Component-level interconversion, Angular, SSR/RSC, JS sandbox, and CSS isolation are outside the supported surface (see [supported scope](../troubleshooting/compatibility.md)).

**Dependencies follow the provider arrangement**: same-framework bridges install their own framework only. Below is the cross-framework templates’ host-provides-both arrangement, which installs `vue` + `react` + `react-dom` and shares all three as singletons. This is not required for every bridge; see [dependency choices](../guide/app-bridge.md#framework-dependencies-same-framework-versus-cross-framework).

```ts
import type { FederationOptions } from '@fulgurjs/federation'

export default {
  name: 'bridge-host',
  shared: {
    vue: { singleton: true },
    react: { singleton: true },
    'react-dom': { singleton: true },
  }
} satisfies FederationOptions
```

The child app only installs and shares its own framework (Vue child app: `vue`; React child app: `react` + `react-dom`). The zero-other-framework promise of pure Vue / pure React projects is unaffected. Shared subpaths (`react/jsx-runtime`, `react/jsx-dev-runtime`, `react-dom/client`) are negotiated to a single instance by the shared mechanism; the host must configure shared for `react` and `react-dom` (subpath negotiation depends on the parent keys). Missing required instance identity can cause Invalid hook call; MFU-010 specifically reports an incompatible selected singleton version, not every instance-identity error.

### Child app side: `defineBridgeApp(factory, options?)`

The module exposed as `./bridge` declares the contract object as its **default export**; the plugin verifies that both `mount`/`unmount` are functions, otherwise `MFU-015`. The factory signature is `(props, ctx?) => BridgeApp product`; with `options: { routing?: true }` declaring the URL sync protocol, `ctx` carries `{ signal, routing }`. For full usage (Vue returns a fully assembled `createApp` instance; React returns an element) and contract semantics see [sub app bridge](../guide/app-bridge.md#child-app-side-definebridgeapp). Key points:

- `mount(el, props?): void | Promise<void>` — returning void means the first root commit completed synchronously; returning a Promise keeps the host pending until it resolves after the first root commit (React fulfills it via the contract's built-in commit probe; `root.render()` returning does **not** count as success). Failures before the first commit must throw/reject (the host converts them to MFU-016, `details.phase: 'mount'`) and clean up the created app/root;
- `unmount(el): void` — synchronously invalidates that container's generation and cleans up; unknown containers are a no-op; unmounting while pending immediately invalidates the current generation, and late results must not revive the DOM or produce unhandled rejections; an unmount that throws → MFU-016 (`phase: 'unmount'`) and the container is **persistently locked out** (same-page retries and session switches never remount it; only a full page refresh recovers);
- Contract instances are keyed per container el: mounting the same contract in several places does not interfere; mounting again into the same container without unmounting is rejected (MFU-016) and does not overwrite the original instance;
- Child app internal errors after the first root commit are the responsibility of the **child app's own error boundary** — the host's ErrorBoundary/errorCaptured cannot catch render errors across roots, and the plugin does not pretend to be the fallback.

### Vue automatic router setup: return `{ app, router }`

```ts
export default defineBridgeApp(async (props) => {
  const app = createApp(App, props)
  const router = createRouter({ history: createMemoryHistory(), routes })
  await setupBusinessPlugins(app)
  setupRouterGuard(router)
  return { app, router }
}, { routing: true })
```

The factory returns `VueApp | VueBridgeAppSetup | Promise<VueApp | VueBridgeAppSetup>`. `VueBridgeAppSetup` requires app and router. Prepare business plugins/guards before returning, and leave the router uninstalled. Automatic setup requires a bridge entry declaring routing; a missing channel throws MFU-034. Initial ready rejection propagates, allowing retry; unmount disposes the connection, and stale attempts cannot mount or replace newer instances. Synchronous factories returning a bare app keep synchronous first-commit semantics. The plugin does not infer login, permissions or menus.

To control initialization after initial navigation, use `installVueBridgeRouter` below and return the app only. Do not combine manual and automatic setup.

### Child-app helpers: `installVueBridgeRouter` / `hasBridgeMount`

**`installVueBridgeRouter(app, router, ctx)`** (`/vue`, Vue child app) — one call completes the URL-sync router wiring:

```ts
export default defineBridgeApp(async (props, ctx) => {
  const router = createRouter({ history: createMemoryHistory(), routes })
  setupRouterGuard(router)                        // business guards must be ready before wiring (the initial navigation goes through them)
  const app = createApp(App, props)
  await installVueBridgeRouter(app, router, ctx)  // validate → connect → ready → install, order guaranteed by the plugin
  return app
}, { routing: true })
```

| Dimension | Semantics |
|---|---|
| Behavior | Equivalent to the fixed sequence `connectVueBridgeRouter(ctx.routing, router, { signal: ctx.signal })` → `await ready` → `app.use(router)`; `app` is only installed, never mounted. Returns the connection (`{ ready, dispose }`; most callers ignore it) |
| Failure | A missing `ctx?.routing` → **MFU-034** (the host did not enable URL sync while this contract declared routing — the dual of MFU-031); a `ready` rejection (e.g. the initial route cancelled by a guard) propagates as-is (the host reports MFU-016 `phase: 'mount'` carrying the cause) and the router was never installed |
| Boundary | Use it when bridge initialization must continue after the initial route settles. Standalone entries install their web router normally; a bridge entry still requires the host channel even when the project also supports standalone startup. React child apps need no counterpart: `createReactBridgeRouter` is already the converged form (returns `element`) and likewise validates a missing routing at its entry (MFU-034) |

**`hasBridgeMount(target: object | undefined | null): boolean`** (`/vue`, `/react`) checks a specific app or bridge factory context.

- Vue apps returned by the factory are marked before mount. Capture `getCurrentInstance()?.appContext.app` during setup to query the current app.
- Vue/React factory context is marked before invocation. Pass the result to business code through props or Context.
- undefined/null and standalone apps return false. Other apps mounting, failing or unmounting do not change this result.
- The marker describes that object's mode, not whether its container is currently mounted. Unmount does not turn it into a standalone app.
- Static module evaluation cannot identify the current app. Create web history in the standalone entry and memory history in the bridge factory.
- `VueBridgeAppContext` and `ReactBridgeAppContext` are exported from `/vue` and `/react` respectively.

### Host-side factories

```ts
// Vue host (/vue)
import { createVueBridgeApp } from '@fulgurjs/federation/vue'
const RemoteReactApp = createVueBridgeApp<P>('react-remote/bridge', {
  // Optional: loadingComponent, errorComponent, retries, timeout, getContext.
  // Vue automatic mode: session: getIdentity; omit the sessionKey prop.
})
// Template: <RemoteReactApp :session-key="loginKey" :app-props="{ userId, onReady }" />

// React host (/react)
import { createReactBridgeApp } from '@fulgurjs/federation/react'
const RemoteVueApp = createReactBridgeApp<P>('vue-remote/bridge', {
  // Optional: fallback, error, retries, timeout, getContext.
})
// JSX: <RemoteVueApp sessionKey={loginKey} appProps={{ userId, onReady }} />
```

| Item | `createVueBridgeApp` (Vue host) | `createReactBridgeApp` (React host) |
|---|---|---|
| Factory options | `loadingComponent?` `errorComponent?` (receives the `error` prop, takes over completely) `retries?` (integer 0–10) `timeout?` (positive finite ms) `getContext?` `session?` `sessionStorageKey?` | `fallback?` (pending placeholder) `error?` (node or `(error, retry) => ReactNode`) `retries?` `timeout?` `getContext?` `session?` `sessionStorageKey?` |
| Returned component props | `appProps: P` (business data & per-instance callbacks) + `sessionKey?: string \| null` (control parameter) + `active?: boolean` (default `true`, toggles active/inactive without remounting) | Same on the left, `ComponentType<{ appProps: P; sessionKey?: string \| null; active?: boolean }>` |
| Generics | `createVueBridgeApp<P>(spec, options?)`; P constrains only `appProps` | Same on the left |
| spec | Full `<remote>/<expose>`, same resolution rules as `remoteComponent`; no remotePrefixes/schema/deriveSpec | Same on the left |
| Default error placeholder | Diagnostic message (error code + root cause + fix) + "Retry load / Refresh page" | Same on the left |

- **`appProps` snapshot semantics**: top-level fields are shallow-copied at mount time, while nested objects/reactive stores/functions keep their original references; later top-level replacements are **not tracked and do not re-render the child app** — to reset, rebuild with `:key`/key. New host closures are not passed to the child app automatically — to read live host state, pass stable callbacks or remount explicitly. Crossing roots inherits nothing: no host provide/inject, Pinia, React Context, or routing.
- **`getContext`**: a side-effect-free **synchronous** getter, called before the actual load on first load, retries, and session switches; it returns a snapshot object (Promises/thenables and non-objects are rejected — `MFU-016`, `phase: 'getContext'`). The bridge layer first validates that the snapshot's `sessionKey` matches the controlled value (on mismatch `MFU-017`, and nothing is written globally); **after validation passes, the bridge layer calls `provideAppContext`** — the getter itself never writes globally. Without a getter, the existing `AppContext.sessionKey` must match the controlled value. On a generation switch, the bridge layer first calls `clearAppContext()` to clear old-account-only fields, then writes the new snapshot.
- **`sessionKey` controlled semantics**: only `undefined` (no controlled session) / `null` (logged-out state: unmount immediately, keep an empty container, no more loadRemote) / a non-empty string (login generation) are accepted. Illegal values such as empty strings or numbers are rejected at mount with `MFU-017`. The full trigger table: [sub app bridge · session](../guide/app-bridge.md#session-sessionkey-and-appcontext). Normal Vue hosts should use the session identity getter; use createBridgeSession only for explicit generation ownership (below).
- **Multiple instances and page-level single session**: multiple instances of the same spec on one page are legal (keyed per el); `AppContext` is a page-level singleton — all controlled bridge instances on a page must share one session, and mismatched generations are rejected with `MFU-017`. Hosting two accounts simultaneously on one page is not promised.
- **DOM ownership**: the wrapper component only creates and keeps a stable empty mount container; host re-renders never patch inside the child app's root. React host StrictMode double effects are safe. Vue `<KeepAlive>` deactivate is not unmount — a child app in a cached page keeps its root and state.
- **Old requests never pretend to be cancelled**: work already inside `loadRemote` is not cancelled because the bridge layer invalidates it — late old results are discarded by generation; the remote's `onSession` must honor the `signal.aborted` contract.

### Automatic Vue session options

| Option | Type / default | Behavior |
|---|---|---|
| `session` | `() => string \| number \| null \| undefined` / disabled | Synchronous reactive identity getter in createVueBridgeApp: stable ID=ready, null=logout, undefined=restoring. The plugin owns generation/context; do not also pass sessionKey. |
| `sessionStorageKey` | `string` / `fulgurjs-bridge-session` | Records use this namespace plus `:auto`. All remotes of one host share it. Only meaningful with session enabled. |

The same identity restores its generation on reentry/reload; a changed identity generates a new one. Never use credentials or sensitive data. localStorage updates must be reflected in reactive state. Omit session to disable, provide a getter to enable, add sessionStorageKey to customize. getContext need not return sessionKey; explicit conflicts remain errors. Getter errors/illegal results appear as MFU-016 (getContext); invalid option types throw TypeError immediately. See [automatic sessions](../guide/app-bridge.md).

### Host-side helper: `createBridgeSession` (Vue)

`createBridgeSession(options?)` (`/vue`) — moves the **contract semantics** of sessionKey (non-sensitive login generation, never the token itself, null = logged out, unchanged across reloads within one session) into the plugin; this is the explicit-control helper. Normal Vue bridges should use the factory session identity getter instead of manual calls:

```ts
// src/fulgurjs/host/context.ts (create once at module level)
import { createBridgeSession } from '@fulgurjs/federation/vue'
export const bridgeSession = createBridgeSession()
// on successful login → bridgeSession.renew(); on logout → bridgeSession.clear()
// in components: <RemoteApp :session-key="bridgeSession.sessionKey.value" />
```

| Dimension | Semantics |
|---|---|
| Return value | `{ sessionKey: Ref<string \| null>; renew(): string; clear(): void }`. `renew` generates and persists a new generation (calling it again while a generation is active = a forced account switch remount, consistent with the controlled semantics) and returns the new value; `clear` sets null and removes the stored value (the bridge component unmounts immediately on receiving null) |
| Persistence | sessionStorage (default key `fulgurjs-bridge-session`): unchanged across reloads within the session, naturally invalidated when the tab closes. When storage is unavailable (private mode etc.) it silently degrades to pure memory — logout/account switch keep working, a reload lands logged out, no throw |
| `options.storageKey` | Custom storage key. Use distinct keys only for independent host sites/namespaces. Same-page controlled instances must still share one generation; nested B→C forwards the parent generation rather than renewing another one. Changing storageKey does not isolate page-level AppContext |
| Call timing | `renew`/`clear` are decided by the host's login flow (successful login / logout); the helper is unaware of business login state |
| React hosts | Not provided yet (React hosts manage the generation value themselves with the same semantic requirements; see the guide) |

<a id="url-sync-api"></a>

## Bridge URL sync API

**Import locations**: `createVueBridgeNavigation`/`connectVueBridgeRouter` from `/vue`; `createReactBridgeNavigation`/`createReactBridgeRouter` from `/react`. Router libraries are optional peers (vue-router / react-router-dom installed by the consumer; a missing React-side dependency errors clearly only when `createReactBridgeRouter` is actually called).

The child factory must create a memory router; the plugin does not convert existing web routers. URL sync makes the **host URL express the sub app's internal location** (refresh lands directly, bookmarks/sharing, back/forward). Explicit opt-in, off by default. **Architecture conventions**: the host Router is the only writer of browser history; the sub app uses a controlled memory router; the two ends exchange location through an independent routing channel; within the same instance, path/search/hash changes **do not remount the root, do not rebuild the store, do not reload the remote**.

### API signatures

| Function | Signature | Notes |
|---|---|---|
| `createVueBridgeNavigation` | `(router: VueRouterLike) => BridgeHostNavigation` | Vue host navigation port. Vue Router fullPath is already the logical path; no deployment base needed. Vue Router 4, history or hash mode |
| `createReactBridgeNavigation` | `(router: ReactDataRouterLike, { basename?, canNavigate? }) => BridgeHostNavigation` | React host navigation port. **Data router only** (`createBrowserRouter`/`createHashRouter` + `RouterProvider`); declarative mode (BrowserRouter) has no cancellation semantics and is not supported. React Router ≥ 6.11. `canNavigate` is optional and only an early rejection; the port observes the real blocker state — wait for `reset()` to resolve as cancelled and for the actual location to commit after `proceed()`; success is never judged solely by the settle of navigate's Promise |
| `connectVueBridgeRouter` | `(routing: BridgeChildRouting, router: Router, { signal? }) => { ready: Promise, dispose(): void }` | Vue child app wiring for the controlled memory router (the low-level primitive); `await …ready` settles before `app.use(router)` (order must not be reversed). Normal Vue factories return { app, router } for automatic wiring; use installVueBridgeRouter when assembly continues after routing is ready, and this primitive only for custom connection management |
| `installVueBridgeRouter` | `(app, router, ctx) => Promise<{ ready, dispose }>` | Vue child app router wiring in one call: validate the host channel (missing → MFU-034) → connect → await ready → `app.use(router)`; the ordering contract is owned by the plugin. `ctx` is the bridge factory's second parameter (`{ signal?, routing? }`) |
| `createReactBridgeRouter` | `(routing, routes, { signal? }) => { element, dispose(), routerReady }` | React child app: returns a `RouterProvider` element used directly as the contract product; a missing routing throws the standardized MFU-034. `routerReady: Promise<Router>` is the wired memory-router readiness contract: the fast path (module-level warmup already settled, the common case) returns an **already-resolved** Promise whose value equals `element.props.router`; the slow path (rare warmup race) resolves when the lazy host finishes wiring on first render; a missing react-router-dom rejects with a clear error, and disposal before wiring rejects with `AbortError`. Introspect via `await routerReady` instead of assuming `element.props.router` exists synchronously. `dispose()` tears down the wiring idempotently (auto-invoked by the signal); late tasks after dispose never write state |
| `resolveBridgeRoutePath` | `(input: string, options?: ResolveBridgeRoutePathOptions) => ResolvedBridgeRoutePath` | Framework-agnostic pure helper (exported from `/runtime`, `/vue`, `/react`): normalizes a host or legacy URL into an internal sub-app route path using longest segment-boundary prefix matching and single-pass stripping (never mis-stripping sibling prefixes like `/lowcode-v2`), preserving non-ASCII query/hash verbatim and enforcing optional `allowedOrigins` checks |

**Bridge instance lifecycle & async guards (`ctx`)**: In addition to `signal` and `routing`, the `defineBridgeApp` / `defineApplication` factory `ctx` exposes `isMounted()`, `isActive()` (combining the host `active` prop and Vue `<KeepAlive>` state), `onActiveChange(listener)` (cleaned up automatically on unmount), and `capture(getKey?, options?)` (returns a `() => boolean` guard to drop stale async results after deactivation, record switches, or unmount; set `options.allowInactive: true` for background-safe tasks).

The channel parameter the host passes to the bridge component: `routing: BridgeHostRouting = { basePath: '/approval', navigation }`; after the child app contract's second parameter declares `{ routing: true }`, it receives the channel from `ctx.routing`. The wiring's third argument on both ends, `{ signal?: AbortSignal }`, defaults to empty; passing `ctx.signal` is recommended for automatic dispose — without it, the child app explicitly calls `dispose()`. A custom `BridgeHostNavigation.navigate(target, action, { signal })` should re-check the optional signal before an async commit and forbid late writes once aborted.

### Behavior contract (fully expanded in the [URL sync guide](../guide/url-sync.md#behavior-contracts-and-boundaries))

- **basePath**: a static absolute path from the host routing perspective (empty/root/with query·hash·wildcard rejected, `MFU-030`); matches by path segment; prefixes of sync instances on one page must not be identical or overlap; `/approval` corresponds to the sub app `/`, and the root redirect is defined by the sub app's routes, normalized via replace;
- **Vite base layering**: when deployed under `/erp/`, Vite base/host Router base are `/erp/` while the bridge basePath remains `/approval` (Vue Router has already stripped the history base; the React port takes `basename`); logical paths carry no deployment prefix;
- **Three-part location equality**: search/hash preserved verbatim (repeated query keys, encoding, non-ASCII characters, and fragments are never double decoded/encoded); parameter-only changes also sync, without a remount;
- **Cancellation semantics**: a Vue Router 4 push/replace settling with a `NavigationFailure` is a real cancellation; the React data router waits on the real blocker's cancel/proceed. After cancellation, URL, history, and the sub app location stay at the last confirmed state, and **there is never an automatic retry**;
- **Navigation and errors**: sub app push/replace preserve the original action; go/back/forward delegate to host history; consecutive requests settle serially, and external navigation invalidates old in-flight and queued requests; guard/loader/port execution errors reject the Promise (MFU-033, cause preserved), never disguised as cancelled;
- **Session and lifecycle**: `sessionKey→null` invalidates the old channel — navigation on the old channel is always cancelled, writes no URL, and never revives the sub app; the channel is destroyed after unmount (re-subscribing yields MFU-031); KeepAlive-cached off-page instances pause route writes (re-syncing on activation); the persistent lockout of a container whose unmount threw cannot be bypassed via routing;
- **Protocol validation**: the host enables routing while the child app did not declare `{ routing: true }` → the `MFU-031` placeholder, **never silently falling back to memory while pretending the deep link worked**;
- **Illegal navigation and loops**: targets outside the sub app's own prefix (`../`, across prefixes), targets already containing the basePath (duplicated prefix) and illegal `go` arguments → `MFU-032`; more than 5 consecutive internal replaces (a redirect loop) → `MFU-033` (with the target chain attached; never silently back to the entry);
- **Lazy loading**: the default `/vue` and `/react` entries pull in no router library; the route-sync APIs only type-import the router libraries plus module-level on-demand prewarming;
- **Not promised**: SSR/RSC, cross-browser windows, route proxying for nested multi-level bridge child apps, TanStack Router and other router libraries (custom extension via the `BridgeHostNavigation`/`BridgeChildRoute` ports is possible).

<a id="dev-types"></a>

## Remote types (generation and sync)

Remote types are on by default (`dts: true`). The chain is **provider generates distributable declarations → host syncs automatically → TypeScript discovers them** — no remote source on the host machine, no hand-written tsconfig paths:

- **Provider**: dev generates in the background (vue-tsc / TypeScript, honoring the project's real tsconfig) from public exposes, producing a **declaration closure** — default/named/type exports, generics, function overloads, re-exports and real Vue SFC props/events come from the official toolchain. Source aliases are rewritten to in-bundle relative references; cross-project source paths and local absolute paths are never emitted. Compile errors within the selected checking scope mean **no** type resource is produced (the manifest omits `types`; the build prints a TYP-001 diagnostic). The prod build ships the declaration resource (`fulgurjs-types/`) with the output, and the manifest carries its location and content digest.
- **Included dependencies**: static imports, path aliases, `import type` / `import("…")` type references and Vue script dependencies are checked. Imported local `.d.ts` contracts are retained; style-only side-effect imports are omitted. Runtime `import()` assembly is outside the public declaration closure. Keep public props and similar contracts in a type file shared by the entry and implementation.
- **Host**: dev syncs in the background (never blocking the dev server; bounded retries while the remote is starting, automatic updates after recovery; content-digest generations refresh on source changes). Sync performs integrity checks (per-file digests, path boundaries, size/count caps) and **atomically replaces** the directory after a complete download — interruptions or failures keep the previous complete generation and report an explicit stale state. Output lands in `src/fulgurjs/types/` (`.fulgurjs/types` without a src layout; `dts.dir` overrides): `<remote>/modules.d.ts` (ambient module declarations) + `<remote>/registry.d.ts` (the type registry) + `metadata.json` (the generator ledger — cleanup only touches ledger-listed files, never user files).
- **TypeScript discovery**: the default directory sits under `src`, so a regular `include: ["src/**/*"]` works with zero configuration; the generated code contains no relative imports, so the host's `moduleResolution` (bundler/NodeNext/…) never affects discovery. If the directory is excluded or a strict `files` allowlist misses it, dev and `fulgurjs types` report TYP-006 with the exact config file and minimal fix. The plugin **never** rewrites your tsconfig during dev startup.

When local dev consumes a deployed remote, types come from the manifest beside the complete production `.js` entry configured in `remotes[alias].dev`, using the same provider as the module. No provider dev server is required. The browser loads JS; the consumer Node development process downloads declarations, so verify network access for each. See the [complete configuration and workflow](../guide/components-and-modules.md#local-development-against-a-deployed-remote).

Providers automatically generate expandable views for exported non-generic data objects. Direct type imports can show inherited fields in both type-name and parameter-variable hovers while retaining readonly, optionality and field documentation. Advanced signatures are preserved. See [direct-import field display](../guide/components-and-modules.md#direct-imports-must-also-show-fields-on-hover) for scope and acceptance.

Provider dev can restore successful cross-restart snapshots after validating inputs and declaration digests. Snapshots live under node_modules/.cache/fulgurjs/types and survive shutdown; private compiler temporary directories do not. Changed inputs or invalid snapshots regenerate. Build/CLI always verify independently. See [cache lifecycle and invalidation](../guide/components-and-modules.md#reusing-types-across-dev-server-restarts).

### Entry checks for the string APIs (type registry)

`loadRemote`, `remoteComponent`, `createVueBridgeApp` and `createReactBridgeApp` share one registry (`FgRemoteTypes`, populated by the synced output) with plain imports:

- **Synced entry literals** get real module/component/bridge types — parameters, return values, props and `appProps` are all checked precisely; `remoteComponent` only accepts exposes whose default export is a component, and the bridge factories accept typed bridge-contract default exports, including defineBridgeApp and defineApplication (a plain module masquerading as one is a compile error);
- **Misspelled entry literals** fail at the **call site** once the registry is non-empty (no wide string overload can absorb them);
- **Dynamic string variables** (entry names assembled at runtime) always pass with an `unknown` result — an honest boundary: loading still works, the type system just does not know the remote's real shape; narrow with an explicit generic when needed;
- **No types synced** (old remote / `dts: false`): all literals pass with `unknown` results; pages run normally. Precise checking requires upgrading the remote with `dts: true`.

Bridge `appProps`: props declared by the provider as `defineBridgeApp<{ userId: string }>(factory)` survive the declaration closure into the host wrapper component (checked in Vue templates and JSX); remotes without a concrete declaration get an honest `Record<string, unknown>` — the tooling never invents business fields.

Direct extraction of remote component props (Vue): `FgVueRemoteProps<S>` (re-exported by `/vue`, matching `FgReactRemoteProps<S>` on `/react`) reads the real props of a remote component from the same registry — constructor-shaped components expose their instance `$props`, function components their first parameter signature; required/optional markers, readonly, unions and nested shapes keep the provider's semantics. Non-component entries yield `never` (an honest refusal); unsynced/dynamic entries yield `Record<string, unknown>` (matching remoteComponent's permissive boundary, never inventing fields). Prefer it over the `InstanceType<typeof Component>['$props']` chain when annotating local parameter state.

### CI and offline checks (`fulgurjs types`)

Run `npx @fulgurjs/federation types` before typecheck (see the [CLI reference](cli.md)): providers validate declaration generation (closure compile errors → **non-zero exit**), hosts sync declarations per `--mode dev|prod` and verify external type dependencies resolve (missing ones list the package and install command, TYP-005). A fresh clone in CI does not need a browser or dev server first. `--check` only verifies the local cache against its recorded generation — it does not go online and does not attest the remote's latest.

### Tooling requirements

Declaration tooling stays Node-side and never enters the browser runtime or the shared dependency graph: pure TS/React projects need `typescript`; providers with `.vue` exposes need `vue-tsc` (templates include it; a missing tool prints the install command for your package manager, TYP-007 — nothing is installed silently). React-only projects never require Vue tooling.

### Boundaries and known limitations (honest list)

- Declarations inherently expose the remote modules' interface structure — set `dts: false` to opt out of publishing;
- External type dependencies (third-party packages referenced by remote declarations, e.g. component libraries) must resolve in the host; when missing, the related types degrade with a TYP-005 install hint;
- Dynamically registered remotes (`registerRemote`) / promise remotes cannot be enumerated at compile time — they follow the dynamic boundary.

Whether to commit the generated directory: ignored by default (CI syncs with `fulgurjs types` before typecheck); projects valuing offline reproducibility (like this repo's templates) may explicitly commit the declaration snapshot — a fresh clone can typecheck out of the box while dev/CLI keep it updated as remotes evolve.

<a id="project-side"></a>

## Optional project-side composition patterns: keep-alive, loading hints, preloading, and the diagnostics page

These are optional host compositions, not automatically generated project features. The plugin supplies page adapters, loading options and preloading functions; the host owns RouterView, cache policy, scheduling and diagnostics pages.

### Page keep-alive: render KeepAlive in the host

A page flag `keepAlive: true` adds a wrapper name to the Vue adapter's `keepAliveNames`. The host must render a real `<KeepAlive :include="hostPages.keepAliveNames" :max="8">` to cache anything; 8 is an example cap, not a plugin default. Names select include, while the host chooses component keys. Caching parameter variants and restoring scroll are not automatic guarantees. React page adapters offer no equivalent keep-alive. See [ownership of page caching](../guide/remote-pages.md#page-specs-route-matching-and-keep-alive-ownership).

### Page loading UI: use existing options

Vue `createHostPages({ loadingComponent, delay, errorComponent, ... })` accepts custom loading UI directly; there is no need to switch loading APIs. `loadingComponent` is unset by default, `delay` defaults to 200 ms, and the default error component provides diagnostics/recovery. React uses `fallback` and `error`. A sample project's animated skeleton is not a built-in plugin page.

### Resource preloading: the project chooses when

```ts
import { preloadRemote } from '@fulgurjs/federation/runtime'

// An already-registered full spec, e.g. a form the user is likely to open next.
void preloadRemote('remote-a/business-form', { mode: 'prefetch' }).catch(reportPreloadError)
```

`reportPreloadError` is a business logging function, not a plugin export. An existing async flow may instead await and catch errors. `preloadRemote` does not execute business modules or setup/onSession. A manifest supplies the selected expose's JS/CSS, or all exposes when only a remote name is given; without a manifest only the entry is preloaded. Preloaded JS is not executed, but injected stylesheets can affect the current page globally.

`prefetch` adds low-priority resource hints and still requests the manifest; **it does not schedule browser idle time automatically**. Projects choose idle scheduling if needed. It does not await all downloads. `preload` additionally waits only for tracked stylesheet load/error, not completion/executability of all JS. Its Promise is not evidence of a successful mount.

There is no `host.prefetch` option or plugin parameter named `PREFETCH_REMOTES`; projects may keep their own list. Preload network/style problems for registered remotes are recorded as MFU-007; invalid calls such as unknown remotes may still reject and must be handled.

### Diagnostics pages: project-owned routes and access control

The plugin supplies `__FULGURJS_INFO__`, `__FULGURJS_SCOPE__` and `fulgurjs:error`, not an automatic route or permanent panel. Create a page under the project's real access-control scheme if needed. Do not default it to ignoreAuth or display tokens, sensitive context values or business data. Durations, state, versions and error summaries can be displayed as needed; this page is not complete business acceptance.

## Related documents

- Full plugin option fields and omitted semantics: [configuration reference](configuration.md)
- All CLI commands: [CLI reference](cli.md)
- All 48 error codes: [error code table](errors.md)
- Artifact endpoints and deployment rules: [deployment guide](../guide/deployment.md)
- Complete runnable projects: [examples](../../../examples/README.md)

## Complete public types

The [public type reference](types.md) lists every exported type and its fields by current import location.

## One application for standalone and bridge startup: `defineApplication`


Import from `@fulgurjs/federation/vue` or `@fulgurjs/federation/react`; no additional subpath. See [existing application assembly](../guide/existing-apps.md) for complete examples. Existing standalone startup can stay with a defineBridgeApp adapter reusing initialization. Main relocation is not required; defineApplication is optional unified startup.

| Item | Contract |
|---|---|
| Signature | `defineApplication<P extends object>(factory, options?) => Application<P>`; ordinary interfaces need no index signature |
| Options | Existing `DefineVueBridgeAppOptions` / `DefineReactBridgeAppOptions`; routing defaults to false, set true for host URL synchronization |
| Factory | Called for each mount/container; Vue accepts an asynchronous result, React requires a synchronous result |
| context.mode | Required: standalone or bridge |
| context.signal | Required, owned by this instance; aborted on unmount/external mount cancellation. Asynchronous tasks must observe it |
| context.routing | Provided by a routing-enabled bridge host, absent during standalone startup |
| Vue result | app or { app, router }; prefer the latter. Assemble stores, components, Providers and guards before returning an app whose router is not yet installed. Standalone uses a real web/hash router, installed and awaited by the plugin; bridge uses memory history: routing:true for host URL sync, or an automatically installed/awaited local memory router when sync is omitted |
| React result | ReactElement or { element: ReactElement, dispose?: () => void }. Dispose synchronously releases instance-owned resources. Return createReactBridgeRouter's element/dispose for bridge mode or RouterProvider plus router.dispose for standalone mode |
| start(target, props) | Selector or HTMLElement; props is required when P contains required fields. Resolves { element, unmount() } after Vue initial navigation/mount or React first root commit; does not await every page loader/request |
| Pending cancellation | application.unmount(element) cancels a pending start with AbortError; callers handle rejection and late factory results do not remount |
| Unmount | A handle only stops its own generation. Old handles cannot stop replacement instances. Failed unmount seals that definition's container until page refresh |
| Repeated mounts | Unmount before another start/mount in the same container. Different containers need different app/router/store instances |
| Host | The result implements BridgeApp (mount/unmount/routing) and is loaded by createVueBridgeApp/createReactBridgeApp; hosts do not call start |

### Explicit store ownership: `bindStoreToApp` (Vue only)

```ts
import { bindStoreToApp } from '@fulgurjs/federation/vue'
import { createPinia } from 'pinia'
import { useCounterStore } from './stores/counter'
const pinia = createPinia()
const useCounter = bindStoreToApp(useCounterStore, pinia)
const counter = useCounter()
```

Signature: `bindStoreToApp<T extends (...args: never[]) => unknown>(useStore: T, pinia: Parameters<T>[0] | (() => Parameters<T>[0])): T`. A proxy retains the function's parameter/return types and properties such as $id. An omitted/null first argument gets the bound instance; explicitly supplied instances are respected. No Pinia import, global activePinia mutation or global business store is introduced.

A getter is suitable only for a module with one unambiguous default instance initialized later; an unavailable instance throws a readable error. Concurrent application containers must bind their actual instances per factory and inject the bound functions into their own trees. Do not use a module variable overwritten by each mount. Normal component injection can keep native useStore.

Dev providers default to public-contract checking; `dts.devCheck: "implementation"` uses the full original static implementation gate. Build and CLI always check original source. Index/consumer metadata use `check: "contract"` to identify contract-only checks, which do not validate removed template/function implementations. See [public-contract generation](../guide/components-and-modules.md#public-contracts-in-dev-implementation-checking-stays-explicit) for exact eligibility, explicit rejection boundaries, and examples.

Contract mode stops on unsupported extraction or budget overflow; it never automatically expands into full implementation checking. Its independent ambient environment selects contract dependencies. See [budgets, global types and remedies](../guide/components-and-modules.md#why-the-read-boundary-is-required).
