import { fixture } from '@test/fixtures'
import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'

import {
  cleanupStatements,
  cleanupSurveySql,
  resumeSql,
  suspendSql,
} from '@/infrastructure/persistence/cleanup'
import { Store } from '@/infrastructure/persistence/store'

it('refuses cleanup with active work, an uncertain write or an unsuspended processor', async () => {
  const store = new Store(env.DB)
  const item = fixture()
  await store.enqueue(
    item.id,
    item.update_id,
    item.chat_id,
    item.state,
    item.created_at
  )
  await store.putCache('recovery:1:old', {}, 10000)
  await env.DB.prepare(suspendSql).run()

  for (const sql of cleanupStatements) {
    await env.DB.prepare(sql).run()
  }

  expect(await store.cache('recovery:1:old')).toStrictEqual({})
  await store.finish(item, 'done')
  await store.begin(
    'uncertain',
    item.id,
    'POST https://migration.prismic.io/documents'
  )
  expect(await env.DB.prepare(cleanupSurveySql).first()).toMatchObject({
    idle: 0,
    uncertain_writes: 1,
  })

  for (const sql of cleanupStatements) {
    await env.DB.prepare(sql).run()
  }

  expect(await store.cache('recovery:1:old')).toStrictEqual({})
  await store.completed('uncertain', {})
  await env.DB.prepare(resumeSql).run()

  for (const sql of cleanupStatements) {
    await env.DB.prepare(sql).run()
  }

  expect(await store.cache('recovery:1:old')).toStrictEqual({})
})
it('is repeatable, retains history, deduplication and referenced R2, and prevents new claims', async () => {
  const store = new Store(env.DB)
  const item = fixture()
  item.state.extractionKey = 'extractions/keep.json'
  await env.BUCKET.put(item.state.extractionKey, '{}')
  await store.enqueue(
    item.id,
    item.update_id,
    item.chat_id,
    item.state,
    item.created_at
  )
  await store.addAction(200, item, { kind: 'cancel', revision: 1 })
  await store.finish(item, 'cancelled')
  await store.begin('receipt', item.id, 'telegram.receipt')
  await store.completed('receipt', { messageId: 10 })
  await store.inbox.receiveUpdate(300, '{}', new Date().toISOString())
  await store.inbox.completeUpdate(300)
  await store.putCache('recovery:1:old', {}, 10000)
  await env.DB.prepare(suspendSql).run()
  expect(
    await store.enqueue('u999', 999, '1', item.state, item.created_at)
  ).toBe(false)
  expect(await store.claim('1')).toBeUndefined()

  for (let pass = 0; pass < 2; pass++) {
    for (const sql of cleanupStatements) {
      await env.DB.prepare(sql).run()
    }
  }

  expect(await store.cache('recovery:1:old')).toBeUndefined()
  expect((await store.get(item.id)).status).toBe('cancelled')
  expect(await store.operation('receipt')).toBeTruthy()
  expect(
    await env.DB.prepare('SELECT update_id FROM inbox').first()
  ).toMatchObject({ update_id: 300 })
  expect(await (await env.BUCKET.get(item.state.extractionKey))!.text()).toBe(
    '{}'
  )
  expect(await env.DB.prepare(cleanupSurveySql).first()).toMatchObject({
    idle: 1,
    suspended: 1,
    temporary_caches: 0,
    consumed_actions: 0,
  })
})
