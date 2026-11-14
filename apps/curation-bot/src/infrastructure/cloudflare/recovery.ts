import { recoveryCallback as callback } from '@/features/recovery/callbacks'
import { beginRecovery as begin } from '@/features/recovery/inspect'
import type { RecoveryServices } from '@/features/recovery/ports'
import { recoveryReply as reply } from '@/features/recovery/replies'
import { errorFields, log } from '@/infrastructure/observability/index'
import { JournalRepository } from '@/infrastructure/persistence/journal'
import { PublicationRepository } from '@/infrastructure/persistence/publication'
import { RecoveryRepository } from '@/infrastructure/persistence/recovery'
import { Store } from '@/infrastructure/persistence/store'
import { readClient } from '@/infrastructure/prismic/catalog'
import { verifyPublication } from '@/infrastructure/prismic/documents'
import { type TelegramExecution, telegramApi } from '@/telegram/client/api'
import { isNotModified } from '@/telegram/client/errors'

import type { Env } from './env'

/** Assemble les ports de récupération et sélectionne explicitement la politique Telegram interactive ou durable. */
export function recoveryServices(
  env: Env,
  execution: TelegramExecution = 'interactive'
): RecoveryServices {
  const publications = new PublicationRepository(env.DB)
  const recovery = new RecoveryRepository(env.DB)
  const api = telegramApi(env.TELEGRAM_BOT_TOKEN, execution)
  return {
    scope: env,
    store: new Store(env.DB),
    lockOwner: (repository) => publications.lockOwner(repository),
    busyCheck: async (id) =>
      Boolean(await publications.busyCheck(id, Date.now())),
    operations: async (id) =>
      (await new JournalRepository(env.DB).recoverableOperations(id)).results,
    publicationCheck: async (id) =>
      Boolean(await publications.publicationCheck(id)),
    claimCheck: async (id) =>
      (
        await publications.claimRecoveryCheck(
          Date.now() + 120_000,
          id,
          Date.now()
        )
      ).meta.changes > 0,
    completeNotification: async (id) => {
      await publications.completeNotification(id)
    },
    confirmPublication: (item) =>
      publications.confirmPublication(item, env.PRISMIC_REPOSITORY),
    releaseCheck: async (id) => {
      await publications.releaseCheck(id)
    },
    resolve: (session, retry) => recovery.resolve(env, session, retry),
    skip: (session) => recovery.skip(env, session),
    readDocuments: async (type) =>
      (
        await readClient(env).getAllByType(type, {
          lang: '*',
          ...(type === 'curated_link' ? { fetch: ['curated_link.url'] } : {}),
        })
      ).map((doc) => {
        const documentUrl =
          'url' in doc.data && 'url' in doc.data.url
            ? doc.data.url.url
            : undefined

        return {
          id: doc.id,
          uid: doc.uid,
          lang: doc.lang,
          translations: (doc.alternate_languages ?? []).map(
            (translation) => translation.id
          ),
          url: documentUrl,
        }
      }),
    verifyPublication: (item) => verifyPublication(env, item),
    send: (text) => api.sendMessage(env.TELEGRAM_CHAT_ID, text),
    edit: async (id, text, buttons) => {
      try {
        await api.editMessageText(env.TELEGRAM_CHAT_ID, id, text, {
          reply_markup: buttons,
          link_preview_options: { is_disabled: true },
        })
      } catch (error) {
        if (!isNotModified(error)) {
          throw error
        }
      }
    },
    readFailed: (id, error) =>
      log(
        'publication.recovery.read_failed',
        { itemId: id, ...errorFields(error) },
        'warn'
      ),
    applied: (s) =>
      log('publication.recovery.applied', {
        itemId: s.itemId,
        revision: s.revision,
        generation: s.generation,
        decision: s.mode,
      }),
  }
}

/** Ouvre l’inspection avec les adaptateurs Cloudflare ; le cron doit demander le mode Telegram durable. */
export const beginRecovery = (
  env: Env,
  id: string,
  execution: TelegramExecution = 'interactive'
) => begin(recoveryServices(env, execution), id)
/** Raccorde un bouton Telegram au dialogue de récupération et à ses gardes de persistance. */
export const recoveryCallback = (env: Env, data: string, messageId: number) =>
  callback(recoveryServices(env), data, messageId)
/** Raccorde une réponse textuelle au dialogue sans accepter un identifiant hors de la question correspondante. */
export const recoveryReply = (
  env: Env,
  replyId: number | undefined,
  text: string
) => reply(recoveryServices(env), replyId, text)
