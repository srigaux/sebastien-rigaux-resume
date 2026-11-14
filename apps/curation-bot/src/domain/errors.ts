import { type ReasonCode, reasons } from '@/domain/error-reasons'

import type { Diagnostic } from './diagnostic'

/** Produit un message affichable sans divulguer un corps de requête, un secret ou une erreur brute de SDK. */
export function errorText(error: unknown): string {
  if (isSubrequestLimit(error)) {
    return reasons.worker_subrequests
  }

  // Do not expose credentials, SDK request bodies, or raw provider responses in the chat.
  if (error instanceof Error && error.name === 'BotError') {
    return error.message
  }

  return 'Le service a rencontré une erreur. Utilise /retry ; consulte les journaux avec l’identifiant de la fiche.'
}

/** Erreur métier dont le message peut être présenté à l’utilisateur. */
export class BotError extends Error {
  /** Diagnostic original conservé lors des reprises durables. */
  diagnostic?: Diagnostic

  /** Associe un message affichable à un motif de diagnostic stable. */
  constructor(
    message: string,
    /** Ne conserve qu’un motif présent dans le catalogue, pour écarter les valeurs externes arbitraires. */
    readonly reasonCode: ReasonCode = 'business_rule',
    /** Code HTTP disponible pour classifier l’échec et choisir la politique de retry. */
    readonly statusCode?: number
  ) {
    super(message)
    this.name = 'BotError'
  }
}

/** Écriture dont la réponse manque : la reprise exige un rapprochement avec Prismic. */
export class AmbiguousWrite extends BotError {
  /** Identifie l’opération incertaine dans le message de reprise, sans l’autoriser à être renvoyée. */
  constructor(key: string, statusCode?: number) {
    super(
      `⏸ Prismic a peut-être enregistré une écriture, mais sa réponse manque. Vérifie le brouillon dans sa release de migration avant de reprendre pour éviter un doublon. Les liens en attente sont conservés. Réconciliation nécessaire pour l’opération ${key}.`,
      'write_unknown',
      statusCode
    )
  }
}

/** Refus explicite d’un média par Prismic, à traiter par correction ou omission confirmée. */
export class MediaRejected extends BotError {
  /** Conserve le nom du média refusé pour retrouver l’image ou l’icône concernée. */
  constructor(
    /** Nom transmis lors de l’envoi du média à Prismic. */
    readonly filename: string
  ) {
    super(
      `Prismic a refusé le média ${filename}. Une omission doit être confirmée.`,
      'media_rejected'
    )
  }
}

/** Reconnaît exclusivement le message de quota émis par le runtime Cloudflare. */
export function isSubrequestLimit(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith('Too many subrequests by single Worker invocation')
  )
}
