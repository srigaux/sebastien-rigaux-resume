import type { Context } from 'grammy'

import { canAction } from '@/features/curation/machine'
import type { Env } from '@/infrastructure/cloudflare/env'
import { Store } from '@/infrastructure/persistence/store'
import { acknowledgeClick } from '@/telegram/client/acknowledge'
import { isNotModified } from '@/telegram/client/errors'
import { ensureReceipt, readReceiptKey } from '@/telegram/client/receipts'
import { showLinkStatus } from '@/telegram/commands/status'
import {
  type Incident,
  incidentKeyboard,
  incidentMessage,
  richIncidentMessage,
} from '@/telegram/presenters/diagnostic'

/** Traite les actions de lecture et de correction guidée avant les événements métier. */
export async function inspectionCallback(
  env: Env,
  ctx: Context
): Promise<boolean> {
  const data = ctx.callbackQuery?.data ?? ''
  const messageId = ctx.callbackQuery?.message?.message_id
  const store = new Store(env.DB)

  if (data === 'diagnostic:show' || data === 'diagnostic:hide') {
    await acknowledgeClick(ctx)
    const saved = await store.operation(
      `telegram:incident:${env.TELEGRAM_CHAT_ID}:${messageId}`
    )

    if (!saved?.response) {
      return true
    }

    const incident = JSON.parse(saved.response) as Incident
    const current = await store.get(incident.itemId).catch(() => undefined)

    if (
      current?.status !== 'error' ||
      current.state.revision !== incident.revision ||
      current.generation !== incident.generation
    ) {
      incident.buttons = []
    }

    if (incident.presentation === 'rich') {
      await ctx
        .editMessageText(richIncidentMessage(incident), {
          reply_markup: { inline_keyboard: incident.buttons },
        })
        .catch((error: unknown) => {
          if (!isNotModified(error)) {
            throw error
          }
        })
      return true
    }

    const expanded = data.endsWith('show')

    try {
      await ctx.editMessageText(incidentMessage(incident, expanded).text, {
        entities: incidentMessage(incident, expanded).entities,
        reply_markup: incidentKeyboard(incident, expanded),
        link_preview_options: { is_disabled: true },
      })
    } catch (error) {
      if (!isNotModified(error)) {
        throw error
      }
    }

    return true
  }

  const detail = /^status:(u\d+)$/.exec(data)

  if (detail) {
    await acknowledgeClick(ctx)
    await showLinkStatus(env, ctx, detail[1])
    return true
  }

  const correction = /^correct:(u\d+):(\d+)$/.exec(data)

  if (!correction) {
    return false
  }

  const item = await store.get(correction[1]).catch(() => undefined)

  if (
    item?.chat_id !== env.TELEGRAM_CHAT_ID ||
    !item.active ||
    !canAction(
      item,
      { topics: [], sources: [] },
      { kind: 'revise', revision: Number(correction[2]), text: 'correction' }
    )
  ) {
    await acknowledgeClick(ctx, {
      text: 'Cette proposition n’est plus modifiable. Consulte /queue.',
      show_alert: true,
    })
    return true
  }

  await acknowledgeClick(ctx)
  const key = `telegram:correction-prompt:${item.id}:${item.state.revision}`
  await ensureReceipt(store, key, item.id, () =>
    ctx.reply(
      `Quelle correction souhaites-tu pour la version ${item.state.revision} ?`,
      {
        reply_parameters: {
          message_id: messageId!,
          allow_sending_without_reply: true,
        },
        reply_markup: {
          force_reply: true,
          input_field_placeholder: 'Décris la correction souhaitée…',
        },
      }
    )
  )
  const receipt = await readReceiptKey(store, key)

  if (receipt) {
    await store.messages.rememberMessage(
      item.chat_id,
      receipt.messageId,
      item.id,
      item.state.revision,
      'correction'
    )
  }

  return true
}
