import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { articlesAliasLocation, pageRedirectLocation } from './services/publicRoutes'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('blog and help aliases resolve to the articles page', () => {
  for (const alias of ['/blog', '/blog/', '/blog.html', '/blog.html/', '/help', '/help/', '/help.html', '/help.html/']) {
    assert.equal(articlesAliasLocation(alias), '/articles', alias)
  }
  assert.equal(articlesAliasLocation('/help', '?q=post'), '/articles?q=post')
  assert.equal(articlesAliasLocation('/articles'), null)
  assert.equal(articlesAliasLocation('/find-a-pro'), null)
  for (const unrelated of ['/blogger', '/blogging', '/helpful', '/help-center', '/blog/post']) {
    assert.equal(articlesAliasLocation(unrelated), null, unrelated)
  }
})

test('sitemap uses the www host and the real public paths', () => {
  const xml = readFileSync(path.join(root, 'frontend/public/sitemap.xml'), 'utf8')
  assert.equal(xml.includes('https://workinpros.com/'), false)
  assert.match(xml, /<loc>https:\/\/www\.workinpros\.com\/<\/loc>/)
  for (const pathName of ['/find-a-pro', '/find-a-realtor', '/articles', '/contact', '/post-project', '/pricing', '/faq']) {
    assert.match(xml, new RegExp(`<loc>https://www\\.workinpros\\.com${pathName}</loc>`))
  }
  assert.equal(xml.includes('/blog'), false)
  assert.equal(xml.includes('/login'), false)
  assert.equal(xml.includes('/dashboard'), false)
  assert.equal(xml.includes('/api/'), false)
})

test('robots.txt points at the www sitemap and keeps private routes out', () => {
  const robots = readFileSync(path.join(root, 'frontend/public/robots.txt'), 'utf8')
  assert.match(robots, /Sitemap: https:\/\/www\.workinpros\.com\/sitemap\.xml/)
  assert.match(robots, /Allow: \/find-a-realtor/)
  assert.match(robots, /Allow: \/articles/)
  assert.match(robots, /Disallow: \/login/)
  assert.match(robots, /Disallow: \/dashboard/)
  assert.match(robots, /Disallow: \/api\//)
  assert.equal(robots.includes('https://workinpros.com/sitemap.xml'), false)
})

test('dec 26 audit: dead and duplicate URLs redirect to canonical pages', () => {
  assert.equal(pageRedirectLocation('/explore'), '/find-a-pro')
  assert.equal(pageRedirectLocation('/explore/'), '/find-a-pro')
  assert.equal(pageRedirectLocation('/property-owner-landing'), '/for-homeowners')
  assert.equal(pageRedirectLocation('/pro-landing'), '/for-pros')
  assert.equal(pageRedirectLocation('/pro-landing.html'), '/for-pros')
  assert.equal(pageRedirectLocation('/realtor-landing', '?utm=x'), '/for-realtors?utm=x')
  assert.equal(pageRedirectLocation('/lp/electrician'), '/lp/electrical')
  assert.equal(pageRedirectLocation('/lp/plumber'), '/lp/plumbing')
  assert.equal(pageRedirectLocation('/lp/hvac'), '/lp/hvac-ac')
  assert.equal(pageRedirectLocation('/lp/electrical'), null)
  assert.equal(pageRedirectLocation('/lp/plumbing'), null)
  assert.equal(pageRedirectLocation('/for-pros'), null)
  assert.equal(pageRedirectLocation('/find-a-pro'), null)
  assert.equal(pageRedirectLocation('/explore-more'), null)
})
