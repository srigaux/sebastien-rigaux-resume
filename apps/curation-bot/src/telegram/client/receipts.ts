import { type PublicationStage } from '@/domain/model'
import type { Store } from '@/infrastructure/persistence/store'

/** Construit la clé stable du premier accusé de réception d’une sélection. */
export function receiptKey(id: string) {
  return `telegram:receipt:${id}`
}

/** Choisit un reçu remplaçable pour la progression ; préserve les accusés anciens dont l’origine est inconnue. */
export async function processingReceiptKey(store: Store, id: string) {
  const receipt = await readReceiptKey(store, receiptKey(id))

  // Unknown legacy receipts may be old queue acknowledgements: keep them intact.
  if (
    receipt?.replaceable === true ||
    receipt?.kind === 'media' ||
    receipt?.revision !== undefined
  ) {
    return receiptKey(id)
  }

  return `telegram:processing:${id}`
}

/** Relit un reçu terminé et vérifie son identifiant Telegram avant de permettre sa réutilisation. */
export async function readReceiptKey(store: Store, key: string) {
  const operation = await store.operation(key)

  if (operation?.status !== 'done' || !operation.response) {
    return
  }

  const receipt = JSON.parse(operation.response) as {
    messageId: number
    revision?: number
    kind?: 'media'
    mediaKey?: string
    replaceable?: boolean
    text?: string
    complete?: boolean
    quoted?: boolean
    rich?: boolean
    publicationDone?: string[]
    publicationStage?: PublicationStage
  }

  if (Number.isSafeInteger(receipt.messageId) && receipt.messageId > 0) {
    return receipt
  }

  return undefined
}

/**
 * Envoie puis mémorise un reçu uniquement lorsqu’aucun reçu connu n’existe.
 *
 * @remarks
 * Un succès Telegram suivi d’une réponse perdue peut encore produire un doublon : l’API ne fournit pas de transaction atomique avec D1. Les reçus connus évitent les renvois lors des rejeux ordinaires.
 */
export async function ensureReceipt(
  store: Store,
  key: string,
  id: string,
  send: () => Promise<{ message_id: number }>,
  metadata: {
    replaceable?: boolean
    text?: string
    complete?: boolean
    quoted?: boolean
    rich?: boolean
  } = {}
) {
  if (await readReceiptKey(store, key)) {
    return
  }

  const receipt = await send()
  await store.messages.recordReceipt(
    key,
    id,
    'telegram.receipt',
    JSON.stringify({ messageId: receipt.message_id, ...metadata }),
    new Date().toISOString()
  )
}
