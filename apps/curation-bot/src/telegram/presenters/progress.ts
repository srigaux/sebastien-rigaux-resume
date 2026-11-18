import { InlineKeyboard } from 'grammy'

import type { Diagnostic } from '@/domain/diagnostic'
import type { Item, PublicationStage } from '@/domain/model'
import { selectionLabel } from '@/domain/selection-code'
import { publicationStarted } from '@/features/publication/machine'
import type { Env } from '@/infrastructure/cloudflare/env'
import { operationProvider } from '@/infrastructure/observability/diagnostic'
import { errorFields, log } from '@/infrastructure/observability/index'
import { Store } from '@/infrastructure/persistence/store'
import { TelegramLinksRepository } from '@/infrastructure/persistence/telegram-links'
import { telegramApi } from '@/telegram/client/api'
import { conversationReply } from '@/telegram/client/conversation'
import { ensureReceipt, readReceiptKey } from '@/telegram/client/receipts'

import { followupKey, recordProgress, updateFollowup } from './followup'
import {
  type AnalysisStage,
  analysisText,
  publicationChecklist,
} from './format'
import { button } from './keyboards'
import { linkHeading, withoutLinkHeading } from './labels'

/** Annonce une attente automatique dans le suivi, sans ajouter de notification. */
export async function retryWaitNotice(
  env: Env,
  item: Item,
  name: string,
  delayMs?: number,
  diagnostic?: Diagnostic
) {
  const repo = new TelegramLinksRepository(env.DB)
  const previous = (await repo.get(item.id)).progress

  if (delayMs === undefined) {
    await updateFollowup(
      env,
      item,
      previous?.resumeText ??
        previous?.text ??
        `${linkHeading(item)}\n🔄 Traitement repris.`,
      undefined,
      previous?.phase
    )

    if (previous) {
      await repo.progress(item.id, {
        phase: previous.phase,
        stage: previous.stage,
        text: previous.resumeText ?? previous.text,
      })
    }

    return
  }

  const until = new Intl.DateTimeFormat('fr-BE', {
    timeZone: 'Europe/Brussels',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(Date.now() + delayMs))
  const attempt = Number(/-backoff-(\d+)$/.exec(name)?.[1] ?? 0) + 1
  const text = `${linkHeading(item)}\n⏳ ${diagnostic?.provider ?? operationProvider(name)} — nouvelle tentative prévue\n${diagnostic?.httpStatus ? `HTTP ${diagnostic.httpStatus} · ` : ''}${diagnostic?.errorType ?? ''}\nÉtape : ${name.replace(/-backoff-\d+$/, '')}\nTentative ${attempt}/3 échouée. Reprise à ${until} (Europe/Brussels).\nAucune action nécessaire.`
  const kb = new InlineKeyboard([])

  if (!publicationStarted(item.state)) {
    kb.text('🗑 Annuler', button(item, 'cancel'))
  }

  await updateFollowup(env, item, text, kb, previous?.phase)
  await repo.progress(item.id, {
    phase: previous?.phase ?? 'preparation',
    stage: previous?.stage ?? name,
    text,
    resumeText: previous?.resumeText ?? previous?.text,
    retry: diagnostic
      ? { ...diagnostic, retryAt: new Date(Date.now() + delayMs).toISOString() }
      : undefined,
  })
}

/** Actualise le suivi et notifie une seule fois la confirmation Prismic. */
export async function publicationNotice(
  env: Env,
  item: Item,
  stage: boolean | PublicationStage | 'requested' = false,
  detail?: string
) {
  const store = new Store(env.DB)
  const api = telegramApi(env.TELEGRAM_BOT_TOKEN, 'durable')
  const key = followupKey(item.id, 'publication')
  const existing = await readReceiptKey(store, key)
  const legacy = await readReceiptKey(store, `telegram:publication:${item.id}`)

  if (
    existing?.complete ||
    legacy?.complete ||
    (stage === 'requested' && existing)
  ) {
    return
  }

  const text = publicationText(item, stage, detail)

  try {
    await updateFollowup(env, item, text, undefined, 'publication')
    await recordProgress(env, item, 'publication', String(stage), text)

    if (stage === true) {
      const reply = await conversationReply(store, item)
      await ensureReceipt(
        store,
        `telegram:publication-result:${item.id}`,
        item.id,
        () =>
          api.sendMessage(
            item.chat_id,
            reply.reply_parameters ? withoutLinkHeading(text) : text,
            {
              ...reply,
              link_preview_options: { is_disabled: true },
            }
          )
      )
      const receipt = await readReceiptKey(store, key)

      if (receipt) {
        await store.completed(key, {
          ...receipt,
          complete: true,
        })
      }
    }
  } catch (error) {
    if (stage === true) {
      throw error
    }

    log(
      'telegram.publication_progress.failed',
      { itemId: item.id, ...errorFields(error) },
      'warn'
    )
  }
}

/** Distingue acceptation, confirmation et déploiement non vérifié. */
function publicationText(
  item: Item,
  stage: boolean | PublicationStage | 'requested',
  detail?: string
) {
  const header = linkHeading(item)

  if (stage === 'requested') {
    return `${header}\n📨 Demande de publication enregistrée.\nLes vérifications vont démarrer ; les étapes seront affichées dans ce message.`
  }

  if (stage === true) {
    return `${header}\n✅ Publication FR/EN confirmée dans Prismic.\nDéploiement du site non vérifié.`
  }

  if (stage === 'accepted') {
    return `${header}\n⏳ Demande acceptée par Prismic.\nLa file continue ; confirmation FR/EN en arrière-plan.`
  }

  if (stage === 'attention' || stage === 'unconfirmed') {
    return `${header}\n⚠️ Publication à examiner.\nLa confirmation Prismic manque. Utilise /retry ${selectionLabel(item)}.`
  }

  if (stage === 'paused') {
    return `${header}\n⏸ Publication interrompue.\nLe diagnostic et les actions sont disponibles dans le message d’erreur.`
  }

  return `${header}\n${publicationChecklist(item, stage === false ? 'prepare' : stage, [], undefined, detail).text}`
}

/** Affiche l’étape réellement en cours, sans déduire la réussite des étapes précédentes. */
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
    const repo = new TelegramLinksRepository(env.DB)
    const previous = (await repo.get(item.id)).progress
    const active =
      stage === 'paused' || stage === 'cancelled'
        ? (previous?.stage ?? 'catalog')
        : stage
    const text = `${linkHeading(item)}\n${analysisText(item, active as AnalysisStage, stage === 'paused', stage === 'cancelled')}`
    const kb = new InlineKeyboard([])

    if (stage !== 'paused' && stage !== 'cancelled') {
      kb.text('🗑 Annuler', button(item, 'cancel'))
    }

    await updateFollowup(env, item, text, kb)
    await recordProgress(env, item, 'preparation', active, text)
  } catch (error) {
    log(
      'telegram.analysis_progress.failed',
      { itemId: item.id, ...errorFields(error) },
      'warn'
    )
  }
}
