import { type Api, InlineKeyboard } from 'grammy'
import type { InputRichMessage } from 'grammy/types'

import { type Catalog, type Item } from '@/domain/model'
import { log } from '@/infrastructure/observability/index'
import type { Store } from '@/infrastructure/persistence/store'
import { conversationReply } from '@/telegram/client/conversation'
import { isMissingMessage, isNotModified } from '@/telegram/client/errors'
import { remember } from '@/telegram/client/messages'
import {
  ensureReceipt,
  processingReceiptKey,
  readReceiptKey,
} from '@/telegram/client/receipts'
import { proposalMessage } from '@/telegram/presenters/format'
import { keyboard } from '@/telegram/presenters/keyboards'

import { linkHeading } from './labels'
import { type MessagePart, chunks, message as payload } from './message'
import { richProposal, richTagProposal } from './rich-message'

/** Livre les détails des tags puis la proposition complète, découpée si nécessaire. Le dernier fragment porte seul le clavier de validation. */
export async function sendProposal(
  item: Item,
  cats: Catalog,
  api: Api,
  store: Store,
  content?: MessagePart,
  markup?: InlineKeyboard,
  richContent?: InputRichMessage
) {
  if (!content) {
    await updateFollowupForReview(item, store, api)
  }

  // Les choix de relecture réutilisent une proposition dont les détails sont
  // déjà envoyés. Une nouvelle rédaction réinitialise sourceEditMessageId.
  const tagProposals: NonNullable<
    NonNullable<Item['state']['draft']>['newTags']
  > =
    content || item.state.sourceEditMessageId
      ? []
      : (item.state.draft?.newTags ?? [])

  for (const [index, tag] of tagProposals.entries()) {
    const detailKey = `tag-detail:${item.id}:${item.state.revision}:${index}`
    await ensureReceipt(store, detailKey, item.id, async () =>
      api.sendRichMessage(item.chat_id, richTagProposal(tag), {
        ...(await conversationReply(store, item)),
        disable_notification: true,
      })
    )
    const detailReceipt = await readReceiptKey(store, detailKey)

    if (detailReceipt) {
      await store.messages.rememberMessage(
        item.chat_id,
        detailReceipt.messageId,
        item.id,
        item.state.revision,
        'auxiliary'
      )
    }
  }

  const proposal = content ?? proposalMessage(item, cats)
  const rich = richContent ?? (!content ? richProposal(item, cats) : undefined)
  // Le découpage historique reste disponible pour les propositions hors limites.
  // Une marge couvre les libellés supplémentaires et les caractères multioctets.
  const useRich =
    rich &&
    (rich.blocks?.length ?? 0) < 450 &&
    new TextEncoder().encode(JSON.stringify(rich)).length < 30000
  const parts = useRich ? [payload(proposal)] : chunks(proposal)
  const parent = await store.telegramLinks.get(item.id)
  const oldReceipt = await readReceiptKey(store, `telegram:receipt:${item.id}`)
  const baseKey =
    !parent.origin && oldReceipt
      ? await processingReceiptKey(store, item.id)
      : `telegram:proposal:${item.id}:${item.generation}:${item.state.revision}`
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
      parts.length === 1,
      useRich ? rich : undefined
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
  allowSourceEdit: boolean,
  richContent?: InputRichMessage
) {
  const receipt = await readReceiptKey(store, key)
  const editable =
    receipt &&
    receipt.kind !== 'media' &&
    (receipt.revision === undefined || receipt.revision === item.state.revision)
  const options = {
    ...(await conversationReply(store, item)),
    ...(!richContent && {
      entities: payload(content).entities,
      link_preview_options: { is_disabled: true },
    }),
    reply_markup: markup,
  }
  const messageContent = richContent ?? payload(content).text

  if (allowSourceEdit && item.state.sourceEditMessageId) {
    try {
      await api.editMessageText(
        item.chat_id,
        item.state.sourceEditMessageId,
        messageContent,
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
      await api.editMessageText(
        item.chat_id,
        receipt.messageId,
        messageContent,
        options
      )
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

  const message =
    typeof messageContent === 'string'
      ? await api.sendMessage(item.chat_id, messageContent, options)
      : await api.sendRichMessage(item.chat_id, messageContent, options)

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

/** Signale la relecture dans le suivi existant sans créer de notification auxiliaire. */
async function updateFollowupForReview(item: Item, store: Store, api: Api) {
  const key = `telegram:followup:${item.id}`
  const receipt = await readReceiptKey(store, key)

  if (!receipt) {
    return
  }

  const heading =
    receipt.quoted || (await store.telegramLinks.get(item.id)).origin
      ? ''
      : `${linkHeading(item)}\n`
  const text = `${heading}👀 Version ${item.state.revision} prête à relire.\nUtilise la proposition ci-dessous pour corriger ou publier.`

  if (receipt.text === text) {
    return
  }

  try {
    await api.editMessageText(item.chat_id, receipt.messageId, text, {
      reply_markup: new InlineKeyboard(),
    })
    await store.completed(key, { ...receipt, text })
    await store.telegramLinks.progress(item.id, {
      phase: 'preparation',
      stage: 'review',
      text,
    })
  } catch (error) {
    if (!isMissingMessage(error) && !isNotModified(error)) {
      log('telegram.review_progress.failed', { itemId: item.id }, 'warn')
    }
  }
}
