import { cats, draft, extraction, fixture } from '@test/fixtures'
import { env } from 'cloudflare:workers'
import { describe, expect, it, vi } from 'vitest'

import { assertDraft, editorialSchema, formats } from '@/domain/editorial'
import { explicitSource } from '@/domain/sources'
import {
  canonicalFor,
  dateInBrussels,
  linksIn,
  normalizeUrl,
  webUrl,
} from '@/domain/urls'
import { applyAction } from '@/infrastructure/cloudflare/actions'
import { advance } from '@/infrastructure/cloudflare/curation'
import {
  RemoteError,
  type Steps,
  retry,
  retryAfter,
} from '@/infrastructure/cloudflare/retry'
import {
  MAX_MARKDOWN_LENGTH,
  extractResult,
} from '@/infrastructure/editorial/extract'
import { Store } from '@/infrastructure/persistence/store'

it('explique une écriture incertaine et ne reprend qu’après réconciliation', async () => {
  const item = fixture('u-uncertain-resume')
  const store = new Store(env.DB)
  item.status = 'error'
  item.state.publication = { value: 'writing', request: 'none' }
  item.state.error = 'Réponse perdue'
  await store.enqueue(item.id, 100, '1', item.state, item.created_at)
  await store.begin(
    'uncertain-create',
    item.id,
    'POST https://migration.prismic.io/documents'
  )
  const action = { kind: 'resume' as const, revision: item.state.revision }
  expect(
    await applyAction(env, steps(), 'blocked', item, cats, action)
  ).toContain('réconciliation')
  expect(item.status).toBe('error')
  expect(item.state.error).toBe('Réponse perdue')
  await store.completed('uncertain-create', null, 'retryable')
  expect(
    await applyAction(env, steps(), 'resolved', item, cats, action)
  ).toBeUndefined()
  expect(item.status).toBe('queued')
})
export function steps() {
  return {
    do: vi.fn(async (_n: string, _c: unknown, fn: () => Promise<unknown>) =>
      fn()
    ),
    sleep: vi.fn(async () => {}),
  } as unknown as Steps
}

