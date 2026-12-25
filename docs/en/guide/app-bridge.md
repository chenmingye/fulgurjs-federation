# Sub app bridge: embedding a full sub app (Vue ↔ React)

**Preserve existing standalone startup and use defineBridgeApp to reuse business initialization for the bridge.** Choose defineApplication when the project deliberately wants plugin-managed startup for both modes. Neither requires duplicated business registration. Start with [first integration](first-integration.md) and [existing application reference](existing-apps.md).

> Scenario: mount a **full sub app** (with its own Router/store/menus) into a host of the other framework — a Vue 3 host embedding a React 18/19 child app, or the reverse. What is embedded is the child app: it creates its own component tree and the host only provides a DOM container; **no component type conversion happens** (Vue's `remoteComponent` cannot render React components directly).
>
> Import entries: the child app imports `defineBridgeApp` from `@fulgurjs/federation/vue` or `@fulgurjs/federation/react`; the host factories `createVueBridgeApp`/`createReactBridgeApp` likewise come from `/vue` and `/react`.

## Product scope

- Supported: bidirectional embedding with site-level mount/unmount; sub app internal routes synced with the host URL (explicit opt-in, see [URL sync](url-sync.md); off by default; the child factory must create its memory router); controlled sessions (switch/logout); nesting (multiple bridge instances on one page, A→B→C multi-level).
- Not supported: component-level interconversion, Angular, SSR/RSC, JS sandbox, automatic CSS isolation (see [supported scope](../troubleshooting/compatibility.md) and the [sandbox boundary audit (Chinese)](../../maintainers/沙箱边界审计.md)).

<a id="dual-framework-installation-contract-required-for-bridge-hosts"></a>

## Framework dependencies: same-framework versus cross-framework

**Same-framework bridging only requires its own framework**: Vue-in-Vue does not need React, and React-in-React does not need Vue.

The cross-framework templates use this recommended arrangement: **the host provides both framework runtimes**, so it installs `vue` + `react` + `react-dom` and shares all three as singletons in the same scope. These dependencies belong to that provider arrangement; the bridge factory does not unconditionally import the other framework. If the child provides its own framework runtime instead, explicitly configure providers, consumers and fallback for that scope rather than removing dependencies while leaving consumption configured.

```ts
// Bridge host fulgurjs.config.ts
import type { FederationOptions } from '@fulgurjs/federation'

export default {
  name: 'bridge-host',
  remotes: {
    'react-remote': { dev: 'http://localhost:5303/react-remote', prod: '/react-remote' },
  },
  shared: {
    vue: { singleton: true },
    react: { singleton: true },
    'react-dom': { singleton: true },
  },
} satisfies FederationOptions
```

The child app only installs and shares its own framework (Vue child app: `vue`; React child app: `react` + `react-dom`). Shared subpaths (`react/jsx-runtime`, `react/jsx-dev-runtime`, `react-dom/client`) are negotiated to a single instance by the shared mechanism; the host configuring shared for `react` and `react-dom` is the prerequisite for that subpath negotiation. The zero-other-framework promise of pure Vue/pure React projects is unaffected. Missing required instance identity can cause Invalid hook call or isolated state. `MFU-010` specifically means the selected singleton version fails a consumer range; it is not a general detector for missing singleton configuration. When multiple React major versions share a page, singleton cannot make incompatible versions compatible; isolate them into separate scopes per [version isolation](sharing.md#sharescope-group-isolation-react-1819-on-the-same-page).

## Child app side: `defineBridgeApp`

The module exposed as `./bridge` declares the contract object as its **default export**. The plugin verifies that both `mount`/`unmount` are functions, otherwise `MFU-015`.

**Vue child app** (`@fulgurjs/federation/vue`):

```ts
// src/bridge.ts — fulgurjs.config.ts: exposes: { './bridge': './src/bridge.ts' }
import { createApp } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { defineBridgeApp } from '@fulgurjs/federation/vue'
import App from './App.vue'
import { routes } from './routes'
import { setupRouterGuard } from './permission'

export default defineBridgeApp((props) => {
  const app = createApp(App, props)
  const router = createRouter({ history: createMemoryHistory(), routes })
  setupRouterGuard(router)
  // Install this app’s Pinia, i18n and other business plugins here; do not call app.use(router).
  return { app, router }
}, { routing: true })
```

Returning `{ app, router }` lets the plugin validate the host channel, await initial deep-link navigation through business guards, install the router, and mount the app. It disposes the connection on unmount and initialization failure. Async factories are supported. A missing host channel throws `MFU-034`; declare `{ routing: true }`.

Without URL sync, return an app (you may install a memory router yourself) and omit `{ routing: true }`. A standalone entry still uses web history and normal `app.use(router)`; a bridge entry uses memory history. Both entries can reuse business initialization without a global mode flag. To run additional logic after the initial route settles, use `installVueBridgeRouter(app, router, ctx)` and return the app only; do not return that router again.

**React child app** (`@fulgurjs/federation/react`; `react-dom/client` loads only at actual mount time):

```tsx
// src/bridge.tsx
import { MemoryRouter } from 'react-router-dom'
import { defineBridgeApp } from '@fulgurjs/federation/react'
import App from './App'

export default defineBridgeApp((props) => (
  <MemoryRouter>
    <App {...props} />
  </MemoryRouter>
))
```

**Layout and title awareness**: Vue components capture `getCurrentInstance()?.appContext.app` during setup and call `hasBridgeMount(app)`. React factories call `hasBridgeMount(ctx)` and pass the result through props or Context. The marker belongs to that app/context and does not affect other apps. Do not select router mode during static module evaluation: the standalone entry creates web history; the bridge factory creates memory history.

Contract semantics (the `BridgeApp` interface; `/vue` and `/react` share the same type definitions):

- `mount(el, props?): void | Promise<void>` — returning `void` means the first root commit has completed synchronously (Vue mounts synchronously); returning a Promise keeps the host pending until it resolves after the first root commit (React fulfills it via the contract's built-in commit probe; `root.render()` returning does **not** count as success). Failures before the first commit must throw/reject (the host converts them to `MFU-016`, `details.phase: 'mount'`) and clean up the created app/root.
- `unmount(el): void` — synchronously invalidates that container's generation and cleans up; unknown containers are a no-op. Unmounting while pending immediately invalidates the current generation; a late success/failure must not revive the DOM, rewrite host state, or produce an unhandled rejection. An error thrown by unmount is caught by the host and reported as `MFU-016` (`phase: 'unmount'`); that container's cleanup state is uncertain, so the plugin **persistently locks out the container**: neither same-page "retry load" nor a session switch will remount into that container (the default placeholder removes the "Retry load" button); only a full page refresh recovers; residual resources (event subscriptions/timers/global side effects) must be honestly investigated and fixed.
- Contract instances are **keyed per container el**: mounting the same contract in multiple places does not interfere; mounting again into the same container without unmounting is rejected (`MFU-016`, container already occupied) and does not overwrite the original instance.
- Child app internal errors after the first root commit are the responsibility of the **child app's own error boundary** — the host's ErrorBoundary/errorCaptured cannot catch render errors across roots, and the plugin does not pretend to be the fallback.

The second argument of `defineBridgeApp(factory, { routing: true })` declares the URL sync protocol; see [URL sync](url-sync.md).

## Choose session ownership before creating the host component

| Scenario | Recommended approach | Host responsibilities |
|---|---|---|
| Vue host with authentication observable in a reactive business store | Factory option `session: getIdentity` | Return a stable non-sensitive ID / null / undefined; omit the sessionKey prop and manual login-store renew/clear calls |
| React host or explicitly controlled login generations | Component prop `sessionKey` | Supply the generation through host state; update on login/reauthentication, preserve on token rotation, set null on logout; share one generation across same-page bridges |
| Public applications without session requirements | Omit both | Do not invent identities, empty session files or unused context |

See [first integration](first-integration.md) for complete automatic Vue wiring. **The host examples below demonstrate explicit mode**: `loginKey` comes from existing authentication state, not a hardcoded string. To use automatic mode, configure `session` and remove `:session-key`; they cannot be combined. `getLatestHostContext` and loading/error components represent existing project implementations; replace them or omit optional settings as appropriate.

## Host side: `createVueBridgeApp` / `createReactBridgeApp`

**Vue host** (`@fulgurjs/federation/vue`):

```vue
<script setup lang="ts">
import { createVueBridgeApp } from '@fulgurjs/federation/vue'
import { getLatestHostContext } from './host-context'   // the host's own synchronous pure getter

const RemoteReactApp = createVueBridgeApp<{ message: string }>('react-remote/bridge', {
  loadingComponent: MyLoading,
  errorComponent: MyError,     // receives the error prop and takes over the display completely
  retries: 1,                  // integer 0–10
  timeout: 15000,              // positive finite ms
  getContext: () => getLatestHostContext(),
})
</script>

<template>
  <RemoteReactApp :session-key="loginKey" :app-props="{ message: 'Hello from the Vue host' }" />
</template>
```

**React host** (`@fulgurjs/federation/react`):

```tsx
import { createReactBridgeApp } from '@fulgurjs/federation/react'
import { getLatestHostContext } from './host-context'

const RemoteVueApp = createReactBridgeApp<{ message: string }>('vue-remote/bridge', {
  fallback: <Spinner />,
  error: (err, retry) => <ErrorBox error={err} onRetry={retry} />,
  getContext: () => getLatestHostContext(),
})

export default function BridgePage() {
  return <RemoteVueApp sessionKey={loginKey} appProps={{ message: 'Hello from the React host' }} />
}
```

Both ends side by side:

| Item | `createVueBridgeApp` (Vue host) | `createReactBridgeApp` (React host) |
|---|---|---|
| Factory options | `loadingComponent?` `errorComponent?` (receives the `error` prop, takes over completely) `retries?` (integer 0–10) `timeout?` (positive finite ms) `getContext?` `session?` `sessionStorageKey?` | `fallback?` (pending placeholder) `error?` (node or `(error, retry) => ReactNode`) `retries?` `timeout?` `getContext?` `session?` `sessionStorageKey?` |
| Returned component props | `appProps: P` (business data) + `sessionKey?: string \| null` (control parameter, not mixed into business props) | Same on the left, `ComponentType<{ appProps: P; sessionKey?: string \| null }>` |
| Generics | `createVueBridgeApp<P>(spec, options?)`; P constrains only `appProps` | Same on the left |
| spec | Full `<remote>/<expose>`, same resolution rules as `remoteComponent`; no remotePrefixes/schema/deriveSpec | Same on the left |
| Default error placeholder | Diagnostic message (error code + root cause + fix) + "Retry load / Refresh page" | Same on the left |

## `appProps` snapshot semantics and multi-instance callback isolation (important)

**Separation of responsibilities**:
- **`AppContext` (`getContext` / `provideAppContext`) is for page-level shared capabilities only**: current user, tenant, locale, live credential getter (`getToken`), host global dictionaries, or shared stores. All bridge instances on the same page share one page-level context; never put per-dialog close/save/approval callbacks into `getContext`, or concurrent dialogs and reverse-order closes will overwrite each other.
- **`appProps` is for instance-scoped data and callbacks**: pass per-dialog or per-tab `recordId`, initial path, `onClose`, `onSuccess`, and `onSubmit` exclusively via `:app-props` / `appProps`. Each mount container receives its own isolated snapshot, keeping concurrent mounts, slow-A/fast-B races, nested dialogs, and reverse-order closes 100% isolated.

**Top-level fields are shallow-copied at mount time**; nested objects/reactive stores/functions keep their original references. Later top-level replacements are **not tracked and do not re-render the child app** — to reset, rebuild explicitly with `:key`/key.

## Activation, deactivation, and async task guards (KeepAlive / `active`)

When a remote child app is deactivated inside Vue `<KeepAlive>` or hidden by the host, it stays mounted (preserving form state and route position), but in-flight async requests may resolve after leaving the page, switching records, or unmounting.

- **Host side**: both `createVueBridgeApp` and `createReactBridgeApp` accept an optional `active?: boolean` prop (default `true`); Vue hosts also merge `<KeepAlive>` `onDeactivated` / `onActivated` automatically. Deactivating does not unmount or remount the child app, and reactivating resyncs routing automatically.
- **Child side**: the second factory argument `ctx` in `defineBridgeApp` / `defineApplication` exposes lifecycle queries and async guards:
  - `ctx.isMounted()`: whether this instance is still mounted;
  - `ctx.isActive()`: whether this instance is currently active;
  - `ctx.onActiveChange((active) => ...)`: subscribes to active/inactive transitions and returns an unsubscribe function (auto-cleaned on unmount);
  - `ctx.capture(getKey?, options?)`: captures the current mount generation and an optional business key getter (e.g. `() => recordId`), returning a `() => boolean` guard. Guards use **permanent invalidation (no revival)**: once invalidated by deactivation (default foreground tasks), an observed key change, unmount, or session recreation, the old guard permanently returns `false`; foreground guards created while inactive are immediately invalidated. Pass `{ allowInactive: true }` to allow background tasks across deactivation while still invalidating on unmount, session recreation, or observed key changes. Note: a plain stateless getter can only inspect the key when the guard is called and cannot detect an unobserved `A → B → A` round-trip in between.
  - `ctx.createScope()` / `ctx.createScope(initialKey)` (recommended for deterministic `A → B → A` protection; overloaded as `createScope<K = unknown>(): BridgeTaskScope<K | undefined>` and `createScope<K>(initialKey: K): BridgeTaskScope<K>`): creates a `BridgeTaskScope` bound to the instance lifecycle. Call `scope.setKey(nextKey)` when the active record changes (synchronously advances the generation when `!Object.is(prev, next)`, no-op on duplicate same-key assignments; in Vue pair with `watch(recordId, v => scope.setKey(v), { flush: 'sync' })`), or call `scope.invalidate()` when the same record is reopened as a new business instance, then create guards via `scope.capture(options?)`. Even if `A → B → A` occurs without ever calling the guard in between, both foreground and `allowInactive: true` old guards deterministically return `false` with zero extra listeners.

Host closures are not passed to the child app automatically. Three channels for live data, choose as needed:

| Scenario | What to use | Cost |
|---|---|---|
| The child app needs live host values (token, username, etc.) | Pass a **stable callback** (e.g. `getToken: () => store.token`); the child app gets the latest value when it calls | No remount; good for "reading" |
| Both sides share one piece of state | Pass the host store instance via `appProps` or AppContext; both sides subscribe to the same instance | The same Vue runtime can track an explicitly passed reactive object; React/cross-framework consumers need explicit subscriptions, not automatic reactivity conversion |
| Must re-initialize with new props | The host changes the bridge component's `key` to remount explicitly (unmount → full load chain again) | All state resets; do not trigger frequently |

Crossing roots inherits nothing: no host provide/inject, Pinia, React Context, or routing — needed data goes through `appProps`, AppContext, shared instances, or the child app installs its own.

## Session (sessionKey) and AppContext

`sessionKey` controlled semantics — only three values are accepted, with completely different meanings:

| Value | Meaning |
|---|---|
| Omitted (`undefined`) | No controlled session; a snapshot can still be provided or the existing AppContext reused; if the remote declares `onSession`, the existing runtime rules apply (no sessionKey → `MFU-013`) |
| `null` | Logged-out state: unmount immediately, keep an empty container, no more loadRemote; the host then calls `clearAppContext()` and removes/disables cached private pages |
| Non-empty string | Login generation. First render goes: getContext (if provided) → validate snapshot/existing context → the bridge layer calls `provideAppContext` → loadRemote → contract validation → `contract.mount(el, appProps snapshot)`; the remote's `onSession` uses the same generation |

Illegal values such as empty strings or numbers are rejected at mount with `MFU-017`.

### Recommended for Vue hosts: automatic sessions

Set a synchronous `session` identity getter in createVueBridgeApp options. Return a stable non-sensitive user ID, undefined while identity is restoring (pause without deleting restoration state), or null on explicit logout. The plugin generates/persists the random generation, adds it to AppContext, remounts on identity changes and clears on logout. No separate session.ts, sessionKey prop, or login-flow renew/clear calls are required.

Read reactive state; localStorage alone does not notify Vue. Never return a token/password/sensitive personal data: sessionStorage contains the non-sensitive identity and random generation. Token rotation with the same identity does not remount. Omission disables automatic sessions. Use sessionStorageKey for a custom namespace, shared by all remotes of one host. Combining automatic mode with a sessionKey prop errors; a conflicting explicit context sessionKey remains MFU-017.

See [first integration](first-integration.md#4-add-business-context-only-when-required) and the [Vue host template](../../../examples/templates/vue-host-react-remote/vue-host/src/App.vue). Unobservable same-account reauthentication cannot be inferred; include a business authentication-batch ID or use explicit sessions.

### Explicit control (Vue / React)

sessionKey props remain available for custom generation control. Vue createBridgeSession generates IDs and exposes renew/clear; keep it inside an existing meaningful auth/context module instead of a one-line wrapper file. Do not renew on token rotation. React hosts continue to provide controlled generations through state/hooks; the automatic Vue getter does not apply to React.

`getContext` is a **synchronous, side-effect-free getter**: called before the actual load on first load, retries, and session switches; it returns a snapshot object (Promises/thenables and non-objects are rejected — `MFU-016`, `phase: 'getContext'`). The bridge layer first validates that the snapshot's `sessionKey` matches the controlled value (on mismatch `MFU-017` and nothing is written globally); **after validation passes, the bridge layer calls `provideAppContext`** — the getter itself never writes globally. Without a getter, the existing `AppContext.sessionKey` must match the controlled value. On a generation switch, the bridge layer first calls `clearAppContext()` to clear old-account-only fields, then writes the new snapshot, guaranteeing zero residue of the old account.

Session change table:

| Trigger | Behavior |
|---|---|
| First render, `sessionKey` is a non-empty string | Full load chain (see above) |
| First render, `sessionKey` omitted | No controlled validation; a remote onSession without sessionKey reports `MFU-013` |
| `sessionKey` A→B | Recommended: the host first sets `null`, waits for unmount and `clearAppContext()`, then updates; on direct A→B, the wrapper first invalidates and unmounts A, and only after that completes writes B's context and mounts |
| `sessionKey` → `null` | Immediately invalidates the old load and unmounts; keeps an empty container and requests nothing more |
| Same-session re-render / only the `appProps` reference changes | No remount, no repeated loadRemote; business data is still the last mount snapshot |
| Clicking "Retry load" on the error placeholder | Rebuilds the attempt on the same page (loaded modules come from the runtime cache; failed entries re-fetch with a changed URL per the existing mechanism) |

**Multiple instances and page-level single session**: multiple instances of the same spec on one page are legal (contracts are keyed per el); `AppContext` is a page-level singleton — all controlled bridge instances on a page must share one session, and a later-mounted instance whose generation mismatches the active one is rejected with `MFU-017`. Hosting two accounts simultaneously on one page is not promised.

**Old requests never pretend to be cancelled**: work already inside `loadRemote` is not cancelled because the bridge layer invalidates it — late old results are discarded by generation (no mount, no overwrite, no unhandled rejection); the remote's `onSession` must honor the existing `signal.aborted` contract (check the signal after awaits and before writing private state).

## DOM ownership and lifecycle boundaries

- The wrapper component only creates and keeps a stable empty mount container; the pending/error placeholders are its siblings; host re-renders never patch inside the child app's root;
- The mount container defaults to `width:100%; height:100%` to fill the host-provided area — child apps commonly build layouts on `height:100%`, and an unsized container collapses that chain to zero (content ends up positioned outside the viewport); wrap it with your own sized element if you need a different shape;
- React host StrictMode double effects (mount→cleanup→mount) are safe;
- Vue `<KeepAlive>` deactivate is not unmount — a child app in a cached page keeps its root and state; if you want destroy-on-leave, do not cache that page, and the logout flow should also remove cached private pages;
- Window-level listeners/timers/back-registrations inside the child app must be cleaned up by the child app (see [remote page integration · page unmount cleanup checklist](remote-pages.md#page-unmount-cleanup-checklist)).

## Nesting

- Multiple instances on one page: mounting the same spec in several places is legal, keyed per container without interference; multiple bridge instances of different specs coexist just as legally;
- Multi-level nesting (A→B→C): each level is its own pair of "host factory + child app contract"; **bridge routing does not auto-proxy multiple levels** — C's URL sync is configured by B acting as a host itself; see [URL sync · out of scope](url-sync.md#out-of-scope);
- Runnable examples: templates [vue-host-react-remote](https://github.com/chenmingye/fulgurjs-federation/tree/master/examples/templates/vue-host-react-remote) / [react-host-vue-remote](https://github.com/chenmingye/fulgurjs-federation/tree/master/examples/templates/react-host-vue-remote) / [showcase](https://github.com/chenmingye/fulgurjs-federation/tree/master/examples/templates/showcase) (bidirectional + URL sync + multiple remotes coexisting).

## Error quick reference

| Error code | Trigger | Handling |
|---|---|---|
| `MFU-015` | The `./bridge` default export lacks `mount`/`unmount` or they are not functions | Build the contract object with `defineBridgeApp` |
| `MFU-016` | Bridge preparation/mount/unmount failure (`details.phase` distinguishes getContext/mount/unmount; the root cause carries the child app's original error) | Troubleshoot the child app initialization code by phase; a container whose unmount threw is persistently locked out — recover with a full page refresh |
| `MFU-017` | Session parameters inconsistent with AppContext (controlled sessionKey contradicts the global session, illegal values, page-level single-session conflict) | Unify controlled sessions on the page; change illegal values to a legal string/null/omitted |
| `MFU-013` | Remote declares onSession but the host lacks sessionKey | The host login flow provides a non-sensitive login generation ID (never a token) |
| `MFU-010` | The selected singleton version fails a consumer range | Align versions/requiredVersion; strictVersion:true rejects conflicts; use distinct scopes for different React majors |

## Bridges inside third-party renderers: props are not host context

Engines such as AMIS may ship their own React renderer even inside a Vue application. Identify the actual renderer and framework instance first. Use `createReactBridgeApp` when the renderer uses the same supported React/ReactDOM. In an existing Vue host with an incompatible third-party React, the renderer can instead host an **existing Vue bridge view** inside an empty DOM element. Do not pass hooks or components from another React copy into that renderer.

Three separate contracts must hold:

| Contract | Purpose | Source |
|---|---|---|
| `appProps` | Business data passed to the remote application factory | Provider declarations and synchronized types; the SDK does not infer the meaning of `data` |
| `getContext` | Current user/getToken/events before remote loading and initialization | A synchronous getter wired by the host adapter |
| Session and disposal | Identity changes, logout, late mounting, close, and recovery | The lifecycle of `createVueBridgeApp` / `createReactBridgeApp` |

The low-level `loadRemote → contract.mount(el, appProps)` protocol does not automatically turn `appProps.data` into `AppContext`. The remote shell may obtain credentials from its props while a nested remote form reads `getAppContext()`, leaving that form's requests without an authorization header. Local authentication caches can mask this in same-origin deployments. A development host consuming production modules with different cache prefixes can then fail with 401. Check whether requests use the **latest host credential getter**, rather than concluding that a 200 entry response validates all integration wiring.

### Reuse a Vue host view instead of duplicating the bridge state machine

The existing view should use `createVueBridgeApp`, provider-owned business types, and real `session: getIdentity` / `getContext` wiring as shown above. The third-party renderer only hosts and disposes that view; it does not implement a second loader, session manager, context writer, retry loop, or generation tracker.

This is a complete lifecycle skeleton for an **existing, correctly wired** `RemoteDialog.vue`. The view accepts `appProps`; `ApprovalBridgeProps` comes directly from provider-generated declarations. Do not create another contract file or duplicate the business DTO.

```ts
import type { App } from 'vue'
import type { ApprovalBridgeProps } from 'approval/bridge'

export function attachDialog(
  element: HTMLElement,
  appProps: ApprovalBridgeProps,
  onError: (error: unknown) => void,
): () => void {
  let disposed = false
  let host: App | undefined
  void Promise.all([import('vue'), import('./RemoteDialog.vue')])
    .then(([{ createApp, h }, { default: Dialog }]) => {
      if (disposed) return
      host = createApp({ render: () => h(Dialog, { appProps }) })
      host.mount(element)
    })
    .catch(error => { if (!disposed) onError(error) })
  return () => {
    disposed = true
    host?.unmount()
  }
}
```

`approval/bridge` and `ApprovalBridgeProps` stand for the real provider and its exported contract; `RemoteDialog.vue` is the existing host view. Use their real files and exports; do not create empty modules to satisfy these example imports. Call the returned disposer from the renderer's real teardown callback. Keep framework-owned children out of the Vue container and place loading indicators in a sibling. Closing during import prevents creating the host; closing afterward unmounts Vue and invokes the SDK's cancellation, remote disposal, and container-locking rules.

Do not call `clearAppContext()` when closing an individual dialog: it clears page-wide context and session initialization state used by other active instances. The thin host does not duplicate UI registration or application assembly; those remain in the remote factory.

### Required verification

- Stop provider dev servers, consume formal production modules from a dev host, and click the actual renderer button rather than directly mounting a test harness.
- Verify the shell, real nested business values, and authorization header against the latest getter. Store only credential digests in evidence.
- Exercise close/reopen, close while loading, identity changes/logout, late success/failure, and repeated rounds. Check for stale values, stale notifications, and leftover instances.
- Report same-origin, cross-origin, and DEV_PROD separately. Creating the Vue host is not proof that remote content is ready.
