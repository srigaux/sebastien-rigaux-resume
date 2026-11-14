import {
  type DocumentRequest,
  callback,
  creation,
  current,
  loadSession,
  prompt,
} from '@/features/recovery/session'

import { RecoveryKeyboard } from './buttons'
import { setRecovery } from './machine'
import type { RecoveryServices } from './ports'

/** Interprète un identifiant ou un lien Prismic uniquement en réponse à la question de récupération courante. */
export async function recoveryReply(
  services: RecoveryServices,
  replyId: number | undefined,
  text: string
): Promise<boolean> {
  const env = services.scope

  if (!replyId) {
    return false
  }

  const store = services.store
  const token = await store.cache<string>(
    `recovery-reply:${env.TELEGRAM_CHAT_ID}:${replyId}`
  )

  if (!token) {
    return false
  }

  const s = await loadSession(services, token)

  if (!s || s.mode === 'done' || !(await current(services, s))) {
    await services.send(
      '⌛ Cette question n’est plus active. Utilise /retry pour reprendre le dialogue de résolution.'
    )
    return true
  }

  let id: string | undefined

  try {
    const url = new URL(text.trim())

    if (
      url.protocol === 'https:' &&
      url.hostname === `${env.PRISMIC_REPOSITORY}.prismic.io`
    ) {
      id = /^\/builder\/pages\/([a-zA-Z0-9_-]{10,64})\/?$/.exec(
        url.pathname
      )?.[1]
    }
  } catch {
    /* Untrusted chat input must never be fetched. */
  }

  if (!creation(s.operation) || !id) {
    await services.send(
      '📝 Utilise l’URL d’édition de la fiche dans ton dépôt Prismic, pas le lien du site. Pour reprendre autrement : /retry.'
    )
    return true
  }

  const request = JSON.parse(s.operation.request) as DocumentRequest

  if (id === request.alternate_language_id) {
    await services.send(
      '🌐 Cet ID est celui de la fiche d’origine. Ouvre sa traduction dans le sélecteur de langue Prismic et envoie le lien de cette traduction.'
    )
    return true
  }

  setRecovery(s, { type: 'EXISTING', documentId: id })
  const translationLinkNotice = request.alternate_language_id
    ? `, liée à la fiche ${request.alternate_language_id}`
    : ('' as const)

  await prompt(
    services,
    s,
    `🔗 ${id}\nConfirmes-tu que cette fiche correspond à ${s.code ?? s.itemId}, en ${request.lang}${translationLinkNotice} ?\nJe ne peux pas lire ce brouillon avec la Content API. Je réutiliserai son ID pour compléter la proposition validée. Vérifie qu’il n’existe pas un autre brouillon de cette sélection dans la release.`,
    new RecoveryKeyboard().text(
      '✅ Oui, réutiliser cette fiche',
      callback(s, 'confirm')
    )
  )
  return true
}