describe('URL, éditorial et attributions', () => {
  it('normalise le suivi sans supprimer les paramètres fonctionnels ni confondre les chemins', () => {
    expect(
      normalizeUrl('https://example.com/a?utm_source=x&page=2&gclid=y#h')
    ).toBe('https://example.com/a?page=2')
    expect(normalizeUrl('https://example.com/a')).not.toBe(
      normalizeUrl('https://example.com/a/')
    )
    expect(() => webUrl('http://127.0.0.1/a')).toThrow()
    expect(() => webUrl('file:///etc/passwd')).toThrow()
  })
  it('demande uniquement uid et probabilité pour classer les sources', () => {
    const schema = editorialSchema(cats)
    expect(Object.keys(schema.shape.sourceRanking.element.shape)).toStrictEqual(
      ['uid', 'probability']
    )
  })
  it('valide une date sans heure et un crédit nommé dans la sortie éditoriale', () => {
    const schema = editorialSchema(cats)

    for (const publishedOn of [null, '2024-02-29', '2026-10-30']) {
      expect(schema.safeParse({ ...draft, publishedOn }).success).toBe(true)
    }

    for (const publishedOn of [
      '2026-02-30',
      '2026-02-29',
      '2026-10-30T00:00:00Z',
      '30/10/2026',
    ]) {
      expect(schema.safeParse({ ...draft, publishedOn }).success).toBe(false)
    }

    for (const credit of [null, 'Jane Doe', 'Vercel', '@jdoe']) {
      expect(schema.safeParse({ ...draft, credit }).success).toBe(true)
    }

    for (const credit of [
      'https://example.com/jane',
      'www.example.com',
      '[Jane](https://example.com)',
    ]) {
      expect(schema.safeParse({ ...draft, credit }).success).toBe(false)
    }
  })
  it('rejette un classement incomplet, inconnu ou hors limites', () => {
    for (const ranking of [
      [],
      [{ uid: 'invented', probability: 0.5 }],
      [{ uid: 'javascript-weekly', probability: 2 }],
    ]) {
      expect(() =>
        assertDraft({ ...draft, sourceRanking: ranking }, cats)
      ).toThrow()
      expect(
        editorialSchema(cats).safeParse({ ...draft, sourceRanking: ranking })
          .success
      ).toBe(false)
    }
  })
  it('calcule la date belge aux frontières UTC et conserve plusieurs liens à désambiguïser', () => {
    expect(dateInBrussels(new Date('2026-10-18T22:30:00Z'))).toBe('2026-10-19')
    expect(
      linksIn('Lien https://example.com/a puis https://example.org/b.')
    ).toHaveLength(2)
  })
  it('valide les catalogues et les limites de paragraphe', () => {
    expect(assertDraft(draft, cats)).toStrictEqual(draft)
    expect(editorialSchema(cats).safeParse(draft).success).toBe(true)
    expect(
      editorialSchema(cats).safeParse({ ...draft, topics: ['invented'] })
        .success
    ).toBe(false)
    expect(() =>
      assertDraft({ ...draft, topics: ['invented'] }, cats)
    ).toThrow()
    expect(() =>
      assertDraft(
        { ...draft, fr: { ...draft.fr, summary: '- Liste incorrecte' } },
        cats
      )
    ).toThrow()
    expect(() =>
      assertDraft({ ...draft, publishedOn: '2026-02-30' }, cats)
    ).toThrow()
  })
  it('extrait auteur et deux médias sans attribuer à l’auteur les droits des images', () => {
    const result = extractResult({
      url: 'https://example.com/a',
      markdown: {
        success: true,
        data: 'By Jane Doe. This article describes how named variants simplify the styling of reusable React button components.',
      },
      metadata: {
        author: 'Jane Doe',
        image: 'https://example.com/a.png',
        favicon: 'https://example.com/i.ico',
      },
      request_id: 'req1',
      isPartial: true,
    })
    expect(result.author?.name).toBe('Jane Doe')
    expect(result.imageUrls).toStrictEqual(['https://example.com/a.png'])
    expect(result.iconUrl).toContain('i.ico')
    expect(result.requestId).toBe('req1')
    expect(result.partial).toBe(true)
    expect(result).not.toHaveProperty('imageCredits')
  })
  it.each([MAX_MARKDOWN_LENGTH - 1, MAX_MARKDOWN_LENGTH])(
    'conserve intégralement un contenu de %i caractères',
    (length) => {
      const markdown = 'a'.repeat(length)
      const result = extractResult({
        url: 'https://example.com/article',
        markdown: { success: true, data: markdown },
      })
      expect(result.markdown).toBe(markdown)
      expect(result.truncated).toBeUndefined()
    }
  )
  it('tronque un article long à la dernière ligne proche sans perdre ses métadonnées', () => {
    const prefix = 'a'.repeat(MAX_MARKDOWN_LENGTH - 100)
    const result = extractResult({
      url: 'https://example.com/article',
      markdown: { success: true, data: `${prefix}\n${'b'.repeat(1000)}` },
      metadata: {
        author: 'Jane Doe',
        image: 'https://example.com/image.png',
        favicon: 'https://example.com/icon.png',
      },
      request_id: 'long-page',
      isPartial: false,
    })
    expect(result.markdown).toBe(prefix)
    expect(result.truncated).toBe(true)
    expect(result.partial).toBe(false)
    expect(result.author?.name).toBe('Jane Doe')
    expect(result.imageUrls).toStrictEqual(['https://example.com/image.png'])
    expect(result.iconUrl).toBe('https://example.com/icon.png')
    expect(result.requestId).toBe('long-page')
  })
  it('borne aussi un contenu sans saut de ligne et ne coupe pas un emoji', () => {
    const prefix = 'a'.repeat(MAX_MARKDOWN_LENGTH - 1)
    const result = extractResult({
      url: 'https://example.com/article',
      markdown: { success: true, data: `${prefix}🚀suite` },
    })
    expect(result.markdown).toBe(prefix)
    expect(result.truncated).toBe(true)
  })
  it('contrôle les erreurs de sortie même après HTTP 200', () => {
    expect(() =>
      extractResult({ markdown: { success: false, error_code: 'NOT_FOUND' } })
    ).toThrow('NOT_FOUND')
    expect(() =>
      extractResult({
        markdown: { success: false, error_code: 'REQUEST_TIMEOUT' },
      })
    ).toThrow(expect.objectContaining({ retryable: true, timeout: true }))
  })
  it('ne déduit une source fournie que depuis une indication explicite', () => {
    expect(explicitSource('Article React', cats)).toBeUndefined()
    expect(explicitSource('source: JavaScript Weekly', cats)).toBe(
      'javascript-weekly'
    )
    expect(explicitSource('source: aucune', cats)).toBeNull()
  })
})
describe('politique durable de réessai', () => {
  it('borne à trois essais, désactive les reprises de step et respecte Retry-After', async () => {
    const step = steps()
    const calls: number[] = []
    await expect(
      retry(
        step,
        'read',
        async (attempt) => {
          calls.push(attempt)
          throw new RemoteError('rate limited', true, false, 40_000)
        },
        () => 0.5
      )
    ).rejects.toThrow()
    expect(calls).toStrictEqual([0, 1, 2])
    expect(step.sleep).toHaveBeenNthCalledWith(
      1,
      'read-backoff-0',
      40_000,
      expect.objectContaining({ attempt: 1, maxAttempts: 3 })
    )
    expect(step.sleep).toHaveBeenCalledTimes(2)
    expect(step.do).toHaveBeenCalledWith(
      'read-0',
      expect.objectContaining({ retries: { limit: 0, delay: '1 second' } }),
      expect.any(Function)
    )
  })
  it('ne réessaie pas une erreur permanente et augmente le délai après timeout', async () => {
    const step = steps()
    let calls = 0
    await expect(
      retry(step, 'fatal', async () => {
        calls++
        throw new RemoteError('404', false)
      })
    ).rejects.toThrow('404')
    expect(calls).toBe(1)
    const seen: boolean[] = []
    expect(
      await retry(step, 'timeout', async (attempt, timedOut) => {
        seen.push(timedOut)

        if (!attempt) {
          throw new RemoteError('timeout', true, true)
        }

        return 'ok'
      })
    ).toBe('ok')
    expect(seen).toStrictEqual([false, true])
    expect(retryAfter(new Headers({ 'Retry-After': '15' }))).toBe(15000)
  })
})
describe('actions attachées à une proposition', () => {
  it('rejette une ancienne confirmation et autorise la publication sans source', async () => {
    const item = fixture()
    expect(
      await applyAction(env, steps(), 'a', item, cats, {
        kind: 'approve',
        revision: 0,
      })
    ).toContain('plus active')
    expect(item.state.approvedRevision).toBeUndefined()
    item.state.sourceUid = undefined
    item.status = 'source'
    await applyAction(env, steps(), 'b', item, cats, {
      kind: 'approve',
      revision: 1,
    })
    expect(item.state.approvedRevision).toBe(1)
    expect(item.state.sourceUid).toBeNull()
  })
  it('invalide l’accord lors d’une correction et conserve tous les éléments pour le LLM', async () => {
    const item = fixture()
    item.state.approvedRevision = 1
    await applyAction(env, steps(), 'a', item, cats, {
      kind: 'revise',
      revision: 1,
      text: 'Insiste sur les variantes.',
    })
    expect(item.state.revision).toBe(2)
    expect(item.state.approvedRevision).toBeUndefined()
    expect(item.state.needsRevision).toBe(true)
    expect(item.state.instructions).toStrictEqual([
      'Insiste sur les variantes.',
    ])
    expect(item.state.draft).toStrictEqual(draft)
  })
  it('confirme explicitement aucune source et ne peut annuler une migration commencée', async () => {
    const item = fixture()
    item.status = 'source'
    item.state.sourceUid = undefined
    await applyAction(env, steps(), 'a', item, cats, {
      kind: 'source',
      revision: 1,
      value: 'none',
    })
    expect(item.state.sourceUid).toBeNull()
    item.state.publication = { value: 'writing', request: 'none' }
    expect(
      await applyAction(env, steps(), 'b', item, cats, {
        kind: 'cancel',
        revision: 2,
      })
    ).toContain('réconciliation')
    expect(item.status).not.toBe('cancelled')
  })
})

