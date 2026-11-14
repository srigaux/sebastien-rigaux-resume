/** Projection de lecture paginée ; évite de restaurer un parcours pour afficher la file. */
export type QueueRow = {
  /** Référence courte affichée et saisie dans le chat, attribuée à la lecture pour les anciennes fiches. */
  code?: number | null
  /** Identifiant de sélection utilisable dans les commandes de file. */
  id: string
  /** État enregistré, interprété par le propriétaire du cycle de vie. */
  status: string
  /** Projection D1 : 1 si la fiche occupe le créneau conversationnel, 0 sinon. */
  active: number
  /** Titre éditorial en texte simple. */
  title: string | null
  /** Adresse HTTP(S) de la ressource concernée. */
  url: string | null
  /** État du suivi asynchrone ; absent si aucun suivi n’a été créé. */
  publication_check_status: string | null
  /** Nombre total de fiches correspondant au filtre, avant pagination. */
  total_count: number
  /** Projection D1 : signale la fiche qui retient le verrou de publication. */
  blocked: number
}
