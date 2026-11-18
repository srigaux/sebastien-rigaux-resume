import type { Item, Stage } from '@/domain/model'
import { selectionLabel } from '@/domain/selection-code'

/** Vocabulaire commun aux commandes et aux notifications. */
export const stageLabels: Record<Stage, string> = {
  queued: 'En attente de préparation',
  choose: 'Lien à choisir',
  duplicate: 'Doublon à examiner',
  source: 'Prêt à relire',
  review: 'Prêt à relire',
  error: 'Intervention nécessaire',
  publishing: 'Publication en cours',
  publication_pending: 'Confirmation Prismic en attente',
  waiting_publish_slot: 'Validé — en attente de Prismic',
  done: 'Publié dans Prismic',
  cancelled: 'Annulé',
}

/** Identifie le lien même lorsque plusieurs traitements se suivent dans le chat. */
export function linkHeading(item: Item): string {
  return `#${selectionLabel(item)} · ${item.state.draft?.fr.title ?? new URL(item.state.url).hostname}`
}

/** Retire l’identité répétée en tête d’un suivi ; conserve les autres lignes et les anciens titres sauvegardés. */
export function withoutLinkHeading(text: string): string {
  return text.replace(/^#[^\n]+ · [^\n]+\n*/, '')
}
