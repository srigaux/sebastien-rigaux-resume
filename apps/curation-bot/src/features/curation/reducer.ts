import { formats } from '@/domain/editorial'
import type { Action, Catalog, Extraction, Item } from '@/domain/model'
import { explicitSource } from '@/domain/sources'
import { pendingTagProposals, tagProposalKey } from '@/domain/tags'
import { publicationStarted } from '@/features/publication/machine'

/** Effets demandés par une transition de relecture et exécutés après sa validation. */
export type CurationCommand =
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'retryMedia'
    }
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'rememberSource'
      /** UID de source à mémoriser ; null représente le choix explicite sans source. */
      uid: string | null
    }
/** Faits externes déjà lus par l’adaptateur pour conserver une décision pure et testable. */
export type ActionFacts = {
  /** Résultat de lecture du journal ; vrai interdit la reprise automatique d’une écriture commencée. */
  pendingWrite?: boolean
  /** Contenu déjà extrait, nécessaire pour vérifier un choix d’image. */
  extraction?: Extraction
}
/** Motifs métier de refus d’une action, traduits séparément par les presenters. */
export type Rejection =
  | 'stale'
  | 'uncertain'
  | 'locked'
  | 'unknownUrl'
  | 'unknownImage'
  | 'unknownFormat'
  | 'unknownSource'
  | 'unknownTag'
  | 'tagsPending'
  | 'mediaUnresolved'
  | 'instructionTooLong'
  | 'invalidAction'
  | 'extractionMissing'
/** Résultat discriminé d’une décision : refus motivé ou nouvelle fiche accompagnée de ses effets. */
export type ActionDecision =
  | {
      /** Indique si la transition est autorisée ; détermine la branche du résultat. */
      accepted: false
      /** Motif expliquant le refus ou l’échec, sans autoriser automatiquement une reprise. */
      reason: Rejection
    }
  | {
      /** Indique si la transition est autorisée ; détermine la branche du résultat. */
      accepted: true
      /** Nouvelle fiche issue de la décision, sans mutation de la fiche d’entrée. */
      item: Item
      /** Effets à exécuter par l’adaptateur après acceptation de la transition. */
      commands: CurationCommand[]
    }

