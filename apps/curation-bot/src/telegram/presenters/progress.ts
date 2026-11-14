import { InlineKeyboard } from 'grammy'

import { type Item, type PublicationStage } from '@/domain/model'
import { selectionLabel } from '@/domain/selection-code'
import { publicationStarted } from '@/features/publication/machine'
import { type Env } from '@/infrastructure/cloudflare/env'
import { errorFields, log } from '@/infrastructure/observability/index'
import { Store } from '@/infrastructure/persistence/store'
import { telegramApi } from '@/telegram/client/api'
import { isMissingMessage, isNotModified } from '@/telegram/client/errors'
import { remember } from '@/telegram/client/messages'
import { ensureReceipt, readReceiptKey } from '@/telegram/client/receipts'
import {
  type AnalysisStage,
  analysisText,
  publicationChecklist,
} from '@/telegram/presenters/format'
import { button } from '@/telegram/presenters/keyboards'
import { sendProposal } from '@/telegram/presenters/proposal'

/** Annonce une attente de retry puis la reprise en réutilisant le même reçu, sans ajouter de politique de retry Telegram. */
export async function retryWaitNotice(
  env: Env,
  item: Item,
  name: string,
  delayMs?: number
) {
  const store = new Store(env.DB)
  const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')
  const key = `telegram:retry-wait:${item.id}:${name}`

  if (delayMs !== undefined) {
    const minutes = Math.ceil(delayMs / 60_000)
    const until = new Intl.DateTimeFormat('fr-BE', {
      timeZone: 'Europe/Brussels',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(Date.now() + delayMs))
    const subject = /image|icon/.test(name)
      ? 'Le serveur du média'
      : 'Le service distant'

    const text = `⏳ ${subject} demande de patienter avant une nouvelle tentative.\nReprise dans environ ${minutes} minute(s), vers ${until} (heure belge).`
    const kb = !publicationStarted(item.state)
      ? new InlineKeyboard().text('🗑 Annuler', button(item, 'cancel'))
      : undefined

    await ensureReceipt(store, key, item.id, () =>
      api.sendMessage(item.chat_id, text, kb ? { reply_markup: kb } : {})
    )
    const receipt = await readReceiptKey(store, key)

    if (receipt) {
      await remember(store, item, receipt.messageId)
    }
  } else {
    const receipt = await readReceiptKey(store, key)

    if (!receipt) {
      return
    }

    try {
      await api.editMessageText(
        item.chat_id,
        receipt.messageId,
        '🔄 L’attente est terminée, je reprends le traitement.',
        { reply_markup: { inline_keyboard: [] } }
      )
    } catch (error) {
      if (!isNotModified(error) && !isMissingMessage(error)) {
        throw error
      }
    }
  }
}

/** Met à jour le message de progression de publication, séparément de la confirmation du site déployé. */
export async function publicationNotice(
  env: Env,
  item: Item,
  stage: boolean | PublicationStage = false,
  detail?: string
) {
  const complete = stage === true

  try {
    const store = new Store(env.DB)
    const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')
    const key = `telegram:publication:${item.id}`
    let receipt = await readReceiptKey(store, key)

    if (receipt?.complete) {
      return
    }

    const checklist = publicationChecklist(
      item,
      stage === true || stage === false ? 'prepare' : stage,
      receipt?.publicationDone,
      receipt?.publicationStage,
      detail
    )
    let text

    if (complete) {
      text =
        '🚀 C’est publié ! Les versions FR et EN sont prêtes dans Prismic.\nElles apparaîtront sur le site après sa prochaine reconstruction.'
    } else if (stage === 'accepted') {
      text =
        '✅ Publication FR/EN acceptée par Prismic !\nLa file continue ; je vérifie la mise en ligne en arrière-plan.'
    } else if (stage === 'attention') {
      text = `⚠️ La mise en ligne de ${item.state.draft?.fr.title ?? selectionLabel(item)} reste à confirmer.\n🔗 ${item.state.url}\nUtilise /retry ${selectionLabel(item)} pour vérifier ou choisir comment poursuivre.`
    } else if (stage === 'unconfirmed') {
      text = `⚠️ La réponse de publication manque pour ${selectionLabel(item)}. Je vais te proposer les actions de déblocage, sans recréer les documents.`
    } else {
      text = checklist.text
    }

    const metadata = {
      text,
      complete,
      publicationDone: checklist.done,
      publicationStage: checklist.stage,
    }

    if (receipt?.text === text) {
      await store.completed(key, { ...receipt, ...metadata })
      return
    }

    if (receipt) {
      try {
        await api.editMessageText(item.chat_id, receipt.messageId, text)
        await store.completed(key, { ...receipt, ...metadata })
        return
      } catch (error) {
        if (isNotModified(error)) {
          await store.completed(key, { ...receipt, ...metadata })
          return
        }

        if (!isMissingMessage(error)) {
          throw error
        }
      }
    }

    // Recreate a deleted progress message once, then keep editing its replacement.
    const sendKey = receipt ? `${key}:replacement:${receipt.messageId}` : key
    await ensureReceipt(
      store,
      sendKey,
      item.id,
      () => api.sendMessage(item.chat_id, text),
      metadata
    )
    receipt = await readReceiptKey(store, sendKey)

    if (receipt && sendKey !== key) {
      await store.completed(key, { ...receipt, ...metadata })
    }
  } catch (error) {
    // UI updates must never cause a Prismic operation to fail or be retried.
    if (complete) {
      throw error
    }

    log(
      'telegram.publication_progress.failed',
      { itemId: item.id, ...errorFields(error) },
      'warn'
    )
  }
}

/** Met à jour la progression de préparation sans transformer une erreur Telegram en échec éditorial. */
export async function analysisNotice(
  env: Env,
  item: Item,
  stage: AnalysisStage | 'paused' | 'cancelled'
) {
  if (
    (item.state.draft && !item.state.needsRevision) ||
    publicationStarted(item.state)
  ) {
    return
  }

  try {
    const store = new Store(env.DB)
    const key = `telegram:analysis:${item.id}`
    const old = await store.operation(key)
    const previous = old?.response
      ? (JSON.parse(old.response) as {
          text: string
          stage: AnalysisStage
        })
      : undefined

    const active =
      stage === 'paused' || stage === 'cancelled'
        ? (previous?.stage ?? 'catalog')
        : stage

    const text = analysisText(
      item,
      active,
      stage === 'paused',
      stage === 'cancelled'
    )

    if (previous?.text === text) {
      return
    }

    const analysisKeyboard =
      stage === 'paused' || stage === 'cancelled'
        ? new InlineKeyboard([])
        : new InlineKeyboard().text('🗑 Annuler', button(item, 'cancel'))

    await sendProposal(
      item,
      { topics: [], sources: [] },
      telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable'),
      store,
      text,
      analysisKeyboard
    )
    await store.messages.recordAnalysis(
      key,
      item.id,
      JSON.stringify({ text, stage: active }),
      new Date().toISOString()
    )
  } catch (error) {
    log(
      'telegram.analysis_progress.failed',
      { itemId: item.id, ...errorFields(error) },
      'warn'
    )
  }
}
