import { actionSchema } from '@/domain/events'
import type { Action, Item, Stage, State } from '@/domain/model'
import { stateSchema } from '@/domain/state'
import { publicationAccepted } from '@/features/publication/machine'

import { suspendedSql } from './cleanup'
import { HistoryRepository } from './history'
import { InboxRepository } from './inbox'
import { JournalRepository } from './journal'
import { MessagesRepository } from './messages'
import { PublicationRepository } from './publication'
import { SelectionCodesRepository } from './selection-codes'
import { SelectionsRepository } from './selections'
import { TelegramLinksRepository } from './telegram-links'

/** Façade de persistance des fiches et des garde-fous de concurrence ; conserve la connexion D1 privée. */
export class Store {
  /** Références Telegram indépendantes des checkpoints métier. */
  get telegramLinks() {
    return new TelegramLinksRepository(this.db)
  }

  /** Attribution des numéros réutilisables. */
  get codes() {
    return new SelectionCodesRepository(this.db)
  }

  /** Injecte la connexion D1 sans l’exposer aux appelants. */
  constructor(
    /** Connexion D1 privée ; les appelants passent par les méthodes du repository. */
    private readonly db: D1Database
  ) {}

  /** Repository du journal des écritures Prismic. */
  get journal() {
    return new JournalRepository(this.db)
  }

  /** Repository du suivi de publication et de ses leases. */
  get publication() {
    return new PublicationRepository(this.db)
  }

  /** Repository des updates Telegram et de leur déduplication. */
  get inbox() {
    return new InboxRepository(this.db)
  }

  /** Repository des projections de file et de la consommation des actions. */
  get selections() {
    return new SelectionsRepository(this.db)
  }

  /** Repository des références de messages et des reçus Telegram. */
  get messages() {
    return new MessagesRepository(this.db)
  }

  /** Lit le marqueur opérateur avant de démarrer un nouveau traitement. */
  async processingSuspended() {
    const result = await this.db
      .prepare(`SELECT ${suspendedSql} AS suspended`)
      .first<{ suspended: number }>()
    return Boolean(result?.suspended)
  }

  /** Charge une fiche et valide son contexte avec Zod. L’historique ancien doit passer par HistoryRepository. */
  async get(id: string): Promise<Item> {
    const row = await this.db
      .prepare('SELECT * FROM items WHERE id=?')
      .bind(id)
      .first<Omit<Item, 'state'> & { state: string }>()

    if (!row) {
      throw new Error('Unknown item')
    }

    return {
      ...row,
      code: row.code ?? (await this.codes.forItem(id)),
      state: stateSchema.parse(JSON.parse(row.state)),
    }
  }

  /** Retrouve la fiche qui détient le créneau conversationnel du chat. */
  async active(chat: string) {
    const row = await this.db
      .prepare('SELECT id FROM items WHERE chat_id=? AND active=1')
      .bind(chat)
      .first<{ id: string }>()
    return row ? this.get(row.id) : undefined
  }

  /** Sauvegarde ensemble contexte validé et statut, puis actualise la projection en mémoire. Réservé au propriétaire de la fiche active. */
  async save(item: Item, status: Stage = item.status) {
    await this.db
      .prepare('UPDATE items SET state=?,status=? WHERE id=?')
      .bind(JSON.stringify(stateSchema.parse(item.state)), status, item.id)
      .run()
    item.status = status
  }

  /** Ajoute une fiche dédupliquée uniquement si le traitement n’est pas suspendu. */
  async enqueue(
    id: string,
    update: number,
    chat: string,
    state: State,
    received: string
  ) {
    return this.codes.enqueue(id, update, chat, JSON.stringify(state), received)
  }

  /** Annule les liens encore modifiables reçus avant cette commande ; un rejeu ne touche pas les soumissions plus récentes. */
  async clearQueue(chat: string, updateId: number): Promise<number> {
    // A replayed reset cannot remove links received after that command.
    const result = await this.db
      .prepare(
        "UPDATE items SET status='cancelled' WHERE chat_id=? AND active=0 AND status IN ('queued','waiting_publish_slot') AND update_id<=? AND COALESCE(json_extract(state,'$.publication.value'),'idle') IN ('idle','waiting')"
      )
      .bind(chat, updateId)
      .run()
    return result.meta.changes
  }

