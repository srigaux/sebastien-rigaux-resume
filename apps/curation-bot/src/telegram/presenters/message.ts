import { FormattedString as F } from '@grammyjs/parse-mode'
import type { MessageEntity } from 'grammy/types'

/** Payload JSON à la frontière durable ; aucune instance FormattedString ne doit être persistée. */
export type MessagePayload = {
  /** Texte affiché à l’utilisateur, sans balisage de transport implicite. */
  text: string
  /** Entités Telegram dont les offsets et longueurs sont exprimés en unités UTF-16. */
  entities: MessageEntity[]
}
/** Fragment composable avant conversion explicite en payload JSON pour les étapes durables. */
export type MessagePart = string | MessagePayload | F
/** Copie texte et entités dans un objet JSON simple ; aucune instance FormattedString ne traverse la frontière durable. */
export function message(value: MessagePart): MessagePayload {
  if (typeof value === 'string') {
    return { text: value, entities: [] }
  }

  return {
    text: value.text,
    entities: value.entities.map((entity) => ({ ...entity })),
  }
}

/** Assemble les fragments et recalcule leurs offsets d’entités avec le séparateur demandé. */
export function join(parts: MessagePart[], separator = '\n'): MessagePayload {
  return message(F.join(parts, separator))
}

/** Reconstitue un fragment de composition en mémoire à partir d’un payload JSON validé par son producteur. */
export function formatted(value: MessagePayload) {
  return new F(value.text, value.entities)
}

/** Adapte le payload aux noms de champs attendus pour une légende Telegram. */
export function caption(value: MessagePart) {
  const payload = message(value)
  return { caption: payload.text, caption_entities: payload.entities }
}

/** Découpe le texte et ses entités en unités UTF-16, sans couper une paire de substitution d’emoji. */
export function chunks(value: MessagePart, limit = 3500): MessagePayload[] {
  if (limit < 2) {
    throw new Error('Message limit must be at least two UTF-16 units')
  }

  const payload = message(value)
  const result: MessagePayload[] = []

  for (let start = 0; start < payload.text.length;) {
    let end = Math.min(start + limit, payload.text.length)

    if (end < payload.text.length) {
      const paragraph = payload.text.lastIndexOf('\n', end)

      if (paragraph > start + limit / 2) {
        end = paragraph
      }

      if (/[\uD800-\uDBFF]/.test(payload.text[end - 1])) {
        // Telegram compte en UTF-16, mais un emoji doit rester entier à l’affichage.
        end--
      }
    }

    // Chaque fragment possède ses propres offsets ; les entités qui traversent
    // la coupure sont bornées à leur partie visible dans ce fragment.
    const entities = payload.entities.flatMap((entity) => {
      const from = Math.max(start, entity.offset)
      const to = Math.min(end, entity.offset + entity.length)

      if (to > from) {
        return [{ ...entity, offset: from - start, length: to - from }]
      }

      return []
    })
    result.push({ text: payload.text.slice(start, end), entities })
    start = end
  }

  return result
}
