import { Composer } from 'grammy'

import { type Env } from '@/infrastructure/cloudflare/env'
import { recoveryReply } from '@/infrastructure/cloudflare/recovery'

/** Redirige les anciennes commandes françaises et réserve les réponses de récupération avant le routage des commandes courantes. */
export function preflight(env: Env) {
  const composer = new Composer()
  composer.on(['message:text', 'message:caption'], async (ctx, next) => {
    const message = ctx.message
    const text = message.text ?? message.caption ?? ''
    const legacy =
      /^\/(aide|statut|file|vider|annuler|reprendre)(?:@\w+)?(?:\s|$)/i.exec(
        text
      )

    if (legacy) {
      const names: Record<string, string> = {
        aide: 'help',
        statut: 'status',
        file: 'queue',
        vider: 'clear',
        annuler: 'cancel',
        reprendre: 'retry',
      }
      await ctx.reply(
        `💡 Cette commande s’appelle maintenant /${names[legacy[1].toLowerCase()]}. Aucun changement effectué. Tape /help pour les exemples.`
      )
      return
    }

    if (await recoveryReply(env, message.reply_to_message?.message_id, text)) {
      return
    }

    await next()
  })
  return composer
}
