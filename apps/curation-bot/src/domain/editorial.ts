import MarkdownIt from 'markdown-it'
import { z } from 'zod'

import { BotError } from '@/domain/errors'
import type { Catalog, Draft } from '@/domain/model'
import { tagProposalSchema, validateTagProposals } from '@/domain/tags'

/** Formats éditoriaux autorisés, partagés par la validation et les menus. */
export const formats = [
  'Article',
  'Video',
  'Repository',
  'Release',
  'Documentation',
  'Tool',
  'Other',
] as const

/** Parseur commun aux contrôles et au rendu du résumé ; accepter un token ne signifie pas autoriser son balisage. */
export const summaryMarkdown = new MarkdownIt({ html: true, linkify: false })

/** Vérifie les limites de longueur et la structure Markdown admise pour un résumé. */
export function validSummary(value: string): boolean {
  if (value.trim().split(/\s+/).length > 140) {
    return false
  }

  const tokens = summaryMarkdown.parse(value.trim(), {})
  const paragraphs = tokens.filter(
    (token) => token.type === 'paragraph_open'
  ).length
  return (
    paragraphs >= 1 &&
    paragraphs <= 3 &&
    tokens.every(
      (token) =>
        ['paragraph_open', 'inline', 'paragraph_close'].includes(token.type) &&
        !/[\r\n]/.test(token.content) &&
        (token.children ?? []).every(
          (child) =>
            !['html_inline', 'image', 'softbreak', 'hardbreak'].includes(
              child.type
            ) && !/[\r\n]/.test(child.content)
        )
    )
  )
}

/** Schéma des textes d’une langue ; porte les contraintes utilisées pour la génération et la validation. */
export const copy = z.object({
  /** Titre éditorial en texte simple. */
  title: z
    .string()
    .min(12)
    .max(110)
    .refine((v) => !/[\r\n<>]/.test(v))
    .describe(
      'Titre en texte simple : sujet identifiable et angle concret, sans Markdown.'
    ),
  /** Résumé éditorial, soumis aux restrictions Markdown du domaine. */
  summary: z
    .string()
    .min(20)
    .max(800)
    .refine(
      validSummary,
      'Utiliser un à trois paragraphes courts de Markdown inline, sans bloc ni HTML.'
    )
    .describe(
      'Description éditoriale : apport concret puis détail distinctif, sans réserve systématique. Un à trois paragraphes séparés par \\n\\n, Markdown inline uniquement. Maximum 800 caractères et 140 mots, formatage compris.'
    ),
  /** Description alternative de l’image dans la langue de cette version éditoriale. */
  imageAlt: z
    .string()
    .max(240)
    .describe(
      "Description factuelle de l'image jointe dans cette langue ; chaîne vide sans image observable."
    ),
})

/** Contrat éditorial bilingue indépendant du catalogue disponible à un instant donné. */
export const draftSchema = z.object({
  /** Version française de la proposition, liée à la version anglaise. */
  fr: copy.describe(
    'Version française naturelle pour un lectorat technique, avec les mêmes faits et le même niveau de certitude que la version anglaise.'
  ),
  /** Version anglaise de la proposition, portant les mêmes faits que la version française. */
  en: copy.describe(
    'Version anglaise naturelle pour un lectorat technique, avec les mêmes faits et le même niveau de certitude que la version française, sans traduction littérale imposée.'
  ),
  /** Format éditorial choisi dans la liste autorisée. */
  format: z
    .enum(formats)
    .describe(
      "Nature de la ressource cible, pas son sujet ni son canal de découverte. Conserver user.confirmedFormat s'il est non nul ; sinon reprendre le premier type de formatRanking."
    ),
  /** Tags existants associés à la sélection ou disponibles dans le catalogue. */
  topics: z
    .array(z.string())
    .max(5)
    .describe(
      'UID exacts des tags pertinents de catalog.topics, sans doublon. Zéro à cinq tags au total avec newTags ; privilégier highlighted à pertinence égale, sans quota.'
    ),
  /** Propositions de nouveaux tags nécessitant une validation humaine explicite. */
  newTags: z.array(tagProposalSchema).max(2).optional(),
  /** Langue détectée du contenu d’origine. */
  sourceLanguage: z
    .enum(['EN', 'FR'])
    .nullable()
    .describe(
      'Langue de la page originale : EN ou FR ; null pour une autre langue ou si elle reste indéterminée.'
    ),
  /** Date éditoriale du contenu source, si elle est établie. */
  publishedOn: z.iso
    .date()
    .nullable()
    .describe(
      'Date de publication fiable au format YYYY-MM-DD, sinon null. Ni date de mise à jour, ni date de sélection ou de crawl.'
    ),
  /** Attribution de l’auteur lorsque les preuves disponibles la justifient. */
  credit: z
    .string()
    .max(120)
    .refine(
      (value) => !/(?:https?:\/\/|www\.|\[[^\]]*\]\(|[<>\r\n])/i.test(value),
      'Le crédit doit être un nom en texte simple, sans URL ni lien.'
    )
    .nullable()
    .describe(
      "Nom et/ou prénom, nom d'entreprise ou pseudo explicitement identifié comme auteur ou éditeur, sinon null. Texte simple uniquement, jamais une URL, un lien Markdown ou une adresse de profil. Ne pas inventer un nom à partir d'une URL ni déduire un crédit du canal de découverte."
    ),
  /** Extrait de la source qui justifie le crédit attribué. */
  creditEvidence: z
    .string()
    .max(600)
    .nullable()
    .describe('Extrait exact attestant le nom crédité, sinon null.'),
})

