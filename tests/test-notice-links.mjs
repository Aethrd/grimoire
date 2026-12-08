/* A book named in a notice is a way to it: the name, in quotes, a link with
 * the gradient's underline -- no button -- in the notice that pops up and in
 * the list under the bell; tapped, the shelf, at the book. Only the books on
 * the shelf or in a folder of it: not the Bin's, not the locked Vault's. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { boot } from './harness.mjs';

const window = await boot();
window.URL.createObjectURL = globalThis.URL.createObjectURL = () => 'blob:x';
window.URL.revokeObjectURL = globalThis.URL.revokeObjectURL = () => {};
let pass = 0;
const t = async (name, fn) => { await fn(); console.log(`  ok  ${name}`); pass += 1; };
const www = (name) => new URL(`../app/src/main/assets/www/js/${name}`, import.meta.url).href;
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const store = await import(www('store.js'));

const far = await store.add('books', { title: 'My Wife is the Demonic Cult Leader', author: '주레이', fingerprint: 'a:1', addedAt: 3, chapters: 9 });
const older = await store.add('books', { title: 'My Wife is the Demonic Cult Leader', fingerprint: 'a:0', addedAt: 1, chapters: 2, folder: 'Old' });
const hidden = await store.add('books', { title: '6★가챠 캐릭터가 되었다', fingerprint: 'h:1', addedAt: 2, chapters: 3, folder: 'Secret/Deep' });
const binned = await store.add('books', { title: 'Thrown Away', fingerprint: 'b:1', addedAt: 2, chapters: 1, binnedAt: 9 });
const vaulted = await store.add('books', { title: 'Private Matter', fingerprint: 'v:1', addedAt: 2, chapters: 1, inVault: true });
for (let i = 0; i < 30; i += 1) await store.add('books', { title: `Filler ${i}`, fingerprint: `f:${i}`, addedAt: 2, chapters: 1 });
await store.saveSettings({ hiddenFolders: ['Secret'] });

await import(www('app.js'));
await new Promise((r) => setTimeout(r, 400));
const library = await import(www('library.js'));
const screens = await import(www('screens.js'));
const { document } = window;

await t('a name in quotes that is a book here is found, with its book; anything else is words', async () => {
  library.setVaultUnlocked(true);
  await library.refreshBookNames();
  const parts = library.bookNamesIn('“My Wife is the Demonic Cult Leader” is done — and “Not a book”, “Thrown Away”.');
  assert.deepEqual(parts.filter((p) => p.book != null), [{ text: 'My Wife is the Demonic Cult Leader', book: far }],
    'the name shared by two books is the one added (or read) last; the Bin\'s is not one');
  // The quotes stay words; nothing is lost or doubled.
  assert.equal(parts.map((p) => p.text).join(''), '“My Wife is the Demonic Cult Leader” is done — and “Not a book”, “Thrown Away”.');
  assert.equal(parts[0].text, '“');
  // Spaces and case as a notice may write them.
  assert.equal(library.bookNamesIn('“my wife is the  demonic cult leader”')[1].book, far);
  // Read last, the older one is the one named.
  await store.put('books', { ...(await store.get('books', older)), lastReadAt: Date.now() });
  await library.refreshBookNames();
  assert.equal(library.bookNamesIn('“My Wife is the Demonic Cult Leader”')[1].book, older);
  // Unquoted, a title is only words: a notice may say anything.
  assert.ok(library.bookNamesIn('My Wife is the Demonic Cult Leader is done').every((p) => p.book == null));
  // Nothing named: the words as they were, one piece.
  assert.deepEqual(library.bookNamesIn('Saved 12 chapters'), [{ text: 'Saved 12 chapters' }]);
  assert.deepEqual(library.bookNamesIn(''), [{ text: '' }]);
});

await t('the Vault\'s books are names only while it is unlocked -- even before the names are taken again', async () => {
  library.setVaultUnlocked(true);
  await library.refreshBookNames();
  assert.equal(library.bookNamesIn('“Private Matter”')[1]?.book, vaulted);
  library.setVaultUnlocked(false);
  assert.ok(library.bookNamesIn('“Private Matter”').every((p) => p.book == null), 'a locked Vault\'s book was linked');
  await library.refreshBookNames();
  assert.ok(library.bookNamesIn('“Private Matter”').every((p) => p.book == null));
});

await t('the folder the shelf shows for a book: as it is, the main shelf, or the hidden folder it is in', async () => {
  const settings = await store.settings();
  assert.equal(library.folderShowing(await store.get('books', far), null, settings), null);
  assert.equal(library.folderShowing(await store.get('books', far), 'Old', settings), null, 'kept in a folder it is not in');
  assert.equal(library.folderShowing(await store.get('books', older), 'Old', settings), 'Old');
  assert.equal(library.folderShowing(await store.get('books', older), null, settings), null);
  assert.equal(library.folderShowing(await store.get('books', hidden), null, settings), 'Secret/Deep');
  assert.equal(library.folderShowing(await store.get('books', hidden), 'Secret', settings), 'Secret');
  assert.equal(library.folderShowing(await store.get('books', far), '', settings), '', 'Unfiled is a folder too');
});

await t('in the notice that pops up: the name a link, no button; tapped, the shelf at the book, lit', async () => {
  await store.put('books', { ...(await store.get('books', older)), lastReadAt: 0 });
  await library.refreshBookNames();
  screens.toast('“My Wife is the Demonic Cult Leader” is done', 8000, { kind: 'done' });
  const node = document.getElementById('toast');
  const links = node.querySelectorAll('a.book-link');
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, 'My Wife is the Demonic Cult Leader');
  assert.equal(links[0].dataset.book, String(far));
  assert.equal(node.querySelectorAll('button').length, 0, 'a button beside it');
  assert.match(node.textContent, /“My Wife is the Demonic Cult Leader” is done/);
  links[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(node.hidden, true, 'the notice was left over the shelf');
  assert.ok(document.querySelector('[data-screen="library"]').hasAttribute('data-active'), 'not on the shelf screen');
  const tile = document.querySelector(`#shelf .tile[data-book="${far}"]`);
  assert.ok(tile, 'not on the shelf');
  assert.ok(tile.classList.contains('found'), 'not lit');
});

await t('in the list under the bell, and to a book in a hidden folder: that folder opened', async () => {
  screens.toast('Saved “6★가챠 캐릭터가 되었다” for later');
  screens.dismissToast();
  document.getElementById('notices-btn').hidden = false;
  document.getElementById('notices-btn').click();
  await new Promise((r) => setTimeout(r, 300));
  const link = [...document.querySelectorAll('#notices-list a.book-link')].find((a) => a.dataset.book === String(hidden));
  assert.ok(link, 'no link in the list');
  assert.equal(link.textContent, '6★가챠 캐릭터가 되었다');
  link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(document.getElementById('notices-sheet').hidden, true);
  assert.equal(document.getElementById('group-title').textContent, 'Secret/Deep');
  assert.ok(document.querySelector(`#shelf .tile[data-book="${hidden}"]`)?.classList.contains('found'));
  assert.equal((await store.settings()).shelfFolder, 'Secret/Deep');
});

await t('a book gone to the Bin since the notice: said so, the shelf left as it was', async () => {
  await library.refreshBookNames();
  screens.toast('“My Wife is the Demonic Cult Leader” is done', 8000);
  const link = document.querySelector('#toast a.book-link');
  assert.equal(link?.dataset.book, String(far));
  // Binned after the notice was painted.
  await store.put('books', { ...(await store.get('books', far)), binnedAt: Date.now() });
  const before = document.getElementById('group-title').textContent;
  link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(document.getElementById('group-title').textContent, before, 'the shelf was moved for a book not on it');
  assert.match(screens.notices()[0].text, /That book is not on the shelf any more/);
});

await t('the underline is the gradient, each line of a wrapped name whole; no button', async () => {
  const css = read('app/src/main/assets/www/css/app.css');
  assert.match(css, /\.book-link \{[^}]*background-image: var\(--grad-across, linear-gradient\(90deg, var\(--grad-from, var\(--accent-300\)\), var\(--grad-to, var\(--accent\)\)\)\);[^}]*background-size: 100% 2px;[^}]*box-decoration-break: clone;/);
  assert.match(css, /\.tile\.found \.tile-cover \{ animation: tile-found/);
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /screens\.setBookLinks\(\{\s*find: \(text\) => library\.bookNamesIn\(text\),\s*open:/);
  assert.match(app, /screens\.putNoticeText\(words, entry\.text\);/);
});

await t('while a book is open, a notice that pops up stays as it always was: words, put away by a tap; the list links', async () => {
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /inPopup: \(\) => current !== 'reader',/);
  // The list opens at once, not after the names are found again.
  assert.match(app, /function openNotices\(\) \{[\s\S]{0,300}paintNotices\(\);\s*\/\/[^\n]*\n\s*library\.refreshBookNames\(\)\.then\(\(\) => \{ if \(!sheet\.hidden\) paintNotices\(\); \}\)/);
  let reading = true;
  const opened = [];
  screens.setBookLinks({ find: (text) => library.bookNamesIn(text), open: (id) => opened.push(id), inPopup: () => !reading });
  await store.put('books', { ...(await store.get('books', far)), binnedAt: 0 });
  await library.refreshBookNames();
  screens.dismissToast();
  screens.toast('“My Wife is the Demonic Cult Leader” is done', 8000);
  const node = document.getElementById('toast');
  assert.equal(node.querySelectorAll('a').length, 0, 'a link in a notice over the page being read');
  assert.equal(node.textContent, '“My Wife is the Demonic Cult Leader” is done');
  node.click();
  assert.equal(node.hidden, true, 'a tap no longer puts it away');
  assert.deepEqual(opened, []);
  // Several at once, too.
  screens.toast('“My Wife is the Demonic Cult Leader” is done', 8000, { kind: 'done' });
  screens.toast('Another', 8000);
  assert.equal(node.querySelectorAll('a').length, 0);
  screens.dismissToast();
  // The list, opened on purpose: the name a link there, reading or not.
  const row = document.createElement('span');
  screens.putNoticeText(row, '“My Wife is the Demonic Cult Leader” is done');
  assert.equal(row.querySelectorAll('a.book-link').length, 1);
  // Off the book: the notice that pops up links again.
  reading = false;
  screens.dismissToast();
  screens.toast('“My Wife is the Demonic Cult Leader” is done again', 8000);
  assert.equal(node.querySelectorAll('a.book-link').length, 1);
  node.querySelector('a.book-link').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  assert.deepEqual(opened, [far]);
});

console.log(`\n${pass} notice-link checks passed`);
process.exit(0);
