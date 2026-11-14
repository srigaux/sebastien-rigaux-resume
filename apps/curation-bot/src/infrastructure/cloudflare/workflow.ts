import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers'

import { errorText } from '@/domain/errors'
import type { Item } from '@/domain/model'
import { moveCuration } from '@/features/curation/machine'
import {
  publicationAccepted,
  publicationStarted,
} from '@/features/publication/machine'
import { applyAction } from '@/infrastructure/cloudflare/actions'
import { advance, stepConfig } from '@/infrastructure/cloudflare/curation'
import { dispatchQueue } from '@/infrastructure/cloudflare/dispatch'
import type { Env } from '@/infrastructure/cloudflare/env'
import { type Steps, retry } from '@/infrastructure/cloudflare/retry'
import { captureDiagnostic } from '@/infrastructure/observability/diagnostic'
import {
  errorFields,
  log,
  observedSteps,
  withContext,
} from '@/infrastructure/observability/index'
import { Store } from '@/infrastructure/persistence/store'
import { catalog } from '@/infrastructure/prismic/catalog'
import {
  clearItemButtons,
  sendActionNotice,
  sendText,
} from '@/telegram/client/messages'
import { present } from '@/telegram/presenters/delivery'
import {
  analysisNotice,
  publicationNotice,
  retryWaitNotice,
} from '@/telegram/presenters/progress'

/** Orchestrateur durable des sélections. Possède la fiche active et exécute les effets sous checkpoints déterministes. */
export class CurationWorkflow extends WorkflowEntrypoint<
  Env,
  { id: string; generation: number }
