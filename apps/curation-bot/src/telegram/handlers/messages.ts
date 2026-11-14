import { Composer } from 'grammy'

import { SelectionQueueFull } from '@/domain/selection-code'
import { dateInBrussels, linksIn } from '@/domain/urls'
import { publicationStarted } from '@/features/publication/machine'
import { type Env } from '@/infrastructure/cloudflare/env'
import { log } from '@/infrastructure/observability/index'
import { Store } from '@/infrastructure/persistence/store'
import { TelegramLinksRepository } from '@/infrastructure/persistence/telegram-links'
import { ensureReceipt, receiptKey } from '@/telegram/client/receipts'

/** Interprète liens, corrections et réponses à une proposition, en conservant la référence de révision et la déduplication des actions. */
export function messages(env: Env) {
  const composer = new Composer()
  composer.on(['message:text', 'message:caption'], async (ctx) => {
    const store = new Store(env.DB)
    const item = await store.active(env.TELEGRAM_CHAT_ID)
    const message = ctx.message
    const text = message.text ?? message.caption ?? ''
    const revise = async () => {
      if (text.length > 8000) {
        await ctx.reply(
          'La correction est trop longue : 8 000 caractères maximum.'
        )
        return
      }

      if (!item) {
        return
      }

      const key = `telegram:revision:${item.id}:${ctx.update.update_id}`

      if (!publicationStarted(item.state) && text.length <= 8000) {
        await ensureReceipt(store, key, item.id, () =>
          ctx.reply('✍️ C’est noté ! Je prépare la nouvelle version.')
        )
      }

      await store.addAction(ctx.update.update_id, item, {
        kind: 'revise',
        revision: item.state.revision,
        text,
        receiptKey: key,
      })
    }

    if (text.startsWith('/')) {
      await ctx.reply(
        '🤔 Je ne connais pas cette commande. Tape /help pour voir les commandes disponibles.'
      )
      return
    }

    const reply =
      message.reply_to_message &&
      (await store.messages.replyTarget(
        env.TELEGRAM_CHAT_ID,
        message.reply_to_message.message_id
      ))

    if (
      reply &&
      (item?.id !== reply.item_id || item.state.revision !== reply.revision)
    ) {
      await ctx.reply(
        '⏳ Cette proposition n’est plus active. Réponds à la dernière version pour continuer.'
      )
      return
    }

    if (reply && !['proposal', 'correction'].includes(reply.role)) {
      await ctx.reply(
        'Pour corriger ce lien, réponds à sa dernière proposition ou utilise « Corriger ».'
      )
      return
    }

    if (/^\s*(valider|publier|oui)\s*[.!]?$/i.test(text)) {
      if (!item || !reply) {
        await ctx.reply(
          'Utilise le bouton 🚀 Publier ou répondez « valider » au message de la dernière proposition.'
        )
        return
      }

      await store.addAction(ctx.update.update_id, item, {
        kind: 'approve',
        revision: reply.revision,
      })
      return
    }

    const menu =
      /^(?:change(?:r)?|modifie(?:r)?)\s+(?:l['’]image|la source)[.!?]?$/i.exec(
        text.trim()
      ) ?? /^(?:autre image|autre source)[.!?]?$/i.exec(text.trim())

    if (item?.state.draft && menu) {
      await store.addAction(ctx.update.update_id, item, {
        kind: /source/i.test(text) ? 'sources' : 'images',
        revision: item.state.revision,
      })
      return
    }

    if (
      item?.state.draft &&
      /^(?:sans image|(?:retire|supprime|enlève)\s+l['’]image)[.!]?$/i.test(
        text.trim()
      )
    ) {
      await store.addAction(ctx.update.update_id, item, {
        kind: 'image',
        value: 'none',
        revision: item.state.revision,
      })
      return
    }

    if (item && reply) {
      await revise()
      return
    }

    const entities = [
      ...(message.entities ?? []),
      ...(message.caption_entities ?? []),
    ]
    const hidden = entities.flatMap((e) =>
      e.type === 'text_link' ? [e.url] : []
    )
    const urls = [
      ...new Set([...linksIn(text), ...hidden.flatMap((u) => linksIn(u))]),
    ]

    if (urls.length) {
      const id = `u${ctx.update.update_id}`

      if (!(await store.codes.hasCapacity(id, ctx.update.update_id))) {
        await ctx.reply(new SelectionQueueFull().message)
        return
      }

      // Persist the receipt separately from mutable item checkpoints. A replay
      // reuses it, and the queue cannot start before the message ID is recorded.
      await ensureReceipt(
        store,
        receiptKey(id),
        id,
        () => {
          let queuedLinkNotice

          if (item) {
            queuedLinkNotice =
              '🔖 Bien reçu ! Ton lien est dans la file, je m’en occupe après la fiche en cours.' as const
          } else {
            queuedLinkNotice =
              '🔖 Bien reçu ! Je prépare ta proposition.' as const
          }

          return ctx.reply(queuedLinkNotice, {
            reply_parameters: {
              message_id: message.message_id,
              allow_sending_without_reply: true,
            },
            disable_notification: true,
          })
        },
        { replaceable: !item }
      )
      let inserted: boolean

      try {
        inserted = await store.enqueue(
          `u${ctx.update.update_id}`,
          ctx.update.update_id,
          env.TELEGRAM_CHAT_ID,
          {
            publication: { value: 'idle', request: 'none' },
            url: urls[0],
            note: text,
            selectedOn: dateInBrussels(new Date(message.date * 1000)),
            revision: 1,
            instructions: [],
            ...(urls.length > 1 ? { choices: urls } : {}),
          },
          new Date(message.date * 1000).toISOString()
        )
      } catch (error) {
        if (!(error instanceof SelectionQueueFull)) {
          throw error
        }

        await ctx.reply(error.message)
        return
      }

      if (inserted || (await store.get(id).catch(() => undefined))) {
        await new TelegramLinksRepository(env.DB).origin(id, message.message_id)
      }

      if (inserted) {
        log('item.queued', {
          itemId: `u${ctx.update.update_id}`,
          updateId: ctx.update.update_id,
          queued: true,
          waitingBehindActive: Boolean(item),
          urlCount: urls.length,
        })
      }

      return
    }

    if (item) {
      await revise()
    } else {
      await ctx.reply(
        '🔗 Envoie-moi un lien HTTP(S) et je te prépare une proposition !'
      )
    }
  })

  return composer
}
