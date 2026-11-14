import { normalizeUrl } from '@/domain/urls'
import {
  type DocumentRequest,
  type SavedResponse,
  callback,
  conflict,
  creation,
  prompt,
} from '@/features/recovery/session'

import { RecoveryKeyboard } from './buttons'
import type { Session } from './model'
import type { RecoveryServices } from './ports'

/** Ouvre un dialogue pour une fiche arrêtée et inspecte les opérations incertaines sans renvoyer d’écriture. */
export async function beginRecovery(
  services: RecoveryServices,
  id: string
): Promise<boolean> {
  const env = services.scope
  const store = services.store
  const item = await store.get(id).catch(() => undefined)

  if (
    item?.chat_id !== env.TELEGRAM_CHAT_ID ||
    item.active ||
    !['error', 'publication_pending'].includes(item.status)
  ) {
    return false
  }

  const busy = await services.busyCheck(id)

  if (busy) {
    return false
  }

  const owner = await store.publicationBlocker(item.chat_id)

  if (owner && owner.id !== id) {
    return false
  }

  const rows = await services.operations(id)
  const publicationOperation =
    item.status === 'publication_pending'
      ? rows.find((o) => o.target.endsWith('/migration-release/publish'))
      : undefined

  const op =
    rows.find((o) => o.status === 'pending' || conflict(o)) ??
    publicationOperation ??
    [...rows].reverse().find((o) => {
      try {
        return (
          o.status === 'retryable' ||
          ((JSON.parse(o.response ?? 'null') as SavedResponse | null)?.status ??
            0) >= 400
        )
      } catch {
        return false
      }
    })

  if (!op) {
    return false
  }

  if (creation(op)) {
    try {
      const request = JSON.parse(op.request) as DocumentRequest

      if (
        !request ||
        !['fr-be', 'en-us'].includes(request.lang) ||
        typeof request.uid !== 'string'
      ) {
        return false
      }
    } catch {
      return false
    }
  }

  const label = item.code ?? item.id
  const message = await services.send(
    `🔎 Je cherche ce que Prismic a enregistré pour ${label}…`
  )
  const s: Session = {
    token: crypto.randomUUID().slice(0, 8),
    itemId: id,
    code: item.code ?? undefined,
    generation: item.generation,
    revision: item.state.revision,
    operation: op,
    messageId: message.message_id,
    mode: 'inspect',
    readOk: false,
    candidates: [],
  }

  if (op.target.endsWith('/migration-release/publish')) {
    await prompt(
      services,
      s,
      `🛠 ${item.state.draft?.fr.title ?? label}\n🔗 ${item.state.url}\n\nLa publication reste à confirmer. Tu peux vérifier maintenant, autoriser un nouvel envoi de la publication (sans recréer FR/EN), ou continuer la file.`,
      new RecoveryKeyboard()
        .text('🔎 Vérifier maintenant', callback(s, 'verify'))
        .row()
        .text('🔄 Retenter la publication', callback(s, 'retry'))
        .row()
        .text('⏭️ Continuer la file', callback(s, 'skip'))
    )
  } else if (creation(op)) {
    const request = JSON.parse(op.request) as DocumentRequest

    try {
      // Match the article URL too: a manually renamed UID is not evidence of absence.
      const documentType = request.type ?? 'curated_link'

      if (documentType !== 'curated_link' && documentType !== 'topic') {
        throw new Error(
          'Type de document inattendu dans le journal de reprise.'
        )
      }

      const docs = await services.readDocuments(documentType)
      s.candidates = docs
        .filter((doc) => {
          if (doc.lang !== request.lang) {
            return false
          }

          if (
            request.alternate_language_id &&
            !doc.translations.includes(request.alternate_language_id)
          ) {
            return false
          }

          if (doc.uid === request.uid) {
            return true
          }

          if (documentType !== 'curated_link' || !doc.url) {
            return false
          }

          const resourceUrl = doc.url

          try {
            return [item.state.url, ...(item.state.checked ?? [])].some(
              (url) => normalizeUrl(resourceUrl ?? '') === normalizeUrl(url)
            )
          } catch {
            return false
          }
        })
        .map((doc) => ({ id: doc.id, uid: doc.uid, lang: doc.lang }))
      s.readOk = true
    } catch (error) {
      /* A read failure must never authorize absence or retry. */
      services.readFailed(id, error)
    }

    const kb = new RecoveryKeyboard()
    s.candidates
      .slice(0, 5)
      .forEach((doc, index) =>
        kb
          .text(
            `🔗 ${doc.lang} · ${doc.uid ?? doc.id}`.slice(0, 60),
            callback(s, `found${index}`)
          )
          .row()
      )
    kb.text('📝 J’ai le lien du brouillon', callback(s, 'present')).row()

    if (s.readOk && !s.candidates.length && !conflict(op)) {
      kb.text('📭 Il n’existe pas dans Prismic', callback(s, 'absent')).row()
    }

    kb.text('🔄 Vérifier à nouveau', callback(s, 'check'))
    await prompt(
      services,
      s,
      `🛠 Débloquons ${label}\n🔗 ${item.state.url}\n\nLa réponse de création ${request.lang} manque.\n${formatInspectionResult(s.candidates.length, s.readOk)}\n\nOuvre Prismic et vérifie aussi les brouillons et la release de migration. Tu peux répondre à ce message avec l’URL d’édition du document concerné.`,
      kb
    )
  } else if (
    op.target.startsWith('PUT https://migration.prismic.io/documents/')
  ) {
    await prompt(
      services,
      s,
      `🛠 ${label} : la réponse d’enregistrement des champs manque.\nJe peux réappliquer les champs validés sur le même document, sans recréer de fiche.`,
      new RecoveryKeyboard().text(
        '🔄 Réappliquer les champs',
        callback(s, 'retry')
      )
    )
  } else if (op.target === 'POST https://asset-api.prismic.io/assets') {
    await prompt(
      services,
      s,
      `🖼 ${label} : la réponse d’import d’un média manque.\nJe peux importer à nouveau le fichier déjà conservé. Si le premier import a réussi, un doublon restera dans la médiathèque ; aucune fiche n’est recréée par cette action.`,
      new RecoveryKeyboard().text(
        '🔄 Réimporter ce média',
        callback(s, 'retry')
      )
    )
  } else {
    await prompt(
      services,
      s,
      `⏸ ${label} : cette opération nécessite encore une vérification dans Prismic. Aucun renvoi automatique n’a été effectué.`
    )
  }

  return true
}

/** Explique ce que la lecture publique permet de conclure sur les candidats. */
function formatInspectionResult(
  candidateCount: number,
  readSucceeded: boolean
) {
  if (candidateCount) {
    return `J’ai trouvé ${candidateCount} correspondance(s) publiée(s), même en recherchant le lien d’origine. Choisis celle qui correspond à cette sélection.`
  } else if (readSucceeded) {
    return 'Je ne retrouve pas de version publiée. Cela ne prouve pas l’absence d’un brouillon.'
  }

  return 'La lecture Prismic a échoué. Je ne peux pas conclure que le document est absent.'
}
