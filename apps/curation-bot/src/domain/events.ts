import { z } from 'zod'

import { formats } from '@/domain/editorial'

const revision = {
  /** Version de proposition à laquelle l’utilisateur répond. */
  revision: z.number().int().nonnegative(),
  /** Reçu de correction à réutiliser pour afficher la nouvelle version. */
  receiptKey: z.string().optional(),
}
const simple = <T extends string>(kind: T) =>
  z.object({
    /** Nature de l’action ou du média concerné. */
    kind: z.literal(kind),
    ...revision,
  })
const valued = <T extends string>(kind: T) =>
  z.object({
    /** Nature de l’action ou du média concerné. */
    kind: z.literal(kind),
    ...revision,
    /** Choix associé à l’action, validé ensuite contre les options disponibles pour cette révision. */
    value: z.string().min(1),
  })
/** Valide les événements entrants : chaque action transporte uniquement ses données obligatoires et sa révision. */
export const actionSchema = z.discriminatedUnion('kind', [
  simple('continue'),
  simple('cancel'),
  simple('approve'),
  simple('resume'),
  simple('omit-media'),
  simple('formats'),
  simple('sources'),
  simple('images'),
  valued('choose'),
  valued('source'),
  valued('tag-accept'),
  valued('tag-reject'),
  z.object({
    /** Nature de l’action ou du média concerné. */
    kind: z.literal('format'),
    ...revision,
    /** Format requis, borné à la taxonomie éditoriale autorisée. */
    value: z.enum(formats),
  }),
  z.object({
    /** Nature de l’action ou du média concerné. */
    kind: z.literal('image'),
    ...revision,
    /** Index du candidat ou choix d’omission, revérifié contre l’extraction de cette fiche. */
    value: z.string().min(1),
    /** Clé du reçu Telegram à remplacer par le résultat de cette action. */
    receiptKey: z.string().optional(),
  }),
  z.object({
    /** Nature de l’action ou du média concerné. */
    kind: z.literal('revise'),
    ...revision,
    /** Consigne de correction fournie par l’utilisateur, avant nouvelle génération. */
    text: z.string().min(1).max(8000),
    /** Clé du reçu Telegram à remplacer par le résultat de cette action. */
    receiptKey: z.string().optional(),
  }),
])
/** Événement éditorial validé avant insertion dans la file d’actions. */
export type Action = z.infer<typeof actionSchema>
