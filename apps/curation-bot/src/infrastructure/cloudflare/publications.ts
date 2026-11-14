import type { Item } from '@/domain/model'
import type { Env } from '@/infrastructure/cloudflare/env'
import { beginRecovery } from '@/infrastructure/cloudflare/recovery'
import {
  errorFields,
  log,
  observe,
  withContext,
} from '@/infrastructure/observability/index'
import { PublicationRepository } from '@/infrastructure/persistence/publication'
import { Store } from '@/infrastructure/persistence/store'
import { verifyPublication } from '@/infrastructure/prismic/documents'
import { publicationNotice } from '@/telegram/presenters/progress'

// Keep ordinary propagation asynchronous, but stop presenting hours of missing
// documents as a normal publication delay. No write is retried by this checker.
/** Budget maximal de lectures de disponibilité avant de demander une intervention humaine. */
export const MAX_PUBLICATION_CHECKS = 5
/** Délai de base des vérifications de secours, en millisecondes ; le calendrier applique ensuite son attente initiale et ses paliers. */
export const PUBLICATION_FALLBACK_DELAY_MS = 60_000
const RECHECK_DELAYS_MS = [180_000, 600_000, 1800_000, 3600_000]

function nextCheck(attempts: number, createdAt = 0) {
  return (
    (createdAt || Date.now()) +
    RECHECK_DELAYS_MS[
      Math.min(Math.max(0, attempts - 1), RECHECK_DELAYS_MS.length - 1)
    ]
  )
}

/** État opérationnel d’un suivi encore susceptible d’être programmé. */
type CheckStatus = 'requesting' | 'accepted' | 'unknown' | 'attention'

/** Enregistre le suivi asynchrone sans réinitialiser un budget épuisé ni une confirmation acquise. */
export async function schedulePublicationCheck(
  env: Env,
  item: Item,
  status: CheckStatus
) {
  const now = Date.now()
  await new PublicationRepository(env.DB).scheduleCheck(
    item.id,
    status,
    now,
    now + PUBLICATION_FALLBACK_DELAY_MS
  )
}

// IDs are checkpointed before requesting publication. Persist the wake-up even
// while the workflow is active: the cron can consume it after the workflow parks.
// The master ref deduplicates deliveries without persisting secrets or payloads.
/** Avance les vérifications des fiches concernées sans assimiler la réception du webhook à une publication confirmée. */
export async function recordPublicationWebhook(
  env: Env,
  masterRef: string,
  documentIds: string[],
  releaseDeleted: boolean
): Promise<boolean> {
  const result = await new PublicationRepository(env.DB).recordWebhook(
    masterRef,
    Date.now(),
    masterRef,
    JSON.stringify(documentIds),
    releaseDeleted && documentIds.length === 0 ? 1 : 0,
    env.PRISMIC_REPOSITORY
  )
  return result.meta.changes > 0
}