/** Applique les règles éditoriales à une copie de la fiche. Les médias et autres écritures sont décrits par des commandes, pas exécutés ici. */
export function reduceAction(
  current: Item,
  cats: Catalog,
  action: Action,
  facts: ActionFacts = {}
): ActionDecision {
  const item = structuredClone(current)
  const commands: CurationCommand[] = []
  const s = item.state

  if (action.revision !== s.revision) {
    return { accepted: false, reason: 'stale' }
  }

  if (
    action.kind === 'resume' &&
    (item.status === 'error' ||
      item.status === 'waiting_publish_slot' ||
      (!publicationStarted(s) && Boolean(s.media?.failures.length)))
  ) {
    if (publicationStarted(s)) {
      const pending = facts.pendingWrite

      if (pending) {
        return { accepted: false, reason: 'uncertain' }
      }
    }

    // If an external write is uncertain, replay protection will stop it again.
    // A publish that went live despite a lost response can be reconciled.
    s.error = undefined

    if (!publicationStarted(s) && s.media?.failures.length) {
      commands.push({ type: 'retryMedia' })
      s.revisionNote = 'Médias actualisés.'
      s.revision++
      s.approvedRevision = undefined
    }

    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (publicationStarted(s)) {
    return { accepted: false, reason: 'locked' }
  }

  if (action.kind === 'cancel') {
    item.status = 'cancelled'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'choose' && s.choices?.length) {
    const url = s.choices[Number(action.value)]

    if (!url) {
      return { accepted: false, reason: 'unknownUrl' }
    }

    s.url = url
    delete s.choices
    s.revision++
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'continue' && item.status === 'duplicate') {
    delete s.duplicateMatches
    s.revision++
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'omit-media' && s.media?.failures.length) {
    s.mediaOmissions = [
      ...(s.mediaOmissions ?? []),
      ...s.media.failures.map((f) => f.url),
    ]
    s.media.failures = []
    s.revisionNote = 'Médias indisponibles omis.'
    s.revision++
    s.approvedRevision = undefined
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'images' && s.draft) {
    s.reviewMenu = 'images'

    s.revision++
    s.approvedRevision = undefined
    item.status = 'review'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'image' && s.draft && s.media) {
    const extraction = facts.extraction

    if (!extraction) {
      return { accepted: false, reason: 'extractionMissing' }
    }

    const selected =
      action.value === 'none'
        ? undefined
        : extraction.imageUrls[Number(action.value)]

    if (action.value !== 'none' && !selected) {
      return { accepted: false, reason: 'unknownImage' }
    }

    s.reviewMenu = 'proposal'

    s.revisionReceiptKey = action.receiptKey
    s.revisionNote = selected ? 'Image modifiée.' : 'Image retirée.'
    s.imageChoice = selected
    s.imagePending = Boolean(selected)

    if (!selected) {
      if (s.media.image) {
        s.mediaOmissions = [...(s.mediaOmissions ?? []), s.media.image.url]
      }

      delete s.media.image
    }

    s.media.failures = s.media.failures.filter((f) => f.kind !== 'image')
    s.needsRevision = Boolean(selected)
    s.revision++
    s.approvedRevision = undefined
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'formats' && s.draft) {
    s.reviewMenu = 'formats'

    s.sourceEditMessageId = s.proposalMessageId
    s.revision++
    s.approvedRevision = undefined
    item.status = 'review'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'format' && s.draft) {
    const format = formats.find((candidate) => candidate === action.value)

    if (!format) {
      return { accepted: false, reason: 'unknownFormat' }
    }

    s.draft.format = format
    s.confirmedFormat = format
    s.reviewMenu = 'proposal'

    s.revisionNote = 'Type de la ressource modifié.'
    s.revision++
    s.approvedRevision = undefined
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'sources' && s.draft) {
    s.reviewMenu = 'sources'

    s.sourceEditMessageId = s.proposalMessageId
    s.revision++
    s.approvedRevision = undefined
    item.status = 'source'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'source' && s.draft) {
    const source = cats.sources.find(
      (candidate) => candidate.id === action.value
    )

    if (action.value !== 'none' && !source) {
      return { accepted: false, reason: 'unknownSource' }
    }

    s.sourceUid = source?.uid ?? null
    commands.push({ type: 'rememberSource', uid: s.sourceUid })
    s.revisionNote = 'Source de découverte modifiée.'
    s.reviewMenu = 'proposal'

    s.revision++
    s.approvedRevision = undefined
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (
    (action.kind === 'tag-accept' || action.kind === 'tag-reject') &&
    s.draft &&
    ['review', 'source'].includes(item.status)
  ) {
    const index = Number(action.value)
    const proposal = Number.isInteger(index)
      ? s.draft.newTags?.[index]
      : undefined

    if (!proposal) {
      return { accepted: false, reason: 'unknownTag' }
    }

    if (action.kind === 'tag-accept') {
      s.acceptedTagProposals = [
        ...new Set([
          ...(s.acceptedTagProposals ?? []),
          tagProposalKey(proposal),
        ]),
      ]
    } else {
      s.draft.newTags!.splice(index, 1)
    }

    s.revision++
    s.approvedRevision = undefined

    s.sourceEditMessageId = s.proposalMessageId
    s.revisionNote =
      action.kind === 'tag-accept'
        ? 'Nouveau tag accepté.'
        : 'Proposition de tag retirée.'
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (action.kind === 'approve') {
    if (s.draft && pendingTagProposals(s.draft, s.acceptedTagProposals)) {
      return { accepted: false, reason: 'tagsPending' }
    }

    if (
      !['review', 'source'].includes(item.status) ||
      !s.draft ||
      s.media?.failures.length
    ) {
      return { accepted: false, reason: 'mediaUnresolved' }
    }

    // Also allow publication of older fiches that were awaiting a source.
    if (s.sourceUid === undefined) {
      s.sourceUid = null
    }

    s.reviewMenu = 'proposal'

    s.approvedRevision = s.revision
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  if (
    action.kind === 'revise' &&
    action.text &&
    s.draft &&
    ['review', 'source', 'error'].includes(item.status)
  ) {
    const source = explicitSource(
      `source: ${action.text.replace(/^source\s*:\s*/i, '')}`,
      cats
    )

    if (
      source !== undefined &&
      (item.status === 'source' || /^source\s*:/i.test(action.text))
    ) {
      s.sourceUid = source
      s.revisionNote = 'Source de découverte modifiée.'
      s.reviewMenu = 'proposal'
    } else {
      if (action.text.length > 8000) {
        return { accepted: false, reason: 'instructionTooLong' }
      }

      s.instructions.push(action.text)
      s.needsRevision = true
    }

    s.reviewMenu = 'proposal'

    s.revisionReceiptKey = action.receiptKey
    s.revision++
    s.approvedRevision = undefined
    item.status = 'queued'
    return { accepted: true, item, commands }
  }

  return { accepted: false, reason: 'invalidAction' }
}
