import { FormattedString as F, fmt } from '@grammyjs/parse-mode'
import type { MessageEntity } from 'grammy/types'
import MarkdownIt from 'markdown-it'

import type { Catalog, Draft, Item, PublicationStage } from '@/domain/model'
import type { TagProposal } from '@/domain/tags'
import { publicationAccepted } from '@/features/publication/machine'

import { type MessagePayload, formatted, join, message } from './message'

/** Ordre d’affichage des étapes de préparation dans la progression Telegram. */
export const analysisStages = [
  'catalog',
  'duplicates',
  'extract',
  'canonical',
  'media',
  'generate',
  'tags',
] as const
/** Étapes de préparation présentées dans la progression Telegram. */
export type AnalysisStage = (typeof analysisStages)[number]
/** Compose la progression d’analyse en texte et entités, en conservant les états de pause ou d’annulation. */
export function analysisText(
  item: Item,
  stage: AnalysisStage,
  paused = false,
  cancelled = false
) {
  const labels = [
    'Catégories et sources',
    'Recherche de doublons',
    'Lecture de l’article et de ses métadonnées',
    'Vérification du lien final',
    'Préparation des médias pour Prismic',
    'Rédaction des titres et résumés FR/EN',
    'Recherche et résolution des tags',
  ]
  const current = analysisStages.indexOf(stage)
  const analysisHeading = formatAnalysisHeading(paused, cancelled)

  const pausedNotice: string[] = paused
    ? ['', 'Le détail du blocage est envoyé dans un nouveau message.']
    : []

  return [
    analysisHeading,
    item.state.url,
    '',
    ...labels.map((label, index) => {
      const analysisStepIcon = formatAnalysisStepIcon(
        index,
        current,
        Boolean(item.state.media?.failures.length),
        paused,
        cancelled
      )

      return `${analysisStepIcon} ${label}`
    }),
    ...pausedNotice,
  ].join('\n')
}

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: false })
markdown.disable(['image', 'autolink'])
markdown.validateLink = (url) => /^https:\/\//i.test(url)
// Inline code must not overlap bold, italic or links. Close their spans before
// code and resume after it. Block quotes are constructed at the proposal level.
/** Convertit le Markdown éditorial restreint en texte et entités Telegram ; conserve les paragraphes et évite le chevauchement des styles avec le code inline. */
export function telegramMarkdown(value: string): MessagePayload {
  const parts = value
    .trim()
    .split(/\n[ \t]*\n+/)
    .map(telegramInline)
  return join(parts, '\n\n')
}

function telegramInline(value: string): MessagePayload {
  const parts: MessagePayload[] = []
  const stack: Array<{
    type: 'bold' | 'italic' | 'strikethrough' | 'text_link'
    url?: string
  }> = []
  const tags = {
    strong: 'bold',
    em: 'italic',
    s: 'strikethrough',
    link: 'text_link',
  } as const

  for (const token of markdown.parseInline(value, {})[0]?.children ?? []) {
    const name = token.type.replace(/_(open|close)$/, '') as keyof typeof tags

    if (token.nesting === 1 && tags[name]) {
      stack.push({
        type: tags[name],
        ...(name === 'link' ? { url: String(token.attrGet('href')) } : {}),
      })
    } else if (token.nesting === -1 && tags[name]) {
      stack.pop()
    } else if (token.type === 'code_inline') {
      parts.push(message(F.code(token.content)))
    } else {
      const text =
        token.type === 'softbreak' || token.type === 'hardbreak'
          ? ' '
          : token.content

      let entities: MessageEntity[]

      if (text) {
        entities = stack.map(
          (style) =>
            ({ ...style, offset: 0, length: text.length }) as MessageEntity
        )
      } else {
        entities = []
      }

      parts.push({ text, entities })
    }
  }

  return join(parts, '')
}

