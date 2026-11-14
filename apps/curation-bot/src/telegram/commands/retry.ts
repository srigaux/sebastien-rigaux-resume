import { type Context } from 'grammy'

import type { Item } from '@/domain/model'
import { selectionLabel } from '@/domain/selection-code'
import { type Env } from '@/infrastructure/cloudflare/env'
import { beginRecovery } from '@/infrastructure/cloudflare/recovery'
import { SelectionsRepository } from '@/infrastructure/persistence/selections'
import { Store } from '@/infrastructure/persistence/store'

/** Valide cancel/retry et leur identifiant optionnel, puis choisit entre action courante, fiche garée et récupération d’écriture incertaine. */
export async function retryCommand(env: Env, ctx: Context) {
  const store = new Store(env.DB)
  const item = await store.active(env.TELEGRAM_CHAT_ID)
  const text = ctx.message?.text ?? ctx.message?.caption ?? ''
  const input = /^\/(cancel|retry)(?:@\w+)?(?:\s+(u\d+|[1-9]\d?))?\s*$/i.exec(
    text
  )

  if (!input) {
    await ctx.reply(
      'Usage : /cancel [numéro] ou /retry [numéro], par exemple /retry 7.'
    )
    return
  }

  const command = input[1].toLowerCase()
  const reference = input[2]
  const referencedId = reference
    ? await store.codes.resolve(env.TELEGRAM_CHAT_ID, reference)
    : undefined

  if (reference && !referencedId) {
    await ctx.reply(
      'Numéro inconnu ou lien terminé. Utilise /queue pour retrouver le numéro actuel.'
    )
    return
  }

  const cancelId = command === 'cancel' ? referencedId : undefined

  if (cancelId) {
    if (await store.cancelParked(env.TELEGRAM_CHAT_ID, cancelId)) {
      await ctx.reply(
        `🗑 ${(await store.codes.forItem(cancelId)) ?? cancelId} est retiré de la file de publication. Les autres liens sont conservés.`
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
      referencedId ?? (await store.publicationBlocker(env.TELEGRAM_CHAT_ID))?.id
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
        String((await store.codes.forItem(check.id)) ?? check.id),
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
        await ctx.reply(
          `🔄 Je reprends le traitement de ${(await store.codes.forItem(requestedId)) ?? requestedId}.`
        )
        return
      }

      const resumeNotice = formatResumeNotice(
        String((await store.codes.forItem(requestedId)) ?? requestedId),
        resumed
      )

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
function formatVerificationNotice(label: string, scheduled: boolean) {
  if (scheduled) {
    return `🔎 Je relance une vérification limitée pour ${label}. Si les versions FR/EN sont en ligne, je libérerai automatiquement la file. Aucun brouillon n’est recréé et aucune demande de publication n’est renvoyée.`
  }

  return `🔎 Une vérification de ${label} est déjà en cours.`
}

/** Explique le résultat de la demande de reprise sans promettre de nouvelle écriture. */
function formatResumeNotice(
  label: string,
  resumed: 'queued' | 'blocked' | undefined
) {
  if (resumed === 'queued') {
    return `🔄 La reprise de ${label} est enregistrée. Elle réutilisera les écritures déjà confirmées.`
  } else if (resumed === 'blocked') {
    return `⚠️ ${label} contient une écriture Prismic sans réponse certaine. Elle doit être réconciliée avant reprise. Les autres liens peuvent continuer à être préparés.`
  }

  return `Aucune publication à reprendre pour ${label}.`
}

/** Explique le verrou qui interdit une annulation directe. */
function formatBlockedQueueNotice(blocker: Item | undefined) {
  if (blocker) {
    return `🔒 La publication de ${selectionLabel(blocker)} est bloquée après le début de sa migration Prismic. Je ne peux pas l’annuler sans vérifier ses écritures.\n${blocker.state.error ?? 'Vérifie son état dans Prismic.'}\n\nLes autres liens sont conservés. Pour retirer un lien validé en attente, utilise /cancel suivi de son numéro (/queue).`
  }

  return '☕ Rien en cours pour le moment. Envoie-moi un lien pour commencer !'
}
