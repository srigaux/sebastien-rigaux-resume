import type { Item } from '@/domain/model'
import { nextPublication } from '@/features/publication/machine'

const stoppedGeneration =
  'EXISTS(SELECT 1 FROM items WHERE id=? AND active=0 AND generation=?)'

/** Suivi asynchrone, leases et projections atomiques de la publication. */
export class PublicationRepository {
  /** Injecte la connexion D1 sans l’exposer aux appelants. */
  constructor(
    /** Connexion D1 privée ; les appelants passent par les méthodes du repository. */
    private readonly db: D1Database
  ) {}

  /** Prépare la projection de la transition pure, gardée par l’inactivité et la génération observées. */
  private publicationUpdate(item: Item, type: 'ATTENTION' | 'CONFIRM') {
    const already =
      item.state.publication.value ===
      (type === 'CONFIRM' ? 'confirmed' : 'attention')
    const next = already
      ? item.state.publication
      : nextPublication(item.state.publication, { type })

    return this.db
      .prepare(
        "UPDATE items SET state=json_set(state,'$.publication',json(?)),status=CASE WHEN ?='CONFIRM' THEN 'done' ELSE status END WHERE id=? AND active=0 AND generation=? AND json_extract(state,'$.publication.value')=?"
      )
      .bind(
        JSON.stringify(next),
        type,
        item.id,
        item.generation,
        item.state.publication.value
      )
  }

  /** Crée ou avance un suivi sans écraser une confirmation, une attention ni une acceptation déjà acquise. */
  async scheduleCheck(
    itemId: string,
    status: string,
    createdAt: number,
    nextCheckAt: number
  ) {
    return this.db
      .prepare(
        `INSERT INTO publication_checks(item_id,status,created_at,next_check_at)
    VALUES(?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET
    status=CASE WHEN publication_checks.status='confirmed' THEN 'confirmed'
      WHEN publication_checks.status='attention' THEN 'attention'
      WHEN publication_checks.status='accepted' AND excluded.status='requesting' THEN 'accepted'
      ELSE excluded.status END,
    next_check_at=MIN(publication_checks.next_check_at,excluded.next_check_at)`
      )
      .bind(itemId, status, createdAt, nextCheckAt)
      .run()
  }

  /** Rend éligibles les suivis concernés par les IDs reçus ; une suppression de release sans IDs déclenche seulement une vérification. */
  async recordWebhook(
    masterRef: string,
    now: number,
    previousRef: string,
    documentIds: string,
    releaseDeleted: number,
    repository: string
  ) {
    return this.db
      .prepare(
        `UPDATE publication_checks SET webhook_ref=?,next_check_at=MIN(next_check_at,?)
     WHERE status IN ('requesting','accepted','unknown') AND webhook_ref IS NOT ?
     AND item_id IN (
       SELECT i.id FROM items i
       WHERE EXISTS (
         SELECT 1 FROM json_each(i.state,'$.publishedIds') ids
         WHERE ids.value IN (SELECT value FROM json_each(?))
       ) OR (?=1 AND i.status='publication_pending' AND ? IS NOT NULL)
     )`
      )
      .bind(
        masterRef,
        now,
        previousRef,
        documentIds,
        releaseDeleted,
        repository
      )
      .run()
  }

  /** Libère les verrous des demandes acceptées et garées, même si leurs documents ne sont pas encore visibles. */
  async releaseAcceptedLocks() {
    return this.db
      .prepare(
        `DELETE FROM publication_lock WHERE item_id IN (
    SELECT i.id FROM items i JOIN publication_checks p ON p.item_id=i.id
    WHERE i.active=0 AND i.status='publication_pending'
      AND (p.status='accepted' OR json_extract(i.state,'$.publication.request')='accepted'))`
      )
      .run()
  }

