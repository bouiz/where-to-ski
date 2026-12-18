// Browser smoke test: loads the page in Chromium, checks that the Open-Meteo
// forecast request made by the browser succeeds and that the list renders.
// Usage: node tests/smoke.mjs <url>
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';

const url = process.argv[2] || 'http://localhost:8000/';
mkdirSync('tests/out', { recursive: true });

const browser = await chromium.launch();
const fail = [];
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  const forecast = page.waitForResponse((r) => r.url().startsWith('https://api.open-meteo.com/v1/forecast'), { timeout: 30000 });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const resp = await forecast;
  const status = resp.status();
  const reqUrl = new URL(resp.url());
  console.log(`forecast: HTTP ${status}, models=${reqUrl.searchParams.get('models')}, locations=${reqUrl.searchParams.get('latitude').split(',').length}`);
  console.log(`  CORS header: ${resp.headers()['access-control-allow-origin']}`);
  if (status !== 200) fail.push(`forecast HTTP ${status}`);

  await page.waitForSelector('body[data-forecast]', { timeout: 30000 });
  const fc = await page.getAttribute('body', 'data-forecast');
  if (fc !== 'ok') fail.push(`app reports forecast state "${fc}"`);

  const items = await page.locator('#list .item').count();
  const scored = await page.locator('#list .item .score:not(:has(.nd))').count();
  const status_ = (await page.textContent('#status')).trim();
  console.log(`list: ${items} resorts, ${scored} with a score`);
  console.log(`status line: ${status_}`);
  if (items < 15) fail.push(`only ${items} resorts rendered`);
  if (scored === 0) fail.push('no resort has a score');

  await page.screenshot({ path: 'tests/out/mobile.png', fullPage: false });
  await page.locator('#list .item .sum').first().click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'tests/out/mobile-details.png', fullPage: true });
  await page.click('#filterBtn');
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'tests/out/mobile-filters.png' });

  const desk = await browser.newPage({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2 });
  await desk.goto(url, { waitUntil: 'networkidle' });
  await desk.waitForSelector('body[data-forecast]', { timeout: 30000 });
  await desk.waitForTimeout(800);
  await desk.screenshot({ path: 'tests/out/desktop.png' });

  const real = errors.filter((e) => !/favicon|tile|geo.admin/i.test(e));
  if (real.length) { console.log('page errors:\n  ' + real.join('\n  ')); fail.push('page errors'); }
} catch (e) {
  fail.push(String(e));
} finally {
  await browser.close();
}
if (fail.length) { console.error('FAIL: ' + fail.join('; ')); process.exit(1); }
console.log('OK');
