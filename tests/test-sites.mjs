/* Sites: every site downloaded from, with its delays and settings in one place --
 * books at once from it, mobile data when the Wi-Fi drops, how its pages are read --
 * kept as settings, so a backup carries them. */
import assert from 'node:assert/strict';
import { boot } from './harness.mjs';

const window = await boot();
window.URL.createObjectURL = globalThis.URL.createObjectURL = () => 'blob:x';
window.URL.revokeObjectURL = globalThis.URL.revokeObjectURL = () => {};
let pass = 0;
const t = async (name, fn) => { await fn(); console.log(`  ok  ${name}`); pass += 1; };
const www = (name) => new URL(`../app/src/main/assets/www/js/${name}`, import.meta.url).href;
const store = await import(www('store.js'));
const web = await import(www('web.js'));

const chapter = (title) => `<!doctype html><html><head><title>${title}</title></head><body><header><a href="/">Home</a></header>
<article><h1>${title}</h1>${Array.from({ length: 12 }, (_, i) => `<p>${title}: the ${i + 1}th paragraph of a chapter long enough to be one, and then some more words.</p>`).join('')}</article></body></html>`;
const started = [];
window.GrimoireWeb = {
  fetch(id, address) {
    started.push(new URL(address).pathname.split('/').pop());
    setTimeout(() => {
      const body = chapter(decodeURIComponent(new URL(address).pathname.split('/').pop()));
      const path = `data:text/html;base64,${Buffer.from(body, 'utf8').toString('base64')}`;
      web.settleWeb(id, true, JSON.stringify({ url: address, status: 200, type: 'text/html', path }));
    }, 400);
  },
  release() {},
  forgetSite() {},
};
globalThis.GrimoireWeb = window.GrimoireWeb;

const job = (id, name, host, n) => ({
  id, name, author: '', cover: '', sources: [`https://${host}/list`],
  links: Array.from({ length: n }, (_, i) => ({ url: `https://${host}/${name}-${i + 1}`, text: `${i + 1}화` })),
  total: n, done: 0, status: 'queued', stops: 0,
});
const day = 24 * 3600 * 1000;
await store.saveSettings({
  siteDelays: {
    marumaru: { gap: 30000, jitter: 10000, listGap: 4000, listJitter: 2000, readWait: 0, at: Date.now() - day },
    oldsite: { gap: 1000, jitter: 0, listGap: 4000, listJitter: 2000, readWait: 0, at: Date.now() - 30 * day },
  },
  browserSites: { novelpia: true },
  queueAtOnce: 3,
  webQueue: [job('q-a', 'A', 'twin.example', 4), job('q-b', 'B', 'twin.example', 4)],
});

await import(www('app.js'));
await new Promise((r) => setTimeout(r, 300));
const settings = () => store.settings();
const waitFor = async (test, ms = 20000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await test()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return false;
};
const cards = () => [...document.querySelectorAll('#sites-body .site-card')];
const card = (site) => cards().find((each) => each.dataset.site === site);
const field = (site, name) => card(site)?.querySelector(`[data-field="${name}"]`);
const change = (input, value) => {
  if (input.type === 'checkbox') input.checked = value;
  else input.value = String(value);
  input.dispatchEvent(new window.Event('change'));
};
const openSites = async () => {
  document.getElementById('web-sites').click();
  assert.ok(await waitFor(() => cards().length > 1), 'Sites never drew its cards');
};

await t('every site with anything kept for it, or a book in the queue, is listed -- most recently used first, after New sites', async () => {
  await openSites();
  assert.equal(document.querySelector('[data-screen="sites"]').hasAttribute('data-active'), true);
  const listed = cards().map((each) => each.dataset.site);
  assert.equal(listed[0], '*');
  assert.ok(listed.indexOf('marumaru') < listed.indexOf('oldsite'), listed.join());
  for (const site of ['marumaru', 'oldsite', 'novelpia', 'twin']) assert.ok(listed.includes(site), `${site} missing: ${listed}`);
  // Its delays, as kept; a site with none kept says it has the usual ones.
  assert.equal(field('marumaru', 'gap').value, '30000');
  assert.equal(field('marumaru', 'jitter').value, '10000');
  assert.match(card('novelpia').querySelector('summary').textContent, /the usual delays/);
  assert.equal(field('novelpia', 'inBrowser').checked, true);
});

