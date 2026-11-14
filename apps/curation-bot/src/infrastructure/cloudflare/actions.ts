import type { Action, Catalog, Item } from '@/domain/model'
import { applyAction as executeAction } from '@/features/curation/actions'
import {
  loadExtraction,
  stepConfig,
} from '@/infrastructure/cloudflare/curation'
import type { Env } from '@/infrastructure/cloudflare/env'
import type { Steps } from '@/infrastructure/cloudflare/retry'
import { collectMedia } from '@/infrastructure/editorial/extract'
import { Store } from '@/infrastructure/persistence/store'
import { typingSteps } from '@/telegram/client/typing'
import { rejectionText } from '@/telegram/presenters/rejections'

/** Assemble les lectures et effets durables d’une action, puis applique la décision pure et traduit son éventuel refus. */
export async function applyAction(
  env: Env,
  step: Steps,
  prefix: string,
  item: Item,
  cats: Catalog,
  action: Action
): Promise<string | undefined> {
  const store = new Store(env.DB)
  const result = await executeAction(
    {
      pendingWrite: (id) =>
        step.do(`${prefix}-pending-write`, stepConfig, () =>
          store.hasPendingWrite(id)
        ),
      loadExtraction: (current) =>
        step.do(`${prefix}-extraction`, stepConfig, () =>
          loadExtraction(env, current)
        ),
      retryMedia: async (current) => {
        const extraction = await step.do(
          `${prefix}-retry-extraction`,
          stepConfig,
          () => loadExtraction(env, current)
        )
        let selectedExtraction

        if (current.state.imageChoice) {
          selectedExtraction = {
            ...extraction,
            imageUrls: [current.state.imageChoice],
          }
        } else {
          selectedExtraction = extraction
        }

        return collectMedia(
          env,
          typingSteps(env, item.chat_id, step),
          `${item.id}/${prefix}-retry-media`,
          selectedExtraction,
          current.state.media
        )
      },
      rememberSource: (chatId, uid) =>
        step.do(`${prefix}-remember-source`, stepConfig, async () => {
          await store.putCache(
            `last-source:${chatId}`,
            { uid },
            8 * 60 * 60 * 1000
          )
          return undefined
        }),
    },
    item,
    cats,
    action
  )

  if (!result.accepted) {
    return rejectionText(result.reason, item)
  }

  item.state = result.item.state
  item.status = result.item.status
}
