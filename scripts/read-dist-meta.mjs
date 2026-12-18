import { readFileSync } from 'node:fs'
const h = readFileSync('dist/index.html', 'utf8')
console.log('release', (h.match(/workinpros-release" content="([^"]+)"/) || [])[1])
console.log('app', (h.match(/component-url="([^"]+)"/) || [])[1])
console.log('has boot reload', h.includes('pp_boot_reload'))
