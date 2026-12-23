# Consumers

A JetStream consumer is a stateful cursor into a stream. It tracks which messages have been delivered and acknowledged, enabling durable, exactly-once processing across process restarts.

## defineNatsConsumer

Call it inside a **Nitro server plugin**. Nitro auto-registers `server/plugins/**`; it does
not scan `server/workers/`, so a bare file there is never imported and the consumer never
registers. (Before 0.1.0-beta.2 this guide showed `server/workers/billing.ts` directly,
which silently did nothing unless something else imported it.)

```ts
// server/plugins/billing.ts
export default defineNitroPlugin(() => {
  defineNatsConsumer({
    stream: 'ORDERS',
    durable: 'billing',

    // Describes the DURABLE, and is applied only when this call creates it
    // (see `provision` below). When the durable already exists, a value here that
    // disagrees with the live one is reported as a mismatch rather than applied:
    // a consumer's filter is server-side state that binding cannot change.
    filterSubjects: ['orders.paid', 'orders.refunded'],

    ackPolicy: 'explicit',
    ackWait: 30_000,       // ms before unacked message is redelivered. Default: 30s
    maxDeliver: 5,         // max redelivery attempts before DLQ. Default: 5
    backoff: [1000, 5000, 15_000, 60_000],  // per-redelivery delays in ms

    deadLetterSubject: 'orders.dlq',  // subject for unprocessable messages

    // 'never' (default) binds to an existing durable and reports a clear error if it
    // is missing. 'startup' creates it from the config above.
    provision: 'never',

    async handler(msg, payload) {
      await processBillingEvent(payload)
      msg.ack()
    },
  })
})
```

### Declaring consumers in `nuxt.config`

Equivalent, with the handler in its own file. The module compiles these into a generated
Nitro plugin at build time with each handler statically imported, which is what makes a
module path work in a bundled server, and what makes `server/workers/` viable.

```ts
// nuxt.config.ts
nats: {
  consumers: [
    {
      stream: 'ORDERS',
      durable: 'billing',
      filterSubjects: ['orders.paid'],
      deadLetterSubject: 'orders.dlq',
      provision: 'startup',
      handler: 'workers/billing',   // relative to server/, or absolute
    },
  ],
}
```

```ts
// server/workers/billing.ts
import type { JsMsg } from '@nats-io/jetstream'

export default async function (msg: JsMsg, payload: unknown) {
  await processBillingEvent(payload)
  msg.ack()
}
```

A missing `stream`, `durable` or `handler` fails the build, as does declaring two consumers
on one durable.

### Enabling consumers

Consumers only start when `NUXT_NATS_WORKERS=true`:

```bash
NUXT_NATS_WORKERS=true node .output/server/index.mjs
```

Without this variable, `defineNatsConsumer` logs a warning and returns a no-op. This prevents long-lived consumers from starting in serverless environments. See [ADR-004](../adr/004-worker-guard.md).

## How handler invocation works

For each message pulled from the stream:

1. **DLQ check:** If `msg.info.deliveryCount >= maxDeliver` and `deadLetterSubject` is set, the message is published to the DLQ subject via `jsPublish` and terminated with `msg.term(reason)`: it is not redelivered, and the server publishes a `MSG_TERMINATED` advisory carrying the reason. Handler is not called.

2. **Heartbeat timer:** A `setInterval` calls `msg.working()` every `ackWait / 2` ms while the handler runs. This resets the server-side ack timer, preventing redelivery for slow handlers.

3. **Handler call:** `await handler(msg, payload)` is called. `payload` is the result of `JSON.parse(msg.string())`, falling back to the raw string if JSON parsing fails.

4. **Error handling:** If the handler throws, `msg.nak(delay)` is called with the next backoff delay (if `backoff` is set), or plain `msg.nak()` otherwise. The error is logged.

5. **Cleanup:** The heartbeat timer is cleared in `finally`.

## Ack patterns

The handler receives the raw `JsMsg` — call the appropriate ack method before returning:

```ts
msg.ack()       // processed successfully — remove from pending
msg.nak()       // processing failed — redeliver after ackWait / backoff
msg.term()      // permanently reject — do not redeliver (use for poison messages)
msg.working()   // extend ackWait — called automatically by the heartbeat timer
```

If your handler calls `msg.ack()` but does not return (throws after ack), that is fine — the ack is already sent. Avoid calling multiple ack methods on the same message.

`msg.term()` takes an optional reason (`msg.term('invalid payload')`, client 3.4.0+). The server records it in the `MSG_TERMINATED` advisory, and `defineDeadLetterConsumer()` surfaces it as `event.reason`.

## Dead-letter queue (DLQ)

**NATS has no dead-letter queue.** Not in any released server, and not in 2.15.4: there is
no `dead_letter` field on a consumer and no ADR proposes one. When a message exhausts
`max_deliver` the server discards it and publishes an advisory. Everything below is this
module doing that work for you; `maxDeliver` on its own means "retry, then silently drop".

