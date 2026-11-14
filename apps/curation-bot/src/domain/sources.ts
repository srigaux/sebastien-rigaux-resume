import type { Catalog } from '@/domain/model'

/** Interprète une consigne « source : … ». Distingue l’absence de consigne, une source connue et le choix explicite d’aucune source. */
export function explicitSource(
  note: string,
  cats: Catalog
): string | null | undefined {
  const label = /\bsource\s*:\s*([^\r\n]+)/i
    .exec(note)?.[1]
    .trim()
    .toLowerCase()

  if (!label) {
    return undefined
  }

  if (['aucune', 'none', 'non'].includes(label)) {
    return null
  }

  return cats.sources.find(
    (s) =>
      s.name.toLowerCase() === label ||
      s.uid === label ||
      s.url?.toLowerCase() === label
  )?.uid
}