/** Libellés et repères visuels des formats partagés par les messages et claviers. */
export const formatLabels: Record<Draft['format'], string> = {
  Article: '🗒️ Article',
  Video: '🎬 Vidéo',
  Repository: '📦 Repository',
  Release: '🚀 Release',
  Documentation: '📚 Documentation',
  Tool: '🛠️ Outil',
  Other: '🧩 Autre',
}
/** Compose la proposition bilingue et ses métadonnées éditoriales dans un payload JSON sans concaténation HTML. */
export function proposalMessage(item: Item, cats: Catalog): MessagePayload {
  const s = item.state
  const draft = s.draft!
  const source =
    s.sourceUid === null || s.sourceUid === undefined
      ? 'Aucune'
      : (cats.sources.find((entry) => entry.uid === s.sourceUid)?.name ??
        s.sourceUid)

  const topics = draft.topics.map((uid) =>
    (cats.topics.find((entry) => entry.uid === uid)?.name ?? uid).slice(0, 160)
  )
  const revisionNotice = formatRevisionNotice(s.revision, s.revisionNote)

  const creditLine: F[] = draft.credit?.trim()
    ? [fmt`✍️ Crédit : ${F.b(draft.credit.trim())}`]
    : []

  const missingMediaNotice = s.media?.failures.length
    ? ['', '⚠️ Un média est indisponible. Réessayez ou confirmez son omission.']
    : []

  return join([
    ...revisionNotice,
    fmt`🇫🇷 ${F.b(draft.fr.title)}`,
    F.blockquote(formatted(telegramMarkdown(draft.fr.summary))),
    '',
    fmt`🇬🇧 ${F.b(draft.en.title)}`,
    F.blockquote(formatted(telegramMarkdown(draft.en.summary))),
    '',
    F.b(formatLabels[draft.format]),
    `🏷️ ${topics.join(' · ')}`,
    ...(draft.newTags ?? []).map(
      (tag) =>
        fmt`${F.b(`➕ ${tag.fr.name} / ${tag.en.name}`)} — ${tag.category}`
    ),
    fmt`🔎 Source : ${F.b(source.slice(0, 200))}`,
    ...creditLine,
    ...missingMediaNotice,
  ])
}

// One plain-text message per tag stays below Telegram's 4096-character limit,
// even with both locales, all aliases and SEO. Reply tracking remains revision-bound.
/** Présente les détails complets d’un nouveau tag afin que l’approbation porte sur son contenu exact. */
export function tagProposalText(tag: TagProposal): string {
  return [
    `➕ ${tag.fr.name} / ${tag.en.name}`,
    `Catégorie : ${tag.category}`,
    ...(['fr', 'en'] as const).flatMap((locale) => [
      '',
      locale === 'fr' ? '🇫🇷 Français' : '🇬🇧 English',
      tag[locale].description,
      `Slug : ${tag[locale].uid}`,
      `Alias : ${tag[locale].aliases.join(' · ') || '—'}`,
      `Titre SEO : ${tag[locale].seoTitle}`,
      `Description SEO : ${tag[locale].seoDescription}`,
    ]),
    '',
    `Tags associés : ${tag.relatedUids.join(' · ') || '—'}`,
    'Réponds avec tes corrections pour modifier ou remplacer ce tag.',
  ].join('\n')
}

/** Présente les correspondances détectées, en conservant uniquement les liens affichables. */
export function duplicateMessage(item: Item): MessagePayload {
  const matches = (item.state.duplicateMatches ?? []).map((match) => {
    if (typeof match === 'string') {
      return `• ${match}`
    }

    if (match.url && /^https:\/\//i.test(match.url)) {
      return fmt`• ${F.a(match.title, match.url)}`
    }

    return `• ${match.title}`
  })
  return join(
    [
      fmt`🔎 ${F.b('Ce lien a déjà été repéré !')}`,
      join(matches),
      'Tu peux consulter la sélection existante ou continuer pour préparer une nouvelle proposition. Rien ne sera publié sans ta confirmation.',
    ],
    '\n\n'
  )
}

