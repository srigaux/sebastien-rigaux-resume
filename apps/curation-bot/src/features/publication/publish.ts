import { assertDraft } from '@/domain/editorial'
import { BotError, MediaRejected } from '@/domain/errors'
import type { Catalog, Item, PublicationStage } from '@/domain/model'
import { pendingTagProposals } from '@/domain/tags'
import { webUrl } from '@/domain/urls'
import { moveCuration } from '@/features/curation/machine'
import { checkpoint } from '@/features/shared/checkpoint'
import { type Steps, stepConfig } from '@/features/shared/execution'

import {
  publicationAccepted,
  publicationStarted,
  setPublication,
} from './machine'
import type { PublicationServices } from './ports'

/** Orchestre verrou, checkpoint avant écriture, migration journalisée et demande de publication. La confirmation de disponibilité reste asynchrone. */
export async function publishSelection(
  services: PublicationServices,
  step: Steps,
  prefix: string,
  item: Item,
  cats: Catalog
) {
  const s = item.state

  if (!publicationStarted(s)) {
    assertDraft(s.draft!, cats)
    webUrl(s.url)

    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.selectedOn)) {
      throw new BotError('Date de sélection invalide.')
    }
  }

  if (
    !publicationStarted(s) &&
    (s.draft!.topics.some((uid) => !cats.topics.some((t) => t.uid === uid)) ||
      (s.sourceUid &&
        !cats.sources.some((source) => source.uid === s.sourceUid)))
  ) {
    throw new BotError(
      'Le catalogue Prismic a changé. Corrigez la fiche avant publication.',
      'catalog_changed'
    )
  }

  if (!services.publicationEnabled) {
    throw new BotError(
      'Publication désactivée : terminer la procédure d’activation dans le README.',
      'publication_disabled'
    )
  }

  if (s.media!.failures.length) {
    throw new BotError(
      'Confirmez l’omission des médias indisponibles avant publication.',
      'media_rejected'
    )
  }

  const locked = await step.do(`${prefix}-publication-lock`, stepConfig, () =>
    services.lock(item)
  )

  if (!locked) {
    moveCuration(item, 'WAIT')
    setPublication(s, 'WAIT')
    services.log('publication.slot.waiting', {
      itemId: item.id,
      status: item.status,
    })
    return
  }

  if (!publicationStarted(s) && !s.publishedIds) {
    try {
      cats = await step.do(`${prefix}-publication-preflight`, stepConfig, () =>
        services.freshCatalog(item)
      )
      assertDraft(s.draft!, cats)

      if (pendingTagProposals(s.draft!, s.acceptedTagProposals)) {
        throw new BotError('Validez les nouveaux tags avant publication.')
      }
    } catch (error) {
      await step.do(`${prefix}-unlock-invalid`, stepConfig, async () => {
        await services.unlock(item)
        return true
      })
      throw error
    }
  }

  s.references ??= {
    topics: Object.fromEntries(cats.topics.map((t) => [t.uid, t.id])),
    sourceId: cats.sources.find((source) => source.uid === s.sourceUid)?.id,
  }
  const publicationProgress = (stage: PublicationStage, detail?: string) =>
    services.publicationNotice(item, stage, detail)

  if (s.publication.value === 'idle' || s.publication.value === 'waiting') {
    setPublication(s, 'START')
  }

  moveCuration(item, 'START')
  // Ce checkpoint précède toute écriture : après une panne, la reprise sait
  // qu’une annulation simple pourrait laisser des documents déjà créés.
  await checkpoint(services, step, `${prefix}-checkpoint-publishing`, item)
  await step.do(`${prefix}-publication-notice`, stepConfig, async () => {
    await services.publicationNotice(item)
    return true
  })

  if (!s.publishedIds) {
    try {
      const result = await services.retry(step, `${prefix}-migrate`, () =>
        services.migrate(item, cats, publicationProgress)
      )
      s.publishedIds = result.ids
      s.tagDocumentIds = result.tagIds
      s.mediaIds = result.mediaIds
    } catch (error) {
      const documentWrites = await step.do(
        `${prefix}-document-writes`,
        stepConfig,
        () => services.documentWrites(item)
      )

      if (error instanceof MediaRejected && !documentWrites) {
        setPublication(s, 'MEDIA_REJECTED')
        s.approvedRevision = undefined
        s.revision++
        const affected = (['image', 'icon'] as const).filter(
          (kind) => s.media?.[kind]?.filename === error.filename
        )

        for (const kind of affected) {
          const media = s.media![kind]!
          s.media!.failures.push({
            kind,
            url: media.url,
            reason: error.message,
          })
          delete s.media![kind]
        }

        await step.do(`${prefix}-release-media-lock`, stepConfig, async () => {
          await services.unlock(item)
          return true
        })
      }

      throw error
    }

    await checkpoint(services, step, `${prefix}-checkpoint-ids`, item)
  }

  const uncertainPublish = await step.do(
    `${prefix}-pending-publish-before`,
    stepConfig,
    () => services.pendingPublicationWrite(item)
  )

  if (!publicationAccepted(s) && !uncertainPublish) {
    await step.do(
      `${prefix}-register-publication-check`,
      stepConfig,
      async () => {
        await services.schedulePublicationCheck(item, 'requesting')
        return true
      }
    )

    try {
      await services.retry(step, `${prefix}-publish`, async () => {
        await publicationProgress('publish')
        return services.publish(item)
      })
      setPublication(s, 'ACCEPT')
    } catch (error) {
      const pending = await step.do(
        `${prefix}-pending-publish-after`,
        stepConfig,
        () => services.pendingPublicationWrite(item)
      )

      if (!pending) {
        await step.do(`${prefix}-check-attention`, stepConfig, () =>
          services.schedulePublicationCheck(item, 'attention')
        )
        throw error
      }

      setPublication(s, 'UNKNOWN')
    }
  } else if (uncertainPublish && !publicationAccepted(s)) {
    setPublication(s, 'UNKNOWN')
  }

  await step.do(`${prefix}-schedule-availability`, stepConfig, async () => {
    await services.schedulePublicationCheck(
      item,
      publicationAccepted(s) ? 'accepted' : 'unknown'
    )
    const publicationLogEvent = publicationAccepted(s)
      ? ('publication.request.accepted' as const)
      : ('publication.request.unknown' as const)

    services.log(
      publicationLogEvent,
      {
        itemId: item.id,
        provider: 'prismic',
        status: 'publication_pending',
      },
      publicationAccepted(s) ? 'info' : 'warn'
    )
    return true
  })
  moveCuration(item, 'PENDING')
  await checkpoint(services, step, `${prefix}-checkpoint-accepted`, item)
}
