import { z } from 'zod'

/** Valeurs sérialisables du dialogue de récupération. */
export const recoveryModeSchema = z.enum([
  'inspect',
  'existing',
  'absent',
  'retry',
  'skip',
  'authorized',
  'done',
])
/** Projection du journal dont l’état et la réponse sont comparés avant toute autorisation de reprise. */
export const operationSchema = z.object({
  /** Clé déterministe de l’écriture dans le journal, utilisée pour comparer et rejouer sa réponse. */
  key: z.string(),
  /** Méthode et endpoint Prismic de l’écriture inspectée. */
  target: z.string(),
  /** Requête journalisée, utilisée pour identifier le document attendu. */
  request: z.string(),
  /** État du journal à comparer avant d’autoriser une nouvelle tentative. */
  status: z.string(),
  /** Réponse journalisée ; une absence ne prouve pas que l’écriture a échoué. */
  response: z.string().nullable(),
  /** Date ISO 8601 du dernier changement enregistré dans le journal. */
  updated_at: z.string(),
})
/** Contrat d’une session de récupération restaurable, rattachée à une fiche, une génération et une révision. */
export const sessionSchema = z.object({
  /** Référence de chat de la fiche ; les anciennes sessions restent lisibles sans ce champ. */
  code: z.number().int().min(1).max(99).optional(),
  /** Identifiant court de session qui invalide les boutons d’un dialogue précédent. */
  token: z.string(),
  /** Identifiant stable de la sélection concernée. */
  itemId: z.string(),
  /** Version de l’exécution durable ; invalide les anciennes instances Workflow. */
  generation: z.number().int().nonnegative(),
  /** Version de la proposition ; un événement d’une autre version est périmé. */
  revision: z.number().int().nonnegative(),
  /** Instantané de l’écriture à comparer de nouveau avant d’autoriser une reprise. */
  operation: operationSchema,
  /** Identifiant du message Telegram portant le dialogue courant. */
  messageId: z.number().int(),
  /** Vrai uniquement après une lecture Prismic réussie ; requis pour constater une absence. */
  readOk: z.boolean(),
  /** Documents trouvés qui peuvent correspondre à l’écriture incertaine. */
  candidates: z.array(
    z.object({
      /** Identifiant du document Prismic. */
      id: z.string(),
      /** Identifiant éditorial stable du document dans sa langue. */
      uid: z.string().nullable(),
      /** Code de langue du document Prismic. */
      lang: z.string(),
    })
  ),
  /** État sérialisé du dialogue de récupération. */
  mode: recoveryModeSchema,
  /** Identifiant Prismic explicitement choisi ou confirmé pour la reprise. */
  documentId: z.string().optional(),
})
/** Instantané journalisé de l’écriture soumise à rapprochement humain. */
export type Operation = z.infer<typeof operationSchema>
/** Contexte persistant du dialogue ; son token et son contenu exact protègent contre les confirmations périmées. */
export type Session = z.infer<typeof sessionSchema>

/** Stable field order is part of the cache compare-and-swap contract. */
export const serializeSession = (session: Session) =>
  JSON.stringify(sessionSchema.parse(session))
