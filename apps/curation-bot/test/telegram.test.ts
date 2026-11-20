import { fixture, cats as tagCatalog } from '@test/fixtures'
import { env } from 'cloudflare:workers'
import type { Update } from 'grammy/types'
import { expect, it, vi } from 'vitest'

import { actionSchema } from '@/domain/events'
import type { Steps } from '@/infrastructure/cloudflare/retry'
import { Store } from '@/infrastructure/persistence/store'
import { handleUpdate } from '@/telegram/bot'
import { clearItemButtons } from '@/telegram/client/messages'
import { present as presentTagProposal } from '@/telegram/presenters/delivery'
import { publicationNotice } from '@/telegram/presenters/progress'
import { richTagProposal } from '@/telegram/presenters/rich-message'

import { drainInbox } from '../src/index'

const actionSteps: Steps = {
  do: async (_name, _config, callback) => callback(),
  sleep: async () => {},
}

it('sends complete tag details once per revision and tracks replies separately', async () => {
  const calls = receiptApi()
  const item = fixture('u-tag-details')
  const copy = {
    name: 'N'.repeat(80),
    uid: 'n'.repeat(80),
    description: '&'.repeat(240),
    aliases: Array.from({ length: 5 }, (_, index) => String(index).repeat(80)),
    seoTitle: 'T'.repeat(110),
    seoDescription: 'D'.repeat(240),
  }
  const tag = {
    category: 'concept-technique' as const,
    fr: copy,
    en: copy,
    relatedUids: ['react'],
  }
  item.state.draft!.newTags = [tag]
  item.status = 'review'
  const store = new Store(env.DB)
  await store.enqueue(item.id, 9901, '1', item.state, item.created_at)
  await presentTagProposal(env, item, tagCatalog)
  await presentTagProposal(env, item, tagCatalog)
  const details = calls.filter(
    (call) =>
      call.method === 'sendRichMessage' &&
      JSON.stringify(call.body.rich_message) ===
        JSON.stringify(richTagProposal(tag))
  )
  expect(details).toHaveLength(1)
  expect(details[0].body.parse_mode).toBeUndefined()
  expect(
    details[0].body.rich_message.blocks.filter(
      (block: { type: string }) => block.type === 'details'
    )
  ).toHaveLength(2)
  const receipt = await store.operation(
    `tag-detail:${item.id}:${item.state.revision}:0`
  )
  const messageId = JSON.parse(receipt!.response!).messageId
  expect(
    await env.DB.prepare(
      'SELECT item_id,revision FROM messages WHERE chat_id=? AND message_id=?'
    )
      .bind(item.chat_id, messageId)
      .first()
  ).toMatchObject({ item_id: item.id, revision: item.state.revision })
})

it('edits tag choices in place without resending details, including after indices shift', async () => {
  const { applyAction } = await import('@/infrastructure/cloudflare/actions')
  const calls = receiptApi()
  const item = fixture('u-tag-edit')
  const copy = {
    name: 'Server Components',
    uid: 'server-components',
    description: 'Composants exécutés sur le serveur.',
    aliases: [],
    seoTitle: 'Server Components',
    seoDescription: 'Ressources sur les composants serveur.',
  }
  const serverTag = {
    category: 'concept-technique' as const,
    fr: copy,
    en: copy,
    relatedUids: ['react'],
  }
  const streamingTag = {
    ...serverTag,
    fr: { ...copy, name: 'Streaming', uid: 'streaming' },
    en: { ...copy, name: 'Streaming', uid: 'streaming' },
  }
  item.state.draft!.newTags = [serverTag, streamingTag]
  await presentTagProposal(env, item, tagCatalog)
  const messageId = item.state.proposalMessageId
  const originalRevision = item.state.revision

  for (const kind of ['tag-accept', 'tag-reject', 'tag-accept'] as const) {
    expect(
      await applyAction(env, actionSteps, 'tag-test', item, tagCatalog, {
        kind,
        value: '0',
        revision: item.state.revision,
      })
    ).toBeUndefined()
    item.status = 'review'
    await presentTagProposal(env, item, tagCatalog)
    await presentTagProposal(env, item, tagCatalog)
    expect(item.state.proposalMessageId).toBe(messageId)
  }

  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(3) // Deux détails initiaux et une seule proposition.
  const lastEdit = calls
    .filter((call) => call.method === 'editMessageText')
    .at(-1)!
  expect(lastEdit.body.message_id).toBe(messageId)
  const buttons = lastEdit.body.reply_markup.inline_keyboard.flat()
  expect(buttons).toContainEqual(
    expect.objectContaining({ text: '✅ Streaming' })
  )
  expect(buttons).not.toContainEqual(
    expect.objectContaining({ text: '✅ Server Components' })
  )
  expect(item.state.draft!.newTags).toStrictEqual([streamingTag])
  expect(
    await applyAction(env, actionSteps, 'tag-test', item, tagCatalog, {
      kind: 'tag-reject',
      value: '0',
      revision: originalRevision,
    })
  ).toBeDefined()
  expect(item.state.draft!.newTags).toStrictEqual([streamingTag])
})

it.each([false, true])(
  'met à jour une checklist puis la remplace par la proposition sans média : file=%s',
  async (queued) => {
    const { present } = await import('@/telegram/presenters/delivery')
    const { analysisNotice } = await import('@/telegram/presenters/progress')
    const { cats } = await import('@test/fixtures')
    const calls = receiptApi()
    const store = new Store(env.DB)
    const item = fixture('u970')
    item.state.draft = undefined
    await store.enqueue(item.id, 970, '1', item.state, item.created_at)
    await store.claim('1')
    await store.begin(
      `telegram:receipt:${item.id}`,
      item.id,
      'telegram.receipt'
    )
    await store.completed(`telegram:receipt:${item.id}`, {
      messageId: 42,
      replaceable: !queued,
    })
    await analysisNotice(env, item, 'catalog')
    await analysisNotice(env, item, 'extract')
    await analysisNotice(env, item, 'extract')
    await analysisNotice(env, item, 'generate')
    const generation = calls.find(
      (c) =>
        c.method === 'editMessageText' &&
        String(c.body.text).includes('Étape : Rédaction')
    )!
    expect(generation.body.text).toContain('Étape : Rédaction')
    expect(
      calls.filter((c) =>
        String(c.body.text).includes('Étape : Lecture de l’article')
      )
    ).toHaveLength(1)
    item.state.draft = fixture().state.draft
    item.state.needsRevision = true
    await analysisNotice(env, item, 'tags')
    expect(
      calls.some((c) =>
        String(c.body.text).includes('Étape : Recherche et résolution des tags')
      )
    ).toBe(true)
    item.state.needsRevision = false
    await present(env, item, cats)
    expect(
      calls.some((c) =>
        ['sendPhoto', 'sendDocument', 'editMessageMedia'].includes(c.method)
      )
    ).toBe(false)
    const final = calls
      .filter((c) => JSON.stringify(c.body.rich_message ?? {}).includes('🇫🇷'))
      .at(-1)!
    expect(JSON.stringify(final.body.rich_message)).toContain('🇫🇷')
    expect(
      calls.some(
        (c) =>
          c.method === 'editMessageText' &&
          c.body.message_id === generation.body.message_id &&
          String(c.body.text).includes('prête à relire')
      )
    ).toBe(true)
  }
)

