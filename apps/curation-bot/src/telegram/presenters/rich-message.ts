import type {
  InputRichBlock,
  InputRichMessage,
  MessageEntity,
  RichText,
} from 'grammy/types'

import type { Catalog, Item } from '@/domain/model'
import type { TagProposal } from '@/domain/tags'

import { formatLabels, telegramMarkdown } from './format'
import { linkHeading } from './labels'
import type { MessagePayload } from './message'

/** Convertit les entités éditoriales en arbre riche, sans interpréter le contenu comme du HTML. */
export function richText(payload: MessagePayload): RichText {
  const boundaries = [
    ...new Set([
      0,
      payload.text.length,
      ...payload.entities.flatMap((entity) => [
        entity.offset,
        entity.offset + entity.length,
      ]),
    ]),
  ].sort((a, b) => a - b)
  return boundaries.slice(0, -1).map((start, index) => {
    const end = boundaries[index + 1]
    const styles = payload.entities.filter(
      (entity) => entity.offset <= start && entity.offset + entity.length >= end
    )
    return styles.reduceRight<RichText>(
      applyInlineStyle,
      payload.text.slice(start, end)
    )
  })
}

/** Applique uniquement les styles produits par le parsing éditorial restreint. */
function applyInlineStyle(text: RichText, entity: MessageEntity): RichText {
  if (
    entity.type === 'bold' ||
    entity.type === 'italic' ||
    entity.type === 'strikethrough' ||
    entity.type === 'code'
  ) {
    return { type: entity.type, text }
  }

  if (entity.type === 'text_link') {
    return { type: 'url', text, url: entity.url }
  }

  return text
}

/** Conserve chaque paragraphe du résumé ainsi que son Markdown éditorial autorisé. */
function summaryBlocks(summary: string): InputRichBlock[] {
  return summary
    .trim()
    .split(/\n[ \t]*\n+/)
    .map((paragraph) => ({
      type: 'paragraph',
      text: richText(telegramMarkdown(paragraph)),
    }))
}

/** Présente une proposition bilingue avec titres natifs et métadonnées séparées, sans masquer les textes à approuver. */
export function richProposal(
  item: Item,
  cats: Catalog,
  instruction?: string
): InputRichMessage {
  const state = item.state
  const draft = state.draft!
  const blocks: InputRichBlock[] = [
    { type: 'heading', size: 2, text: linkHeading(item) },
    {
      type: 'paragraph',
      text: { type: 'url', text: state.url, url: state.url },
    },
    {
      type: 'footer',
      text: `Version ${state.revision} — ${state.revisionNote ?? 'Proposition prête à relire.'}`,
    },
  ]

  for (const locale of ['fr', 'en'] as const) {
    const translation: InputRichBlock[] = [
      {
        type: 'heading',
        size: 3,
        text: `${locale === 'fr' ? '🇫🇷' : '🇬🇧'} ${draft[locale].title}`,
      },
      ...summaryBlocks(draft[locale].summary),
    ]
    blocks.push({ type: 'divider' }, ...translationSection(locale, translation))
  }

  const source =
    cats.sources.find((entry) => entry.uid === state.sourceUid)?.name ??
    state.sourceUid ??
    'Aucune'
  const topics = draft.topics.map(
    (uid) => cats.topics.find((entry) => entry.uid === uid)?.name ?? uid
  )
  blocks.push(
    { type: 'divider' },
    {
      type: 'paragraph',
      text: { type: 'bold', text: formatLabels[draft.format] },
    },
    { type: 'paragraph', text: `🏷️ ${topics.join(' · ') || 'Aucun tag'}` },
    ...(draft.newTags ?? []).map((tag): InputRichBlock => ({
      type: 'paragraph',
      text: `➕ ${tag.fr.name} / ${tag.en.name} — ${tag.category}`,
    })),
    { type: 'paragraph', text: `🔎 Source : ${source}` }
  )

  if (draft.credit?.trim()) {
    blocks.push({
      type: 'paragraph',
      text: `✍️ Crédit : ${draft.credit.trim()}`,
    })
  }

  if (state.media?.failures.length) {
    blocks.push({
      type: 'paragraph',
      text: {
        type: 'bold',
        text: '⚠️ Un média est indisponible. Réessaie ou confirme son omission.',
      },
    })
  }

  blocks.push({
    type: 'footer',
    text:
      instruction ??
      'Vérifie les deux versions et les nouveaux tags avant de publier.',
  })
  return { blocks, skip_entity_detection: true }
}

/** Garde les descriptions des tags visibles et regroupe leurs champs techniques dans des sections dépliables. */
export function richTagProposal(tag: TagProposal): InputRichMessage {
  const blocks: InputRichBlock[] = [
    { type: 'heading', size: 3, text: `➕ ${tag.fr.name} / ${tag.en.name}` },
    { type: 'paragraph', text: `Catégorie : ${tag.category}` },
  ]

  for (const locale of ['fr', 'en'] as const) {
    const copy = tag[locale]
    const translation: InputRichBlock[] = [
      {
        type: 'heading',
        size: 4,
        text: locale === 'fr' ? '🇫🇷 Français' : '🇬🇧 English',
      },
      { type: 'paragraph', text: copy.description },
      {
        type: 'details',
        summary: 'Slug, alias et SEO',
        blocks: [
          {
            type: 'paragraph',
            text: ['Slug : ', { type: 'code', text: copy.uid }],
          },
          {
            type: 'paragraph',
            text: `Alias : ${copy.aliases.join(' · ') || '—'}`,
          },
          { type: 'paragraph', text: `Titre SEO : ${copy.seoTitle}` },
          {
            type: 'paragraph',
            text: `Description SEO : ${copy.seoDescription}`,
          },
        ],
      },
    ]
    blocks.push(...translationSection(locale, translation))
  }

  blocks.push(
    {
      type: 'paragraph',
      text: `Tags associés : ${tag.relatedUids.join(' · ') || '—'}`,
    },
    {
      type: 'footer',
      text: 'Pour corriger ce tag, utilise « Corriger » sur la proposition du lien et indique son nom. Déplie les champs SEO avant validation.',
    }
  )
  return { blocks, skip_entity_detection: true }
}

/** Replie uniquement la traduction anglaise ; le contenu français reste directement visible. */
function translationSection(
  locale: 'fr' | 'en',
  blocks: InputRichBlock[]
): InputRichBlock[] {
  if (locale === 'en') {
    return [{ type: 'details', summary: '🇬🇧 Traduction anglaise', blocks }]
  }

  return blocks
}
