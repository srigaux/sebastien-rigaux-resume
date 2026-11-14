# Bot Telegram de curation FR/EN

Application autonome TypeScript pour Cloudflare Workers : Telegram → vérification des doublons → Context.dev → rédaction OpenAI → relecture dans Telegram → médias et traductions liées → publication Prismic.

## Documentation technique

- [Architecture, ports, stockage et bibliothèques](docs/architecture.md)
- [Machines XState et séquences Mermaid](docs/state-machines.md)
- [Exploitation, validation et bascule sans parcours actifs](docs/operations.md)

La refonte nécessite une file vide et aucune écriture incertaine avant bascule. Le cleanup est une simulation par défaut ; sa procédure de suspension et d’application est décrite dans le guide d’exploitation.

## Installation locale

Depuis ce dossier, avec Node.js ^26.13.1 et pnpm 12.18.0 :

```sh
pnpm --workspace-root install --frozen-lockfile
cp .dev.vars.example .dev.vars
pnpm db:local
pnpm check
pnpm test
pnpm dev
```

L’application appartient au workspace pnpm du dépôt et utilise son lockfile. Les tests tournent dans workerd avec D1, R2 et de vrais Workflows locaux ; les services externes sont simulés. Ils ne lisent pas les clés du site.

Le serveur de développement est celui de Wrangler. La règle `astro dev --background` du dépôt s’applique lorsqu’on développe le site Astro.

## Debug local avec Telegram

Les appels Telegram nécessitent une URL HTTPS publique. Dans un premier terminal :

```sh
pnpm db:local
pnpm dev
```

Dans un second terminal, avec `cloudflared` installé :

```sh
cloudflared tunnel --url http://localhost:8787
```

Reporter l’URL `https://…trycloudflare.com` obtenue dans `PUBLIC_BOT_URL` de `.dev.vars`, puis exécuter `pnpm telegram:webhook register` et `pnpm telegram:webhook info`. Utiliser le même `TELEGRAM_WEBHOOK_SECRET` que celui chargé par Wrangler. Si vous modifiez les secrets locaux, redémarrez `pnpm dev` avant l’enregistrement. L’URL change à chaque nouveau tunnel.

Le webhook est alors dirigé vers la machine locale : le bot déployé ne reçoit plus les nouveaux messages. D1, R2 et Workflows sont locaux ; les appels Context.dev, OpenAI et Telegram restent réels. Conserver `PUBLISH_ENABLED=false` pour tester sans publication. Envoyer un nouveau lien dans Telegram : une fiche annulée ou présente seulement en production n’est pas reprise dans la base locale.

Les logs sont affichés dans le terminal `pnpm dev`. `editorial.start` indique la fiche, le modèle et la taille des catalogues ; `editorial.complete` indique les sujets choisis et la durée. `editorial.topics.invalid` affiche les sujets proposés et les uid autorisés. Les erreurs de Workflow indiquent la fiche, la phase, le type d’erreur et les emplacements de pile nettoyés. Aucun contenu intégral ni secret n’est journalisé. En production, utiliser `pnpm exec wrangler tail`.

Après le debug, remettre l’adresse du Worker dans `PUBLIC_BOT_URL` et relancer `pnpm telegram:webhook register` pour rétablir la réception en production.

## Observabilité Cloudflare

`wrangler.jsonc` active les Workers Logs persistants à 100 %, les logs d’invocation et l’envoi des source maps. Redéployer pour appliquer cette configuration :

```sh
pnpm deploy
pnpm logs
# JSON pour archivage ou traitement local :
pnpm logs:json
```

Dans Cloudflare, ouvrir **Workers & Pages → sebastien-rigaux-curation-bot → Observability → Logs**. Sélectionner la période, puis filtrer le champ `itemId` avec l’identifiant technique, par exemple `u428354575` (distinct du numéro Telegram réutilisable). Si le champ n’est pas encore proposé, chercher cet identifiant dans les messages. Filtrer `level=error` pour les erreurs, et `event=retry.failed` pour les tentatives échouées : une erreur rattrapée dans un Workflow ne fait pas nécessairement échouer l’invocation HTTP.

Pour une vue applicative lisible, filtrer `service = curation-bot` : cela écarte les événements d’invocation (par exemple `* * * * *`) et les spans techniques D1/fetch générés par Cloudflare. Afficher les colonnes **Message**, `event`, `itemId`, `activity`, `durationMs`, `httpStatus`, `errorType`. `curation.operation` est un attribut de span natif ; utiliser `operation` pour les logs applicatifs. La colonne Error de Cloudflare ne remplace pas notre champ `errorType` pour les erreurs rattrapées.

Chaque événement applicatif possède un `message` lisible, par exemple `Récupération du contenu de l’article — nouvelle tentative prévue | fiche u42 | tentative 2 | dans 20 s`. La colonne `activity` donne le nom lisible de l’étape. Les identifiants `operation` et `step` restent dans les détails techniques et ne sont pas interpolés dans le message. Les étapes internes de sauvegarde et de lecture ne produisent plus de messages de début/fin ; leurs erreurs restent visibles. Les passages du cron n’émettent plus de début/fin systématiques ; les événements métier et les erreurs restent journalisés. Ces changements s’appliquent aux nouveaux logs après déploiement.

Les événements sont des objets structurés, avec `timestamp`, `service`, `event`, `operation`, `message` et `level`. Selon le contexte : `itemId`, `workflowId`, `generation`, `updateId`, `traceId`, `spanId`, `parentSpanId`, `step`, `durationMs`, `httpStatus`, `providerRequestId`. `traceId` et `spanId` sont des identifiants applicatifs ; le `traceId` logique du Workflow reste identique dans une génération, y compris après reprise. Utiliser `itemId` pour relier les générations et les requêtes Telegram : une attente humaine n’est pas une unique invocation Cloudflare continue.

