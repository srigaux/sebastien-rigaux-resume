# Architecture du curation-bot

Le bot transforme un lien en sélection éditoriale bilingue, soumise à validation humaine avant publication. XState décrit les décisions ; Cloudflare Workflows exécute et mémorise les effets. Aucun acteur XState ni timer en mémoire n’est nécessaire entre deux invocations.

## Organisation et dépendances

```text
src/
  domain/                    Modèles, schémas Zod, règles éditoriales, projections
  features/
    curation/                Machine, reducer, actions, préparation, ports
    publication/             Machine, ports et cas d’usage publishSelection
    recovery/                Machine, dialogue de résolution, ports et vues
    shared/                  Port Steps et checkpoints
  telegram/
    commands/                Registre CommandGroup et groupes de commandes
    handlers/                Composers : callbacks, prétraitement, messages
    presenters/              Texte, entités, claviers et livraison des vues
    client/                  Clients API, reçus et indicateur de saisie
  infrastructure/
    cloudflare/              Assemblage des ports, Workflow, cron, dispatch
    persistence/             D1 : fiches, journal, reçus, file, suivi et reprise
    prismic/                 Catalogue, documents, transport journalisé, webhook
    editorial/               Context.dev, OpenAI, résolution Algolia des tags
    observability/           Logs structurés et spans nettoyés
  index.ts                   Entrées HTTP et cron
```

Les imports du domaine vers les fonctionnalités et les adaptateurs sont interdits. Les fonctionnalités déclarent leurs ports et n’importent ni Telegram, ni D1, ni Cloudflare. Les modules d’assemblage `infrastructure/cloudflare/curation.ts` et `recovery.ts` fournissent leurs implémentations. ESLint vérifie ces frontières. Un port `Steps` permet aux cas d’usage de nommer leurs effets durables sans dépendre du SDK Cloudflare.

`PublicationServices` définit les opérations nécessaires à la publication. `CurationServices` étend ce contrat pour préparer une sélection puis la publier ; le cas d’usage de publication ne dépend pas des services de rédaction ou d’extraction.

`CurationServices` expose extraction, rédaction, médias, catalogue, verrou et publication. `ActionServices` expose les effets limités des corrections. `RecoveryServices` expose le journal, les lectures de documents, la comparaison atomique de la situation et les notifications. Les machines elles-mêmes restent synchrones, sans accès réseau ni stockage.

Les repositories possèdent leurs requêtes et transactions ; leur connexion D1 est privée. Les presenters purs construisent des payloads JSON `{ text, entities }`. Leur livraison possède les reçus et le suivi des messages, mais ne sauvegarde pas la fiche entière. `present()` retourne les métadonnées que le Workflow restaure puis sauvegarde dans une étape distincte.

```mermaid
flowchart LR
  Telegram[Telegram] --> Worker[Worker HTTP et cron]
  Worker --> Composers[Composers et CommandGroup]
  Composers --> Inbox[D1 inbox et actions]
  Worker --> Workflows[Cloudflare Workflows]
  Workflows --> Curation[curationMachine]
  Workflows --> Publication[publicationMachine]
  Composers --> Recovery[recoveryMachine]
  Curation --> Ports[Ports des cas d usage]
  Publication --> Ports
  Recovery --> Ports
  Ports --> Repositories[Repositories D1]
  Repositories --> D1[(D1)]
  Ports --> R2[(R2)]
  Ports --> Editorial[Context.dev et OpenAI et Algolia]
  Ports --> Prismic[Prismic]
  Ports --> Presenters[Presenters et client Telegram]
  Presenters --> Telegram
  Prismic --> Webhook[Webhook authentifie]
  Webhook --> Worker
  Webhook --> GitHub[GitHub Actions et site]
```

## Bibliothèques retenues

| Bibliothèque           | Responsabilité                                                                                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| XState v5              | `resolveState` et `transition` purs, gardes, sous-états, sérialisation des valeurs et du contexte métier  |
| Zod                    | Contrats d’actions, restauration de l’état, catalogue éditorial et réponses externes                      |
| grammY `Composer`      | Composition des handlers après contrôle du chat et de l’utilisateur                                       |
| `@grammyjs/commands`   | Routage depuis les mêmes métadonnées que `/help` et le menu administré                                    |
| `@grammyjs/parse-mode` | Composition du texte et des entités typées, offsets UTF-16                                                |
| `@grammyjs/auto-retry` | Réponses interactives : au plus un retry, attente maximale de deux secondes ; réseau et HTTP 5xx remontés |
| Markdown-it            | Parsing du Markdown éditorial autorisé, sans HTML ni liens non HTTPS                                      |
| Mermaid                | Documentation uniquement, dépendance de développement absente des imports Worker                          |

