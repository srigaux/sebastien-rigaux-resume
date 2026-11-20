import type { Update } from 'grammy/types'

import { dispatchQueue } from '@/infrastructure/cloudflare/dispatch'
import type { Env } from '@/infrastructure/cloudflare/env'
import { reconcilePublications } from '@/infrastructure/cloudflare/publications'
import {
  errorFields,
  log,
  observe,
  withContext,
} from '@/infrastructure/observability/index'
import { InboxRepository } from '@/infrastructure/persistence/inbox'
import { Store } from '@/infrastructure/persistence/store'
import { handlePrismicWebhook } from '@/infrastructure/prismic/webhook'
import { handleUpdate } from '@/telegram/bot'

/** Expose l’entrée Workflow attendue par le binding Wrangler. */
export { CurationWorkflow } from '@/infrastructure/cloudflare/workflow'

const callbackMaxQueueAgeMs = 15_000

/** Traite les updates persistés sous lease, dans l’ordre. Un échec conserve l’update pour une reprise ultérieure par le cron. */
export async function drainInbox(env: Env) {
  if (await new Store(env.DB).processingSuspended()) {
    return
  }

  const rows = await new InboxRepository(env.DB).pendingUpdates(Date.now())

  for (const row of rows.results) {
    const lease = await new InboxRepository(env.DB).claimUpdate(
      Date.now() + 120_000,
      row.update_id,
      Date.now()
    )

    if (!lease.meta.changes) {
      continue
    }

    try {
      const update = JSON.parse(row.payload) as Update
      const ageMs = Date.now() - Date.parse(row.received_at)

      // Un clic ancien ne doit plus déclencher un effet. Toute action déjà
      // enregistrée dans D1 reste disponible pour le workflow.
      if (update.callback_query && ageMs >= callbackMaxQueueAgeMs) {
        log('telegram.callback.skipped', { updateId: row.update_id, ageMs })
        await new InboxRepository(env.DB).completeUpdate(row.update_id)
        continue
      }

      await withContext({ updateId: row.update_id }, () =>
        observe('telegram.update', {}, () => handleUpdate(env, update))
      )
      await new InboxRepository(env.DB).completeUpdate(row.update_id)
    } catch (error) {
      log(
        'inbox.failed',
        { updateId: row.update_id, ...errorFields(error) },
        'error'
      )
      // The lease expires and the cron retries. Inserts/actions are idempotent.
      break
    }
  }
}

/** Vide le lot disponible de l’inbox puis démarre ou réveille le travail de curation. */
export async function dispatch(env: Env) {
  await drainInbox(env)
  await dispatchQueue(env)
}

/** Entrées HTTP et cron du Worker ; authentifient, persistent puis délèguent aux adaptateurs. */
export default {
  /** Authentifie les webhooks, conserve l’update avant accusé et lance son traitement en arrière-plan. */
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const path = new URL(request.url).pathname

    if (path === '/prismic/webhook' && request.method === 'POST') {
      return handlePrismicWebhook(request, env, ctx)
    }

    if (path === '/health' && request.method === 'GET') {
      return Response.json({ ok: true })
    }

    if (path !== '/telegram' || request.method !== 'POST') {
      return new Response('Not found', { status: 404 })
    }

    if (
      !env.TELEGRAM_WEBHOOK_SECRET ||
      request.headers.get('X-Telegram-Bot-Api-Secret-Token') !==
        env.TELEGRAM_WEBHOOK_SECRET
    ) {
      return new Response('Unauthorized', { status: 401 })
    }

    const length = Number(request.headers.get('content-length'))

    if (length > 64_000) {
      return new Response('Too large', { status: 413 })
    }

    const body = await request.text()

    if (body.length > 64_000) {
      return new Response('Too large', { status: 413 })
    }

    let update: Update

    try {
      update = JSON.parse(body) as Update

      if (!Number.isSafeInteger(update.update_id)) {
        throw new Error()
      }
    } catch {
      return new Response('Invalid update', { status: 400 })
    }

    let sender

    if ('message' in update) {
      sender = update.message?.from?.id
    } else if ('callback_query' in update) {
      sender = update.callback_query?.from.id
    } else {
      sender = undefined
    }

    let chat

    if ('message' in update) {
      chat = update.message?.chat
    } else if ('callback_query' in update) {
      chat = update.callback_query?.message?.chat
    } else {
      chat = undefined
    }

    if (
      String(sender) !== env.TELEGRAM_USER_ID ||
      String(chat?.id) !== env.TELEGRAM_CHAT_ID ||
      chat?.type !== 'private'
    ) {
      return new Response('OK')
    }

    if (await new Store(env.DB).processingSuspended()) {
      return new Response('Processing suspended', { status: 503 })
    }

    const traceId = crypto.randomUUID()
    const receipt = await new InboxRepository(env.DB).receiveUpdate(
      update.update_id,
      body,
      new Date().toISOString()
    )
    log(receipt.meta.changes ? 'telegram.accepted' : 'telegram.duplicate', {
      traceId,
      updateId: update.update_id,
      updateType: 'message' in update ? 'message' : 'callback_query',
    })
    ctx.waitUntil(
      withContext({ updateId: update.update_id, traceId }, () =>
        observe('dispatch', {}, () => dispatch(env)).catch((error) =>
          log('dispatch.failed', errorFields(error), 'error')
        )
      )
    )
    return new Response('OK')
  },
  /** Réconcilie les publications puis reprend inbox et file, sauf suspension opérateur. */
  async scheduled(_event: ScheduledController, env: Env) {
    if (await new Store(env.DB).processingSuspended()) {
      return
    }

    try {
      await observe(
        'scheduled.publications',
        {},
        () => reconcilePublications(env),
        { lifecycleLogs: false }
      )
    } catch (error) {
      log('scheduled.publications.failed', errorFields(error), 'error')
    }

    await observe('scheduled.dispatch', {}, () => dispatch(env), {
      lifecycleLogs: false,
    })
  },
} satisfies ExportedHandler<Env>
