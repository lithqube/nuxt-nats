# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## Commands

```bash
# First-time setup / after module source changes
npm run dev:prepare

# Unit tests (no Docker required)
npm test

# Single unit test file
npx vitest run test/unit/consumer.test.ts

# Integration tests (requires Docker — uses Testcontainers)
npm run test:integration

# Same, against another server version (default nats:2.10-alpine; CI runs 2.10 and 2.15.4)
NATS_IMAGE=nats:2.15.4-alpine npm run test:integration

# Single integration test file
npx vitest run --config vitest.integration.config.ts test/integration/kv.test.ts

# Both suites
npm run test:all

# TypeScript check (module + playground)
npm run test:types

# Lint
npm run lint

# Coverage (floors on credentials/**, synadia/**, cli/rotate.ts; also a CI job)
npm run test:coverage

# Bun smoke test: needs `npm run dev:build` first and Docker. Runs the built playground under
# Bun over TCP, WebSocket and transport 'auto' (also a CI job; BUN=/path/to/bun to pick a binary)
npm run test:bun

# Pack the module and type-check it in a clean Nuxt consumer (AUDIT=1 also audits runtime deps; also a CI job)
npm run test:package

# Full gate as one pass/fail table (--quick: lint/unit/types; --live: + Synadia Cloud)
.claude/skills/verify/run.sh

# Live tests against a real Synadia Cloud account (skipped unless SYNADIA_LIVE=1)
SYNADIA_LIVE=1 SYNADIA_NATS_USER_ID=<id> npm run test:live

# Regenerate the full Control Plane types after updating openapi/synadia-control-plane.yaml
npm run gen:synadia

# Build the distributable module
npm run prepack

# Start playground dev server (smoke-test the module end-to-end)
npm run dev

# Version management
npm run version:bump-alpha    # 0.1.0 → 0.1.0-alpha.1
npm run version:bump-minor    # → 0.2.0-alpha.0
npm run version:bump-major    # → 1.0.0-alpha.0
npm run version:print-tag     # prints v0.1.0
```

0.1.0 is the first release (`latest`); betas shipped on the `beta` tag before it. Do not run `version:bump-alpha` on a beta or stable version: `--preid=alpha` moves `0.1.0-beta.N` back to `0.1.0-alpha.0`. There is no `release` script; the beta and stable steps are in CONTRIBUTING.md → Releases. npm is the only package manager (`package-lock.json`).

---

## Architecture

### How the module wires into Nitro

