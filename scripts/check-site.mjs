import { chromium } from 'playwright';

const url = process.argv[2] || 'https://www.workinpros.com/';
const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(`PAGE: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`CONSOLE: ${m.text()}`);
});
await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
await page.waitForTimeout(4000);
const main = await page.locator('#main-content').count();
const hero = await page.locator('.hero-title, .hero-cinematic').count();
const text = await page.locator('body').innerText();
console.log(JSON.stringify({
  url,
  mainContent: main,
  heroElements: hero,
  bodyTextLen: text.length,
  bodyPreview: text.slice(0, 300),
  errors,
}, null, 2));
await browser.close();
