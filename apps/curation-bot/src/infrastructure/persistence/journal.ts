import type { Operation } from '@/features/recovery/model'

/** Lectures et gardes du journal Prismic, séparées du transport réseau. */
export class JournalRepository {
  /** Injecte la connexion D1 sans l’exposer aux appelants. */
  constructor(
    /** Connexion D1 privée ; les appelants passent par les méthodes du repository. */
    private readonly db: D1Database
  ) {}

  /** Recherche les écritures de documents déjà engagées pour décider si un refus de média permet encore un retour en relecture. */
  async documentWrites(itemId: string) {
    return this.db
      .prepare(
        "SELECT key FROM operations WHERE item_id=? AND target LIKE '%migration.prismic.io/documents%' LIMIT 1"
      )
      .bind(itemId)
      .first()
  }

  /** Recherche une demande de publication sans réponse journalisée ; interdit son renvoi aveugle. */
  async pendingPublicationWrite(itemId: string) {
    return this.db
      .prepare(
        "SELECT key FROM operations WHERE item_id=? AND target LIKE '%migration-release/publish' AND status='pending'"
      )
      .bind(itemId)
      .first()
  }

  /** Charge les opérations Prismic à inspecter, dans un ordre stable de rapprochement. */
  async recoverableOperations(itemId: string) {
    return this.db
      .prepare(
        "SELECT key,target,request,status,response,updated_at FROM operations WHERE item_id=? AND target LIKE '%prismic.io%' AND status IN ('pending','done','retryable') ORDER BY updated_at,key"
      )
      .bind(itemId)
      .all<Operation>()
  }

  /** Consomme atomiquement une autorisation retryable en repassant l’opération pending avant son nouvel envoi. */
  async claimRetry(updatedAt: string, key: string) {
    return this.db
      .prepare(
        "UPDATE operations SET status='pending',updated_at=? WHERE key=? AND status='retryable'"
      )
      .bind(updatedAt, key)
      .run()
  }
}
