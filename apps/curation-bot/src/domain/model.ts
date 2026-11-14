import type { z } from 'zod'

import type { draftSchema, formats } from '@/domain/editorial'

import type { stateSchema } from './state'

/** Proposition bilingue enrichie des indications de relecture et de classement du modèle. */
export type Draft = z.infer<typeof draftSchema> & {
  /** Explication éditoriale de la correction apportée à cette version. */
  revisionNote?: string | null
  /** Classement des formats pour aider au choix dans le menu. */
  formatRanking?: Array<{
    /** Format éditorial choisi dans la liste autorisée. */
    format: (typeof formats)[number]
    /** Score de classement proposé par le modèle, sans valeur d’approbation humaine. */
    probability: number
  }>
  /** Classement des sources ; le choix explicite de l’utilisateur reste prioritaire. */
  sourceRanking?: Array<{
    /** Identifiant éditorial stable du document dans sa langue. */
    uid: string
    /** Score de classement proposé par le modèle, sans valeur d’approbation humaine. */
    probability: number
  }>
}

/** Projection éditoriale d’un tag ou d’une source du catalogue Prismic. */
export type Entry = {
  /** Identifiant du document Prismic. */
  id: string
  /** Identifiant éditorial stable du document dans sa langue. */
  uid: string
  /** Libellé éditorial destiné à la lecture humaine. */
  name: string
  /** Libellé anglais, lorsqu’une traduction du catalogue est disponible. */
  englishName?: string
  /** Adresse HTTP(S) de la ressource concernée. */
  url?: string
  /** Définition éditoriale utilisée pour distinguer les concepts proches. */
  description?: string
  /** Autres noms reconnus pour retrouver le même concept. */
  aliases?: string[]
  /** Signale une entrée mise en avant dans le catalogue. */
  highlighted?: boolean
  /** Famille éditoriale du tag. */
  category?: string
  /** État enregistré, interprété par le propriétaire du cycle de vie. */
  status?: string
}

/** Catalogue des références utilisables pour rédiger et valider une sélection. */
export type Catalog = {
  /** Tags existants associés à la sélection ou disponibles dans le catalogue. */
  topics: Entry[]
  /** Sources éditoriales disponibles pour attribuer le lien. */
  sources: Entry[]
}

/** Résultat sérialisable de la lecture d’une page, avec ses limites et ses médias candidats. */
export type Extraction = {
  /** Adresse HTTP(S) de la ressource concernée. */
  url: string
  /** Contenu extrait, conservé avec sa structure Markdown. */
  markdown: string
  /** Métadonnées brutes du fournisseur, inspectées avant toute utilisation. */
  metadata: Record<string, unknown>
  /** Identifiant fournisseur permettant de corréler l’extraction avec ses logs. */
  requestId?: string
  /** Signale une extraction partielle dont les limites doivent rester visibles. */
  partial: boolean
  /** Indique que le contenu a été raccourci avant son traitement éditorial. */
  truncated?: boolean
  /** Auteur identifié avec un extrait du contenu qui justifie cette attribution. */
  author?: {
    /** Nom de l’auteur explicitement attribué par le contenu source. */
    name: string
    /** Extrait source vérifiable qui étaye l’attribution ou le concept proposé. */
    evidence: string
  }
  /** Images candidates extraites de la page, dans leur ordre de préférence. */
  imageUrls: string[]
  /** Adresse de l’icône du site, lorsqu’elle est disponible. */
  iconUrl?: string
}

/** Média validé et stocké dans R2 avant son éventuel envoi à Prismic. */
export type Media = {
  /** Adresse HTTP(S) de la ressource concernée. */
  url: string
  /** Clé de l’objet média dans le bucket R2 privé. */
  key: string
  /** Type MIME validé du fichier média. */
  mime: string
  /** Nom transmis lors de l’envoi du média à Prismic. */
  filename: string
  /** Taille du média en octets. */
  size: number
}

/** Médias prêts à l’emploi et échecs encore soumis à la décision humaine. */
export type MediaSet = {
  /** Image principale sélectionnée pour illustrer le lien. */
  image?: Media
  /** Icône représentant le site d’origine. */
  icon?: Media
  /** Médias indisponibles dont l’omission doit être confirmée avant publication. */
  failures: Array<{
    /** Distingue l’image principale de l’icône pour appliquer la bonne omission. */
    kind: 'image' | 'icon'
    /** Adresse HTTP(S) de la ressource concernée. */
    url: string
    /** Motif expliquant le refus ou l’échec, sans autoriser automatiquement une reprise. */
    reason: string
  }>
}

/** Étape de progression affichable ; ne remplace pas l’état de la machine de publication. */
export type PublicationStage =
  | 'prepare'
  | 'image'
  | 'icon'
  | 'media'
  | 'create-fr'
  | 'create-en'
  | 'write-fr'
  | 'write-en'
  | 'check'
  | 'publish'
  | 'verify'
  | 'paused'
  | 'accepted'
  | 'unconfirmed'
  | 'attention'

/** Projection du cycle de curation utilisée pour filtrer et ordonner les fiches dans D1. */
export type Stage =
  | 'queued'
  | 'choose'
  | 'duplicate'
  | 'source'
  | 'review'
  | 'error'
  | 'publishing'
  | 'publication_pending'
  | 'waiting_publish_slot'
  | 'done'
  | 'cancelled'

/** Contexte persistant d’une nouvelle exécution ; l’ancien historique est lu par une projection distincte. */
export type State = z.infer<typeof stateSchema>

/** Fiche D1 qui associe le contexte métier à sa révision d’exécution et à sa place dans la file. */
export type Item = {
  /** Référence courte de chat ; indépendante des clés techniques et absente des anciens instantanés. */
  code?: number | null
  /** Identifiant stable de la sélection, dérivé de son update Telegram initial. */
  id: string
  /** Identifiant de l’update Telegram d’origine, utilisé pour la déduplication. */
  update_id: number
  /** Identifiant Telegram du chat propriétaire. */
  chat_id: string
  /** État de recherche du cycle de curation, sauvegardé atomiquement avec le contexte. */
  status: Stage
  /** Projection D1 : 1 si la fiche occupe le créneau conversationnel, 0 sinon. */
  active: number
  /** Version de l’exécution durable ; invalide les anciennes instances Workflow. */
  generation: number
  /** Contexte sérialisable conservé entre deux invocations. */
  state: State
  /** Date de création en ISO 8601, utilisée pour ordonner la file. */
  created_at: string
}

/** Réexporte le contrat d’événement validé à la frontière Telegram/D1. */
export type { Action } from '@/domain/events'
