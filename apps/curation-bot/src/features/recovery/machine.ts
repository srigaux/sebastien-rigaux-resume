import { assign, setup, transition } from 'xstate'

import { type Session, recoveryModeSchema } from './model'

/** Événement de récupération portant les preuves et confirmations nécessaires à une transition explicite. */
export type RecoveryEvent =
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'INSPECT' | 'SKIP' | 'SKIP_CONFIRMED' | 'VERIFIED' | 'APPLIED'
    }
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'EXISTING'
      /** Identifiant Prismic explicitement choisi ou confirmé pour la reprise. */
      documentId: string
    }
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'ABSENT'
      /** Reconnaît le refus Prismic signalant une traduction existante ; interdit d’autoriser sa recréation par un constat d’absence. */
      conflict: boolean
    }
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'RETRY'
    }
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'CONFIRM'
      /** Horodatage courant en millisecondes, injecté pour rendre la garde déterministe. */
      now: number
    }
const creation = (s: Session) =>
  s.operation.target === 'POST https://migration.prismic.io/documents'
/** Graphe pur d’autorisation de reprise ; la lecture publique seule n’autorise jamais une nouvelle création. */
export const recoveryMachine = setup({
  types: {
    context: {} as Session,
    input: {} as Session,
    events: {} as RecoveryEvent,
  },
  guards: {
    absenceReadable: ({ context, event }) =>
      event.type === 'ABSENT' &&
      context.readOk &&
      context.candidates.length === 0 &&
      !event.conflict,
    retrySafe: ({ context }) => !creation(context),
    absenceMature: ({ context, event }) =>
      event.type === 'CONFIRM' &&
      Number.isFinite(Date.parse(context.operation.updated_at)) &&
      event.now - Date.parse(context.operation.updated_at) >= 120_000,
  },
  actions: {
    document: assign({
      documentId: ({ event }) =>
        event.type === 'EXISTING' ? event.documentId : undefined,
    }),
  },
}).createMachine({
  id: 'recovery',
  context: ({ input }) => input,
  initial: 'inspect',
  on: {
    VERIFIED: '.done',
    INSPECT: '.inspect',
    SKIP: '.skip',
    EXISTING: { target: '.existing', actions: 'document' },
    RETRY: { target: '.retry', guard: 'retrySafe' },
  },
  states: {
    inspect: { on: { ABSENT: { target: 'absent', guard: 'absenceReadable' } } },
    existing: {
      on: {
        CONFIRM: {
          target: 'authorized',
          guard: ({ context }) => Boolean(context.documentId),
        },
      },
    },
    absent: {
      on: { CONFIRM: { target: 'authorized', guard: 'absenceMature' } },
    },
    retry: { on: { CONFIRM: 'authorized' } },
    skip: { on: { SKIP_CONFIRMED: 'done' } },
    authorized: { on: { APPLIED: 'done' } },
    done: { type: 'final' },
  },
})
/** Évalue une transition de récupération sans modifier la session. L’autorisation doit encore passer les gardes atomiques du repository. */
export function decideRecovery(session: Session, event: RecoveryEvent) {
  if (session.mode === 'done') {
    return { accepted: false as const, reason: 'expired' as const }
  }

  const current = recoveryMachine.resolveState({
    value: recoveryModeSchema.parse(session.mode),
    context: session,
  })

  if (!current.can(event)) {
    return { accepted: false as const, reason: 'notAuthorized' as const }
  }

  const [next] = transition(recoveryMachine, current, event)
  const snapshot: Session = { ...next.context, mode: next.value }
  const commands: Array<{
    /** Effet autorisé après confirmation humaine. */ type: 'reconcileOperation'
  }> =
    next.value === 'authorized' ? [{ type: 'reconcileOperation' as const }] : []

  return {
    accepted: true as const,
    snapshot,
    commands,
  }
}

/** Applique à la session une décision autorisée ; lève une erreur si le dialogue tente une transition invalide. */
export function setRecovery(session: Session, event: RecoveryEvent) {
  const decision = decideRecovery(session, event)

  if (!decision.accepted) {
    throw new Error(
      `Invalid recovery transition: ${session.mode}/${event.type}`
    )
  }

  Object.assign(session, decision.snapshot)
}
