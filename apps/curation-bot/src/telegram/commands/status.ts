import { type Context } from 'grammy'

import { type Env } from '@/infrastructure/cloudflare/env'
import { Store } from '@/infrastructure/persistence/store'

/** Affiche séparément la fiche active, le verrou de publication et les sélections encore en attente. */
export async function statusCommand(env: Env, ctx: Context) {
  const store = new Store(env.DB)
  const item = await store.active(env.TELEGRAM_CHAT_ID)

  const blocker = await store.publicationBlocker(env.TELEGRAM_CHAT_ID)
  const waiting = await store.selections.waitingCount(env.TELEGRAM_CHAT_ID)
  const pending = await store.selections.publicationCount(env.TELEGRAM_CHAT_ID)
  const background = pending?.count
    ? `\n⏳ ${pending.count} publication(s) en cours de confirmation ; ${pending.attention ?? 0} en pause, à vérifier dans Prismic. Les vérifications automatiques sont limitées à 5 essais.`
    : ''
  await ctx.reply(
    (item
      ? `${item.id} — ${item.status === 'waiting_publish_slot' ? 'prête, en attente de Prismic' : item.status}, version ${item.state.revision}${item.state.error ? `\n${item.state.error}` : ''}`
      : blocker || waiting?.count
        ? '📚 Aucune fiche en cours de préparation.'
        : background
          ? '☕ Aucune fiche en cours de préparation.'
          : '☕ Rien en cours pour le moment. Envoie-moi un lien pour commencer !') +
      background +
      (blocker && ['error', 'publication_pending'].includes(blocker.status)
        ? `\n\n🔒 Les publications attendent la résolution de ${blocker.id}.\n🔗 ${blocker.state.url}\n${blocker.state.error ?? 'Une écriture Prismic est en pause.'}\n/retry ${blocker.id}`
        : '') +
      (waiting?.count
        ? `\n\n⏳ ${waiting.count} lien(s) validé(s) en attente de publication.`
        : '')
  )
}
