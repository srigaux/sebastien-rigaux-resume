import { z } from 'zod'

/** Concept soutenu par une preuve textuelle, avec un nombre borné de variantes de recherche. */
export const tagConceptSchema = z.object({
  /** Libellé éditorial destiné à la lecture humaine. */
  name: z.string().trim().min(1).max(80),
  /** Variantes de recherche complémentaires au nom du concept. */
  searchTerms: z.array(z.string().trim().min(1).max(80)).max(3),
  /** Extrait source vérifiable qui étaye l’attribution ou le concept proposé. */
  evidence: z.string().trim().min(8).max(400),
})
/** Concept éditorial à rapprocher du catalogue avant de proposer un nouveau tag. */
export type TagConcept = z.infer<typeof tagConceptSchema>

/** Construit des recherches dédupliquées à partir du nom, des acronymes et des variantes du concept. */
export function conceptQueries(concept: TagConcept) {
  const acronyms = [
    ...concept.name.matchAll(/\(([A-Z][A-Z0-9.+#-]{1,15})\)/g),
  ].map((match) => match[1])
  return [
    ...new Set([concept.name, ...acronyms, ...concept.searchTerms]),
  ].slice(0, 6)
}

/** Écarte les concepts dont la preuve n’apparaît pas dans les textes fournis. */
export function supportedConcepts(concepts: TagConcept[], material: string[]) {
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()
  return concepts.filter((concept) =>
    material.some((source) =>
      normalize(source).includes(normalize(concept.evidence))
    )
  )
}
