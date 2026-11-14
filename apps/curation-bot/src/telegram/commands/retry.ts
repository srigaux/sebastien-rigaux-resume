import { type Context } from 'grammy'

import type { Item } from '@/domain/model'
import { type Env } from '@/infrastructure/cloudflare/env'
import { beginRecovery } from '@/infrastructure/cloudflare/recovery'
import { SelectionsRepository } from '@/infrastructure/persistence/selections'
import { Store } from '@/infrastructure/persistence/store'

/** Valide cancel/retry et leur identifiant optionnel, puis choisit entre action courante, fiche garée et récupération d’écriture incertaine. */
export async function retryCommand(env: Env, ctx: Context) {
  const store = new Store(env.DB)
  const item = await store.active(env.TELEGRAM_CHAT_ID)
  const text = ctx.message?.text ?? ctx.message?.caption ?? ''
  const input = /^\/(cancel|retry)(?:@\w+)?(?:\s+(u\d+))?\s*$/i.exec(text)

  if (!input) {
    await ctx.reply('Usage : /cancel [id] ou /retry [id].')
    return
  }

  const command = input[1].toLowerCase()
  const cancelId = command === 'cancel' ? input[2] : undefined

  if (cancelId) {
    if (await store.cancelParked(env.TELEGRAM_CHAT_ID, cancelId)) {
      await ctx.reply(
        `🗑 ${cancelId} est retiré de la file de publication. Les autres liens sont conservés.`
      )
    } else if (item?.id === cancelId) {
      await store.addAction(ctx.update.update_id, item, {
        kind: 'cancel',
        revision: item.state.revision,
      })
    } else {
      await ctx.reply(
        'Ce lien ne peut pas être annulé ici : il est déjà en publication ou n’attend plus son tour.'
      )
    }

    return
  }

  if (command === 'retry') {
    let requestedId: string | undefined =
      input[2] ?? (await store.publicationBlocker(env.TELEGRAM_CHAT_ID))?.id
    requestedId ??= (
      await new SelectionsRepository(env.DB).nextRecoverable(
        env.TELEGRAM_CHAT_ID
      )
    )?.id

    if (requestedId && (await beginRecovery(env, requestedId))) {
      return
    }

    const check = await store.resumePublicationCheck(
      env.TELEGRAM_CHAT_ID,
      requestedId
    )

    if (check) {
      const verificationNotice = formatVerificationNotice(
        check.id,
        check.scheduled
      )

      await ctx.reply(verificationNotice)
      return
    }

    if (requestedId) {
      if (await beginRecovery(env, requestedId)) {
        return
      }

      const resumed = await store.resumeParkedPublication(
        env.TELEGRAM_CHAT_ID,
        requestedId
      )

      if (!resumed && item?.id === requestedId) {
        await store.addAction(ctx.update.update_id, item, {
          kind: 'resume',
          revision: item.state.revision,
        })
        await ctx.reply(`🔄 Je reprends le traitement de ${requestedId}.`)
        return
      }

      const resumeNotice = formatResumeNotice(requestedId, resumed)

      await ctx.reply(resumeNotice)
      return
    }
  }

  if (item) {
    await store.addAction(ctx.update.update_id, item, {
      kind: command === 'cancel' ? 'cancel' : 'resume',
      revision: item.state.revision,
    })

    if (command === 'retry') {
      await ctx.reply(
        `🔄 Je reprends là où on en était !\n🔗 ${item.state.url}`
      )
    }
  } else {
    const blocker = await store.publicationBlocker(env.TELEGRAM_CHAT_ID)
    const blockedQueueNotice = formatBlockedQueueNotice(blocker)

    await ctx.reply(blockedQueueNotice)
  }
}

/** Distingue une vérification réarmée d’un contrôle déjà en cours. */
function formatVerificationNotice(id: string, scheduled: boolean) {
  if (scheduled) {
    return `🔎 Je relance une vérification limitée pour ${id}. Si les versions FR/EN sont en ligne, je libérerai automatiquement la file. Aucun brouillon n’est recréé et aucune demande de publication n’est renvoyée.`
  }

  return `🔎 Une vérification de ${id} est déjà en cours.`
}

/** Explique le résultat de la demande de reprise sans promettre de nouvelle écriture. */
function formatResumeNotice(
  requestedId: string,
  resumed: 'queued' | 'blocked' | undefined
) {
  if (resumed === 'queued') {
    return `🔄 La reprise de ${requestedId} est enregistrée. Elle réutilisera les écritures déjà confirmées.`
  } else if (resumed === 'blocked') {
    return `⚠️ ${requestedId} contient une écriture Prismic sans réponse certaine. Elle doit être réconciliée avant reprise. Les autres liens peuvent continuer à être préparés.`
  }

  return `Aucune publication à reprendre pour ${requestedId}.`
}

/** Explique le verrou qui interdit une annulation directe. */
function formatBlockedQueueNotice(blocker: Item | undefined) {
  if (blocker) {
    return `🔒 La publication de ${blocker.id} est bloquée après le début de sa migration Prismic. Je ne peux pas l’annuler sans vérifier ses écritures.\n${blocker.state.error ?? 'Vérifie son état dans Prismic.'}\n\nLes autres liens sont conservés. Pour retirer un lien validé en attente, utilise /cancel suivi de son identifiant (/queue).`
  }

  return '☕ Rien en cours pour le moment. Envoie-moi un lien pour commencer !'
}