it('une erreur de progression Telegram n’interrompt pas l’analyse et une annulation retire les boutons', async () => {
  const { analysisNotice } = await import('@/telegram/presenters/progress')
  const item = fixture('u971')
  item.state.draft = undefined
  const store = new Store(env.DB)
  await store.enqueue(item.id, 971, '1', item.state, item.created_at)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('network')
    })
  )
  await expect(analysisNotice(env, item, 'extract')).resolves.toBeUndefined()
  const calls = receiptApi()
  await analysisNotice(env, item, 'extract')
  await analysisNotice(env, item, 'paused')
  expect(calls.at(-1)!.body.text).toContain('Étape : Lecture de l’article')
  await analysisNotice(env, item, 'cancelled')
  expect(calls.at(-1)!.body.reply_markup.inline_keyboard).toStrictEqual([])
})

it('retrouve le verrou d’une publication inactive avec les commandes sans identifiant', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const failed = fixture('u967')
  const waiting = fixture('u974')
  failed.state.publication = { value: 'writing', request: 'none' }
  failed.state.error = 'Réponse Prismic manquante'
  await store.enqueue(failed.id, 967, '1', failed.state, failed.created_at)
  await store.claim('1')
  await store.save(failed, 'error')
  await store.lock(env.PRISMIC_REPOSITORY, failed.id)
  await store.begin(
    'missing-write',
    failed.id,
    'POST https://migration.prismic.io/documents',
    { uid: 'article', lang: 'fr-be' }
  )
  await store.parkPublication(failed)
  waiting.state.approvedRevision = waiting.state.revision
  await store.enqueue(waiting.id, 974, '1', waiting.state, waiting.created_at)
  await store.save(waiting, 'waiting_publish_slot')
  await handleUpdate(env, update(975, '/status'))
  await handleUpdate(env, update(976, '/retry'))
  await handleUpdate(env, update(977, '/cancel'))
  const replies = vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).endsWith('sendMessage'))
    .map(([, init]) => JSON.parse(String(init?.body)).text)
  expect(replies[0]).toContain(`/retry ${await store.codes.forItem('u967')}`)
  expect(replies[0]).toContain('1 lien(s) validé(s)')
  expect(replies[1]).toContain('Je cherche')
  expect(replies[2]).toContain('ne peux pas l’annuler')
  expect(replies.join(' ')).not.toContain('Rien en cours')
  expect((await store.get(failed.id)).status).toBe('error')
  expect((await store.get(waiting.id)).status).toBe('waiting_publish_slot')
  await store.completed('missing-write', { id: 'fr-existing' })
  await handleUpdate(env, update(978, '/retry'))
  expect((await store.get(failed.id)).status).toBe('queued')
  expect((await store.get(failed.id)).generation).toBe(1)
  expect((await store.get(failed.id)).state.error).toBeUndefined()
  expect((await store.get(waiting.id)).state.approvedRevision).toBe(
    waiting.state.revision
  )
})

it('réutilise le diagnostic après reprise et actualise son contenu sans doublon', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { cats } = await import('@test/fixtures')
  telegramApi()
  const item = fixture('u-error-notice')
  item.status = 'error'
  item.state.error = 'Traduction déjà existante'
  await present(env, item, cats, 'g0-c1')
  await present(env, item, cats, 'g0-c1')
  item.state.error = 'Nouvelle erreur'
  await present(env, item, cats, 'g0-c2')
  await present(env, item, cats, 'g0-c2')
  const calls = vi.mocked(fetch).mock.calls
  expect(
    calls.filter(([url]) => String(url).endsWith('sendRichMessage'))
  ).toHaveLength(1)
  expect(
    calls.filter(([url]) => String(url).endsWith('editMessageText'))
  ).toHaveLength(1)
  const edited = calls.find(([url]) => String(url).endsWith('editMessageText'))!
  expect(JSON.parse(String(edited[1]?.body))).toMatchObject({
    message_id: 999,
    rich_message: expect.any(Object),
  })
  const saved = await new Store(env.DB).operation(
    `telegram:incident:${item.chat_id}:999`
  )
  expect(JSON.parse(saved!.response!).error).toBe('Nouvelle erreur')
  const sent = calls.find(([url]) => String(url).endsWith('sendRichMessage'))!
  const body = JSON.parse(String(sent[1]?.body))
  expect(JSON.stringify(body.rich_message)).not.toContain(
    item.state.draft!.fr.title
  )
  expect(body.rich_message.blocks[0]).toMatchObject({
    type: 'paragraph',
    text: { type: 'bold', text: '❌ Traitement interrompu · version 1' },
  })
  expect(body.rich_message.blocks).toContainEqual({
    type: 'details',
    summary: 'Détails techniques',
    blocks: [
      {
        type: 'pre',
        text: expect.stringContaining('Trace : u-error-notice-g0'),
      },
    ],
  })
})

function telegramApi() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) =>
      Response.json({
        ok: true,
        result: String(input).endsWith('getMe')
          ? {
              id: 999,
              is_bot: true,
              first_name: 'Bot',
              username: 'curation_test_bot',
            }
          : {
              message_id: 999,
              date: 1,
              chat: { id: 1, type: 'private', first_name: 'Bot' },
              text: 'ok',
            },
      })
    )
  )
}

function update(id: number, text: string, replyId?: number): Update {
  return {
    update_id: id,
    message: {
      message_id: id,
      date: 1792324800,
      from: { id: 1, is_bot: false, first_name: 'User' },
      chat: { id: 1, type: 'private', first_name: 'User' },
      text,
      ...(replyId
        ? {
            reply_to_message: {
              reply_to_message: undefined,
              message_id: replyId,
              date: 1,
              chat: { id: 1, type: 'private', first_name: 'Bot' },
            },
          }
        : {}),
    },
  }
}

it('expires queued clicks and completes a fresh action even when Telegram refuses its acknowledgement', async () => {
  const store = new Store(env.DB)
  const item = fixture()
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  await store.save(item, 'review')
  const callback = {
    id: 'callback',
    from: { id: 1, is_bot: false, first_name: 'User' },
    chat_instance: 'test',
    data: `${item.id}:1:sources:`,
    message: { message_id: 11, date: 1, chat: { id: 1, type: 'private' } },
  }
  const old = new Date(Date.now() - 60_000).toISOString()
  await store.inbox.receiveUpdate(
    305,
    JSON.stringify({ update_id: 305, callback_query: callback }),
    old
  )
  await store.inbox.receiveUpdate(
    306,
    JSON.stringify({
      update_id: 306,
      callback_query: { ...callback, id: 'fresh' },
    }),
    new Date().toISOString()
  )
  const calls = receiptApi('expired-callback')
  await drainInbox(env)
  await drainInbox(env)
  expect(
    calls.filter((call) => call.method === 'answerCallbackQuery')
  ).toHaveLength(1)
  expect(
    (await env.DB.prepare('SELECT update_id FROM actions').all()).results
  ).toStrictEqual([{ update_id: 306 }])
  expect(
    (
      await env.DB.prepare(
        'SELECT processed FROM inbox ORDER BY update_id'
      ).all()
    ).results
  ).toStrictEqual([{ processed: 1 }, { processed: 1 }])
})

