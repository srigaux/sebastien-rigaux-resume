import { type Context } from 'grammy'

import { publicationStarted } from '@/features/publication/machine'
import { type Env } from '@/infrastructure/cloudflare/env'
import { Store } from '@/infrastructure/persistence/store'

/** Traite clear et reset en protégeant les publications commencées et les liens reçus après la commande. */
export async function clearCommand(env: Env, ctx: Context) {
  const text = ctx.message?.text ?? ctx.message?.caption ?? ''
  const input = /^\/(clear|reset)(?:@\w+)?\s*$/i.exec(text)

  if (!input) {
    await ctx.reply('Usage : /clear ou /reset, sans argument.')
    return
  }

  const store = new Store(env.DB)
  const item = await store.active(env.TELEGRAM_CHAT_ID)

  const count = await store.clearQueue(
    env.TELEGRAM_CHAT_ID,
    ctx.update.update_id
  )
  const reset = input[1].toLowerCase() === 'reset'
  let note = 'La fiche active est conservée.'

  if (reset && item && item.update_id <= ctx.update.update_id) {
    if (publicationStarted(item.state)) {
      note =
        'La publication de la fiche active a déjà commencé. Utilise /retry pour la vérifier ; elle reste protégée.'
    } else {
      await store.addAction(ctx.update.update_id, item, {
        kind: 'cancel',
        revision: item.state.revision,
      })
      note = 'L’annulation de la fiche active est demandée.'
    }
  } else if (!item) {
    note = 'Tu peux m’envoyer un nouveau lien !'
  }

  await ctx.reply(
    `🧹 File vidée : ${count} lien(s) en attente retiré(s).\n${note}`
  )
}
