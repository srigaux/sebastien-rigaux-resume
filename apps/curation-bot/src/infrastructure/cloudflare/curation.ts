import { BotError } from '@/domain/errors'
import type { Catalog, Extraction, Item } from '@/domain/model'
import type { CurationServices } from '@/features/curation/ports'
import { advance as executeAdvance } from '@/features/curation/prepare'
import { schedulePublicationCheck } from '@/infrastructure/cloudflare/publications'
import { collectMedia, scrape } from '@/infrastructure/editorial/extract'
import { generateEditorialDraft } from '@/infrastructure/editorial/generate'
import { resolveTags } from '@/infrastructure/editorial/tag-editor'
import { log } from '@/infrastructure/observability/index'
import { Store } from '@/infrastructure/persistence/store'
import {
  assertUnreservedTagProposals,
  catalog,
  publishedDuplicates,
} from '@/infrastructure/prismic/catalog'
import { migrate, publish } from '@/infrastructure/prismic/documents'
import { typingSteps, withTyping } from '@/telegram/client/typing'
import {
  analysisNotice,
  publicationNotice,
} from '@/telegram/presenters/progress'

import type { Env } from './env'
import { type Steps, retry } from './retry'

/** Expose la politique commune d’étape durable aux adaptateurs Cloudflare. */
export { stepConfig } from '@/features/shared/execution'
/** Relit dans R2 l’extraction déjà acquise, sans relancer la lecture distante. */
export async function loadExtraction(
  env: Env,
  item: Item
): Promise<Extraction> {
  const object = await env.BUCKET.get(item.state.extractionKey!)

  if (!object) {
    throw new BotError('Extraction enregistrée introuvable.')
  }

  return object.json<Extraction>()
}

/** Assemble les ports de curation avec D1, R2, les services éditoriaux, Prismic et Telegram. */
export function curationServices(env: Env): CurationServices {
  const store = new Store(env.DB)
  return {
    publicationEnabled: env.PUBLISH_ENABLED === 'true',
    retry,
    log,
    save: (item) => store.save(item),
    duplicates: async (item, url) => [
      ...(await publishedDuplicates(env, url)),
      ...(await store.duplicates(item, url)),
    ],
    scrape: (step, name, url) =>
      scrape(env, typingSteps(env, env.TELEGRAM_CHAT_ID, step), name, url),
    storeExtraction: async (key, extraction) => {
      await env.BUCKET.put(key, JSON.stringify(extraction), {
        httpMetadata: { contentType: 'application/json' },
      })
    },
    loadExtraction: (item) => loadExtraction(env, item),
    collectMedia: (step, prefix, extraction, previous) =>
      collectMedia(
        env,
        typingSteps(env, env.TELEGRAM_CHAT_ID, step),
        prefix,
        extraction,
        previous
      ),
    generate: (item, extraction, cats) =>
      withTyping(env, item.chat_id, () =>
        generateEditorialDraft(env, item, extraction, cats)
      ),
    resolveTags: (item, concepts, cats, material) =>
      withTyping(env, item.chat_id, () =>
        resolveTags(env, item, concepts, cats, material)
      ),
    analysisNotice: (item, stage) => analysisNotice(env, item, stage),
    publicationNotice: (item, stage, detail) =>
      publicationNotice(env, item, stage, detail),
    lock: (item) => store.tryLock(env.PRISMIC_REPOSITORY, item.id),
    unlock: (item) => store.unlock(env.PRISMIC_REPOSITORY, item.id),
    freshCatalog: async (item) => {
      const cats = await catalog(env, true)
      await assertUnreservedTagProposals(env, item, cats)
      return cats
    },
    migrate: (item, cats, progress) => migrate(env, item, cats, progress),
    publish: (item) => publish(env, item),
    documentWrites: async (item) =>
      Boolean(await store.journal.documentWrites(item.id)),
    pendingPublicationWrite: async (item) =>
      Boolean(await store.journal.pendingPublicationWrite(item.id)),
    schedulePublicationCheck: (item, status) =>
      schedulePublicationCheck(env, item, status),
  }
}

/** Exécute le cas d’usage de préparation avec les adaptateurs correspondant à cet environnement. */
export function advance(
  env: Env,
  step: Steps,
  prefix: string,
  item: Item,
  cats: Catalog
) {
  return executeAdvance(curationServices(env), step, prefix, item, cats)
}
