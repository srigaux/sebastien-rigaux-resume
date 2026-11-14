import { autoRetry } from '@grammyjs/auto-retry'
import { Api } from 'grammy'

/** Choisit entre la courte reprise interactive sur 429 et la reprise détenue exclusivement par l’orchestrateur durable. */
export type TelegramExecution = 'interactive' | 'durable'
/** Un seul retry sur refus de débit d’au plus deux secondes ; erreurs réseau, 5xx et migration de chat sont propagées. */
export const interactiveRetryOptions = {
  maxRetryAttempts: 1,
  maxDelaySeconds: 2,
  rethrowInternalServerErrors: true,
  rethrowHttpErrors: true,
  rethrowChatMigrationErrors: true,
} as const

/** Applique la politique de retry correspondant au propriétaire de l’exécution. */
export function configureTelegram(api: Api, execution: TelegramExecution) {
  if (execution === 'interactive') {
    api.config.use(autoRetry(interactiveRetryOptions))
  }

  return api
}

/** Crée un client Telegram avec délai borné et politique de retry explicite. */
export function telegramApi(token: string, execution: TelegramExecution) {
  return configureTelegram(
    new Api(token, { fetch, timeoutSeconds: 10 }),
    execution
  )
}
