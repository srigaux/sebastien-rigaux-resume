import { InlineKeyboard } from 'grammy'

import { type Action, type Item } from '@/domain/model'
import { type Env } from '@/infrastructure/cloudflare/env'
import { errorFields, log } from '@/infrastructure/observability/index'
import { MessagesRepository } from '@/infrastructure/persistence/messages'
import { Store } from '@/infrastructure/persistence/store'
import { telegramApi } from '@/telegram/client/api'
import { isMissingMessage, isNotModified } from '@/telegram/client/errors'
import { readReceiptKey } from '@/telegram/client/receipts'
import type { Incident } from '@/telegram/presenters/diagnostic'
import { type MessagePart, chunks } from '@/telegram/presenters/message'

/** Envoie un payload en fragments avec leurs entités ; attache le clavier au dernier fragment et utilise le client durable. */
export async function sendText(
  env: Env,
  text: MessagePart,
  kb?: InlineKeyboard
) {
  const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')
  const parts = chunks(text)
  let last

  for (let i = 0; i < parts.length; i++) {
    last = await api.sendMessage(env.TELEGRAM_CHAT_ID, parts[i].text, {
      entities: parts[i].entities,
      link_preview_options: { is_disabled: true },
      reply_markup: i === parts.length - 1 ? kb : undefined,
    })
  }

  if (!last) {
    throw new Error('Telegram returned no message')
  }

  return last
}

/** Associe le message livré à la fiche et à la révision qu’il représente. */
export async function remember(store: Store, item: Item, messageId: number) {
  await store.messages.rememberMessage(
    item.chat_id,
    messageId,
    item.id,
    item.state.revision
  )
}

/** Retire les claviers connus de la fiche sans effacer les messages ni bloquer la publication en cas d’échec Telegram. */
export async function clearItemButtons(env: Env, item: Item) {
  const messages = await new MessagesRepository(env.DB).itemMessages(
    item.chat_id,
    item.id
  )
  const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')

  const store = new Store(env.DB)

  for (const message of messages.results) {
    try {
      const markup = new InlineKeyboard([])

      if (
        message.role === 'diagnostic' &&
        !(await hasNativeDetails(store, item.chat_id, message.message_id))
      ) {
        markup.row().text('Détails techniques', 'diagnostic:show')
      }

      await api.editMessageReplyMarkup(item.chat_id, message.message_id, {
        reply_markup: markup,
      })
    } catch (error) {
      if (isNotModified(error) || isMissingMessage(error)) {
        continue
      }

      // A Telegram UI failure must never block publication or queue release.
      log(
        'telegram.buttons.clear_failed',
        {
          itemId: item.id,
          messageId: message.message_id,
          ...errorFields(error),
        },
        'warn'
      )
    }
  }
}

/** Présente le refus d’une action en réutilisant son reçu de correction lorsque c’est possible. */
export async function sendActionNotice(
  env: Env,
  item: Item,
  action: Action,
  text: string
) {
  const store = new Store(env.DB)
  const receipt = action.receiptKey
    ? await readReceiptKey(store, action.receiptKey)
    : undefined

  if (receipt && receipt.kind !== 'media') {
    const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')

    try {
      await api.editMessageText(item.chat_id, receipt.messageId, `ℹ️ ${text}`, {
        reply_markup: new InlineKeyboard(),
      })
      return
    } catch (error) {
      if (isNotModified(error)) {
        return
      }

      if (!isMissingMessage(error)) {
        throw error
      }
    }
  }

  await sendText(env, text)
}

/** Les incidents anciens conservent leur bouton, nécessaire pour consulter leur trace. */
async function hasNativeDetails(
  store: Store,
  chatId: string,
  messageId: number
) {
  const saved = await store.operation(
    `telegram:incident:${chatId}:${messageId}`
  )

  if (!saved?.response) {
    return false
  }

  return (JSON.parse(saved.response) as Incident).presentation === 'rich'
}