it('enregistre un seul lien par soumission et demande le choix lorsque plusieurs liens sont possibles', async () => {
  telegramApi()
  const event = update(301, 'https://example.com/a https://example.org/b')
  await handleUpdate(env, event)
  await handleUpdate(env, event)
  const rows = await env.DB.prepare('SELECT id,state FROM items').all<{
    id: string
    state: string
  }>()
  expect(rows.results).toHaveLength(1)
  expect(JSON.parse(rows.results[0].state).choices).toHaveLength(2)
})
it('accepte une réponse à la bonne version et refuse une approbation sans référence', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const item = fixture()
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  await store.save(item, 'review')
  await env.DB.prepare(
    'INSERT INTO messages(chat_id,message_id,item_id,revision) VALUES(?,?,?,?)'
  )
    .bind('1', 10, item.id, 1)
    .run()
  await handleUpdate(env, update(302, 'oui'))
  expect(await store.nextAction(item.id)).toBeUndefined()
  await handleUpdate(env, update(303, 'valider', 10))
  expect((await store.nextAction(item.id))?.action).toStrictEqual({
    kind: 'approve',
    revision: 1,
  })
})
it('accuse la publication en bas du chat et déduplique les callbacks sans effacer la progression', async () => {
  const calls = receiptApi()
  const store = new Store(env.DB)
  const item = fixture()
  item.state.revision = 2
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  await store.save(item, 'review')
  await env.DB.prepare(
    'INSERT INTO messages(chat_id,message_id,item_id,revision) VALUES(?,?,?,?)'
  )
    .bind('1', 10, item.id, 1)
    .run()
  await handleUpdate(env, update(304, 'Insiste sur les performances.', 10))
  expect(await store.nextAction(item.id)).toBeUndefined()
  calls.length = 0
  const callback: Update = {
    update_id: 305,
    callback_query: {
      id: 'cb1',
      from: { id: 1, is_bot: false, first_name: 'User' },
      chat_instance: 'test',
      data: `${item.id}:2:approve:`,
      message: {
        message_id: 11,
        date: 1,
        chat: { id: 1, type: 'private', first_name: 'Bot' },
      },
    },
  }
  await store.messages.recordReceipt(
    `telegram:followup:${item.id}`,
    item.id,
    'telegram.receipt',
    JSON.stringify({ messageId: 8, text: 'Prêt à relire' }),
    item.created_at
  )
  await handleUpdate(env, callback)
  const acknowledgement = calls.filter((call) =>
    ['sendMessage', 'sendRichMessage'].includes(call.method)
  )
  expect(acknowledgement).toHaveLength(1)
  expect(acknowledgement[0].body.text).toContain(
    'Demande de publication enregistrée'
  )
  expect(await store.nextAction(item.id)).toBeDefined()
  await publicationNotice(env, item, 'create-fr')
  await handleUpdate(env, callback)
  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(1)
  const progress = calls.filter((call) => call.method === 'editMessageText')
  expect(progress).toHaveLength(1)
  expect(progress[0].body.message_id).not.toBe(8)
  expect(
    JSON.parse(
      (await store.operation(`telegram:followup:${item.id}`))!.response!
    ).text
  ).toBe('Prêt à relire')
  expect(
    (await env.DB.prepare('SELECT * FROM actions').all()).results
  ).toHaveLength(1)
})

it('présente les textes sans envoyer les médias, y compris lors des corrections', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { cats } = await import('@test/fixtures')
  const calls: Array<{ method: string; body?: Record<string, any> }> = []
  let messageId = 1000
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = String(input).split('/').at(-1)!
      calls.push({
        method,
        body:
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      return Response.json({
        ok: true,
        result: {
          message_id: ++messageId,
          date: 1,
          chat: { id: 1, type: 'private', first_name: 'Bot' },
        },
      })
    })
  )
  const item = fixture()
  const store = new Store(env.DB)
  item.state.media = {
    failures: [],
    image: {
      key: 'test/image',
      url: 'https://example.com/image.png',
      mime: 'image/png',
      filename: 'image.png',
      size: 3,
    },
    icon: {
      key: 'test/icon',
      url: 'https://example.com/favicon.ico',
      mime: 'image/x-icon',
      filename: 'favicon.ico',
      size: 3,
    },
  }
  await env.BUCKET.put('test/image', new Uint8Array([1, 2, 3]))
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  await present(env, item, cats)
  expect(item.state.previewImageKey).toBeUndefined()
  item.state.revision = 2
  item.state.revisionNote = 'titres modifiés.'
  item.state.draft!.fr.title = 'React : une organisation plus simple'
  await present(env, item, cats)
  expect(calls.filter((call) => call.method === 'sendPhoto')).toHaveLength(0)
  expect(calls.filter((call) => call.method === 'sendDocument')).toHaveLength(0)
  const messages = calls.filter((call) =>
    ['sendMessage', 'sendRichMessage'].includes(call.method)
  )
  expect(messages).toHaveLength(2)
  expect(messages[1].body).toMatchObject({
    rich_message: {
      blocks: expect.arrayContaining([
        { type: 'footer', text: 'Version 2 — titres modifiés.' },
      ]),
    },
  })
  expect(
    messages[1]
      .body!.reply_markup.inline_keyboard.flat()
      .map((b: { text: string }) => b.text)
  ).toStrictEqual([
    '🔎 Choisir la source',
    '🗒️ Article',
    '✍️ Corriger',
    '🗑 Annuler',
    '🚀 Publier',
  ])
  const rows = await env.DB.prepare(
    'SELECT revision FROM messages WHERE item_id=? ORDER BY message_id'
  )
    .bind(item.id)
    .all<{ revision: number }>()
  expect(rows.results.map((row) => row.revision)).toStrictEqual([1, 2])
})

it('opens source and image menus from messages without adding review buttons', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const item = fixture()
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  await handleUpdate(env, update(401, 'Change l’image'))
  await handleUpdate(env, update(402, 'Change la source'))
  const rows = await env.DB.prepare(
    'SELECT payload FROM actions ORDER BY update_id'
  ).all<{ payload: string }>()
  expect(rows.results.map((row) => JSON.parse(row.payload).kind)).toStrictEqual(
    ['images', 'sources']
  )
})

function receiptApi(
  mode: 'normal' | 'deleted' | 'network' | 'expired-callback' = 'normal'
) {
  const calls: Array<{ method: string; body: Record<string, any> }> = []
  let serial = 1000
  const edited = new Map<string, string>()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = String(input).split('/').at(-1)!
      let body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}

      if (method === 'editMessageMedia') {
        const form = await new Request(String(input), init).formData()
        body = {
          message_id: Number(form.get('message_id')),
          media: JSON.parse(String(form.get('media'))),
        }
      }

      calls.push({ method, body })

      if (method === 'answerCallbackQuery' && mode === 'expired-callback') {
        return Response.json({
          ok: false,
          error_code: 400,
          description:
            'Bad Request: query is too old and response timeout expired or query ID is invalid',
        })
      }

      if (method === 'getMe') {
        return Response.json({
          ok: true,
          result: {
            id: 999,
            is_bot: true,
            first_name: 'Bot',
            username: 'curation_test_bot',
          },
        })
      }

      if (method === 'sendChatAction') {
        return Response.json({ ok: true, result: true })
      }

      if (method === 'editMessageText' || method === 'editMessageMedia') {
        if (mode === 'network') {
          throw new Error('Network disconnected')
        }

        const key = `${method}:${body.message_id}`
        const unchanged = edited.get(key) === JSON.stringify(body)
        edited.set(key, JSON.stringify(body))

        if (mode === 'deleted' || unchanged) {
          return Response.json({
            ok: false,
            error_code: 400,
            description:
              mode === 'deleted'
                ? 'Bad Request: message to edit not found'
                : 'Bad Request: message is not modified',
          })
        }
      }

      return Response.json({
        ok: true,
        result: {
          message_id: method.startsWith('editMessage')
            ? body.message_id
            : ++serial,
          date: 1,
          chat: { id: 1, type: 'private', first_name: 'Bot' },
          text: body.text,
        },
      })
    })
  )
  return calls
}

