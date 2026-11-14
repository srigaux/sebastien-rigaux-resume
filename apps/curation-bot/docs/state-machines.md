# Machines, événements et invariants

Les machines utilisent les fonctions pures XState v5. Elles ne démarrent aucun acteur et n’exécutent aucun effet pendant une transition. Les décisions éditoriales retournent une nouvelle fiche et des commandes typées, ou un refus métier (`stale`, `locked`, `uncertain`, `tagsPending`, etc.). Le presenter traduit ces raisons en français.

Les points d’entrée purs sont `decideAction`, `decidePublication` et `decideRecovery`. Ils exposent la décision et ses commandes ; les adaptateurs exécutent les effets avec leurs transactions ou étapes durables. `nextPublication` et `setPublication` sont les raccourcis utilisés par l’orchestration lorsqu’une transition invalide constitue une erreur de programmation.

## Curation : `curationMachine`

Le Workflow possède la fiche active. Telegram écrit des actions dans D1 ; il ne modifie pas directement le brouillon. Les opérations atomiques d’annulation des fiches garées et de remise en file appartiennent au repository. Une nouvelle révision invalide `approvedRevision`. Une approbation concerne exactement le brouillon et les médias présentés à cette révision.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> choose : CHOOSE
  choose --> queued : choose / indice valide
  queued --> duplicate : DUPLICATE
  duplicate --> queued : continue
  queued --> review : PREPARED
  state review {
    [*] --> proposal
    proposal --> sources : sources
    proposal --> formats : formats
    proposal --> images : images
  }
  review --> queued : source, format, image, revise, tag-accept, tag-reject
  review --> queued : approve / tags et medias resolus
  queued --> waiting_publish_slot : WAIT
  waiting_publish_slot --> queued : resume / revision approuvee
  queued --> publishing : START / verrou obtenu
  publishing --> publication_pending : PENDING
  queued --> error : FAILED
  review --> error : FAILED
  publishing --> error : FAILED
  error --> queued : resume / aucune ecriture incertaine
  review --> cancelled : cancel / publication non commencee
  choose --> cancelled : cancel
  duplicate --> cancelled : cancel
  waiting_publish_slot --> cancelled : cancel
  publication_pending --> done : confirmation asynchrone FR et EN
  done --> [*]
  cancelled --> [*]
```

`queued` couvre la préparation exécutée en étapes : doublons initiaux, extraction, URL canonique, médias, rédaction, tags. Les checkpoints évitent de refaire les appels déjà acquis. Les sous-états de relecture sont projetés dans `reviewMenu`. La colonne `source` est une projection de `review.sources`, conservée pour les requêtes et commandes existantes.

Le diagramme montre les parcours principaux ; `FAILED` est disponible depuis les états non terminaux. La confirmation `publication_pending → done` est effectuée par le suivi de publication, dans une transaction D1, sans réactiver la conversation. `canAction` partage les gardes de la machine avec les boutons d’approbation et d’annulation.

Un ancien bouton laisse `choose` en attente ; il ne relance pas `CHOOSE` depuis cet état. Une reprise sur `done` ou `cancelled` termine les notifications et la libération du créneau sans relancer la préparation. Une erreur tardive ne rouvre jamais une fiche terminale.

## Publication : `publicationMachine`

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> waiting : WAIT / verrou occupe
  waiting --> writing : START / verrou obtenu
  idle --> writing : START / checkpoint avant ecriture
  writing --> idle : MEDIA_REJECTED / aucun document ecrit
  writing --> accepted : ACCEPT / demande acceptee
  writing --> unknown : UNKNOWN / reponse perdue
  unknown --> unknown : UNKNOWN / reprise du checkpoint incertain
  writing --> attention : ATTENTION
  accepted --> confirmed : CONFIRM / FR et EN lisibles
  accepted --> attention : ATTENTION / budget epuise
  unknown --> confirmed : CONFIRM / FR et EN lisibles
  unknown --> attention : ATTENTION / budget epuise
  unknown --> writing : RETRY / autorisation humaine
  attention --> writing : RETRY / autorisation humaine
  attention --> confirmed : CONFIRM / FR et EN lisibles
  confirmed --> [*]
```

`writing` couvre la migration et la demande de publication, protégées par le journal. Le verrou est acquis avant ce stade. Une demande `accepted` libère la file même si la Content API n’expose pas encore les documents. Une demande `unknown` ne déclenche jamais une seconde écriture automatique. Le suivi `publication_checks` possède le budget et les leases de vérification ; ses statuts `requesting`, `accepted`, `unknown`, `attention`, `confirmed` sont des projections opérationnelles, pas une seconde autorité éditoriale.

Trois faits différents :

1. **Demande acceptée** : Prismic a accepté l’appel, notamment HTTP 202.
2. **Publiée dans Prismic** : les versions FR et EN sont effectivement relues dans la Content API et liées à la sélection attendue.
3. **Site déployé** : GitHub Actions a terminé la reconstruction et le déploiement. La confirmation Telegram n’atteste pas ce troisième fait.

## Récupération : `recoveryMachine`

```mermaid
stateDiagram-v2
  [*] --> inspect
  inspect --> existing : EXISTING / document choisi ou ID fourni
  inspect --> absent : ABSENT / lecture reussie et aucun candidat ni conflit
  inspect --> retry : RETRY / operation autre que creation
  inspect --> skip : SKIP
  existing --> authorized : CONFIRM / ID present
  absent --> authorized : CONFIRM / ecriture vieille de deux minutes
  retry --> authorized : CONFIRM
  authorized --> done : APPLIED / CAS reussi
  skip --> done : SKIP_CONFIRMED / session consommee
  inspect --> done : VERIFIED / FR et EN publies
  existing --> inspect : INSPECT
  absent --> inspect : INSPECT
  retry --> inspect : INSPECT
  done --> [*]
```

