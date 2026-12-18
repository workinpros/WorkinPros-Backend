/**
 * Split multi-locale i18n bundle files into per-locale modules so Vite can
 * code-split non-English catalogs out of the English entry.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const bundlesDir = join(root, 'frontend', 'src', 'lib', 'i18n', 'bundles')

const files = [
  { name: 'portal', exportPrefix: 'portal', locales: ['En', 'Es', 'Pt', 'Ht', 'Cv'] },
  { name: 'marketing', exportPrefix: 'marketing', locales: ['En', 'Es', 'Pt', 'Ht', 'Cv'] },
  { name: 'shared', exportPrefix: 'shared', locales: ['En', 'Es', 'Pt', 'Ht', 'Cv'], keepTail: true },
]

for (const spec of files) {
  const srcPath = join(bundlesDir, `${spec.name}.ts`)
  const src = readFileSync(srcPath, 'utf8')
  const outDir = join(bundlesDir, spec.name)
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })

  const headerMatch = src.match(/^\/\*\*[\s\S]*?\*\/\s*/)
  const header = headerMatch ? headerMatch[0] : ''

  const exportStarts = []
  const re = /export const (\w+)\s*[:=]/g
  let m
  while ((m = re.exec(src))) {
    exportStarts.push({ name: m[1], index: m.index })
  }

  const localeFiles = []
  for (let i = 0; i < exportStarts.length; i++) {
    const cur = exportStarts[i]
    const next = exportStarts[i + 1]
    let end = next ? next.index : src.length
    // Do not let helper tails (tShared, etc.) leak into the last locale catalog.
    if (!next && spec.keepTail) {
      const helperAt = src.search(/\n(?:type SharedLocale|export function tShared)/)
      if (helperAt > cur.index) end = helperAt
    }
    const chunk = src.slice(cur.index, end).trimEnd() + '\n'
    const locale = spec.locales.find((l) => cur.name === `${spec.exportPrefix}${l}`)
    if (!locale) {
      writeFileSync(join(outDir, `${cur.name}.ts`), `${header}${chunk}`)
      continue
    }
    const file = `${locale.toLowerCase()}.ts`
    writeFileSync(join(outDir, file), `${header}${chunk}`)
    localeFiles.push({ locale, exportName: cur.name, file })
  }

  // Rewrite barrel: re-export each locale from its own file (keeps import paths stable).
  const barrel = [
    header.trimEnd(),
    '',
    ...localeFiles.map(
      ({ exportName, file }) => `export { ${exportName} } from './${spec.name}/${file.replace(/\.ts$/, '')}';`,
    ),
    '',
  ]

  // Preserve non-locale exports (e.g. tShared) from original shared.ts
  if (spec.name === 'shared' && /export function tShared/.test(src)) {
    const fnStart = src.indexOf('export function tShared')
    const fn = src.slice(fnStart).trimEnd() + '\n'
    writeFileSync(join(outDir, 'helpers.ts'), fn)
    barrel.push(`export { tShared } from './${spec.name}/helpers';`, '')
  }

  writeFileSync(srcPath, barrel.join('\n'))
  console.log(`split ${spec.name}: ${localeFiles.length} locales`)
}
