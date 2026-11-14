import type { Item } from '@/domain/model'

import type { Operation, Session } from './model'

/** Identités autorisées et repository nécessaires pour borner une récupération. */
export type RecoveryScope = {
  /** Chat privé autorisé à piloter le bot et à recevoir ses notifications. */
  TELEGRAM_CHAT_ID: string
  /** Compte Telegram autorisé à valider les actions et les reprises. */
  TELEGRAM_USER_ID: string
  /** Nom du repository Prismic ; délimite aussi le verrou de publication. */
  PRISMIC_REPOSITORY: string
}
/** Projection minimale d’un document Prismic utilisé comme candidat de rapprochement. */
export type RecoveryDocument = {
  /** Identifiant du document Prismic. */
  id: string
  /** Identifiant éditorial stable du document dans sa langue. */
  uid: string | null
  /** Code de langue du document Prismic. */
  lang: string
  /** Identifiants des traductions liées au document. */
  translations: string[]
  /** Adresse HTTP(S) de la ressource concernée. */
  url?: string
}
/** Clavier JSON du dialogue ; sa construction ne dépend pas de Telegram ni de grammY. */
export type RecoveryButtons = {
  /** Lignes de boutons sérialisables, sans dépendance au contexte grammY. */
  inline_keyboard: Array<
    Array<{
      /** Texte affiché à l’utilisateur, sans balisage de transport implicite. */
      text: string
      /** Commande compacte renvoyée par Telegram lors du clic. */
      callback_data: string
    }>
  >
}
/** Ports de lecture, de persistance et de présentation du dialogue de reprise. */
export type RecoveryServices = {
  /** Identités autorisées et repository visé par cette opération. */
  scope: RecoveryScope
  /** Accès limité aux opérations de persistance nécessaires à la récupération. */
  store: {
    /** Relit la fiche et valide son contexte avant de vérifier l’autorisation. */
    get(id: string): Promise<Item>
    /** Relit le statut et la réponse du journal pour détecter un changement depuis l’inspection. */
    operation(key: string): Promise<{
      /** État enregistré, interprété par le propriétaire du cycle de vie. */
      status: string
      /** Réponse journalisée ; une absence ne prouve pas que l’écriture a échoué. */
      response: string | null
    } | null>
    /** Lit une valeur temporaire uniquement si sa durée de validité n’est pas dépassée. */
    cache<T>(key: string): Promise<T | undefined>
    /** Sauvegarde une valeur JSON avec une durée de validité exprimée en millisecondes. */
    putCache(key: string, value: unknown, ttl: number): Promise<void>
    /** Retrouve la fiche qui possède actuellement le verrou du chat. */
    publicationBlocker(chat: string): Promise<Item | undefined>
    /** Acquiert le verrou ou confirme que cette fiche le possède déjà ; renvoie faux si une autre le détient. */
    tryLock(repository: string, id: string): Promise<boolean>
    /** Remet en file une fiche arrêtée seulement lorsqu’aucune écriture incertaine ne subsiste. */
    resumeParkedPublication(
      chat: string,
      id: string
    ): Promise<'queued' | 'blocked' | undefined>
  }
  /** Relit le propriétaire du verrou avant une décision de récupération. */
  lockOwner(repository: string): Promise<{
    /** Identifiant de la sélection propriétaire de cette ligne. */
    item_id: string
  } | null>
  /** Indique qu’une vérification asynchrone possède une lease encore valide. */
  busyCheck(id: string): Promise<boolean>
  /** Charge les écritures journalisées utiles au rapprochement de cette fiche. */
  operations(id: string): Promise<Operation[]>
  /** Indique si un suivi de publication existe pour la fiche. */
  publicationCheck(id: string): Promise<boolean>
  /** Réserve la vérification pour éviter une course avec le cron. */
  claimCheck(id: string): Promise<boolean>
  /** Acquitte la notification finale après son envoi et libère la lease de vérification. */
  completeNotification(id: string): Promise<void>
  /** Confirme atomiquement fiche, suivi, verrou et preuve du journal ; laisse la notification à reprendre tant qu’elle n’a pas réussi. */
  confirmPublication(item: Item): Promise<boolean>
  /** Libère la lease de vérification, sans autoriser d’écriture supplémentaire. */
  releaseCheck(id: string): Promise<void>
  /** Applique l’autorisation par comparaison atomique de la session, de la fiche et de l’opération. */
  resolve(session: Session, retry: boolean): Promise<boolean>
  /** Consomme la confirmation avant de libérer la file ; conserve l’écriture incertaine et les contenus existants. */
  skip(session: Session): Promise<boolean>
  /** Lit les candidats publiés du type demandé ; un résultat vide ne prouve pas l’absence d’un brouillon. */
  readDocuments(type: 'curated_link' | 'topic'): Promise<RecoveryDocument[]>
  /** Vérifie la disponibilité des deux documents attendus, sans réécrire leur contenu. */
  verifyPublication(item: Item): Promise<boolean>
  /** Envoie une nouvelle question et renvoie son identifiant Telegram. */
  send(text: string): Promise<{
    /** Identifiant du message Telegram envoyé ou déjà connu. */
    message_id: number
  }>
  /** Remplace le texte et les boutons de la question existante. */
  edit(messageId: number, text: string, buttons: RecoveryButtons): Promise<void>
  /** Journalise un échec de lecture en conservant la distinction entre absence et indisponibilité. */
  readFailed(id: string, error: unknown): void
  /** Journalise la résolution effectivement appliquée après succès de la transaction. */
  applied(session: Session): void
}
