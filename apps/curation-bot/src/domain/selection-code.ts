/** Reconnaît un numéro de chat compris entre 1 et 99, sans zéro initial. */
export const selectionCodePattern = /^[1-9]\d?$/

/** Signale que les 99 numéros sont encore réservés par des fiches inachevées. */
export class SelectionQueueFull extends Error {
  /** Conserve un message utilisable sans exposer les détails SQL. */
  constructor() {
    super(
      'La file contient déjà 99 liens à terminer. Termine ou annule un lien, puis renvoie ton message.'
    )
    this.name = 'SelectionQueueFull'
  }
}

/** Affiche le numéro du chat, avec repli pour un instantané antérieur à son attribution. */
export function selectionLabel(selection: {
  /** Identifiant technique stable, conservé pour les reprises et journaux. */
  id: string
  /** Numéro affiché lors du traitement ; conservé dans l’historique après réattribution. */
  code?: number | null
}): string {
  return String(selection.code ?? selection.id)
}