const publicationRows = [
  ['prepare', 'Préparation de ta sélection'],
  ['image', 'Import de l’image'],
  ['icon', 'Import de l’icône du site'],
  ['create-fr', 'Création de la fiche FR 🇫🇷'],
  ['create-en', 'Création de la fiche EN 🇬🇧'],
  ['content', 'Enregistrement des textes, médias et traductions'],
  ['publish', 'Publication dans Prismic'],
  ['verify', 'Vérification des deux versions'],
] as const
/** Compose la progression de publication en conservant les étapes déjà acquises et la distinction entre acceptation et confirmation. */
export function publicationChecklist(
  item: Item,
  stage: PublicationStage,
  previousDone: string[] = [],
  previousStage?: PublicationStage,
  detail?: string
) {
  const activeStage = stage === 'paused' ? previousStage : stage
  const current = publicationChecklistStep(
    activeStage,
    Boolean(item.state.media?.image)
  )

  const currentIndex = publicationRows.findIndex(([key]) => key === current)
  const done = new Set(previousDone)

  for (let i = 0; i < currentIndex; i++) {
    const key = publicationRows[i][0]

    // Verification can reconcile an uncertain publish without an acknowledgement.
    if (key !== 'publish' || publicationAccepted(item.state)) {
      done.add(key)
    }
  }

  if (publicationAccepted(item.state)) {
    done.add('publish')
  }

  const lines = publicationRows
    .filter(
      ([key]) =>
        (key !== 'image' || item.state.media?.image) &&
        (key !== 'icon' || item.state.media?.icon)
    )
    .map(([key, label]) => {
      const publicationStepIcon = formatPublicationStepIcon(
        key,
        current,
        stage,
        done
      )

      return `${publicationStepIcon} ${label}`
    })
  const footer = publicationFooter(stage, activeStage)

  return {
    text: [
      stage === 'paused'
        ? '⏸ Publication en pause'
        : '🚀 Publication en cours…',
      lines.join('\n'),
      [footer, detail].filter(Boolean).join('\n'),
    ]
      .filter(Boolean)
      .join('\n\n'),
    done: [...done],
    stage: activeStage,
  }
}

/** Choisit le titre selon la priorité annulation, pause, préparation. */
function formatAnalysisHeading(paused: boolean, cancelled: boolean) {
  if (cancelled) {
    return '🗑 Analyse annulée'
  } else if (paused) {
    return '⏸ Analyse en pause'
  }

  return '🔎 Je prépare ta sélection…'
}

/** Indique le résultat ou la progression d’une étape d’analyse. */
function formatAnalysisStepIcon(
  stepIndex: number,
  currentIndex: number,
  hasMediaFailures: boolean,
  paused: boolean,
  cancelled: boolean
) {
  if (stepIndex < currentIndex) {
    if (analysisStages[stepIndex] === 'media' && hasMediaFailures) {
      return '⚠️'
    }

    return '✅'
  } else if (stepIndex === currentIndex) {
    if (paused) {
      return '⚠️'
    } else if (cancelled) {
      return '▫️'
    }

    return '⏳'
  }

  return '▫️'
}

/** Regroupe les étapes techniques dans les lignes du suivi de publication. */
function publicationChecklistStep(
  activeStage: PublicationStage | undefined,
  hasImage: boolean
) {
  if (activeStage === 'write-fr' || activeStage === 'write-en') {
    return 'content'
  } else if (activeStage === 'check') {
    return 'publish'
  } else if (activeStage === 'media') {
    if (hasImage) {
      return 'image'
    }

    return 'icon'
  }

  return activeStage
}

/** Distingue les étapes acquises, actives, en pause et à venir. */
function formatPublicationStepIcon(
  step: string,
  currentStep: string | undefined,
  stage: PublicationStage,
  completedSteps: ReadonlySet<string>
) {
  if (completedSteps.has(step)) {
    return '✅'
  } else if (step === currentStep) {
    if (stage === 'paused') {
      return '⚠️'
    }

    return '⏳'
  }

  return '▫️'
}

/** Explique une pause ou l’attente de visibilité dans Prismic. */
function publicationFooter(
  stage: PublicationStage,
  activeStage: PublicationStage | undefined
) {
  if (stage === 'paused') {
    return 'Le détail du blocage est envoyé dans un nouveau message ci-dessous.'
  } else if (activeStage === 'verify') {
    return 'Prismic finalise la mise en ligne…'
  }

  return undefined
}

/** Compose la note de révision uniquement après la première proposition. */
function formatRevisionNotice(
  revision: number,
  revisionNote: string | undefined
) {
  if (revision > 1) {
    return [
      F.i(
        `Version ${revision} — ${revisionNote ?? 'Proposition prête à relire.'}`
      ),
      '',
    ]
  }

  return []
}
