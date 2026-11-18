/** Références de messages, reçus et progression nécessaires aux réponses et aux rejeux Telegram. */
export class MessagesRepository {
  /** Injecte la connexion D1 sans l’exposer aux appelants. */
  constructor(
    /** Connexion D1 privée ; les appelants passent par les méthodes du repository. */
    private readonly db: D1Database
  ) {}

  /** Retrouve la fiche et la révision auxquelles l’utilisateur répond. */
  async replyTarget(chatId: string, messageId: number) {
    return this.db
      .prepare(
        'SELECT item_id,revision,role FROM messages WHERE chat_id=? AND message_id=?'
      )
      .bind(chatId, messageId)
      .first<{ item_id: string; revision: number; role: string }>()
  }

  /** Enregistre un reçu connu sans remplacer celui déjà acquis lors d’un premier passage. */
  async recordReceipt(
    key: string,
    itemId: string,
    target: string,
    response: string,
    updatedAt: string
  ) {
    return this.db
      .prepare(
        "INSERT OR IGNORE INTO operations(key,item_id,target,status,response,updated_at) VALUES(?,?,?,'done',?,?)"
      )
      .bind(key, itemId, target, response, updatedAt)
      .run()
  }

  /** Associe le message à la révision affichée pour refuser les réponses devenues périmées. */
  async rememberMessage(
    chatId: string,
    messageId: number,
    itemId: string,
    revision: number,
    role:
      | 'proposal'
      | 'progress'
      | 'correction'
      | 'diagnostic'
      | 'auxiliary' = 'proposal'
  ) {
    return this.db
      .prepare(
        'INSERT OR REPLACE INTO messages(chat_id,message_id,item_id,revision,role) VALUES(?,?,?,?,?)'
      )
      .bind(chatId, messageId, itemId, revision, role)
      .run()
  }

  /** Liste les messages de la fiche dont les claviers peuvent être retirés. */
  async itemMessages(chatId: string, itemId: string) {
    return this.db
      .prepare(
        'SELECT message_id,role FROM messages WHERE chat_id=? AND item_id=?'
      )
      .bind(chatId, itemId)
      .all<{ message_id: number; role: string }>()
  }

  /** Retrouve le dernier diagnostic de cette fiche, sans toucher aux propositions de relecture. */
  async latestDiagnostic(chatId: string, itemId: string) {
    return this.db
      .prepare(
        "SELECT message_id FROM messages WHERE chat_id=? AND item_id=? AND role='diagnostic' ORDER BY message_id DESC LIMIT 1"
      )
      .bind(chatId, itemId)
      .first<{ message_id: number }>()
  }

  /** Actualise le reçu du message de progression réutilisé pendant l’analyse. */
  async recordAnalysis(
    key: string,
    itemId: string,
    response: string,
    updatedAt: string
  ) {
    return this.db
      .prepare(
        "INSERT INTO operations(key,item_id,target,status,response,updated_at) VALUES(?,?,'telegram.analysis','done',?,?) ON CONFLICT(key) DO UPDATE SET status='done',response=excluded.response,updated_at=excluded.updated_at"
      )
      .bind(key, itemId, response, updatedAt)
      .run()
  }
}
