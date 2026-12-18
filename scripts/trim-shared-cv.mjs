import { readFileSync, writeFileSync } from 'node:fs'

const p = new URL('../frontend/src/lib/i18n/bundles/shared/cv.ts', import.meta.url)
let s = readFileSync(p, 'utf8')
const marker = /type SharedLocale\s*=/
const idx = s.search(marker)
if (idx < 0) throw new Error('marker not found')
// keep through the closing }; of sharedCv — find last }; before marker
const before = s.slice(0, idx)
const endObj = before.lastIndexOf('};')
if (endObj < 0) throw new Error('object end not found')
const out = before.slice(0, endObj + 2).trimEnd() + '\n'
writeFileSync(p, out)
console.log('trimmed shared/cv.ts to', out.length, 'chars')
