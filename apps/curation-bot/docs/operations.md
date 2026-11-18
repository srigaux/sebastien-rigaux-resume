# Exploitation, validation et bascule

## Développement local

Depuis la racine du workspace :

```sh
pnpm install --frozen-lockfile
pnpm --filter curation-bot db:local
pnpm --filter curation-bot check
pnpm --filter curation-bot test
pnpm --filter curation-bot lint
pnpm --filter curation-bot docs:check
pnpm --filter curation-bot deploy:dry
```

Copier `.dev.vars.example` vers `.dev.vars` dans l’application et fournir les secrets avant `pnpm --filter curation-bot dev`. Le serveur est Wrangler, pas Astro. Les tests utilisent workerd, D1, R2 et Workflows locaux avec les services externes simulés ; ils nécessitent l’ouverture de ports locaux. Aucun compte réel n’est nécessaire pour les tests. La configuration Vitest précompile `@grammyjs/commands` pour résoudre son module CommonJS dans workerd ([limitation documentée](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/#module-resolution)).

Pour un essai Telegram réel, suivre le tunnel HTTPS et la configuration du webhook dans le README. `PUBLISH_ENABLED=false` empêche les publications ; les appels aux services de rédaction et à Telegram restent réels.

Le hook de qualité du dépôt applique le formatage ciblé et exécute la validation globale à la fin. Si les hooks sont désactivés, exécuter `pnpm prepush`. Les tests comportementaux restent une commande explicite. `deploy:dry` construit le bundle sans publier de version distante.

## Bascule sans migration des parcours actifs

La refonte conserve les tables et l’historique, mais ne reprend pas une ancienne exécution durable avec les nouveaux noms d’étapes. L’hypothèse « file vide » doit être vérifiée au moment de la bascule, pas déduite de la conversation de préparation.

1. Sauvegarder D1 et conserver les objets R2. Ne pas supprimer les contenus Prismic.
2. Diriger l’administration vers la bonne base. Toutes les commandes ci-dessous sont locales par défaut ; `--remote` est explicite.
3. Avant de remplacer un ancien Worker, retirer temporairement le webhook Telegram avec `pnpm telegram:webhook unregister` (les updates distants sont conservés). Attendre la fin des invocations et des anciennes instances Workflow. L’ancien code ne connaît pas le marqueur de maintenance de cette refonte.
4. Exécuter la simulation et examiner les compteurs. Résoudre les fiches, écritures incertaines, verrous, notifications et updates en attente. Aucun de ces éléments ne doit être effacé pour contourner le contrôle.
5. Suspendre le nouveau traitement, appliquer le nettoyage puis déployer le bundle validé. Pour une première bascule, créer le marqueur avant déploiement : la nouvelle version démarre suspendue.
6. Vérifier `/health`, les logs, la simulation après nettoyage et l’absence d’instance ancienne en cours. Reprendre le traitement, synchroniser le menu puis réenregistrer le webhook.

Depuis `apps/curation-bot` :

```sh
# Simulation : aucune suppression
pnpm cleanup --remote
# Marqueur persistant, sans expiration automatique
pnpm cleanup --remote --suspend
# Répéter la simulation après suspension
pnpm cleanup --remote
# Application explicite, refusée si travail ou écriture incertaine
pnpm cleanup --remote --apply
# Après déploiement et vérification
pnpm cleanup --remote --resume
pnpm telegram:webhook commands
pnpm telegram:webhook register
```

Le marqueur bloque les nouveaux dispatchs et le cron de la nouvelle version ; la route Telegram répond 503 pendant la suspension pour permettre un renvoi. Les insertions de fiches et claims consultent aussi ce marqueur en SQL. Une invocation déjà engagée peut terminer : vérifier l’inactivité réelle avant l’application. Chaque suppression répète les gardes D1, même si la situation a changé après la simulation.

Le cleanup supprime uniquement les caches identifiés comme temporaires (sessions de reprise, dernière source, catalogue et index de tags) et les actions consommées des fiches terminées. Il conserve **toutes les fiches, les messages de référence, le journal `operations`, `inbox` et les marqueurs de déduplication, les suivis de publication, tous les objets R2 et tous les contenus Prismic**. Aucun garbage collector R2 n’est lancé : conserver aussi les objets non référencés évite une suppression heuristique. Répéter l’application n’enlève rien de plus après le premier nettoyage.

`--apply` refuse également un suivi confirmé mais non notifié : la confirmation Telegram reste un travail à terminer. Une session ancienne n’est nettoyée qu’après résolution de son propriétaire. Pour revenir à l’ancienne version, suspendre de nouveau et vérifier une file entièrement vide ; les états actifs de la nouvelle version ne sont pas compatibles avec l’ancienne.

## Diagnostic et reprise

| Observation                              | Contrôle et action                                                                                                                        |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Aucun nouveau lien traité                | `/status`, logs `telegram.accepted`, état de suspension, updates `inbox` non traités et lease                                             |
| Préparation interrompue                  | `/retry`, `workflow.failed`, `reasonCode`, génération de la fiche ; les checkpoints préservent l’extraction et la rédaction déjà acquises |
| Publication en attente de verrou         | `/queue`, `publication_lock`, fiche propriétaire ; ne pas supprimer le verrou directement                                                 |
| Réponse d’écriture absente               | `operations.status=pending`, `/retry numéro`, inspection du document et de la release Prismic avant confirmation humaine                  |
| Demande acceptée, documents absents      | Suivi asynchrone borné ; examiner `publication_checks.attempts`, `next_check_at`, `last_error`                                            |
| Suivi en `attention`                     | `/retry numéro` ouvre le dialogue ; aucune recréation automatique des documents                                                           |
| Publication confirmée, Telegram en échec | `status=confirmed`, `notified=0` ; le cron retente uniquement la notification                                                             |
| Site encore ancien                       | Vérifier GitHub Actions et le déploiement ; la confirmation Prismic ne confirme pas le site                                               |

Pour les logs : `pnpm logs` ou `pnpm logs:json`. Corréler `itemId`, `generation`, `workflowId`, `revision`, `step`, `reasonCode` et `providerRequestId`. Ne pas ajouter de contenus complets, de prompts ou de tokens aux logs. Les spans automatiques restent désactivés dans Wrangler car un token Telegram figure dans le chemin de ses requêtes.

Le dialogue de reprise propose : réutiliser un document existant, constater son absence après inspection des brouillons, retenter une opération identifiée ou libérer la file en conservant les documents. Un ancien bouton, une génération différente, un token remplacé, une opération modifiée ou une vérification concurrente rendent l’autorisation inapplicable. Pour les créations, le bot refuse une nouvelle tentative basée uniquement sur une lecture publique vide ou échouée.

Après confirmation FR/EN, une demande de publication à réponse perdue passe de `pending` à `verified` dans `operations`. Son champ `response` contient la preuve `content_api` et les IDs attendus, pas une réponse HTTP synthétique. Ce statut lève le blocage du cleanup lié à cette incertitude ; un autre `pending` reste à résoudre. Une notification manuelle échouée est reprise par le cron, comme une notification automatique.

Le script existant `pnpm reconcile inspect <itemId>` reste disponible pour une inspection du journal. Ses commandes de correction sont des outils opérateur : elles exigent toujours une vérification réelle dans Prismic. Préférer le dialogue du bot, qui compare aussi la session et la génération. Ne pas réutiliser des instructions d’un ancien incident pour une fiche différente.

## Validation et évolution

Les tests couvrent les transitions, gardes, restaurations JSON, révisions périmées, menus, tags, médias et invalidation des validations ; les suites Cloudflare couvrent le checkpoint précédant l’écriture, le verrou, la consommation atomique, les reprises et la poursuite de la file. Les tests de publication vérifient HTTP 202, réponse perdue, webhook anticipé et notification Telegram en échec. Les tests Telegram couvrent commandes, boutons rejoués, offsets UTF-16, code inline sans recouvrement de styles, paragraphes, citations et découpage. Le cleanup est testé sur D1/R2 locaux avec conservation des marqueurs et refus en présence de travail.

Après une modification des documents :

```sh
pnpm docs:check
```

La commande extrait tous les blocs Mermaid des fichiers Markdown et appelle `mermaid.parse`. JSDOM fournit uniquement le DOM nécessaire à la validation ; ni JSDOM ni Mermaid ne sont importés dans le Worker. Le contrôle syntaxique ne détecte pas les chevauchements graphiques : ouvrir aussi le rendu Markdown/Mermaid et vérifier les huit schémas à taille lisible. Les noms des états doivent correspondre au code.

Elle vérifie ensuite la présence de TSDoc sur les exports de `src/` et des scripts d’administration, types nommés, champs de contrats et schémas Zod, ainsi que les méthodes des classes exportées. Ce contrôle de couverture ne remplace pas la relecture du contenu : une modification d’invariant ou d’effet de bord doit être accompagnée de la mise à jour de son commentaire.

Une nouvelle intégration doit déclarer si elle peut écrire et comment une réponse perdue sera traitée. Les tests doivent reproduire la panne **après** succès distant et **avant** enregistrement local, en plus du simple HTTP 5xx. Ne jamais additionner un retry implicite de client à un retry durable sans en définir le budget total.

## Migration des numéros Telegram

Avant le déploiement, appliquer `pnpm --filter curation-bot db:remote`, qui inclut `0004_selection_codes.sql`. Cette migration additive ajoute `items.code` et `selection_numbers` ; elle ne modifie aucun contenu externe. La migration précrée les 99 numéros uniques du pool global ; le bot autorise un seul chat. Vérifier que la base compte au maximum 99 fiches non terminées ou encore actives. Les anciennes fiches reçoivent leur numéro à la lecture, sans conversion de leur état métier.

Les numéros 1–99 sont réutilisés circulairement après fin et libération du workflow. Une publication en attente ou incertaine conserve son numéro. Le cleanup ne supprime ni le pool ni les références historiques. Pour les logs et les outils de réconciliation, utiliser l’identifiant technique `items.id`, retrouvé par jointure avec `selection_numbers` (exemple dans le README). Un numéro historique seul ne suffit pas à identifier une ancienne fiche.

## Livraison de l’UX Telegram

Appliquer `0005_telegram_ux.sql` avec `pnpm --filter curation-bot db:remote` **avant** de déployer le Worker. Cette migration additive conserve les anciens messages et reçus. Aucun réglage BotFather de sujets n’est requis : la conversation reste un chat privé unique. Les anciennes fiches sans message source utilisent des messages non rattachés.

Vérification manuelle après déploiement : envoyer un lien, vérifier le suivi silencieux et la proposition séparée, utiliser « Corriger », répondre à la question, puis vérifier le refus d’une réponse à l’ancienne version. `/status 7` et les boutons de `/queue` doivent retrouver le même lien. Au clic sur « Publier », un nouveau suivi apparaît en bas du chat avec « Demande de publication enregistrée ». Les vérifications, écritures et attentes actualisent ce message, distinct du suivi de préparation. Une validation textuelle crée ce suivi au démarrage du workflow. Les rejeux du bouton ne réinitialisent pas la progression. Après publication, une seule notification annonce la confirmation dans Prismic ; elle ne certifie pas le déploiement du site.

Les tests locaux simulent erreurs fournisseur, messages supprimés, rejeux et erreurs Telegram. Ne pas provoquer une écriture incertaine en production pour vérifier l’interface. « Détails techniques » affiche le diagnostic de l’incident sélectionné : `itemId`, génération, trace, requête et stack disponible. Les champs absents sont explicitement indiqués ; les secrets et corps SDK restent exclus.

Les étapes silencieuses sont éditées, les moments nécessitant une action et la confirmation finale créent un message. La déduplication repose sur les reçus connus ; un envoi Telegram réussi dont la réponse est perdue avant l’écriture D1 peut encore être dupliqué, faute de transaction entre ces deux services.

## Limite de sous-requêtes au clic Publier

L’incident du 15 novembre 2026 a été confirmé dans le Workflow `u428355338-g1` : l’étape `g1-c4-publication-preflight` a échoué avec `Too many subrequests by single Worker invocation`, avant toute migration Prismic. Le message Telegram a ensuite échoué dans la même invocation. Une reprise dans une nouvelle génération disposait d’un nouveau budget.

Une validation consommée atomiquement transfère désormais la publication à une nouvelle génération, immédiatement démarrée par le dispatch. La révision approuvée, les checkpoints et le journal sont conservés. Le cron peut achever le démarrage si le passage échoue après la rotation. La nouvelle génération affiche le suivi avant les lectures de catalogue. Les tests locaux vérifient ce transfert et la publication unique ; la limite réelle n’est appliquée que dans le runtime Cloudflare de production.

Le motif `worker_subrequests` identifie cette limite et n’est pas retenté dans le même budget épuisé. Les diagnostics conservent leur génération d’origine. Les quotas sont documentés dans les [limites Workflows](https://developers.cloudflare.com/workflows/reference/limits/) ; multiplier les `step.do` ne garantit pas une nouvelle invocation.

## Nettoyage des liens

Les URL visibles et masquées sont nettoyées avant l’entrée dans la file et la déduplication : UTM/Google Ads, identifiants publicitaires, HubSpot, Mailchimp, Marketo, Matomo et paramètres explicites d’affiliation. Les paramètres ambigus (`ref`, `source`, `id`) restent conservés. Le message original reste disponible comme note éditoriale.

Après extraction, l’URL finale renvoyée par Context.dev est nettoyée à nouveau. Une canonique relative ou absolue HTTP(S) valide est privilégiée, même si son domaine, son chemin ou ses paramètres diffèrent. La destination retenue est affichée dans la proposition avant validation humaine. En l’absence de canonique valide, l’URL finale est conservée. Cette sélection ne déclenche pas une seconde extraction réseau.

### Vérification des messages riches

Avec un client Telegram à jour, vérifier une proposition bilingue et un nouveau tag : titres distincts, paragraphes conservés, URL canonique visible et sections « Slug, alias et SEO » dépliables. Changer source et type doit éditer la même proposition en conservant sa mise en forme. Les corrections restent liées à la dernière révision ; pour un tag, utiliser « Corriger » sur la fiche et préciser son nom. Aucune migration D1 ni configuration BotFather n’est nécessaire.

### Quantité de tags et diagnostics

Les tags existants et les créations ne sont plus soumis aux anciens plafonds de cinq au total et deux créations. Le modèle privilégie les concepts centraux sans quota ; la dizaine de concepts est un repère éditorial, pas une limite de validation. Les contrôles de structure, de références au catalogue, de collisions et d’approbation restent actifs. Un ancien incident « Trop de tags proposés » correspond au dépassement de l’un de ces deux anciens plafonds ; sans réponse enregistrée, son compteur exact n’est pas reconstructible depuis la trace seule.

Les nouveaux diagnostics Telegram contiennent une section native « Détails techniques », repliée par défaut, qui conserve la trace de l’incident. Les anciens boutons d’inspection restent pris en charge.

Le champ `errorMessage` des logs conserve le message nettoyé de l’exception (1 200 caractères maximum), également inclus dans le résumé lisible du log et la cause affichée dans Telegram. Les URL et formes reconnues de secrets sont masquées ; les objets SDK, corps de réponse et headers ne sont pas sérialisés.

Après « Réessayer », un nouvel échec actualise le dernier message de diagnostic de la fiche, y compris sa trace et ses actions. Les propositions de relecture restent intactes. Un message supprimé est remplacé ; une erreur réseau à l’édition ne déclenche pas d’envoi supplémentaire. Les reçus par tentative évitent les éditions répétées lors des rejeux durables.