There are two levels to it.

**`deadLetterSubject` on your own consumer** covers the common case, described next: this
module republishes the message before terminating it, so nothing is lost on a consumer you
control.

**`defineDeadLetterConsumer()`** covers the rest, including messages that died on consumers
you do not own. It consumes the server's advisories from a stream:

```ts
// server/plugins/dead-letter.ts
export default defineNitroPlugin(() => {
  defineDeadLetterConsumer({
    stream: 'JS_ADVISORY',        // a stream capturing the advisory subjects
    durable: 'dead-letter-handler',
    async onDeadLetter(event, msg) {
      // event.message is the ORIGINAL, fetched by sequence from event.stream
      await recordPoisonMessage({
        kind: event.kind,         // 'max_deliver' | 'terminated'
        consumer: event.consumer,
        seq: event.streamSeq,
        reason: event.reason,     // the msg.term(reason) string, when there was one
        body: event.message?.data,
      })
      msg.ack()
    },
  })
})
```

Provision the advisory stream over
`$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.>` and
`$JS.EVENT.ADVISORY.CONSUMER.MSG_TERMINATED.>`.

Two mistakes this avoids. Do not use `jsm.advisories()`: it subscribes to
`$JS.EVENT.ADVISORY.>`, the whole-account firehose, which includes an audit advisory the
server publishes on *every* JetStream API response. And do not use a plain core
subscription: advisories are fire-and-forget, so anything published while your subscriber is
redeploying is gone permanently. Consuming them from a stream is what makes the failure path
as durable as the happy path.

The advisory carries a sequence, not the message, so the original is fetched separately.
That can legitimately return nothing once the message has aged out of its stream, in which
case `event.message` is null and the handler still runs.

### deadLetterSubject on your own consumer

When a message arrives for its `maxDeliver`-th delivery (`msg.info.deliveryCount >= maxDeliver`):

1. The module publishes a JSON envelope to `deadLetterSubject`:

```json
{
  "originalSubject": "orders.paid",
  "deliveryCount": 5,
  "data": "{\"id\":\"123\",\"total\":99.99}"
}
```

2. `msg.term(reason)` is called — the message is not redelivered to this consumer, and the server publishes a `MSG_TERMINATED` advisory whose `reason` reads `nuxt-nats: maxDeliver 5 exhausted, routed to orders.dlq`.

If the publish to `deadLetterSubject` fails, the error is logged and the message is terminated anyway; the `MSG_TERMINATED` advisory is then the only record of it, which is one more reason to run `defineDeadLetterConsumer()` alongside.

The routing happens in the client, on the `maxDeliver`-th delivery. If the durable's server-side `max_deliver` is lower than `maxDeliver`, the server stops redelivering first and the message never reaches `deadLetterSubject`. A durable created with `provision: 'startup'` gets `max_deliver` equal to `maxDeliver`; for one you provision yourself, keep `--max-deliver` at or above it.

To process DLQ messages, create a separate consumer on a stream that captures `orders.dlq`:

```ts
defineNatsConsumer({
  stream: 'DLQ',
  durable: 'dlq-processor',
  filterSubjects: ['orders.dlq'],
  maxDeliver: 1,  // don't retry DLQ messages

  async handler(msg, payload) {
    await alertOperations(payload)
    msg.ack()
  },
})
```

## Consumer provisioning

`defineNatsConsumer` binds to a durable. With the default `provision: 'never'` it does not
create one, and a missing durable is reported once with the command that fixes it rather
than retried silently. Pass `provision: 'startup'` to have the module create it from the
declared config instead.

When you own provisioning externally (recommended in production, since `'startup'` means
every replica races to create the same definitions on boot), create it via CLI:

```bash
nats consumer add ORDERS billing \
  --ack explicit \
  --deliver all \
  --max-deliver 5 \
  --ack-wait 30s \
  --filter 'orders.paid'
```

Or create it programmatically in a setup script:

```ts
const jsm = useJetStreamManager()

await jsm.consumers.add('ORDERS', {
  durable_name: 'billing',
  ack_policy: 'explicit',
  deliver_policy: 'all',
  max_deliver: 5,
  ack_wait: 30_000_000_000,   // nanoseconds
  filter_subjects: ['orders.paid', 'orders.refunded'],
})
```

## Stopping consumers

Each `defineNatsConsumer` call returns an `ActiveConsumer` handle:

```ts
const handle = defineNatsConsumer({ ... })

// Later, to stop gracefully:
handle.stop()
```

`stopAllConsumers()` stops all registered consumers — called automatically on shutdown.

## Scaling workers

Multiple worker processes can consume from the same durable consumer — NATS distributes messages across them:

```bash
# Start 3 worker processes
for i in 1 2 3; do
  NUXT_NATS_WORKERS=true node .output/server/index.mjs &
done
```