// One pending release at most: this bounded pass performs no sleeps and no writes
// to Prismic. A lease makes overlapping cron invocations harmless.
/** Réserve les suivis échus, vérifie FR/EN puis notifie. Ne renvoie aucune écriture Prismic et traite séparément les échecs Telegram. */
export async function reconcilePublications(env: Env) {
  const now = Date.now()
  const store = new Store(env.DB)
  // Compatibility: accepted publications from older deployments must not retain
  // the repository lock while waiting for Content API propagation.
  await new PublicationRepository(env.DB).releaseAcceptedLocks()
  const intervention = await new PublicationRepository(env.DB).nextIntervention(
    env.TELEGRAM_CHAT_ID,
    now,
    now
  )

  if (intervention && (await beginRecovery(env, intervention.id, 'durable'))) {
    await new PublicationRepository(env.DB).markNotified(intervention.id)
  }

  const row = await new PublicationRepository(env.DB).nextCheck(now, now)

  if (row) {
    const claim = await new PublicationRepository(env.DB).claimCheck(
      now + 120_000,
      row.item_id,
      now,
      now,
      row.status
    )

    if (claim.meta.changes) {
      let checks = row.attempts

      try {
        let item = await store.get(row.item_id)

        if (row.status !== 'confirmed') {
          // Old deployments may already have exceeded the budget. Do not issue
          // hundreds more reads just because the state survived a deployment.
          if (checks >= MAX_PUBLICATION_CHECKS) {
            await new PublicationRepository(env.DB).requireAttention(item)
            log('publication.attention', { itemId: item.id, checks }, 'warn')
            await publicationNotice(env, item, 'attention')
            return
          }

          checks++
          const available = await withContext({ itemId: item.id }, () =>
            observe(
              'publication.verify',
              { checks, provider: 'prismic' },
              () => verifyPublication(env, item),
              { resultFields: (isAvailable) => ({ available: isAvailable }) }
            )
          )

          if (!available) {
            const needsAttention = checks >= MAX_PUBLICATION_CHECKS
            const nextCheckAt = nextCheck(checks, row.created_at)
            await new PublicationRepository(env.DB).deferMissingDocuments(
              needsAttention ? 'attention' : row.status,
              nextCheckAt,
              item
            )

            if (needsAttention) {
              if (row.status !== 'attention') {
                log(
                  'publication.attention',
                  {
                    itemId: item.id,
                    checks,
                    pendingMs: Math.max(0, Date.now() - row.created_at),
                  },
                  'warn'
                )
              }

              // Stop remote reads. The user can re-arm this check explicitly
              // after resolving the migration release; no write is replayed.
              await publicationNotice(env, item, 'attention')
            }

            const nextCheckFields = needsAttention
              ? {}
              : {
                  nextCheckAt: new Date(nextCheckAt).toISOString(),
                }

            log('publication.availability.pending', {
              itemId: item.id,
              checks,
              pendingMs: Math.max(0, Date.now() - row.created_at),
              ...nextCheckFields,
            })
          } else {
            const confirmed = await new PublicationRepository(
              env.DB
            ).confirmPublication(item, env.PRISMIC_REPOSITORY)

            if (!confirmed) {
              return
            }

            row.status = 'confirmed'
            log('publication.availability.confirmed', {
              itemId: item.id,
              checks,
              pendingMs: Math.max(0, Date.now() - row.created_at),
            })
          }
        }

        if (row.status === 'confirmed') {
          item = await store.get(row.item_id)
          await publicationNotice(env, item, true)
          await new PublicationRepository(env.DB).completeNotification(item.id)
        }
      } catch (error) {
        const fields = errorFields(error)
        const nextCheckAt = nextCheck(
          checks,
          row.status === 'confirmed' ? 0 : row.created_at
        )
        const needsAttention =
          row.status !== 'confirmed' && checks >= MAX_PUBLICATION_CHECKS
        await new PublicationRepository(env.DB).deferFailedCheck(
          needsAttention ? 'attention' : row.status,
          row.status === 'confirmed' ? 0 : 1,
          String(fields.reasonCode ?? fields.errorType ?? 'read_failed'),
          nextCheckAt,
          await store.get(row.item_id)
        )

        if (needsAttention) {
          log(
            'publication.attention',
            { itemId: row.item_id, checks, ...fields },
            'warn'
          )
          await publicationNotice(
            env,
            await store.get(row.item_id),
            'attention'
          )
        }

        const failureLogEvent =
          row.status === 'confirmed'
            ? ('publication.notification.failed' as const)
            : ('publication.availability.failed' as const)

        const nextCheckFields = needsAttention
          ? {}
          : { nextCheckAt: new Date(nextCheckAt).toISOString() }

        log(
          failureLogEvent,
          {
            itemId: row.item_id,
            checks,
            pendingMs: Math.max(0, Date.now() - row.created_at),
            ...nextCheckFields,
            ...fields,
          },
          'warn'
        )
      }
    }
  }

  // Wake only an already-approved selection waiting for the publication lock.
  // Human review is never auto-approved by cron.
  const waiting = await store.active(env.TELEGRAM_CHAT_ID)

  if (
    waiting?.status === 'waiting_publish_slot' &&
    waiting.state.approvedRevision === waiting.state.revision
  ) {
    const held = await new PublicationRepository(env.DB).lockOwner(
      env.PRISMIC_REPOSITORY
    )

    if (!held) {
      await store.addAction(
        -(waiting.update_id * 1000 + waiting.state.revision),
        waiting,
        {
          kind: 'resume',
          revision: waiting.state.revision,
        }
      )
    }
  }
}