it('un choix d’image invalide l’accord et conserve la source choisie', async () => {
  const item = fixture()
  item.state.sourceUid = 'javascript-weekly'
  item.state.approvedRevision = 1
  item.state.extractionKey = 'extractions/image-choice'
  await env.BUCKET.put(
    item.state.extractionKey,
    JSON.stringify({
      imageUrls: ['https://example.com/one.png', 'https://example.com/two.png'],
    })
  )
  await applyAction(env, steps(), 'image-choice', item, cats, {
    kind: 'image',
    revision: 1,
    value: '1',
  })
  expect(item.state.imageChoice).toBe('https://example.com/two.png')
  expect(item.state.imagePending).toBe(true)
  expect(item.state.needsRevision).toBe(true)
  expect(item.state.approvedRevision).toBeUndefined()
  expect(item.state.revision).toBe(2)
  expect(item.state.sourceUid).toBe('javascript-weekly')
})

it('une canonique déclarée peut retirer les paramètres du lien initial', () => {
  expect(
    canonicalFor(
      'https://example.com/article?lang=fr',
      'https://example.com/article'
    )
  ).toBe('https://example.com/article')
  expect(
    canonicalFor(
      'https://example.com/article?utm_source=news',
      'https://example.com/article'
    )
  ).toBe('https://example.com/article')
})

