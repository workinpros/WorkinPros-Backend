import https from 'node:https'

function get(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } }, (res) => {
        let body = ''
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
      })
      .on('error', reject)
  })
}

function meta(body) {
  return {
    release: (body.match(/workinpros-release" content="([^"]+)/) || [])[1],
    app: (body.match(/component-url="([^"]+)/) || [])[1],
    boot: body.includes('pp_boot_reload'),
    theme: body.includes('pp_theme'),
  }
}

const urls = [
  'https://www.workinpros.com/',
  'https://www.workinpros.com/?nocache=' + Date.now(),
  'https://workinpros.propertypros.workers.dev/',
]

for (const url of urls) {
  const r = await get(url)
  console.log(url, {
    status: r.status,
    cf: r.headers['cf-cache-status'],
    ...meta(r.body),
  })
}
