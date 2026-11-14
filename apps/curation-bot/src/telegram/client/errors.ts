import { GrammyError } from 'grammy'

/** Reconnaît le refus bénin d’une édition identique, fréquent lors d’un rejeu. */
export function isNotModified(error: unknown) {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /message is not modified/i.test(error.description)
  )
}

/** Identifie un message supprimé ou non éditable qui nécessite éventuellement un remplacement. */
export function isMissingMessage(error: unknown) {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /message to edit not found|message can't be edited|message can not be edited/i.test(
      error.description
    )
  )
}

/** Reconnaît un refus explicite de photo pour proposer une présentation de secours. */
export function isRejectedPhoto(error: unknown) {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /photo|image|dimension|file/i.test(error.description)
  )
}
