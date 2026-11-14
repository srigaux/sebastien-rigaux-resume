import { type Diagnostic, diagnosticSchema } from '@/domain/diagnostic'
import { BotError } from '@/domain/errors'

import { errorFields } from './index'

/** Identifie le service à partir de l’étape contrôlée par le workflow. */
export function operationProvider(operation: string): string {
  if (operation.includes('extract')) {
    return 'Context.dev'
  }

  if (/generate|revise|tag-edit/.test(operation)) {
    return 'OpenAI'
  }

  if (
    /catalog|publish|prismic|create-fr|create-en|write-fr|write-en/.test(
      operation
    )
  ) {
    return 'Prismic'
  }

  if (/image|icon|media/.test(operation)) {
    return 'Serveur du média'
  }

  return 'Traitement du lien'
}

/** Retire les secrets et adresses d’un texte diagnostic avant stockage et affichage. */
export function redactDiagnostic(value: string): string {
  return value
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/(?:Bearer\s+|sk-)[\w.-]+/gi, '[secret]')
    .replace(
      /((?:token|password|secret|api[_-]?key|authorization)\s*[=:]\s*)[^\s,;]+/gi,
      '$1[secret]'
    )
    .slice(0, 1200)
}

/** Capture les métadonnées autorisées ; ne copie jamais le corps ni les headers d’une erreur SDK. */
export function captureDiagnostic(
  error: unknown,
  operation: string
): Diagnostic {
  if (error instanceof BotError && error.diagnostic) {
    return error.diagnostic
  }

  const fields = errorFields(error)
  const cause =
    error instanceof BotError
      ? redactDiagnostic(error.message)
      : 'Échec technique ; consulte le type, le statut HTTP et la pile.'
  return diagnosticSchema.parse({
    operation,
    provider: operationProvider(operation),
    errorType: fields.errorType ?? 'UnknownError',
    cause,
    reasonCode: fields.reasonCode,
    httpStatus: fields.httpStatus,
    requestId: fields.providerRequestId,
    stack: fields.stack,
    occurredAt: new Date().toISOString(),
  })
}
