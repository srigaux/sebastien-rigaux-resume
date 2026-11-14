import { cats, draft, extraction, fixture, repository } from '@test/fixtures'
import { env } from 'cloudflare:workers'
import { expect, it, vi } from 'vitest'

import { type Steps } from '@/infrastructure/cloudflare/retry'
import { collectMedia, scrape } from '@/infrastructure/editorial/extract'
import { generateDraft } from '@/infrastructure/editorial/generate'
import { publishedDuplicates } from '@/infrastructure/prismic/catalog'
import {
  migrate,
  publish,
  verifyPublication,
} from '@/infrastructure/prismic/documents'

const steps = () =>
  ({
    do: vi.fn(async (_n: string, _c: unknown, fn: () => Promise<unknown>) =>
      fn()
    ),
    sleep: vi.fn(async () => {}),
  }) as unknown as Steps

it('utilise le SDK Context.dev avec un délai API inférieur au délai client et zéro retry interne', async () => {
  const bodies: Array<Record<string, unknown>> = []
  let attempts = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      attempts++

      if (attempts === 1) {
        return new Response('{}', { status: 408 })
      }

      return Response.json({
        url: extraction.url,
        markdown: { success: true, data: extraction.markdown },
        metadata: { author: 'Jane Doe' },
        request_id: 'ctx-1',
      })
    })
  )
  const result = await scrape(env, steps(), 'ctx', extraction.url)
  expect(result.author?.name).toBe('Jane Doe')
  expect(attempts).toBe(2)
  expect(bodies[0]).toMatchObject({
    timeoutOpts: { milliseconds: 90000 },
    formats: { markdown: true, images: true },
  })
  expect(bodies[1]).toMatchObject({
    timeoutOpts: { milliseconds: 180000 },
    maxAgeMs: 0,
  })
})
it('conserve les bons médias dans R2 et ne retélécharge que celui en échec', async () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  let iconCalls = 0
  let imageCalls = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      if (String(input).includes('icon')) {
        iconCalls++
        return new Response('', { status: 404 })
      }

      imageCalls++
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'content-type': 'image/png' },
      })
    })
  )
  const first = await collectMedia(env, steps(), 'media-test', extraction)
  expect(first.image?.size).toBe(3)
  expect(first.failures[0].kind).toBe('icon')
  const entries = warning.mock.calls.map(([entry]) => entry)
  expect(entries).toContainEqual(
    expect.objectContaining({
      event: 'media.unavailable',
      mediaKind: 'icon',
      candidateCount: 1,
    })
  )
  expect(entries).toContainEqual(
    expect.objectContaining({
      event: 'retry.failed',
      httpStatus: 404,
      reasonCode: 'remote_rejected',
    })
  )
  expect((await env.BUCKET.get(first.image!.key))?.size).toBe(3)
  await collectMedia(env, steps(), 'media-test-retry', extraction, first)
  expect(imageCalls).toBe(1)
  expect(iconCalls).toBe(2)
})
it('envoie le contexte complet à OpenAI et rejette un crédit sans preuve', async () => {
  const item = fixture()
  item.state.instructions = ['Insiste sur la lisibilité.']
  item.state.confirmedFormat = 'Release'
  let body: Record<string, unknown> = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init: RequestInit) => {
      if (String(input).includes('.algolia.net')) {
        if (String(input).endsWith('/query')) {
          return Response.json({ hits: [], nbHits: 0 })
        }

        if (String(input).includes('/task/')) {
          return Response.json({ status: 'published' })
        }

        return Response.json(
          String(input).endsWith('/batch')
            ? { taskID: 1 }
            : {
                results: [
                  { hits: [{ objectID: 'topic-react' }] },
                  { hits: [{ objectID: 'topic-css' }] },
                ],
              }
        )
      }

      const request = JSON.parse(String(init.body))
      const resolution = request.text?.format?.name === 'watch_tag_resolution'

      if (!resolution) {
        body = request
      }

      const proposal = resolution
        ? {
            decisions: [
              {
                conceptIndex: 0,
                reason: 'React components',
                existingUid: 'react',
                newTag: null,
              },
              {
                conceptIndex: 1,
                reason: 'Component styles',
                existingUid: 'css',
                newTag: null,
              },
            ],
          }
        : {
            ...draft,
            tagConcepts: [
              {
                name: 'React',
                searchTerms: [],
                evidence: 'This **React** article explains',
              },
              { name: 'CSS', searchTerms: [], evidence: 'component styles' },
            ],
            revisionNote: 'Résumés recentrés sur la lisibilité des composants.',
            credit: 'Invented Person',
            creditEvidence: 'unsupported',
          }
      return Response.json({
        id: 'resp_test',
        object: 'response',
        created_at: 1,
        model: 'gpt-6-luna',
        status: 'completed',
        output: [
          {
            type: 'message',
            id: 'msg_1',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: JSON.stringify(proposal),
                annotations: [],
              },
            ],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 200, total_tokens: 300 },
      })
    })
  )
  const output = vi.spyOn(console, 'log').mockImplementation(() => {})
  const result = await generateDraft(env, item, extraction, cats)
  const usage = output.mock.calls
    .map(([entry]) => entry)
    .find((entry) => entry.event === 'editorial.usage')
  expect(usage).toMatchObject({
    inputTokens: 100,
    outputTokens: 200,
    totalTokens: 300,
  })
  expect(JSON.stringify(usage)).not.toContain(extraction.markdown)
  expect(result.credit).toBeNull()
  expect(result.format).toBe('Release')
  const messages = body.input as Array<{
    role: string
    content: Array<{ text: string }>
  }>
  const context = JSON.parse(
    messages.find((message) => message.role === 'user')!.content[0].text
  )
  expect(context.user.confirmedFormat).toBe('Release')
  expect(context.catalog).toStrictEqual({ sources: cats.sources })
  expect(context.tagVocabulary).toStrictEqual(['CSS', 'React'])
  expect(context.previous).not.toHaveProperty('topics')
  expect(context.previous).not.toHaveProperty('newTags')
  expect(result.topics).toStrictEqual(['react', 'css'])
  expect(result.revisionNote).toBe(
    'Résumés recentrés sur la lisibilité des composants.'
  )
  expect(JSON.stringify(body)).toContain('changements réellement effectués')
  expect(JSON.stringify(body)).toContain('Insiste sur la lisibilité.')
  expect(JSON.stringify(body)).toContain(extraction.markdown)
  expect(JSON.stringify(body)).toContain(draft.fr.title)
  expect(body.model).toBe('gpt-6-luna')
  expect(body.reasoning).toMatchObject({ effort: 'low' })
  expect(body.store).toBe(false)
})
it('resumes tag resolution from saved copy without requesting editorial generation again', async () => {
  const { advance } = await import('@/infrastructure/cloudflare/curation')
  const { Store } = await import('@/infrastructure/persistence/store')
  const store = new Store(env.DB)
  const item = fixture()
  item.state.draft = undefined
  item.state.editorial = {
    revision: item.state.revision,
    draft: { ...draft, topics: [], newTags: [] },
    concepts: [],
  }
  item.state.checked = [item.state.url]
  item.state.extractionKey = 'extractions/copy-resume.json'
  await env.BUCKET.put(item.state.extractionKey, JSON.stringify(extraction))
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = String(input)
      urls.push(url)
      expect(url).toContain('api.telegram.org')
      return Response.json({
        ok: true,
        result: url.endsWith('sendChatAction')
          ? true
          : {
              message_id: 20,
              date: 1,
              chat: { id: 1, type: 'private' },
            },
      })
    })
  )
  await advance(env, steps(), 'resume-copy', item, cats)
  const saved = await store.get(item.id)
  expect(saved.state.draft?.fr).toStrictEqual(draft.fr)
  expect(saved.state.editorial).toBeUndefined()
  expect(urls.some((url) => url.includes('api.openai.com'))).toBe(false)
})

