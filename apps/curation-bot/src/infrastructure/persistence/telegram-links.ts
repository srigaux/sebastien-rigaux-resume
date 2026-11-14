import type { Diagnostic } from '@/domain/diagnostic'

/** Progression observée, indépendante de l’état éditorial. */
export type LinkProgress = {
  /** Phase métier affichée. */
  phase: 'preparation' | 'publication'
  /** Étape réellement démarrée. */
  stage: string
  /** Dernier texte effectivement affiché. */
  text?: string
  /** Texte de la phase à restaurer après le délai automatique. */
  resumeText?: string
  /** Diagnostic temporaire de la reprise automatique. */
  retry?: Diagnostic
}

/** Références de conversation et progression sans sauvegarde de la fiche complète. */
export class TelegramLinksRepository {
  /** Injecte la connexion D1 privée. */
  constructor(
    /** Connexion privée pour les projections Telegram. */
    private readonly db: D1Database
  ) {}

  /** Mémorise le message source une fois la fiche créée, sans confondre message et update. */
  async origin(itemId: string, messageId: number) {
    await this.db
      .prepare(
        'INSERT INTO telegram_links(item_id,origin_message_id) VALUES(?,?) ON CONFLICT(item_id) DO UPDATE SET origin_message_id=COALESCE(origin_message_id,excluded.origin_message_id)'
      )
      .bind(itemId, messageId)
      .run()
  }

  /** Lit le parent Telegram et la progression séparée. */
  async get(itemId: string) {
    const row = await this.db
      .prepare(
        'SELECT origin_message_id,progress FROM telegram_links WHERE item_id=?'
      )
      .bind(itemId)
      .first<{ origin_message_id: number | null; progress: string | null }>()
    return {
      origin: row?.origin_message_id,
      progress: row?.progress
        ? (JSON.parse(row.progress) as LinkProgress)
        : undefined,
    }
  }

  /** Remplace uniquement la projection d’affichage, jamais le checkpoint éditorial. */
  async progress(itemId: string, progress: LinkProgress) {
    await this.db
      .prepare(
        'INSERT INTO telegram_links(item_id,progress) VALUES(?,?) ON CONFLICT(item_id) DO UPDATE SET progress=excluded.progress'
      )
      .bind(itemId, JSON.stringify(progress))
      .run()
  }
}
