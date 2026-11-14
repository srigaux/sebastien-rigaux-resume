import { z } from 'zod'

/** Taxonomie autorisée pour les nouveaux tags éditoriaux. */
export const tagCategories = [
  'language',
  'framework-library',
  'tool-application',
  'platform-infrastructure',
  'standard-api-format',
  'concept-technique',
  'practice-method',
  'domain-use-case',
] as const
const text = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .regex(/^[^<>\r\n]+$/)
const localizedTag = z.object({
  /** Libellé éditorial destiné à la lecture humaine. */
  name: text.max(80),
  /** Identifiant éditorial stable du document dans sa langue. */
  uid: z
    .string()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .max(80),
  /** Définition éditoriale utilisée pour distinguer les concepts proches. */
  description: text,
  /** Autres noms reconnus pour retrouver le même concept. */
  aliases: z.array(text.max(80)).max(5),
  /** Titre SEO du tag dans cette langue. */
  seoTitle: text.max(110),
  /** Description SEO du tag dans cette langue. */
  seoDescription: text,
})
/** Contrat d’un nouveau tag bilingue, encore soumis à validation humaine. */
export const tagProposalSchema = z.object({
  /** Famille éditoriale du tag. */
  category: z.enum(tagCategories),
  /** Version française de la proposition, liée à la version anglaise. */
  fr: localizedTag,
  /** Version anglaise de la proposition, portant les mêmes faits que la version française. */
  en: localizedTag,
  /** Tags existants apparentés, sans création implicite de nouvelles relations. */
  relatedUids: z.array(z.string()).max(3),
})
/** Proposition complète de tag dont le contenu exact fait l’objet d’une approbation. */
export type TagProposal = z.infer<typeof tagProposalSchema>

/** Preserve punctuation: C#, C++ and C must never collapse to one identity. */
export function normalizeTagName(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('en')
    .trim()
    .replace(/\s+/g, ' ')
}

/** Retrouve un tag actif correspondant au nom ou aux alias d’une proposition pour éviter une création en doublon. */
export function existingTagForProposal(
  proposal: TagProposal,
  existing: Array<{
    uid: string
    name: string
    aliases?: string[]
    status?: string
  }>
): string | undefined {
  const canonical = [
    proposal.fr.name,
    proposal.fr.uid,
    proposal.en.name,
    proposal.en.uid,
  ].map(normalizeTagName)
  const allTerms = [
    ...canonical,
    ...proposal.fr.aliases.map(normalizeTagName),
    ...proposal.en.aliases.map(normalizeTagName),
  ]
  const collisions = existing.filter((tag) =>
    [tag.name, tag.uid, ...(tag.aliases ?? [])].some((term) =>
      allTerms.includes(normalizeTagName(term))
    )
  )

  if (collisions.length !== 1 || collisions[0].status === 'retired') {
    return undefined
  }

  return collisions[0].uid
}

/** Refuse les collisions de noms et d’identifiants avec le catalogue ou entre les nouvelles propositions. */
export function validateTagProposals(
  proposals: TagProposal[],
  existing: Array<{ uid: string; name: string; aliases?: string[] }>
) {
  const names = new Map<string, string>()

  for (const tag of existing) {
    for (const name of [tag.name, tag.uid, ...(tag.aliases ?? [])]) {
      names.set(normalizeTagName(name), tag.uid)
    }
  }

  for (const proposal of proposals) {
    tagProposalSchema.parse(proposal)
    const terms = new Set(
      [
        proposal.fr.uid,
        proposal.en.uid,
        proposal.fr.name,
        proposal.en.name,
        ...proposal.fr.aliases,
        ...proposal.en.aliases,
      ].map(normalizeTagName)
    )

    for (const term of terms) {
      const collision = names.get(term)

      if (collision) {
        throw new Error(`Tag déjà connu ou ambigu : ${term} (${collision}).`)
      }
    }

    for (const term of terms) {
      names.set(term, proposal.fr.uid)
    }

    if (
      new Set(proposal.relatedUids).size !== proposal.relatedUids.length ||
      proposal.relatedUids.some(
        (uid) => !existing.some((tag) => tag.uid === uid)
      )
    ) {
      throw new Error('Tags associés inconnus ou répétés.')
    }
  }
}

/** Identifie le contenu exact d’un tag ; toute modification invalide son approbation précédente. */
export function tagProposalKey(proposal: TagProposal): string {
  return JSON.stringify(proposal)
}

/** Indique si au moins un nouveau tag n’a pas été approuvé dans sa version actuelle. */
export function pendingTagProposals(
  draft: { newTags?: TagProposal[] },
  accepted: string[] = []
): boolean {
  return (draft.newTags ?? []).some(
    (proposal) => !accepted.includes(tagProposalKey(proposal))
  )
}