it('replaces the durable receipt with the proposal, tolerates replay and keeps revisions separate', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { cats } = await import('@test/fixtures')
  const calls = receiptApi()
  const store = new Store(env.DB)
  const incoming = update(501, 'https://example.com/article')
  await handleUpdate(env, incoming)
  await handleUpdate(env, incoming)
  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(1)
  expect(
    (await env.DB.prepare('SELECT * FROM messages').all()).results
  ).toHaveLength(0)
  const item = (await store.claim('1'))!
  item.status = 'review'
  item.state.draft = fixture().state.draft
  item.state.media = { failures: [] }
  item.state.sourceUid = null
  await present(env, item, cats)
  const edited = calls.find(
    (call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method) &&
      JSON.stringify(call.body.rich_message ?? {}).includes('🇫🇷')
  )!
  expect(edited.body).toMatchObject({
    chat_id: '1',
    rich_message: {
      blocks: expect.arrayContaining([
        expect.objectContaining({
          type: 'heading',
          text: expect.stringContaining('🇫🇷'),
        }),
      ]),
    },
  })
  expect(
    edited.body.reply_markup.inline_keyboard
      .flat()
      .map((button: { text: string }) => button.text)
  ).toStrictEqual([
    '🔎 Choisir la source',
    '🗒️ Article',
    '✍️ Corriger',
    '🗑 Annuler',
    '🚀 Publier',
  ])
  await present(env, item, cats) // Telegram already has this exact proposal.
  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(2)
  expect(
    (await env.DB.prepare('SELECT message_id,revision FROM messages').all())
      .results
  ).toStrictEqual([{ message_id: 1002, revision: 1 }])
  item.state.revision = 2
  item.state.revisionNote = 'Titres raccourcis.'
  await present(env, item, cats)
  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(3)
  expect(
    calls.filter((call) => call.method === 'editMessageText')
  ).toHaveLength(1)
  // The workflow owns persistence; presenters only return delivery metadata.
  await store.save(item)
  await handleUpdate(env, update(502, 'valider', 1002))
  expect(await store.nextAction(item.id)).toBeUndefined()
})

it('sends a replacement if the original receipt was deleted', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { cats } = await import('@test/fixtures')
  const calls = receiptApi('deleted')
  const store = new Store(env.DB)
  const item = fixture()
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  await store.begin(`telegram:receipt:${item.id}`, item.id, 'telegram.receipt')
  await store.completed(`telegram:receipt:${item.id}`, {
    messageId: 10,
    replaceable: true,
  })
  await present(env, item, cats)
  expect(calls.map((call) => call.method)).toStrictEqual([
    'editMessageText',
    'sendRichMessage',
  ])
  expect(
    JSON.parse(
      (await store.operation(`telegram:receipt:${item.id}`))!.response!
    )
  ).toStrictEqual({ messageId: 1001, revision: 1 })
})

it('does not send a duplicate proposal after an edit with an unknown network result', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { cats } = await import('@test/fixtures')
  const calls = receiptApi('network')
  const store = new Store(env.DB)
  const item = fixture()
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  await store.begin(`telegram:receipt:${item.id}`, item.id, 'telegram.receipt')
  await store.completed(`telegram:receipt:${item.id}`, {
    messageId: 10,
    replaceable: true,
  })
  await expect(present(env, item, cats)).rejects.toThrow()
  expect(calls.map((call) => call.method)).toStrictEqual(['editMessageText'])
})

it('turns the initial receipt into the image and sends the complete texts separately', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { sendPreview } = await import('@/telegram/presenters/media')
  const { cats } = await import('@test/fixtures')
  const calls = receiptApi()
  const store = new Store(env.DB)
  await handleUpdate(env, update(601, 'https://example.com/article'))
  const item = (await store.claim('1'))!
  item.state.media = {
    failures: [],
    image: {
      key: 'test/receipt-image',
      filename: 'image.png',
      mime: 'image/png',
      size: 3,
      url: 'https://example.com/image.png',
    },
  }
  await env.BUCKET.put('test/receipt-image', new Uint8Array([1, 2, 3]))
  await sendPreview(env, item)
  const media = calls.find((call) => call.method === 'editMessageMedia')!
  expect(media.body).toMatchObject({
    message_id: 1001,
    media: { type: 'photo', caption_entities: expect.any(Array) },
  })
  expect(calls.some((call) => call.method === 'sendPhoto')).toBe(false)
  expect(calls.some((call) => call.method === 'sendChatAction')).toBe(true)
  expect(
    (await env.DB.prepare('SELECT * FROM messages').all()).results
  ).toHaveLength(0)
  // Recover a successful media edit even if the mutable item flag was lost.
  item.state.previewImageKey = undefined
  await sendPreview(env, item)
  expect(
    calls.filter((call) => call.method === 'editMessageMedia')
  ).toHaveLength(1)
  item.state.draft = fixture().state.draft
  item.state.sourceUid = null
  item.status = 'review'
  await present(env, item, cats)
  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(2)
  expect(calls.some((call) => call.method === 'editMessageText')).toBe(false)
  expect(
    (await env.DB.prepare('SELECT message_id,revision FROM messages').all())
      .results
  ).toStrictEqual([{ message_id: 1002, revision: 1 }])
  await handleUpdate(env, update(602, 'valider', 1001))
  expect(await store.nextAction(item.id)).toBeUndefined()
})

it('acknowledges each correction once and replaces that receipt with the new revision', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { applyAction } = await import('@/infrastructure/cloudflare/actions')
  const { cats } = await import('@test/fixtures')
  const calls = receiptApi()
  const store = new Store(env.DB)
  const item = fixture()
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  await store.save(item, 'review')
  const incoming = update(603, 'Raccourcis les titres.')
  await handleUpdate(env, incoming)
  await handleUpdate(env, incoming)
  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(1)
  expect(
    calls.find((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )!.body.text
  ).toContain('Je prépare la nouvelle version')
  const pending = (await store.nextAction(item.id))!
  expect(pending.action.receiptKey).toBe(`telegram:revision:${item.id}:603`)
  expect(
    (await env.DB.prepare('SELECT * FROM messages').all()).results
  ).toHaveLength(0)
  const step = {
    do: async (_n: string, _c: unknown, fn: () => Promise<unknown>) => fn(),
    sleep: async () => {},
  } as Parameters<typeof applyAction>[1]
  await applyAction(env, step, 'revision', item, cats, pending.action)
  expect(item.state.revisionReceiptKey).toBe(pending.action.receiptKey)
  item.state.needsRevision = false
  item.state.draft!.fr.title = 'React : simplifier les variantes'
  item.state.revisionNote = 'Titres raccourcis.'
  item.status = 'review'
  await present(env, item, cats)
  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(2)
  expect(
    calls
      .filter((call) =>
        ['sendMessage', 'sendRichMessage'].includes(call.method)
      )
      .at(-1)!.body
  ).toMatchObject({
    chat_id: '1',
    rich_message: {
      blocks: expect.arrayContaining([
        { type: 'footer', text: 'Version 2 — Titres raccourcis.' },
      ]),
    },
  })
  expect(
    (await env.DB.prepare('SELECT message_id,revision FROM messages').all())
      .results
  ).toStrictEqual([{ message_id: 1002, revision: 2 }])
})

