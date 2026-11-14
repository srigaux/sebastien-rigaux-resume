import { expect, it, vi } from 'vitest'

import { telegramApi } from '@/telegram/client/api'

it.each(['interactive', 'durable'] as const)(
  'bounds 429 retries for %s execution',
  async (execution) => {
    const fetcher = vi.fn(async () =>
      Response.json({
        ok: false,
        error_code: 429,
        description: 'Too many requests',
        parameters: { retry_after: 0 },
      })
    )
    vi.stubGlobal('fetch', fetcher)
    await expect(
      telegramApi('123:test', execution).sendMessage('1', 'test')
    ).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(execution === 'interactive' ? 2 : 1)
  }
)
it.each(['long429', '5xx', 'network'])(
  'does not hide %s failures behind another retry policy',
  async (failure) => {
    const fetcher = vi.fn(async () => {
      if (failure === 'network') {
        throw new TypeError('Network unavailable')
      }

      return Response.json(
        {
          ok: false,
          error_code: failure === 'long429' ? 429 : 503,
          description: 'Unavailable',
          parameters: { retry_after: 3 },
        },
        { status: failure === 'long429' ? 429 : 503 }
      )
    })
    vi.stubGlobal('fetch', fetcher)
    await expect(
      telegramApi('123:test', 'interactive').sendMessage('1', 'test')
    ).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)
  }
)
