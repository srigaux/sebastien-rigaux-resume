import { FormattedString as F } from '@grammyjs/parse-mode'
import { cats, draft, fixture } from '@test/fixtures'
import { expect, it } from 'vitest'

import { formats } from '@/domain/editorial'
import {
  analysisText,
  duplicateMessage,
  proposalMessage,
  publicationChecklist,
  telegramMarkdown,
} from '@/telegram/presenters/format'
import {
  formatKeyboard,
  keyboard,
  sourceKeyboard,
} from '@/telegram/presenters/keyboards'
import { caption, chunks } from '@/telegram/presenters/message'

it('keeps a source chooser and ranks all sources without attributing one', () => {
  const item = fixture()
  const catalog = {
    ...cats,
    sources: [
      ...cats.sources,
      { id: 'src-css', uid: 'css-weekly', name: 'CSS Weekly' },
      { id: 'src-react', uid: 'react-status', name: 'React Status' },
    ],
  }
  item.state.sourceUid = null
  item.state.draft!.sourceRanking = [
    { uid: 'javascript-weekly', probability: 0.2 },
    { uid: 'css-weekly', probability: 0.8 },
    { uid: 'react-status', probability: 0.1 },
  ]
  expect(
    keyboard(item, catalog).inline_keyboard.map((row) =>
      row.map((button) => button.text)
    )
  ).toStrictEqual([
    ['🔎 Choisir la source', '🗒️ Article'],
    ['✍️ Corriger'],
    ['🗑 Annuler', '🚀 Publier'],
  ])
  expect(
    sourceKeyboard(item, catalog)
      .inline_keyboard.flat()
      .map((b) => b.text)
  ).toStrictEqual([
    '⚛️ React Status',
    '🟨 JavaScript Weekly',
    '🎨 CSS Weekly',
    '✓ Aucun',
  ])
  expect(item.state.sourceUid).toBeNull()
  item.state.sourceUid = 'css-weekly'
  expect(sourceKeyboard(item, catalog).inline_keyboard[2][0]).toMatchObject({
    text: '🎨 ✓ CSS Weekly',
    callback_data: `${item.id}:1:source:src-css`,
  })
  expect(keyboard(item, catalog).inline_keyboard[0][0].text).toBe(
    '🎨 CSS Weekly'
  )
  delete item.state.draft!.sourceRanking
  expect(
    sourceKeyboard(item, catalog)
      .inline_keyboard.flat()
      .map((b) => b.text)
  ).toStrictEqual([
    '🟨 JavaScript Weekly',
    '🎨 ✓ CSS Weekly',
    '⚛️ React Status',
    'Aucun',
  ])
})
it('affiche les médias terminés, la fiche FR en cours et les étapes suivantes en attente', () => {
  const item = fixture()
  const media = {
    key: 'preview',
    url: 'https://example.com/image.png',
    filename: 'image.png',
    mime: 'image/png',
    size: 3,
  }
  item.state.media = {
    image: media,
    icon: { ...media, key: 'icon' },
    failures: [],
  }
  const checklist = publicationChecklist(item, 'create-fr')
  expect(checklist.text).toContain('▫️ Import de l’image')
  expect(checklist.text).toContain('▫️ Import de l’icône du site')
  expect(checklist.text).toContain('⏳ Création de la fiche FR 🇫🇷')
  expect(checklist.text).toContain('▫️ Création de la fiche EN 🇬🇧')
  expect(checklist.text).toContain('▫️ Publication dans Prismic')
  const paused = publicationChecklist(
    item,
    'paused',
    checklist.done,
    checklist.stage
  )
  expect(paused.text).toContain('▫️ Import de l’image')
  expect(paused.text).toContain('⚠️ Création de la fiche FR')
  expect(paused.text).toContain('nouveau message ci-dessous')
})
it('omet les médias absents et ne coche pas une demande de publication encore incertaine', () => {
  const item = fixture()
  const pending = publicationChecklist(
    item,
    'verify',
    [],
    undefined,
    '⏱ 30 s écoulées.'
  )
  expect(pending.text).not.toContain('Import de l’')
  expect(pending.text).toContain('▫️ Enregistrement des textes')
  expect(pending.text).toContain('▫️ Publication dans Prismic')
  expect(pending.text).toContain('⏳ Vérification des deux versions')
  expect(pending.text).toContain('30 s')
  item.state.publication = { value: 'accepted', request: 'accepted' }
  expect(publicationChecklist(item, 'verify').text).toContain(
    '✅ Publication dans Prismic'
  )
})
it('orders all formats with the likeliest at the bottom and Other last', () => {
  const item = fixture()
  item.state.draft!.format = 'Release'
  item.state.draft!.formatRanking = [
    { format: 'Release', probability: 0.9 },
    { format: 'Article', probability: 0.8 },
    { format: 'Other', probability: 1 },
  ]
  const buttons = formatKeyboard(item).inline_keyboard.flat()
  expect(buttons).toHaveLength(7)
  expect(buttons.slice(-3).map((b) => b.text)).toStrictEqual([
    '🗒️ Article',
    '✓ 🚀 Release',
    '🧩 Autre',
  ])
  expect(buttons.at(-2)).toMatchObject({
    callback_data: `${item.id}:1:format:Release`,
  })
  delete item.state.draft!.formatRanking
  expect(formatKeyboard(item).inline_keyboard.flat()).toHaveLength(7)
})