  /** Acquiert atomiquement l’unique créneau du chat et privilégie les publications approuvées lorsque le verrou est libre. */
  async claim(chat: string): Promise<Item | undefined> {
    await this.db
      .prepare(
        `UPDATE items SET active=1,
          generation=generation+CASE WHEN status='waiting_publish_slot' THEN 1 ELSE 0 END,status='queued'
          WHERE id=(SELECT id FROM items WHERE chat_id=? AND active=0 AND
            (status='queued' OR (status='waiting_publish_slot'
              AND json_extract(state,'$.approvedRevision')=json_extract(state,'$.revision')
              AND COALESCE(json_extract(state,'$.publication.value'),'idle') IN ('idle','waiting')
              AND NOT EXISTS(SELECT 1 FROM publication_lock)))
            ORDER BY CASE WHEN status='waiting_publish_slot' THEN 0 ELSE 1 END,created_at,id LIMIT 1)
          AND NOT EXISTS(SELECT 1 FROM items WHERE chat_id=? AND active=1) AND NOT ${suspendedSql}`
      )
      .bind(chat, chat)
      .run()
    return this.active(chat)
  }

  /** Libère le créneau conversationnel d’une fiche approuvée en attente ou arrêtée après début d’écriture, sans libérer son verrou Prismic. */
  async parkPublication(item: Item) {
    return this.db
      .prepare(
        "UPDATE items SET active=0 WHERE id=? AND active=1 AND generation=? AND ((status='waiting_publish_slot' AND COALESCE(json_extract(state,'$.publication.value'),'idle') IN ('idle','waiting') AND json_extract(state,'$.approvedRevision')=json_extract(state,'$.revision')) OR (status='error' AND json_extract(state,'$.publication.value') NOT IN ('idle','waiting')))"
      )
      .bind(item.id, item.generation)
      .run()
  }

  /** Retrouve la fiche non terminée qui retient le verrou du chat. */
  async publicationBlocker(chat: string): Promise<Item | undefined> {
    const row = await this.db
      .prepare(
        "SELECT i.id FROM publication_lock l JOIN items i ON i.id=l.item_id WHERE i.chat_id=? AND i.status NOT IN ('done','cancelled') ORDER BY i.created_at,i.id LIMIT 1"
      )
      .bind(chat)
      .first<{ id: string }>()
    return row ? this.get(row.id) : undefined
  }

  /** Remet une fiche arrêtée en file avec une nouvelle génération, uniquement après résolution de toutes ses écritures incertaines. */
  async resumeParkedPublication(chat: string, id: string) {
    const row = await this.db
      .prepare(
        "SELECT id FROM items WHERE id=? AND chat_id=? AND active=0 AND status='error' AND json_extract(state,'$.publication.value') NOT IN ('idle','waiting')"
      )
      .bind(id, chat)
      .first()

    if (!row) {
      return undefined
    }

    const result = await this.db
      .prepare(
        "UPDATE items SET status='queued',generation=generation+1,state=json_remove(state,'$.error') WHERE id=? AND chat_id=? AND active=0 AND status='error' AND NOT EXISTS(SELECT 1 FROM operations WHERE item_id=? AND status='pending' AND target LIKE '%prismic.io%')"
      )
      .bind(id, chat, id)
      .run()
    return result.meta.changes ? ('queued' as const) : ('blocked' as const)
  }

  /** Annule une publication en attente qui n’a pas commencé ses écritures et dont la révision est encore celle attendue. */
  async cancelParked(chat: string, id: string, revision?: number) {
    const result = await this.db
      .prepare(
        "UPDATE items SET status='cancelled',generation=generation+1 WHERE id=? AND chat_id=? AND active=0 AND status='waiting_publish_slot' AND COALESCE(json_extract(state,'$.publication.value'),'idle') IN ('idle','waiting') AND (? IS NULL OR json_extract(state,'$.revision')=?)"
      )
      .bind(id, chat, revision ?? null, revision ?? null)
      .run()
    return result.meta.changes > 0
  }

