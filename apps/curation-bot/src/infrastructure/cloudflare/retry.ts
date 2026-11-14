import { type ReasonCode, reasons } from '@/domain/error-reasons'
import { BotError, MediaRejected, isSubrequestLimit } from '@/domain/errors'
import type { Steps } from '@/features/shared/execution'
import { captureDiagnostic } from '@/infrastructure/observability/diagnostic'
import { errorFields, log } from '@/infrastructure/observability/index'

/** Réexporte le port d’exécution durable sans exposer le SDK aux fonctionnalités. */
export type { Steps } from '@/features/shared/execution'
/** Échec externe classifié avec les informations nécessaires à une reprise durable bornée. */
export class RemoteError extends BotError {
  /** Conserve la possibilité de reprise et le délai fournisseur, sans imposer une nouvelle tentative à l’appelant. */
  constructor(
    message: string,
    /** Autorise une nouvelle tentative selon la nature de l’erreur ; ne dispense pas des gardes du journal. */
    readonly retryable: boolean,
    /** Signale un dépassement de délai, distinct d’un refus explicite du service. */
    readonly timeout = false,
    /** Délai minimal demandé par le fournisseur, en millisecondes. */
    readonly retryAfter = 0,
    /** Identifiant fournisseur permettant de retrouver la requête en échec. */
    readonly requestId?: string,
    code?: ReasonCode,
    httpStatus?: number
  ) {
    super(message, code ?? defaultFailureCode(timeout, retryAfter), httpStatus)
  }
}

/** Convertit un délai en secondes ou une date HTTP en attente minimale, exprimée en millisecondes. */
function parseRetryAfter(headers?: {
  get(name: string): string | null
}): number {
  const value = headers?.get('retry-after')

  if (!value) {
    return 0
  }

  const seconds = Number(value)

  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000)
  }

  return Math.max(0, Date.parse(value) - Date.now()) || 0
}

/** Convertit une erreur externe en décision de retry ; les refus métier restent non rejouables automatiquement. */
export function classify(error: unknown): RemoteError {
  if (isSubrequestLimit(error)) {
    return new RemoteError(
      reasons.worker_subrequests,
      false,
      false,
      0,
      undefined,
      'worker_subrequests'
    )
  }

  if (error instanceof RemoteError) {
    return error
  }

  if (error instanceof BotError) {
    return new RemoteError(
      error.message,
      false,
      false,
      0,
      undefined,
      error.reasonCode,
      error.statusCode
    )
  }

  const e = error as {
    status?: number
    statusCode?: number
    name?: string
    headers?: Headers
    requestID?: string
    request_id?: string
  }
  const status = e?.status ?? e?.statusCode
  const timeout =
    status === 408 ||
    ['AbortError', 'TimeoutError', 'APIConnectionTimeoutError'].includes(
      e?.name ?? ''
    )
  const remoteFailureMessage = status
    ? `Service distant : HTTP ${status}.`
    : ('Connexion au service distant interrompue.' as const)

  return new RemoteError(
    remoteFailureMessage,
    timeout || !status || status === 429 || status >= 500,
    timeout,
    parseRetryAfter(e?.headers),
    e?.requestID ?? e?.request_id,
    remoteFailureCode(timeout, status),
    status
  )
}

/** Exécute une opération avec des reprises durables bornées et des délais mémorisés par le Workflow. */
export async function retry<T>(
  step: Steps,
  name: string,
  operation: (attempt: number, afterTimeout: boolean) => Promise<T>,
  random = Math.random
): Promise<T> {
  let timedOut = false

  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await step.do(
      `${name}-${attempt}`,
      { retries: { limit: 0, delay: '1 second' }, timeout: '5 minutes' },
      async () => {
        const started = Date.now()

        try {
          const value = await operation(attempt, timedOut)
          return { ok: true as const, value }
        } catch (e) {
          const error = classify(e)
          const details = {
            ...errorFields(e),
            reasonCode: error.reasonCode,
            httpStatus: errorFields(e).httpStatus ?? error.statusCode,
          }
          log(
            'retry.failed',
            {
              operation: name,
              attempt: attempt + 1,
              ...details,
              durationMs: Date.now() - started,
              providerRequestId:
                errorFields(error).providerRequestId ??
                errorFields(e).providerRequestId,
              timeout: error.timeout,
              retryable: error.retryable,
              exhausted: attempt === 2,
            },
            'warn'
          )
          return {
            ok: false as const,
            diagnostic: {
              ...captureDiagnostic(e, name),
              cause:
                e instanceof BotError
                  ? captureDiagnostic(e, name).cause
                  : error.message,
              reasonCode: error.reasonCode,
              attempt: attempt + 1,
              maxAttempts: 3,
            },
            errorType: errorFields(e).errorType,
            message: error.message,
            retryable: error.retryable,
            reasonCode: error.reasonCode,
            httpStatus: details.httpStatus,
            timeout: error.timeout,
            retryAfter: error.retryAfter,
            mediaFilename: e instanceof MediaRejected ? e.filename : undefined,
          }
        }
      }
    )

    if (result.ok) {
      return result.value
    }

    if (!result.retryable || attempt === 2) {
      log(
        'retry.stopped',
        {
          operation: name,
          attempt: attempt + 1,
          exhausted: attempt === 2,
          reasonCode: result.reasonCode,
          httpStatus: result.httpStatus,
          retryable: result.retryable,
        },
        'error'
      )

      if (result.mediaFilename) {
        const rejected = new MediaRejected(result.mediaFilename)
        rejected.diagnostic = result.diagnostic
        throw rejected
      }

      const failure = new BotError(
        result.message,
        result.reasonCode,
        typeof result.httpStatus === 'number' ? result.httpStatus : undefined
      )
      failure.diagnostic = result.diagnostic
      throw failure
    }

    timedOut ||= result.timeout
    const delayMs = Math.max(
      result.retryAfter,
      [5000, 15000][attempt] * (0.8 + random() * 0.4)
    )
    log('retry.scheduled', { operation: name, attempt: attempt + 2, delayMs })
    await step.sleep(`${name}-backoff-${attempt}`, delayMs, result.diagnostic)
  }

  throw new Error('Unreachable')
}

/** Expose la conversion de Retry-After en durée pour la politique durable commune. */
export { parseRetryAfter as retryAfter }

/** Classe un échec sans code fournisseur explicite. */
function defaultFailureCode(timeout: boolean, retryAfter: number) {
  if (timeout) {
    return 'timeout' as const
  } else if (retryAfter) {
    return 'rate_limited' as const
  }

  return 'network' as const
}

/** Classe le délai dépassé, le débit, les erreurs serveur et les refus. */
function remoteFailureCode(timeout: boolean, status: number | undefined) {
  if (timeout) {
    return 'timeout' as const
  } else if (status === 429) {
    return 'rate_limited' as const
  } else if (status && status >= 500) {
    return 'remote_failed' as const
  } else if (status) {
    return 'remote_rejected' as const
  }

  return 'network' as const
}
