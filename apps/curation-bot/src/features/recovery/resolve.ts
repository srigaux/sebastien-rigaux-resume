import { current, prompt } from '@/features/recovery/session'

import { decideRecovery, setRecovery } from './machine'
import type { Session } from './model'
import type { RecoveryServices } from './ports'

/** Réévalue la confirmation, acquiert le verrou et applique la résolution atomique avant de remettre la fiche en file. */
export async function resolve(
  services: RecoveryServices,
  s: Session,
  retry: boolean
) {
  const env = services.scope

  if (
    !decideRecovery(s, { type: 'CONFIRM', now: Date.now() }).accepted ||
    !(await current(services, s))
  ) {
    return false
  }

  const store = services.store

  if (!(await store.tryLock(env.PRISMIC_REPOSITORY, s.itemId))) {
    return false
  }

  if (!(await services.resolve(s, retry))) {
    return false
  }

  services.applied(s)
  setRecovery(s, { type: 'CONFIRM', now: Date.now() })
  setRecovery(s, { type: 'APPLIED' })
  const resumed = await services.store.resumeParkedPublication(
    env.TELEGRAM_CHAT_ID,
    s.itemId
  )
  const resumeNotice = recoveryResumeNotice(String(s.code ?? s.itemId), resumed)

  await prompt(services, s, resumeNotice)
  return true
}

/** Explique si la réconciliation autorise déjà la reprise de la fiche. */
function recoveryResumeNotice(
  itemId: string,
  resumed: 'queued' | 'blocked' | undefined
) {
  if (resumed === 'queued') {
    return `✅ C’est débloqué ! ${itemId} reprend avec ses écritures déjà confirmées. Le cron relance le traitement ; tu peux suivre /status.`
  }

  return `✅ Cette opération est réconciliée. Une autre écriture attend encore une vérification : /retry ${itemId}.`
}
