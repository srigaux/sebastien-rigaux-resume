import { FormattedString as F } from '@grammyjs/parse-mode'
import { type Api, InlineKeyboard } from 'grammy'

import { type Catalog, type Item } from '@/domain/model'
import { selectionLabel } from '@/domain/selection-code'
import { type Env } from '@/infrastructure/cloudflare/env'
import { Store } from '@/infrastructure/persistence/store'
import { telegramApi } from '@/telegram/client/api'
import { conversationReply } from '@/telegram/client/conversation'
import { isMissingMessage, isNotModified } from '@/telegram/client/errors'
import { remember, sendText } from '@/telegram/client/messages'
import { ensureReceipt, readReceiptKey } from '@/telegram/client/receipts'
import { duplicateMessage, proposalMessage } from '@/telegram/presenters/format'
import {
  button,
  formatKeyboard,
  keyboard,
  sourceKeyboard,
} from '@/telegram/presenters/keyboards'
import { sendProposal } from '@/telegram/presenters/proposal'

import { type Incident, incidentFor, richIncidentMessage } from './diagnostic'
import { join } from './message'
import { richProposal } from './rich-message'

/** Présente le choix de format dans la proposition existante et mémorise la référence du message affiché. */
export async function formatMenu(env: Env, item: Item, cats: Catalog) {
  const store = new Store(env.DB)
  const messageId = await sendProposal(
    item,
    cats,
    telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable'),
    store,
    join(
      [proposalMessage(item, cats), F.i('Choisis le type de la ressource.')],
      '\n\n'
    ),
    formatKeyboard(item),
    richProposal(item, cats, 'Choisis le type de la ressource.')
  )
  item.state.proposalMessageId = messageId
  item.state.sourceEditMessageId = messageId
  await remember(store, item, messageId)
}

/** Présente le choix de source dans le message de relecture, avec les références nécessaires aux réponses. */
export async function sourceMenu(env: Env, item: Item, cats: Catalog) {
  const store = new Store(env.DB)
  const messageId = await sendProposal(
    item,
    cats,
    telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable'),
    store,
    join(
      [
        proposalMessage(item, cats),
        F.i('Choisis une source de découverte ou « Aucun ».'),
      ],
      '\n\n'
    ),
    sourceKeyboard(item, cats),
    richProposal(item, cats, 'Choisis une source de découverte ou « Aucun ».')
  )
  item.state.proposalMessageId = messageId
  item.state.sourceEditMessageId = messageId
  await remember(store, item, messageId)
}

/** Choisit la vue correspondant à l’état et au sous-menu courants puis livre ses messages et médias. */
export async function deliverPresentation(
  env: Env,
  item: Item,
  cats: Catalog,
  attempt?: string
) {
  if (item.state.reviewMenu === 'formats') {
    return formatMenu(env, item, cats)
  }

  if (item.state.reviewMenu === 'sources') {
    return sourceMenu(env, item, cats)
  }

  if (item.state.reviewMenu === 'images') {
    const object = await env.BUCKET.get(item.state.extractionKey!)
    const extraction = await object?.json<{ imageUrls: string[] }>()
    const kb = new InlineKeyboard()
    const choices = extraction?.imageUrls.slice(0, 12) ?? []
    choices.forEach((_url, i) =>
      kb.text(`Image ${i + 1}`, button(item, 'image', String(i))).row()
    )
    kb.text('Sans image', button(item, 'image', 'none'))
    const message = await sendText(
      env,
      `Fiche ${selectionLabel(item)} — version ${item.state.revision}\nChoisis une image extraite de la page :\n${choices.map((url, i) => `${i + 1}. ${url}`).join('\n')}`,
      kb
    )
    await remember(new Store(env.DB), item, message.message_id)
    return
  }

  const store = new Store(env.DB)
  const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')
  const s = item.state
  const draft = s.draft
  const header = `Fiche ${selectionLabel(item)} — version ${s.revision}`
  const messages: string[] = []

  if (s.choices?.length) {
    messages.push(
      `${header}\nPlusieurs liens ont été trouvés. Lequel faut-il traiter ?\n${s.choices.map((u, i) => `${i + 1}. ${u}`).join('\n')}`
    )
  } else if (item.status === 'duplicate') {
    const messageId = await sendProposal(
      item,
      cats,
      api,
      store,
      duplicateMessage(item)
    )
    await remember(store, item, messageId)
    return
  } else if (item.status === 'waiting_publish_slot') {
    const messageId = await sendProposal(
      item,
      cats,
      api,
      store,
      '⏳ Ta sélection est validée et attend son tour de publication. Je continue à préparer les liens suivants pendant cette attente.\nElle sera publiée automatiquement dès que Prismic sera disponible. Tu peux encore l’annuler.'
    )
    await remember(store, item, messageId)
    return
  } else if (item.status === 'error') {
    // Le reçu reste propre à la tentative, mais les reprises éditent le même diagnostic.
    const incident = incidentFor(item)
    const key = `telegram:error:${item.id}:${attempt ?? `${item.generation}:${s.revision}`}`
    await ensureReceipt(
      store,
      key,
      item.id,
      () => deliverIncident(api, store, item, incident),
      { rich: true }
    )
    const receipt = await readReceiptKey(store, key)

    if (receipt) {
      if (receipt.rich) {
        incident.presentation = 'rich'
      }

      await store.messages.rememberMessage(
        item.chat_id,
        receipt.messageId,
        item.id,
        item.state.revision,
        'diagnostic'
      )
      await store.messages.recordReceipt(
        `telegram:incident:${item.chat_id}:${receipt.messageId}`,
        item.id,
        'telegram.incident',
        JSON.stringify(incident),
        new Date().toISOString()
      )
      await store.completed(
        `telegram:incident:${item.chat_id}:${receipt.messageId}`,
        incident
      )
    }

    return
  } else if (draft) {
    const messageId = await sendProposal(item, cats, api, store)
    s.proposalMessageId = messageId
    await remember(store, item, messageId)
    return
  }

  for (let i = 0; i < messages.length; i++) {
    const message = await sendText(
      env,
      messages[i],
      i === messages.length - 1 ? keyboard(item, cats) : undefined
    )
    await remember(store, item, message.message_id)
  }
}

/** Livre la présentation et retourne uniquement ses métadonnées sérialisables. Le Workflow est responsable du checkpoint de la fiche complète. */
export async function present(
  env: Env,
  item: Item,
  cats: Catalog,
  attempt?: string
) {
  await deliverPresentation(env, item, cats, attempt)
  return {
    previewImageKey: item.state.previewImageKey ?? null,
    proposalMessageId: item.state.proposalMessageId ?? null,
    sourceEditMessageId: item.state.sourceEditMessageId ?? null,
  }
}

/** Réutilise le dernier message d’erreur ; ne renvoie un message que si celui-ci a été supprimé. */
async function deliverIncident(
  api: Api,
  store: Store,
  item: Item,
  incident: Incident
) {
  const previous = await store.messages.latestDiagnostic(item.chat_id, item.id)
  const content = richIncidentMessage(incident)
  const reply_markup = new InlineKeyboard(incident.buttons)

  if (previous) {
    try {
      await api.editMessageText(item.chat_id, previous.message_id, content, {
        reply_markup,
      })
      return { message_id: previous.message_id }
    } catch (error) {
      if (isNotModified(error)) {
        return { message_id: previous.message_id }
      }

      if (!isMissingMessage(error)) {
        throw error
      }
    }
  }

  return api.sendRichMessage(item.chat_id, content, {
    ...(await conversationReply(store, item)),
    reply_markup,
  })
}