  /** Termine ou gare la fiche et libère les ressources autorisées dans une transaction ; une confirmation acquise ne peut pas redevenir pending. */
  async finish(
    item: Item,
    status: 'done' | 'cancelled' | 'publication_pending',
    repository?: string
  ) {
    const statements = [
      this.db
        .prepare(
          "UPDATE items SET state=?,status=?,active=0 WHERE id=? AND NOT(status='done' AND ?='publication_pending')"
        )
        .bind(
          JSON.stringify(stateSchema.parse(item.state)),
          status,
          item.id,
          status
        ),
    ]

    if (
      repository &&
      (status !== 'publication_pending' || publicationAccepted(item.state))
    ) {
      statements.push(
        this.db
          .prepare(
            'DELETE FROM publication_lock WHERE repository=? AND item_id=?'
          )
          .bind(repository, item.id)
      )
    }

    statements.push(
      this.db
        .prepare('UPDATE actions SET consumed=1 WHERE item_id=? AND consumed=0')
        .bind(item.id)
    )
    await this.db.batch(statements)
    item.status = status
  }

  /** Avance la génération uniquement si l’instance courante la possède encore. */
  async rotate(item: Item) {
    await this.db
      .prepare(
        'UPDATE items SET generation=generation+1 WHERE id=? AND generation=?'
      )
      .bind(item.id, item.generation)
      .run()
  }

  /** Valide puis insère l’action une seule fois par update Telegram. */
  async addAction(update: number, item: Item, action: Action) {
    await this.db
      .prepare(
        'INSERT OR IGNORE INTO actions(update_id,item_id,payload) VALUES(?,?,?)'
      )
      .bind(update, item.id, JSON.stringify(actionSchema.parse(action)))
      .run()
  }

  /** Réarme explicitement un suivi arrêté, avec un budget borné, sans renvoyer la demande de publication. */
  async resumePublicationCheck(chat: string, id?: string) {
    const row = await this.db
      .prepare(
        `SELECT p.item_id,p.status FROM publication_checks p JOIN items i ON i.id=p.item_id
       WHERE i.chat_id=? AND i.status='publication_pending' AND i.active=0
       AND p.status IN ('requesting','accepted','unknown','attention') AND (? IS NULL OR i.id=?)
       AND (? IS NOT NULL OR p.status='attention')
       ORDER BY CASE WHEN p.status='attention' THEN 0 ELSE 1 END,p.created_at LIMIT 1`
      )
      .bind(chat, id ?? null, id ?? null, id ?? null)
      .first<{ item_id: string; status: string }>()

    if (!row) {
      return undefined
    }

    const result = await this.db
      .prepare(
        `UPDATE publication_checks SET status=CASE WHEN status='attention' THEN 'unknown' ELSE status END,
       attempts=CASE WHEN status='attention' THEN 0 ELSE attempts END,next_check_at=0,notified=0
       WHERE item_id=? AND status=? AND lease_until<=?`
      )
      .bind(row.item_id, row.status, Date.now())
      .run()
    return { id: row.item_id, scheduled: result.meta.changes > 0 }
  }

  /** Recherche une annulation non consommée pour la révision courante avant de lancer un nouvel effet coûteux. */
  async pendingCancellation(item: Item) {
    const row = await this.db
      .prepare(
        "SELECT id,payload FROM actions WHERE item_id=? AND consumed=0 AND json_extract(payload,'$.kind')='cancel' AND json_extract(payload,'$.revision')=? ORDER BY id LIMIT 1"
      )
      .bind(item.id, item.state.revision)
      .first<{ id: number; payload: string }>()

    if (row) {
      return { id: row.id, action: actionSchema.parse(JSON.parse(row.payload)) }
    }

    return undefined
  }

  /** Lit la plus ancienne action non consommée et valide sa charge utile avant traitement. */
  async nextAction(
    id: string
  ): Promise<{ id: number; action: Action } | undefined> {
    const row = await this.db
      .prepare(
        'SELECT id,payload FROM actions WHERE item_id=? AND consumed=0 ORDER BY id LIMIT 1'
      )
      .bind(id)
      .first<{ id: number; payload: string }>()

    if (row) {
      return { id: row.id, action: actionSchema.parse(JSON.parse(row.payload)) }
    }

    return undefined
  }

