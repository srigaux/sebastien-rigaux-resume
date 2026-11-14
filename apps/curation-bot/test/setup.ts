import type { D1Migration } from '@cloudflare/vitest-plugin'
import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, vi } from 'vitest'

import type { Env as AppEnv } from '@/infrastructure/cloudflare/env'

declare global {
  // Cloudflare requires namespace/interface merging for test bindings.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Cloudflare {
    // eslint-disable-next-line @typescript-eslint/consistent-type-definitions
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[]
    }
  }
}
beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch(
    [
      'publication_checks',
      'actions',
      'messages',
      'telegram_links',
      'items',
      'inbox',
      'operations',
      'publication_lock',
      'cache',
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`))
  )
  await env.DB.prepare(
    'UPDATE selection_numbers SET item_id=NULL,assigned_order=0'
  ).run()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Unexpected external request in test')
    })
  )
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