Parcours à rechercher : `telegram.accepted` → `item.queued` → `workflow.create` → `operation.start` / `operation.complete` pour chaque étape réellement exécutée → `workflow.waiting` → `workflow.action` → `workflow.finished`. Les étapes rejouées depuis le cache durable ne réémettent pas leurs logs d’exécution. Les étapes couvrent catalogue, doublons, extraction, médias, génération, migration, publication et vérification. `retry.failed` donne tentative, caractère temporaire, timeout et identifiant fournisseur disponible ; `retry.scheduled` donne le délai et la prochaine tentative. `operation.failed` conserve le type, le statut HTTP et les lignes de pile utiles, sans le message brut du SDK.

Dans **Workflows → curation → Instances**, ouvrir l’instance correspondant à `workflowId` (`u…-g…`) pour inspecter les étapes persistées et les attentes. Les logs temps réel de `pnpm logs` montrent les événements qui arrivent après son lancement ; l’historique se consulte dans Observability selon la rétention du compte.

Les mesures utilisent uniquement les logs structurés et l’API native `tracing` de `cloudflare:workers` : aucun stockage de métriques, migration ou dépendance supplémentaire. `curation.outcome` distingue réussite et échec, même lorsqu’une tentative échouée retourne un résultat durable sans lever d’exception. Une tentative échouée n’émet pas de message « terminé ».

Les appels CMS sont distingués par lecture, transfert de média, création FR/EN, enregistrement FR/EN et demande de publication. `replayed=true` indique une réponse récupérée dans le journal existant, sans nouvel appel. `reasonCode` fournit une raison métier stable et un texte contrôlé ; les messages bruts des fournisseurs restent exclus.

`editorial.usage` donne `model`, `revision`, `inputTokens`, `outputTokens` et `totalTokens`, également attachés au span natif actif. Les compteurs absents du fournisseur restent absents. `queueWaitMs` mesure le délai jusqu’à la création de la première instance et `elapsedMs` le temps écoulé depuis réception (attentes humaines incluses). Les durées des spans mesurent les opérations exécutées, pas un parcours durable entre plusieurs invocations.

Les événements de disponibilité ajoutent `checks`, `pendingMs` et `nextCheckAt` depuis le suivi de publication déjà existant. Les échecs de notification après confirmation ont leur propre événement et n’incrémentent plus le nombre de lectures de vérification. Dans Workers Logs, filtrer par événement, fournisseur ou `reasonCode` pour agréger les erreurs et par `model` pour consulter les consommations. Ces agrégations portent sur les événements collectés, sans garantie de compteur exact une seule fois entre reprises et échantillonnage.

Les décisions qui interrompent ou suspendent le parcours ont leur événement : `item.duplicate` (nombre de correspondances sans titres ni URL), `publication.slot.waiting`, `publication.request.accepted` et `publication.request.unknown`. Ce dernier indique une vérification sans renvoi de la demande. `media.unavailable` identifie l’image ou l’icône indisponible après les essais. Les extractions partielles et le résultat de la vérification de disponibilité sont explicités dans les messages. Ces événements n’ajoutent aucune lecture ou écriture en base.

### Traces natives et confidentialité

Le code crée aussi des spans natifs avec des noms lisibles via `tracing.enterSpan`, compatibles avec Workers. `redact_query_string` est activé pour retirer les paramètres des URL collectées. Ils restent désactivés dans la configuration livrée : la télémétrie automatique Cloudflare enregistre notamment `url.full`, `url.path` et `url.query` des appels sortants. Telegram inclut le token du bot dans le chemin, et certaines lectures Prismic peuvent inclure un token dans la query. Le nettoyage de nos logs ne nettoie pas ces spans automatiques. Ne pas activer `observability.traces.enabled` avant de disposer d’une garantie de masquage ou d’une architecture qui retire ces secrets des URL instrumentées.

Le suivi par spans applicatifs dans les logs est actif immédiatement après déploiement ; ce n’est pas une waterfall native dans l’onglet Traces. Il fonctionne aussi sous `pnpm dev`, sans collecteur externe, SDK supplémentaire ni export des contenus. Nos événements excluent les messages Telegram, prompts, réponses LLM, contenu extrait, en-têtes, tokens et URL complètes. Les attributs natifs personnalisés utilisent les mêmes métadonnées sélectionnées.

