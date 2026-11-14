import * as prismic from '@prismicio/client'

import { BotError } from '@/domain/errors'
import {
  type Catalog,
  type Item,
  type Media,
  type PublicationStage,
} from '@/domain/model'
import { pendingTagProposals } from '@/domain/tags'
import { slug } from '@/domain/urls'
import { type Env } from '@/infrastructure/cloudflare/env'
import { log } from '@/infrastructure/observability/index'
import { SelectionsRepository } from '@/infrastructure/persistence/selections'
import { Store } from '@/infrastructure/persistence/store'
import { readClient } from '@/infrastructure/prismic/catalog'
import {
  type DocumentRequest,
  journaledFetch,
} from '@/infrastructure/prismic/transport'

/** Construit le lot bilingue et ses relations sans appeler le réseau ; exige que les propositions de tags soient approuvées. */
export function buildMigration(
  item: Item,
  cats: Catalog,
  files: { image?: File; icon?: File }
) {
  const draft = item.state.draft!

  if (pendingTagProposals(draft, item.state.acceptedTagProposals)) {
    throw new BotError('Nouveaux tags non résolus : publication interrompue.')
  }

  const migration = prismic.createMigration<prismic.PrismicDocument>()
  const assets = new Map<string, ReturnType<typeof migration.createAsset>>()
  const register = (kind: 'image' | 'icon', file: File | undefined) => {
    const media = item.state.media?.[kind]

    if (!media || !file) {
      return undefined
    }

    let ref = assets.get(media.key)

    if (!ref) {
      ref = migration.createAsset(file, media.filename, {
        notes: `Curation ${item.id}; source: ${media.url}`,
      })
      assets.set(media.key, ref)
    }

    return ref
  }

  const image = register('image', files.image)
  const icon = register('icon', files.icon)
  const relation = (id: string) => ({ link_type: 'Document' as const, id })
  const createdTags = (draft.newTags ?? []).map((proposal) => {
    const data = (lang: 'fr' | 'en') => ({
      name: proposal[lang].name,
      description: proposal[lang].description,
      category: proposal.category,
      status: 'active',
      highlighted: false,
      legacy_page: false,
      aliases: proposal[lang].aliases.map((alias) => ({ alias })),
      related_tags: proposal.relatedUids.map((uid) => ({
        tag: relation(
          item.state.references?.topics[uid] ??
            cats.topics.find((tag) => tag.uid === uid)!.id
        ),
      })),
      seo_title: proposal[lang].seoTitle,
      seo_description: proposal[lang].seoDescription,
    })
    const fr = migration.createDocument(
      { type: 'topic', lang: 'fr-be', uid: proposal.fr.uid, data: data('fr') },
      proposal.fr.name
    )
    const en = migration.createDocument(
      { type: 'topic', lang: 'en-us', uid: proposal.en.uid, data: data('en') },
      proposal.en.name,
      { masterLanguageDocument: fr }
    )
    return { fr, en }
  })
  const sourceLanguageFields = draft.sourceLanguage
    ? { source_language: draft.sourceLanguage }
    : {}

  let discoverySourceFields

  if (item.state.sourceUid) {
    discoverySourceFields = {
      discovered_via: relation(
        item.state.references?.sourceId ??
          cats.sources.find((s) => s.uid === item.state.sourceUid)!.id
      ),
    }
  } else {
    discoverySourceFields = {}
  }

  const common = {
    url: { link_type: 'Web' as const, url: item.state.url },
    selected_on: item.state.selectedOn,
    format: draft.format,
    topics: [
      ...draft.topics.map((uid) => ({
        topic: relation(
          item.state.references?.topics[uid] ??
            cats.topics.find((t) => t.uid === uid)!.id
        ),
      })),
      ...createdTags.map((tag) => ({ topic: tag.fr })),
    ],
    ...sourceLanguageFields,
    ...(draft.publishedOn ? { published_on: draft.publishedOn } : {}),
    ...(draft.credit ? { credit: draft.credit } : {}),
    ...discoverySourceFields,
    ...(image ? { image } : {}),
    ...(icon ? { site_icon: icon } : {}),
  }
  const doc = (lang: 'fr' | 'en') => ({
    type: 'curated_link' as const,
    lang: lang === 'fr' ? 'fr-be' : 'en-us',
    uid: slug(draft[lang].title, lang),
    data: {
      ...common,
      title: [
        { type: 'heading1' as const, text: draft[lang].title, spans: [] },
      ],
      summary: [
        { type: 'paragraph' as const, text: draft[lang].summary, spans: [] },
      ],
    },
  })
  const french = migration.createDocument(doc('fr'), draft.fr.title)
  const english = migration.createDocument(doc('en'), draft.en.title, {
    masterLanguageDocument: french,
  })
  return { migration, french, english, image, icon, createdTags }
}

