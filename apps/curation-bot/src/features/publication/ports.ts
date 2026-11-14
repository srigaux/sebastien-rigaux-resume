import type { Catalog, Item, PublicationStage, State } from '@/domain/model'
import type { Steps } from '@/features/shared/execution'

/** Ports du cas d’usage de publication, indépendants de la rédaction et des SDK externes. */
export type PublicationServices = {
  /** Autorisation d’exécuter les écritures de publication, fournie par la configuration. */
  publicationEnabled: boolean
  /** Exécute une opération avec des reprises durables bornées et des délais mémorisés par le Workflow. */
  retry<T>(step: Steps, name: string, task: () => Promise<T>): Promise<T>
  /** Persiste ensemble le contexte et son statut de recherche ; l’appelant doit déjà posséder la fiche active. */
  save(item: Item): Promise<void>
  /** Met à jour le message de progression de publication, séparément de la confirmation du site déployé. */
  publicationNotice(
    item: Item,
    stage?: boolean | PublicationStage,
    detail?: string
  ): Promise<void>
  /** Exige le verrou du repository avant toute migration ; empêche deux sélections de partager la même release. */
  lock(item: Item): Promise<boolean>
  /** Libère le verrou uniquement si la sélection en est toujours propriétaire. */
  unlock(item: Item): Promise<void>
  /** Relit le catalogue pour valider les références juste avant la première écriture. */
  freshCatalog(item: Item): Promise<Catalog>
  /** Crée ou met à jour les médias, tags et documents FR/EN avec un journal de chaque écriture. */
  migrate(
    item: Item,
    catalog: Catalog,
    progress: (stage: PublicationStage, detail?: string) => Promise<void>
  ): Promise<{
    /** Identifiants des documents FR et EN obtenus après migration. */
    ids: string[]
    /** Identifiants des nouveaux tags créés ou retrouvés pendant la migration. */
    tagIds: string[]
    /** Identifiants Prismic des médias téléversés pour cette sélection. */
    mediaIds: NonNullable<State['mediaIds']>
  }>
  /** Envoie la demande de publication de la release ; une acceptation HTTP ne confirme pas la visibilité des documents. */
  publish(item: Item): Promise<unknown>
  /** Recherche les écritures de documents déjà engagées pour décider si un refus de média permet encore un retour en relecture. */
  documentWrites(item: Item): Promise<boolean>
  /** Recherche une demande de publication sans réponse journalisée ; interdit son renvoi aveugle. */
  pendingPublicationWrite(item: Item): Promise<boolean>
  /** Enregistre le suivi asynchrone sans réinitialiser un budget épuisé ni une confirmation acquise. */
  schedulePublicationCheck(
    item: Item,
    status: 'requesting' | 'accepted' | 'unknown' | 'attention'
  ): Promise<void>
  /** Émet uniquement des métadonnées de diagnostic sélectionnées, sans contenu éditorial ni secret. */
  log(
    event: string,
    fields: Record<string, string | number | boolean | undefined>,
    level?: 'info' | 'warn'
  ): void
}
