import { type Context } from 'grammy'

import { type Env } from '@/infrastructure/cloudflare/env'
import { queueView } from '@/telegram/handlers/queue'

/** Valide le numéro de page puis affiche la file sans modifier la proposition active. */
export async function queueCommand(env: Env, ctx: Context) {
  const text = ctx.message?.text ?? ctx.message?.caption ?? ''

  const match = /^\/queue(?:@\w+)?(?:\s+([1-9]\d{0,5}))?\s*$/i.exec(text)

  if (!match) {
    await ctx.reply(
      'Pour voir ta file : /queue ou /queue 2 pour la page suivante.'
    )
    return
  }

  const view = await queueView(env, Number(match[1] ?? 1))
  await ctx.reply(view.text, view.options)
}
