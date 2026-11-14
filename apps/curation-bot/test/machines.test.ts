import { cats, extraction, fixture } from '@test/fixtures'
import { expect, it } from 'vitest'

import { actionSchema } from '@/domain/events'
import { stateSchema } from '@/domain/state'
import {
  canAction,
  curationMachine,
  curationValue,
  decideAction,
  moveCuration,
} from '@/features/curation/machine'
import {
  decidePublication,
  initialPublication,
  nextPublication,
} from '@/features/publication/machine'
import { decideRecovery } from '@/features/recovery/machine'
import type { Session } from '@/features/recovery/model'

it('uses explicit nested review values and preserves pure decisions through JSON restoration', () => {
  const item = fixture()
  const original = structuredClone(item)
  const result = decideAction(item, cats, { kind: 'sources', revision: 1 })
  expect(item).toStrictEqual(original)
  expect(result.accepted).toBe(true)

  if (!result.accepted) {
    throw new Error('Expected source menu')
  }

  const restored = {
    ...result.item,
    state: stateSchema.parse(JSON.parse(JSON.stringify(result.item.state))),
  }
  const snapshot = curationMachine.resolveState({
    value: curationValue(restored),
    context: { item: restored },
  })
  expect(snapshot.value).toStrictEqual({ review: 'sources' })
  expect(
    decideAction(restored, cats, { kind: 'approve', revision: 1 })
  ).toStrictEqual({ accepted: false, reason: 'stale' })
  const source = decideAction(restored, cats, {
    kind: 'source',
    revision: 2,
    value: 'none',
  })
  expect(source.accepted && source.commands).toStrictEqual([
    { type: 'rememberSource', uid: null },
  ])
})
it('invalidates approvals on media edits and shares the keyboard decision', () => {
  const item = fixture()
  item.state.approvedRevision = 1
  const result = decideAction(
    item,
    cats,
    { kind: 'image', value: '0', revision: 1 },
    { extraction }
  )
  expect(result.accepted).toBe(true)

  if (!result.accepted) {
    throw new Error('Expected image edit')
  }

  expect(result.item.state.approvedRevision).toBeUndefined()
  expect(result.item.state.revision).toBe(2)
  expect(canAction(result.item, cats, { kind: 'approve', revision: 2 })).toBe(
    false
  )
  item.state.media!.failures = [
    { kind: 'image', url: extraction.imageUrls[0], reason: 'unavailable' },
  ]
  expect(canAction(item, cats, { kind: 'approve', revision: 1 })).toBe(false)
})
it('rejects malformed events and terminal transitions', () => {
  expect(actionSchema.safeParse({ kind: 'revise', revision: 1 }).success).toBe(
    false
  )
  expect(
    actionSchema.safeParse({ kind: 'format', revision: 1, value: 'invented' })
      .success
  ).toBe(false)
  const item = fixture()
  moveCuration(item, 'CANCELLED')
  expect(
    decideAction(item, cats, { kind: 'approve', revision: 1 }).accepted
  ).toBe(false)
  expect(() => moveCuration(item, 'PREPARED')).toThrow()
})
it.each(['done', 'cancelled'] as const)(
  'ne rouvre pas une fiche %s sur un échec tardif',
  (status) => {
    const item = fixture()
    item.status = status
    const before = structuredClone(item)
    const restored = curationMachine.resolveState({
      value: status,
      context: { item },
    })
    expect(restored.can({ type: 'FAILED' })).toBe(false)
    expect(restored.can({ type: 'CANCELLED' })).toBe(false)
    expect(() => moveCuration(item, 'FAILED')).toThrow()
    expect(item).toStrictEqual(before)
  }
)
it('never turns an uncertain publication into a new write without RETRY', () => {
  let snapshot = nextPublication(initialPublication(), { type: 'WAIT' })
  snapshot = nextPublication(snapshot, { type: 'START' })
  snapshot = nextPublication(snapshot, { type: 'UNKNOWN' })
  snapshot = JSON.parse(JSON.stringify(snapshot))
  expect(nextPublication(snapshot, { type: 'UNKNOWN' })).toStrictEqual(snapshot)
  expect(() => nextPublication(snapshot, { type: 'START' })).toThrow()
  expect(decidePublication(snapshot, { type: 'START' })).toStrictEqual({
    accepted: false,
    reason: 'uncertainWrite',
  })
  const confirmed = decidePublication(snapshot, { type: 'CONFIRM' })
  expect(confirmed.accepted && confirmed.commands).toStrictEqual([
    { type: 'releaseLock' },
  ])
  snapshot = nextPublication(snapshot, { type: 'ATTENTION' })
  expect(snapshot).toStrictEqual({ value: 'attention', request: 'unknown' })
  snapshot = nextPublication(snapshot, { type: 'RETRY' })
  snapshot = nextPublication(snapshot, { type: 'ACCEPT' })
  expect(nextPublication(snapshot, { type: 'CONFIRM' }).value).toBe('confirmed')
})
const session = (): Session => ({
  token: '12345678',
  itemId: 'u1',
  generation: 1,
  revision: 1,
  messageId: 1,
  readOk: true,
  candidates: [],
  mode: 'inspect',
  operation: {
    key: 'op',
    target: 'POST https://migration.prismic.io/documents',
    request: '{}',
    response: null,
    status: 'pending',
    updated_at: new Date(0).toISOString(),
  },
})
it('requires readable absence, a mature write and an explicit confirmation', () => {
  const s = session()
  expect(
    decideRecovery({ ...s, readOk: false }, { type: 'ABSENT', conflict: false })
      .accepted
  ).toBe(false)
  expect(decideRecovery(s, { type: 'RETRY' }).accepted).toBe(false)
  const absence = decideRecovery(s, { type: 'ABSENT', conflict: false })

  if (!absence.accepted) {
    throw new Error('Expected absence confirmation')
  }

  expect(
    decideRecovery(absence.snapshot, { type: 'CONFIRM', now: 119999 }).accepted
  ).toBe(false)
  const authorized = decideRecovery(absence.snapshot, {
    type: 'CONFIRM',
    now: 120000,
  })
  expect(authorized.accepted && authorized.commands).toStrictEqual([
    { type: 'reconcileOperation' },
  ])

  if (!authorized.accepted) {
    throw new Error('Expected authorization')
  }

  const applied = decideRecovery(authorized.snapshot, { type: 'APPLIED' })
  expect(applied.accepted && applied.snapshot.mode).toBe('done')

  if (!applied.accepted) {
    throw new Error('Expected application')
  }

  expect(decideRecovery(applied.snapshot, { type: 'RETRY' }).accepted).toBe(
    false
  )
})