/** Relit un média dans R2 et prépare son fichier d’envoi ; distingue une omission d’un objet attendu mais manquant. */
export async function mediaFile(env: Env, media?: Media) {
  if (!media) {
    return undefined
  }

  const obj = await env.BUCKET.get(media.key)

  if (!obj) {
    throw new BotError('Fichier média manquant dans R2.', 'media_missing')
  }

  return new File([await obj.arrayBuffer()], media.filename, {
    type: media.mime,
  })
}

/** Crée ou met à jour les médias, tags et documents FR/EN avec un journal de chaque écriture. */
export async function migrate(
  env: Env,
  item: Item,
  cats: Catalog,
  onProgress?: (stage: PublicationStage) => Promise<void>
) {
  const store = new Store(env.DB)
  const transport = journaledFetch(store, item.id, fetch, item.state.draft)!
  const documentLanguages = new Map<string, 'fr' | 'en'>()

  const client = prismic.createWriteClient<prismic.PrismicDocument>(
    env.PRISMIC_REPOSITORY,
    {
      writeToken: env.PRISMIC_WRITE_TOKEN,
      accessToken: env.PRISMIC_ACCESS_TOKEN?.length
        ? env.PRISMIC_ACCESS_TOKEN
        : undefined,
      fetch: async (url, init) => {
        let stage: PublicationStage | undefined

        if (init?.method === 'POST' && String(url).includes('/assets')) {
          const file =
            init.body instanceof FormData ? init.body.get('file') : undefined

          if (
            file instanceof File &&
            file.name === item.state.media?.image?.filename
          ) {
            stage = 'image' as const
          } else if (
            file instanceof File &&
            file.name === item.state.media?.icon?.filename
          ) {
            stage = 'icon' as const
          } else {
            stage = 'media' as const
          }
        } else if (
          /\/documents(?:\/[^/]+)?$/.test(String(url)) &&
          typeof init?.body === 'string'
        ) {
          let language

          if (init.method === 'PUT') {
            language = documentLanguages.get(
              new URL(String(url)).pathname.split('/').pop()!
            )
          } else if (
            (JSON.parse(init.body) as DocumentRequest).lang === 'en-us'
          ) {
            language = 'en'
          } else {
            language = 'fr'
          }

          if (init.method === 'POST') {
            stage = language === 'fr' ? 'create-fr' : 'create-en'
          }

          if (init.method === 'PUT') {
            stage = language === 'fr' ? 'write-fr' : 'write-en'
          }
        }

        if (stage && onProgress) {
          await onProgress(stage)
        }

        const response = await transport(url, init)

        if (
          init?.method === 'POST' &&
          String(url).endsWith('/documents') &&
          response.ok &&
          typeof init.body === 'string'
        ) {
          const created = (await response.clone().json()) as { id: string }
          const documentRequest = JSON.parse(init.body) as DocumentRequest

          documentLanguages.set(
            created.id,
            documentRequest.lang === 'en-us' ? 'en' : 'fr'
          )
        }

        return response
      },
    }
  )
  const files = {
    image: await mediaFile(env, item.state.media?.image),
    icon: await mediaFile(env, item.state.media?.icon),
  }
  const { migration, french, english, image, icon, createdTags } =
    buildMigration(item, cats, files)
  await client.migrate(migration)
  const ids = [french.document.id!, english.document.id!]

  if (ids.some((id) => !id) || new Set(ids).size !== 2) {
    throw new BotError('Migration incomplète.', 'migration_incomplete')
  }

  if (
    (item.state.media?.image && !image?.asset?.id) ||
    (item.state.media?.icon && !icon?.asset?.id)
  ) {
    throw new BotError(
      'Import des médias incomplet : publication interrompue.',
      'migration_incomplete'
    )
  }

  const tagIds = createdTags.flatMap((tag) => [
    tag.fr.document.id!,
    tag.en.document.id!,
  ])

  if (tagIds.some((id) => !id) || new Set(tagIds).size !== tagIds.length) {
    throw new BotError('Création des tags incomplète.', 'migration_incomplete')
  }

  return {
    ids,
    tagIds,
    mediaIds: { image: image?.asset?.id, icon: icon?.asset?.id },
  }
}

