import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  cleanupStatements,
  cleanupSurveySql,
  resumeSql,
  suspendSql,
} from '../src/infrastructure/persistence/cleanup.ts'

/** Simule le nettoyage par défaut, ou applique l’action opérateur explicite après les gardes D1. Les requêtes sont injectées pour conserver la même politique en local et à distance. */
export function cleanup(
  { apply = false, suspend = false, resume = false } = {},
  query
) {
  if ([apply, suspend, resume].filter(Boolean).length > 1) {
    throw new Error(
      'Choisir une seule action : --apply, --suspend ou --resume.'
    )
  }

  if (suspend) {
    query(suspendSql)
  }

  if (resume) {
    query(resumeSql)
  }

  const survey = query(cleanupSurveySql)[0]?.results?.[0]

  if (!survey) {
    throw new Error('État D1 illisible ; aucun nettoyage effectué.')
  }

  if (apply) {
    if (!survey.suspended || !survey.idle) {
      throw new Error(
        'Cleanup refusé : suspendre le traitement et résoudre les fiches, écritures, verrous, notifications et updates en attente.'
      )
    }

    // Every DELETE repeats the guards: a changed survey never authorizes deletion.
    for (const statement of cleanupStatements) {
      query(statement)
    }

    return query(cleanupSurveySql)[0].results[0]
  }

  return survey
}

/** Valide les arguments puis exécute le cleanup via Wrangler. La base distante et les mutations exigent chacune leur option explicite. */
export function main(args = process.argv.slice(2)) {
  const allowed = new Set([
    '--apply',
    '--suspend',
    '--resume',
    '--remote',
    '--local',
  ])

  if (
    args.some((arg) => !allowed.has(arg)) ||
    (args.includes('--local') && args.includes('--remote'))
  ) {
    throw new Error(
      'Usage : cleanup.mjs [--local|--remote] [--suspend|--resume|--apply]. Sans action : simulation.'
    )
  }

  const remote = args.includes('--remote')
  const wrangler = fileURLToPath(
    new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url)
  )
  const query = (sql) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          wrangler,
          'd1',
          'execute',
          'DB',
          remote ? '--remote' : '--local',
          '--json',
          '--command',
          sql,
        ],
        {
          encoding: 'utf8',
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          stdio: ['ignore', 'pipe', 'inherit'],
        }
      )
    )
  const survey = cleanup(
    {
      apply: args.includes('--apply'),
      suspend: args.includes('--suspend'),
      resume: args.includes('--resume'),
    },
    query
  )
  console.log(
    JSON.stringify(
      {
        database: remote ? 'remote' : 'local',
        mode:
          args.find((arg) =>
            ['--apply', '--suspend', '--resume'].includes(arg)
          ) ?? 'simulation',
        ...survey,
      },
      null,
      2
    )
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
