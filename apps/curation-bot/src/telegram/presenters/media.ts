import { FormattedString as F } from '@grammyjs/parse-mode'
import { InputFile } from 'grammy'

import { BotError } from '@/domain/errors'
import { type Item } from '@/domain/model'
import { type Env } from '@/infrastructure/cloudflare/env'
import { log } from '@/infrastructure/observability/index'
import { Store } from '@/infrastructure/persistence/store'
import { telegramApi } from '@/telegram/client/api'
import {
  isMissingMessage,
  isNotModified,
  isRejectedPhoto,
} from '@/telegram/client/errors'
import {
  ensureReceipt,
  processingReceiptKey,
  readReceiptKey,
} from '@/telegram/client/receipts'
import { withTyping } from '@/telegram/client/typing'

import { caption } from './message'

/** Envoie l’image choisie uniquement si cet aperçu n’a pas déjà été présenté ; renvoie la clé à conserver au checkpoint. */
export async function sendPreview(env: Env, item: Item) {
  const media = item.state.media?.image

  if (!media || media.key === item.state.previewImageKey) {
    return item.state.previewImageKey ?? null
  }

  return withTyping(env, item.chat_id, () =>
    replaceReceiptWithPreview(env, item)
  )
}

/** Remplace un reçu compatible par l’aperçu média et conserve la proposition textuelle séparée pour éviter une légende tronquée. */
export async function replaceReceiptWithPreview(env: Env, item: Item) {
  const s = item.state
  const media = s.media!.image!
  const store = new Store(env.DB)
  const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')
  const key = await processingReceiptKey(store, item.id)
  const receipt = await readReceiptKey(store, key)

  if (receipt?.kind === 'media' && receipt.mediaKey === media.key) {
    s.previewImageKey = media.key
    return media.key
  }

  const object = await env.BUCKET.get(media.key)

  if (!object) {
    throw new BotError('Fichier aperçu manquant. Utilisez /retry.')
  }

  const bytes = new Uint8Array(await object.arrayBuffer())
  const mediaCaption = caption(F.a(new URL(s.url).hostname, s.url))
  const replace =
    receipt && receipt.kind !== 'media' && receipt.revision === undefined
  const photo = ['image/jpeg', 'image/png', 'image/webp'].includes(media.mime)
  let type: 'photo' | 'document' = photo ? 'photo' : 'document'
  let messageId: number | undefined

  if (replace) {
    for (;;) {
      try {
        await api.editMessageMedia(item.chat_id, receipt.messageId, {
          type,
          media: new InputFile(bytes, media.filename),
          ...mediaCaption,
        })
        messageId = receipt.messageId
        break
      } catch (error) {
        if (isNotModified(error)) {
          messageId = receipt.messageId
          break
        }

        if (isMissingMessage(error)) {
          break
        }

        if (type !== 'photo' || !isRejectedPhoto(error)) {
          throw error
        }

        type = 'document'
        log('telegram.photo.fallback', { itemId: item.id })
      }
    }
  }

  if (messageId === undefined) {
    if (type === 'photo') {
      try {
        const message = await api.sendPhoto(
          item.chat_id,
          new InputFile(bytes, media.filename),
          mediaCaption
        )
        messageId = message.message_id
      } catch (error) {
        if (!isRejectedPhoto(error)) {
          throw error
        }

        log('telegram.photo.fallback', { itemId: item.id })
      }
    }

    messageId ??= (
      await api.sendDocument(
        item.chat_id,
        new InputFile(bytes, media.filename),
        mediaCaption
      )
    ).message_id
  }

  if (replace || !receipt) {
    await ensureReceipt(store, key, item.id, () =>
      Promise.resolve({
        message_id: messageId,
      })
    )
    await store.completed(key, {
      messageId,
      kind: 'media',
      mediaKey: media.key,
    })
  }

  // A photo alone is not an approval target. The complete FR/EN message is.
  s.previewImageKey = media.key
  return media.key
}