  /** Trouve une fiche arrêtée sans session courante ni vérification réservée pour proposer une reprise humaine. */
  async nextIntervention(
    chatId: string,
    leaseCutoff: number,
    cacheCutoff: number
  ) {
    return this.db
      .prepare(
        `SELECT i.id FROM items i
    LEFT JOIN publication_checks p ON p.item_id=i.id
    WHERE i.active=0 AND i.chat_id=? AND COALESCE(json_extract(i.state,'$.recoverySkipped'),0)=0
      AND ((i.status='publication_pending' AND p.status IN ('unknown','attention') AND p.notified=0 AND p.lease_until<=?)
        OR (i.status='error' AND EXISTS(SELECT 1 FROM publication_lock l WHERE l.item_id=i.id)))
      AND NOT EXISTS(SELECT 1 FROM cache c WHERE c.key='recovery-current:' || i.id AND c.expires_at>?)
    ORDER BY i.created_at LIMIT 1`
      )
      .bind(chatId, leaseCutoff, cacheCutoff)
      .first<{ id: string }>()
  }

  /** Enregistre que l’information attendue a été présentée à l’utilisateur. */
  async markNotified(itemId: string) {
    return this.db
      .prepare('UPDATE publication_checks SET notified=1 WHERE item_id=?')
      .bind(itemId)
      .run()
  }

  /** Sélectionne un suivi échu non réservé, y compris une confirmation dont la notification reste à envoyer. */
  async nextCheck(leaseCutoff: number, dueAt: number) {
    return this.db
      .prepare(
        `SELECT p.item_id,p.status,p.attempts,p.created_at FROM publication_checks p
    JOIN items i ON i.id=p.item_id WHERE p.lease_until<=? AND p.next_check_at<=?
    AND ((p.status IN ('requesting','accepted','unknown') AND i.status='publication_pending' AND i.active=0)
      OR (p.status='confirmed' AND p.notified=0))
    ORDER BY CASE WHEN p.status='confirmed' THEN 1 ELSE 0 END,p.created_at,p.item_id LIMIT 1`
      )
      .bind(leaseCutoff, dueAt)
      .first<{
        item_id: string
        status: string
        attempts: number
        created_at: number
      }>()
  }

  /** Réserve par comparaison atomique le statut et l’échéance observés ; empêche deux crons de vérifier le même suivi. */
  async claimCheck(
    leaseUntil: number,
    itemId: string,
    leaseCutoff: number,
    dueAt: number,
    status: string
  ) {
    return this.db
      .prepare(
        'UPDATE publication_checks SET lease_until=? WHERE item_id=? AND lease_until<=? AND next_check_at<=? AND status=?'
      )
      .bind(leaseUntil, itemId, leaseCutoff, dueAt, status)
      .run()
  }