> {
  /** Établit la corrélation des logs puis exécute la génération demandée par le binding Workflow. */
  async run(
    event: WorkflowEvent<{ id: string; generation: number }>,
    nativeStep: WorkflowStep
  ) {
    return withContext(
      {
        itemId: event.payload.id,
        generation: event.payload.generation,
        workflowId: `${event.payload.id}-g${event.payload.generation}`,
        traceId: `${event.payload.id}-g${event.payload.generation}`,
      },
      () => this.execute(event, nativeStep)
    )
  }

  /** Consomme les actions et fait progresser la fiche tant que cette génération possède le créneau. Les réponses humaines sont attendues durablement. */
  private async execute(
    event: WorkflowEvent<{ id: string; generation: number }>,
    nativeStep: WorkflowStep
  ) {
    const observed = observedSteps(nativeStep as unknown as Steps)
    const store = new Store(this.env.DB)
    const step: Steps = {
      do: (name, config, callback) => observed.do(name, config, callback),
      sleep: async (name, duration, diagnostic) => {
        const notify = duration >= 30_000 && name.includes('-backoff-')
        const notice = async (delay?: number) => {
          try {
            await retryWaitNotice(
              this.env,
              await store.get(event.payload.id),
              name,
              delay,
              diagnostic
            )
          } catch (error) {
            log('telegram.retry_notice.failed', errorFields(error), 'warn')
          }

          return true
        }

        if (notify) {
          await observed.do(`${name}-notify-wait`, stepConfig, () =>
            notice(duration)
          )
        }

        await observed.sleep(name, duration)

        if (notify) {
          await observed.do(`${name}-notify-resumed`, stepConfig, () =>
            notice()
          )
        }
      },
    }

    for (let cycle = 0; cycle < 30; cycle++) {
      const prefix = `g${event.payload.generation}-c${cycle}`
      const item = await step.do(`${prefix}-load`, stepConfig, () =>
        store.get(event.payload.id)
      )

      if (!item.active || item.generation !== event.payload.generation) {
        return
      }

      // Une reprise peut retrouver la transition finale déjà persistée alors
      // que la notification ou la libération du créneau reste à effectuer.
      if (['done', 'cancelled'].includes(item.status)) {
        await this.finish(step, prefix, item, store)
        return
      }

      // Cancellation has priority over extraction/media backoffs and generation.
      // Publication remains protected by the checkpoint written before any SDK write.
      let cancellation

      if (!publicationStarted(item.state)) {
        cancellation = await step.do(
          `${prefix}-cancel-before-work`,
          stepConfig,
          () => store.pendingCancellation(item).then((value) => value ?? null)
        )
      } else {
        cancellation = null
      }

      if (cancellation) {
        moveCuration(item, 'CANCELLED')
        delete item.state.error
        await this.finish(step, prefix, item, store)
        return
      }

      let cats = { topics: [], sources: [] } as Awaited<
        ReturnType<typeof catalog>
      >

      try {
        if (
          item.status === 'queued' &&
          !item.state.draft &&
          !item.state.choices?.length
        ) {
          await step.do(`${prefix}-analysis-catalog`, stepConfig, async () => {
            await analysisNotice(this.env, item, 'catalog')
            return true
          })
        }

        if (
          item.status === 'queued' &&
          item.state.approvedRevision === item.state.revision
        ) {
          // Cette génération démarre avec son propre budget de sous-requêtes.
          // Le retour visuel précède le catalogue frais et toute écriture Prismic.
          await step.do(
            `${prefix}-prepare-publication`,
            stepConfig,
            async () => {
              await publicationNotice(this.env, item)
              await clearItemButtons(this.env, item)
              return true
            }
          )
        }

        cats = await retry(step, `${prefix}-catalog`, () => catalog(this.env))
        await advance(this.env, step, prefix, item, cats)
      } catch (error) {
        moveCuration(item, 'FAILED')
        item.state.error = errorText(error)
        item.state.diagnostic = captureDiagnostic(error, prefix)

        await step.do(
          `${prefix}-notify-advance-failed`,
          stepConfig,
          async () => {
            if (publicationStarted(item.state)) {
              await publicationNotice(this.env, item, 'paused')
            } else {
              await analysisNotice(this.env, item, 'paused')
            }

            return true
          }
        )

        log(
          'workflow.failed',
          { phase: 'advance', ...errorFields(error) },
          'error'
        )
      }

      await step.do(`${prefix}-save`, stepConfig, async () => {
        await store.save(item)
        return true
      })

      if (
        item.status === 'done' ||
        item.status === 'cancelled' ||
        item.status === 'publication_pending'
      ) {
        await this.finish(step, prefix, item, store)
        return
      }

      const previewImageKey = await step.do(
        `${prefix}-present`,
        stepConfig,
        async () => {
          log('workflow.state', {
            status: item.status,
            revision: item.state.revision,
          })
          return present(this.env, item, cats, prefix)
        }
      )

      Object.assign(item.state, {
        previewImageKey: previewImageKey.previewImageKey ?? undefined,
        proposalMessageId: previewImageKey.proposalMessageId ?? undefined,
        sourceEditMessageId: previewImageKey.sourceEditMessageId ?? undefined,
      })
      await step.do(
        `${prefix}-checkpoint-presentation`,
        stepConfig,
        async () => {
          await store.save(item)
          return true
        }
      )

      if (
        item.status === 'waiting_publish_slot' ||
        (item.status === 'error' && publicationStarted(item.state))
      ) {
        // An approved draft waiting for the publisher must not monopolize the
        // single conversational slot. Claim it in a new generation once safe.
        await step.do(`${prefix}-park-publication`, stepConfig, async () => {
          await store.parkPublication(item)
          return true
        })
        await step.do(`${prefix}-prepare-next-item`, stepConfig, async () => {
          await dispatchQueue(this.env)
          return true
        })
        return
      }

      // D1 is the durable inbox. Events only wake the workflow; even if a wakeup
      // races with a deployment or is delivered twice, the action remains in D1.
      let pending = await step.do(`${prefix}-pending`, stepConfig, () =>
        store.nextAction(item.id).then((v) => v ?? null)
      )

      if (!pending) {
        log('workflow.waiting', {
          status: item.status,
          revision: item.state.revision,
        })
      }

      for (let wait = 0; !pending && wait < 30; wait++) {
        try {
          await nativeStep.waitForEvent(`${prefix}-wake-${wait}`, {
            type: 'input',
            timeout: '1 day',
          })
        } catch {
          /* A human wait expires without approval; check inbox and renew. */
        }

        pending = await step.do(`${prefix}-pending-${wait}`, stepConfig, () =>
          store.nextAction(item.id).then((v) => v ?? null)
        )
      }

      if (!pending) {
        await step.do(`${prefix}-rotate-idle`, stepConfig, async () => {
          await store.rotate(item)
          return true
        })
        return
      }

      let accepted = false
      const expectedRevision = item.state.revision

      try {
        log('workflow.action', {
          action: pending.action.kind,
          revision: item.state.revision,
        })
        const message = await applyAction(
          this.env,
          step,
          `${prefix}-action-${pending.id}`,
          item,
          cats,
          pending.action
        )
        accepted = message === undefined

        if (message) {
          await step.do(`${prefix}-action-notice`, stepConfig, async () => {
            await sendActionNotice(this.env, item, pending.action, message)
            return true
          })
        }
      } catch (error) {
        moveCuration(item, 'FAILED')
        item.state.error = errorText(error)
        item.state.diagnostic = captureDiagnostic(error, prefix)

        await step.do(
          `${prefix}-notify-action-failed`,
          stepConfig,
          async () => {
            if (publicationStarted(item.state)) {
              await publicationNotice(this.env, item, 'paused')
            }

            return true
          }
        )

        log(
          'workflow.failed',
          { phase: 'action', ...errorFields(error) },
          'error'
        )
      }

      const committed = await step.do(
        `${prefix}-commit-action`,
        stepConfig,
        async () => {
          // La consommation et l’état changent ensemble, uniquement si cette
          // génération possède encore la révision lue avant l’action.
          return store.selections.commitAction(
            item,
            pending.id,
            expectedRevision
          )
        }
      )

      if (!committed) {
        return
      }

      if (
        accepted &&
        (item.status as Item['status']) === 'queued' &&
        item.state.approvedRevision === item.state.revision &&
        !publicationStarted(item.state)
      ) {
        // Ne pas cumuler préparation, corrections et publication dans la même
        // invocation : les step.do ne réinitialisent pas le quota Cloudflare.
        await step.do(`${prefix}-handoff-publication`, stepConfig, async () => {
          await store.rotate(item)
          await dispatchQueue(this.env)
          return true
        })
        return
      }

      if (accepted) {
        await step.do(
          `${prefix}-clear-action-buttons`,
          stepConfig,
          async () => {
            await clearItemButtons(this.env, item)
            return true
          }
        )
      }

      if ((item.status as Item['status']) === 'cancelled') {
        await this.finish(step, prefix, item, store)
        return
      }
    }

    await nativeStep.do('continue-workflow', async () => {
      const item = await store.get(event.payload.id)
      await store.rotate(item)
      return true
    })
  }

  /** Persiste la fin ou le stationnement de la fiche, retire ses boutons puis permet au travail suivant de démarrer. */
  private async finish(step: Steps, prefix: string, item: Item, store: Store) {
    if (item.status === 'cancelled') {
      await step.do(`${prefix}-analysis-cancelled`, stepConfig, async () => {
        await analysisNotice(this.env, item, 'cancelled')
        return true
      })
    }

    await step.do(`${prefix}-clear-finished-buttons`, stepConfig, async () => {
      await clearItemButtons(this.env, item)
      return true
    })
    await step.do(`${prefix}-notify-finished`, stepConfig, async () => {
      log('workflow.finished', {
        status: item.status,
        elapsedMs: Math.max(0, Date.now() - Date.parse(item.created_at)),
        documentIds: item.state.publishedIds,
      })

      if (item.status === 'done') {
        await publicationNotice(this.env, item, true)
      } else if (item.status === 'publication_pending') {
        await publicationNotice(
          this.env,
          item,
          publicationAccepted(item.state) ? 'accepted' : 'unconfirmed'
        )
      } else {
        await sendText(
          this.env,
          '🗑️ C’est annulé ! On passe à la suite quand tu veux.'
        )
      }

      return true
    })
    await step.do(`${prefix}-release-item`, stepConfig, async () => {
      const publicationStatus = completionStatus(item.status)

      await store.finish(item, publicationStatus, this.env.PRISMIC_REPOSITORY)
      return true
    })
    await step.do(
      `${prefix}-start-next-item`,
      {
        ...stepConfig,
        retries: { limit: 2, delay: '1 second' },
      },
      async () => {
        await dispatchQueue(this.env)
        return true
      }
    )
  }
}

/** Projette le résultat du workflow dans les statuts de clôture autorisés. */
function completionStatus(status: Item['status']) {
  if (status === 'publication_pending') {
    return 'publication_pending' as const
  } else if (status === 'done') {
    return 'done' as const
  }

  return 'cancelled' as const
}
