import type { Item } from '@/domain/model'

import { type Steps, stepConfig } from './execution'

/** Mémorise la sauvegarde de la fiche dans une étape durable au nom déterministe. */
export async function checkpoint(
  services: { save(item: Item): Promise<void> },
  step: Steps,
  name: string,
  item: Item
) {
  await step.do(name, stepConfig, async () => {
    await services.save(item)
    return true
  })
}