it('vide l’attente du chat sans toucher à la fiche active ni aux nouveaux liens', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const item = fixture('u700')
  await store.enqueue(item.id, 700, '1', item.state, item.created_at)
  await store.claim('1')
  await store.enqueue('u701', 701, '1', item.state, item.created_at)
  await store.enqueue('u702', 702, '2', item.state, item.created_at)
  await handleUpdate(env, update(703, '/clear'))
  expect((await store.get('u701')).status).toBe('cancelled')
  expect((await store.get('u702')).status).toBe('queued')
  expect((await store.get(item.id)).active).toBe(1)
  expect(await store.nextAction(item.id)).toBeUndefined()
  await store.enqueue('u704', 704, '1', item.state, item.created_at)
  await handleUpdate(env, update(703, '/clear'))
  expect((await store.get('u704')).status).toBe('queued')
})
it.each([false, true])(
  'reset protège une publication commencée : %s',
  async (started) => {
    telegramApi()
    const store = new Store(env.DB)
    const item = fixture('u710')
    item.state.publication = {
      value: started ? 'writing' : 'idle',
      request: 'none',
    }
    await store.enqueue(item.id, 710, '1', item.state, item.created_at)
    await store.claim('1')
    await store.enqueue(
      'u711',
      711,
      '1',
      { ...item.state, publication: { value: 'idle', request: 'none' } },
      item.created_at
    )
    await handleUpdate(env, update(712, '/reset'))
    expect((await store.get('u711')).status).toBe('cancelled')
    expect((await store.get(item.id)).active).toBe(1)
    expect((await store.nextAction(item.id))?.action.kind).toBe(
      started ? undefined : 'cancel'
    )
  }
)
it('help et les commandes inconnues ne deviennent pas des corrections', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const item = fixture('u720')
  await store.enqueue(item.id, 720, '1', item.state, item.created_at)
  await store.claim('1')
  await handleUpdate(env, update(721, '/help'))
  await handleUpdate(env, update(722, '/inconnue'))
  expect(await store.nextAction(item.id)).toBeUndefined()
  const bodies = vi
    .mocked(fetch)
    .mock.calls.map(([, init]) => String(init?.body))
  expect(
    bodies.some((body) => body.includes('/reset') && body.includes('/retry'))
  ).toBe(true)
})
it.each([
  '/cancel invalid',
  '/retry u1 unexpected',
  '/cancel@someone_else_bot',
  '/clear unexpected',
  '/reset unexpected',
])('ignore une commande mal adressée ou mal formée : %s', async (command) => {
  telegramApi()
  const store = new Store(env.DB)
  const item = fixture('u725')
  await store.enqueue(item.id, 725, '1', item.state, item.created_at)
  await store.claim('1')
  const queued = fixture('u726')
  await store.enqueue(queued.id, 724, '1', queued.state, queued.created_at)
  await handleUpdate(env, update(726, command))
  expect(await store.nextAction(item.id)).toBeUndefined()
  expect((await store.get(item.id)).active).toBe(1)
  expect((await store.get(queued.id)).status).toBe('queued')
})

it('accepte une commande mentionnée et ne synchronise jamais le menu pendant une update', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const item = fixture('u727')
  await store.enqueue(item.id, 727, '1', item.state, item.created_at)
  await store.claim('1')
  const { botInfo } = await import('@/telegram/bot')
  await handleUpdate(
    env,
    update(
      728,
      `/CANCEL@${botInfo?.username ?? 'curation_test_bot'} ${item.id}`
    )
  )
  expect((await store.nextAction(item.id))?.action).toMatchObject({
    kind: 'cancel',
    revision: 1,
  })
  expect(
    vi
      .mocked(fetch)
      .mock.calls.some(([url]) => String(url).endsWith('setMyCommands'))
  ).toBe(false)
})

it('un reset rejoué ne peut pas annuler une nouvelle fiche active', async () => {
  telegramApi()
  await handleUpdate(env, update(730, '/reset'))
  const store = new Store(env.DB)
  const item = fixture('u731')
  await store.enqueue(item.id, 731, '1', item.state, item.created_at)
  await store.claim('1')
  await handleUpdate(env, update(730, '/reset'))
  expect(await store.nextAction(item.id)).toBeUndefined()
  expect((await store.get(item.id)).active).toBe(1)
})

it('retire uniquement les claviers de la fiche, sans supprimer les messages ni leur version', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const item = fixture('u800')
  await store.enqueue(item.id, 800, '1', item.state, item.created_at)
  await store.enqueue('u801', 801, '1', item.state, item.created_at)
  await env.DB.prepare(
    'INSERT INTO messages(chat_id,message_id,item_id,revision) VALUES(?,?,?,?)'
  )
    .bind('1', 800, item.id, 1)
    .run()
  await env.DB.prepare(
    'INSERT INTO messages(chat_id,message_id,item_id,revision) VALUES(?,?,?,?)'
  )
    .bind('1', 801, 'u801', 1)
    .run()
  await clearItemButtons(env, item)
  const calls = vi.mocked(fetch).mock.calls
  expect(calls).toHaveLength(1)
  expect(String(calls[0][0])).toContain('/editMessageReplyMarkup')
  expect(JSON.parse(String(calls[0][1]?.body))).toMatchObject({
    message_id: 800,
    reply_markup: { inline_keyboard: [] },
  })
  expect(
    (await env.DB.prepare('SELECT * FROM messages').all()).results
  ).toHaveLength(2)
})
it('une erreur de retrait de clavier ne bloque pas le traitement', async () => {
  const item = fixture('u810')
  const store = new Store(env.DB)
  await store.enqueue(item.id, 810, '1', item.state, item.created_at)
  await env.DB.prepare(
    'INSERT INTO messages(chat_id,message_id,item_id,revision) VALUES(?,?,?,?)'
  )
    .bind('1', 810, item.id, 1)
    .run()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Network unavailable')
    })
  )
  await expect(clearItemButtons(env, item)).resolves.toBeUndefined()
})

it('réutilise le message de publication lors d’une reprise et le remplace par la confirmation', async () => {
  telegramApi()
  const item = fixture('u820')
  const store = new Store(env.DB)
  await store.enqueue(item.id, 820, '1', item.state, item.created_at)
  await publicationNotice(env, item)
  await publicationNotice(env, item)
  await publicationNotice(env, item, true)
  const calls = vi.mocked(fetch).mock.calls
  expect(
    calls.filter(([url]) => String(url).endsWith('/sendMessage'))
  ).toHaveLength(2)
  const edited = calls.find(([url]) => String(url).endsWith('/editMessageText'))
  expect(JSON.parse(String(edited?.[1]?.body))).toMatchObject({
    message_id: 999,
    text: expect.stringContaining('Publication FR/EN confirmée'),
  })
})

