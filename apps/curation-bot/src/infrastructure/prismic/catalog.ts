import * as prismic from '@prismicio/client'
import type {
  AllDocumentTypes,
  DiscoverySourceDocument,
  TopicDocument,
} from 'cms-prismic/types'

import { BotError } from '@/domain/errors'
import { type Catalog, type Item } from '@/domain/model'
import { type TagProposal, validateTagProposals } from '@/domain/tags'
import { normalizeUrl } from '@/domain/urls'
import { type Env } from '@/infrastructure/cloudflare/env'
import { SelectionsRepository } from '@/infrastructure/persistence/selections'
import { Store } from '@/infrastructure/persistence/store'
import { journaledFetch } from '@/infrastructure/prismic/transport'

/** Crée le client de lecture Prismic avec le token optionnel et les délais du Worker. */
export function readClient(env: Env) {
  return prismic.createClient<AllDocumentTypes>(env.PRISMIC_REPOSITORY, {
    accessToken: env.PRISMIC_ACCESS_TOKEN?.length
      ? env.PRISMIC_ACCESS_TOKEN
      : undefined,
    fetchOptions: { cache: 'no-store' },
    fetch: journaledFetch(new Store(env.DB), 'read'),
  })
}

// Publication acceptance releases the queue before the Content API necessarily
// exposes the new documents. Keep journaled creations reserved across that gap.
/** Refuse une proposition de tag déjà réservée par une autre publication engagée. */
export async function assertUnreservedTagProposals(
  env: Env,
  item: Item,
  cats: Catalog
) {
  const proposals = item.state.draft?.newTags ?? []

  if (!proposals.length) {
    return
  }

  const { results } = await new SelectionsRepository(env.DB).reservedTags(
    item.id
  )
  const reserved = results.flatMap(
    (row) => JSON.parse(row.proposals) as TagProposal[]
  )

  try {
    validateTagProposals(proposals, [
      ...cats.topics,
      ...reserved.map((tag) => ({
        uid: tag.fr.uid,
        name: tag.fr.name,
        aliases: [
          tag.en.uid,
          tag.en.name,
          ...tag.fr.aliases,
          ...tag.en.aliases,
        ],
      })),
    ])
  } catch (error) {
    throw new BotError(
      `Une création de tag déjà enregistrée doit être réutilisée ou résolue avant publication : ${error instanceof Error ? error.message : 'conflit de catalogue'}`,
      'catalog_changed'
    )
  }
}

/** Charge les tags et sources du repository, avec un cache temporaire désactivable pour le contrôle précédant la migration. */
export async function catalog(env: Env, fresh = false): Promise<Catalog> {
  const store = new Store(env.DB)
  const key = `catalog:v2:${env.PRISMIC_REPOSITORY}`
  const cached = await store.cache<Catalog>(key)

  if (cached && !fresh) {
    return cached
  }

  const client = readClient(env)
  const [topics, sources] = await Promise.all([
    client.getAllByType('topic', { lang: '*' }),
    client.getAllByType('discovery_source', { lang: 'fr-be' }),
  ])
  const map = (doc: TopicDocument | DiscoverySourceDocument) => {
    const documentUrl =
      'url' in doc.data && 'url' in doc.data.url && doc.data.url.url
        ? { url: doc.data.url.url }
        : {}

    return {
      id: doc.id,
      uid: doc.uid,
      name: String(doc.data.name ?? doc.uid),
      ...documentUrl,
    }
  }

  const value = {
    topics: topics
      .filter((doc) => doc.lang === 'fr-be')
      .map((doc) => {
        const enId = doc.alternate_languages.find(
          (item) => item.lang === 'en-us'
        )?.id
        const english = topics.find((item) => item.id === enId)
        return {
          ...map(doc),
          englishName: english?.data.name ?? undefined,
          description: doc.data.description ?? undefined,
          category: doc.data.category ?? undefined,
          highlighted: doc.data.highlighted ?? false,
          status: doc.data.status ?? 'active',
          aliases: [
            ...new Set(
              [
                ...(doc.data.aliases ?? []).map((item) => item.alias),
                ...(english?.data.aliases ?? []).map((item) => item.alias),
                english?.data.name,
              ].filter(
                (alias): alias is string =>
                  Boolean(alias) &&
                  alias?.trim().toLowerCase() !==
                    doc.data.name?.trim().toLowerCase()
              )
            ),
          ],
        }
      }),
    sources: sources.map(map),
  }

  if (!value.sources.length) {
    throw new BotError(
      'Catalogue Prismic vide ou inaccessible.',
      'catalog_empty'
    )
  }

  await store.putCache(key, value, 3_600_000)
  return value
}

/** Recherche les liens publiés correspondant à l’URL normalisée, dans toutes les langues. */
export async function publishedDuplicates(
  env: Env,
  url: string
): Promise<Array<{ title: string; url?: string }>> {
  const docs = await readClient(env).getAllByType('curated_link', {
    lang: '*',
    fetch: ['curated_link.url', 'curated_link.title'],
  })
  const found = new Map<string, { title: string; url?: string }>()

  for (const doc of docs) {
    try {
      if (
        normalizeUrl(('url' in doc.data.url ? doc.data.url.url : '') ?? '') !==
        normalizeUrl(url)
      ) {
        continue
      }

      const group = [
        doc.id,
        ...doc.alternate_languages.map((d) => d.id),
      ].sort()[0]
      let french

      if (doc.lang === 'fr-be') {
        french = doc
      } else {
        french = docs.find(
          (candidate) =>
            candidate.lang === 'fr-be' &&
            doc.alternate_languages.some(
              (translation) => translation.id === candidate.id
            )
        )
      }

      const display = french ?? doc
      let publishedLink

      if (french?.uid) {
        publishedLink = {
          url: `https://sebastien.rigaux.be/veille/liens/${encodeURIComponent(french.uid)}`,
        }
      } else {
        publishedLink = {}
      }

      found.set(group, {
        title:
          prismic.asText(display.data.title) ||
          display.uid ||
          'Un lien déjà sélectionné',
        ...publishedLink,
      })
    } catch {
      /* An unrelated empty legacy URL does not match. */
    }
  }

  return [...found.values()]
}
