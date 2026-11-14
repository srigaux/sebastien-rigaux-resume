import { expect, it } from 'vitest'

import { canonicalFor, linksIn, normalizeUrl } from '@/domain/urls'

it.each([
  'UTM_Source',
  'gclid',
  'gbraid',
  'wbraid',
  'gad_source',
  '_hsenc',
  '_hsmi',
  'hsCtaTracking',
  'hsa_cam',
  'mc_eid',
  'mkt_tok',
  'aff_id',
  'cjevent',
  'irclickid',
  'awc',
  'ttclid',
  'msclkid',
  'mtm_campaign',
])(
  'retire %s dès la réception et conserve les paramètres fonctionnels',
  (key) => {
    expect(
      linksIn(`https://example.com/post?${key}=tracking&page=2&lang=fr`)
    ).toStrictEqual(['https://example.com/post?lang=fr&page=2'])
  }
)
it('déduplique les variantes suivies et conserve les paramètres ambigus', () => {
  expect(
    linksIn('https://example.com/a?utm_source=a https://example.com/a?fbclid=b')
  ).toStrictEqual(['https://example.com/a'])
  expect(
    normalizeUrl('https://example.com/a?id=1&ref=chapter&source=code')
  ).toBe('https://example.com/a?id=1&ref=chapter&source=code')
})
it('résout une canonique relative et nettoie aussi la destination finale', () => {
  expect(
    canonicalFor('https://example.com/amp/post?utm_source=a', '/post')
  ).toBe('https://example.com/post')
  expect(canonicalFor('https://example.com/post?gclid=a', undefined)).toBe(
    'https://example.com/post'
  )
  expect(canonicalFor('https://example.com/post?page=2', '/post')).toBe(
    'https://example.com/post'
  )
  expect(
    canonicalFor('https://example.com/post', 'https://other.example/post')
  ).toBe('https://other.example/post')
})

it.each([
  'javascript:alert(1)',
  'http://localhost/a',
  'https://user:password@example.com/a',
  'http://[::1]/',
])('ignore une canonique inadmissible : %s', (hint) => {
  expect(canonicalFor('https://example.com/post?utm_source=x', hint)).toBe(
    'https://example.com/post'
  )
})