Références : [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), [spans personnalisés](https://developers.cloudflare.com/workers/observability/traces/custom-spans/), [attributs automatiques](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/).

## Comptes et secrets

1. Créer un bot avec **@BotFather** dans Telegram. Copier son token dans `.dev.vars`.
2. Ouvrir une conversation privée avec ce bot et envoyer `/start`.
3. Avant de définir son webhook, exécuter `pnpm telegram:webhook identity`. Reporter uniquement vos propres `userId` et `chatId` dans `TELEGRAM_USER_ID` et `TELEGRAM_CHAT_ID`.

   Si `identity` signale un webhook actif (conflit 409), `pnpm telegram:webhook info` permet de l’inspecter. Pour transférer ce bot à cette application, retirer explicitement ce webhook avec `pnpm telegram:webhook unregister`, envoyer `/start` au bot, puis relancer `identity`. La suppression conserve les messages en attente mais interrompt la livraison à l’ancien service ; réactiver ensuite la réception avec `pnpm telegram:webhook register`. Si un autre programme utilise `getUpdates`, l’arrêter avant de relancer `identity`. La commande `identity` ne retire jamais automatiquement un webhook.

4. Générer `TELEGRAM_WEBHOOK_SECRET` avec `openssl rand -hex 32`.
5. Fournir `OPENAI_API_KEY`, `CONTEXT_DEV_API_KEY` et le **write token** `PRISMIC_WRITE_TOKEN`. Un éventuel `PRISMIC_ACCESS_TOKEN` est distinct : il sert à la lecture d’un repository privé.

Ne pas committer `.dev.vars`. La clé OpenAI utilise le modèle `OPENAI_MODEL`, par défaut `gpt-6-luna`, avec un effort de raisonnement `none`.

Le bot vérifie le secret du webhook, l’identifiant utilisateur et celui du chat privé. Les réponses de tiers et les conversations de groupe sont ignorées. Les messages et médias approuvés restent dans D1/R2 ; définir la rétention opérationnelle selon vos besoins, en conservant les fichiers des fiches en attente. Ne pas activer de suppression globale R2 qui effacerait leurs extractions.

## Réserver la release de migration avant toute publication

**`publishMigrationRelease()` publie la totalité de la release de migration de `bd7d5fa0`.** Le client JS ne permet pas de lui donner l’identifiant d’une release dédiée.

Avant d’activer `PUBLISH_ENABLED` :

1. Examiner dans Prismic la release de migration existante et traiter son contenu séparément. Le bot ne la purge pas et ne publie pas son contenu préexistant.
2. Réserver la Migration API à ce bot. Arrêter les autres imports utilisant `createWriteClient().migrate()`, y compris les scripts historiques, pendant son exploitation. Les releases éditoriales ordinaires peuvent continuer à être utilisées.
3. Vérifier que la release de migration est vide, puis passer `PUBLISH_ENABLED` à `"true"` dans `wrangler.jsonc`.

Cette vérification est une précondition opérateur : le SDK n’expose pas d’inventaire global fiable des brouillons de migration. Le verrou D1 protège les instances du bot ; il ne verrouille pas les autres outils qui écriraient directement dans Prismic. Le contrôle de `totalItems` après la demande de publication est un diagnostic, pas une possibilité d’annuler une publication étrangère.

## Déploiement Cloudflare

Créer les ressources (les commandes retournent les identifiants à reporter dans `wrangler.jsonc`) :

```sh
pnpm exec wrangler login
pnpm exec wrangler d1 create curation-bot
pnpm exec wrangler r2 bucket create curation-bot-private
pnpm db:remote
```

Remplacer le `database_id` d’exemple avant `db:remote`. Conserver le bucket **privé**. Le binding Workflow est créé par Wrangler au déploiement.

Enregistrer les secrets, chacun via sa saisie interactive :

```sh
pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN
pnpm exec wrangler secret put TELEGRAM_WEBHOOK_SECRET
pnpm exec wrangler secret put TELEGRAM_USER_ID
pnpm exec wrangler secret put TELEGRAM_CHAT_ID
pnpm exec wrangler secret put OPENAI_API_KEY
pnpm exec wrangler secret put CONTEXT_DEV_API_KEY
pnpm exec wrangler secret put PRISMIC_WRITE_TOKEN
# Seulement si la Content API nécessite ce token :
pnpm exec wrangler secret put PRISMIC_ACCESS_TOKEN
pnpm deploy:dry
pnpm deploy
```

Reporter l’URL HTTPS obtenue dans `PUBLIC_BOT_URL` de `.dev.vars`, puis :

```sh
pnpm telegram:webhook register
pnpm telegram:webhook info
pnpm exec wrangler tail
```

`PUBLIC_BOT_URL` sert seulement au script local d’enregistrement. `/health` est public et ne révèle aucun paramètre. Le webhook `/telegram` n’accepte que les mises à jour authentifiées. L’enregistrement conserve les mises à jour en attente.

## Ligne éditoriale

Le bot adopte un regard technique de CTO sans première personne : intérêt concret, mécanismes, compromis et limites étayées, sans « je retiens », expérience inventée ou ton promotionnel. Le français conserve les termes usuels comme repository GitHub, pull request, code review ou framework. Chaque description comporte généralement deux courts paragraphes (un à trois autorisés), dans la limite totale de 800 caractères et 140 mots. Le Markdown met en valeur quelques idées en gras, une nuance en italique et, lorsque la source le permet, un micro-exemple exact en code inline sur une seule ligne. Aucune classe, commande ou API d'exemple n'est inventée pour enrichir la fiche.

Les paragraphes restent du Markdown littéral dans `summary` avec `spans: []`. Ils sont préservés dans Telegram, les pages de veille, les exports Markdown et le contenu HTML RSS. Le prompt du bot est autonome ; les workflows manuels historiques conservent leurs propres consignes.

## Utilisation

Envoyer par exemple :

```text
https://example.com/article
Insiste sur les usages pour une petite équipe frontend.
source: JavaScript Weekly
```

Après acceptation de la demande de publication par Prismic (HTTP 202), réponse de publication incertaine enregistrée, ou annulation, le workflow libère la fiche puis démarre immédiatement la suivante dans une étape durable. Il n’attend ni le cron ni un nouveau message ; le cron reste un filet de sécurité en cas d’échec. Les démarrages concurrents utilisent la même prise atomique D1 et le même identifiant de workflow.

Chaque message contenant un nouveau lien entre dans la file. Plusieurs URL dans le même message déclenchent un choix du lien principal. Les liens des messages suivants attendent la fin de la fiche active.

- 📖 `/help` (ou `/start`) : aide complète.
- 🧹 `/clear` : annuler les liens en attente uniquement, sans toucher à la fiche active.
- ♻️ `/reset` : vider l’attente et demander l’annulation de la fiche active avant publication. Une migration commencée reste protégée ; utiliser `/retry`. Aucun document Prismic n’est supprimé.
- 📍 `/status` : fiche active et éventuelle erreur.
- 📚 `/queue` : fiches en cours et en attente.
- 🗑️ `/cancel` : annuler la fiche active avant le début de la migration.
- 🔄 `/retry` : reprendre une extraction, un média ou une publication interrompus.

Le menu Telegram propose ces commandes dès que vous tapez `/`. Il est configuré par `pnpm telegram:webhook register`, ou séparément avec `pnpm telegram:webhook commands` sans modifier le webhook.

L’alerte de doublon propose « ✨ Créer une nouvelle proposition » et « 🗑 Annuler ». Les sélections déjà publiées affichent leur titre français avec un lien vers `/veille/liens/{uid-fr}`, en utilisant l’UID courant de Prismic et en regroupant les traductions FR/EN. Les soumissions encore dans la file sont signalées comme telles.

Les doublons sont cherchés parmi les documents **publiés** et les soumissions du bot. Les brouillons créés dans d’autres outils ne sont pas énumérables globalement avec la Content API. Les paramètres de suivi connus et fragments sont ignorés ; les paramètres fonctionnels et les chemins distincts sont conservés.

Pour un lien mis en attente, l’accusé de réception reste intact : une nouvelle checklist d’analyse apparaît en bas de la conversation lorsque son tour arrive, puis devient la proposition. Cette distinction est conservée dans le journal D1, y compris après reprise. Les accusés historiques dont l’origine est inconnue sont également préservés.

Pour un lien traité immédiatement, le message « 🔖 Bien reçu ! » devient une checklist d’analyse : catégories et sources, doublons, lecture de l’article et métadonnées, vérification du lien final, préparation des médias pour Prismic et rédaction FR/EN. Les étapes affichent ✅ (terminée), ⏳ (en cours) et ▫️ (à venir), avec un bouton Annuler. Les étapes sont mises à jour aux frontières réelles du traitement, sans polling. Le même message devient ensuite la proposition formatée avec ses boutons. Les erreurs de progression Telegram sont journalisées sans interrompre l’analyse ; une pause ou une annulation arrête l’indicateur. Chaque correction conserve son accusé immédiat, remplacé par les nouveaux textes. Les reçus sont persistés dans D1 ; une proposition complète reste nécessaire avant toute validation.

Pendant l’envoi, un seul message affiche la checklist des opérations réelles du client JS : image, icône, création FR/EN, contenus et demande de publication. Les données éditoriales, la version approuvée et le catalogue sont validés localement avant les écritures ; les deux IDs distincts et les références de médias retournés sont contrôlés avant la publication. Chaque écriture doit recevoir sa réponse SDK de réussite.

Après le HTTP 202, cette checklist devient « 🚀 Publication FR/EN acceptée par Prismic ! La mise en ligne se finalise ». Le contrôle de disponibilité est confié au cron : aucun polling ni sommeil de vérification dans le workflow. Les erreurs de progression Telegram ne relancent jamais une écriture Prismic. Une reprise ou un message supprimé conserve les règles de reçu durable. Le succès final remplace le message lorsque le cron constate les deux documents publiés.

Après une action acceptée (publication, annulation, correction, source, etc.), les boutons des messages précédents sont retirés ; les textes, images et références de réponse restent disponibles. Une action refusée laisse les boutons utilisables. Un échec Telegram lors du retrait est journalisé sans bloquer la publication ni la file.

Le bot affiche une proposition compacte dans un seul message formaté : titres FR/EN, résumés en citations avec leur Markdown inline, format précédé d’un emoji, sujets, 🔎 source de découverte et ✍️ crédit lorsque identifié, sans ligne de séparation. Le clavier normal affiche la **source actuelle** avec son emoji (ou **🔎 Choisir la source**), le **type actuel** avec son emoji sur la même ligne, puis **🗑 Annuler** à gauche et **🚀 Publier** à droite sur la ligne suivante. Les boutons de source et de type ouvrent leur sélecteur et reflètent chaque nouveau choix. Les dates, identifiants techniques et textes alternatifs ne sont pas affichés dans cette proposition ; ils restent conservés pour la publication. Les identifiants restent accessibles via `/status` et dans les erreurs.

Aucune image ni favicon n’est envoyée automatiquement dans Telegram : l’aperçu natif du lien suffit. Les médias sont toujours téléchargés et conservés dans R2 pour leur import Prismic après validation. Pendant l’extraction, la préparation des médias et la génération initiale ou corrigée, le statut Telegram « écrit… » est renouvelé toutes les quatre secondes. Il s’arrête pendant les attentes humaines et les délais de reprise. Après correction, seuls les textes sont renvoyés avec une introduction en italique indiquant la version et une note rédigée par le LLM.

Sans source fournie, la fiche reste à **Aucune** et peut être publiée immédiatement. Le bouton de source actuelle remplace la proposition par les mêmes textes accompagnés de tous les boutons de sources et d’un bouton **Aucun**. Le LLM renvoie le classement complet et une probabilité estimée par source, sans justification textuelle, dans le même appel que les textes FR/EN. Il tient compte du contexte et du dernier choix explicite de ce chat, mémorisé pendant 8 heures (y compris « Aucune source »), pour faciliter la sélection de plusieurs liens d’une newsletter. Les boutons vont de la source la moins probable en haut à la plus probable en bas, suivie de **Aucun** en dernière position. Chaque source est préfixée d’un emoji lié à sa technologie. Les probabilités ne sont pas affichées et ne constituent pas une attribution. La source actuelle est cochée ; un clic met à jour le même message avec la nouvelle source et conserve le bouton de choix. Chaque changement invalide l’accord précédent. Sans classement, les sources sont affichées dans l’ordre du catalogue. Une source fournie explicitement est conservée.

Écrire les corrections directement dans le chat, ou répondre à la dernière fiche. « change la source » ouvre le catalogue et `source: JavaScript Weekly` sélectionne une source connue. « sans image » retire l’image. « valider », « publier » ou « oui » sont acceptés seulement en réponse à sa dernière version ; le bouton **🚀 Publier** produit le même accord. Une correction ou un changement de source invalide l’accord précédent. Un ancien bouton ou une réponse à une ancienne fiche est refusé.

Écrire « change l’image » propose les autres images extraites de la page, ainsi qu’une publication sans image. Le choix déclenche une nouvelle proposition à valider.

Un média indisponible doit être retenté ou faire l’objet d’une omission explicite avant validation. Le bot ne copie pas le nom de l’auteur de la page dans les crédits des images : leurs droits/attributions doivent être connus séparément.

## Reprises et limites

L’inbox Telegram est enregistrée avant HTTP 200. Le cron interne récupère les messages dont le traitement a été interrompu et démarre la prochaine fiche. Les événements Workflow sont des signaux de réveil ; D1 conserve les actions réelles. Les workflows continuent depuis D1 au bout de 30 cycles pour rester sous les limites de la plateforme.

Context.dev : trois tentatives, pauses de 5/15 secondes avec jitter et respect de `Retry-After`. Délai API/client 90/120 secondes, puis 180/210 après un timeout. Retries du SDK et des étapes englobantes désactivés. Les `success` individuels sont contrôlés même après HTTP 200. Les erreurs définitives s’arrêtent immédiatement ; une extraction exploitable et les bons médias sont conservés. Les journaux ne contiennent ni clé ni article complet.

Les fichiers sont limités à 10 Mio et les extractions à 220 000 caractères. Une extraction trop longue n’est pas tronquée silencieusement. Les URL doivent utiliser un nom de domaine HTTP(S) public ; les redirections des téléchargements sont validées à chaque saut. Les types de médias refusés par Prismic sont signalés pour omission ou reprise.

La publication est sérialisée et son accord porte sur une version exacte. Chaque réponse d’écriture Prismic est enregistrée avant d’être rendue au SDK. Une reprise reconstitue les références de migration en rejouant ces réponses connues ; elle ne réémet pas leurs POST/PUT. Une réponse perdue reste incertaine et bloque les écritures suivantes. Les refus 429 peuvent être retentés avec un budget durable.

Chaque minute, le cron traite au plus une entrée due de `publication_checks`, avec un bail de deux minutes contre les passages concurrents. Un seul appel SDK `getByIDs` (langues `*`, réponse limitée) vérifie les deux IDs et leurs locales FR/EN ; aucun texte, crédit, tag, relation ou média n’est recomparé après publication. Une absence relance le contrôle au prochain passage sans mettre la fiche en erreur. Une erreur réseau, d’authentification ou de quota est enregistrée séparément de `documents_not_available`. Le cron n’écrit aucun contenu dans Prismic et n’approuve aucune proposition humaine.

La fiche passe en `publication_pending` et libère la conversation dès l’acceptation. Le verrou de release reste détenu jusqu’à confirmation de disponibilité. La sélection suivante peut être extraite et corrigée ; si elle est déjà approuvée, elle reste en `waiting_publish_slot` sans commencer ses écritures. Le cron la réveille après libération du verrou. `/status` et `/queue` affichent également les confirmations en arrière-plan. Une erreur Telegram de confirmation n’empêche pas la libération du verrou et la notification est retentée séparément.

Une réponse de publication perdue passe en état `unknown` : le cron peut la confirmer par disponibilité des deux IDs, sans renvoyer la demande. Une incertitude sur une création de document ou un import média reste une erreur nécessitant la réconciliation opérateur décrite ci-dessous. Une publication refusée ou portant sur un nombre inattendu de documents reste également bloquée pour intervention ; sa release n’est pas libérée aveuglément.

Ces contrôles courts conviennent au cron des Workers gratuits. `timeout: "5 minutes"` est une limite configurée de nos étapes, pas une durée totale du Workflow. Les attentes réseau et `step.sleep` ne sont pas du temps CPU ; les limites CPU de l’offre gratuite restent applicables. Voir les [limites Workflows](https://developers.cloudflare.com/workflows/reference/limits/) et [limites Workers](https://developers.cloudflare.com/workers/platform/limits/). Appliquer `pnpm db:remote` avant le déploiement pour créer `publication_checks`.

L’acceptation et la confirmation concernent Prismic ; le site Astro attend sa reconstruction habituelle.

### Réconcilier une écriture incertaine

Le parcours habituel se fait maintenant dans Telegram : `/retry` (ou `/retry 7`) ouvre une résolution guidée pour une erreur de publication isolée. Les nouveaux messages d’erreur proposent aussi **🛠 Débloquer dans Prismic**.

- Le bot recherche les documents publiés par UID **et par URL de l’article**, y compris après renommage du slug. Une correspondance doit être confirmée avant réutilisation de son ID ; aucune création n’est déduite d’une absence de résultat.
- Pour un brouillon non accessible à la Content API, répondre **au message de résolution** avec son URL d’édition Prismic. Le bot demande de confirmer la sélection, la langue et, pour une traduction, sa fiche d’origine.
- Si aucun document publié ne correspond, l’utilisateur peut confirmer son absence après vérification des brouillons et de la release. Il faut deux actions et au moins deux minutes depuis l’écriture incertaine. Un échec de lecture ou un conflit de traduction existante ne permet pas ce choix.
- Une écriture de champs peut être réappliquée sur le même ID après accord ; un import média peut être retenté après avertissement explicite d’un possible doublon d’asset. Une publication à réponse perdue ouvre le même dialogue : vérifier maintenant, autoriser un nouvel envoi sans recréer les documents, ou continuer la file après confirmation du risque de brouillons résiduels.

Les questions sont persistées dans D1 pendant une heure et liées à l’opération exacte, à la version et à la génération arrêtée. Une seule question est actuelle par fiche ; les anciennes confirmations sont refusées. Les décisions sont conservées dans le journal `operations` sous `recovery.review`. Le verrou protège les écritures et les décisions encore ambiguës. Il est libéré dès l’acceptation HTTP 202, ou après confirmation explicite de continuer la file. Les résultats précédents sont conservés dans l’audit de reprise. Aucune migration D1 supplémentaire n’est requise. L’absence sur le site public n’est pas utilisée comme preuve d’absence, car le build peut être en retard.

Le script ci-dessous reste disponible pour les cas non couverts par le dialogue.

La fiche reste en erreur et le verrou de publication reste détenu. Ne pas annuler la fiche, supprimer le verrou ni effacer le journal pour « débloquer » l’import.

```sh
pnpm reconcile inspect u123 --remote
```

Le résultat donne l’opération, son endpoint, son état et ses identifiants connus. Examiner l’opération dans Prismic, en recoupant l’UID et la langue de la fiche. Attendre d’être certain qu’aucune requête n’est encore en cours.

- Si l’écriture a réussi, enregistrer sa **réponse réelle** dans un fichier JSON privé : `{ "id": "..." }` pour une création, `{ "id": "...", "url": "...", "width": 1200, "height": 630 }` pour un asset, `{}` pour un PUT confirmé, `{ "totalItems": 2 }` pour la publication confirmée.
- Si elle n’a certainement pas été appliquée, la marquer retentable.

```sh
pnpm reconcile confirm-success 'CLE_OPERATION' /tmp/prismic-response.json --remote --reviewed-in-prismic
# OU, uniquement après vérification certaine de l’absence d’écriture :
pnpm reconcile confirm-not-applied 'CLE_OPERATION' --remote --reviewed-in-prismic
```

Puis `/retry` dans Telegram. Le script exige une fiche arrêtée en erreur et une opération incertaine ; il ne crée ni ne supprime de contenu Prismic.

Si une tentative de création après une réponse perdue est refusée avec « There is already an existing translation in this language », retrouver la traduction via le sélecteur de langue de la fiche FR. Après vérification, `confirm-success` accepte aussi ce conflit précis avec la réponse `{ "id": "ID_REEL_DE_LA_TRADUCTION" }`. Il ne permet pas de marquer ce conflit retentable. Les réponses déjà connues des autres opérations restent réutilisées.

Chaque échec de traitement apparaît dans un nouveau message Telegram, avec le lien concerné. Le rejeu d’une même étape ne renvoie pas le message ; une nouvelle tentative de reprise peut signaler de nouveau l’erreur, même à version identique.

## Recette connectée

Après configuration et réservation de la migration :

1. Envoyer une page possédant auteur, image et favicon ; vérifier les crédits et les deux fichiers reçus.
2. Donner une correction et vérifier la nouvelle paire FR/EN ; essayer un ancien bouton de validation.
3. Choisir la source ou « Aucune », puis valider la dernière version.
4. Vérifier dans Prismic les deux langues liées, leurs images/icônes CDN, dimensions, textes alternatifs, résumés et dates.
5. Renvoyer le même lien pour vérifier la demande de confirmation de doublon.

La suite automatisée simule les fournisseurs. Une recette réelle, une livraison webhook ou un déploiement ne sont pas considérés vérifiés sur la seule base de ces tests.

Les reprises qui imposent au moins 30 secondes d’attente affichent l’étape, la tentative et l’heure de reprise en Europe/Brussels. Avant publication, ce message propose « 🗑 Annuler ». À la reprise, il est remplacé par une indication de reprise et son bouton est retiré. `/cancel` et `/reset` peuvent interrompre un workflow en attente de réessai : l’instance est arrêtée, puis une nouvelle génération traite l’annulation avant toute extraction. Le checkpoint de publication est relu après l’arrêt ; une migration commencée reste protégée et reprend via le journal existant. L’indisponibilité d’une notification d’attente est journalisée sans interrompre le traitement.

## Comparer les lectures de confirmation

Le benchmark est strictement en lecture seule sur une paire FR/EN déjà publiée :

```sh
node --env-file=.dev.vars scripts/benchmark-publication.mjs FR_DOCUMENT_ID EN_DOCUMENT_ID
```

Il chauffe les deux chemins, puis alterne cinq mesures de l’ancienne lecture complète (`getByID` pour chaque langue) et de la lecture allégée (`getByIDs` avec sélection des champs). Il indique les médianes de durée, nombre de requêtes et taille des réponses JSON décompressées. Les erreurs SDK ne sont pas affichées brut pour éviter les URL contenant un token. Ces mesures Node.js locales ne mesurent ni le CPU Cloudflare, ni le délai de propagation après une nouvelle publication, ni le temps de migration Prismic.

### Publication bloquée et reprise

Le webhook anticipe les vérifications de disponibilité ; sans événement, le cron contrôle les IDs FR/EN environ 1, 3, 10, 30 et 60 minutes après l’envoi. Les vérifications sont bornées et ne bloquent pas les autres publications après HTTP 202. Un résultat absent et une erreur réseau restent distincts ; ni l’un ni l’autre ne prouve l’absence d’un brouillon.

Après épuisement des contrôles, le suivi passe à `attention` et le bot ouvre automatiquement la réconciliation au prochain cron. Une réponse de publication perdue ouvre également ce dialogue. `/retry [numéro]` permet de l’ouvrir immédiatement, sans réarmer indéfiniment les mêmes lectures. Les choix nécessitant une écriture ou la libération d’un verrou incertain demandent une confirmation explicite. « Continuer la file » conserve la fiche et ses opérations, et avertit que des brouillons restants peuvent être publiés avec la prochaine sélection.

Les anciennes publications acceptées sont libérées de leur verrou par le cron au déploiement. Les publications inconnues restent soumises au dialogue : aucune relance automatique d’écriture. Aucun nouveau schéma D1 n’est nécessaire ; les sessions et audits utilisent les tables existantes.

Un lien validé qui attend la release commune est mis en attente avec `active=0`. Son workflow rend la place au lien suivant : réception, extraction, correction et validation continuent même quand une publication est bloquée. Les erreurs après début de publication sont aussi isolées de la conversation. Les écritures restent sérialisées ; les vérifications publiques sont indépendantes. Une écriture incertaine conserve son verrou jusqu’à une décision dans Telegram. Une acceptation HTTP 202 permet immédiatement la sélection suivante ; Prismic peut temporairement la refuser pendant son traitement, auquel cas les retries bornés restent applicables.

Même sans fiche active, `/status` indique la fiche qui détient le verrou en erreur et le nombre de liens validés qui attendent. `/retry` sans identifiant retrouve cette fiche ; une écriture sans réponse reste protégée jusqu’à réconciliation. `/cancel` explique alors le blocage et permet toujours de retirer un autre lien en attente avec son identifiant. `/queue` distingue cette intervention nécessaire d’une simple attente de disponibilité de Prismic.

Quand la release est libérée, les liens déjà validés sont prioritaires sur les liens pas encore préparés. Ils repartent dans une nouvelle génération du workflow, en conservant leur validation et le journal existant. Le bot n’interrompt pas une proposition que l’utilisateur est en train de relire. Un lien validé en attente peut être annulé avec son bouton ou `/cancel 7` tant qu’aucune écriture de publication n’a commencé. `/retry 7` permet aussi de reprendre une erreur de publication isolée, et demande un accord explicite avant de retenter une écriture incertaine.

`/queue` affiche les titres ou, avant extraction, le domaine et le chemin du lien (sans ses paramètres). Les états sont regroupés en actions à effectuer, préparation, liens validés et mise en ligne. Huit liens sont affichés par page, avec navigation et actualisation du même message. `/queue 2` ouvre directement la deuxième page. Les liens publiés ou annulés sont exclus, les identifiants restent disponibles pour les commandes ciblées. La migration `0004_selection_codes.sql` ajoute les numéros réutilisables.

Le bouton affichant le type actuel utilise le même remplacement de message que les sources. Le LLM renvoie `formatRanking` avec les sept types et leur probabilité dans le même appel que les textes. Les moins probables sont en haut, les plus probables en bas, puis **🧩 Autre** en dernier (le type reste obligatoire). Un clic actualise le type sans régénérer les textes, conserve le bouton pour changer d’avis et invalide l’accord précédent. Le choix manuel est conservé lors des corrections éditoriales suivantes. La classification distingue la nature de la page de son sujet : une analyse de version est un Article ; l’annonce officielle ou les release notes sont une Release. Aucun motif textuel supplémentaire n’est demandé au LLM.

## Reconstruire le site après une publication Prismic

`POST /prismic/webhook` vérifie le secret JSON `secret`, le dépôt `bd7d5fa0`
(binding `PRISMIC_REPOSITORY`) et le type `api-update`. Une liste `documents`
non vide déclenche `deploy.yml` sur `master` dans
`srigaux/sebastien-rigaux-resume`, avec un titre « Prismic publication ».
Les brouillons et les créations/modifications de releases sont ignorés.

Prismic utilise aussi `releases.deletion` pour une release publiée. Ce payload
ne distingue pas fiablement publication et suppression : si seul cet événement
est présent, le Worker déclenche `check-website-updates.yml`. Celui-ci compare
l’empreinte du contenu publié au site déployé avant de demander le build.
Le contrôle toutes les 30 minutes et le rafraîchissement annuel restent actifs.
Appliquer les migrations D1 avant de déployer le Worker. Des livraisons répétées peuvent lancer
plusieurs workflows ; les règles de concurrence existantes restent applicables.

### Activation

Depuis `apps/curation-bot` :

1. Créer un jeton GitHub à permissions fines, limité à
   `srigaux/sebastien-rigaux-resume`, avec **Actions: write**. Prévoir une date
   d’expiration et un rappel de renouvellement. Le stocker uniquement via
   `pnpm exec wrangler secret put GITHUB_ACTIONS_TOKEN`.
2. Générer un secret aléatoire (`openssl rand -hex 32`), le conserver dans le
   gestionnaire de mots de passe, puis saisir sa valeur avec
   `pnpm exec wrangler secret put PRISMIC_WEBHOOK_SECRET`.
3. Exécuter `pnpm deploy`. Sans les deux secrets, la route renvoie `503` ; les
   routes Telegram et les tâches planifiées restent disponibles.
4. Dans Prismic `bd7d5fa0`, **Settings → Webhooks**, créer « GitHub Pages » :
   URL = URL HTTPS du Worker affichée au déploiement + `/prismic/webhook` ;
   Secret = même valeur que `PRISMIC_WEBHOOK_SECRET`. Activer publication,
   dépublication et modification/suppression des releases uniquement.
   Ne pas créer de doublon si ce webhook existe déjà.

La CLI prend également en charge cette création. Exécuter `npx prismic login`
si la session est expirée, puis `npx prismic task-id` et réutiliser cet identifiant
sur chaque commande. Depuis `apps/cms-prismic`, la commande est :

```sh
npx prismic webhook create 'https://WORKER/prismic/webhook' \
  --repo bd7d5fa0 --name 'GitHub Pages' \
  --secret "$PRISMIC_WEBHOOK_SECRET" \
  --trigger documentsPublished --trigger documentsUnpublished \
  --trigger releasesUpdated \
  --task-id "$PRISMIC_TASK_ID" \
  --user-intent 'Configure a Prismic webhook to rebuild and publish the website through GitHub Actions.'
```

Les variables de cet exemple doivent être définies localement ; ne pas copier
les valeurs de secrets dans le dépôt ni dans un chat. L’interface Prismic permet
également de saisir le secret sans le passer comme argument de processus.

### Vérification et maintenance

- « Trigger it » envoie `test-trigger` : réponse `200 Ignored`, sans build.
- Publier une modification éditoriale prévue, vérifier le `200` dans les logs
  Prismic, le workflow GitHub, puis le contenu sur `https://sebastien.rigaux.be/`.
  Une réponse `200 OK` confirme la demande GitHub, pas la fin du déploiement.
- Tester aussi une publication de release ; elle peut d’abord lancer le contrôle
  de contenu. Une suppression de release non publiée ne doit pas provoquer de
  build lorsque le site est déjà à jour.
- Les logs Worker `prismic.webhook.*` ne contiennent ni secret, ni payload,
  ni corps de réponse GitHub. Les erreurs GitHub et délais dépassés donnent `503`.
- Prismic réessaie les réponses autres que `200` toutes les 10 minutes, jusqu’à
  cinq fois, puis désactive le webhook après cinq échecs consécutifs. Corriger la
  cause, vérifier/réactiver le webhook dans Prismic et lancer manuellement la
  publication si nécessaire. Le contrôle périodique reste un secours.
- Renouveler le jeton via `wrangler secret put GITHUB_ACTIONS_TOKEN` avant son
  expiration, tester, puis révoquer l’ancien. Pour le secret partagé, mettre à
  jour Cloudflare et Prismic avec la même nouvelle valeur, puis tester.

Références : [Prismic webhooks](https://prismic.io/docs/webhooks) et
[GitHub workflow dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event).

### Confirmation de publication dans Telegram

Le webhook authentifié réveille le suivi d’une fiche à partir des IDs des documents
(top-level `documents` ou documents des releases supprimées). Si une suppression
de release ne fournit aucun ID, il réveille les publications en attente de confirmation. L’événement ne suffit jamais à annoncer un succès : le bot
relit les deux versions FR/EN dans le contenu publié avant d’annoncer leur mise en ligne. Le verrou a déjà été libéré à l’acceptation de la demande.

La référence Prismic est enregistrée durablement dans `publication_checks.webhook_ref`
avant la réponse HTTP. Une livraison répétée avec la même référence ne réveille
pas une deuxième lecture. Si l’événement arrive pendant que le workflow termine,
le signal reste enregistré ; le prochain passage du cron le traitera dès que la
fiche est inactive. La confirmation actualise le suivi et envoie une notification finale distincte
et son reçu de confirmation. Un échec Telegram est retenté séparément, sans
refaire la publication ni conserver le verrou.

Sans webhook, les contrôles suivent le calendrier borné décrit ci-dessus. Les écritures ne sont jamais rejouées par une vérification. `/retry` ouvre les actions de réconciliation lorsqu’une publication est inconnue ou en attention.

La confirmation Telegram signifie « publié dans Prismic », pas « déployé sur le
site ». La confirmation du bot est indépendante du succès du déclenchement
GitHub : l’événement est déjà enregistré même si GitHub renvoie une erreur.

Déploiement de cette évolution : `pnpm exec wrangler d1 migrations apply DB --remote`,
puis `pnpm deploy`. La migration est additive et compatible avec l’ancien Worker ;
les suivis existants conservent leur échéance et leur budget de vérifications.

## Commandes Telegram (anglais)

- 📖 `/help` : aide et exemples ; `/start` affiche le même accueil.
- 📍 `/status` : traitement actuel, publications et intervention nécessaire.
- 📚 `/queue [page]` : file paginée, par exemple `/queue 2`.
- 🧹 `/clear` : retirer les liens en attente avant toute écriture.
- 🗑️ `/cancel [id]` : annuler une fiche avant publication.
- 🔄 `/retry [numéro]` : reprendre ou ouvrir le dialogue de déblocage ; sans ID, privilégie le blocage de publication.
- ♻️ `/reset` : vider l’attente et arrêter la préparation active. Ne supprime pas les documents Prismic et ne retire pas une publication déjà envoyée.

Les anciennes commandes françaises indiquent leur équivalent anglais sans exécuter d’action. Les emojis figurent dans les descriptions du menu, pas dans les noms de commande. Mettre à jour l’autocomplétion après déploiement avec `pnpm telegram:webhook commands`.

### Numéros des liens dans Telegram

Le bot dispose de 99 numéros précréés **1 à 99** : `/retry 7` reprend le lien 7 et `/cancel 7` demande son annulation. `/queue` et `/status` affichent ces numéros ; `/queue 2` reste la deuxième page de la file.

L’attribution avance circulairement, en sautant les numéros occupés. Le champ `item_id` du numéro est remis à `NULL` lorsque le lien est publié ou annulé et que son workflow a libéré la fiche. Les erreurs, publications incertaines et attentes de confirmation gardent leur numéro. À 99 liens non terminés, le bot refuse un nouvel ajout et demande de terminer ou annuler un lien.

Les boutons conservent l’identifiant technique du lien d’origine. Une commande saisie à la main vise le propriétaire **actuel** du numéro, même si elle est copiée depuis un ancien message. Les anciens identifiants `u…` restent acceptés pour le diagnostic. L’historique garde le numéro attribué, qui n’est donc pas unique dans `items`.

Pour retrouver l’identifiant technique utilisé dans les logs, consulter D1 avec le chat concerné :

```sql
SELECT i.id, i.code, i.status, i.active
FROM selection_numbers n JOIN items i ON i.id = n.item_id
WHERE i.chat_id = 'CHAT_ID' AND n.number = 7;
```

Appliquer `pnpm --filter curation-bot db:remote` avant de déployer cette évolution. Les anciennes fiches non terminées reçoivent un numéro à leur prochaine lecture ; les anciennes fiches terminées conservent leur identifiant technique.

## Conversation et diagnostic

- Un suivi par lien, relié à ton message initial, est édité pendant le traitement et les attentes automatiques.
- Chaque version prête à relire arrive séparément. « ✍️ Corriger » ouvre une réponse guidée ; tu peux aussi répondre directement à la proposition.
- `/status 7` affiche le lien courant portant ce numéro ; `/queue` propose des boutons de détail utilisant les identifiants stables.
- Les erreurs présentent l’étape, le fournisseur, le statut HTTP et la tentative disponibles. « Détails techniques » développe les références de corrélation et la pile dans le même message.
- La confirmation finale signifie **publié dans Prismic**, pas **site déployé**. Les attentes automatiques restent silencieuses.

Les conventions et la migration additive `0005_telegram_ux.sql` sont décrites dans [l’architecture](docs/architecture.md#conversation-telegram) et [les opérations](docs/operations.md#livraison-de-lux-telegram).
