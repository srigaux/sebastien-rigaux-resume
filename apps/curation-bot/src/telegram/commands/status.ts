import { type Context, InlineKeyboard } from 'grammy'

import type { Item } from '@/domain/model'
import { selectionLabel } from '@/domain/selection-code'
import { type Env } from '@/infrastructure/cloudflare/env'
import { Store } from '@/infrastructure/persistence/store'
import { conversationReply } from '@/telegram/client/conversation'
import {
  linkHeading,
  stageLabels,
  withoutLinkHeading,
} from '@/telegram/presenters/labels'

/** Affiche séparément la fiche active, le verrou de publication et les sélections encore en attente. */
export async function statusCommand(env: Env, ctx: Context) {
  const store = new Store(env.DB)
  const reference = ctx.match?.toString().trim()

  if (reference) {
    const id = await store.codes.resolve(env.TELEGRAM_CHAT_ID, reference)

    if (!id) {
      await ctx.reply('Numéro inconnu ou lien terminé. Consulte /queue.')
      return
    }

    await showLinkStatus(env, ctx, id)
    return
  }

  const item = await store.active(env.TELEGRAM_CHAT_ID)

  const blocker = await store.publicationBlocker(env.TELEGRAM_CHAT_ID)
  const waiting = await store.selections.waitingCount(env.TELEGRAM_CHAT_ID)
  const pending = await store.selections.publicationCount(env.TELEGRAM_CHAT_ID)
  const background = publicationBackgroundNotice(
    pending?.count ?? 0,
    pending?.attention ?? 0
  )

  const currentWorkNotice = formatCurrentWorkNotice(
    item,
    Boolean(blocker ?? waiting?.count),
    Boolean(background)
  )

  const publicationBlockerNotice = formatPublicationBlockerNotice(blocker)

  const waitingQueueNotice = waiting?.count
    ? `\n\n⏳ ${waiting.count} lien(s) validé(s) en attente de publication.`
    : ''

  await ctx.reply(
    currentWorkNotice +
      background +
      publicationBlockerNotice +
      waitingQueueNotice
  )
}

/** Présente les publications suivies en arrière-plan et celles en attention. */
function publicationBackgroundNotice(count: number, attention: number) {
  if (count) {
    return `\n⏳ ${count} publication(s) en cours de confirmation ; ${attention} en pause, à vérifier dans Prismic. Les vérifications automatiques sont limitées à 5 essais.`
  }

  return ''
}

/** Présente la fiche active ou explique pourquoi aucune préparation ne tourne. */
function formatCurrentWorkNotice(
  item: Item | undefined,
  hasQueuedPublications: boolean,
  hasPendingConfirmation: boolean
) {
  if (item) {
    return `${selectionLabel(item)} — ${stageLabels[item.status]}, version ${item.state.revision}${item.state.error ? `\n${item.state.error}` : ''}`
  } else if (hasQueuedPublications) {
    return '📚 Aucune fiche en cours de préparation.'
  } else if (hasPendingConfirmation) {
    return '☕ Aucune fiche en cours de préparation.'
  }

  return '☕ Rien en cours pour le moment. Envoie-moi un lien pour commencer !'
}

/** Indique la fiche dont les écritures doivent être réconciliées. */
function formatPublicationBlockerNotice(blocker: Item | undefined) {
  if (blocker && ['error', 'publication_pending'].includes(blocker.status)) {
    return `\n\n🔒 Les publications attendent la résolution de ${selectionLabel(blocker)}.\n🔗 ${blocker.state.url}\n${blocker.state.error ?? 'Une écriture Prismic est en pause.'}\n/retry ${selectionLabel(blocker)}`
  }

  return ''
}

/** Présente un lien ciblé sans modifier sa place dans la file. */
export async function showLinkStatus(env: Env, ctx: Context, id: string) {
  const store = new Store(env.DB)
  const item = await store.get(id).catch(() => undefined)

  if (item?.chat_id !== env.TELEGRAM_CHAT_ID) {
    await ctx.reply('Lien introuvable.')
    return
  }

  const saved = await store.telegramLinks.get(id)
  const reply = await conversationReply(store, item)
  const text = [
    reply.reply_parameters ? undefined : linkHeading(item),
    stageLabels[item.status],
    `Version ${item.state.revision}`,
    saved.progress?.text && withoutLinkHeading(saved.progress.text),
    item.state.error,
  ]
    .filter(Boolean)
    .join('\n\n')
  await ctx.reply(text.slice(0, 4000), {
    ...reply,
    link_preview_options: { is_disabled: true },
    reply_markup: new InlineKeyboard().text('Actualiser', `status:${item.id}`),
  })
}