`src/module.ts` registers, via `@nuxt/kit`:
1. The connection plugin (`src/runtime/server/plugins/nats.ts`) — runs once at startup
2. When `nats.consumers` is non-empty, a generated plugin (`nats-consumers.mjs`, see [Declarative consumers](#declarative-consumers)), registered after the connection plugin
3. Auto-imports from `src/runtime/server/utils/` — all utils, and their exported types, are available without imports in `server/`
4. A health route handler (`src/runtime/server/api/health.get.ts`), unless `health.enabled` is `false`

In the `nitro:config` hook it registers the virtual module `#nuxt-nats/credentials-provider` (see [Credential providers](#credential-providers)) and marks the `@nats-io/*` and `@synadia-ai/*` packages as Nitro externals. With `nats.synadia` set and no explicit `servers`, it fills in the Synadia Cloud endpoints (`src/synadia.ts`). It warns on a build when a credential is set literally in `nuxt.config` (it would be serialized into `.output`), and, with `synadia`, about provisioned streams without `maxBytes`.

The connection plugin resolves credentials (a `CredentialManager` when `nats.credentials.provider` is not `static`, otherwise `describeAuth()` + `validateJwt()` on the static settings), connects, provisions declared streams, then publishes the JetStream client and manager (`_js`/`_jsm`), and registers SIGTERM/SIGINT handlers. The Nitro `close` hook is also registered but is unreliable (nitrojs/nitro#4015) — the manual signal handlers are the real shutdown path. `drainAndClose()` runs `stopAllAgents()` → `closeAgents()` → `stopAllConsumers()` → `nc.drain()` → credential manager `dispose()`, each step error-isolated.

**Nitro (nitropack 2) calls server plugins in order without awaiting async ones.** Every plugin after `nats.ts`, the generated consumers plugin and the app's own `server/plugins/` included, runs while the connection is still pending, so code that runs at plugin time must not assume `_nc`/`_js` exist. `defineNatsAgent()` polls `getNatsConnection()` and `defineNatsConsumer()` polls `getJetStream()`, both every 250 ms, before starting. `_js`/`_jsm` are set only after `provisionStreams()`, so a consumer that starts at boot never looks up its durable on a stream that is still being created.

### Singleton isolation for testing

`_nc`, `_js`, `_jsm` (and the auth mode shown by health) live in `src/runtime/server/plugins/_connection.ts` — a file with **no Nitro imports**. This is the critical design decision: importing from `nats.ts` in tests would pull in `nitropack/runtime` (and `#nitro-internal-virtual/storage`) and crash. All utils and tests import from `_connection.ts` directly.

`_setConnectionForTesting(nc, js, jsm)` is the integration test entry point — it wires a real Testcontainers connection into the singletons without touching the Nitro plugin.

The exceptions are `test/unit/statusHandling.test.ts` (for `handleStatus()`) and `test/unit/natsPlugin.test.ts` (for the boot order): they mock `nitropack/runtime` with `vi.mock` first, then load the plugin with a dynamic `await import()`.

### Connection lifecycle hooks

`useNatsHooks()` (in `utils/useNatsHooks.ts`) registers callbacks via module-level arrays `_connectErrorHooks`, `_reconnectHooks`, `_disconnectHooks`, `_credentialsRefreshedHooks`, `_credentialsErrorHooks`. The Nitro plugin's `handleStatus()` and connect-error catch call the corresponding `_fire*()` functions; the credential manager's events fire the two credentials hooks. Hook errors are caught and silently discarded — they must never affect module behavior.

`handleStatus()` forwards `reconnect` only on the disconnect → reconnect transition (the `_wasDisconnected` flag), because the client emits a `reconnect` status per retry attempt (nats.js#423); `disconnect` fires every time. Status errors whose message contains `Authorization`, `Permissions Violation` or `Authentication Expired` are logged with an `AUTH ERROR` prefix; all but permission violations also trigger a credentials refresh when a provider is active.

`_clearNatsHooks()` and `_resetStatusStateForTests()` are exposed for tests only — call them in `beforeEach`.

### Ephemeral consumers

`useEphemeralConsumer()` (in `utils/useEphemeralConsumer.ts`) creates an ordered JetStream consumer via `js.consumers.get(stream, { filter_subjects: [...] })` — note `filter_subjects` (snake_case) is the correct `OrderedConsumerOptions` field, not `filterSubjects`. The public API accepts `filterSubjects` (camelCase) and maps it internally.

The async message loop runs in a detached `async IIFE`. `handle.stop()` sets `stopped = true`, calls `messages.stop()`, then deletes the server consumer (best effort; in that order, so the ordered consumer cannot recreate itself) — the iterator will throw on its next iteration, which is caught and ignored. The `onDisconnect` callback is only fired when `stop()` is called before the consumer finds a matching message (i.e., the timer has not fired and `stopped` was false before the call).

### Consumer loop

`defineNatsConsumer` (in `utils/consumer.ts`) first waits, while `!stopped`, for `getJetStream()`, then runs a `while (!stopped)` loop. Each pass calls `useJetStream()` inside the retry `try`, then `ensureConsumer()`, `js.consumers.get(stream, durable)` and `consumer.consume({ max_messages: 1, idle_heartbeat: 5_000 })`. Key behavior:
- `NUXT_NATS_WORKERS=true` must be set or the function is a no-op
- `ensureConsumer()` calls `jsm.consumers.info()`. Only `err instanceof JetStreamApiError && err.code === JetStreamApiCodes.ConsumerNotFound` counts as absent; anything else rethrows into the loop's retry. `ConsumerNotFoundError` is declared in the `.d.ts` but is not a runtime export of `@nats-io/jetstream`
- Absent + `provision: 'startup'` → `jsm.consumers.add()`. `ackWait` and `backoff` are converted ms → ns there (passing ms would set a microsecond ack wait); one filter subject is sent as `filter_subject`, several as `filter_subjects`
- Absent + `provision: 'never'` (default) → `ConsumerMissingError`, logged once rather than every 5 s, with the `nats consumer add` command
- Present + declared `filterSubjects` that differ from the live filter → `console.error` mismatch; the live filter wins. Nothing is ever updated on an existing durable
- `msg.working()` is called every `ackWait / 2` ms to prevent redelivery during slow handlers
- DLQ fires when `deadLetterSubject` is set and `msg.info.deliveryCount >= maxDeliver` — publishes via `jsPublish` (durable), then `msg.term(reason)`; the reason reaches the server's terminated advisory
- Backoff: `msg.nak(backoff[Math.min(deliveryCount - 1, backoff.length - 1)])` — last entry reused when exhausted
- Any other loop error logs `loop error, retrying in 5s` and retries
- `stopAllConsumers()` must be called before `nc.drain()` on shutdown to prevent ack/connection races

`jsm.consumers.addOrUpdate()` exists since `@nats-io/jetstream` 3.5.0 but is deliberately not used: it would update a live durable, and this loop never changes an existing one (a filter mismatch is logged and the live filter wins). Keep the info-then-add shape unless that policy changes.

### Declarative consumers

`nats.consumers` is compiled at build time. `generateConsumerPlugin()` in `src/consumerTemplate.ts` is a pure string function (unit-tested on its output) that emits a Nitro plugin statically importing each `handler` path and calling `defineNatsConsumer()` with the entry. It throws on a missing `stream`/`durable`/`handler`, a duplicate stream + durable, or a `'`, `\` or newline in an interpolated value. `module.ts` injects `resolveHandler` and the consumer util path. The array is intentionally not mirrored into `runtimeConfig`.

Relative `handler` paths resolve against `nuxt.options.serverDir`, never `<srcDir>/server`: in Nuxt 4 `srcDir` is `app/` whenever that directory exists. A handler import that does not resolve only warns at build time ("treating it as an external dependency"), then crashes every process with `ERR_MODULE_NOT_FOUND` at startup.

### Credential providers

`nats.credentials.provider` other than `static` puts a `CredentialManager` (`src/runtime/server/credentials/manager.ts`) in front of the connection. `nats.ts` awaits `manager.init()` before `connect()`, passes `manager.authenticator()` (reads the current creds on every reconnect) with `ignoreAuthErrorAbort: true` (otherwise two auth errors close the client for good), then `manager.attach(() => nc.reconnect())`. Refreshes are single-flight, scheduled at `exp − clamp(lifetime × leadRatio, minLeadSec, maxLeadSec)` ±10% jitter, and a changed fingerprint triggers a rate-limited reconnect. `handleStatus()` calls `refreshNow('auth-error')` on authorization / authentication-expired errors, not on permission violations. Provider errors are `CredentialsProviderError` (`{ provider, code, status }`) and never include response bodies; log through `describeError()` (`redact.ts`).

The custom provider reaches `nats.ts` through the Nitro virtual module `#nuxt-nats/credentials-provider` (`src/providerTemplate.ts`, registered in `nitro:config`), imported statically because a generated plugin would run after the connect. It is bundled whenever `customProvider` is set. Unit tests alias that id to `test/fixtures/credentials/no-provider.ts` in `vitest.config.ts`. Infisical is called over REST, not `@infisical/sdk` (which pulls in the AWS SDK). Cloud identities live in `credentials/cloud/` (`aws.ts` resolves credentials like the AWS SDK chain and SigV4-signs `sts:GetCallerIdentity`; `gcp.ts`, `azure.ts` read metadata endpoints). `@smithy/signature-v4` is a devDependency only, as the reference signer in `test/unit/cloudIdentity.test.ts`. `npm run test:coverage` enforces a coverage floor on `src/runtime/server/credentials/**`.

### Synadia Control Plane client and rotator

`src/runtime/synadia/client.ts` (`createSynadiaClient`, exposed as the `useSynadiaCloud()` util) is Nitro-free and plain `fetch`. Its types in `synadia/types.ts` are curated, not generated: the full schema (`openapi/synadia-control-plane.d.ts`, from the vendored YAML via `npm run gen:synadia`) is 870 KB and is not published. `test/types/synadiaTypes.test-d.ts` asserts the curated types against it — update the YAML, regenerate, and fix what it flags. Retries: 429 always; 502/503/504 and network errors for GET/PUT/DELETE and for `issueCreds` / `issueBearerJwt` (flagged `idempotent: true`: a repeat only records an extra issuance), never for creates, updates or `rotate`. `createSynadiaClient` and `SynadiaApiError` are internal; only `useSynadiaCloud()` and the types are public.

`nuxt-nats-rotate` is `src/runtime/cli/bin.ts` → `dist/runtime/cli/bin.js` (mkdist rewrites imports to `.js`, so it runs directly in Node; the shebang survives). `runRotate(argv, deps)` holds all logic and takes `env`, `out`, `err`, `verify` and `now` for tests. Stores (`stores.ts`) share `createInfisicalClient` with the Infisical provider; an Infisical write answered with an approval request is an error.

When changing what `src/module.ts` re-exports, keep the explicit named `export type { ... } from './runtime/types'` list: `export type *` makes the builder emit a wildcard re-export instead of named ones. Check with a consumer that augments `NatsEvents` against the built `dist/`.

### Dead-letter handling

NATS has no dead-letter queue; the `MAX_DELIVERIES` / `MSG_TERMINATED` advisories are the only signal. `defineDeadLetterConsumer()` (in `utils/deadLetter.ts`) is a `defineNatsConsumer` over a user-provisioned stream that captures both advisory subjects. `toDeadLetterEvent()` derives `kind` from the payload's `type`, not the subject, and copies `consumerSeq`/`reason` only for `terminated`: `max_deliver` has no `consumer_seq`, and a test asserts the key is absent. The original message is fetched with `jsm.streams.getMessage(stream, { seq })`; a failed fetch is expected (the message aged out) and yields `message: null` plus a warning. There is no `deadLetterSubject` by design — a failing dead-letter handler would loop.

### Agent Fabric

`defineNatsAgent()` (in `utils/defineNatsAgent.ts`) and `useAgents()` (in `utils/useAgents.ts`) wrap `@synadia-ai/agent-service` and `@synadia-ai/agents`, which are 0.x and unstable, so keep the wrapper thin. Agents run only with `NUXT_NATS_WORKERS=true`, wait for the connection before registering, and are tracked for `getAgentStatuses()` (health endpoint) and `stopAllAgents()` (shutdown).

### Stream provisioning

`provisionStreams()` lives in `utils/provisionStreams.ts` (extracted from the plugin for testability). It detects stream-exists errors via `err instanceof JetStreamApiError && err.code === 10058` — **not** `err.api_error.err_code` (the old `@nats-io/jetstream` v2 shape). The `JetStreamApiError.code` getter is the correct v3 API.

### Typed subjects

`NatsEvents` is a module-augmentation interface declared in `src/runtime/server/utils/publish.ts` and re-exported from the package entry by `src/module.ts` (via `src/runtime/types.ts`). That re-export is load-bearing: `@nuxt/module-builder` builds `dist/types.d.mts` only from what `module.ts` exports, and without it `declare module 'nuxt-nats'` declared a new interface `jsPublish` never read. Apps augment it from a `.d.ts` module that the server tsconfig includes (`server/` or `shared/`; a root `types/` folder is outside Nuxt 4's `tsconfig.server.json`):

```ts
// server/types/nats.d.ts
import type {} from 'nuxt-nats' // makes this a module AND loads the package; `export {}` alone misses jsPublish unless something else imports 'nuxt-nats'

declare module 'nuxt-nats' {
  interface NatsEvents {
    'orders.created': { id: string; total: number }
  }
}
```

`jsPublish` has two overloads. The untyped fallback's subject parameter is `S extends keyof NatsEvents ? never : S`, so a declared subject can only use the typed overload, while undeclared literals and `string`-typed subjects still fall through. Type-level tests are `test/types/*.test-d.ts`, run by `npm test` through vitest typecheck with `test/types/tsconfig.json`, which maps `nuxt-nats` to `src/module`. That mapping cannot see a packaging regression in `dist/types.d.mts`: when changing what `module.ts` exports, run `npm run prepack` and type-check an augmentation against the built `dist/` as well.

`jsPublish` accepts `traceId` and `correlationId` in `PublishOpts` — these set `X-Trace-Id` and `X-Correlation-Id` headers and take precedence over the same keys in `headers`. `msgId` still wins over everything for deduplication.

### KV and Object Store

`useKV(bucket, opts?)` and `useObj(bucket, opts?)` cache bucket handles by name. The `opts` distinction matters:
- **With opts**: calls `kvm.create(bucket, opts)` — creates if absent
- **Without opts**: calls `kvm.open(bucket)` / `obm.open(bucket)` — assumes bucket already exists

`@nats-io/obj` expects `ReadableStream<Uint8Array>` (Web Streams API), **not** a Node.js `Buffer`. Wrap buffers: `new ReadableStream({ start(c) { c.enqueue(new Uint8Array(buf)); c.close() } })`.

---

## Key Constraints

- **Never import from `nats.ts` in tests** unless `nitropack/runtime` is mocked first (see `statusHandling.test.ts`). Use `_connection.ts` or individual utils.
- **Auth priority**: creds > creds file > JWT + NKey > JWT only > NKey only > token > user/pass > anonymous (`buildAuthOptions()`, `resolveAuthMode()`). Creds are parsed by our `parseCreds()`, not nats.js `credsAuthenticator`, whose pattern rejects a creds file without a trailing newline. A creds file is read once per connect (JWT and seed from the same read). Only one method is applied — setting multiple is a silent misconfiguration.
- **`@nats-io/nats-core`** is the correct import for `nkeyAuthenticator` and `jwtAuthenticator`, not `@nats-io/nkeys`.
- **Integration test files run one at a time** (`fileParallelism: false`; Vitest 4 removed `singleFork`) — each file starts and stops its own Testcontainers NATS via `beforeAll`/`afterAll` calling `startNats()`/`stopNats()`. On this Mac's OrbStack, Testcontainers may need `DOCKER_HOST=unix://$HOME/.orbstack/run/docker.sock TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock`.
- Unit test consumer mocks need a `handleRef` pattern (see `test/unit/consumer.test.ts`) to avoid the while-loop spinning after the mock iterator is exhausted.
- **Consumer unit tests wait on conditions, not wall-clock sleeps.** Use the file's `until(() => expect(...))` (`vi.waitFor`) for what the loop observably did. A negative assertion first waits for a later checkpoint (e.g. `consume()` was called, or the handler ran) that proves the loop got past the point where the unwanted call would happen. Fixed `setTimeout` sleeps timed out under CPU starvation and made each test as slow as its sleep.
- **Consumer unit tests must make `getJetStream()` return a client** — `consumer.test.ts` mocks `_connection.ts` with a `connection` double for this. Mocking `useJetStream()` alone leaves the loop waiting forever for the connection.
- **JSM test doubles for the consumer must be stateful:** `info()` should start answering once `add()` succeeds, and "not found" must be a real `JetStreamApiError` carrying `JetStreamApiCodes.ConsumerNotFound`. A stub that rejects forever makes the loop re-create on every pass and fails a correct implementation.
- **Console spy cleanup:** always use `afterEach(() => vi.restoreAllMocks())` instead of manual `spy.mockRestore()` — manual calls leak if the test throws before reaching them.
- **`vi.useFakeTimers()` + `while(!stopped)` loops:** do not call `vi.runAllTimersAsync()` while a consumer loop is active — it enters an infinite cycle. Stop the consumer first, or advance in bounded `vi.advanceTimersByTimeAsync()` steps.
