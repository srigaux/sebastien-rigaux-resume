import { InlineKeyboard } from 'grammy'

import { type Env } from '@/infrastructure/cloudflare/env'
import { SelectionsRepository } from '@/infrastructure/persistence/selections'
import {
  QUEUE_PAGE_SIZE,
  queueMessage,
} from '@/telegram/presenters/queue-format'

/** Charge une projection paginée et construit ses boutons de navigation sans restaurer une machine éditoriale. */
export async function queueView(env: Env, page: number) {
  const rows = await new SelectionsRepository(env.DB).queue(
    env.TELEGRAM_CHAT_ID,
    QUEUE_PAGE_SIZE,
    (page - 1) * QUEUE_PAGE_SIZE
  )
  const { text, entities, pages } = queueMessage(rows.results, page)
  const kb = new InlineKeyboard()

  for (const row of rows.results) {
    kb.text(`Détails #${row.code ?? row.id}`, `status:${row.id}`).row()
  }

  if (page > 1) {
    kb.text('← Précédents', `queue:${page - 1}`)
  }

  kb.text('🔄 Actualiser', `queue:${page}`)

  if (page < pages) {
    kb.text('Suivants →', `queue:${page + 1}`)
  }

  return {
    text,
    options: {
      entities,
      link_preview_options: { is_disabled: true },
      reply_markup: kb,
    },
  }
}