await t('a delay changed here is kept for the site, and saved', async () => {
  change(field('oldsite', 'gap'), 2500);
  assert.ok(await waitFor(async () => (await settings()).siteDelays?.oldsite?.gap === 2500));
  // Out of range is brought into it.
  change(field('oldsite', 'jitter'), 999999);
  assert.equal(field('oldsite', 'jitter').value, '60000');
});

await t('mobile data if Wi-Fi drops: per site, saved, and what the downloader asks', async () => {
  assert.equal(web.mobileFallbackOn('https://marumaru109.com/novel/1'), false);
  change(field('marumaru', 'mobileData'), true);
  assert.ok(await waitFor(async () => (await settings()).siteOptions?.marumaru?.mobileData === true));
  // Mirrors are one site (siteKey).
  assert.equal(web.mobileFallbackOn('https://marumaru109.com/novel/1'), true);
  assert.equal(web.mobileFallbackOn('https://marumaru110.com/novel/1'), true);
  assert.equal(web.mobileFallbackOn('https://novelpia.com/novel/1'), false);
  // On for new sites: every site not set otherwise.
  change(field('*', 'mobileData'), true);
  assert.equal(web.mobileFallbackOn('https://novelpia.com/novel/1'), true);
  // A site turned off stays off, whatever new sites do.
  change(field('oldsite', 'mobileData'), false);
  assert.equal(web.mobileFallbackOn('https://oldsite.net/x'), false);
  change(field('*', 'mobileData'), false);
  assert.equal(web.mobileFallbackOn('https://novelpia.com/novel/1'), false);
});

await t('books at once from one site: its own, over the queue\u2019s -- and the queue takes two of its books side by side', async () => {
  // As the queue: one from a site.
  assert.equal(field('twin', 'perSite').value, '');
  change(field('twin', 'perSite'), '2');
  assert.ok(await waitFor(async () => (await settings()).siteOptions?.twin?.perSite === 2));
  assert.match(card('twin').querySelector('summary').textContent, /2 books at once/);
  document.getElementById('build-queue-go').click();     // Start queue
  assert.ok(await waitFor(() => started.some((page) => page.startsWith('A-')) && started.some((page) => page.startsWith('B-'))),
    `only ${started.join()} began`);
  const running = (await settings()).webQueue.filter((each) => each.status === 'running' || each.status === 'done').length;
  assert.ok(running >= 2);
  document.getElementById('build-queue-go').click();     // Pause all
});

await t('back to the usual: what was kept for the site is gone, its card stays while it has books', async () => {
  await openSites();
  card('marumaru').querySelector('[data-action="reset"]').click();
  assert.ok(await waitFor(async () => !(await settings()).siteDelays?.marumaru));
  const now = await settings();
  assert.equal(now.siteOptions?.marumaru, undefined);
  assert.equal(web.mobileFallbackOn('https://marumaru109.com/novel/1'), false);
  // Nothing kept for it and no book: no longer listed.
  assert.ok(await waitFor(() => !card('marumaru')));
});

await t('a backup carries every site\u2019s settings', async () => {
  const backup = await store.exportBackup();
  assert.equal(backup.settings.siteDelays.oldsite.gap, 2500);
  assert.equal(backup.settings.siteOptions.twin.perSite, 2);
  assert.equal(backup.settings.siteOptions.oldsite.mobileData, false);
  assert.equal(backup.settings.browserSites.novelpia, true);
  // The queue itself is this phone's, never another's.
  assert.equal(backup.settings.webQueue, undefined);
});

console.log(`\n${pass} assertions passed`);
process.exit(0);
