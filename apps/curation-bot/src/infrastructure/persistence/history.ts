import { z } from 'zod'

import { normalizeUrl } from '@/domain/urls'

const historySchema = z.object({
  /** Adresse HTTP(S) de la ressource concernée. */
  url: z.string(),
  /** URLs déjà reconnues comme correspondant à la sélection, y compris sa canonique. */
  checked: z.array(z.string()).optional(),
  /** Proposition éditoriale bilingue à relire ou à publier. */
  draft: z
    .object({
      /** Version française de la proposition, liée à la version anglaise. */
      fr: z.object({
        /** Titre éditorial en texte simple. */
        title: z.string(),
      }),
    })
    .optional(),
})
/** Read-only projection, shared by legacy history and new completed selections. */
export class HistoryRepository {
  /** Injecte la connexion D1 sans l’exposer aux appelants. */
  constructor(
    /** Connexion D1 privée ; les appelants passent par les méthodes du repository. */
    private readonly db: D1Database
  ) {}

  /** Lit une projection minimale des anciennes et nouvelles fiches sans restaurer leurs machines ni modifier l’historique. */
  async list(exceptId = '') {
    const rows = await this.db
      .prepare(
        "SELECT id,state,status,created_at FROM items WHERE id<>? AND status<>'cancelled'"
      )
      .bind(exceptId)
      .all<{ id: string; state: string; status: string; created_at: string }>()
    return rows.results.map((row) => {
      const state = historySchema.parse(JSON.parse(row.state))
      return {
        id: row.id,
        status: row.status,
        createdAt: row.created_at,
        url: state.url,
        title: state.draft?.fr.title ?? state.url,
        checked: state.checked ?? [],
      }
    })
  }

  /** Compare le lien normalisé avec les URLs de l’historique, en excluant la fiche en cours. */
  async duplicates(exceptId: string, url: string) {
    const key = normalizeUrl(url)
    return (await this.list(exceptId))
      .filter((row) =>
        [row.url, ...row.checked].some((value) => normalizeUrl(value) === key)
      )
      .map((row) => ({
        title: `${row.status === 'done' ? 'Déjà sélectionné' : 'Déjà dans ta file'} : ${row.title}`,
      }))
  }
}
