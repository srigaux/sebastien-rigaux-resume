import { InlineKeyboard } from 'grammy'
import type { InputRichMessage } from 'grammy/types'

import type { Diagnostic } from '@/domain/diagnostic'
import type { Item } from '@/domain/model'
import { publicationStarted } from '@/features/publication/machine'

import { keyboard } from './keyboards'
import { linkHeading } from './labels'

/** Instantané d’incident conservé par ID technique et référence de message. */
export type Incident = {
  /** Présentation réellement envoyée ; absent pour les anciens messages texte. */
  presentation?: 'rich'

  /** En-tête stable, même après recyclage du numéro. */
  heading: string
  /** Version de la proposition concernée. */
  revision: number
  /** Identifiant technique pour les logs. */
  itemId: string
  /** Génération de l’exécution concernée. */
  generation: number
  /** Explication de compatibilité pour les anciens échecs. */
  error: string
  /** Diagnostic original disponible. */
  diagnostic?: Diagnostic
  /** Boutons autorisés au moment de l’incident ; les handlers revalident l’état courant. */
  buttons: Array<
    Array<{
      /** Libellé affiché. */
      text: string
      /** Référence stable revalidée à chaque clic. */
      callback_data: string
    }>
  >
}

/** Fige l’incident avant envoi, indépendamment des futures révisions. */
export function incidentFor(item: Item): Incident {
  const controls = incidentActions(item)

  return {
    heading: linkHeading(item),
    revision: item.state.revision,
    itemId: item.id,
    generation: item.state.diagnostic?.generation ?? item.generation,
    error: item.state.error ?? 'Traitement interrompu.',
    diagnostic: item.state.diagnostic,
    buttons: controls.inline_keyboard as Incident['buttons'],
  }
}

/** Compose un diagnostic borné avec offsets UTF-16, sans découper le bloc technique. */
export function incidentMessage(incident: Incident, expanded = false) {
  const d = incident.diagnostic
  const lines = [
    incident.heading,
    `❌ Traitement interrompu · version ${incident.revision}`,
    '',
    d?.cause ?? incident.error,
  ]

  if (d) {
    lines.push(`${d.provider} · ${d.errorType}`, `Étape : ${d.operation}`)

    if (d.httpStatus) {
      lines.push(`HTTP ${d.httpStatus}`)
    }

    if (d.attempt) {
      lines.push(`Tentative ${d.attempt}/${d.maxAttempts ?? d.attempt}`)
    }
  }

  lines.push(
    '',
    'Choisis une action ci-dessous. Les étapes enregistrées sont conservées.'
  )
  const text = truncateDiagnostic(lines.join('\n'), 2400)

  if (!expanded) {
    return { text, entities: [] }
  }

  const details = truncateDiagnostic(
    [
      `Lien : ${incident.itemId}`,
      `Génération : ${incident.generation}`,
      `Trace : ${incident.itemId}-g${incident.generation}`,
      `Date : ${d?.occurredAt ?? 'indisponible'}`,
      `Motif : ${d?.reasonCode ?? 'inconnu'}`,
      `Requête : ${d?.requestId ?? 'indisponible'}`,
      d?.stack ?? 'Pile indisponible pour cet incident.',
    ].join('\n'),
    1500
  )
  return {
    text: `${text}\n\n${details}`,
    entities: [
      { type: 'pre' as const, offset: text.length + 2, length: details.length },
    ],
  }
}

/** Ajoute un bouton d’inspection qui cible cet incident et non son numéro réutilisable. */
export function incidentKeyboard(incident: Incident, expanded = false) {
  return new InlineKeyboard(incident.buttons)
    .row()
    .text(
      expanded ? 'Réduire' : 'Détails techniques',
      expanded ? 'diagnostic:hide' : 'diagnostic:show'
    )
}

/** Une écriture commencée impose l’inspection plutôt qu’une reprise directe. */
function incidentActions(item: Item) {
  if (publicationStarted(item.state)) {
    return new InlineKeyboard().text(
      'Examiner la publication',
      `recover-open:${item.id}`
    )
  }

  return keyboard(item, { topics: [], sources: [] })
}

/** Borne les unités UTF-16 sans couper un emoji avant de calculer les entités. */
function truncateDiagnostic(value: string, limit: number) {
  const truncated = value.slice(0, limit)

  if (/[\uD800-\uDBFF]$/.test(truncated)) {
    return truncated.slice(0, -1)
  }

  return truncated
}

/** Présente la cause immédiatement et conserve la trace complète dans un détail natif repliable. */
export function richIncidentMessage(incident: Incident): InputRichMessage {
  const compact = incidentMessage(incident)
  const expanded = incidentMessage(incident, true)
  const details = expanded.text.slice(compact.text.length + 2)
  return {
    blocks: [
      {
        type: 'paragraph',
        text: {
          type: 'bold',
          text: `❌ Traitement interrompu · version ${incident.revision}`,
        },
      },
      { type: 'paragraph', text: compact.text.split('\n').slice(3).join('\n') },
      {
        type: 'details',
        summary: 'Détails techniques',
        blocks: [{ type: 'pre', text: details }],
      },
    ],
    skip_entity_detection: true,
  }
}
