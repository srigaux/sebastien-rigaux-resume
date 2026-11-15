import type { Item } from '@/domain/model'
import type { Store } from '@/infrastructure/persistence/store'

import { readReceiptKey } from './receipts'

/** Lie un nouveau message au suivi, ou au message source si le suivi n’existe pas encore. */
export async function conversationReply(store: Store, item: Item) {
  const receipt =
    (await readReceiptKey(store, `telegram:publication-followup:${item.id}`)) ??
    (await readReceiptKey(store, `telegram:followup:${item.id}`))
  const parent =
    receipt?.messageId ?? (await store.telegramLinks.get(item.id)).origin

  if (!parent) {
    return {}
  }

  return {
    reply_parameters: { message_id: parent, allow_sending_without_reply: true },
  }
}