it.each([false, true])(
  'un lien sorti de la file envoie sa proposition en bas sans modifier l’accusé : image=%s',
  async (withImage) => {
    const { present } = await import('@/telegram/presenters/delivery')
    const { sendPreview } = await import('@/telegram/presenters/media')
    const { cats } = await import('@test/fixtures')
    const calls = receiptApi()
    const store = new Store(env.DB)
    const first = fixture('u900')
    await store.enqueue(first.id, 900, '1', first.state, first.created_at)
    await store.claim('1')
    await handleUpdate(env, update(901, 'https://example.com/queued'))
    const original = JSON.parse(
      (await store.operation('telegram:receipt:u901'))!.response!
    )
    expect(original.replaceable).toBe(false)
    await store.finish(first, 'done')
    const item = (await store.claim('1'))!
    item.state.draft = structuredClone(first.state.draft)
    item.state.sourceUid = null
    item.state.media = { failures: [] }

    if (withImage) {
      item.state.media.image = {
        key: 'queued/image',
        mime: 'image/png',
        filename: 'image.png',
        size: 3,
        url: 'https://example.com/image.png',
      }
      await env.BUCKET.put('queued/image', new Uint8Array([1, 2, 3]))
      await sendPreview(env, item)
      item.state.previewImageKey = undefined
      await sendPreview(env, item) // Replay must not send the image twice.
    }

    expect(calls.filter((call) => call.method === 'sendPhoto')).toHaveLength(
      withImage ? 1 : 0
    )
    await present(env, item, cats)
    expect(
      calls.filter((call) =>
        ['sendMessage', 'sendRichMessage'].includes(call.method)
      )
    ).toHaveLength(2)
    expect(
      calls.some(
        (call) =>
          call.method.startsWith('editMessage') &&
          call.body.message_id === original.messageId
      )
    ).toBe(false)
    expect(
      JSON.parse((await store.operation('telegram:receipt:u901'))!.response!)
    ).toStrictEqual(original)
  }
)

it('préserve aussi les accusés anciens dont l’origine immédiate ou différée est inconnue', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { cats } = await import('@test/fixtures')
  const calls = receiptApi()
  const store = new Store(env.DB)
  const item = fixture('u910')
  await store.enqueue(item.id, 910, '1', item.state, item.created_at)
  await store.begin(`telegram:receipt:${item.id}`, item.id)
  await store.completed(`telegram:receipt:${item.id}`, { messageId: 10 })
  await present(env, item, cats)
  expect(calls.map((call) => call.method)).toStrictEqual(['sendRichMessage'])
})

it('édite le même message à chaque étape sans répéter une étape inchangée', async () => {
  telegramApi()
  const item = fixture('u920')
  const store = new Store(env.DB)
  await store.enqueue(item.id, 920, '1', item.state, item.created_at)
  await publicationNotice(env, item)
  await publicationNotice(env, item, 'image')
  await publicationNotice(env, item, 'image')
  await publicationNotice(env, item, 'create-fr')
  await publicationNotice(env, item, 'verify', '⏱ 30 s écoulées.')
  await publicationNotice(env, item, 'paused')
  await publicationNotice(env, item, true)
  await publicationNotice(env, item, 'image') // A replay must not overwrite success.
  const calls = vi.mocked(fetch).mock.calls
  expect(
    calls.filter(([url]) => String(url).endsWith('/sendMessage'))
  ).toHaveLength(2)
  const edits = calls
    .filter(([url]) => String(url).endsWith('/editMessageText'))
    .map(([, init]) => JSON.parse(String(init?.body)))
  expect(edits).toHaveLength(5)
  expect(edits.every((body) => body.message_id === 999)).toBe(true)
  expect(edits.at(-1).text).toContain('Publication FR/EN confirmée')
  expect(edits[2].text).toContain('30 s')
  expect(edits[3].text).toContain('Publication interrompue')
})

it('un échec Telegram de progression ne fait pas échouer une opération Prismic', async () => {
  const item = fixture('u921')
  const store = new Store(env.DB)
  await store.enqueue(item.id, 921, '1', item.state, item.created_at)
  telegramApi()
  await publicationNotice(env, item)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Telegram offline')
    })
  )
  await expect(publicationNotice(env, item, 'image')).resolves.toBeUndefined()
})

it('edits the same proposal through source selection, reselection and none', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { applyAction } = await import('@/infrastructure/cloudflare/actions')
  const { cats } = await import('@test/fixtures')
  const calls = receiptApi()
  const item = fixture('u-source-edit')
  await present(env, item, cats)
  const messageId = item.state.proposalMessageId

  for (const value of ['src-js', 'none']) {
    await applyAction(env, actionSteps, 'source-test', item, cats, {
      kind: 'sources',
      revision: item.state.revision,
    })
    await present(env, item, cats)
    expect(item.state.proposalMessageId).toBe(messageId)
    await applyAction(env, actionSteps, 'source-test', item, cats, {
      kind: 'source',
      value,
      revision: item.state.revision,
    })
    item.status = 'review'
    await present(env, item, cats)
    expect(item.state.proposalMessageId).toBe(messageId)
    await present(env, item, cats) // Replaying presentation must reuse this message.
    expect(
      await new Store(env.DB).cache(`last-source:${item.chat_id}`)
    ).toStrictEqual({ uid: value === 'none' ? null : 'javascript-weekly' })
  }

  const cacheKey = `last-source:${item.chat_id}`
  const cached = await env.DB.prepare(
    'SELECT expires_at FROM cache WHERE key=?'
  )
    .bind(cacheKey)
    .first<{ expires_at: number }>()
  const remaining = cached!.expires_at - Date.now()
  expect(remaining).toBeGreaterThan(8 * 60 * 60 * 1000 - 60_000)
  expect(remaining).toBeLessThanOrEqual(8 * 60 * 60 * 1000)
  await env.DB.prepare('UPDATE cache SET expires_at=? WHERE key=?')
    .bind(Date.now() - 1, cacheKey)
    .run()
  expect(await new Store(env.DB).cache(cacheKey)).toBeUndefined()
  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(1)
  const last = calls.filter((call) => call.method === 'editMessageText').at(-1)!
  expect(JSON.stringify(last.body.rich_message)).toContain('🔎 Source : Aucune')
  expect(last.body.reply_markup.inline_keyboard[0][0].text).toBe(
    '🔎 Choisir la source'
  )
})

it('can resume an inactive publication while another item is waiting for its slot', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const first = fixture('u880')
  const next = fixture('u881')
  await store.enqueue(first.id, 880, '1', first.state, first.created_at)
  await store.claim('1')
  await store.finish(first, 'publication_pending')
  await env.DB.prepare(
    "INSERT INTO publication_checks(item_id,status,created_at,next_check_at,attempts) VALUES(?,'attention',?,0,5)"
  )
    .bind(first.id, Date.now())
    .run()
  await store.enqueue(next.id, 881, '1', next.state, next.created_at)
  await store.claim('1')
  await store.save(next, 'waiting_publish_slot')
  await handleUpdate(env, update(882, '/retry u880'))
  expect(
    await env.DB.prepare(
      'SELECT status,attempts FROM publication_checks WHERE item_id=?'
    )
      .bind(first.id)
      .first()
  ).toStrictEqual({ status: 'unknown', attempts: 0 })
  expect(await store.nextAction(next.id)).toBeUndefined()
  expect((await store.get(next.id)).status).toBe('waiting_publish_slot')
  await handleUpdate(env, update(883, '/retry u999999'))
  expect(await store.nextAction(next.id)).toBeUndefined()
})

