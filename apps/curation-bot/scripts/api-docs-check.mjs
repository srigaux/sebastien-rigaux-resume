import { readFile, readdir } from 'node:fs/promises'

import ts from 'typescript'

const root = new URL('../', import.meta.url)
const failures = []
let count = 0

async function inspectDirectory(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const url = new URL(
      entry.name + (entry.isDirectory() ? '/' : ''),
      directory
    )

    if (entry.isDirectory()) {
      await inspectDirectory(url)
    } else if (/\.(ts|mjs)$/.test(entry.name)) {
      inspectFile(
        url.pathname.slice(root.pathname.length),
        await readFile(url, 'utf8')
      )
    }
  }
}

function inspectFile(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const checked = new Set()
  const localExports = new Set()

  function requireDoc(node) {
    if (checked.has(node)) {
      return
    }

    checked.add(node)
    count++

    if (!node.jsDoc?.some((doc) => doc.comment)) {
      const line =
        ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
      failures.push(
        `${file}:${line}: TSDoc manquante pour ${node.name?.getText(ast) ?? 'cet export'}`
      )
    }
  }

  function inspectType(node) {
    if (ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
      requireDoc(node)
    }

    ts.forEachChild(node, inspectType)
  }

  for (const statement of ast.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) {
        localExports.add((element.propertyName ?? element.name).text)
      }
    }
  }

  for (const statement of ast.statements) {
    const exported =
      statement.modifiers?.some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
      ) ||
      localExports.has(statement.name?.text) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement)

    if (exported) {
      requireDoc(statement)
    }

    if (
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement)
    ) {
      requireDoc(statement)
      inspectType(statement)
    }

    if (exported && ts.isClassDeclaration(statement)) {
      for (const member of statement.members) {
        requireDoc(member)

        if (ts.isConstructorDeclaration(member)) {
          for (const parameter of member.parameters) {
            if (parameter.modifiers?.length) {
              requireDoc(parameter)
            }
          }
        }
      }
    }

    if (
      ts.isExportAssignment(statement) &&
      ts.isSatisfiesExpression(statement.expression) &&
      ts.isObjectLiteralExpression(statement.expression.expression)
    ) {
      for (const member of statement.expression.expression.properties) {
        requireDoc(member)
      }
    }
  }

  // Les types inférés depuis Zod ne possèdent pas de champs TypeScript écrits
  // à la main : leur documentation doit rester près du schéma qui les définit.
  function inspectSchemas(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === 'z.object' &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      for (const property of node.arguments[0].properties) {
        if (ts.isPropertyAssignment(property)) {
          requireDoc(property)
        }
      }
    }

    ts.forEachChild(node, inspectSchemas)
  }

  inspectSchemas(ast)
}

await inspectDirectory(new URL('src/', root))
await inspectDirectory(new URL('scripts/', root))

if (failures.length) {
  throw new Error(`Documentation de l’API incomplète :\n${failures.join('\n')}`)
}

console.log(`${count} déclarations, champs et méthodes documentés en TSDoc.`)
