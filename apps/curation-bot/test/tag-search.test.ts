import { cats, fixture } from '@test/fixtures'
import { env } from 'cloudflare:workers'
import { expect, it, vi } from 'vitest'

import { conceptQueries, supportedConcepts } from '@/domain/tag-concepts'
import { resolveTags } from '@/infrastructure/editorial/tag-editor'
import {
  searchTagCandidates,
  tagSearchRecord,
} from '@/infrastructure/editorial/tag-search'

it('searches explicit acronyms independently of a long translated concept name', () => {
  expect(
    conceptQueries({
      name: 'Rendu côté serveur (SSR)',
      searchTerms: ['server-side rendering'],
      evidence: 'Server-side rendering is used here.',
    })
  ).toStrictEqual(['Rendu côté serveur (SSR)', 'SSR', 'server-side rendering'])
})

const hydration = {
  name: 'Hydration',
  searchTerms: ['hydratation'],
  evidence: 'React hydrates server-rendered HTML.',
}
const catalog = {
  sources: cats.sources,
  topics: [
    ...cats.topics,
    {
      id: 'hydration-id',
      uid: 'hydration',
      name: 'Hydration',
      aliases: ['hydratation'],
    },
    {
      id: 'auth-id',
      uid: 'authentication',
      name: 'Authentication',
      highlighted: true,
    },
    { id: 'retired-id', uid: 'tooling', name: 'Tooling', status: 'retired' },
  ],
}

it('rejects invented evidence and tolerates only whitespace differences', () => {
  expect(
    supportedConcepts(
      [
        hydration,
        {
          name: 'Authentication',
          searchTerms: [],
          evidence: 'This article explains login sessions.',
        },
      ],
      ['React hydrates\n server-rendered HTML.']
    )
  ).toStrictEqual([hydration])
})

it('retrieves bounded candidates, reuses aliases and excludes retired or unknown search records', async () => {
  const batches: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)

      if (url.endsWith('/query')) {
        return Response.json({ hits: [{ objectID: 'retired-id' }], nbHits: 1 })
      }

      if (url.endsWith('/batch')) {
        batches.push(JSON.parse(String(init?.body)))
        return Response.json({ taskID: 1 })
      }

      if (url.includes('/task/')) {
        return Response.json({ status: 'published' })
      }

      return Response.json({
        results: [
          {
            hits: [
              { objectID: 'hydration-id' },
              { objectID: 'retired-id' },
              { objectID: 'unknown' },
            ],
          },
          { hits: [{ objectID: 'hydration-id' }] },
        ],
      })
    })
  )
  const result = await searchTagCandidates(env, [hydration], catalog)
  expect(result[0].candidates.map((tag) => tag.uid)).toStrictEqual([
    'hydration',
  ])
  expect(result[0].candidates.some((tag) => tag.uid === 'authentication')).toBe(
    false
  )
  await searchTagCandidates(env, [hydration], catalog)
  expect(batches).toHaveLength(1)
  expect(JSON.stringify(batches)).toContain('deleteObject')
  expect(JSON.stringify(batches)).toContain('hydratation')
})

it('fails closed when Algolia is unavailable instead of inventing new tags', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('', { status: 503 }))
  )
  await expect(searchTagCandidates(env, [hydration], catalog)).rejects.toThrow(
    '503'
  )
})

it('does not submit an indexing task when the remote catalogue already matches', async () => {
  const calls: string[] = []
  const records = catalog.topics
    .filter((tag) => tag.status !== 'retired')
    .map(tagSearchRecord)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = String(input)
      calls.push(url)

      if (url.endsWith('/query')) {
        return Response.json({ hits: records, nbHits: records.length })
      }

      return Response.json({ results: [{ hits: [] }, { hits: [] }] })
    })
  )
  const matches = await searchTagCandidates(env, [hydration], catalog)
  expect(matches[0].candidates.map((tag) => tag.uid)).toStrictEqual([
    'hydration',
  ])
  expect(calls.some((url) => url.endsWith('/batch'))).toBe(false)
  expect(calls.some((url) => url.includes('/task/'))).toBe(false)
})

it('sends only retrieved candidates to the resolver and rejects a choice from another concept', async () => {
  const concepts = [
    hydration,
    {
      name: 'CSS',
      searchTerms: [],
      evidence: 'CSS controls component styles.',
    },
  ]
  let resolverPrompt = ''
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)

      if (url.endsWith('/query')) {
        return Response.json({ hits: [{ objectID: 'retired-id' }], nbHits: 1 })
      }

      if (url.endsWith('/batch')) {
        return Response.json({ taskID: 1 })
      }

      if (url.includes('/task/')) {
        return Response.json({ status: 'published' })
      }

      if (url.includes('.algolia.net')) {
        return Response.json({
          results: [
            { hits: [{ objectID: 'hydration-id' }] },
            { hits: [{ objectID: 'hydration-id' }] },
            { hits: [{ objectID: 'topic-css' }] },
          ],
        })
      }

      resolverPrompt = String(init?.body)
      return Response.json({
        id: 'resp_resolution',
        object: 'response',
        created_at: 1,
        model: 'gpt-6-luna',
        status: 'completed',
        output: [
          {
            type: 'message',
            id: 'msg_resolution',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                annotations: [],
                text: JSON.stringify({
                  decisions: [
                    {
                      conceptIndex: 0,
                      reason: 'Incorrect candidate from another concept',
                      existingUid: 'css',
                      newTag: null,
                    },
                    {
                      conceptIndex: 1,
                      reason: 'Not selected',
                      existingUid: null,
                      newTag: null,
                    },
                  ],
                }),
              },
            ],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 100, total_tokens: 200 },
      })
    })
  )
  await expect(resolveTags(env, fixture(), concepts, catalog)).rejects.toThrow(
    'hors des candidats'
  )
  expect(resolverPrompt).toContain('hydration')
  expect(resolverPrompt).not.toContain('Authentication')
  expect(resolverPrompt).not.toContain('tooling')
})
