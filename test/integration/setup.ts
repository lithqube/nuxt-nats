import { NatsContainer, type StartedNatsContainer } from '@testcontainers/nats'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'
import type { NatsConnection } from '@nats-io/nats-core'
import type { JetStreamClient, JetStreamManager } from '@nats-io/jetstream'
import { _setConnectionForTesting } from '../../src/runtime/server/plugins/_connection'

/** Server under test. CI runs the oldest supported version and the current one. */
export const NATS_IMAGE = process.env.NATS_IMAGE || 'nats:2.10-alpine'

export interface NatsTestContext {
  container: StartedNatsContainer
  nc: NatsConnection
  js: JetStreamClient
  jsm: JetStreamManager
}

export async function startNats(): Promise<NatsTestContext> {
  const container = await new NatsContainer(NATS_IMAGE)
    .withJetStream()
    .start()

  let nc: NatsConnection | undefined
  try {
    nc = await connect({
      ...container.getConnectionOptions(),
      maxReconnectAttempts: 5,
      reconnectTimeWait: 500,
      waitOnFirstConnect: true,
    })
    const js = jetstream(nc)
    const jsm = await jetstreamManager(nc)

    _setConnectionForTesting(nc, js, jsm)

    return { container, nc, js, jsm }
  }
  catch (err) {
    try { await nc?.drain() }
    catch {}
    await container.stop()
    throw err
  }
}

export async function stopNats(ctx: NatsTestContext) {
  if (!ctx) return
  try { await ctx.nc?.drain() }
  catch {}
  await ctx.container?.stop()
}
