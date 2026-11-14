import type { Rejection } from '@/features/curation/reducer'

/** Traduit un refus métier en instruction utile à l’utilisateur, sans dépendance réseau ni mutation. */
export function rejectionText(reason: Rejection, item: { id: string }): string {
  return {
    stale: 'Cette proposition n’est plus active.',
    uncertain: `⏸ Une réponse d’écriture Prismic manque. Relancer pourrait créer un doublon : la reprise attend une réconciliation. Vérifie le brouillon dans la release de migration Prismic, puis fais rapprocher son ID avec le journal de la fiche ${
      item.id
    }. Les liens en file sont conservés. /reset ne peut pas résoudre cette incertitude.`,
    locked:
      '🔒 La migration a déjà commencé : je conserve les documents et ta file pour éviter une publication incomplète. Une réconciliation dans Prismic est nécessaire avant toute annulation ; /retry ne pourra continuer qu’une fois les écritures incertaines résolues.',
    unknownUrl: 'Lien inconnu.',
    unknownImage: 'Image inconnue.',
    unknownFormat: 'Type inconnu. Rouvrez la liste des types.',
    unknownSource: 'Source inconnue. Rouvrez la liste des sources.',
    unknownTag: 'Proposition de tag inconnue.',
    tagsPending: 'Les nouveaux tags doivent être résolus avant publication.',
    mediaUnresolved:
      'Les éventuels médias indisponibles doivent être résolus avant validation.',
    instructionTooLong: 'Consigne trop longue (8 000 caractères maximum).',
    invalidAction: 'Cette action ne correspond pas à l’étape actuelle.',
    extractionMissing: 'Extraction enregistrée introuvable.',
  }[reason]
}
