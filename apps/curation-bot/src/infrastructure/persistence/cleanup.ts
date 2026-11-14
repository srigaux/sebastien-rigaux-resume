/** Shared by the operator CLI and the D1 integration tests. No CMS/R2 deletion. */
export const suspensionKey = 'maintenance:processing-suspended'
/** Prédicat D1 partagé qui constate la suspension explicite du traitement. */
export const suspendedSql = `EXISTS(SELECT 1 FROM cache WHERE key='${suspensionKey}' AND value='true')`
/** Prédicat de bascule : refuse toute fiche inachevée, écriture incertaine, notification, update ou verrou restant. */
export const idleSql = `NOT EXISTS(SELECT 1 FROM items WHERE active=1 OR status NOT IN ('done','cancelled'))
 AND NOT EXISTS(SELECT 1 FROM operations WHERE status='pending' AND target LIKE '%prismic.io%')
 AND NOT EXISTS(SELECT 1 FROM publication_lock)
 AND NOT EXISTS(SELECT 1 FROM publication_checks WHERE status<>'confirmed' OR notified=0)
 AND NOT EXISTS(SELECT 1 FROM inbox WHERE processed=0)`
/** Liste fermée des espaces de cache que le cleanup est autorisé à supprimer. */
export const temporaryCacheSql = `(key LIKE 'recovery:%' OR key LIKE 'recovery-current:%' OR key LIKE 'recovery-reply:%'
 OR key LIKE 'last-source:%' OR key LIKE 'catalog:%' OR key LIKE 'tag-index:%' OR key LIKE 'tag-search:%')`
/** Lecture des compteurs de bascule et de nettoyage, sans mutation. */
export const cleanupSurveySql = `SELECT
 (${suspendedSql}) AS suspended,
 (${idleSql}) AS idle,
 (SELECT COUNT(*) FROM items WHERE active=1 OR status NOT IN ('done','cancelled')) AS unfinished_items,
 (SELECT COUNT(*) FROM operations WHERE status='pending' AND target LIKE '%prismic.io%') AS uncertain_writes,
 (SELECT COUNT(*) FROM publication_lock) AS publication_locks,
 (SELECT COUNT(*) FROM publication_checks WHERE status<>'confirmed' OR notified=0) AS unfinished_checks,
 (SELECT COUNT(*) FROM inbox WHERE processed=0) AS pending_updates,
 (SELECT COUNT(*) FROM cache WHERE ${temporaryCacheSql}) AS temporary_caches,
 (SELECT COUNT(*) FROM actions WHERE consumed=1 AND item_id IN (SELECT id FROM items WHERE status IN ('done','cancelled'))) AS consumed_actions`
/** Suppressions limitées aux caches temporaires et actions consommées ; chaque requête revalide suspension et inactivité. */
export const cleanupStatements = [
  `DELETE FROM cache WHERE ${temporaryCacheSql} AND ${suspendedSql} AND ${idleSql}`,
  `DELETE FROM actions WHERE consumed=1 AND item_id IN (SELECT id FROM items WHERE status IN ('done','cancelled')) AND ${suspendedSql} AND ${idleSql}`,
]
/** Installe un marqueur de maintenance persistant, sans reprise automatique à l’expiration d’un délai. */
export const suspendSql = `INSERT OR REPLACE INTO cache(key,value,expires_at) VALUES('${suspensionKey}','true',9007199254740991)`
/** Retire uniquement le marqueur de suspension après vérification opérateur. */
export const resumeSql = `DELETE FROM cache WHERE key='${suspensionKey}'`
