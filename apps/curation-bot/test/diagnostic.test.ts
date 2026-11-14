import { expect, it } from 'vitest'

import { diagnosticSchema } from '@/domain/diagnostic'
import { BotError } from '@/domain/errors'
import { retry } from '@/infrastructure/cloudflare/retry'
import {
  captureDiagnostic,
  redactDiagnostic,
} from '@/infrastructure/observability/diagnostic'
import { incidentMessage } from '@/telegram/presenters/diagnostic'

it('conserve les métadonnées originales après épuisement des retries durables', async () => {
  const original = Object.assign(new Error('private-provider-body'), {
    status: 503,
    request_id: 'req-42',
  })
  const steps = {
    do: async (
      _name: string,
      _config: unknown,
      callback: () => Promise<unknown>
    ) => JSON.parse(JSON.stringify(await callback())),
    sleep: async () => {},
  }
  const error = await retry(steps, 'extract', async () => {
    throw original
  }).catch((value: unknown) => value)
  expect(error).toBeInstanceOf(BotError)
  const diagnostic = captureDiagnostic(error, 'outer-step')
  expect(diagnostic).toMatchObject({
    operation: 'extract',
    provider: 'Context.dev',
    attempt: 3,
    maxAttempts: 3,
    httpStatus: 503,
    requestId: 'req-42',
  })
  expect(JSON.stringify(diagnostic)).not.toContain('private-provider-body')
  expect(
    diagnosticSchema.parse(JSON.parse(JSON.stringify(diagnostic)))
  ).toStrictEqual(diagnostic)
})

it('borne les diagnostics, préserve leurs offsets et masque les secrets', () => {
  expect(
    redactDiagnostic(
      'Bearer abc123 token=private https://example.org/?key=private'
    )
  ).not.toContain('private')
  const payload = incidentMessage(
    {
      heading: '#7 · 🚀 Exemple',
      itemId: 'u42',
      generation: 1,
      revision: 2,
      error: 'x'.repeat(8000),
      buttons: [],
    },
    true
  )
  expect(payload.text.length).toBeLessThanOrEqual(4096)
  const code = payload.entities[0]
  expect(payload.text.slice(code.offset, code.offset + code.length)).toContain(
    'Lien : u42'
  )
})
