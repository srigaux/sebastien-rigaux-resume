import { InlineKeyboard } from 'grammy'

import type { Item } from '@/domain/model'
import type { Env } from '@/infrastructure/cloudflare/env'
import { Store } from '@/infrastructure/persistence/store'
import { TelegramLinksRepository } from '@/infrastructure/persistence/telegram-links'
import { telegramApi } from '@/telegram/client/api'
import { conversationReply } from '@/telegram/client/conversation'
import { isMissingMessage, isNotModified } from '@/telegram/client/errors'
import { ensureReceipt, readReceiptKey } from '@/telegram/client/receipts'

/** Actualise le suivi de la phase ; une suppression Telegram crée un remplacement mémorisé. */
export async function updateFollowup(
  env: Env,
  item: Item,
  text: string,
  keyboard = new InlineKeyboard([]),
  phase: 'preparation' | 'publication' = 'preparation'
) {
  const store = new Store(env.DB)
  const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')
  const key = followupKey(item.id, phase)
  const receipt = await readReceiptKey(store, key)

  if (receipt?.complete || receipt?.text === text) {
    return
  }

  if (receipt) {
    try {
      await api.editMessageText(item.chat_id, receipt.messageId, text, {
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
      })
      await store.completed(key, { ...receipt, text })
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

  const sendKey = receipt ? `${key}:replacement:${receipt.messageId}` : key
  const reply = await conversationReply(store, item)
  await ensureReceipt(
    store,
    sendKey,
    item.id,
    () =>
      api.sendMessage(item.chat_id, text, {
        ...reply,
        reply_markup: keyboard,
        disable_notification: true,
        link_preview_options: { is_disabled: true },
      }),
    { text }
  )
  const sent = await readReceiptKey(store, sendKey)

  if (sent) {
    await store.completed(key, { ...sent, text })
    await store.messages.rememberMessage(
      item.chat_id,
      sent.messageId,
      item.id,
      item.state.revision,
      'progress'
    )
  }
}

/** Enregistre la phase observée pour /status et les reprises, sans modifier le contexte métier. */
export async function recordProgress(
  env: Env,
  item: Item,
  phase: 'preparation' | 'publication',
  stage: string,
  text: string
) {
  await new TelegramLinksRepository(env.DB).progress(item.id, {
    phase,
    stage,
    text,
  })
}

/** Sépare le suivi de publication du message de préparation, devenu ancien après la relecture. */
export function followupKey(id: string, phase: 'preparation' | 'publication') {
  if (phase === 'publication') {
    return `telegram:publication-followup:${id}`
  }

  return `telegram:followup:${id}`
}
