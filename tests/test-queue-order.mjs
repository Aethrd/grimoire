/* The queue's order through Pause all and Resume. Resume tapped while the
 * books under way are still stopping (Pause all stops them after the page
 * under way): those books go back in line where they were -- not left
 * paused, their places given to the books behind them -- as they would
 * had Resume come after they stopped. */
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
    }, 250);
  },
  release() {},
};
globalThis.GrimoireWeb = window.GrimoireWeb;

const job = (id, name, n) => ({
  id, name, author: '', cover: '', sources: [`https://${name.toLowerCase()}.example/list`],
  links: Array.from({ length: n }, (_, i) => ({ url: `https://${name.toLowerCase()}.example/${name}-${i + 1}`, text: `${i + 1}화` })),
  total: n, done: 0, status: 'queued', stops: 0,
});
await store.saveSettings({ queueAtOnce: 1, webQueue: [job('q-a', 'A', 6), job('q-b', 'B', 6), job('q-c', 'C', 6)] });

await import(www('app.js'));
await new Promise((r) => setTimeout(r, 300));
const jobsNow = async () => (await store.settings()).webQueue || [];
const statuses = async () => Object.fromEntries((await jobsNow()).map((each) => [each.name, each.status]));
const waitFor = async (test, ms = 30000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await test()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};
const go = () => document.getElementById('build-queue-go').click();

await t('Resume tapped while the books under way are still stopping: they go back in line where they were, and carry on first', async () => {
  for (const [field, value] of [['web-delay', '100'], ['web-jitter', '0']]) {
    document.getElementById(field).value = value;
    document.getElementById(field).dispatchEvent(new window.Event('change'));
  }
  go();                                                   // Start queue
  assert.ok(await waitFor(() => started.filter((page) => page.startsWith('A-')).length >= 2), 'A never began');
  go();                                                   // Pause all
  go();                                                   // and Resume, before A has stopped
  // A stops, and -- back in line, first -- carries on; B waits behind it.
  assert.ok(await waitFor(async () => {
    const now = await statuses();
    return now.A === 'running' || now.A === 'done' || now.B === 'running';
  }), JSON.stringify(await statuses()));
  const now = await statuses();
  assert.notEqual(now.A, 'paused', 'A was left paused, though Resume was tapped');
  assert.notEqual(now.B, 'running', 'B took the place of A, which was downloading');
  assert.ok(await waitFor(async () => (await statuses()).A === 'done', 60000), JSON.stringify(await statuses()));
});

await t('and a book paused on its own row, then Pause all, then Resume before it has stopped: back in line too, as it would be once stopped', async () => {
  assert.ok(await waitFor(() => started.filter((page) => page.startsWith('B-')).length >= 2), JSON.stringify(await statuses()));
  const pause = document.querySelector('#build-queue-list button[aria-label="Pause “B”"]');
  assert.ok(pause, 'no Pause on B while it downloads');
  pause.click();
  go();                                                   // Pause all
  go();                                                   // Resume
  assert.ok(await waitFor(async () => (await statuses()).B === 'done', 60000), JSON.stringify(await statuses()));
  assert.ok(await waitFor(async () => (await statuses()).C === 'done', 60000), JSON.stringify(await statuses()));
  // Each begun in its order, and none begun before the one ahead of it was done.
  const firsts = ['A', 'B', 'C'].map((name) => started.findIndex((page) => page.startsWith(`${name}-`)));
  const lasts = ['A', 'B', 'C'].map((name) => started.map((page) => page.startsWith(`${name}-`)).lastIndexOf(true));
  assert.ok(firsts[0] < firsts[1] && firsts[1] < firsts[2], `begun out of order: ${firsts}`);
  assert.ok(lasts[0] < firsts[1] && lasts[1] < firsts[2], `one begun before the one ahead was done: ${firsts} / ${lasts}`);
});

console.log(`\n${pass} queue-order checks passed`);
process.exit(0);
