import { Bot } from 'grammy'
import type { Update, UserFromGetMe } from 'grammy/types'

import type { Env } from '@/infrastructure/cloudflare/env'

import { configureTelegram } from './client/api'
import { commandRegistry } from './commands/registry'
import { callbacks } from './handlers/callbacks'
import { messages } from './handlers/messages'
import { preflight } from './handlers/preflight'

/** Identité du bot réutilisée dans l’isolate pour éviter un appel getMe à chaque update. */
export let botInfo: UserFromGetMe | undefined
/** Assemble authentification, commandes et Composers avec le client interactif ; ne synchronise pas le menu Telegram. */
export function createBot(env: Env) {
  const bot = new Bot(env.TELEGRAM_BOT_TOKEN, {
    botInfo,
    client: { fetch, timeoutSeconds: 10 },
  })
  configureTelegram(bot.api, 'interactive')
  bot.use(async (ctx, next) => {
    if (
      String(ctx.from?.id) !== env.TELEGRAM_USER_ID ||
      String(ctx.chat?.id) !== env.TELEGRAM_CHAT_ID ||
      ctx.chat?.type !== 'private'
    ) {
      return
    }

    await next()
  })

  bot.use(callbacks(env), preflight(env), commandRegistry(env), messages(env))
  return bot
}

/** Initialise l’identité puis traite un update déjà reçu par l’inbox persistante. */
export async function handleUpdate(env: Env, update: Update) {
  const bot = createBot(env)
  await bot.init()
  botInfo = bot.botInfo
  await bot.handleUpdate(update)
}
