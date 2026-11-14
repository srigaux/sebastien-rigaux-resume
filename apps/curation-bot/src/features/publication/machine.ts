import { assign, setup, transition } from 'xstate'

import type { PublicationSnapshot } from '@/domain/publication'

/** Expose le validateur de persistance depuis l’API de la fonctionnalité publication. */
export { publicationSnapshotSchema } from '@/domain/publication'
/** Événement qui fait progresser la connaissance de l’écriture et de sa confirmation. */
export type PublicationEvent = {
  /** Discriminant de l’événement ou de la commande à traiter. */
  type:
    | 'WAIT'
    | 'START'
    | 'ACCEPT'
    | 'UNKNOWN'
    | 'ATTENTION'
    | 'CONFIRM'
    | 'RETRY'
    | 'MEDIA_REJECTED'
}
/** Graphe pur de publication. Une écriture incertaine ne revient à l’écriture qu’après l’événement de reprise explicite. */
export const publicationMachine = setup({
  types: {
    context: {} as { request: PublicationSnapshot['request'] },
    events: {} as PublicationEvent,
  },
  actions: {
    accepted: assign({ request: 'accepted' as const }),
    unknown: assign({ request: 'unknown' as const }),
    reset: assign({ request: 'none' as const }),
  },
}).createMachine({
  id: 'publication',
  initial: 'idle',
  context: { request: 'none' },
  states: {
    idle: { on: { WAIT: 'waiting', START: 'writing' } },
    waiting: { on: { START: 'writing', WAIT: 'waiting' } },
    writing: {
      on: {
        START: 'writing',
        CONFIRM: { target: 'confirmed', actions: 'accepted' },
        ACCEPT: { target: 'accepted', actions: 'accepted' },
        UNKNOWN: { target: 'unknown', actions: 'unknown' },
        MEDIA_REJECTED: { target: 'idle', actions: 'reset' },
        ATTENTION: 'attention',
      },
    },
    accepted: {
      on: {
        CONFIRM: { target: 'confirmed', actions: 'accepted' },
        ATTENTION: 'attention',
      },
    },
    unknown: {
      on: {
        UNKNOWN: { target: 'unknown', actions: 'unknown' },
        CONFIRM: { target: 'confirmed', actions: 'accepted' },
        ATTENTION: 'attention',
        RETRY: { target: 'writing', actions: 'reset' },
      },
    },
    attention: {
      on: {
        CONFIRM: { target: 'confirmed', actions: 'accepted' },
        RETRY: { target: 'writing', actions: 'reset' },
      },
    },
    confirmed: { type: 'final' },
  },
})
/** Crée l’état initial d’une sélection qui n’a encore commencé aucune écriture Prismic. */
export const initialPublication = (): PublicationSnapshot => ({
  value: 'idle',
  request: 'none',
})
/** Effets liés à une transition de publication, à exécuter dans les frontières durables appropriées. */
export type PublicationCommand =
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'checkAvailability'
      /** Résultat de la demande à conserver lors de la programmation de la vérification de disponibilité. */
      status: 'accepted' | 'unknown'
    }
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'releaseLock'
    }
  | {
      /** Discriminant de l’événement ou de la commande à traiter. */
      type: 'requestRecovery'
    }

/** Retourne le nouvel instantané et ses commandes, ou un motif de refus, sans exécuter d’effet. */
export function decidePublication(
  snapshot: PublicationSnapshot,
  event: PublicationEvent
) {
  const current = publicationMachine.resolveState({
    value: snapshot.value,
    context: { request: snapshot.request },
  })

  if (!current.can(event)) {
    return {
      accepted: false as const,
      reason: publicationRejectionReason(snapshot, event),
    }
  }

  const [next] = transition(publicationMachine, current, event)
  const commands: PublicationCommand[] = []

  if (event.type === 'ACCEPT' || event.type === 'UNKNOWN') {
    commands.push({
      type: 'checkAvailability',
      status: event.type === 'ACCEPT' ? 'accepted' : 'unknown',
    })
  } else if (event.type === 'CONFIRM' || event.type === 'MEDIA_REJECTED') {
    commands.push({ type: 'releaseLock' })
  } else if (event.type === 'ATTENTION') {
    commands.push({ type: 'requestRecovery' })
  }

  return {
    accepted: true as const,
    snapshot: { value: next.value, request: next.context.request },
    commands,
  }
}

/** Exige une transition autorisée et renvoie son instantané ; lève une erreur si l’orchestrateur viole le graphe. */
export function nextPublication(
  snapshot: PublicationSnapshot,
  event: PublicationEvent
): PublicationSnapshot {
  const decision = decidePublication(snapshot, event)

  if (!decision.accepted) {
    throw new Error(
      `Invalid publication transition: ${snapshot.value}/${event.type} (${decision.reason})`
    )
  }

  return decision.snapshot
}

/** Indique si une écriture a pu commencer ; protège les opérations d’annulation et de modification. */
export function publicationStarted(state: {
  publication: PublicationSnapshot
}) {
  return !['idle', 'waiting'].includes(state.publication.value)
}

/** Indique qu’une acceptation est connue, même si le suivi attend encore la visibilité des documents. */
export function publicationAccepted(state: {
  publication: PublicationSnapshot
}) {
  return (
    state.publication.request === 'accepted' ||
    state.publication.value === 'confirmed'
  )
}

/** Indique qu’une réponse de publication manque et interdit un renvoi automatique de la demande. */
export function publicationUnknown(state: {
  publication: PublicationSnapshot
}) {
  return state.publication.request === 'unknown'
}

/** Projette une transition autorisée dans le contexte mutable détenu par l’orchestrateur. */
export function setPublication(
  state: { publication: PublicationSnapshot },
  type: PublicationEvent['type']
) {
  state.publication = nextPublication(state.publication, { type })
}

/** Explique le refus d’une transition sans modifier son instantané. */
function publicationRejectionReason(
  snapshot: PublicationSnapshot,
  event: PublicationEvent
) {
  if (snapshot.value === 'confirmed') {
    return 'terminal' as const
  } else if (snapshot.request === 'unknown' && event.type === 'START') {
    return 'uncertainWrite' as const
  }

  return 'invalidTransition' as const
}
