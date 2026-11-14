import type {
  Catalog,
  Draft,
  Extraction,
  Item,
  MediaSet,
  State,
} from '@/domain/model'
import type { TagConcept } from '@/domain/tag-concepts'
import type { PublicationServices } from '@/features/publication/ports'
import type { Steps } from '@/features/shared/execution'

/** Étapes de préparation présentées dans la progression Telegram. */
export type AnalysisStage =
  | 'catalog'
  | 'duplicates'
  | 'extract'
  | 'canonical'
  | 'media'
  | 'generate'
  | 'tags'
/** Ports de préparation et de publication ; leur implémentation est assemblée à l’entrée Cloudflare. */
export type CurationServices = {
  /** Recherche les correspondances dans l’historique local et les liens publiés, sans approuver leur réutilisation. */
  duplicates(
    item: Item,
    url: string
  ): Promise<NonNullable<State['duplicateMatches']>>
  /** Extrait une page dans une étape durable et conserve les limites signalées par le fournisseur. */
  scrape(step: Steps, name: string, url: string): Promise<Extraction>
  /** Enregistre l’extraction sérialisée sous une clé R2 déterministe. */
  storeExtraction(key: string, extraction: Extraction): Promise<void>
  /** Relit dans R2 l’extraction déjà acquise, sans relancer la lecture distante. */
  loadExtraction(item: Item): Promise<Extraction>
  /** Télécharge les médias manquants et conserve les échecs pour une décision explicite d’omission. */
  collectMedia(
    step: Steps,
    prefix: string,
    extraction: Extraction,
    previous?: MediaSet
  ): Promise<MediaSet>
  /** Produit les textes bilingues et les concepts, sans publier ni approuver la proposition. */
  generate(
    item: Item,
    extraction: Extraction,
    catalog: Catalog
  ): Promise<{
    /** Proposition éditoriale bilingue à relire ou à publier. */
    draft: Draft
    /** Concepts extraits avec leurs preuves avant recherche dans le catalogue. */
    concepts: TagConcept[]
  }>
  /** Rapproche les concepts du catalogue ; propose de nouveaux tags uniquement lorsque les preuves le justifient. */
  resolveTags(
    item: Item,
    concepts: TagConcept[],
    catalog: Catalog,
    material: {
      /** Titre éditorial en texte simple. */
      title: string
      /** Résumé éditorial, soumis aux restrictions Markdown du domaine. */
      summary: string
      /** Contenu source utilisé comme preuve lors de la résolution des tags. */
      source: string
    }
  ): Promise<Pick<Draft, 'topics' | 'newTags'>>
  /** Met à jour la progression de préparation sans transformer une erreur Telegram en échec éditorial. */
  analysisNotice(item: Item, stage: AnalysisStage): Promise<void>
} & PublicationServices
