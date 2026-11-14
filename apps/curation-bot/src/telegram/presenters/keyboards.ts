import { InlineKeyboard } from 'grammy'

import { formats } from '@/domain/editorial'
import { type Action, type Catalog, type Item } from '@/domain/model'
import { tagProposalKey } from '@/domain/tags'
import { canAction } from '@/features/curation/machine'
import { formatLabels } from '@/telegram/presenters/format'

/** Encode fiche, révision et action dans le callback pour refuser les boutons d’une ancienne proposition. */
export function button(item: Item, kind: Action['kind'], value = '') {
  return `${item.id}:${item.state.revision}:${kind}:${value}`
}

/** Repères visuels optionnels des sources connues ; ils ne participent pas à leur identification métier. */
export const sourceEmojis: Record<string, string> = {
  'the-ai-report': '🤖',
  'tldr-ai': '🤖',
  'c-sharp-digest': '🟣',
  'dotnet-blog': '🟣',
  'kube-today': '☸️',
  learnkube: '☸️',
  'programming-digest': '💻',
  'tldr-dev': '💻',
  tldr: '💻',
  'bytes-dev': '🟨',
  'javascript-weekly': '🟨',
  'frontend-focus': '🎨',
  'css-weekly': '🎨',
  'react-status': '⚛️',
  'react-digest': '⚛️',
  'this-week-in-react': '⚛️',
}

/** Construit les actions de la fiche en partageant les gardes d’approbation et d’annulation avec la machine. */
export function keyboard(item: Item, cats: Catalog): InlineKeyboard {
  const kb = new InlineKeyboard()
  const showApproval =
    !item.state.choices?.length && ['review', 'source'].includes(item.status)

  if (item.state.choices?.length) {
    item.state.choices.forEach((url, i) =>
      kb
        .text(
          `${i + 1}. ${new URL(url).hostname}`,
          button(item, 'choose', String(i))
        )
        .row()
    )
  } else if (item.status === 'duplicate') {
    kb.text('✨ Créer une nouvelle proposition', button(item, 'continue')).row()
  } else if (showApproval) {
    const source = cats.sources.find(
      (entry) => entry.uid === item.state.sourceUid
    )
    let sourceLabel

    if (source) {
      sourceLabel = `${sourceEmojis[source.uid] ?? '📰'} ${source.name}`
    } else if (item.state.sourceUid) {
      sourceLabel = `🔎 ${item.state.sourceUid}`
    } else {
      sourceLabel = '🔎 Choisir la source'
    }

    kb.text(sourceLabel, button(item, 'sources'))
    kb.text(
      formatLabels[item.state.draft?.format ?? 'Other'],
      button(item, 'formats')
    ).row()
  } else if (item.status === 'error') {
    kb.text('Réessayer', button(item, 'resume')).row()
  }

  if (item.state.media?.failures.length) {
    kb.text('Réessayer les médias', button(item, 'resume'))
      .row()
      .text(
        'Continuer sans les médias indisponibles',
        button(item, 'omit-media')
      )
      .row()
  }

  if (showApproval) {
    kb.text('✍️ Corriger', `correct:${item.id}:${item.state.revision}`).row()
  }

  if (
    canAction(item, cats, { kind: 'cancel', revision: item.state.revision })
  ) {
    kb.text('🗑 Annuler', button(item, 'cancel'))
  }

  if (showApproval) {
    for (const [index, proposal] of (
      item.state.draft?.newTags ?? []
    ).entries()) {
      const accepted = item.state.acceptedTagProposals?.includes(
        tagProposalKey(proposal)
      )
      kb.row()
        .text(
          `${accepted ? '✅' : '➕'} ${proposal.fr.name.slice(0, 30)}`,
          button(item, 'tag-accept', String(index))
        )
        .text('Retirer', button(item, 'tag-reject', String(index)))
    }

    if (item.state.draft?.newTags?.length) {
      kb.row()
    }

    if (
      canAction(item, cats, { kind: 'approve', revision: item.state.revision })
    ) {
      kb.text('🚀 Publier', button(item, 'approve'))
    }
  }

  return kb
}

/** Présente les sources classées, le choix courant et l’option explicite sans source. */
export function sourceKeyboard(item: Item, cats: Catalog): InlineKeyboard {
  const kb = new InlineKeyboard()
  const ranking = item.state.draft?.sourceRanking
  const probabilities = new Map(
    ranking?.map((entry) => [entry.uid, entry.probability])
  )
  const sources = [...cats.sources].sort(
    (a, b) => (probabilities.get(a.uid) ?? 0) - (probabilities.get(b.uid) ?? 0)
  )

  for (const source of sources) {
    kb.text(
      `${sourceEmojis[source.uid] ?? '📰'} ${item.state.sourceUid === source.uid ? '✓ ' : ''}${source.name}`,
      button(item, 'source', source.id)
    ).row()
  }

  const noSourceCheckmark =
    item.state.sourceUid === null || item.state.sourceUid === undefined
      ? ('✓ ' as const)
      : ('' as const)

  return kb.text(`${noSourceCheckmark}Aucun`, button(item, 'source', 'none'))
}

/** Présente les formats classés et leurs scores sans assimiler une suggestion du modèle à une validation humaine. */
export function formatKeyboard(item: Item): InlineKeyboard {
  const probabilities = new Map(
    item.state.draft?.formatRanking?.map((entry) => [
      entry.format,
      entry.probability,
    ])
  )
  const ordered = formats
    .filter((format) => format !== 'Other')
    .sort((a, b) => (probabilities.get(a) ?? 0) - (probabilities.get(b) ?? 0))
  const kb = new InlineKeyboard()

  for (const format of [...ordered, 'Other' as const]) {
    let selectionMark = ''

    if (item.state.draft?.format === format) {
      selectionMark = '✓ '
    }

    kb.text(
      `${selectionMark}${formatLabels[format]}`,
      button(item, 'format', format)
    ).row()
  }

  return kb
}
