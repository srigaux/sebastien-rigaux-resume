import { z } from 'zod'

/** Valide les valeurs sérialisées de la machine de publication et la connaissance de sa demande. */
export const publicationSnapshotSchema = z.object({
  /** État courant du graphe de publication. */
  value: z.enum([
    'idle',
    'waiting',
    'writing',
    'accepted',
    'unknown',
    'attention',
    'confirmed',
  ]),
  /** Résultat connu de la demande, conservé même lorsque le suivi exige une intervention. */
  request: z.enum(['none', 'accepted', 'unknown']),
})
/** État de publication restaurable entre le Workflow et les vérifications asynchrones. */
export type PublicationSnapshot = z.infer<typeof publicationSnapshotSchema>