it('renders a paginated queue with titles and keeps the active review intact when cancelling a parked draft', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const parked = fixture('u820')
  const active = fixture('u821')
  parked.state.approvedRevision = parked.state.revision
  await store.enqueue(parked.id, 820, '1', parked.state, parked.created_at)
  await store.claim('1')
  await store.save(parked, 'waiting_publish_slot')
  await store.parkPublication(parked)
  await store.lock(env.PRISMIC_REPOSITORY, 'older')
  await store.enqueue(active.id, 821, '1', active.state, active.created_at)
  await store.claim('1')
  await store.save(active, 'review')

  for (let i = 0; i < 9; i++) {
    const next = fixture(`u${830 + i}`)
    await store.enqueue(next.id, 830 + i, '1', next.state, next.created_at)
  }

  await handleUpdate(env, update(850, '/queue'))
  const response = vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).endsWith('sendMessage'))
    .at(-1)!
  const body = JSON.parse(String(response[1]?.body))
  expect(body.entities).toBeDefined()
  expect(body.text).toContain('11 liens')
  expect(body.text).toContain(parked.state.draft!.fr.title)
  expect(body.text).toContain('Page 1/2')
  expect(JSON.stringify(body.reply_markup)).toContain('queue:2')
  expect(body.text).not.toContain('waiting_publish_slot')
  await handleUpdate(env, update(851, `/cancel ${parked.id}`))
  expect((await store.get(parked.id)).status).toBe('cancelled')
  expect((await store.active('1'))?.id).toBe(active.id)
})

it('changes format in the same message, preserves text and rejects stale choices', async () => {
  const { present } = await import('@/telegram/presenters/delivery')
  const { applyAction } = await import('@/infrastructure/cloudflare/actions')
  const { cats } = await import('@test/fixtures')
  const calls = receiptApi()
  const item = fixture('u-format-edit')
  const original = structuredClone(item.state.draft!)
  await present(env, item, cats)
  const messageId = item.state.proposalMessageId

  for (const value of ['Release', 'Other'] as const) {
    await applyAction(env, actionSteps, 'type-test', item, cats, {
      kind: 'formats',
      revision: item.state.revision,
    })
    await present(env, item, cats)
    const rev = item.state.revision
    expect(
      actionSchema.safeParse({
        kind: 'format',
        value: 'invented',
        revision: rev,
      }).success
    ).toBe(false)
    expect(item.state.revision).toBe(rev)
    await applyAction(env, actionSteps, 'type-test', item, cats, {
      kind: 'format',
      value,
      revision: rev,
    })
    expect(item.state.approvedRevision).toBeUndefined()
    expect(
      await applyAction(env, actionSteps, 'type-test', item, cats, {
        kind: 'format',
        value: 'Video',
        revision: rev,
      })
    ).toBeTruthy()
    item.status = 'review'
    await present(env, item, cats)
    await present(env, item, cats)
    expect(item.state.proposalMessageId).toBe(messageId)
    expect(item.state.draft!.format).toBe(value)
    expect(item.state.confirmedFormat).toBe(value)
    expect(item.state.draft!.fr).toStrictEqual(original.fr)
    expect(item.state.draft!.en).toStrictEqual(original.en)
  }

  expect(
    calls.filter((call) =>
      ['sendMessage', 'sendRichMessage'].includes(call.method)
    )
  ).toHaveLength(1)
  const last = calls.filter((call) => call.method === 'editMessageText').at(-1)!
  expect(JSON.stringify(last.body.rich_message)).toContain('🧩 Autre')
  expect(
    last.body.reply_markup.inline_keyboard
      .flat()
      .map((b: { text: string }) => b.text)
  ).toContain('🧩 Autre')
})

it.each(['/cancel', '/retry'])(
  'accepte le numéro de chat avec %s et conserve les clés techniques',
  async (command) => {
    telegramApi()
    const store = new Store(env.DB)
    const item = fixture('u880')
    await store.enqueue(item.id, 880, '1', item.state, item.created_at)
    await store.claim('1')
    await handleUpdate(
      env,
      update(881, `${command} ${await store.codes.forItem(item.id)}`)
    )
    expect((await store.nextAction(item.id))?.action).toMatchObject({
      kind: command === '/cancel' ? 'cancel' : 'resume',
      revision: 1,
    })
  }
)

it('ne traite jamais un numéro inconnu comme une commande sans argument', async () => {
  telegramApi()
  const store = new Store(env.DB)
  const item = fixture('u882')
  await store.enqueue(item.id, 882, '1', item.state, item.created_at)
  await store.claim('1')
  await handleUpdate(env, update(883, '/cancel 99'))
  await handleUpdate(env, update(884, '/retry 99'))
  expect(await store.nextAction(item.id)).toBeUndefined()
  expect((await store.get(item.id)).active).toBe(1)
})

function uxCallback(id: number, data: string, messageId: number): Update {
  return {
    update_id: id,
    callback_query: {
      id: `ux-${id}`,
      from: { id: 1, is_bot: false, first_name: 'User' },
      chat_instance: 'test',
      data,
      message: {
        message_id: messageId,
        date: 1,
        chat: { id: 1, type: 'private', first_name: 'Bot' },
      },
    },
  }
}

it('relie le suivi au message source et refuse de le traiter comme une proposition', async () => {
  const calls = receiptApi()
  const event = update(1201, 'https://example.com/article')
  event.message!.message_id = 47
  await handleUpdate(env, event)
  const store = new Store(env.DB)
  const item = (await store.claim('1'))!
  const { analysisNotice } = await import('@/telegram/presenters/progress')
  await analysisNotice(env, item, 'extract')
  const followup = calls
    .filter((c) => ['sendMessage', 'sendRichMessage'].includes(c.method))
    .at(-1)!
  expect(followup.body.reply_parameters).toStrictEqual({
    message_id: 47,
    allow_sending_without_reply: true,
  })
  const receipt = JSON.parse(
    (await store.operation(`telegram:followup:${item.id}`))!.response!
  )
  item.state.draft = fixture().state.draft
  await store.save(item, 'review')
  await handleUpdate(env, update(1202, 'valider', receipt.messageId))
  expect(await store.nextAction(item.id)).toBeUndefined()
  await presentTagProposal(env, item, tagCatalog)
  const proposal = calls
    .filter((c) => ['sendMessage', 'sendRichMessage'].includes(c.method))
    .at(-1)!
  expect(proposal.body.reply_parameters.message_id).toBe(receipt.messageId)
})

it('guide la correction et refuse ensuite une réponse à cette ancienne révision', async () => {
  const calls = receiptApi()
  const store = new Store(env.DB)
  const item = fixture('u1203')
  await store.enqueue(item.id, 1203, '1', item.state, item.created_at)
  await store.claim('1')
  await store.save(item, 'review')
  await handleUpdate(env, uxCallback(1204, `correct:${item.id}:1`, 47))
  const prompt = calls.find((c) => c.body.reply_markup?.force_reply)!
  expect(prompt.body.reply_parameters.message_id).toBe(47)
  const receipt = JSON.parse(
    (await store.operation(`telegram:correction-prompt:${item.id}:1`))!
      .response!
  )
  await handleUpdate(
    env,
    update(1205, 'Raccourcis le titre.', receipt.messageId)
  )
  expect((await store.nextAction(item.id))?.action.kind).toBe('revise')
  item.state.revision = 2
  await store.save(item, 'review')
  await handleUpdate(env, update(1206, 'Autre correction', receipt.messageId))
  expect(
    (await env.DB.prepare('SELECT COUNT(*) AS count FROM actions').first())
      ?.count
  ).toBe(1)
})