it('importe réellement deux médias via le SDK officiel, lie EN à FR et reprend sans duplication', async () => {
  const item = fixture()
  item.state.draft!.fr.summary +=
    '\n\nUn compromis utile pour la **code review** avec `Array<T>`.'
  item.state.draft!.en.summary +=
    '\n\nA useful trade-off for **code review** with `Array<T>`.'

  for (const kind of ['image', 'icon'] as const) {
    const key = `sdk/${kind}`
    await env.BUCKET.put(key, new Uint8Array([1, 2, 3]))
    item.state.media![kind] = {
      key,
      url: `https://example.com/${kind}.png`,
      mime: 'image/png',
      filename: `${kind}.png`,
      size: 3,
    }
  }

  const puts: Array<Record<string, any>> = []
  const creates: Array<Record<string, any>> = []
  let assetCount = 0
  let publishCount = 0
  let rejectedEn = false
  const assets: Record<string, any> = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)

      if (
        url.includes('cdn.prismic.io/api/v2') &&
        !url.includes('documents/search')
      ) {
        return Response.json(repository)
      }

      if (url.includes('/assets') && init?.method === 'POST') {
        const form = init.body as FormData
        const file = form.get('file') as File
        const value = {
          id: `asset-${++assetCount}`,
          url: `https://images.prismic.io/repo/${file.name}`,
          width: 64,
          height: 64,
        }
        assets[file.name] = value
        return Response.json(value)
      }

      if (url.endsWith('/documents') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body))

        if (body.lang === 'en-us' && !rejectedEn) {
          rejectedEn = true
          return new Response('', {
            status: 429,
            headers: { 'Retry-After': '1' },
          })
        }

        creates.push(body)
        return Response.json(
          { id: body.lang === 'fr-be' ? 'fr-id' : 'en-id' },
          { status: 201 }
        )
      }

      if (url.includes('/documents/') && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)))
        return Response.json({})
      }

      if (url.includes('migration-release/publish')) {
        publishCount++
        return Response.json({ totalItems: 2 }, { status: 202 })
      }

      throw new Error(`Unexpected SDK request ${init?.method} ${url}`)
    })
  )
  await expect(migrate(env, item, cats)).rejects.toMatchObject({
    retryAfter: 1000,
  })
  const progress: string[] = []
  const result = await migrate(env, item, cats, async (stage) => {
    progress.push(stage)
  })
  expect(progress).toStrictEqual([
    'image',
    'icon',
    'create-fr',
    'create-en',
    'write-fr',
    'write-en',
  ])
  expect(result.ids).toStrictEqual(['fr-id', 'en-id'])
  expect(assetCount).toBe(2)
  expect(creates[1].alternate_language_id).toBe('fr-id')
  expect(puts[0].uid).toBe('react-structurer-les-variantes-des-composants')
  expect(puts[1].uid).toBe(
    'react-components-organize-styles-with-named-variants'
  )
  expect(puts[0].data.image.id).toBe(puts[1].data.image.id)
  expect(puts[0].data.site_icon.id).toBe(puts[1].data.site_icon.id)
  expect(puts[0].data.image.dimensions).toStrictEqual({ width: 64, height: 64 })
  expect(puts[0].data.image.alt).toBe(draft.fr.imageAlt)
  expect(puts[1].data.image.alt).toBe(draft.en.imageAlt)
  expect(puts[0].data.credit).toBe('Jane Doe')
  expect(puts[0].data.image.copyright).toBeNull()
  expect(puts[0].data.summary[0].spans).toStrictEqual([])
  expect(puts[0].data.summary[0].text).toBe(item.state.draft!.fr.summary)
  expect(puts[1].data.summary[0].text).toBe(item.state.draft!.en.summary)
  await migrate(env, item, cats)
  expect(assetCount).toBe(2)
  expect(creates).toHaveLength(2)
  expect(puts).toHaveLength(2)
  await publish(env, item)
  await publish(env, item)
  expect(publishCount).toBe(1)
}, 30000)
it('ne considère pas une publication 202 comme une paire vérifiée', async () => {
  const item = fixture()
  item.state.publishedIds = ['fr-id', 'en-id']
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) =>
      String(input).includes('/documents/search')
        ? Response.json({
            page: 1,
            results_per_page: 20,
            results_size: 0,
            total_results_size: 0,
            total_pages: 1,
            next_page: null,
            prev_page: null,
            results: [],
          })
        : Response.json(repository)
    )
  )
  expect(await verifyPublication(env, item)).toBe(false)
})

