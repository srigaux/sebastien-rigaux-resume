import { readFile, readdir } from 'node:fs/promises'

import { JSDOM } from 'jsdom'

const dom = new JSDOM('')
globalThis.window = dom.window
globalThis.document = dom.window.document
const { default: mermaid } = await import('mermaid')

mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' })
const docs = new URL('../docs/', import.meta.url)
let count = 0

for (const file of (await readdir(docs))
  .filter((name) => name.endsWith('.md'))
  .sort()) {
  const markdown = await readFile(new URL(file, docs), 'utf8')

  for (const match of markdown.matchAll(/```mermaid\s*\n([\s\S]*?)```/g)) {
    const line = markdown.slice(0, match.index).split('\n').length

    try {
      await mermaid.parse(match[1])
      count++
    } catch (error) {
      throw new Error(`${file}:${line}: ${error.message}`, { cause: error })
    }
  }
}

if (!count) {
  throw new Error('Aucun schéma Mermaid trouvé.')
}

console.log(`${count} schémas Mermaid valides.`)