/** Construit le schéma de génération à partir des tags et sources effectivement disponibles. */
export function editorialSchema(catalog: Catalog) {
  if (!catalog.sources.length) {
    throw new BotError('Catalogue éditorial vide.', 'catalog_empty')
  }

  const activeTagUids = catalog.topics
    .filter((entry) => entry.status !== 'retired')
    .map((entry) => entry.uid)

  return draftSchema.extend({
    newTags: z
      .array(tagProposalSchema)
      .max(2)
      .describe(
        'Nouveaux tags uniquement si aucun tag ou alias existant ne convient. Maximum deux ; noms techniques naturels, descriptions et SEO FR/EN. Associations de navigation parmi les UID existants.'
      ),
    revisionNote: z
      .string()
      .min(1)
      .max(220)
      .regex(/^[^\r\n]*$/)
      .nullable()
      .describe(
        'Null si previous est null ; sinon phrase française sans formatage décrivant les changements réellement effectués par rapport à previous, ou leur absence.'
      ),
    topics: z
      .array(
        (activeTagUids.length ? z.enum(activeTagUids) : z.string()).describe(
          "UID exact d'un sujet du catalogue, jamais son nom, sa traduction ou son ID de document."
        )
      )
      .max(activeTagUids.length ? 5 : 0)
      .describe(draftSchema.shape.topics.description!),
    formatRanking: z
      .array(
        z.object({
          /** Format éditorial choisi dans la liste autorisée. */
          format: z
            .enum(formats)
            .describe(
              "Type candidat pour la nature de la ressource cible, évalué indépendamment du choix confirmé de l'utilisateur."
            ),
          /** Score de classement proposé par le modèle, sans valeur d’approbation humaine. */
          probability: z
            .number()
            .min(0)
            .max(1)
            .describe(
              "Probabilité estimée que ce type corresponde à l'objectif et à la structure de la page extraite ; 0 = très improbable, 1 = très probable."
            ),
        })
      )
      .length(formats.length)
      .describe(
        "Tous les types exactement une fois, par probabilité décroissante selon la ressource. À égalité, conserver l'ordre des types du schéma."
      ),
    sourceRanking: z
      .array(
        z.object({
          /** Identifiant éditorial stable du document dans sa langue. */
          uid: z
            .enum(catalog.sources.map((entry) => entry.uid))
            .describe(
              "UID exact d'un canal de découverte de catalog.sources, jamais son nom ni son ID de document."
            ),
          /** Score de classement proposé par le modèle, sans valeur d’approbation humaine. */
          probability: z
            .number()
            .min(0)
            .max(1)
            .describe(
              "Estimation indépendante de la plausibilité de ce canal de découverte. Faible sans indice ; les valeurs n'ont pas à totaliser 1 et ne valent pas attribution confirmée."
            ),
        })
      )
      .length(catalog.sources.length)
      .describe(
        'Toutes les sources exactement une fois, par probabilité décroissante ; ordre du catalogue à égalité. Estimations indépendantes, faibles sans indice, sans sélection automatique.'
      ),
  })
}

/** Valide une proposition et ses références avant toute écriture Prismic. Lève une erreur métier si une règle éditoriale est violée. */
export function assertDraft(draft: Draft, catalog: Catalog): Draft {
  draftSchema.parse(draft)

  if (draft.topics.length + (draft.newTags?.length ?? 0) > 5) {
    throw new BotError('Maximum cinq tags par lien.')
  }

  try {
    validateTagProposals(draft.newTags ?? [], catalog.topics)
  } catch (error) {
    throw new BotError(
      error instanceof Error ? error.message : 'Proposition de tag invalide.'
    )
  }

  if (
    draft.formatRanking &&
    (draft.formatRanking.length !== formats.length ||
      new Set(draft.formatRanking.map((entry) => entry.format)).size !==
        formats.length ||
      draft.formatRanking.some(
        (entry) =>
          !formats.includes(entry.format) ||
          !Number.isFinite(entry.probability) ||
          entry.probability < 0 ||
          entry.probability > 1
      ))
  ) {
    throw new BotError('Classement des types invalide.')
  }

  if (
    draft.sourceRanking &&
    (draft.sourceRanking.length !== catalog.sources.length ||
      new Set(draft.sourceRanking.map((entry) => entry.uid)).size !==
        catalog.sources.length ||
      draft.sourceRanking.some(
        (entry) =>
          !catalog.sources.some((source) => source.uid === entry.uid) ||
          !Number.isFinite(entry.probability) ||
          entry.probability < 0 ||
          entry.probability > 1
      ))
  ) {
    throw new BotError('Classement des sources invalide.')
  }

  if (
    new Set(draft.topics).size !== draft.topics.length ||
    draft.topics.some(
      (uid) =>
        !catalog.topics.some(
          (t) =>
            t.uid === uid &&
            (t.status !== 'retired' || draft.newTags === undefined)
        )
    )
  ) {
    throw new BotError(
      'Le modèle a proposé un sujet inconnu ou répété. Utilisez /retry pour réessayer.'
    )
  }

  if (
    draft.publishedOn &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(draft.publishedOn) ||
      new Date(`${draft.publishedOn}T00:00:00Z`).toISOString().slice(0, 10) !==
        draft.publishedOn)
  ) {
    throw new BotError('Date de publication invalide.')
  }

  return draft
}
