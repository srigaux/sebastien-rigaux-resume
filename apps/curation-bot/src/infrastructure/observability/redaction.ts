/** Retire les secrets et adresses d’un texte diagnostic avant stockage et affichage. */
export function redactDiagnostic(value: string): string {
  return value
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/(?:Bearer\s+|sk-)[\w.-]+/gi, '[secret]')
    .replace(
      /((?:token|password|secret|api[_-]?key|authorization)\s*[=:]\s*)[^\s,;]+/gi,
      '$1[secret]'
    )
    .slice(0, 1200)
}