it('preserves paragraphs, UTF-16 offsets, quotations, links and literal catalog labels', () => {
  const item = fixture()
  item.state.sourceUid = 'javascript-weekly'
  item.state.draft!.fr.summary =
    '**🚀 React** avec *CSS* et `a < b`.\n\n[exemple](https://example.com/?a=1&b=2).'
  item.state.draft!.credit = 'Jane <Doe> & co'
  const payload = proposalMessage(item, cats)
  expect(payload.text).toContain(`🇫🇷 ${draft.fr.title}`)
  expect(payload.text).toContain('🚀 React avec CSS et a < b.\n\nexemple.')
  expect(payload.text).toContain('✍️ Crédit : Jane <Doe> & co')
  expect(payload.text).not.toContain(draft.fr.imageAlt)
  expect(payload.text).not.toContain('Version 1')
  expect(payload.entities).toContainEqual({
    type: 'bold',
    offset: payload.text.indexOf('🚀 React'),
    length: '🚀 React'.length,
  })
  expect(payload.entities).toContainEqual({
    type: 'text_link',
    offset: payload.text.indexOf('exemple'),
    length: 7,
    url: 'https://example.com/?a=1&b=2',
  })
  expect(
    payload.entities.filter((entity) => entity.type === 'blockquote')
  ).toHaveLength(2)
  expect(
    proposalMessage(item, {
      ...cats,
      sources: [{ ...cats.sources[0], name: '<script>& source' }],
    }).text
  ).toContain('<script>& source')
  item.state.draft!.credit = null
  expect(proposalMessage(item, cats).text).not.toContain('✍️ Crédit')
  expect(JSON.parse(JSON.stringify(payload))).toStrictEqual(payload)
})
it('keeps untrusted HTML literal and prevents inline code overlapping other inline styles', () => {
  expect(
    telegramMarkdown('<b>text</b> & [bad](javascript:alert(1))').entities
  ).toHaveLength(0)
  expect(telegramMarkdown('[bad](http://example.com)').entities).toHaveLength(0)
  const payload = telegramMarkdown('**bold `code` text**')
  expect(payload).toStrictEqual({
    text: 'bold code text',
    entities: [
      { type: 'bold', offset: 0, length: 5 },
      { type: 'code', offset: 5, length: 4 },
      { type: 'bold', offset: 9, length: 5 },
    ],
  })
})
it('shows revision notes, all resource formats, duplicate links and progress', () => {
  const item = fixture()
  item.state.revision = 2
  item.state.revisionNote = 'Titres raccourcis.'
  expect(proposalMessage(item, cats).text).toMatch(
    /Version 2 — Titres raccourcis\./
  )

  for (const format of formats) {
    item.state.draft!.format = format
    const payload = proposalMessage(item, cats)
    expect(
      payload.entities.some(
        (entity) =>
          entity.type === 'bold' && entity.offset < payload.text.indexOf('🏷️')
      )
    ).toBe(true)
  }

  item.state.duplicateMatches = [
    {
      title: 'React <Core> & TypeScript',
      url: 'https://example.com/selection',
    },
  ]
  const payload = duplicateMessage(item)
  expect(payload.text).toContain('React <Core> & TypeScript')
  expect(payload.entities).toContainEqual({
    type: 'text_link',
    offset: payload.text.indexOf('React'),
    length: 25,
    url: 'https://example.com/selection',
  })
  expect(analysisText(item, 'tags')).toContain(
    'Étape : Recherche et résolution des tags'
  )
})
it('splits long messages without losing text, entities or surrogate pairs, including captions', () => {
  const original = F.b('🚀'.repeat(2100))
  const parts = chunks(original, 3501)
  expect(parts.map((part) => part.text).join('')).toBe(original.text)

  for (const part of parts) {
    expect(part.text.length).toBeLessThanOrEqual(3501)
    expect([...part.text].every((character) => character === '🚀')).toBe(true)
    expect(part.entities).toStrictEqual([
      { type: 'bold', offset: 0, length: part.text.length },
    ])
  }

  expect(caption(F.a('🚀 exemple', 'https://example.com'))).toStrictEqual({
    caption: '🚀 exemple',
    caption_entities: [
      { type: 'text_link', offset: 0, length: 10, url: 'https://example.com' },
    ],
  })
})

it('ne confirme les étapes de publication que sur des checkpoints enregistrés', () => {
  const item = fixture()
  item.state.publishedIds = ['fr', 'en']
  const text = publicationChecklist(item, 'publish').text
  expect(text).toContain('✅ Création de la fiche FR')
  expect(text).toContain('✅ Enregistrement des textes')
  expect(text).not.toContain('✅ Publication dans Prismic')
})

it('affiche la destination retenue dans la proposition à valider', () => {
  const item = fixture()
  item.state.url = 'https://other.example/canonical?lang=fr'
  expect(proposalMessage(item, cats).text).toContain(
    '🔗 https://other.example/canonical?lang=fr'
  )
})