it('ne réessaie pas une authentification Context.dev refusée', async () => {
  const remote = vi.fn(async () => new Response('{}', { status: 401 }))
  vi.stubGlobal('fetch', remote)
  await expect(
    scrape(env, steps(), 'unauthorized', extraction.url)
  ).rejects.toThrow('401')
  expect(remote).toHaveBeenCalledTimes(1)
})

it('affiche la progression avant OpenAI sans envoyer d’image ni créer de cible de validation anticipée', async () => {
  const { advance } = await import('@/infrastructure/cloudflare/curation')
  const { present } = await import('@/telegram/presenters/delivery')
  const { Store } = await import('@/infrastructure/persistence/store')
  const item = fixture()
  const store = new Store(env.DB)
  const order: string[] = []
  item.state.draft = undefined
  item.state.extractionKey = 'extractions/early-preview.json'
  item.state.checked = [item.state.url]
  item.state.media = {
    failures: [],
    image: {
      key: 'media/early.png',
      filename: 'early.png',
      mime: 'image/png',
      url: 'https://example.com/image.png',
      size: 3,
    },
  }
  await env.BUCKET.put(item.state.extractionKey, JSON.stringify(extraction))
  await env.BUCKET.put('media/early.png', new Uint8Array([1, 2, 3]))
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.claim('1')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = String(input)

      if (url.includes('api.telegram.org')) {
        const method = url.split('/').at(-1)!
        order.push(method)
        return Response.json({
          ok: true,
          result:
            method === 'sendChatAction'
              ? true
              : {
                  message_id: method === 'sendPhoto' ? 10 : 11,
                  date: 1,
                  chat: { id: 1, type: 'private' },
                },
        })
      }

      if (url.includes('api.openai.com')) {
        order.push('openai')
        return Response.json({
          id: 'resp_early',
          object: 'response',
          created_at: 1,
          model: env.OPENAI_MODEL,
          status: 'completed',
          output: [
            {
              type: 'message',
              id: 'msg_early',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({ ...draft, tagConcepts: [] }),
                  annotations: [],
                },
              ],
            },
          ],
          usage: { input_tokens: 100, output_tokens: 200, total_tokens: 300 },
        })
      }

      throw new Error('Unexpected external request')
    })
  )
  await advance(env, steps(), 'early', item, cats)
  expect(order.indexOf('sendMessage')).toBeLessThan(order.indexOf('openai'))
  expect(order).not.toContain('sendPhoto')
  expect(order).not.toContain('sendDocument')
  expect(order).not.toContain('editMessageMedia')
  expect(order).toContain('sendChatAction')
  expect(
    (await env.DB.prepare("SELECT * FROM messages WHERE role='proposal'").all())
      .results
  ).toHaveLength(0)
  expect((await store.get(item.id)).state.previewImageKey).toBeUndefined()
  await present(env, item, cats)
  expect(order.filter((method) => method === 'sendPhoto')).toHaveLength(0)
  expect(
    (await env.DB.prepare('SELECT message_id FROM messages').all()).results
  ).toStrictEqual([{ message_id: 11 }])
})

it('déduplique FR/EN et utilise le permalien FR actuel même si le slug a changé', async () => {
  const page = (
    id: string,
    lang: string,
    uid: string,
    title: string,
    other: string
  ) => ({
    id,
    lang,
    uid,
    type: 'curated_link',
    alternate_languages: [{ id: other }],
    data: {
      url: { url: extraction.url },
      title: [{ type: 'heading1', text: title, spans: [] }],
    },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      if (!String(input).includes('/documents/search')) {
        return Response.json(repository)
      }

      expect(new URL(String(input)).searchParams.get('lang')).toBe('*')
      const results = [
        page('en-id', 'en-us', 'english-title', 'English title', 'fr-id'),
        page('fr-id', 'fr-be', 'slug-fr-renomme', 'Titre français', 'en-id'),
      ]
      return Response.json({
        page: 1,
        results_per_page: 100,
        results_size: 2,
        total_results_size: 2,
        total_pages: 1,
        next_page: null,
        prev_page: null,
        results,
      })
    })
  )
  expect(await publishedDuplicates(env, extraction.url)).toStrictEqual([
    {
      title: 'Titre français',
      url: 'https://sebastien.rigaux.be/veille/liens/slug-fr-renomme',
    },
  ])
})
