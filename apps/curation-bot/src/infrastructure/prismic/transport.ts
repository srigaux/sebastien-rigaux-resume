import type * as prismic from '@prismicio/client'

import { AmbiguousWrite, BotError, MediaRejected } from '@/domain/errors'
import { type Item } from '@/domain/model'
import { RemoteError, retryAfter } from '@/infrastructure/cloudflare/retry'
import { observe } from '@/infrastructure/observability/index'
import type { Store } from '@/infrastructure/persistence/store'

// Payloads produced by the SDK and persisted in our operation journal.
/** Champs du payload SDK nécessaires à la classification des écritures et aux textes alternatifs. */
export type DocumentRequest = {
  /** Code de langue du document Prismic. */
  lang?: string
  /** Champs du payload SDK nécessaires à la classification de l’activité et aux textes alternatifs. */
  data?: {
    /** Image principale sélectionnée pour illustrer le lien. */
    image?: {
      /** Description alternative du média dans la langue du document. */
      alt?: string
    }
    /** Icône du site dans le payload de document Prismic. */
    site_icon?: {
      /** Description alternative du média dans la langue du document. */
      alt?: string
    }
  }
}

/** Calcule une empreinte SHA-256 stable du contenu pour identifier une requête sans stocker son secret dans la clé. */
export async function digest(value: string | ArrayBuffer): Promise<string> {
  const bytes =
    typeof value === 'string' ? new TextEncoder().encode(value) : value

  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/** Construit l’empreinte de la méthode, de l’URL et du corps, y compris le contenu binaire des fichiers multipart. */
export async function requestKey(
  url: string,
  init?: { method?: string; body?: string | FormData }
) {
  let body: string

  if (init?.body instanceof FormData) {
    const parts = []

    for (const [key, value] of init.body.entries()) {
      const requestPartFingerprint =
        typeof value === 'string'
          ? value
          : `${value.name}:${value.type}:${await digest(await value.arrayBuffer())}`

      parts.push([key, requestPartFingerprint])
    }

    body = JSON.stringify(parts.sort())
  } else {
    body = String(init?.body ?? '')
  }

  return digest(`${init?.method ?? 'GET'}:${url}:${body}`)
}

/** Classe une requête SDK en activité de lecture, média ou document localisé pour la progression et les logs. */
export function requestActivity(
  url: string,
  init: { method?: string; body?: string | FormData } | undefined,
  languages: Map<string, 'fr' | 'en'>
): string {
  const path = new URL(url).pathname

  if (!init?.body) {
    return 'prismic.read'
  }

  if (path.includes('/assets')) {
    const file =
      init.body instanceof FormData ? init.body.get('file') : undefined
    const name = file instanceof File ? file.name : ''

    if (name.includes('image')) {
      return 'prismic.image'
    }

    if (name.includes('icon')) {
      return 'prismic.icon'
    }

    return 'prismic.media'
  }

  if (path.endsWith('/publish')) {
    return 'prismic.publish'
  }

  if (/\/documents(?:\/[^/]+)?$/.test(path) && typeof init.body === 'string') {
    const body = JSON.parse(init.body) as DocumentRequest
    let language

    if (init.method === 'PUT') {
      language = languages.get(path.split('/').pop()!)
    } else if (body.lang === 'en-us') {
      language = 'en'
    } else {
      language = 'fr'
    }

    if (language) {
      return `prismic.${init.method === 'PUT' ? 'write' : 'create'}-${language}`
    }
  }

  return 'prismic.write'
}

/**
 * Crée le transport qui journalise l’intention avant une écriture et rejoue les réponses déjà connues.
 *
 * @remarks
 * Une opération pending sans réponse est ambiguë : elle ne peut pas être renvoyée automatiquement. Le journal ne fournit pas une transaction distribuée avec Prismic ; une réponse perdue exige une réconciliation.
 */
export function journaledFetch(
  store: Store,
  itemId: string,
  fetchImpl: typeof fetch = fetch,
  draft?: Item['state']['draft']
): prismic.ClientConfig['fetch'] {
  const languages = new Map<string, 'fr' | 'en'>()
  return async (url, init) => {
    let replayed = false
    const operation = requestActivity(url, init, languages)
    return observe(
      operation,
      { provider: 'prismic', ...(itemId !== 'read' ? { itemId } : {}) },
      async () => {
        if (draft && init?.method === 'PUT' && typeof init.body === 'string') {
          const body = JSON.parse(init.body) as DocumentRequest
          const language = languages.get(
            new URL(url).pathname.split('/').pop()!
          )

          if (!language) {
            throw new BotError(
              'Locale du document non identifiée avant son écriture.'
            )
          }

          if (body.data?.image) {
            body.data.image.alt = draft[language].imageAlt
          }

          if (body.data?.site_icon) {
            body.data.site_icon.alt =
              language === 'fr' ? 'Icône du site' : 'Site icon'
          }

          init = { ...init, body: JSON.stringify(body) }
        }

        const write = Boolean(init?.body)

        if (!write) {
          const res = await fetchImpl(url, {
            ...init,
            signal:
              (init?.signal as AbortSignal | undefined) ??
              AbortSignal.timeout(30_000),
          })

          if (!res.ok) {
            throw new RemoteError(
              'Lecture du CMS refusée.',
              res.status === 429 || res.status >= 500 || res.status === 408,
              res.status === 408,
              retryAfter(res.headers),
              undefined,
              classifyReadFailure(res.status),
              res.status
            )
          }

          return res
        }

        const key = `${itemId}:${await requestKey(url, init)}`
        // La clé dépend du contenu exact : un rejeu réutilise la réponse connue,
        // alors qu’une correction éditoriale produit une nouvelle opération.
        const old = await store.operation(key)
        const replay = (raw: string) => {
          const saved = JSON.parse(raw) as {
            body: string
            status: number
            headers: Record<string, string>
          }
          return new Response(saved.body, {
            status: saved.status,
            headers: saved.headers,
          })
        }

        const checkedResponse = async (response: Response) => {
          if (
            url.endsWith('/documents') &&
            init?.method === 'POST' &&
            response.status === 201 &&
            typeof init.body === 'string'
          ) {
            const created = await response.clone().json<{ id: string }>()
            const documentRequest = JSON.parse(init.body) as DocumentRequest

            languages.set(
              created.id,
              documentRequest.lang === 'en-us' ? 'en' : 'fr'
            )
          }

          if (url.includes('asset') && init?.body instanceof FormData) {
            const file = init.body.get('file')

            if (response.ok) {
              const asset = await response
                .clone()
                .json<{ width?: number; height?: number }>()

              if (!asset.width || !asset.height) {
                throw new MediaRejected(
                  file instanceof File ? file.name : 'inconnu'
                )
              }
            }

            if ([400, 413, 415, 422].includes(response.status)) {
              throw new MediaRejected(
                file instanceof File ? file.name : 'inconnu'
              )
            }
          }

          if (!response.ok) {
            // Only translate known provider errors; never expose arbitrary response
            // bodies, which can contain request data or credentials.
            if (response.status === 400) {
              const body = await response.clone().text()

              if (
                body.includes(
                  'There is already an existing translation in this language'
                )
              ) {
                throw new BotError(
                  '🔗 Prismic indique qu’une traduction existe déjà pour cette fiche. Il faut retrouver son ID dans le sélecteur de langue de la fiche Prismic et réconcilier sa création ; /retry seul ne peut pas résoudre ce conflit. Aucun nouveau document ne sera créé en boucle.',
                  'translation_exists',
                  response.status
                )
              }
            }

            throw new BotError(
              `Prismic a refusé l’opération (HTTP ${response.status}). Vérifiez ses droits et les données de la fiche avant reprise.`,
              'remote_rejected',
              response.status
            )
          }

          return response
        }

        if (old?.status === 'done' && old.response) {
          replayed = true
          return checkedResponse(replay(old.response))
        }

        if (old?.status === 'pending') {
          throw new AmbiguousWrite(key)
        }

        if (!old) {
          let journalRequest

          if (typeof init?.body === 'string') {
            journalRequest = JSON.parse(init.body) as unknown
          } else {
            const uploadedFilename =
              init?.body instanceof FormData
                ? (init.body.get('file') as File)?.name
                : undefined

            journalRequest = { filename: uploadedFilename }
          }

          const inserted = await store.begin(
            key,
            itemId,
            `${init?.method ?? 'POST'} ${url}`,
            journalRequest
          )

          if (!inserted.meta.changes) {
            throw new AmbiguousWrite(key)
          }
        } else {
          const claimed = await store.journal.claimRetry(
            new Date().toISOString(),
            key
          )

          if (!claimed.meta.changes) {
            throw new AmbiguousWrite(key)
          }
        }

        let res: Response

        try {
          res = await fetchImpl(url, {
            ...init,
            signal:
              (init?.signal as AbortSignal | undefined) ??
              AbortSignal.timeout(60_000),
          })
        } catch {
          throw new AmbiguousWrite(key)
        }

        let text: string

        try {
          text = await res.text()
        } catch {
          throw new AmbiguousWrite(key)
        }

        if (
          res.status === 429 ||
          (res.status === 409 && url.endsWith('/migration-release/publish'))
        ) {
          await store.completed(key, { status: res.status }, 'retryable')
          const publicationRefusalMessage =
            res.status === 429
              ? ('Prismic limite les écritures.' as const)
              : ('Prismic refuse temporairement cette publication (conflit).' as const)

          throw new RemoteError(
            publicationRefusalMessage,
            true,
            false,
            retryAfter(res.headers),
            undefined,
            res.status === 429 ? 'rate_limited' : 'remote_rejected',
            res.status
          )
        }

        if (res.status >= 500 || res.status === 408) {
          throw new AmbiguousWrite(key, res.status)
        }

        const saved = {
          body: text,
          status: res.status,
          headers: {
            'content-type':
              res.headers.get('content-type') ?? 'application/json',
          },
        }
        await store.completed(key, saved)
        return checkedResponse(replay(JSON.stringify(saved)))
      },
      {
        resultFields: (response) => ({ httpStatus: response.status, replayed }),
      }
    )
  }
}

/** Classe le refus HTTP d’une lecture du CMS. */
function classifyReadFailure(status: number) {
  if (status === 429) {
    return 'rate_limited' as const
  } else if (status === 408) {
    return 'timeout' as const
  } else if (status >= 500) {
    return 'remote_failed' as const
  }

  return 'remote_rejected' as const
}