it('garde les détails d’un incident après changement de version sans créer un message', async () => {
  const calls = receiptApi()
  const store = new Store(env.DB)
  const item = fixture('u1207')
  item.status = 'error'
  item.state.error = 'HTTP 503'
  await store.enqueue(item.id, 1207, '1', item.state, item.created_at)
  await store.save(item, 'error')
  await presentTagProposal(env, item, tagCatalog, 'incident-1')
  const receipt = JSON.parse(
    (await store.operation(`telegram:error:${item.id}:incident-1`))!.response!
  )
  item.state.revision = 2
  item.state.error = 'Autre incident'
  await store.save(item, 'error')
  await handleUpdate(
    env,
    uxCallback(1208, 'diagnostic:show', receipt.messageId)
  )
  const expanded = calls.filter((c) => c.method === 'editMessageText').at(-1)!
  expect(JSON.stringify(expanded.body.rich_message)).toContain('HTTP 503')
  expect(JSON.stringify(expanded.body.rich_message)).not.toContain(
    'Autre incident'
  )
  expect(expanded.body.reply_markup.inline_keyboard.flat()).toHaveLength(0)
  expect(
    calls.filter((c) => ['sendMessage', 'sendRichMessage'].includes(c.method))
  ).toHaveLength(1)
})

it('affiche /status avec un numéro ou depuis le bouton de la file', async () => {
  const calls = receiptApi()
  const store = new Store(env.DB)
  const item = fixture('u1209')
  await store.enqueue(item.id, 1209, '1', item.state, item.created_at)
  await handleUpdate(env, update(1210, '/status 1'))
  expect(
    calls
      .filter((c) => ['sendMessage', 'sendRichMessage'].includes(c.method))
      .at(-1)!.body.text
  ).toContain('#1')
  await handleUpdate(env, uxCallback(1211, `status:${item.id}`, 47))
  expect(
    calls
      .filter((c) => ['sendMessage', 'sendRichMessage'].includes(c.method))
      .at(-1)!.body.text
  ).toContain('En attente de préparation')
})

it('crée le suivi de publication même sans callback et y conserve les attentes et reprises', async () => {
  const { analysisNotice, retryWaitNotice } =
    await import('@/telegram/presenters/progress')
  const calls = receiptApi()
  const item = fixture('u930')
  item.state.draft = undefined
  const store = new Store(env.DB)
  await store.enqueue(item.id, 930, '1', item.state, item.created_at)
  await analysisNotice(env, item, 'catalog')
  const preparation = JSON.parse(
    (await store.operation(`telegram:followup:${item.id}`))!.response!
  )
  await publicationNotice(env, item)
  const publication = JSON.parse(
    (await store.operation(`telegram:publication-followup:${item.id}`))!
      .response!
  )
  expect(publication.messageId).not.toBe(preparation.messageId)
  await retryWaitNotice(env, item, 'publication-preflight-backoff-0', 1000)
  await retryWaitNotice(env, item, 'publication-preflight-backoff-0')
  const edits = calls.filter((call) => call.method === 'editMessageText')
  expect(edits).toHaveLength(2)
  expect(
    edits.every((call) => call.body.message_id === publication.messageId)
  ).toBe(true)
  await publicationNotice(env, item, true)
  await publicationNotice(env, item, true)
  const sends = calls.filter((call) =>
    ['sendMessage', 'sendRichMessage'].includes(call.method)
  )
  expect(sends).toHaveLength(3)
  expect(sends.at(-1)!.body.reply_parameters.message_id).toBe(
    publication.messageId
  )
})

it('découpe une proposition hors limites sans perdre de texte et garde les actions sur le dernier fragment', async () => {
  const calls = receiptApi()
  const item = fixture('u-rich-long')
  item.state.draft!.fr.summary = 'Paragraphe très long. '.repeat(2500)
  await presentTagProposal(env, item, tagCatalog)
  const sent = calls.filter((call) => call.method === 'sendMessage')
  expect(calls.some((call) => call.method === 'sendRichMessage')).toBe(false)
  expect(sent.length).toBeGreaterThan(1)
  expect(sent.map((call) => call.body.text).join('')).toContain(
    item.state.draft!.fr.summary.trim()
  )
  expect(
    sent
      .slice(0, -1)
      .every(
        (call) => call.body.reply_markup.inline_keyboard.flat().length === 0
      )
  ).toBe(true)
  expect(
    sent
      .at(-1)!
      .body.reply_markup.inline_keyboard.flat()
      .some((button: { text: string }) => button.text === '🚀 Publier')
  ).toBe(true)
})

it('retire les boutons des erreurs riches mais conserve l’inspection des anciennes erreurs', async () => {
  const calls = receiptApi()
  const item = fixture('u-rich-cleanup')
  const store = new Store(env.DB)
  item.status = 'error'
  item.state.error = 'Échec test'
  await store.enqueue(item.id, 1300, '1', item.state, item.created_at)
  await presentTagProposal(env, item, tagCatalog, 'cleanup')
  const receipt = JSON.parse(
    (await store.operation(`telegram:error:${item.id}:cleanup`))!.response!
  )
  await store.messages.rememberMessage('1', 42, item.id, 1, 'diagnostic')
  await clearItemButtons(env, item)
  await clearItemButtons(env, item)
  const edits = calls.filter((call) => call.method === 'editMessageReplyMarkup')
  expect(
    edits.filter((call) => call.body.message_id === receipt.messageId)
  ).toHaveLength(2)
  expect(
    edits
      .filter((call) => call.body.message_id === receipt.messageId)
      .every(
        (call) => call.body.reply_markup.inline_keyboard.flat().length === 0
      )
  ).toBe(true)
  expect(
    edits
      .find((call) => call.body.message_id === 42)!
      .body.reply_markup.inline_keyboard.flat()
  ).toStrictEqual([
    { text: 'Détails techniques', callback_data: 'diagnostic:show' },
  ])
})

it.each(['deleted', 'network'] as const)(
  'reprise du diagnostic : message Telegram %s',
  async (mode) => {
    receiptApi()
    const item = fixture('u-error-replacement')
    item.status = 'error'
    item.state.error = 'Premier échec'
    await presentTagProposal(env, item, tagCatalog, 'first')
    const calls = receiptApi(mode)
    item.state.error = 'Nouvel échec'
    const delivery = presentTagProposal(env, item, tagCatalog, 'retry')
    const outcome = await delivery.then(
      () => 'delivered',
      () => 'failed'
    )
    expect(outcome).toBe(mode === 'network' ? 'failed' : 'delivered')
    expect(
      calls.filter((call) => call.method === 'editMessageText')
    ).toHaveLength(1)
    expect(
      calls.filter((call) => call.method === 'sendRichMessage')
    ).toHaveLength(mode === 'deleted' ? 1 : 0)
  }
)

it('omet les en-têtes des suivis cités, de leur édition et du statut ciblé', async () => {
  const calls = receiptApi()
  const store = new Store(env.DB)
  const item = fixture('u1400')
  await store.enqueue(item.id, 1400, '1', item.state, item.created_at)
  await store.telegramLinks.origin(item.id, 42)
  await publicationNotice(env, item, 'requested')
  await publicationNotice(env, item, 'image')
  await handleUpdate(env, uxCallback(1401, `status:${item.id}`, 42))
  await publicationNotice(env, item, true)
  const displayed = calls.filter((call) =>
    ['sendMessage', 'editMessageText'].includes(call.method)
  )
  expect(displayed.length).toBeGreaterThan(3)
  expect(
    displayed.every((call) => !String(call.body.text).includes(' · React'))
  ).toBe(true)
  expect(
    displayed
      .filter((call) => call.method === 'sendMessage')
      .every((call) => call.body.reply_parameters?.message_id)
  ).toBe(true)
})