/** Envoie la demande de publication de la release ; une acceptation HTTP ne confirme pas la visibilité des documents. */
export async function publish(env: Env, item: Item) {
  if (env.PUBLISH_ENABLED !== 'true') {
    throw new BotError(
      'Publication désactivée : terminer la procédure d’activation de la release de migration réservée au bot.',
      'publication_disabled'
    )
  }

  const client = prismic.createWriteClient<prismic.PrismicDocument>(
    env.PRISMIC_REPOSITORY,
    {
      writeToken: env.PRISMIC_WRITE_TOKEN,
      fetch: journaledFetch(new Store(env.DB), item.id),
    }
  )
  const result = await client.publishMigrationRelease()
  await new SelectionsRepository(env.DB).deleteCache(
    `catalog:v2:${env.PRISMIC_REPOSITORY}`
  )

  if (result.totalItems !== 2 + (item.state.tagDocumentIds?.length ?? 0)) {
    log(
      'publication.count.unexpected',
      { itemId: item.id, totalItems: result.totalItems },
      'warn'
    )
  }
}

// Availability only: payloads were validated locally and SDK writes acknowledged.
// Network/auth/rate-limit errors must remain distinguishable from absent pages.
/** Vérifie que les identifiants attendus sont lisibles dans Prismic, sans comparer le texte éditorial ni attester le déploiement du site. */
export async function verifyPublication(
  env: Env,
  item: Item
): Promise<boolean> {
  const ids = item.state.publishedIds

  if (ids?.length !== 2 || new Set(ids).size !== 2) {
    return false
  }

  const tagIds = item.state.tagDocumentIds ?? []
  const expectedTagCount = (item.state.draft?.newTags?.length ?? 0) * 2

  if (
    tagIds.length !== expectedTagCount ||
    new Set(tagIds).size !== tagIds.length
  ) {
    return false
  }

  const { results } = await readClient(env).getByIDs([...ids, ...tagIds], {
    lang: '*',
    pageSize: 2 + tagIds.length,
    fetch: ['curated_link.url'],
  })
  const verified =
    tagIds.every((id, index) =>
      results.some(
        (doc) =>
          doc.id === id &&
          doc.type === 'topic' &&
          doc.lang === (index % 2 === 0 ? 'fr-be' : 'en-us')
      )
    ) &&
    ids.every((id, index) =>
      results.some(
        (doc) => doc.id === id && doc.lang === (index === 0 ? 'fr-be' : 'en-us')
      )
    )

  if (verified && tagIds.length) {
    // A new generation may have cached the old catalogue between acceptance and
    // Content API visibility. Refresh again once the new tags are readable.
    await new SelectionsRepository(env.DB).deleteCache(
      `catalog:v2:${env.PRISMIC_REPOSITORY}`
    )
  }

  return verified
}
