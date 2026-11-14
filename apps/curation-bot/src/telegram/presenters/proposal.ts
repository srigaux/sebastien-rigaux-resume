import { type Api, InlineKeyboard } from 'grammy'

import { type Catalog, type Item } from '@/domain/model'
import { log } from '@/infrastructure/observability/index'
import type { Store } from '@/infrastructure/persistence/store'
import { isMissingMessage, isNotModified } from '@/telegram/client/errors'
import { remember } from '@/telegram/client/messages'
import {
  ensureReceipt,
  processingReceiptKey,
  readReceiptKey,
} from '@/telegram/client/receipts'
import { proposalMessage, tagProposalText } from '@/telegram/presenters/format'
import { keyboard } from '@/telegram/presenters/keyboards'

import { type MessagePart, chunks, message as payload } from './message'

/** Livre les détails des tags puis la proposition complète, découpée si nécessaire. Le dernier fragment porte seul le clavier de validation. */
export async function sendProposal(
  item: Item,
  cats: Catalog,
  api: Api,
  store: Store,
  content?: MessagePart,
  markup?: InlineKeyboard
) {
  const tagProposals: NonNullable<
    NonNullable<Item['state']['draft']>['newTags']
  > = content ? [] : (item.state.draft?.newTags ?? [])

  for (const [index, tag] of tagProposals.entries()) {
    const detailKey = `tag-detail:${item.id}:${item.state.revision}:${index}`
    await ensureReceipt(store, detailKey, item.id, () =>
      api.sendMessage(item.chat_id, tagProposalText(tag), {
        link_preview_options: { is_disabled: true },
      })
    )
    const detailReceipt = await readReceiptKey(store, detailKey)

    if (detailReceipt) {
      await remember(store, item, detailReceipt.messageId)
    }
  }

  const parts = chunks(content ?? proposalMessage(item, cats))
  const baseKey =
    item.state.revisionReceiptKey ??
    (await processingReceiptKey(store, item.id))
  let last = 0

  for (const [index, part] of parts.entries()) {
    const key = index === 0 ? baseKey : `${baseKey}:part:${index}`
    const chunkKeyboard =
      index === parts.length - 1
        ? (markup ?? keyboard(item, cats))
        : new InlineKeyboard()

    last = await deliverProposalChunk(
      item,
      api,
      store,
      part,
      key,
      chunkKeyboard,
      parts.length === 1
    )

    if (parts.length > 1) {
      await remember(store, item, last)
    }
  }

  return last
}

/** Réutilise le reçu d’un fragment pour l’éditer, tolère un rejeu identique et crée un remplacement seulement lorsque le message n’est plus éditable. */
export async function deliverProposalChunk(
  item: Item,
  api: Api,
  store: Store,
  content: MessagePart,
  key: string,
  markup: InlineKeyboard,
  allowSourceEdit: boolean
) {
  const receipt = await readReceiptKey(store, key)
  const editable =
    receipt &&
    receipt.kind !== 'media' &&
    (receipt.revision === undefined || receipt.revision === item.state.revision)
  const options = {
    entities: payload(content).entities,
    link_preview_options: { is_disabled: true },
    reply_markup: markup,
  }
  const text = payload(content).text

  if (allowSourceEdit && item.state.sourceEditMessageId) {
    try {
      await api.editMessageText(
        item.chat_id,
        item.state.sourceEditMessageId,
        text,
        options
      )
      return item.state.sourceEditMessageId
    } catch (error) {
      if (isNotModified(error)) {
        return item.state.sourceEditMessageId
      }

      if (!isMissingMessage(error)) {
        throw error
      }

      delete item.state.sourceEditMessageId
    }
  }

  if (editable) {
    try {
      await api.editMessageText(item.chat_id, receipt.messageId, text, options)
      await store.completed(key, {
        messageId: receipt.messageId,
        revision: item.state.revision,
      })
      log('telegram.receipt.replaced', {
        itemId: item.id,
        revision: item.state.revision,
      })
      return receipt.messageId
    } catch (error) {
      if (isNotModified(error)) {
        // A durable replay may retry an edit that Telegram already accepted.
        await store.completed(key, {
          messageId: receipt.messageId,
          revision: item.state.revision,
        })
        return receipt.messageId
      }

      if (!isMissingMessage(error)) {
        throw error
      }

      log('telegram.receipt.unavailable', { itemId: item.id }, 'warn')
    }
  }

  const message = await api.sendMessage(item.chat_id, text, options)

  // A missing/deleted receipt gets a replacement; subsequent revisions remain
  // separate messages, so replying to an older proposal stays version-safe.
  if (editable || !receipt) {
    await ensureReceipt(store, key, item.id, () => Promise.resolve(message))
    await store.completed(key, {
      messageId: message.message_id,
      revision: item.state.revision,
    })
  }

  return message.message_id
}
