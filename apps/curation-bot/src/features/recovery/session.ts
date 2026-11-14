import { RecoveryKeyboard } from './buttons'
import { type Operation, type Session, sessionSchema } from './model'
import type { RecoveryScope, RecoveryServices } from './ports'

/** Partie utile d’une réponse conservée dans le journal d’écriture. */
export type SavedResponse = {
  /** Code HTTP de la réponse journalisée, utilisé pour reconnaître les conflits Prismic. */
  status: number
  /** Corps de réponse conservé sous forme de texte JSON. */
  body: string
}

/** Projection de la requête de création permettant de retrouver le document attendu. */
export type DocumentRequest = {
  /** Type de contenu Prismic attendu, par exemple un lien ou un tag. */
  type?: string
  /** Code de langue du document Prismic. */
  lang: string
  /** Identifiant éditorial stable du document dans sa langue. */
  uid: string
  /** Identifiant de la traduction déjà créée, à lier au nouveau document. */
  alternate_language_id?: string
}

/** Durée de validité d’une session de récupération, en millisecondes. */
export const ttl = 60 * 60 * 1000

/** Construit la clé de cache d’une session dans le chat autorisé. */
export const sessionKey = (env: RecoveryScope, token: string) =>
  `recovery:${env.TELEGRAM_CHAT_ID}:${token}`

/** Encode le token de session dans le bouton pour refuser les dialogues périmés. */
export const callback = (s: Session, action: string) =>
  `recover:${s.token}:${action}`

/** Identifie les créations de documents dont une réponse perdue exige une vérification humaine renforcée. */
export const creation = (op: Operation) =>
  op.target === 'POST https://migration.prismic.io/documents'

/** Reconnaît le refus Prismic signalant une traduction existante ; interdit d’autoriser sa recréation par un constat d’absence. */
export function conflict(op: Operation) {
  try {
    const saved = JSON.parse(op.response ?? 'null') as SavedResponse | null
    return (
      creation(op) &&
      op.status === 'done' &&
      saved?.status === 400 &&
      (JSON.parse(saved.body) as { message?: string }).message ===
        "There is already an existing translation in this language for the document referenced in 'alternate_language_id'"
    )
  } catch {
    return false
  }
}

/** Sauvegarde une session normalisée et ses index de réponse ; une session terminée ne réarme pas le token courant. */
export async function persist(services: RecoveryServices, s: Session) {
  const env = services.scope
  const store = services.store
  await store.putCache(sessionKey(env, s.token), sessionSchema.parse(s), ttl)

  if (s.mode !== 'done') {
    await store.putCache(`recovery-current:${s.itemId}`, s.token, ttl)
  }

  await store.putCache(
    `recovery-reply:${env.TELEGRAM_CHAT_ID}:${s.messageId}`,
    s.token,
    ttl
  )
}

/** Édite la question de récupération puis persiste sa session et ses références de réponse. */
export async function prompt(
  services: RecoveryServices,
  s: Session,
  text: string,
  kb = new RecoveryKeyboard()
) {
  if (
    s.mode === 'inspect' &&
    !s.operation.target.endsWith('/migration-release/publish')
  ) {
    kb.row().text('⏭️ Continuer la file', callback(s, 'skip'))
  }

  await services.edit(s.messageId, text, kb)

  await persist(services, s)
}

/** Vérifie que token, opération, génération, révision et verrou correspondent encore à la situation observée. */
export async function current(services: RecoveryServices, s: Session) {
  const env = services.scope
  const store = services.store
  const item = await store.get(s.itemId)
  const op = await store.operation(s.operation.key)
  const token = await store.cache<string>(`recovery-current:${s.itemId}`)
  const lock = await services.lockOwner(env.PRISMIC_REPOSITORY)
  return (
    token === s.token &&
    (!lock || lock.item_id === item.id) &&
    item.chat_id === env.TELEGRAM_CHAT_ID &&
    !item.active &&
    ['error', 'publication_pending'].includes(item.status) &&
    item.generation === s.generation &&
    item.state.revision === s.revision &&
    op?.status === s.operation.status &&
    op?.response === s.operation.response
  )
}

/** Restaure uniquement une session conforme au schéma ; une valeur de cache invalide est traitée comme absente. */
export async function loadSession(services: RecoveryServices, token: string) {
  const saved = await services.store.cache<unknown>(
    sessionKey(services.scope, token)
  )
  const parsed = sessionSchema.safeParse(saved)
  return parsed.success ? parsed.data : undefined
}
