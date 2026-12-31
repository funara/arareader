import { describe, expect, it, vi } from 'vitest'
import { AiTimeoutError, createStreamWatchdog } from '../src/watchdog'

describe('createStreamWatchdog', () => {
  it('aborts and throws AiTimeoutError when connect timeout expires', async () => {
    vi.useFakeTimers()
    try {
      const watchdog = createStreamWatchdog(undefined, 50, 200)
      const promise = watchdog.guard(
        () =>
          new Promise<never>((_resolve, reject) => {
            watchdog.signal.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            })
          }),
      )
      vi.advanceTimersByTime(60)
      await expect(promise).rejects.toBeInstanceOf(AiTimeoutError)
    } finally {
      vi.useRealTimers()
    }
  })

  it('resets to the idle timeout when touch() is called', async () => {
    vi.useFakeTimers()
    try {
      const watchdog = createStreamWatchdog(undefined, 50, 200)
      let aborted = false
      watchdog.signal.addEventListener('abort', () => {
        aborted = true
      })
      vi.advanceTimersByTime(30)
      watchdog.touch()
      vi.advanceTimersByTime(100)
      expect(aborted).toBe(false)
      vi.advanceTimersByTime(110)
      expect(aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
