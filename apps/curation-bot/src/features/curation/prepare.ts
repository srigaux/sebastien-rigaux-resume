import { assertDraft } from '@/domain/editorial'
import { type Catalog, type Item } from '@/domain/model'
import { explicitSource } from '@/domain/sources'
import { canonicalFor, normalizeUrl } from '@/domain/urls'
import { moveCuration } from '@/features/curation/machine'
import { publishSelection } from '@/features/publication/publish'
import { checkpoint } from '@/features/shared/checkpoint'
import { type Steps, stepConfig } from '@/features/shared/execution'

import { type AnalysisStage, type CurationServices } from './ports'

/** Vérifie un lien non encore contrôlé et suspend la préparation si un doublon doit être confirmé par l’utilisateur. */
export async function duplicates(
  services: CurationServices,
  step: Steps,
  name: string,
  item: Item,
  url: string
): Promise<boolean> {
  if (item.state.checked?.includes(normalizeUrl(url))) {
    return false
  }

  const found = await services.retry(step, name, async () => [
    ...(await services.duplicates(item, url)),
  ])
  item.state.checked = [...(item.state.checked ?? []), normalizeUrl(url)]

  if (found.length) {
    item.state.duplicateMatches = found
    moveCuration(item, 'DUPLICATE')
    services.log('item.duplicate', {
      itemId: item.id,
      matchCount: found.length,
      status: item.status,
    })
    return true
  }

  return false
}

/** Prépare la sélection depuis ses checkpoints, puis publie uniquement la révision explicitement approuvée. */
export async function advance(
  services: CurationServices,
  step: Steps,
  prefix: string,
  item: Item,
  cats: Catalog
): Promise<void> {
  const s = item.state

  if (
    item.status === 'done' ||
    item.status === 'cancelled' ||
    item.status === 'choose' ||
    item.status === 'error' ||
    item.status === 'duplicate' ||
    item.status === 'publication_pending' ||
    item.status === 'waiting_publish_slot' ||
    s.reviewMenu === 'formats' ||
    s.reviewMenu === 'sources' ||
    s.reviewMenu === 'images'
  ) {
    return
  }

  if (s.choices?.length) {
    moveCuration(item, 'CHOOSE')
    return
  }

  const progress = async (stage: AnalysisStage) => {
    if (s.draft && !s.needsRevision) {
      return
    }

    await step.do(`${prefix}-analysis-${stage}`, stepConfig, async () => {
      await services.analysisNotice(item, stage)
      return true
    })
  }

  if (!s.extractionKey) {
    await progress('duplicates')

    if (
      await duplicates(
        services,
        step,
        `${prefix}-duplicates-original`,
        item,
        s.url
      )
    ) {
      return
    }

    await progress('extract')
    const extraction = await services.scrape(step, `${prefix}-scrape`, s.url)
    const key = `extractions/${item.id}.json`
    await step.do(`${prefix}-store-extraction`, stepConfig, async () => {
      await services.storeExtraction(key, extraction)
      return true
    })
    s.extractionKey = key
    // La destination canonique est affichée dans la proposition avant validation.
    s.url = canonicalFor(extraction.url, extraction.metadata.canonicalUrl)
    await checkpoint(services, step, `${prefix}-checkpoint-extraction`, item)
  }

  await progress('canonical')

  if (
    await duplicates(
      services,
      step,
      `${prefix}-duplicates-resolved`,
      item,
      s.url
    )
  ) {
    return
  }

  const extraction = await step.do(
    `${prefix}-load-extraction`,
    stepConfig,
    () => services.loadExtraction(item)
  )

  if (s.sourceUid === undefined) {
    s.sourceUid = explicitSource(s.note, cats) ?? null
  }

  const selectedExtraction = s.imageChoice
    ? { ...extraction, imageUrls: [s.imageChoice] }
    : extraction

  if (!s.media || s.imagePending) {
    await progress('media')
    s.media = await services.collectMedia(
      step,
      `${item.id}/${prefix}`,
      selectedExtraction,
      s.imagePending ? { ...s.media!, image: undefined } : undefined
    )
    s.imagePending = false
    await checkpoint(services, step, `${prefix}-checkpoint-media`, item)
  }

  if (!s.draft || s.needsRevision) {
    await progress('generate')
    delete s.sourceEditMessageId
    const previous = s.draft
    let editorial = s.editorial

    if (editorial?.revision !== s.revision) {
      editorial = undefined
    }

    if (!editorial) {
      const generated = await services.retry(step, `${prefix}-write-copy`, () =>
        services.generate(item, extraction, cats)
      )
      editorial = { ...generated, revision: s.revision }
      s.editorial = editorial
      await checkpoint(services, step, `${prefix}-checkpoint-copy`, item)
    }

    await progress('tags')
    const tags = await services.retry(step, `${prefix}-resolve-tags`, () =>
      services.resolveTags(item, editorial.concepts, cats, {
        title: editorial.draft.en.title,
        summary: editorial.draft.en.summary,
        source: extraction.markdown,
      })
    )
    s.draft = assertDraft({ ...editorial.draft, ...tags }, cats)
    delete s.editorial

    if (previous) {
      s.revisionNote = s.draft.revisionNote ?? undefined
    }

    s.needsRevision = false
    await checkpoint(services, step, `${prefix}-checkpoint-draft`, item)
  }

  if (s.approvedRevision === s.revision) {
    await publishSelection(services, step, prefix, item, cats)
    return
  }

  moveCuration(item, 'PREPARED')
}