La session est possédée par le dialogue de récupération. Une lecture publique vide ne prouve pas l’absence d’un brouillon : l’utilisateur doit inspecter les brouillons et la release dans Prismic. Une lecture en échec interdit le parcours `absent`. La confirmation ne suffit pas à écrire : le repository revalide atomiquement la situation observée. `authorized` est une décision transitoire ; l’autorisation effectivement appliquée est attestée dans le journal.

Le schéma Zod est appliqué à la lecture et à la sauvegarde des sessions. `serializeSession` fixe l’ordre des propriétés JSON utilisé par la comparaison atomique ; une simple normalisation à la lecture ne doit pas invalider une confirmation légitime.

## Parcours nominal

```mermaid
sequenceDiagram
  actor Humain
  participant Telegram
  participant Worker
  participant D1
  participant Workflow
  participant Editorial as Context.dev OpenAI Algolia
  participant Prismic
  Humain->>Telegram: Lien et consignes
  Telegram->>Worker: Update authentifie
  Worker->>D1: inbox puis fiche queued
  Worker->>Workflow: Instance itemId-generation
  Workflow->>Editorial: Extraction, medias, textes, tags
  Workflow->>D1: Checkpoints et review
  Workflow->>Telegram: Proposition FR et EN avec entites
  Humain->>Telegram: approve avec revision
  Telegram->>Worker: Callback
  Worker->>D1: Action dedupliquee
  Workflow->>D1: Transition et consommation atomique
  Workflow->>D1: Verrou puis checkpoint-publishing
  Workflow->>Prismic: Migration journalisee
  Workflow->>D1: checkpoint-ids
  Workflow->>Prismic: Demande de publication
  Prismic-->>Workflow: HTTP 202
  Workflow->>D1: accepted et publication_pending, liberation du verrou
  Worker->>Prismic: Verification asynchrone FR et EN
  Prismic-->>Worker: Deux documents publies
  Worker->>D1: confirmed et done
  Worker->>Telegram: Confirmation Prismic
```

## Réponse perdue et reprise

```mermaid
sequenceDiagram
  participant Workflow
  participant Journal as D1 operations
  participant Verrou as D1 publication_lock
  participant Prismic
  participant Recovery as recoveryMachine
  actor Humain
  Workflow->>Verrou: Acquerir
  Workflow->>Journal: pending avant envoi
  Workflow->>Prismic: Creer un document
  Prismic--xWorkflow: Reponse perdue
  Workflow->>Journal: Conserver pending, aucun renvoi aveugle
  Humain->>Recovery: retry
  Recovery->>Prismic: Inspection du contenu publie
  Recovery->>Humain: Verifier aussi les brouillons
  Humain->>Recovery: ID existant ou absence confirmee
  Recovery->>Journal: Audit de la decision humaine
  Recovery->>Journal: CAS session, revision, generation, operation et lease
  Note over Journal,Verrou: Verrou du meme item obligatoire
  Journal-->>Recovery: done avec ID ou retryable autorise
  Recovery->>Workflow: Remise en file, nouvelle generation
  Workflow->>Journal: Reutiliser les reponses deja confirmees
  Workflow->>Prismic: Poursuivre les ecritures autorisees
```

Le journal fournit une protection contre les doubles envois connus, pas une transaction distribuée avec Prismic. Un succès distant suivi d’une panne avant enregistrement reste ambigu. Un retry automatique est réservé aux refus explicitement temporaires autorisés par le transport. La clé déterministe dérive de la requête ; elle ne garantit pas que Prismic déduplique un POST dont la réponse manque. Le saut de fiche ne supprime aucun document et avertit que des brouillons résiduels peuvent être publiés avec la release commune suivante.

## Confirmation asynchrone

```mermaid
sequenceDiagram
  participant Workflow
  participant Prismic
  participant Webhook
  participant D1
  participant Cron
  participant Telegram
  participant GitHub
  Workflow->>D1: IDs et requesting avant publish
  Workflow->>Prismic: publishMigrationRelease
  Prismic-->>Workflow: Demande acceptee
  Prismic->>Webhook: api-update et masterRef
  Webhook->>D1: webhook_ref et reveil persistes
  Note over Webhook,D1: Peut arriver avant la fin du Workflow
  Webhook->>GitHub: Demande de reconstruction du site
  Workflow->>D1: publication_pending inactive et verrou libere
  Cron->>D1: Claim du suivi par lease
  Cron->>Prismic: Relire les deux versions publiees
  Prismic-->>Cron: Disponibilite FR et EN
  Cron->>D1: Transaction confirmed, done, preuve verified si pending, verrou libere
  Cron->>Telegram: Notification idempotente par recu
  alt Erreur Telegram
    Cron->>D1: notified=0, nouvelle echeance
    Cron->>Telegram: Retenter uniquement la notification
  else Notification acceptee
    Cron->>D1: notified=1
  end
  GitHub-->>GitHub: Build puis deploiement independants
```

Sans webhook, le cron contrôle selon les échéances bornées du suivi (cinq vérifications). Une référence webhook répétée ne réveille pas une seconde fois le même suivi. Les notifications sont récupérables indépendamment des écritures CMS ; leur propre réponse perdue peut toutefois entraîner un doublon visuel avant enregistrement du reçu.

Le bouton de vérification manuelle emploie la même transaction de confirmation. Si l’édition de son message échoue après la lecture FR/EN, le suivi reste `confirmed` et `notified=0` ; le cron envoie la confirmation sans nouvelle écriture Prismic. L’opération `verified` conserve la preuve de disponibilité, sans prétendre connaître la réponse HTTP perdue.