  /** Enregistre ensemble l’attention dans le suivi et l’état de publication, sans toucher une nouvelle génération. */
  async requireAttention(item: Item) {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE publication_checks SET status='attention',notified=0,lease_until=0 WHERE item_id=? AND ${stoppedGeneration}`
        )
        .bind(item.id, item.id, item.generation),
      this.publicationUpdate(item, 'ATTENTION'),
    ])
  }

  /** Compte une lecture négative, programme le prochain contrôle et projette l’attention si le budget est épuisé. */
  async deferMissingDocuments(status: string, nextCheckAt: number, item: Item) {
    const attentionUpdates: D1PreparedStatement[] =
      status === 'attention' ? [this.publicationUpdate(item, 'ATTENTION')] : []

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE publication_checks SET status=?,notified=0,attempts=attempts+1,last_error='documents_not_available',next_check_at=?,lease_until=0 WHERE item_id=? AND ${stoppedGeneration}`
        )
        .bind(status, nextCheckAt, item.id, item.id, item.generation),
      ...attentionUpdates,
    ])
  }

  /** Confirme fiche, suivi et preuve du journal puis libère le verrou atomiquement. Une réponse HTTP perdue reste distinguée d’une publication vérifiée par lecture. */
  async confirmPublication(item: Item, repository: string) {
    if (item.state.publication.value === 'confirmed') {
      return false
    }

    const eligible = `${stoppedGeneration} AND EXISTS(SELECT 1 FROM items WHERE id=? AND json_extract(state,'$.publication.value')=?)`
    const args = [
      item.id,
      item.generation,
      item.id,
      item.state.publication.value,
    ] as const
    const now = Date.now()
    const [result] = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO publication_checks(item_id,status,created_at,next_check_at,attempts,notified)
           SELECT ?,'confirmed',?,?,1,0 WHERE ${eligible}
           ON CONFLICT(item_id) DO UPDATE SET status='confirmed',attempts=publication_checks.attempts+1,last_error=NULL,notified=0`
        )
        .bind(item.id, now, now, ...args),
      // La lecture établit le résultat métier, pas la réponse HTTP d’origine.
      // Conserver cette preuve séparément évite d’inventer une réponse à rejouer.
      this.db
        .prepare(
          `UPDATE operations SET status='verified',response=?,updated_at=?
        WHERE item_id=? AND status='pending' AND target='POST https://migration.prismic.io/migration-release/publish' AND ${eligible}`
        )
        .bind(
          JSON.stringify({
            evidence: 'content_api',
            documentIds: item.state.publishedIds,
          }),
          new Date(now).toISOString(),
          item.id,
          ...args
        ),
      this.db
        .prepare(
          `DELETE FROM publication_lock WHERE repository=? AND item_id=? AND ${eligible}`
        )
        .bind(repository, item.id, ...args),
      // Modifier la valeur d’état en dernier pour que toutes les gardes du batch
      // portent encore sur le même instantané de publication.
      this.publicationUpdate(item, 'CONFIRM'),
    ])
    return result.meta.changes > 0
  }

  /** Marque la notification finale acquise et libère la lease sans réécrire les documents. */
  async completeNotification(itemId: string) {
    return this.db
      .prepare(
        'UPDATE publication_checks SET notified=1,lease_until=0,last_error=NULL WHERE item_id=?'
      )
      .bind(itemId)
      .run()
  }

  /** Conserve la cause d’un échec de lecture ou de notification et programme sa reprise selon le budget restant. */
  async deferFailedCheck(
    status: string,
    attemptIncrement: number,
    reason: string,
    nextCheckAt: number,
    item: Item
  ) {
    const attentionUpdates: D1PreparedStatement[] =
      status === 'attention' ? [this.publicationUpdate(item, 'ATTENTION')] : []

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE publication_checks SET status=?,notified=0,attempts=attempts+?,last_error=?,next_check_at=?,lease_until=0 WHERE item_id=? AND ${stoppedGeneration}`
        )
        .bind(
          status,
          attemptIncrement,
          reason,
          nextCheckAt,
          item.id,
          item.id,
          item.generation
        ),
      ...attentionUpdates,
    ])
  }

  /** Relit le propriétaire du verrou du repository. */
  async lockOwner(repository: string) {
    return this.db
      .prepare('SELECT item_id FROM publication_lock WHERE repository=?')
      .bind(repository)
      .first<{ item_id: string }>()
  }

  /** Recherche une lease de vérification encore valide pour cette fiche. */
  async busyCheck(itemId: string, now: number) {
    return this.db
      .prepare(
        'SELECT item_id FROM publication_checks WHERE item_id=? AND lease_until>?'
      )
      .bind(itemId, now)
      .first()
  }

  /** Recherche l’existence d’un suivi, sans le réserver ni en modifier le budget. */
  async publicationCheck(itemId: string) {
    return this.db
      .prepare('SELECT item_id FROM publication_checks WHERE item_id=?')
      .bind(itemId)
      .first()
  }

  /** Réserve le suivi pour une vérification humaine si aucune autre lease n’est active. */
  async claimRecoveryCheck(leaseUntil: number, itemId: string, now: number) {
    return this.db
      .prepare(
        'UPDATE publication_checks SET lease_until=? WHERE item_id=? AND lease_until<=?'
      )
      .bind(leaseUntil, itemId, now)
      .run()
  }

  /** Libère la lease du suivi après la vérification de récupération. */
  async releaseCheck(itemId: string) {
    return this.db
      .prepare('UPDATE publication_checks SET lease_until=0 WHERE item_id=?')
      .bind(itemId)
      .run()
  }
}
