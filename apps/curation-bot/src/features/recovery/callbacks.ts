import { beginRecovery } from '@/features/recovery/inspect'
import { resolve } from '@/features/recovery/resolve'
import {
  callback,
  conflict,
  creation,
  current,
  loadSession,
  prompt,
} from '@/features/recovery/session'

import { RecoveryKeyboard } from './buttons'
import { setRecovery } from './machine'
import type { RecoveryServices } from './ports'

/** Traite un bouton du dialogue après vérification de la session et de son message. Renvoie faux si le callback appartient à un autre parcours. */
export async function recoveryCallback(
  services: RecoveryServices,
  data: string,
  messageId: number
): Promise<boolean> {
  const match = /^recover:([a-f0-9]{8}):(\w+)$/.exec(data)

  if (!match) {
    return false
  }

  const s = await loadSession(services, match[1])

  if (
    s?.messageId !== messageId ||
    s.mode === 'done' ||
    !(await current(services, s))
  ) {
    await services.send(
      '⌛ Cette question n’est plus active. Utilise /retry pour vérifier la situation actuelle.'
    )
    return true
  }

  const action = match[2]

  if (
    action === 'verify' &&
    s.operation.target.endsWith('/migration-release/publish')
  ) {
    const store = services.store
    const item = await store.get(s.itemId)
    const check = await services.publicationCheck(item.id)

    if (check) {
      const lease = await services.claimCheck(item.id)

      if (!lease) {
        await services.send(
          '🔎 Une vérification est déjà en cours. Réessaie dans un instant.'
        )
        return true
      }
    }

    try {
      let available: boolean

      try {
        available = await services.verifyPublication(item)
      } catch {
        await services.send(
          '⚠️ La lecture Prismic a échoué. Cela ne prouve pas que les documents sont absents ; les boutons restent disponibles.'
        )
        return true
      }

      if (available) {
        if (!(await services.confirmPublication(item))) {
          await services.send(
            '⌛ La situation a changé. Utilise /retry pour la vérifier.'
          )
          return true
        }

        setRecovery(s, { type: 'VERIFIED' })
        await prompt(
          services,
          s,
          '🚀 Les versions FR et EN sont publiées ! La file peut continuer.'
        )
        // La notification est acquise seulement après son envoi. Une panne ici
        // laisse le suivi confirmé au cron, sans nouvelle écriture Prismic.
        await services.completeNotification(item.id)
      } else {
        await services.send(
          '🔎 Les deux versions ne sont pas encore disponibles. Les boutons de déblocage restent utilisables.'
        )
      }
    } finally {
      if (check) {
        await services.releaseCheck(item.id)
      }
    }

    return true
  }

  if (action === 'skip') {
    setRecovery(s, { type: 'SKIP' })
    await prompt(
      services,
      s,
      '⏭️ Continuer les autres publications ? Des brouillons de cette fiche peuvent rester dans la release commune et être publiés avec les suivants. Cette fiche restera à résoudre ; aucun document ne sera supprimé.',
      new RecoveryKeyboard().text(
        '✅ Continuer malgré les brouillons possibles',
        callback(s, 'confirmskip')
      )
    )
    return true
  }

  if (action === 'confirmskip' && s.mode === 'skip') {
    const busy = await services.busyCheck(s.itemId)

    if (busy) {
      await services.send(
        '🔎 Une vérification est en cours. Réessaie ce bouton dans un instant.'
      )
      return true
    }

    if (!(await services.skip(s))) {
      await services.send(
        '⌛ La situation a changé. Utilise /retry pour la vérifier.'
      )
      return true
    }

    setRecovery(s, { type: 'SKIP_CONFIRMED' })
    await prompt(
      services,
      s,
      '⏭️ La file peut continuer. Cette fiche reste à résoudre et ses documents sont conservés.'
    )
    return true
  }

  if (action === 'check') {
    await beginRecovery(services, s.itemId)
    return true
  }

  if (action === 'present') {
    setRecovery(s, { type: 'INSPECT' })
    await prompt(
      services,
      s,
      '📝 Réponds à ce message avec l’URL d’édition Prismic de la fiche concernée, dans la bonne langue. Je te demanderai confirmation avant de la réutiliser.'
    )
  } else if (/^found\d+$/.test(action) && s.mode === 'inspect') {
    const doc = s.candidates[Number(action.slice(5))]

    if (!doc) {
      return true
    }

    setRecovery(s, { type: 'EXISTING', documentId: doc.id })
    await prompt(
      services,
      s,
      `🔗 Réutiliser cette fiche ${doc.lang} pour ${s.code ?? s.itemId} ?\n${doc.uid ?? doc.id}\nJe compléterai cette fiche avec la proposition déjà validée, sans la recréer.`,
      new RecoveryKeyboard().text(
        '✅ Oui, c’est cette fiche',
        callback(s, 'confirm')
      )
    )
  } else if (
    action === 'absent' &&
    s.mode === 'inspect' &&
    s.readOk &&
    !s.candidates.length &&
    !conflict(s.operation)
  ) {
    setRecovery(s, { type: 'ABSENT', conflict: conflict(s.operation) })
    await prompt(
      services,
      s,
      '📭 Confirmes-tu avoir vérifié les brouillons, les documents publiés et la release de migration, dans la bonne langue ?\nConfirmer autorisera une nouvelle création. L’absence sur le site public seul ne suffit pas.',
      new RecoveryKeyboard().text(
        '✅ J’ai vérifié, il est absent',
        callback(s, 'confirm')
      )
    )
  } else if (
    action === 'retry' &&
    !creation(s.operation) &&
    (s.operation.status === 'pending' ||
      s.operation.status === 'retryable' ||
      s.operation.status === 'done' ||
      s.operation.target.endsWith('/migration-release/publish'))
  ) {
    setRecovery(s, { type: 'RETRY' })
    await prompt(
      services,
      s,
      '🔄 Confirmer cette nouvelle tentative de l’opération indiquée ? Les autres réponses déjà enregistrées seront réutilisées.',
      new RecoveryKeyboard().text(
        '✅ Confirmer la reprise',
        callback(s, 'confirm')
      )
    )
  } else if (
    action === 'confirm' &&
    ['existing', 'absent', 'retry'].includes(s.mode)
  ) {
    const sentAt = Date.parse(s.operation.updated_at)

    if (
      s.mode === 'absent' &&
      (!Number.isFinite(sentAt) || Date.now() - sentAt < 120_000)
    ) {
      await services.send(
        '⏳ L’écriture est trop récente. Attends deux minutes après son envoi, puis utilise /retry et vérifie à nouveau Prismic.'
      )
      return true
    }

    if (!(await resolve(services, s, s.mode !== 'existing'))) {
      await services.send(
        '⌛ La situation a changé. Utilise /retry pour la vérifier.'
      )
    }
  }

  return true
}
