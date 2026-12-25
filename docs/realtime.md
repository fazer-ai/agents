# Realtime / WebSocket

The realtime feature lives in `src/api/features/realtime/`, plus the reusable `useWebSocket` hook in `src/client/hooks/`. It has one route, the per-tenant events channel below. The playground's call (`src/api/v1/voice.controller.ts`) is a socket of its own and shares the session handling described here. Use them as the reference when adding any WS route.

Fan-out goes through **Bun's native pub/sub**: `ws.subscribe(topic)` registers the socket as a listener and `server.publish(topic, data)` (wrapped by the service's `publish()` after `src/index.ts` calls `setPublisher(...)`) delivers to every subscriber without us iterating manually. The publisher is process-global, so a webhook, a job or a REST route publishes the same way. Closing the socket auto-unsubscribes; there is no explicit `ws.unsubscribe()` call in the close handler.

## Per-tenant events channel (`/api/realtime/events`)

The product's operational realtime (conversation metadata changes) rides this route. It is a **server-push only** socket (no `message` handler): the subscription topic is decided entirely server-side in `open`.

- **Topic** `TOPICS.tenant(tenantId)` → `tenant:<id>`. Payloads are **METADATA ONLY** — never message body or contact name, so a subscriber sees no more than the read API exposes. The event kinds that ride this one topic:
  - `ConversationEvent` (`type:"conversation"`) — a **persisted** mirror change: status, assignee, `lastEventAt`, our internal conversation row id.
  - `AgentActivityEvent` (`type:"agent-activity"`) — a **transient** "the agent is working" signal (the operator's typing indicator), NOT stored. `phase` is the envelope (`started` → `step`* → `finished`); `stage` is the coarse step (`thinking` = the model generating; `tool` = a tool executing, with its name in `tool`). Metadata only — an enum plus a tool name (operator config they already see), never content.
  - `KnowledgeDocumentEvent` (`type:"knowledge-document"`) — a document's ingest moved to another status, so the knowledge screens update without polling.
  - `AgentConfigEvent` (`type:"agent-config"`) — an agent's config changed (saved via the editor, the REST API, or the MCP server). Metadata only: agent row id + the new `updatedAt`. The open Agent editor compares `updatedAt` against the version it loaded and shows a "changed elsewhere" banner; the save itself carries an `updatedAt` precondition (409 `errors.agentModifiedElsewhere` on stale) as the authoritative anti-overwrite guard, so a missed WS event never lets a silent overwrite through.
- **Cross-tenant gate** (`resolveEventsTenant` in `realtime.service.ts`) is the WS analogue of the REST `X-Tenant-Id` rule, reusing the same `resolveRequestTenantContext` + `authorize` so the two transports cannot diverge:
  - a tenant-bound user (`TENANT_ADMIN`/`AGENT`) is **locked to their own tenant** — any `?tenantId=` selector they pass is ignored and flagged as an anomaly (no cross-tenant leak);
  - a `SUPER_ADMIN` **follows the active tenant** passed as `?tenantId=` (the same value the header switcher persists), authorized for any target;
  - a `SUPER_ADMIN` with no/invalid selector resolves to `no-tenant` (nothing to stream yet) — the socket stays open and subscribes to nothing.
- **Tenant switch = full reload.** The header `TenantSwitcher` reloads the page on change (the TOCTOU-safe switch), so the client hook remounts and reconnects with the new selector; there is no mid-connection re-subscribe.
- **Emit points.** `broadcastConversationEvent(tenantId, …)` is the HTTP→WS bridge, called from the Chatwoot webhook processor (canonical, only on an *applied* non-stale mirror change) and from the REST conversation ops (`handoff`/`return`/`setStatus`, optimistic — the webhook reconciles canonically). A reply is not emitted (no mirror metadata change). `broadcastAgentActivity(tenantId, …)` is emitted by the **agent runtime** (`src/graph/`): the `AgentStatusReporter` LangChain callback (`src/graph/status.ts`) fires `step` events as the graph progresses (model start → `thinking`; tool start → `tool`+name), and `runAgentTurn` wraps the invoke with `started()`/`finished()` so the indicator appears before the first token and a `finished` is **guaranteed in a finally** (every exit — posted, empty, taken-over, thrown — clears it). The reporter is a no-op when the conversation has no mirror row id. `broadcastAgentConfigEvent(tenantId, …)` is emitted by `updateAgent` / `replaceAgentToolSelections` (`src/modules/agents/service.ts`), so REST and MCP agent writes both fan out to any open editor.
- **Connection cap.** `tryAttachEvents`/`detachEvents` hold each user to `realtimeConfig.maxConnectionsPerUser` (5) open sockets; the sixth is closed with `WS_CLOSE.POLICY_VIOLATION` (1008). Combined with the global HTTP rate limiter (which throttles new upgrades per IP), this caps both the burst rate and the steady-state footprint per user.
- **Frontend.** `useTenantEvents` (`src/client/hooks/useTenantEvents.ts`) wraps `useWebSocket`, follows `user.tenantId ?? getActiveTenantId()`, and stays disabled until a tenant is known. It exposes `onConversation` and `onAgentActivity`. `ConversationsPage` is the reference consumer (merge-in-place on known rows, refetch on an unknown id, plus refetch-on-mount as the disconnect safety net; a per-row "working" dot driven by `onAgentActivity` with a client-side TTL). `ConversationDetailPage` renders a chat-style typing bubble from `onAgentActivity`. The **TTL is load-bearing**: a publish during a socket gap is lost (Bun no-ops an absent subscriber), so a stuck indicator auto-clears after ~30s even if its `finished` never arrives.

## Backend pattern

```ts
new Elysia({ prefix: "/realtime" })
  .use(authPlugin)
  .use(originPlugin)
  .resolve(async ({ getAuthUser }) => ({ user: await getAuthUser() }))
  .ws("/events", {
    requireAuth: true,                 // macro from authPlugin gates the upgrade
    requireAllowedOrigin: true,        // macro from originPlugin, see "CSRF / CSP"
    async open(ws) { /* registerAndRecheck(ws, user) first; key state by String(ws.id) */ },
    close(ws, code) { /* untrackSocket + cleanup keyed by String(ws.id), NOT the ws wrapper */ },
    error({ error }) { /* logger.warn */ },
  });
```

- **Auth.** `requireAuth: true` reuses the macro from `authPlugin`. `beforeHandle` runs before the upgrade; without a valid `auth_token` cookie the upgrade is aborted with a 401. Pre-upgrade close codes are not customizable, so what the client surfaces depends on the runtime: browsers report `CloseEvent.code: 1006` (abnormal closure), while Bun's WebSocket client has been observed surfacing `1002` (protocol error) for the same path. Any tests or diagnostics that key off the code on rejected upgrades should accept either value.
- **Per-connection user.** `.resolve()` runs after the auth gate and contributes `user` to context. Inside the WS handlers it surfaces as `ws.data.user`. Defensive null check before using it.
- **Close codes.** `WS_CLOSE` constants live in `src/api/lib/realtime.ts`. Use **`WS_CLOSE.NORMAL` (1000)** for clean shutdown, **`WS_CLOSE.UNAUTHORIZED` (4401)** when a previously-valid session is revoked mid-connection, **`WS_CLOSE.SESSION_EXPIRED` (4402)** for explicit expiry, and **`WS_CLOSE.CREDENTIALS_CHANGED` (4409)** when the account's password changed. 4409 is deliberately not an auth-lost code: the client reconnects, which works for the tab holding the re-issued cookie and fails the upgrade for a revoked session. The 4xxx codes only apply after the upgrade has succeeded.
- **Revocation reaches open sockets.** The service tracks every socket of the events channel, and the playground's call socket (`voicePlaygroundController`, which runs the agent's real tools as the operator), by user, with the session (`jti`) that opened it (`trackSocket`/`untrackSocket`, Bun's raw socket keyed by `ws.id`). A password change closes all of the user's with `closeUserSockets` (4409); a logout closes only the ones its session opened with `closeSessionSockets` (4401). A socket whose re-check at `open` is refused closes with 4401 when a logout ended its session, and 4409 otherwise. `open` registers a socket for that sweep FIRST and only then re-reads its session (`getAuthUser`, which checks the password fingerprint): a change landing between the upgrade and `open` is caught by one or the other, never neither. A new route opened under a session registers the same way, through `registerAndRecheck`. A role change does not close a socket, so the playground's call reads the operator's role again when the call starts and before each tool it runs: an operator no longer an admin of the call's tenant runs nothing more, and the call closes with 1008. Process-local, like the rest of this state.
- **No app-level heartbeats.** Bun sends WS ping frames automatically (`sendPings: true`) and catches dead connections by idle timeout.
- **No `response` TypeBox schema.** Elysia's WS validator (last verified on **1.4.28, 2026-05-11**) rejects every value returned from a `.ws()` `message` handler when a `response` schema is set, with empty `errors: []` arrays. Verified against literal-only, union-of-literal, union-of-object, optional and required forms; all fail. The same failure mode shipped the server closing the socket with 1008 on every successful round-trip, which the client read as a reconnectable disconnect. **`body` validation works correctly**, for a route that takes messages. Client-side type safety for incoming server messages comes from the `useWebSocket<TIn, TOut>` generics. No upstream issue tracks this specifically as of the verification date; **re-verify on every Elysia minor version bump** with a `bun dev` round-trip before reintroducing `response`. Related upstream context: 1.4.17 changelog and issue [#1563](https://github.com/elysiajs/elysia/issues/1563) fixed a separate WS validation gap (Zod/standard schema), which is what makes a fresh smoke test mandatory.
- **Key per-socket state by `String(ws.id)`, not the `ws` wrapper.** Elysia 1.4.x wraps the underlying Bun socket in a fresh JS proxy for every lifecycle hook (open/message/close), so `wsFromOpen === wsFromClose` is `false` even for the same connection (upstream issue [elysiajs/elysia#1716](https://github.com/elysiajs/elysia/issues/1716), open). Using `ws` as a `WeakMap` / `WeakSet` key silently breaks every "remember this socket" pattern: close handlers cannot find what open stored and slots are never released. `ws.id` (string from the Bun adapter) IS stable across hooks for one connection: the realtime feature uses `String(ws.id)` as the key into `Map`/`Set` everywhere. `ws.data` and `ws.raw` are also stable, but `ws.id` is the canonical handle.
- **State per process.** `realtime.service.ts` keeps the open sockets and the per-user counts in process-local `Map`s, and Bun's pub/sub is also single-process. Single-instance servers are fine; horizontal deploys need a pub/sub bridge that mirrors topic publishes across nodes, so a publish on one Bun process reaches subscribers on others, and the same for the logout and password-change sweeps and the connection cap.

## Adding a new topic

- Add the topic to `TOPICS` in `realtime.service.ts`. Constants beat free-form strings: typos can't silently route messages into the void.
- **The server decides the subscription**: call `ws.subscribe(topic)` in the `open` handler based on `ws.data.user`, as `/events` does. A client that names its own topic needs a server-side permission check before the `ws.subscribe(...)`, since anyone subscribed receives every publish on the topic, and the same check again on each publish it makes, since having joined is not permission now.
- For server-side publishes from outside a WS handler (cron job, REST endpoint, background queue, webhook), call the service's exported helpers (`broadcastConversationEvent`, `broadcastAgentActivity`, etc.); they go through the injected publisher and hit `server.publish(topic, data)`.
- `server.publish(topic, data)` includes the sender; `ws.publish(topic, data)` excludes them.
- The wire format for published events is JSON. The client-side `useWebSocket<TIn, TOut>` generics carry the type union; topic information is NOT round-tripped on the wire, so give each event a distinct `type`.
- **No explicit `ws.unsubscribe(...)` in the close handler.** Bun cleans up topic subscriptions when the socket closes, so calling it from `close` is redundant and racy. Only call `unsubscribe` if you intentionally want to drop a subscription mid-connection.

## Frontend hook

`useWebSocket(subscribe, options?)` in `src/client/hooks/useWebSocket.ts` wraps an Eden Treaty `.subscribe()` factory with React lifecycle, reconnection, and status reporting.

```tsx
const subscribe = useCallback(
  () => api.api.realtime.events.subscribe({ query: {} }),
  [],
);
const { status, lastMessage, reconnect } = useWebSocket<never, ServerMessage>(
  subscribe,
  { onMessage: (msg) => { /* ... */ } },
);
```

Contract:

- **Factory must be stable across renders.** Wrap it in `useCallback([])` or define outside the component. The hook does not re-subscribe when the factory identity changes; call `reconnect()` to apply new args.
- **Status states:** `idle` (`enabled: false`), `connecting`, `connected`, `reconnecting`, `disconnected`, `error`.
- **Auto-reconnect** with exponential backoff (1s → 30s cap) and 50–100% jitter. Capped by `maxAttempts` (default 10; pass 0 for unbounded).
- **Terminal close codes** (no reconnect): `1008` (server policy violation, e.g. cap hit or invalid message) and `4401`/`4402` (auth lost). The hook parks at `error` (1008) or `disconnected` (4401/4402) instead of cycling through the retry budget.
- **Handshake-failure cap.** Three consecutive closes before a single successful `open` park the hook at `error`. Failing to even upgrade is almost always permanent within a tab's lifetime (auth lost without 4401, origin blocked, server unreachable), so short-circuiting beats burning ~10 minutes of backoff retries on the same rejection.
- **`pauseWhenHidden`** (default `true`) cancels pending reconnect timers when the tab is hidden; one immediate attempt on becoming visible again. Saves battery and server load on background tabs.
- **Auth integration.** Close codes `4401`/`4402` stop reconnection and dispatch `window.dispatchEvent(new CustomEvent("auth:unauthorized"))`, piggybacking the same channel the HTTP 401 handler in `src/client/lib/api.ts` already uses. The hook also listens for that event and closes the socket cleanly on logout to suppress reconnect storms.
- **Cleanup.** `useEffect` cleanup calls `socket.ws.close(1000, "unmount")`. The 1000 code tells the close handler this was clean: no retry, no `auth:unauthorized` dispatch.

## CSRF / CSP

The WS upgrade is double-gated against CSRF: `SameSite=Lax` on the auth cookie (browser-enforced) plus a server-side `Origin` header check (`requireAllowedOrigin`), which compares against `CORS_ORIGIN` via `isOriginAllowed()` from `src/api/lib/origin.ts`. The server-side check is the load-bearing half: some browsers historically did not honor `SameSite` on WebSocket upgrades.

Same-origin WS (`ws://` in dev, `wss://` in prod) is covered by `'self'` in `connect-src` per CSP3, so no CSP directive changes were needed.
