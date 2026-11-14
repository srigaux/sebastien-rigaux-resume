import { fixture } from '@test/fixtures'
import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'

import { SelectionQueueFull } from '@/domain/selection-code'
import { sessionSchema } from '@/features/recovery/model'
import { SelectionCodesRepository } from '@/infrastructure/persistence/selection-codes'
import { Store } from '@/infrastructure/persistence/store'

async function enqueue(store: Store, update: number, chatId = '1') {
  const item = fixture(`u${update}`)
  await store.enqueue(item.id, update, chatId, item.state, item.created_at)
  return store.get(item.id)
}

it('attribue des numéros stables, conserve les IDs techniques et isole les chats', async () => {
  const store = new Store(env.DB)
  const first = await enqueue(store, 1)
  const second = await enqueue(store, 2)
  const otherChat = await enqueue(store, 3, '2')
  expect([first.code, second.code, otherChat.code]).toStrictEqual([1, 2, 3])
  expect(await new SelectionCodesRepository(env.DB).forItem(first.id)).toBe(1)
  expect(await store.codes.resolve('1', '1')).toBe('u1')
  expect(await store.codes.resolve('2', '3')).toBe('u3')
  expect(await store.codes.resolve('2', '1')).toBeUndefined()
  expect(await store.codes.resolve('1', 'U1')).toBe('u1')
  expect(await store.codes.resolve('2', 'u1')).toBeUndefined()
  expect(await store.codes.resolve('1', '01')).toBeUndefined()
  expect(await store.codes.resolve('1', '0')).toBeUndefined()
  expect(await store.codes.resolve('1', '100')).toBeUndefined()
})

it('sérialise les créations et les attributions concurrentes sans collision', async () => {
  const store = new Store(env.DB)
  const items = await Promise.all(
    Array.from({ length: 12 }, (_, i) => enqueue(store, i + 1))
  )
  expect(new Set(items.map((item) => item.code)).size).toBe(12)
  await env.DB.prepare('UPDATE items SET code=NULL WHERE id=?')
    .bind(items[0].id)
    .run()
  const codes = await Promise.all(
    Array.from({ length: 8 }, () => store.codes.forItem(items[0].id))
  )
  expect(new Set(codes)).toStrictEqual(new Set([items[0].code]))
  expect(
    await store.enqueue(
      items[0].id,
      1,
      '1',
      items[0].state,
      items[0].created_at
    )
  ).toBe(false)
  expect(await store.codes.forItem(items[0].id)).toBe(items[0].code)
})

it('refuse le centième lien puis réutilise un numéro terminé sans réécrire son historique', async () => {
  const store = new Store(env.DB)

  for (let update = 1; update <= 99; update++) {
    await enqueue(store, update)
  }

  expect(await store.codes.hasCapacity('u100', 100)).toBe(false)
  await expect(enqueue(store, 100)).rejects.toBeInstanceOf(SelectionQueueFull)
  expect(
    await env.DB.prepare("SELECT id FROM items WHERE id='u100'").first()
  ).toBeNull()
  // Une transition terminale persistée avant la fin du workflow ne libère pas encore le numéro.
  await env.DB.prepare(
    "UPDATE items SET status='done',active=1 WHERE id='u1'"
  ).run()
  await expect(enqueue(store, 100)).rejects.toBeInstanceOf(SelectionQueueFull)
  await env.DB.prepare("UPDATE items SET active=0 WHERE id='u1'").run()
  expect(await store.codes.resolve('1', '1')).toBeUndefined()
  const next = await enqueue(store, 100)
  expect(next.code).toBe(1)
  expect((await store.get('u1')).code).toBe(1)
  expect(await store.codes.resolve('1', '1')).toBe('u100')
  expect(await store.codes.resolve('1', 'u1')).toBe('u1')
  expect((await store.get('u2')).code).toBe(2)
})

it.each(['publication_pending', 'waiting_publish_slot', 'error'] as const)(
  'garde le numéro d’une fiche %s même inactive',
  async (status) => {
    const store = new Store(env.DB)
    const item = await enqueue(store, 1)
    await env.DB.prepare('UPDATE items SET status=?,active=0 WHERE id=?')
      .bind(status, item.id)
      .run()
    expect(await store.codes.resolve('1', String(item.code))).toBe(item.id)
    expect((await enqueue(store, 2)).code).toBe(2)
  }
)

it('attribue un numéro à une ancienne fiche sans désérialiser son état', async () => {
  await env.DB.prepare(
    "INSERT INTO items(id,update_id,chat_id,state,created_at) VALUES('u42',42,'1','{}','2026-01-01')"
  ).run()
  const codes = new SelectionCodesRepository(env.DB)
  expect(await codes.forItem('u42')).toBe(1)
  expect(
    await env.DB.prepare("SELECT state FROM items WHERE id='u42'").first()
  ).toStrictEqual({ state: '{}' })
})

it('précrée 99 numéros uniques et détache immédiatement une fiche annulée', async () => {
  const store = new Store(env.DB)
  expect(
    await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM selection_numbers'
    ).first()
  ).toStrictEqual({ count: 99 })
  await expect(
    env.DB.prepare('INSERT INTO selection_numbers(number) VALUES(1)').run()
  ).rejects.toThrow()
  await enqueue(store, 1)
  await env.DB.prepare(
    "UPDATE items SET status='cancelled',active=0 WHERE id='u1'"
  ).run()
  expect(
    await env.DB.prepare(
      'SELECT item_id,assigned_order FROM selection_numbers WHERE number=1'
    ).first()
  ).toStrictEqual({ item_id: null, assigned_order: 1 })
  expect((await store.get('u1')).code).toBe(1)
  expect((await enqueue(store, 2)).code).toBe(2)
})

it('conserve un entier en DB et valide les bornes numériques des sessions', async () => {
  const store = new Store(env.DB)
  await enqueue(store, 1)
  expect(
    await env.DB.prepare(
      "SELECT code,typeof(code) AS storage_type FROM items WHERE id='u1'"
    ).first()
  ).toStrictEqual({ code: 1, storage_type: 'integer' })

  for (const code of [1, 99]) {
    expect(sessionSchema.shape.code.parse(code)).toBe(code)
  }

  for (const code of ['1', 0, 100, 1.5]) {
    expect(sessionSchema.shape.code.safeParse(code).success).toBe(false)
  }

  for (const code of [0, 100, 1.5, 'invalid']) {
    await expect(
      env.DB.prepare("UPDATE items SET code=? WHERE id='u1'").bind(code).run()
    ).rejects.toThrow()
  }
})

it('garde les anciennes fiches terminées sans numéro et sans attribution', async () => {
  await env.DB.prepare(
    "INSERT INTO items(id,update_id,chat_id,state,created_at,status) VALUES('u42',42,'1','{}','2026-01-01','done')"
  ).run()
  expect(await new SelectionCodesRepository(env.DB).forItem('u42')).toBeNull()
})
