import { cats, fixture } from '@test/fixtures'
import { expect, it } from 'vitest'

import { telegramMarkdown } from '@/telegram/presenters/format'
import {
  richProposal,
  richTagProposal,
  richText,
} from '@/telegram/presenters/rich-message'

it('conserve emojis, styles imbriqués, liens et code sans interpréter le HTML', () => {
  expect(
    richText(
      telegramMarkdown(
        '🚀 **fort *italique*** et `a < b` [lien](https://example.com/?a=1&b=2)'
      )
    )
  ).toStrictEqual([
    '🚀 ',
    { type: 'bold', text: 'fort ' },
    { type: 'bold', text: { type: 'italic', text: 'italique' } },
    ' et ',
    { type: 'code', text: 'a < b' },
    ' ',
    { type: 'url', text: 'lien', url: 'https://example.com/?a=1&b=2' },
  ])
  expect(richText(telegramMarkdown('<details>texte</details>'))).toStrictEqual([
    '<details>texte</details>',
  ])
  expect(richText(telegramMarkdown('**avant `code` après**'))).toStrictEqual([
    { type: 'bold', text: 'avant ' },
    { type: 'code', text: 'code' },
    { type: 'bold', text: ' après' },
  ])
})

it('replie l’anglais et conserve les paragraphes français et la destination canonique', () => {
  const item = fixture()
  item.state.url = 'https://example.com/canonical?lang=fr'
  item.state.draft!.fr.summary = 'Premier paragraphe.\n\nDeuxième paragraphe.'
  const rich = richProposal(item, cats)
  expect(rich.blocks).toContainEqual({
    type: 'paragraph',
    text: { type: 'url', text: item.state.url, url: item.state.url },
  })
  expect(rich.blocks).toContainEqual({
    type: 'paragraph',
    text: ['Premier paragraphe.'],
  })
  expect(rich.blocks).toContainEqual({
    type: 'paragraph',
    text: ['Deuxième paragraphe.'],
  })
  expect(rich.blocks!.filter((block) => block.type === 'heading')).toHaveLength(
    2
  )
  expect(rich.blocks).toContainEqual(
    expect.objectContaining({
      type: 'details',
      summary: '🇬🇧 Traduction anglaise',
      blocks: expect.arrayContaining([
        expect.objectContaining({
          type: 'heading',
          text: expect.stringContaining('🇬🇧'),
        }),
      ]),
    })
  )
  expect(JSON.parse(JSON.stringify(rich))).toStrictEqual(rich)
})

it('garde les avertissements visibles et les menus dans le pied de la proposition', () => {
  const item = fixture()
  item.state.sourceUid = 'javascript-weekly'
  item.state.draft!.credit = '<b>Auteur</b>'
  item.state.media = {
    failures: [
      {
        kind: 'image',
        url: 'https://example.com/image',
        reason: 'indisponible',
      },
    ],
  }
  const rich = richProposal(item, cats, 'Choisis une source.')
  expect(rich.blocks).toContainEqual({
    type: 'paragraph',
    text: '✍️ Crédit : <b>Auteur</b>',
  })
  expect(rich.blocks).toContainEqual({
    type: 'paragraph',
    text: {
      type: 'bold',
      text: '⚠️ Un média est indisponible. Réessaie ou confirme son omission.',
    },
  })
  expect(rich.blocks!.at(-1)).toStrictEqual({
    type: 'footer',
    text: 'Choisis une source.',
  })
})

it('déplie tous les champs SEO des tags sans masquer les descriptions à approuver', () => {
  const copy = {
    name: 'React',
    uid: 'react',
    description: 'Bibliothèque <UI>',
    aliases: ['React.js'],
    seoTitle: 'React SEO',
    seoDescription: 'Description SEO',
  }
  const rich = richTagProposal({
    category: 'concept-technique',
    fr: copy,
    en: copy,
    relatedUids: ['javascript'],
  })
  expect(rich.blocks!.filter((block) => block.type === 'details')).toHaveLength(
    2
  )
  expect(
    rich.blocks!.filter(
      (block) => block.type === 'paragraph' && block.text === copy.description
    )
  ).toHaveLength(1)

  const allBlocks = rich.blocks!.flatMap((block) =>
    block.type === 'details' && block.summary === '🇬🇧 Traduction anglaise'
      ? block.blocks
      : [block]
  )
  const details = allBlocks.filter((block) => block.type === 'details')

  for (const block of details) {
    expect(block.is_open).toBeUndefined()
    expect(block.blocks).toContainEqual({
      type: 'paragraph',
      text: `Titre SEO : ${copy.seoTitle}`,
    })
    expect(block.blocks).toContainEqual({
      type: 'paragraph',
      text: ['Slug : ', { type: 'code', text: copy.uid }],
    })
  }

  expect(JSON.stringify(rich)).toContain('javascript')
})
