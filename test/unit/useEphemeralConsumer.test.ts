import { describe, it, expect, vi } from 'vitest'
import { useEphemeralConsumer } from '../../src/runtime/server/utils/useEphemeralConsumer'

const consumer = {
  consume: async () => ({ stop() {}, async* [Symbol.asyncIterator]() {} }),
  delete: vi.fn(() => Promise.reject(new Error('permissions violation'))),
}

vi.mock('../../src/runtime/server/utils/useJetStream', () => ({
  useJetStream: () => ({ consumers: { get: async () => consumer } }),
}))

describe('useEphemeralConsumer', () => {
  // Vitest fails the run on an unhandled rejection, so this also covers the `.catch()`.
  it('deletes the consumer once, and a failed delete is swallowed', async () => {
    const handle = await useEphemeralConsumer({ stream: 'S', filterSubjects: ['s.a'], onMessage: () => false })
    expect(consumer.delete).not.toHaveBeenCalled()

    handle.stop()
    handle.stop()
    await new Promise(resolve => setImmediate(resolve))

    expect(consumer.delete).toHaveBeenCalledTimes(1)
  })
})