  /** Marque une action traitée ; utiliser commitAction lorsque le contexte change dans la même décision. */
  async consume(id: number) {
    await this.db
      .prepare('UPDATE actions SET consumed=1 WHERE id=?')
      .bind(id)
      .run()
  }

  /** Exige que la fiche possède le verrou du repository, sinon lève une erreur. */
  async lock(repo: string, id: string) {
    if (!(await this.tryLock(repo, id))) {
      throw new Error('Publication lock held')
    }
  }

  /** Crée le verrou si nécessaire et vérifie son propriétaire ; répéter l’appel pour la même fiche reste sans effet supplémentaire. */
  async tryLock(repo: string, id: string): Promise<boolean> {
    await this.db
      .prepare(
        'INSERT OR IGNORE INTO publication_lock(repository,item_id) VALUES(?,?)'
      )
      .bind(repo, id)
      .run()
    const row = await this.db
      .prepare('SELECT item_id FROM publication_lock WHERE repository=?')
      .bind(repo)
      .first<{ item_id: string }>()
    return row?.item_id === id
  }

  /** Supprime uniquement le verrou encore détenu par cette fiche. */
  async unlock(repo: string, id: string) {
    await this.db
      .prepare('DELETE FROM publication_lock WHERE repository=? AND item_id=?')
      .bind(repo, id)
      .run()
  }

  /** Indique si le journal contient une opération pending pour la fiche ; une réponse perdue doit être réconciliée avant reprise. */
  async hasPendingWrite(id: string): Promise<boolean> {
    return Boolean(
      await this.db
        .prepare(
          "SELECT key FROM operations WHERE item_id=? AND status='pending' LIMIT 1"
        )
        .bind(id)
        .first()
    )
  }

  /** Relit le statut et la réponse d’une opération déterministe, ou renvoie null si elle n’existe pas. */
  async operation(key: string) {
    return this.db
      .prepare('SELECT status,response FROM operations WHERE key=?')
      .bind(key)
      .first<{ status: string; response: string | null }>()
  }

  /** Inscrit l’intention pending avant l’effet externe, sans écraser une opération déjà connue. */
  async begin(key: string, id: string, target = '', request: unknown = null) {
    return this.db
      .prepare(
        "INSERT OR IGNORE INTO operations(key,item_id,target,request,status,updated_at) VALUES(?,?,?,?,'pending',?)"
      )
      .bind(key, id, target, JSON.stringify(request), new Date().toISOString())
      .run()
  }

  /** Enregistre la réponse sérialisable et le statut final ou rejouable d’une opération. */
  async completed(key: string, response: unknown, status = 'done') {
    await this.db
      .prepare(
        'UPDATE operations SET status=?,response=?,updated_at=? WHERE key=?'
      )
      .bind(status, JSON.stringify(response), new Date().toISOString(), key)
      .run()
  }

  /** Lit une valeur JSON non expirée ; les frontières métier valident ensuite son schéma. */
  async cache<T>(key: string): Promise<T | undefined> {
    const row = await this.db
      .prepare('SELECT value FROM cache WHERE key=? AND expires_at>?')
      .bind(key, Date.now())
      .first<{ value: string }>()
    return row ? (JSON.parse(row.value) as T) : undefined
  }

  /** Enregistre une valeur JSON avec son expiration calculée à partir d’une durée en millisecondes. */
  async putCache(key: string, value: unknown, ttl: number) {
    await this.db
      .prepare(
        'INSERT OR REPLACE INTO cache(key,value,expires_at) VALUES(?,?,?)'
      )
      .bind(key, JSON.stringify(value), Date.now() + ttl)
      .run()
  }

  /** Délègue la recherche de doublons à la projection compatible avec l’ancien historique. */
  async duplicates(item: Item, url: string) {
    return new HistoryRepository(this.db).duplicates(item.id, url)
  }
}
