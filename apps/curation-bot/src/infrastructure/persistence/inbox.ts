/** Persistance et réservation des updates Telegram ; conserve les marqueurs de déduplication après traitement. */
export class InboxRepository {
  /** Injecte la connexion D1 sans l’exposer aux appelants. */
  constructor(
    /** Connexion D1 privée ; les appelants passent par les méthodes du repository. */
    private readonly db: D1Database
  ) {}

  /** Lit au plus vingt updates non traités dont la lease est échue, dans l’ordre Telegram. */
  async pendingUpdates(now: number) {
    return this.db
      .prepare(
        'SELECT update_id,payload,received_at FROM inbox WHERE processed=0 AND lease_until<? ORDER BY update_id LIMIT 20'
      )
      .bind(now)
      .all<{ update_id: number; payload: string; received_at: string }>()
  }

  /** Réserve atomiquement un update encore disponible ; le nombre de lignes modifiées indique si la prise a réussi. */
  async claimUpdate(leaseUntil: number, updateId: number, now: number) {
    return this.db
      .prepare(
        'UPDATE inbox SET lease_until=? WHERE update_id=? AND processed=0 AND lease_until<?'
      )
      .bind(leaseUntil, updateId, now)
      .run()
  }

  /** Marque le traitement terminé sans supprimer l’identifiant de déduplication. */
  async completeUpdate(updateId: number) {
    return this.db
      .prepare('UPDATE inbox SET processed=1 WHERE update_id=?')
      .bind(updateId)
      .run()
  }

  /** Insère l’update une seule fois ; un renvoi Telegram laisse le contenu initial intact. */
  async receiveUpdate(updateId: number, payload: string, receivedAt: string) {
    return this.db
      .prepare(
        'INSERT OR IGNORE INTO inbox(update_id,payload,received_at) VALUES(?,?,?)'
      )
      .bind(updateId, payload, receivedAt)
      .run()
  }
}