it('passe directement en relecture sans source, et conserve une source explicitement fournie', async () => {
  for (const note of [
    'https://example.com/article',
    'source: JavaScript Weekly',
  ]) {
    const item = fixture()
    item.state.sourceUid = undefined
    item.state.note = note
    item.state.extractionKey = 'test/source-optional.json'
    item.state.checked = [normalizeUrl(item.state.url)]
    await env.BUCKET.put(item.state.extractionKey, JSON.stringify(extraction))
    await advance(env, steps(), 'optional-source', item, cats)
    expect(item.status).toBe('review')
    expect(item.state.sourceUid).toBe(
      note.startsWith('source:') ? 'javascript-weekly' : null
    )
  }
})

it('autorise un à trois paragraphes et les micro-exemples inline, sans listes ni blocs', () => {
  const summary =
    'Des **états explicites** rendent la code review plus lisible.\n\nUne classe `data-[state=open]:opacity-100` illustre ce mécanisme.\n\nLe type `Array<T>` reste du code inline.'
  expect(
    assertDraft({ ...draft, fr: { ...draft.fr, summary } }, cats).fr.summary
  ).toBe(summary)
  const invalid = [
    'Un premier paragraphe suffisamment long.\n\n- Une liste dans le deuxième paragraphe.',
    'Un premier paragraphe suffisamment long.\n\n## Un titre ajouté après le texte',
    'Un premier paragraphe suffisamment long.\n\n```ts\nconst x = 1;\n```',
    'Un premier paragraphe suffisamment long.\nUn saut de ligne forcé.',
    'Un exemple de code inline `const x =\n1` sur deux lignes.',
    'Un premier paragraphe suffisamment long.\n\n<span>Du HTML ne doit pas être accepté.</span>',
    'Un premier paragraphe suffisamment long.\n\n![image](https://example.com/image.png)',
    'Premier paragraphe.\n\nDeuxième paragraphe.\n\nTroisième paragraphe.\n\nQuatrième paragraphe.',
  ]

  for (const value of invalid) {
    expect(() =>
      assertDraft({ ...draft, fr: { ...draft.fr, summary: value } }, cats)
    ).toThrow()
  }
})

it('requires a complete valid format ranking and rejects duplicates', () => {
  for (const ranking of [
    [],
    formats.map(() => ({ format: 'Article' as const, probability: 0.5 })),
    formats.map((format) => ({ format, probability: 2 })),
  ]) {
    expect(() =>
      assertDraft({ ...draft, formatRanking: ranking }, cats)
    ).toThrow()
  }

  expect(
    editorialSchema(cats).safeParse({ ...draft, formatRanking: [] }).success
  ).toBe(false)
})
