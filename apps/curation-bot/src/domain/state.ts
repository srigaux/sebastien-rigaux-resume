import { z } from 'zod'

import { diagnosticSchema } from './diagnostic'
import { draftSchema, formats } from './editorial'
import { publicationSnapshotSchema } from './publication'
import { tagConceptSchema } from './tag-concepts'

const media = z.object({
  /** Adresse HTTP(S) de la ressource concernée. */
  url: z.string(),
  /** Clé de l’objet média dans le bucket R2 privé. */
  key: z.string(),
  /** Type MIME validé du fichier média. */
  mime: z.string(),
  /** Nom transmis lors de l’envoi du média à Prismic. */
  filename: z.string(),
  /** Taille du média en octets. */
  size: z.number(),
})
const draft = draftSchema.extend({
  revisionNote: z.string().nullable().optional(),
  formatRanking: z
    .array(
      z.object({
        /** Format éditorial choisi dans la liste autorisée. */
        format: z.enum(formats),
        /** Score de classement proposé par le modèle, sans valeur d’approbation humaine. */
        probability: z.number(),
      })
    )
    .optional(),
  sourceRanking: z
    .array(
      z.object({
        /** Identifiant éditorial stable du document dans sa langue. */
        uid: z.string(),
        /** Score de classement proposé par le modèle, sans valeur d’approbation humaine. */
        probability: z.number(),
      })
    )
    .optional(),
})
/** Only new executions are restored. Completed legacy records use HistoryRepository. */
export const stateSchema = z.object({
  /** Dernier diagnostic, compatible avec les anciens états sans ce champ. */
  diagnostic: diagnosticSchema.optional(),
  /** Marque une libération explicite de la file tout en conservant la fiche incertaine pour traitement ultérieur. */
  recoverySkipped: z.boolean().optional(),
  /** Adresse HTTP(S) de la ressource concernée. */
  url: z.string(),
  /** Consignes reçues avec le lien lors de la soumission initiale. */
  note: z.string(),
  /** Date civile de sélection en Europe/Brussels, au format ISO de date seule. */
  selectedOn: z.string(),
  /** Version de la proposition ; un événement d’une autre version est périmé. */
  revision: z.number().int().nonnegative(),
  /** Corrections éditoriales accumulées pour la prochaine génération du brouillon. */
  instructions: z.array(z.string()),
  /** État explicite de la publication et résultat connu de sa demande. */
  publication: publicationSnapshotSchema,
  /** Demande de régénération du texte avant une nouvelle relecture. */
  needsRevision: z.boolean().optional(),
  /** Explication éditoriale de la correction apportée à cette version. */
  revisionNote: z.string().optional(),
  /** Clé R2 de l’image déjà présentée, pour éviter un aperçu en double. */
  previewImageKey: z.string().optional(),
  /** Reçu de correction à remplacer par la nouvelle proposition. */
  revisionReceiptKey: z.string().optional(),
  /** Message qui porte la proposition courante et ses boutons. */
  proposalMessageId: z.number().int().optional(),
  /** Message utilisé pour le choix de source lors de la relecture. */
  sourceEditMessageId: z.number().int().optional(),
  /** Sous-état du menu de relecture, restauré dans la machine de curation. */
  reviewMenu: z.enum(['proposal', 'sources', 'formats', 'images']).optional(),
  /** Format explicitement choisi, à préserver lors d’une régénération éditoriale. */
  confirmedFormat: z.enum(formats).optional(),
  /** Choix d’image de l’utilisateur, y compris l’omission explicite. */
  imageChoice: z.string().optional(),
  /** Indique que le nouveau choix d’image doit être téléchargé avant validation. */
  imagePending: z.boolean().optional(),
  /** Liens candidats d’un message multiple, parmi lesquels l’utilisateur doit choisir. */
  choices: z.array(z.string()).optional(),
  /** URLs déjà contrôlées pour éviter de répéter les demandes de confirmation de doublon. */
  checked: z.array(z.string()).optional(),
  /** Correspondances à présenter avant de poursuivre malgré un doublon. */
  duplicateMatches: z
    .array(
      z.union([
        z.string(),
        z.object({
          /** Titre éditorial en texte simple. */
          title: z.string(),
          /** Adresse HTTP(S) de la ressource concernée. */
          url: z.string().optional(),
        }),
      ])
    )
    .optional(),
  /** Clé du contenu extrait dans R2, utilisée pour reprendre sans nouveau scraping. */
  extractionKey: z.string().optional(),
  /** Médias disponibles et échecs qui attendent une décision humaine. */
  media: z
    .object({
      image: media.optional(),
      icon: media.optional(),
      failures: z.array(
        z.object({
          /** Nature de l’action ou du média concerné. */
          kind: z.enum(['image', 'icon']),
          /** Adresse HTTP(S) de la ressource concernée. */
          url: z.string(),
          /** Motif expliquant le refus ou l’échec, sans autoriser automatiquement une reprise. */
          reason: z.string(),
        })
      ),
    })
    .optional(),
  /** Empreintes exactes des propositions de tags approuvées par l’utilisateur. */
  acceptedTagProposals: z.array(z.string()).optional(),
  /** Identifiants des tags déjà migrés pour cette sélection. */
  tagDocumentIds: z.array(z.string()).optional(),
  /** Proposition éditoriale bilingue à relire ou à publier. */
  draft: draft.optional(),
  /** Résultat intermédiaire de rédaction conservé pour reprendre la résolution des tags. */
  editorial: z
    .object({
      revision: z.number().int(),
      draft,
      concepts: z.array(tagConceptSchema),
    })
    .optional(),
  /** Source choisie ; null représente le choix explicite d’aucune source. */
  sourceUid: z.string().nullable().optional(),
  /** Révision précise autorisée à publier ; toute correction rend cette approbation caduque. */
  approvedRevision: z.number().int().optional(),
  /** Message métier affichable expliquant l’arrêt du parcours. */
  error: z.string().optional(),
  /** Médias dont l’absence a été acceptée explicitement. */
  mediaOmissions: z.array(z.string()).optional(),
  /** Identifiants Prismic résolus avant migration et conservés pendant les reprises. */
  references: z
    .object({
      topics: z.record(z.string(), z.string()),
      sourceId: z.string().optional(),
    })
    .optional(),
  /** Identifiants FR/EN issus de la migration ; leur présence ne prouve pas leur publication. */
  publishedIds: z.array(z.string()).optional(),
  /** Identifiants Prismic des médias téléversés pour cette sélection. */
  mediaIds: z
    .object({ image: z.string().optional(), icon: z.string().optional() })
    .optional(),
})
