import type { Item } from '@/domain/model'
import type { QueueRow } from '@/domain/projections'
import { stateSchema } from '@/domain/state'

import { SelectionCodesRepository } from './selection-codes'

/** Projections de file, réservations éditoriales et consommation atomique des actions. */
export class SelectionsRepository {
  /** Injecte la connexion D1 sans l’exposer aux appelants. */
  constructor(
    /** Connexion D1 privée ; les appelants passent par les méthodes du repository. */
    private readonly db: D1Database
  ) {}

  /** Consomme une action encore disponible et sauvegarde son résultat seulement si la génération et la révision observées possèdent toujours la fiche active. */
  async commitAction(item: Item, actionId: number, expectedRevision: number) {
    const state = JSON.stringify(stateSchema.parse(item.state))
    const [result] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE actions SET consumed=1 WHERE id=? AND item_id=? AND consumed=0
          AND EXISTS(SELECT 1 FROM items WHERE id=? AND active=1 AND generation=? AND json_extract(state,'$.revision')=?)`
        )
        .bind(actionId, item.id, item.id, item.generation, expectedRevision),
      // Dans ce batch séquentiel et transactionnel, changes() porte sur la
      // consommation précédente. Un rejeu ou une ancienne génération ne peut
      // donc pas écraser un contexte plus récent, même à révision identique.
      this.db
        .prepare('UPDATE items SET state=?,status=? WHERE id=? AND changes()=1')
        .bind(state, item.status, item.id),
    ])
    return result.meta.changes > 0
  }

  /** Lit les tags proposés par d’autres fiches dont la publication est engagée pour prévenir les créations concurrentes. */
  async reservedTags(itemId: string) {
    return this.db
      .prepare(
        `SELECT json_extract(state,'$.draft.newTags') AS proposals FROM items
     WHERE id<>? AND status<>'cancelled'
     AND json_extract(state,'$.publication.value') NOT IN ('idle','waiting')
     AND json_array_length(state,'$.draft.newTags')>0`
      )
      .bind(itemId)
      .all<{ proposals: string }>()
  }

  /** Supprime une clé de cache précise, sans modifier les fiches ni le journal. */
  async deleteCache(key: string) {
    return this.db.prepare('DELETE FROM cache WHERE key=?').bind(key).run()
  }

  /** Compte les sélections approuvées qui attendent le verrou du chat. */
  async waitingCount(chatId: string) {
    return this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM items WHERE chat_id=? AND status='waiting_publish_slot'"
      )
      .bind(chatId)
      .first<{ count: number }>()
  }

  /** Compte les publications en attente et distingue celles nécessitant une intervention. */
  async publicationCount(chatId: string) {
    return this.db
      .prepare(
        "SELECT COUNT(*) AS count,SUM(CASE WHEN p.status='attention' THEN 1 ELSE 0 END) AS attention FROM items i LEFT JOIN publication_checks p ON p.item_id=i.id WHERE i.chat_id=? AND i.status='publication_pending'"
      )
      .bind(chatId)
      .first<{ count: number; attention: number | null }>()
  }

  /** Trouve une fiche arrêtée ou en attention à proposer à la commande de reprise. */
  async nextRecoverable(chatId: string) {
    return this.db
      .prepare(
        `SELECT i.id FROM items i LEFT JOIN publication_checks p ON p.item_id=i.id
          WHERE i.chat_id=? AND i.active=0 AND (i.status='error' OR (i.status='publication_pending' AND p.status IN ('unknown','attention')))
          ORDER BY i.created_at LIMIT 1`
      )
      .bind(chatId)
      .first<{ id: string }>()
  }

  /** Lit une page de la file et son compte total sans désérialiser les contextes métier complets. */
  async queue(chatId: string, pageSize: number, offset: number) {
    const rows = await this.db
      .prepare(
        `SELECT i.id,i.code,i.status,i.active,json_extract(i.state,'$.draft.fr.title') AS title,
      json_extract(i.state,'$.url') AS url,p.status AS publication_check_status,
      COUNT(*) OVER() AS total_count,
      MAX(CASE WHEN (i.status='error' OR p.status IN ('unknown','attention')) AND EXISTS(SELECT 1 FROM publication_lock l WHERE l.item_id=i.id) THEN 1 ELSE 0 END) OVER() AS blocked
      FROM items i LEFT JOIN publication_checks p ON p.item_id=i.id
      WHERE i.chat_id=? AND i.status NOT IN ('done','cancelled')
      ORDER BY CASE WHEN p.status='attention' OR i.status='error' THEN 0 WHEN i.active=1 THEN 1
        WHEN i.status='waiting_publish_slot' THEN 2 WHEN i.status='publication_pending' THEN 3 ELSE 4 END,i.created_at,i.id
      LIMIT ? OFFSET ?`
      )
      .bind(chatId, pageSize, offset)
      .all<QueueRow>()
    const codes = new SelectionCodesRepository(this.db)
    rows.results = await Promise.all(
      rows.results.map(async (row) => ({
        ...row,
        code: row.code ?? (await codes.forItem(row.id)),
      }))
    )
    return rows
  }
}
