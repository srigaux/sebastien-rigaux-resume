import { assign, setup, transition } from 'xstate'

import type { Action, Catalog, Item, Stage } from '@/domain/model'
import {
  type ActionDecision,
  type ActionFacts,
  reduceAction,
} from '@/features/curation/reducer'

/** Branche autorisée d’une décision éditoriale, utilisée par les transitions internes. */
type Accepted = Extract<
  ActionDecision,
  {
    /** Indique si la transition est autorisée ; détermine la branche du résultat. */
    accepted: true
  }
>
/** Événement interne qui transporte une décision déjà évaluée par le reducer. */
type Event = {
  /** Discriminant de l’événement ou de la commande à traiter. */
  type: Action['kind']
  /** Décision éditoriale déjà validée, à appliquer au graphe des états. */
  decision: Accepted
}
/** Résultat d’orchestration projeté dans le cycle de curation par le Workflow. */
type LifecycleEvent = {
  /** Discriminant de l’événement ou de la commande à traiter. */
  type:
    | 'CHOOSE'
    | 'DUPLICATE'
    | 'PREPARED'
    | 'WAIT'
    | 'START'
    | 'PENDING'
    | 'FAILED'
    | 'CANCELLED'
}
const reviewActions = [
  'cancel',
  'resume',
  'approve',
  'revise',
  'source',
  'sources',
  'format',
  'formats',
  'image',
  'images',
  'tag-accept',
  'tag-reject',
  'omit-media',
] as const
const destinations = [
  'queued',
  'choose',
  'duplicate',
  'review',
  'source',
  'error',
  'publishing',
  'publication_pending',
  'waiting_publish_slot',
  'done',
  'cancelled',
] as const

function handlers(kinds: ReadonlyArray<Action['kind']>) {
  return Object.fromEntries(
    kinds.map((kind) => [
      kind,
      destinations.flatMap((status) =>
        status === 'review' || status === 'source'
          ? (['proposal', 'sources', 'formats', 'images'] as const).map(
              (menu) => ({
                target: `#curation.review.${menu}`,
                guard: ({ event }: { event: Event }) =>
                  event.decision.item.status === status &&
                  (event.decision.item.state.reviewMenu ?? 'proposal') === menu,
                actions: 'accept' as const,
              })
            )
          : [
              {
                target: `#curation.${status}`,
                guard: ({ event }: { event: Event }) =>
                  event.decision.item.status === status,
                actions: 'accept' as const,
              },
            ]
      ),
    ])
  )
}

/** Pure decisions only. Cloudflare executes the returned commands. */
export const curationMachine = setup({
  types: {
    context: {} as { item: Item },
    input: {} as Item,
    events: {} as Event | LifecycleEvent,
  },
  actions: {
    accept: assign({
      item: ({ context, event }) =>
        'decision' in event ? event.decision.item : context.item,
    }),
  },
}).createMachine({
  id: 'curation',
  context: ({ input }) => ({ item: input }),
  initial: 'queued',
  on: {
    FAILED: {
      target: '.error',
      guard: ({ context }) =>
        !['done', 'cancelled'].includes(context.item.status),
    },
    CANCELLED: {
      target: '.cancelled',
      guard: ({ context }) =>
        !['done', 'cancelled'].includes(context.item.status) &&
        ['idle', 'waiting'].includes(context.item.state.publication.value),
    },
  },
  states: {
    queued: {
      on: {
        ...handlers(['cancel', 'resume']),
        CHOOSE: 'choose',
        DUPLICATE: 'duplicate',
        PREPARED: 'review',
        WAIT: 'waiting_publish_slot',
        START: 'publishing',
      },
    },
    choose: { on: handlers(['choose', 'cancel']) },
    duplicate: { on: handlers(['continue', 'cancel']) },
    review: {
      initial: 'proposal',
      states: { proposal: {}, sources: {}, formats: {}, images: {} },
      on: {
        ...handlers(reviewActions),
        DUPLICATE: '#curation.duplicate',
        PREPARED: '.proposal',
        WAIT: '#curation.waiting_publish_slot',
        START: '#curation.publishing',
      },
    },
    error: {
      on: handlers([
        'resume',
        'cancel',
        'revise',
        'omit-media',
        'images',
        'image',
        'formats',
        'format',
        'sources',
        'source',
      ]),
    },
    waiting_publish_slot: { on: handlers(['resume', 'cancel']) },
    publishing: { on: { PENDING: 'publication_pending', START: 'publishing' } },
    publication_pending: {},
    done: { type: 'final' },
    cancelled: { type: 'final' },
  },
})

/** Reconstruit la valeur XState, y compris le sous-menu de relecture, à partir de la projection persistée. */
export function curationValue(item: Item) {
  return item.status === 'review' || item.status === 'source'
    ? { review: item.state.reviewMenu ?? 'proposal' }
    : item.status
}

/** Évalue les règles éditoriales puis le graphe autorisé, sans mutation ni effet externe. Un refus conserve l’état d’entrée. */
export function decideAction(
  item: Item,
  catalog: Catalog,
  action: Action,
  facts: ActionFacts = {}
): ActionDecision {
  const decision = reduceAction(item, catalog, action, facts)

  if (!decision.accepted) {
    return decision
  }

  const snapshot = curationMachine.resolveState({
    value: curationValue(item),
    context: { item },
  })
  const event: Event = { type: action.kind, decision }

  if (!snapshot.can(event)) {
    return { accepted: false, reason: 'invalidAction' }
  }

  const [next] = transition(curationMachine, snapshot, event)
  // The nested review state is persisted through reviewMenu; the status column
  // remains a query projection shared with the publication scheduler.
  return { ...decision, item: next.context.item }
}

/** Partage la décision pure avec les claviers ; les faits distants restent à revérifier lors du traitement. */
export function canAction(item: Item, catalog: Catalog, action: Action) {
  return decideAction(item, catalog, action).accepted
}

/** États projetables dans la colonne de statut des fiches. */
export const curationStages: readonly Stage[] = destinations

/** Project a workflow outcome through the same graph as interactive decisions. */
export function moveCuration(item: Item, type: LifecycleEvent['type']) {
  // resolveState restaure une valeur ; les fonctions pures ne bénéficient pas
  // de l’arrêt automatique d’un acteur. Un résultat terminal reste immuable.
  if (item.status === 'done' || item.status === 'cancelled') {
    throw new Error(`Terminal curation state: ${item.status}/${type}`)
  }

  const current = curationMachine.resolveState({
    value: curationValue(item),
    context: { item },
  })
  const event = { type }

  if (!current.can(event)) {
    throw new Error(`Invalid curation transition: ${item.status}/${type}`)
  }

  const [next] = transition(curationMachine, current, event)

  if (typeof next.value === 'string') {
    item.status = next.value
  } else {
    item.status = 'review'
    item.state.reviewMenu = next.value.review
  }
}
