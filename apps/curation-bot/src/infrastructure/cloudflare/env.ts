/** Bindings et configuration du Worker ; les secrets sont fournis par Cloudflare ou le fichier local de développement. */
export type Env = {
  /** Base D1 des fiches, actions, messages et écritures journalisées. */
  DB: D1Database
  /** Bucket R2 privé des extractions et médias intermédiaires. */
  BUCKET: R2Bucket
  /** Binding des instances durables, identifiées par fiche et génération. */
  CURATION: Workflow<{
    /** Identifiant de sélection à charger au début de l’instance. */
    id: string
    /** Version de l’exécution durable ; invalide les anciennes instances Workflow. */
    generation: number
  }>
  /** Secret d’accès à l’API Telegram ; ne doit jamais apparaître dans les logs. */
  TELEGRAM_BOT_TOKEN: string
  /** Secret vérifié sur les requêtes entrantes du webhook Telegram. */
  TELEGRAM_WEBHOOK_SECRET: string
  /** Compte Telegram autorisé à valider les actions et les reprises. */
  TELEGRAM_USER_ID: string
  /** Chat privé autorisé à piloter le bot et à recevoir ses notifications. */
  TELEGRAM_CHAT_ID: string
  /** Secret du service de génération éditoriale. */
  OPENAI_API_KEY: string
  /** Modèle demandé pour la rédaction et la résolution éditoriale. */
  OPENAI_MODEL: string
  /** Application Algolia contenant l’index des tags. */
  ALGOLIA_APP_ID?: string
  /** Index des tags utilisé pour rapprocher les concepts du catalogue. */
  ALGOLIA_TAGS_INDEX_NAME?: string
  /** Secret Algolia autorisant les opérations nécessaires à cet index. */
  ALGOLIA_TAGS_API_KEY?: string
  /** Secret du service d’extraction des pages. */
  CONTEXT_DEV_API_KEY: string
  /** Nom du repository Prismic ; délimite aussi le verrou de publication. */
  PRISMIC_REPOSITORY: string
  /** Secret autorisant les écritures de migration et de publication. */
  PRISMIC_WRITE_TOKEN: string
  /** Secret de lecture lorsqu’il est requis par le repository. */
  PRISMIC_ACCESS_TOKEN?: string
  /** Secret vérifié avant de traiter une notification Prismic. */
  PRISMIC_WEBHOOK_SECRET?: string
  /** Secret optionnel permettant de demander la reconstruction du site. */
  GITHUB_ACTIONS_TOKEN?: string
  /** Seule la valeur textuelle « true » autorise les écritures de publication. */
  PUBLISH_ENABLED: string
}
