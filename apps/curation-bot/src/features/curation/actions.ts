import type { Action, Catalog, Extraction, Item } from '@/domain/model'
import { decideAction } from '@/features/curation/machine'
import type { ActionFacts } from '@/features/curation/reducer'

/** Ports nécessaires aux actions de relecture ; les lectures et effets sont injectés hors de la machine. */
export type ActionServices = {
  /** Recherche une écriture incertaine avant d’autoriser une reprise ou une modification. */
  pendingWrite(id: string): Promise<boolean>
  /** Relit dans R2 l’extraction déjà acquise, sans relancer la lecture distante. */
  loadExtraction(item: Item): Promise<Extraction>
  /** Récupère les médias de la sélection courante avec la politique de retry de l’adaptateur. */
  retryMedia(item: Item): Promise<Item['state']['media']>
  /** Mémorise le choix explicite de source pour les prochaines propositions du chat. */
  rememberSource(chatId: string, uid: string | null): Promise<void>
}

/** Fact collection and effects are provided by the durable workflow adapter. */
export async function applyAction(
  services: ActionServices,
  item: Item,
  cats: Catalog,
  action: Action
) {
  const facts: ActionFacts = {}

  if (action.revision !== item.state.revision) {
    return { accepted: false as const, reason: 'stale' as const }
  }

  if (action.kind === 'resume') {
    facts.pendingWrite = await services.pendingWrite(item.id)
  }

  if (action.kind === 'image') {
    facts.extraction = await services.loadExtraction(item)
  }

  const decision = decideAction(item, cats, action, facts)

  if (!decision.accepted) {
    return decision
  }

  for (const command of decision.commands) {
    if (command.type === 'retryMedia') {
      decision.item.state.media = await services.retryMedia(decision.item)
    } else {
      await services.rememberSource(item.chat_id, command.uid)
    }
  }

  return decision
}
