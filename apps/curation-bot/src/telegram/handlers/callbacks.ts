import { Composer } from 'grammy'

import { actionSchema } from '@/domain/events'
import { publicationStarted } from '@/features/publication/machine'
import { type Env } from '@/infrastructure/cloudflare/env'
import {
  beginRecovery,
  recoveryCallback,
} from '@/infrastructure/cloudflare/recovery'
import { Store } from '@/infrastructure/persistence/store'
import { acknowledgeClick } from '@/telegram/client/acknowledge'
import { isNotModified } from '@/telegram/client/errors'
import { ensureReceipt } from '@/telegram/client/receipts'
import { queueView } from '@/telegram/handlers/queue'
import { publicationNotice } from '@/telegram/presenters/progress'

import { inspectionCallback } from './inspection'

/** Construit le Composer des boutons : valide leur payload et leur révision avant d’enregistrer une action ou d’ouvrir une récupération. */
export function callbacks(env: Env) {
  const composer = new Composer()
  composer.on('callback_query:data', async (ctx) => {
    if (await inspectionCallback(env, ctx)) {
      return
    }

    const recoveryId = /^recover-open:(u\d+)$/.exec(ctx.callbackQuery.data)?.[1]

    if (recoveryId) {
      await acknowledgeClick(ctx, { text: '🔎 Je vérifie…' })

      if (!(await beginRecovery(env, recoveryId))) {
        await ctx.reply(
          '🔄 Utilise /retry pour vérifier l’état actuel de cette fiche.'
        )
      }

      return
    }

    if (ctx.callbackQuery.data.startsWith('recover:')) {
      await acknowledgeClick(ctx, { text: '🔎 Je vérifie…' })
      await recoveryCallback(
        env,
        ctx.callbackQuery.data,
        ctx.callbackQuery.message?.message_id ?? 0
      )
      return
    }

    const queuePage = /^queue:([1-9]\d{0,5})$/.exec(ctx.callbackQuery.data)

    if (queuePage) {
      const view = await queueView(env, Number(queuePage[1]))

      try {
        await ctx.editMessageText(view.text, view.options)
      } catch (error) {
        if (!isNotModified(error)) {
          throw error
        }
      }

      await acknowledgeClick(ctx)
      return
    }

    const [id, rev, kind, value] = ctx.callbackQuery.data.split(':')

    if (!Number.isSafeInteger(Number(rev)) || Number(rev) < 0) {
      await acknowledgeClick(ctx, {
        text: 'Ce bouton n’est plus utilisable. Ouvre /queue pour voir les liens en attente.',
      })
      return
    }

    if (kind === 'resume') {
      const parked = await new Store(env.DB).get(id).catch(() => undefined)

      if (
        parked?.chat_id === env.TELEGRAM_CHAT_ID &&
        parked.state.revision === Number(rev)
      ) {
        const resumed = await new Store(env.DB).resumeParkedPublication(
          env.TELEGRAM_CHAT_ID,
          id
        )

        if (resumed) {
          const resumeNotice =
            resumed === 'queued'
              ? ('🔄 Reprise enregistrée.' as const)
              : ('⚠️ Une écriture Prismic doit être réconciliée avant reprise.' as const)

          await acknowledgeClick(ctx, {
            text: resumeNotice,
            show_alert: resumed === 'blocked',
          })

          if (resumed === 'blocked') {
            await beginRecovery(env, id)
          }

          return
        }
      }
    }

    if (
      kind === 'cancel' &&
      (await new Store(env.DB).cancelParked(
        env.TELEGRAM_CHAT_ID,
        id,
        Number(rev)
      ))
    ) {
      await ctx.editMessageReplyMarkup({
        reply_markup: { inline_keyboard: [] },
      })
      await acknowledgeClick(ctx, {
        text: '🗑 Lien retiré de la file de publication.',
      })
      return
    }

    const store = new Store(env.DB)
    const item = await store.active(env.TELEGRAM_CHAT_ID)

    if (item?.id !== id || item.state.revision !== Number(rev)) {
      await acknowledgeClick(ctx, {
        text: '⏳ Cette proposition n’est plus active. Utilise la dernière version.',
      })
      return
    }

    const action = actionSchema.safeParse({
      kind,
      revision: Number(rev),
      value,
    })

    if (!action.success) {
      await acknowledgeClick(ctx, { text: 'Action invalide.' })
      return
    }

    if (kind === 'image' && !publicationStarted(item.state)) {
      await acknowledgeClick(ctx, { text: '👌 C’est noté !' })
      const key = `telegram:revision:${item.id}:${ctx.update.update_id}`
      await ensureReceipt(store, key, item.id, () =>
        ctx.reply('✍️ C’est noté ! Je prépare la nouvelle version.')
      )
      await store.addAction(ctx.update.update_id, item, {
        kind: 'image',
        revision: Number(rev),
        value,
        receiptKey: key,
      })
      return
    }

    await store.addAction(ctx.update.update_id, item, action.data)
    await acknowledgeClick(ctx, {
      text:
        kind === 'approve'
          ? 'Publication validée. Je démarre les vérifications.'
          : '👌 C’est noté !',
    })

    if (kind === 'approve') {
      await publicationNotice(env, item, 'requested')
    }
  })

  return composer
}
