import { z } from 'zod'

/** Diagnostic JSON conservé avant de franchir une étape durable. */
export const diagnosticSchema = z.object({
  /** Génération ayant produit l’incident, distincte d’une reprise ultérieure. */
  generation: z.number().int().nonnegative().optional(),
  /** Étape technique en échec. */
  operation: z.string(),
  /** Service associé à cette étape, lorsqu’il est connu. */
  provider: z.string(),
  /** Nom de classe de l’exception. */
  errorType: z.string(),
  /** Explication nettoyée, sans corps de requête. */
  cause: z.string(),
  /** Motif stable utilisé pour le diagnostic. */
  reasonCode: z.string().optional(),
  /** Statut HTTP reçu. */
  httpStatus: z.number().optional(),
  /** Tentative qui a échoué, à partir de un. */
  attempt: z.number().optional(),
  /** Budget maximal de tentatives. */
  maxAttempts: z.number().optional(),
  /** Identifiant de requête externe. */
  requestId: z.string().optional(),
  /** Pile nettoyée, limitée aux cadres utiles. */
  stack: z.string().optional(),
  /** Instant du constat en ISO 8601. */
  occurredAt: z.string(),
  /** Prochaine reprise automatique en ISO 8601. */
  retryAt: z.string().optional(),
})
/** Diagnostic indépendant du SDK et du transport Telegram. */
export type Diagnostic = z.infer<typeof diagnosticSchema>