Le client durable n’installe pas `auto-retry` : les reprises appartiennent aux étapes Workflow. La synchronisation du menu reste une opération d’administration : `pnpm telegram:webhook commands`. Elle n’est pas exécutée par update. Les anciennes commandes françaises indiquent leur équivalent anglais sans mutation.

`menu`, `router`, `hydrate` et Conversations ne sont pas nécessaires : les claviers sont des fonctions utilisables depuis les updates, le cron et les Workflows ; l’attente humaine est déjà durable. Ajouter un second moteur de conversation compliquerait la propriété de l’état.

Références : [transitions pures XState](https://stately.ai/docs/xstate/v5/pure-transitions), [commands](https://grammy.dev/plugins/commands), [parse-mode](https://grammy.dev/plugins/parse-mode), [auto-retry](https://grammy.dev/plugins/auto-retry).

## Persistance et transactions

`items.status`, `items.active` et `items.generation` sont les projections nécessaires à la file. `items.state` conserve le contexte sérialisable : révision, relecture, brouillon, références R2, décision de publication. L’état de curation se reconstruit avec `status` et `reviewMenu` ; `publication` conserve `{ value, request }`. `request` distingue une acceptation déjà acquise d’une incertitude lorsque le suivi passe en `attention`. Une session de récupération est conservée dans `cache`, avec token, mode, révision, génération et copie de l’opération examinée.

Le schéma D1 existant est conservé. `stateSchema` restaure les nouvelles exécutions ; `HistoryRepository` lit une projection des anciennes fiches sans les faire entrer dans les machines. La bascule exige l’absence de parcours actifs ; elle ne migre pas un ancien Workflow en cours.

```mermaid
erDiagram
  items |o--o| selection_numbers : "FK item_id SET NULL"
  items ||--o| telegram_links : "FK item_id CASCADE"
  items ||--o{ actions : "FK item_id"
  items ||--o| publication_checks : "FK item_id CASCADE"
  items ||..o{ messages : "lien logique"
  items ||..o{ operations : "lien logique"
  items ||..o| publication_lock : "lien logique"
  inbox ||..o{ actions : "update_id logique"
  items ||..o{ cache : "cles de session logiques"
  telegram_links {
    TEXT item_id PK,FK
    INTEGER origin_message_id
    TEXT progress "JSON"
  }
  selection_numbers {
    INTEGER number PK "1 a 99"
    TEXT item_id FK,UK "nullable"
    INTEGER assigned_order
  }
  items {
    INTEGER code "1 a 99, historique non unique"
    TEXT id PK
    TEXT chat_id
    INTEGER update_id UK
    TEXT status
    INTEGER active
    INTEGER generation
    TEXT state
    TEXT created_at
  }
  actions {
    INTEGER id PK
    INTEGER update_id UK
    TEXT item_id FK
    TEXT payload
    INTEGER consumed
  }
  inbox {
    INTEGER update_id PK
    TEXT payload
    INTEGER processed
    INTEGER lease_until
  }
  messages {
    TEXT chat_id PK
    TEXT role
    INTEGER message_id PK
    TEXT item_id
    INTEGER revision
  }
  operations {
    TEXT key PK
    TEXT item_id
    TEXT target
    TEXT request
    TEXT status
    TEXT response
    TEXT updated_at
  }
  publication_lock {
    TEXT repository PK
    TEXT item_id
  }
  publication_checks {
    TEXT item_id PK, FK
    TEXT status
    INTEGER attempts
    INTEGER lease_until
    INTEGER next_check_at
    INTEGER notified
    TEXT webhook_ref
  }
  cache {
    TEXT key PK
    TEXT value
    INTEGER expires_at
  }
```

Traits pleins : clés étrangères réellement déclarées. Pointillés : relations logiques sans contrainte SQL. Les deux champs PK de `messages` forment une clé composée. L’index partiel `one_active_per_chat` impose une seule fiche active par chat ; le schéma ne déclare pas de FK pour `operations`, `messages` ou `publication_lock`.

Frontières importantes :

- Une correction sauvegarde la fiche et consomme l’action dans un même `D1.batch`. `SelectionsRepository.commitAction` compare l’identité de l’action, sa disponibilité, l’activité, la génération et la révision observées avant la transition. La sauvegarde dépend du succès de cette consommation ; un rejeu ne peut pas écraser une nouvelle génération.
- `finish` sauvegarde la fin, consomme les actions restantes et libère le verrou lorsque le résultat l’autorise.
- La confirmation, automatique ou manuelle, actualise le suivi, la fiche, le journal et le verrou dans une transaction gardée par la génération et l’état de publication observés. Une demande de publication encore `pending` devient `verified` avec une preuve `content_api` et les IDs relus. Cette preuve n’est pas une réponse HTTP à rejouer ; les autres écritures restent inchangées. La notification est acquittée seulement après son envoi.
- La récupération compare l’opération, la session, le token courant, la génération, la révision, l’inactivité, le verrou et l’absence de lease concurrente. La modification du journal et la remise en reprise sont groupées ; la décision humaine a son entrée d’audit.
- Avant toute écriture Prismic, le Workflow persiste le checkpoint `checkpoint-publishing`. Après migration, `checkpoint-ids` précède la demande de publication. Les noms incluent génération, cycle et action pour que les reprises réutilisent les bons résultats.

Les requêtes d’un [`D1.batch`](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) sont exécutées séquentiellement dans une transaction. `commitAction` utilise [`changes()`](https://sqlite.org/lang_corefunc.html#changes) pour conditionner la seconde requête au nombre d’actions consommées par la première.

## Ajouter un élément

**Commande :** ajouter sa métadonnée dans `src/commands.json`, son handler sous `telegram/commands/`, puis l’entrée du registre. Tester arguments, mention du bot, autorisation, absence de modification pour une entrée invalide et synchronisation administrative. Mettre à jour `/help` si un exemple est nécessaire.

**Événement :** étendre le schéma discriminé dans `domain/events.ts`, le reducer et les transitions autorisées. Définir les commandes d’effet dans le port, leur exécution durable, le refus métier et les règles utilisées par le clavier. Tester refus, révision périmée, invalidation de l’approbation et restauration JSON ; mettre à jour le diagramme correspondant.

**Service :** définir une interface dans la fonctionnalité, implémenter l’adaptateur dans `infrastructure/`, puis injecter cet adaptateur au point d’assemblage. Tester timeout, réponse perdue et replay si le service écrit. Une réponse HTTP réussie ne suffit pas à établir une garantie d’idempotence.

**TSDoc :** documenter chaque export, type nommé, champ de contrat et méthode publique. Les champs des schémas Zod portent la documentation des types inférés. Décrire le rôle, les unités, les invariants, les effets de bord et les limites de reprise ; ne pas répéter les types des arguments. Ajouter des commentaires inline pour expliquer les transactions, checkpoints ou gardes dont la raison n’est pas immédiate. `docs:check` contrôle aussi la présence de ces commentaires d’API.

### Attribution des numéros Telegram

`SelectionCodesRepository` possède le pool global `selection_numbers`, dont les 99 lignes sont créées par la migration. Le bot autorise un seul chat. Sa clé primaire est `number` ; `item_id` est unique, nullable et référence réellement `items.id` avec `ON DELETE SET NULL`. `assigned_order` conserve l’ordre d’attribution pour avancer circulairement de 1 à 99. `items.code` conserve le numéro historique, sans contrainte d’unicité.

L’insertion d’une fiche, la réservation du numéro et sa copie dans `items.code` appartiennent au même batch D1 atomique. Le contrôle de capacité avant l’accusé Telegram est indicatif ; le batch revérifie la disponibilité pour les ajouts concurrents. Une file pleine n’insère aucune fiche orpheline. Le trigger `release_selection_number` met `item_id` à `NULL` dès qu’une fiche passe à `done` ou `cancelled` avec `active=0`, dans la transaction de cette mise à jour. Il conserve `assigned_order` pour poursuivre la rotation. Le chat est lu depuis `items`, sans duplication dans le pool. Les commandes résolvent le propriétaire actuel dans le chat ; les callbacks et workflows utilisent toujours `items.id`. Le cleanup conserve le pool et les numéros historiques.

## Conversation Telegram

`telegram_links` conserve le message source (un `message_id`, jamais un `update_id`) et la projection de progression, indépendamment de `items.state`. La FK vers `items` est réelle avec suppression en cascade. `messages.role` distingue `progress`, `proposal`, `correction`, `diagnostic` et `auxiliary` ; seuls les deux rôles éditoriaux peuvent servir de cible de correction ou de validation. Les messages antérieurs gardent le rôle `proposal` pour compatibilité.

Les reçus du journal `operations` identifient le suivi par lien, les propositions par génération/révision et les notifications finales par lien. Un incident conserve un instantané indépendant de la dernière erreur de la fiche, indexé par chat et message Telegram : recycler un numéro ne change jamais les détails d’un ancien incident. Les callbacks métier revalident toujours l’état et la révision.

Le domaine définit `Diagnostic`, sans dépendance à Telegram ou Cloudflare. L’adaptateur extrait les métadonnées avant la sérialisation d’une étape : fournisseur, opération, classe, HTTP, tentative, requête et pile nettoyée. Les corps et headers SDK ne sont pas copiés. Une erreur sans cause sûre affiche son type et ses métadonnées plutôt que son message brut.

```mermaid
sequenceDiagram
  participant U as Utilisateur
  participant T as Telegram
  participant W as Worker / Workflow
  participant D as D1
  U->>T: Envoi du lien
  T->>W: message_id + update_id
  W->>D: Fiche, message source et reçu
  W->>T: Suivi silencieux en réponse au lien
  loop Étapes réellement exécutées
    W->>T: Éditer le suivi
  end
  W->>T: Nouvelle proposition en réponse au suivi
  U->>W: Bouton Corriger
  W->>D: Reçu de question lié à la révision
  W->>T: Question ForceReply
  U->>W: Correction en réponse
  W->>D: Vérifier rôle, fiche et révision
  W->>T: Nouvelle version à relire
  alt Échec
    W->>D: Instantané du diagnostic
    W->>T: Erreur avec actions et détails
    U->>W: Détails techniques
    W->>T: Éditer le même message d’erreur
  else Confirmation FR et EN
    W->>T: Mettre à jour le suivi
    W->>T: Notification finale dédupliquée
  end
```

La validation de publication forme aussi une frontière d’exécution : après le commit atomique de l’action, le Workflow augmente la génération et déclenche immédiatement le dispatch, puis termine. La publication s’exécute dans une autre instance, avec son propre budget de sous-requêtes, sans refaire l’extraction ni la rédaction. Le verrou et le checkpoint avant écriture restent acquis par le parcours de publication habituel. La génération enregistrée dans `Diagnostic` reste celle de l’incident, même si une reprise affiche ce diagnostic plus tard.

### Messages riches de relecture

Les propositions FR/EN et les détails des nouveaux tags utilisent `sendRichMessage` avec des blocs Telegram typés : titres, paragraphes, séparateurs, pieds de message et sections `details` pour les slugs, alias et champs SEO. Les résumés et descriptions français restent visibles ; les versions anglaises sont regroupées dans une section « Traduction anglaise » repliée par défaut. Les menus source/type conservent cette structure via `editMessageText` et son paramètre `rich_message`.

Les blocs restent des objets JSON sérialisables. Le Markdown éditorial conserve ses restrictions : son texte et ses entités sont convertis en arbre `RichText`, sans interpréter les données comme du HTML. Les URL canoniques restent explicitement affichées. Aucun média n’est déplacé dans les blocs riches ; les images gardent leur livraison et leur journal actuels.

Les propositions dont la représentation JSON atteint 30 000 octets ou 450 blocs de premier niveau utilisent le découpage texte/entités existant. Cette borne conservatrice couvre le texte, les styles et les libellés sans approcher les limites Telegram. Le dernier fragment porte seul les actions. Une erreur réseau ne provoque jamais un second envoi automatique sous un autre format : le résultat du premier appel peut être incertain.

Référence : [formatage des messages riches Telegram](https://core.telegram.org/bots/api#rich-message-formatting-options). Les messages courts, suivis de progression et diagnostics conservent leur format compact et les boutons existants.
