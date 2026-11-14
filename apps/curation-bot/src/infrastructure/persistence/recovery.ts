import { type Session, serializeSession } from '@/features/recovery/model'

import { Store } from './store'

/** Identités autorisées et repository nécessaires pour borner une récupération. */
type RecoveryScope = {
  /** Chat privé autorisé à piloter le bot et à recevoir ses notifications. */
  TELEGRAM_CHAT_ID: string
  /** Compte Telegram autorisé à valider les actions et les reprises. */
  TELEGRAM_USER_ID: string
  /** Nom du repository Prismic ; délimite aussi le verrou de publication. */
  PRISMIC_REPOSITORY: string
}
/** Transactions de résolution et de libération de file protégées par les instantanés inspectés. */
export class RecoveryRepository {
  /** Injecte la connexion D1 sans l’exposer aux appelants. */
  constructor(
    /** Connexion D1 privée ; les appelants passent par les méthodes du repository. */
    private readonly db: D1Database
  ) {}

  /** Journalise la décision humaine puis compare session, opération, génération et verrou avant de réautoriser la reprise. Un rejeu ou une course ne réarme pas l’écriture. */
  async resolve(
    env: RecoveryScope,
    s: Session,
    retry: boolean
  ): Promise<boolean> {
    const reviewKey = `recovery-review:${s.token}`
    const review = {
      operationKey: s.operation.key,
      revision: s.revision,
      generation: s.generation,
      decision: s.mode,
      previousOperation: s.operation,
      documentId: s.documentId,
      reviewedBy: env.TELEGRAM_USER_ID,
    }
    await this.db
      .prepare(
        "INSERT OR IGNORE INTO operations(key,item_id,target,status,request,response,updated_at) VALUES(?,?,'recovery.review','done',?,?,?)"
      )
      .bind(
        reviewKey,
        s.itemId,
        JSON.stringify(review),
        JSON.stringify({ authorized: true }),
        new Date().toISOString()
      )
      .run()
    let saved

    if (retry) {
      saved = null
    } else {
      saved = JSON.stringify({
        status: 201,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: s.documentId }),
      })
    }

    // CAS both the journal snapshot and stopped item generation. Duplicate/old
    // buttons cannot grant a second retry or overwrite a later workflow result.
    const appliedAt = new Date().toISOString()
    const operationUpdate = this.db
      .prepare(
        `UPDATE operations SET status=?,response=?,updated_at=? WHERE key=? AND status=? AND response IS ?
     AND EXISTS(SELECT 1 FROM items WHERE id=? AND chat_id=? AND status IN ('error','publication_pending') AND active=0 AND generation=? AND json_extract(state,'$.revision')=?)
     AND EXISTS(SELECT 1 FROM publication_lock WHERE repository=? AND item_id=?)
     AND NOT EXISTS(SELECT 1 FROM publication_checks WHERE item_id=? AND lease_until>?)
     AND EXISTS(SELECT 1 FROM cache WHERE key=? AND value=? AND expires_at>?)
     AND EXISTS(SELECT 1 FROM cache WHERE key=? AND value=? AND expires_at>?)`
      )
      .bind(
        retry ? 'retryable' : 'done',
        saved,
        appliedAt,
        s.operation.key,
        s.operation.status,
        s.operation.response,
        s.itemId,
        env.TELEGRAM_CHAT_ID,
        s.generation,
        s.revision,
        env.PRISMIC_REPOSITORY,
        s.itemId,
        s.itemId,
        Date.now(),
        `recovery-current:${s.itemId}`,
        JSON.stringify(s.token),
        Date.now(),
        `recovery:${env.TELEGRAM_CHAT_ID}:${s.token}`,
        serializeSession(s),
        Date.now()
      )
    const applied =
      'EXISTS(SELECT 1 FROM operations WHERE key=? AND updated_at=? AND status=? AND response IS ?)'
    const args = [
      s.operation.key,
      appliedAt,
      retry ? 'retryable' : 'done',
      saved,
    ] as const
    const [result] = await this.db.batch([
      operationUpdate,
      this.db
        .prepare(
          `UPDATE items SET status='error',state=json_set(json_remove(state,'$.recoverySkipped'),'$.publication.value','writing','$.publication.request','none') WHERE id=? AND active=0 AND ${applied}`
        )
        .bind(s.itemId, ...args),
      this.db
        .prepare(
          `DELETE FROM publication_checks WHERE item_id=? AND ${applied}`
        )
        .bind(s.itemId, ...args),
    ])
    await new Store(this.db).completed(reviewKey, {
      applied: result.meta.changes > 0,
    })

    if (!result.meta.changes) {
      return false
    }

    return true
  }

  /** Consomme une confirmation valide, marque la fiche et libère son verrou dans une transaction ; ne supprime ni écritures incertaines ni documents. */
  async skip(env: RecoveryScope, s: Session) {
    // Chaque requête du batch revalide le même instantané. Le token courant
    // est supprimé en dernier : les autres mutations gardent ainsi leur garde
    // pendant la transaction, puis un rejeu ne peut plus libérer de verrou.
    const guard = `EXISTS(SELECT 1 FROM cache WHERE key=? AND value=? AND expires_at>?)
      AND EXISTS(SELECT 1 FROM cache WHERE key=? AND value=? AND expires_at>?)
      AND NOT EXISTS(SELECT 1 FROM publication_checks WHERE item_id=? AND lease_until>?)
      AND EXISTS(SELECT 1 FROM items WHERE id=? AND active=0 AND generation=? AND json_extract(state,'$.revision')=? AND status IN ('error','publication_pending'))
      AND EXISTS(SELECT 1 FROM operations WHERE key=? AND status=? AND response IS ?)`
    const args = [
      `recovery-current:${s.itemId}`,
      JSON.stringify(s.token),
      Date.now(),
      `recovery:${env.TELEGRAM_CHAT_ID}:${s.token}`,
      serializeSession(s),
      Date.now(),
      s.itemId,
      Date.now(),
      s.itemId,
      s.generation,
      s.revision,
      s.operation.key,
      s.operation.status,
      s.operation.response,
    ] as const
    const [result] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE items SET state=json_set(state,'$.recoverySkipped',json('true')) WHERE id=? AND active=0 AND ${guard}`
        )
        .bind(s.itemId, ...args),
      this.db
        .prepare(
          `UPDATE publication_checks SET status='attention',notified=1,lease_until=0 WHERE item_id=? AND ${guard}`
        )
        .bind(s.itemId, ...args),
      this.db
        .prepare(
          `DELETE FROM publication_lock WHERE repository=? AND item_id=? AND ${guard}`
        )
        .bind(env.PRISMIC_REPOSITORY, s.itemId, ...args),
      this.db
        .prepare(
          `INSERT OR IGNORE INTO operations(key,item_id,target,status,response,updated_at) SELECT ?,?,'recovery.skip','done',?,? WHERE ${guard}`
        )
        .bind(
          `recovery-skip:${s.token}`,
          s.itemId,
          JSON.stringify({ authorizedBy: env.TELEGRAM_USER_ID }),
          new Date().toISOString(),
          ...args
        ),
      this.db
        .prepare(`DELETE FROM cache WHERE key=? AND ${guard}`)
        .bind(`recovery-current:${s.itemId}`, ...args),
    ])
    return result.meta.changes > 0
  }
}
