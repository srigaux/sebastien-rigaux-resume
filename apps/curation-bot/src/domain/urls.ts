import slugify from 'slugify'

/** Valide une adresse HTTP(S) sans identifiants intégrés ; lève une erreur pour une adresse inadmissible. */
export function webUrl(value: string): string {
  const url = new URL(value)

  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error('URL HTTP(S) attendue.')
  }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()

  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.includes(':') ||
    /^\d+(?:\.\d+)*$/.test(host)
  ) {
    throw new Error('Utilisez un nom de domaine public.')
  }

  return url.href
}

/** Retire fragments et paramètres de suivi connus pour comparer les liens sans modifier leur contenu éditorial. */
export function normalizeUrl(value: string): string {
  const url = new URL(webUrl(value))
  url.hash = ''

  for (const key of [...url.searchParams.keys()]) {
    if (
      /^(utm_|gad_|hsa_|mtm_|pk_)|^(fbclid|gclid|dclid|gbraid|wbraid|msclkid|ttclid|twclid|li_fat_id|srsltid|yclid|igshid|_ga|_gl|_hsenc|hsenc|_hsmi|hsctatracking|__hstc|__hssc|__hsfp|mc_cid|mc_eid|mkt_tok|vero_id|vero_conv|oly_anon_id|oly_enc_id|rb_clickid|irclickid|irgwc|awc|cjevent|affiliate_id|aff_id|affid|afftrack)$/i.test(
        key
      )
    ) {
      url.searchParams.delete(key)
    }
  }

  url.searchParams.sort()
  return url.href
}

/** Privilégie la canonique HTTP(S) déclarée, même inter-domaine ; revient au lien résolu si elle est invalide. */
export function canonicalFor(resolved: string, hint: unknown): string {
  const clean = normalizeUrl(resolved)

  try {
    if (typeof hint !== 'string' || !hint.trim()) {
      return clean
    }

    return normalizeUrl(new URL(hint, clean).href)
  } catch {
    return clean
  }
}

/** Calcule la date civile de sélection dans le fuseau Europe/Brussels, indépendamment du fuseau du Worker. */
export function dateInBrussels(now = new Date()): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Brussels',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  )
  return `${p.year}-${p.month}-${p.day}`
}

/** Construit un identifiant éditorial normalisé selon la langue du titre. */
export function slug(title: string, locale: 'fr' | 'en' = 'fr'): string {
  return slugify(title, { lower: true, strict: true, trim: true, locale })
}

/** Extrait et déduplique les liens HTTP(S) d’un message en retirant la ponctuation de phrase adjacente. */
export function linksIn(text: string): string[] {
  const found = [...text.matchAll(/https?:\/\/[^\s<>]+/g)].map((match) => {
    let url = match[0].replace(/[.,;]+$/, '')

    while (
      url.endsWith(')') &&
      (url.match(/\)/g)?.length ?? 0) > (url.match(/\(/g)?.length ?? 0)
    ) {
      url = url.slice(0, -1)
    }

    return url
  })
  return [
    ...new Set(
      found.flatMap((value) => {
        try {
          return [normalizeUrl(value)]
        } catch {
          return []
        }
      })
    ),
  ]
}
