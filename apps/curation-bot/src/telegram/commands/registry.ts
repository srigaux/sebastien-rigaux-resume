import { CommandGroup } from '@grammyjs/commands'

import definitions from '@/commands.json'
import type { Env } from '@/infrastructure/cloudflare/env'

import { clearCommand } from './clear'
import { helpCommand } from './help'
import { queueCommand } from './queue'
import { retryCommand } from './retry'
import { statusCommand } from './status'

const handlers = {
  help: helpCommand,
  clear: clearCommand,
  reset: clearCommand,
  queue: queueCommand,
  status: statusCommand,
  cancel: retryCommand,
  retry: retryCommand,
}
/** Associe les métadonnées partagées aux handlers grammY et ajoute l’alias start. Le menu distant reste synchronisé par l’administration. */
export function commandRegistry(env: Env) {
  const commands = new CommandGroup({ ignoreCase: true })

  for (const definition of definitions) {
    const handler = handlers[definition.command as keyof typeof handlers]
    commands.command(definition.command, definition.description, (ctx) =>
      handler(env, ctx)
    )
  }

  commands.command('start', 'Accueil', (ctx) => helpCommand(env, ctx))
  return commands
}
