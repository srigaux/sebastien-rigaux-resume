import { FormattedString as F } from '@grammyjs/parse-mode'

import type { QueueRow } from '@/domain/projections'
import { selectionLabel } from '@/domain/selection-code'

import { type MessagePayload, join } from './message'

/** Nombre maximal de sélections affichées par page de file. */
export const QUEUE_PAGE_SIZE = 8
/** Réexporte la projection de lecture commune au repository et au presenter de file. */
export type { QueueRow } from '@/domain/projections'

function label(row: QueueRow): [string, string] {
  if (row.status === 'publication_pending') {
    if (row.publication_check_status === 'attention') {
      return [
        '⚠️ À résoudre',
        `Action disponible dans le bot · /retry ${selectionLabel(row)}`,
      ]
    }

    return [
      '🚀 Mise en ligne',
      'Vérification des versions française et anglaise',
    ]
  }

  if (row.status === 'error') {
    return [
      '⚠️ À reprendre',
      `Traitement en pause · /retry ${selectionLabel(row)}`,
    ]
  }

  if (row.status === 'waiting_publish_slot') {
    const publicationAvailabilityLabel = row.blocked
      ? ('Publication après résolution du blocage Prismic' as const)
      : ('Publication automatique dès que Prismic est disponible' as const)

    return ['✅ Validés, prêts à publier', publicationAvailabilityLabel]
  }

  if (row.status === 'review') {
    return ['👀 À valider', 'Ta proposition attend ta réponse dans Telegram']
  }

  if (row.status === 'source') {
    return ['👀 À valider', 'Choix de la source attendu']
  }

  if (row.status === 'choose') {
    return ['👀 À valider', 'Choisis le lien à préparer']
  }

  if (row.status === 'duplicate') {
    return ['👀 À valider', 'Doublon détecté : continuer ou annuler ?']
  }

  if (row.status === 'publishing') {
    return ['🚀 Mise en ligne', 'Envoi des versions française et anglaise']
  }

  if (row.active) {
    return ['✍️ En préparation', 'Je prépare la proposition']
  }

  return ['📥 À préparer', 'Dans l’ordre de réception']
}

function title(row: QueueRow) {
  const text = row.title?.trim().replace(/\s+/g, ' ')

  if (text) {
    return text.slice(0, 110)
  }

  try {
    const url = new URL(row.url ?? '')

    if (['http:', 'https:'].includes(url.protocol)) {
      return `${url.hostname}${url.pathname === '/' ? '' : url.pathname}`.slice(
        0,
        110
      )
    }
  } catch {
    /* Legacy incomplete state. */
  }

  return 'Lien sans titre pour le moment'
}

/** Compose le texte, les entités et les métadonnées de pagination d’une page de file. */
export function queueMessage(rows: QueueRow[], page: number) {
  if (!rows.length) {
    const emptyQueueNotice =
      page === 1
        ? ('📭 Ta file est vide.\nEnvoie-moi un lien pour préparer une nouvelle sélection.' as const)
        : ('Cette page est vide. Reviens à /queue pour voir les liens en attente.' as const)

    return {
      text: emptyQueueNotice,
      entities: [],
      pages: 1,
    }
  }

  const total = rows[0].total_count
  const groups = new Map<string, Array<string | MessagePayload>>()

  for (const row of rows) {
    const [group, status] = label(row)
    const entries = groups.get(group) ?? []
    entries.push(join([F.b(title(row)), status, F.code(selectionLabel(row))]))
    groups.set(group, entries)
  }

  const pages = Math.ceil(total / QUEUE_PAGE_SIZE)
  const blockedQueueNotice = rows[0].blocked
    ? [
        '💡 Une publication attend une décision dans le bot. Tu peux continuer à préparer et valider les autres liens ; leur publication attendra la résolution du blocage.',
      ]
    : []

  const paginationNotice: string[] =
    pages > 1
      ? [`Page ${page}/${pages} · /queue ${page < pages ? page + 1 : 1}`]
      : []

  const payload = join(
    [
      F.b(`📚 Ta file · ${total} lien${total > 1 ? 's' : ''}`),
      join(
        [...groups].map(([group, entries]) =>
          join([group, join(entries, '\n\n────────────\n\n')], '\n\n')
        ),
        '\n\n────────────\n\n'
      ),
      ...blockedQueueNotice,
      'Pour valider ou corriger, utilise la dernière proposition.\nPour retirer un lien validé en attente : /cancel suivi de son identifiant.',
      ...paginationNotice,
    ],
    '\n\n'
  )
  return { ...payload, pages }
}