All three processes connect to the same `billing` durable consumer. NATS delivers each message to exactly one of them.

## Operational monitoring

### Diagnosing consumer health

```bash
# Quick overview — shows pending, ack-pending, and redelivery counts
nats consumer report ORDERS

# Detailed info for a single consumer
nats consumer info ORDERS billing

# Key fields to watch:
# Num Pending       — messages in stream not yet delivered (consumer lag)
# Num Ack Pending   — delivered but unacked. If equals MaxAckPending, consumer is blocked.
# Num Redelivered   — high value means handlers are failing or timing out
```

### JetStream advisory subjects

NATS publishes real-time events on `$JS.EVENT.ADVISORY.>`. For a quick look from the CLI:

```bash
# Messages the server dropped after exhausting max_deliver
nats sub '$JS.EVENT.ADVISORY.CONSUMER.MAX_DELIVERIES.ORDERS.billing'

# Messages ended with msg.term(), including those this module routed to deadLetterSubject
nats sub '$JS.EVENT.ADVISORY.CONSUMER.MSG_TERMINATED.ORDERS.billing'
```

Avoid subscribing to all of `$JS.EVENT.ADVISORY.>` beyond a quick look: it includes an audit advisory for every JetStream API response.

For application-level alerting, use [`defineDeadLetterConsumer()`](#dead-letter-queue-dlq) rather than a core subscription. Advisories are fire-and-forget, so a core subscriber misses everything published while the worker is down or redeploying; a stream keeps them until your handler acks.

### Consumer lag alert

If `Num Pending` grows unbounded, processing is slower than the publish rate. Options:

1. Scale workers — run more instances with `NUXT_NATS_WORKERS=true`
2. Increase batch size — the module currently processes one message at a time (`max_messages: 1`). Use `useJetStream()` directly for custom batch consumers
3. Optimize the handler — reduce external call latency (DB queries, HTTP requests)

## Ephemeral consumers (SSE / request-scoped)

For SSE endpoints that wait for a single matching event, use `useEphemeralConsumer()`. It creates an ordered ephemeral consumer scoped to the request lifetime and handles three concerns automatically:

- **Timeout** — fires `onTimeout` when `timeoutMs` elapses
- **Client disconnect** — fires `onDisconnect` when `handle.stop()` is called before a match
- **Per-message errors** — caught and isolated; the loop continues to the next message

```ts
// server/api/orders/[id]/status.get.ts
export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id')!
  const stream = createEventStream(event)

  const handle = await useEphemeralConsumer({
    stream: 'ORDERS',
    filterSubjects: ['orders.*.shipped'],
    timeoutMs: 30_000,
    async onMessage(msg) {
      const payload = JSON.parse(new TextDecoder().decode(msg.data))
      if (payload.id !== id) return false    // not our order — keep waiting
      msg.ack()
      await stream.push({ event: 'shipped', data: JSON.stringify(payload) })
      await stream.close()
      return true                            // stop consuming
    },
    onTimeout: async () => {
      await stream.push({ event: 'timeout', data: '{}' })
      await stream.close()
    },
  })

  stream.onClosed(() => handle.stop())       // client disconnected before match
  return stream.send()
})
```

`handle.stop()` is idempotent — safe to call multiple times and from `onClosed`.

**Each open request is one consumer on the stream.** A match, a timeout and `handle.stop()` all delete it from the server. The delete is best effort: if it fails, or the process dies first, the server removes the consumer after 5 minutes without activity. With restricted permissions, the NATS user needs to publish to `$JS.API.CONSUMER.DELETE.<stream>.*`; without that, stopped requests keep counting for those 5 minutes and each one logs a permissions error.

From nats-server 2.15 a stream without its own `max_consumers` accepts 1,000 consumers by default, durables included; after that `useEphemeralConsumer()` rejects with `maximum consumers limit reached` (code 10026). This also applies to streams created before the upgrade. The `nats.streams` option has no field for it, so raise it on the live stream:

```ts
await useJetStreamManager().streams.update('ORDERS', { max_consumers: 5000 })
```

or set `default_max_consumers` in the server's JetStream `limits`.

## Ordered consumers (advanced)

For event sourcing or read model rebuilds — ordered, ephemeral delivery from a specific sequence — access the JetStream client directly:

```ts
export default defineEventHandler(async () => {
  const js = useJetStream()

  const consumer = await js.consumers.get('ORDERS', {
    deliver_policy: 'by_start_sequence',
    opt_start_seq: 1,
    ack_policy: 'none',
    filter_subjects: ['orders.>'],
  })

  const iter = await consumer.consume()
  const events = []

  for await (const msg of iter) {
    events.push(JSON.parse(msg.string()))
    if (msg.info.pending === 0) break   // caught up
  }

  iter.stop()
  return events
})
```
