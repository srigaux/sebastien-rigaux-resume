import { type Context, GrammyError } from 'grammy'

import { errorFields, log } from '@/infrastructure/observability/index'

/** Ferme l’indicateur du bouton. Un échec de cet accusé visuel ne doit jamais rejouer l’action. */
export async function acknowledgeClick(
  ctx: Context,
  options?: Parameters<Context['answerCallbackQuery']>[0]
) {
  try {
    // Les types Node de grammY déclarent le polyfill abort-controller.
    // Le transport Workers utilise le signal Web natif au runtime.
    const signal = AbortSignal.timeout(2_000) as unknown as Parameters<
      Context['answerCallbackQuery']
    >[1]
    await ctx.answerCallbackQuery(options, signal)
  } catch (error) {
    const expired =
      error instanceof GrammyError &&
      error.error_code === 400 &&
      /query is too old|query id is invalid/i.test(error.description)
    log(
      expired ? 'telegram.callback.expired' : 'telegram.callback.ack_failed',
      errorFields(error),
      expired ? 'info' : 'warn'
    )
  }
}
