import {
  SelectionQueueFull,
  selectionCodePattern,
} from '@/domain/selection-code'

import { suspendedSql } from './cleanup'

/** Attribue les numéros 1–99 circulairement ; les historiques conservent leur numéro, les commandes ciblent son propriétaire actuel. */
export class SelectionCodesRepository {
  /** Injecte la connexion D1 qui sérialise les réservations concurrentes. */
  constructor(
    /** Connexion privée ; les attributions passent par des batches atomiques. */
    private readonly db: D1Database
  ) {}

  /** Vérifie la capacité avant l’accusé Telegram ; le batch d’insertion revalide cette condition contre les courses. */
  async hasCapacity(id: string, updateId: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT (
      EXISTS(SELECT 1 FROM items WHERE id=? OR update_id=?)
      OR EXISTS(SELECT 1 FROM selection_numbers WHERE item_id IS NULL)
    ) AS available`
      )
      .bind(id, updateId)
      .first<{ available: number }>()
    return Boolean(row?.available)
  }

  /** Réserve le prochain numéro disponible sans remplacer une attribution déjà acquise. */
  private allocation(id: string, chatId: string): D1PreparedStatement[] {
    return [
      this.db
        .prepare(
          `UPDATE selection_numbers SET item_id=?,assigned_order=(SELECT COALESCE(MAX(assigned_order),0)+1 FROM selection_numbers)
        WHERE number=(
          SELECT n.number FROM selection_numbers n
          WHERE n.item_id IS NULL
          ORDER BY (n.number - COALESCE((SELECT number % 99 + 1 FROM selection_numbers ORDER BY assigned_order DESC,number DESC LIMIT 1),1) + 99) % 99 LIMIT 1)
        AND EXISTS(SELECT 1 FROM items WHERE id=? AND chat_id=? AND code IS NULL AND (status NOT IN ('done','cancelled') OR active=1))
        AND NOT EXISTS(SELECT 1 FROM selection_numbers WHERE item_id=?)`
        )
        .bind(id, id, chatId, id),
      this.db
        .prepare(
          `UPDATE items SET code=(SELECT number FROM selection_numbers WHERE item_id=items.id)
        WHERE id=? AND code IS NULL AND EXISTS(SELECT 1 FROM selection_numbers WHERE item_id=items.id)`
        )
        .bind(id),
    ]
  }

  /** Insère la fiche et réserve son numéro dans une transaction ; une file pleine n’insère aucune fiche sans référence. */
  async enqueue(
    id: string,
    updateId: number,
    chatId: string,
    state: string,
    received: string
  ): Promise<boolean> {
    const [reserve, assign] = this.allocation(id, chatId)
    const [inserted] = await this.db.batch([
      this.db
        .prepare(
          `INSERT OR IGNORE INTO items(id,update_id,chat_id,state,created_at)
        SELECT ?,?,?,?,? WHERE NOT ${suspendedSql} AND EXISTS(
          SELECT 1 FROM selection_numbers WHERE item_id IS NULL)`
        )
        .bind(id, updateId, chatId, state, received),
      reserve,
      assign,
    ])

    if (inserted.meta.changes) {
      return true
    }

    const existing = await this.db
      .prepare('SELECT id FROM items WHERE id=? OR update_id=?')
      .bind(id, updateId)
      .first()
    const suspended = await this.db
      .prepare(`SELECT ${suspendedSql} AS suspended`)
      .first<{ suspended: number }>()

    if (existing || suspended?.suspended) {
      return false
    }

    throw new SelectionQueueFull()
  }

  /** Attribue paresseusement un numéro à une ancienne fiche active ; une fiche historique sans numéro reste sans numéro. */
  async forItem(id: string): Promise<number | null> {
    const row = await this.db
      .prepare('SELECT code,chat_id,status,active FROM items WHERE id=?')
      .bind(id)
      .first<{
        code: number | null
        chat_id: string
        status: string
        active: number
      }>()

    if (!row) {
      throw new Error('Unknown selection')
    }

    if (row.code) {
      return row.code
    }

    if (!row.active && ['done', 'cancelled'].includes(row.status)) {
      return null
    }

    await this.db.batch(this.allocation(id, row.chat_id))
    const saved = await this.db
      .prepare('SELECT code FROM items WHERE id=?')
      .bind(id)
      .first<{ code: number | null }>()

    if (saved?.code) {
      return saved.code
    }

    throw new SelectionQueueFull()
  }

  /** Résout le numéro actuel ou un ancien ID dans le chat autorisé ; un numéro terminé sans nouveau propriétaire ne vise aucune fiche. */
  async resolve(
    chatId: string,
    reference: string
  ): Promise<string | undefined> {
    const normalized = reference.trim()

    if (/^u\d+$/i.test(normalized)) {
      return (
        await this.db
          .prepare('SELECT id FROM items WHERE chat_id=? AND id=?')
          .bind(chatId, normalized.toLowerCase())
          .first<{ id: string }>()
      )?.id
    }

    if (!selectionCodePattern.test(normalized)) {
      return undefined
    }

    return (
      await this.db
        .prepare(
          `SELECT i.id FROM selection_numbers n JOIN items i ON i.id=n.item_id
      WHERE i.chat_id=? AND n.number=? AND (i.status NOT IN ('done','cancelled') OR i.active=1)`
        )
        .bind(chatId, Number(normalized))
        .first<{ id: string }>()
    )?.id
  }
}
