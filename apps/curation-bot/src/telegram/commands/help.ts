import { type Context } from 'grammy'

import commands from '@/commands.json'
import { type Env } from '@/infrastructure/cloudflare/env'

/** Présente les commandes à partir des mêmes métadonnées que le routage et le menu administratif. */
export async function helpCommand(_env: Env, ctx: Context) {
  await ctx.reply(
    `👋 Envoie un lien avec un commentaire éventuel et « source: nom ». Corrige la proposition par message, puis confirme sa publication FR + EN.\n\n${commands
      .map((entry) => `/${entry.command} — ${entry.description}`)
      .join(
        '\n'
      )}\n\n/reset conserve une publication déjà commencée : utilise /retry pour la vérifier. Aucun document Prismic publié n’est supprimé. /start affiche aussi cet accueil. Exemples : /queue 2 · /status 7 · /retry 7 · /cancel 7. Une réponse de publication perdue ouvre un dialogue de déblocage.`
  )
}
