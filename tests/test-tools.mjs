/* The things done to a book rather than inside one.
 *
 * The bin, the floating chapter pad, smaller copies on the way out, building
 * onto a book already on the shelf, and the two crashes that came of a
 * control wearing the router's attribute.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot } from './harness.mjs';

const window = await boot();
window.URL.createObjectURL = globalThis.URL.createObjectURL = () => 'blob:stub/0';
window.URL.revokeObjectURL = globalThis.URL.revokeObjectURL = () => {};

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('app/src/main/assets/www/index.html');
const css = read('app/src/main/assets/www/css/app.css');
const app = read('app/src/main/assets/www/js/app.js');
const panels = read('app/src/main/assets/www/js/panels.js');
const activity = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');

const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
const shrink = await import(new URL('../app/src/main/assets/www/js/shrink.js', import.meta.url).href);

let pass = 0;
const t = async (name, fn) => { await fn(); console.log('  ok  ' + name); pass++; };

const rule = (selector) => {
  const at = css.indexOf(`${selector} `);
  const start = css.indexOf('{', at === -1 ? css.indexOf(selector) : at);
  return css.slice(start, css.indexOf('}', start));
};

let seed = 0;
const aBook = (fields = {}) => store.add('books', {
  title: `Book ${++seed}`, fingerprint: `tool:${seed}`, addedAt: seed, ...fields,
});

/* ── the bin ─────────────────────────────────────────────────────────── */

console.log('the bin');

await t('deleting takes a book off the shelf without destroying it', async () => {
  const id = await aBook({ folder: 'Manhwa', percent: 0.4 });
  await store.put('chapters', { bookId: id, index: 0, title: 'One', html: '<p>hi</p>', words: 1 });

  assert.equal(await library.binBooks([id]), 1);

  const book = await store.get('books', id);
  assert.ok(book, 'the book was destroyed by a delete that should be reversible');
  assert.ok(library.isBinned(book));
  // Everything it had is still there: that is what makes the first step worth
  // having, and what the second step is for.
  assert.equal((await store.byIndex('chapters', 'bookId', id)).length, 1);
  assert.equal(book.folder, 'Manhwa');
  assert.equal(book.percent, 0.4);
});

await t('a binned book is off the shelf and out of its folder count', async () => {
  const id = await aBook({ folder: 'Fiction' });
  const before = (await library.folderCounts()).find((f) => f[0] === 'Fiction')?.[1] || 0;
  await library.binBooks([id]);
  const after = (await library.folderCounts()).find((f) => f[0] === 'Fiction')?.[1] || 0;
  assert.equal(after, before - 1, 'the bin still counts towards its folder');

  const shelf = read('app/src/main/assets/www/js/library.js');
  assert.match(shelf, /!b\.binnedAt/, 'renderShelf does not filter the bin out');
});

await t('binning twice does not move the clock a second time', async () => {
  const id = await aBook();
  await library.binBooks([id]);
  const first = (await store.get('books', id)).binnedAt;
  assert.equal(await library.binBooks([id]), 0);
  assert.equal((await store.get('books', id)).binnedAt, first,
    'a second delete reset how long it had been in the bin');
});

await t('putting a book back returns it with everything it had', async () => {
  const id = await aBook({ folder: 'Manga', status: 'reading' });
  await store.addMark({ bookId: id, kind: 'highlight', chapterIndex: 0, anchor: 2, end: 5 });
  await library.binBooks([id]);
  assert.equal(await library.restoreBooks([id]), 1);

  const book = await store.get('books', id);
  assert.equal(library.isBinned(book), false);
  assert.equal(book.folder, 'Manga');
  assert.equal(book.status, 'reading');
  assert.equal((await store.byIndex('marks', 'bookId', id)).length, 1);
});

await t('the bin lists newest first', async () => {
  const older = await aBook();
  const newer = await aBook();
  await library.binBooks([older]);
  await new Promise((r) => setTimeout(r, 2));
  await library.binBooks([newer]);

  const binned = await library.binnedBooks();
  const at = binned.findIndex((b) => b.id === newer);
  const then = binned.findIndex((b) => b.id === older);
  assert.ok(at < then, 'what you just deleted is what you are most likely after');
});

await t('deleting for good is the only step that frees anything', async () => {
  const id = await aBook();
  await store.put('chapters', { bookId: id, index: 0, title: 'One', html: '<p>x</p>', words: 1 });
  await store.put('images', { bookId: id, href: 'a.png', order: 0, chapterIndex: 0, blob: new Blob(['a']) });
  await library.binBooks([id]);

  assert.equal((await store.byIndex('images', 'bookId', id)).length, 1,
    'the bin threw the pictures away, so putting it back was never possible');

  await library.destroyBooks([id]);
  assert.equal(await store.get('books', id), undefined);
  assert.equal((await store.byIndex('chapters', 'bookId', id)).length, 0);
  assert.equal((await store.byIndex('images', 'bookId', id)).length, 0);
});

await t('the bin survives a backup and a restore', async () => {
  assert.ok(read('app/src/main/assets/www/js/store.js').includes("'binnedAt', 'coverBlur'"),
    'neither the bin nor a blurred cover is carried in a backup');

  const id = await aBook({ fingerprint: 'bin-backup' });
  await library.binBooks([id]);
  const backup = await store.exportBackup();
  const saved = backup.books.find((b) => b.fingerprint === 'bin-backup');
  assert.ok(saved.binnedAt, 'the backup does not record that it was in the bin');

  // And absent means "was not in the bin" rather than "leave it alone": a
  // book put back after the backup was made must not come out of a restore
  // still binned.
  await library.restoreBooks([id]);
  await store.importBackup({ ...backup, books: [{ fingerprint: 'bin-backup', title: 'x' }] });
  assert.equal(library.isBinned(await store.get('books', id)), false);
});

await t('the bin has a seat on the bar and a screen of its own', async () => {
  assert.match(html, /data-screen="bin"/);
  assert.match(html, /data-go="bin"/);
  assert.match(app, /case 'bin': return purgeSuperseded\(\)\.catch\(\(\) => 0\)\.then\(renderBin\)/);
  // Deleting for good is asked for in full, because it is the one delete in
  // the app that cannot be undone.
  assert.match(app, /cannot be undone/);
  assert.match(app, /Delete for good/);
});

/* ── the chapter pad ─────────────────────────────────────────────────── */

console.log('\nthe chapter pad');

await t('it is off, locked and vertical until asked otherwise', async () => {
  const pad = store.DEFAULT_SETTINGS.chapterPad;
  assert.equal(pad.on, false);
  // Locked matters most: an unlocked control over the page moves every time
  // you meant to press it.
  assert.equal(pad.locked, true);
  assert.equal(pad.vertical, true, 'up is the next chapter');
});

await t('it is placed in percentages, so rotation does not lose it', async () => {
  const paint = app.slice(app.indexOf('function paintChapterPad'),
    app.indexOf('function wireChapterPad'));
  assert.match(paint, /pad\.style\.left = `\$\{[^`]*\}%`/);
  assert.match(paint, /pad\.style\.top = `\$\{[^`]*\}%`/);
  // And clamped, so it can never be dragged off the screen it lives on.
  assert.match(paint, /Math\.max\(2, Math\.min\(98/);
  assert.match(paint, /Math\.max\(6, Math\.min\(94/);
});

await t('the pad turns pages, so the footer keeps its chapter pair', async () => {
  const paint = app.slice(app.indexOf('function paintChapterPad'),
    app.indexOf('function wireChapterPad'));
  assert.match(paint, /el\('chapter-prev'\)\.hidden = false/);
  assert.match(paint, /el\('chapter-next'\)\.hidden = false/);
  assert.match(html, /id="pad-next" title="Next page"/);
  assert.match(html, /id="pad-prev" title="Previous page"/);
});

await t('copy chapter stays in the footer', async () => {
  // Copying is done with two hands, so that one does not move.
  const pad = html.slice(html.indexOf('id="chapter-pad"'), html.indexOf('id="edge-hint"'));
  assert.ok(!pad.includes('copy-chapter'), 'the copy button was dragged onto the pad');
  assert.match(html, /class="copy-row"[\s\S]*id="copy-chapter"/);
});

await t('only the grip drags it, and only while unlocked', async () => {
  const from = app.indexOf('function wireChapterPad');
  const wire = app.slice(from, app.indexOf('/* \u2500\u2500 annotating', from));
  assert.match(wire, /const grip = el\('pad-grip'\)/);
  assert.match(wire, /grip\.addEventListener\('touchmove'/);
  assert.match(wire, /locked !== false\) return/);
  // Dragging by a button means every imprecise press moves what you meant to
  // press, so the grip is the only handle.
  assert.ok(!/pad-next'\)\.addEventListener\('touchmove/.test(wire));
  assert.match(rule('.chapter-pad.locked .pad-grip'), /pointer-events:\s*none/);
});

await t('it can be flipped to either side in one tap', async () => {
  assert.match(panels, /\['left', 'Left', 12\], \['right', 'Right', 88\]/);
  // The side follows the pad when it is dragged, so Settings never disagrees
  // with where it actually is.
  assert.match(app, /side: x < 50 \? 'left' : 'right'/);
});

await t('the pad and the notice both belong to the reader only', async () => {
  assert.match(app, /if \(name !== 'reader'\) \{ hideEdgeHint\(\); el\('chapter-pad'\)\.hidden = true; \}/);
});

/* ── the chapter edge ────────────────────────────────────────────────── */

console.log('\nthe chapter edge');

await t('the notice is read-through and never takes the tap', async () => {
  assert.match(html, /id="edge-hint"/);
  const hint = rule('.edge-hint');
  // The next tap is the one that turns the chapter.
  assert.match(hint, /pointer-events:\s*none/);
  // Transparent only where the blur that makes it legible exists; opaque
  // otherwise, which is the pattern the toast already uses.
  assert.match(css, /@supports \(backdrop-filter[^}]*\{\s*\.edge-hint/s);
});

await t('reaching the end of a chapter no longer raises a toast', async () => {
  const at = app.indexOf('async function atChapterEdge');
  const edge = app.slice(at, app.indexOf('/* \u2500\u2500 annotating', at));
  assert.match(edge, /showEdgeHint\(/);
  assert.ok(!/toast\(.*tap again/.test(edge),
    'the opaque slab over the last lines of the chapter is still there');
});

/* ── smaller copies ──────────────────────────────────────────────────── */

console.log('\nsmaller copies');

await t('the sizes are named for what they are for', async () => {
  assert.deepEqual(Object.keys(shrink.SIZES), ['full', 'smart', 'small']);
  assert.equal(shrink.SIZES.full.edge, 0, 'full size must touch nothing');
  assert.ok(shrink.SIZES.small.edge < shrink.sizeFor('screen').edge);
  assert.ok(shrink.SIZES.smart.smart);
  assert.match(shrink.describeSize('screen'), /1400/);
  assert.equal(shrink.describeSize('full'), 'full size');
});

await t('a picture is given back untouched wherever shrinking would not help', async () => {
  const gif = new Blob(['x'.repeat(400)], { type: 'image/gif' });
  // An animation re-encoded comes back as one frame.
  assert.equal(await shrink.shrinkPicture(gif, { edge: 100 }), gif);

  const png = new Blob(['x'.repeat(400)], { type: 'image/png' });
  // No target is no work.
  assert.equal(await shrink.shrinkPicture(png, { edge: 0 }), png);
  // And anything that will not decode keeps its original rather than failing
  // the export at that page.
  assert.equal(await shrink.shrinkPicture(png, { edge: 100 }), png);
});

await t('sizes read as bytes somebody can judge', async () => {
  assert.equal(shrink.describeSaving(900), '900 B');
  assert.equal(shrink.describeSaving(2048), '2 kB');
  assert.equal(shrink.describeSaving(5 * 1024 * 1024), '5.0 MB');
});

await t('the export writes a copy and never edits the book', async () => {
  const epub = read('app/src/main/assets/www/js/epub.js');
  // Full size touches nothing; an earlier size (Large, Screen) is still known, to carry an export on at it.
  assert.match(epub, /const wanted = size && size !== 'full' && sizeFor\(size\) \? sizeFor\(size\) : null;/);
  assert.match(epub, /await shrinkPicture\(image\.blob, wanted\)/);
  // Nothing is written back to the images store on the way out.
  const writing = epub.slice(epub.indexOf('const renamed = new Map()'));
  assert.ok(!/store\.put/.test(writing), 'exporting modified the stored book');
  assert.match(html, /id="export-size"/);
});

await t('a smaller copy says how much smaller', async () => {
  // The saving is the whole reason it was asked for, and on line art it can
  // come out near zero -- which is worth knowing rather than assuming.
  assert.match(read('app/src/main/assets/www/js/epub.js'), /name: `\$\{safeName\(book\.title\)\}\.epub`, saved/);
  assert.match(app, /shrink\.describeSaving\(saved\)/);
});

/* ── building onto a book ────────────────────────────────────────────── */

console.log('\nbuilding onto a book');

await t('a book on the shelf goes into the workshop as a part', async () => {
  build.clear();
  const id = await aBook({ title: 'Volume one', chapters: 3 });
  const book = await store.get('books', id);

  build.addBook(book);
  const [part] = build.contents();
  assert.equal(part.bookId, id);
  assert.equal(part.name, 'Volume one');
  assert.match(build.describe(part), /From the shelf · 3 chapters/);
  assert.equal(build.hasBook(id), true);
});

await t('it is a part like any other: movable, droppable, mixable', async () => {
  build.clear();
  const id = await aBook({ title: 'Shelf book' });
  build.addBook(await store.get('books', id));
  build.addBook(await store.get('books', await aBook({ title: 'Second' })));

  const [first] = build.contents();
  build.move(first.id, 1);
  assert.equal(build.contents()[1].name, 'Shelf book');
  build.drop(first.id);
  assert.equal(build.contents().length, 1);
  build.clear();
});

await t('building onto a book leaves the book alone', async () => {
  const id = await aBook({ title: 'Original', chapters: 1 });
  await store.put('chapters', {
    bookId: id, index: 0, title: 'One', words: 2, html: '<p>The first part.</p>',
  });

  build.clear();
  build.addBook(await store.get('books', id));
  const { book } = await build.build({ title: 'Original and more' });

  assert.notEqual(book.id, id, 'building wrote over the book it was built from');
  assert.equal((await store.byIndex('chapters', 'bookId', id)).length, 1);
  assert.equal(book.chapters, 1);
  assert.equal(book.builtFrom[0].bookId, id, 'the result does not record where it came from');
  build.clear();
});

await t('pages taken out of a book stay out of what is built onto it', async () => {
  const source = read('app/src/main/assets/www/js/build.js');
  assert.match(source, /async function readShelfBook/);
  assert.match(source, /filter\(\(image\) => !image\.removed\)/);
});

await t('it is reachable from the book rather than from the workshop', async () => {
  assert.match(app, /async function buildOnto\(book\)/);
  assert.match(app, /'Build onto this book'/);
  // Already in the build is said rather than silently added twice.
  assert.match(app, /already in the build/);
});

/* ── the two blank screens ───────────────────────────────────────────── */

console.log('\nthe blank screen');

await t('the jump button no longer wears the router attribute', async () => {
  const screens = read('app/src/main/assets/www/js/screens.js');
  // data-go with no value read as "go to the screen called nothing", which
  // switched the current screen off, found none to switch on, and left the
  // app a blank page.
  assert.match(screens, /data-goto-page>Go to page/);
  assert.ok(!/data-go>/.test(screens), 'a valueless data-go is back');
  assert.ok(!/data-go>/.test(html), 'a valueless data-go is in the markup');
});

await t('the router refuses to navigate to a screen that is not there', async () => {
  assert.match(app, /\[data-go\]:not\(\[data-go=""\]\)/);
  assert.match(app, /if \(name && screenNode\(name\)\)/);
  // And show() guards too, so the blank page is not one typo away.
  const show = app.slice(app.indexOf('async function show(name'), app.indexOf('async function enter'));
  assert.match(show, /if \(!screenNode\(name\)\) return;/);
});

await t('a dead renderer rebuilds the view instead of killing the app', async () => {
  assert.match(activity, /public boolean onRenderProcessGone/);
  assert.match(activity, /private void rebuildWebView/);
  // The dead one is detached and destroyed: left attached it is a zombie view
  // with live bridges, which is worse than the crash.
  assert.match(activity, /removeView\(dead\)/);
  assert.match(activity, /dead\.destroy\(\)/);
  // And it says what happened, once there is somewhere to say it.
  assert.match(activity, /pendingNotice/);
  assert.match(app, /notice\(message\)/);
});

/* ── the panes and the pad, drawn rather than described ──────────────────
 *
 * A settings pane that wiped itself, a slider drawn invisible, a control that
 * existed and could not be reached: every one of those passed a source check
 * and failed on the phone. These render the real thing and look at what came
 * out.
 */

console.log('\nwhat actually gets drawn');

const el = (id) => document.getElementById(id);
const tap = (node) => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

const behaviourPane = async () => {
  const panelsMod = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  await panelsMod.openSettings(() => {});
  const tab = [...el('settings-strip').children].find((b) => /behaviour/i.test(b.textContent));
  tap(tab);
  await settle();
  return el('settings-body');
};

await t('the pad controls appear without wiping the pane they are in', async () => {
  await store.saveSettings({
    chapterPad: { on: true, x: 88, y: 64, scale: 1, vertical: true, locked: false, side: 'right' },
  });
  const body = await behaviourPane();
  const text = body.textContent;

  for (const want of ['Page buttons', 'Float them over the page', 'Up is the next page',
    'Side', 'Size', 'Down the page', 'Put it back where it started']) {
    assert.ok(text.includes(want), `the pane has no "${want}"`);
  }

  /* And everything that was already there is still there.
   *
   * A mid-render `body.innerHTML = ...` once discarded everything appended
   * above it, so several settings had never been visible at all. */
  for (const kept of ['Page turning', 'Pictures', 'At the end of a chapter', 'Streaks', 'Screen']) {
    assert.ok(text.includes(kept), `adding the pad controls wiped "${kept}"`);
  }

  // Native range inputs, not boxes built out of pseudo-elements: the hand-drawn
  // kind came out invisible on WebViews that do not apply them.
  const ranges = [...body.querySelectorAll('input[type="range"]')];
  assert.ok(ranges.length >= 6, `only ${ranges.length} sliders drawn`);
});

await t('the pad controls collapse when the pad is off', async () => {
  await store.saveSettings({
    chapterPad: { on: false, x: 88, y: 64, scale: 1, vertical: true, locked: true, side: 'right' },
  });
  const text = (await behaviourPane()).textContent;
  assert.ok(text.includes('Float them over the page'));
  assert.ok(!text.includes('Put it back where it started'),
    'controls for a pad that is not on are still showing');
});

await t('the pad is drawn on the reader, where it was put, and turns pages on into chapters', async () => {
  const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);
  await import(new URL('../app/src/main/assets/www/js/app.js', import.meta.url).href);

  await store.saveSettings({
    chapterPad: { on: true, x: 12, y: 40, scale: 1.3, vertical: true, locked: false, side: 'left' },
  });

  const id = await aBook({ title: 'Padded' });
  for (let i = 0; i < 4; i++) {
    await store.put('chapters', {
      bookId: id, index: i, title: `Chapter ${i + 1}`, words: 20,
      html: `<p>Chapter ${i + 1} runs on for a sentence so there is something to turn.</p>`,
    });
  }

  // The app draws its own shelf, so the tile carries the app's own handler.
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'folders'));
  await settle();
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'library'));
  await settle(300);

  const tile = document.querySelector(`[data-book="${id}"]`);
  assert.ok(tile, 'the book is not on the shelf');
  tap(tile);
  await settle(500);
  assert.equal(document.body.dataset.view, 'reader');

  const pad = el('chapter-pad');
  assert.equal(pad.hidden, false, 'the pad was turned on and never appeared');
  assert.equal(pad.style.left, '12%');
  assert.equal(pad.style.top, '40%');
  assert.equal(pad.style.getPropertyValue('--pad-scale'), '1.3');
  assert.equal(pad.dataset.vertical, '', 'up is not the next chapter');
  assert.equal(pad.classList.contains('locked'), false);

  // It turns pages, so the footer keeps the chapter pair.
  assert.equal(el('chapter-prev').hidden, false);
  assert.equal(el('chapter-next').hidden, false);
  // And it knows where it is in the book: nothing before the first page.
  assert.equal(el('pad-prev').disabled, true, 'back is offered from the first page of the book');
  assert.equal(el('pad-next').disabled, false);

  // A chapter of several pages: onward is the next page, not the next chapter.
  // (jsdom lays nothing out, so the page count is given.)
  assert.equal(reader.state.chapterIndex, 0);
  reader.state.pageCount = 3;
  tap(el('pad-next'));
  await settle(300);
  assert.equal(reader.state.chapterIndex, 0, 'the pad skipped the rest of the chapter');
  assert.equal(reader.state.page, 1, 'the pad did not turn the page');
  assert.equal(el('pad-prev').disabled, false, 'back is not offered from the second page');
  tap(el('pad-prev'));
  await settle(300);
  assert.equal(reader.state.page, 0);

  // At the last page of a chapter, onward is the next chapter -- no "tap
  // again", which guards against stray taps on the text, not button presses.
  reader.state.pageCount = 1;
  tap(el('pad-next'));
  await settle(400);
  assert.equal(reader.state.chapterIndex, 1, 'the pad stops at the end of the chapter');
  // And back from the first page of a chapter is the end of the one before.
  tap(el('pad-prev'));
  await settle(400);
  assert.equal(reader.state.chapterIndex, 0);

  /* Pressed the way a finger presses it, not only clicked.
   *
   * The pad sits inside the page, so a touch on it used to reach the page's
   * own tap handler too -- on the right edge, the forward zone. Next turned
   * two pages and Previous none at all, and a click alone never showed it. */
  const host = el('page-host');
  const realRect = host.getBoundingClientRect;
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 800, width: 400, height: 800 });
  const press = async (button) => {
    const at = { clientX: 380, clientY: 500, identifier: 1, target: button };
    const touch = (type, list) => {
      const event = new window.Event(type, { bubbles: true });
      Object.defineProperty(event, 'touches', { value: list });
      Object.defineProperty(event, 'changedTouches', { value: [at] });
      button.dispatchEvent(event);
    };
    touch('touchstart', [at]);
    touch('touchend', []);
    tap(button);
    await settle(300);
  };
  try {
    reader.state.pageCount = 5;
    reader.goToPage(1);
    await settle(100);
    const turnBySideTap = (await store.settings()).turnBySideTap;
    await store.saveSettings({ turnBySideTap: true });
    await press(el('pad-next'));
    assert.equal(reader.state.page, 2, 'one press of Next did not turn exactly one page');
    await press(el('pad-prev'));
    assert.equal(reader.state.page, 1, 'one press of Previous did not turn exactly one page back');
    await store.saveSettings({ turnBySideTap });
  } finally {
    host.getBoundingClientRect = realRect;
  }
  assert.match(app, /const onControl = \(e\) => !!e\.target\?\.closest\?\.\('#chapter-pad, #edge-hint, \.paste-chapter'\)/);

  /* Held on the rail -- a long press on a word at the end of a line, to
   * highlight it -- is not a scrub. The rail used to jump on contact, so
   * highlighting near the margin threw the reader pages away. Only a drag
   * along it moves the book. */
  const rail = el('scrub-rail');
  const realRail = rail.getBoundingClientRect;
  rail.getBoundingClientRect = () => ({ left: 360, right: 386, top: 100, bottom: 700, width: 26, height: 600 });
  const railTouch = (type, x, y) => {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    const at = { clientX: x, clientY: y, identifier: 2, target: rail };
    Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [at] });
    Object.defineProperty(event, 'changedTouches', { value: [at] });
    rail.dispatchEvent(event);
  };
  try {
    reader.state.pageCount = 5;
    reader.goToPage(1);
    await settle(100);
    railTouch('touchstart', 373, 650);
    await settle(700);                       // held, as a long press is
    railTouch('touchmove', 375, 652);        // the slight drift of a held finger
    railTouch('touchend', 375, 652);
    await settle(100);
    assert.equal(reader.state.page, 1, 'a press held on the rail moved the book');
    assert.equal(el('scrub-bubble').hidden, true);

    // A drag along it still scrubs.
    railTouch('touchstart', 373, 120);
    for (const y of [140, 300, 500, 690]) railTouch('touchmove', 373, y);
    assert.equal(el('scrub-bubble').hidden, false, 'dragging the rail shows nothing');
    railTouch('touchend', 373, 690);
    await settle(100);
    assert.equal(reader.state.page, 4, 'a drag down the rail did not move through the chapter');
    assert.equal(el('scrub-bubble').hidden, true);
  } finally {
    rail.getBoundingClientRect = realRail;
  }

  /* Dragging cannot be driven here: jsdom has no layout, so a synthetic touch
   * carries no coordinates to drag by. The grip being the only handle, and
   * the lock stopping it, are checked against the source above. */
});

await t('search does not find deleted books', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const screensMod = await import(new URL('../app/src/main/assets/www/js/screens.js', import.meta.url).href);
  const kept = await aBook({ title: 'Quillfeather Kept' });
  const gone = await aBook({ title: 'Quillfeather Gone' });
  await library.binBooks([gone]);
  screensMod.initFind(() => {}, false);
  el('find-input').value = 'Quillfeather';
  el('find-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  await settle(450);
  const found = [...el('find-results').querySelectorAll('[data-book]')].map((n) => Number(n.dataset.book));
  assert.ok(found.includes(kept), 'the book on the shelf was not found');
  assert.ok(!found.includes(gone), 'a deleted book was found');
  // Nor counted in its folder, nor caught by Select all, nor grouped.
  const panelsSource = read('app/src/main/assets/www/js/panels.js');
  assert.match(panelsSource, /const visible = books\.filter\(\(b\) => onShelf\(b\)/);
  assert.match(app, /library\.shownOnShelf\.has\(book\.id\)/);
  const screensSource = read('app/src/main/assets/www/js/screens.js');
  // (A hidden folder's book found by its title is held to the same, in hiddenBooks.)
  assert.equal((screensSource.match(/!b\.binnedAt/g) || []).length, 4);
});


await t('a status set by hand holds until the book is next read, then reading takes over', async () => {
  const lib = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const id = await aBook({ title: 'Statusful', lastReadAt: 5, status: 'onHold' });
  let book = await store.get('books', id);
  assert.equal(lib.statusOf(book), 'onHold', 'what was set does not show');
  assert.equal(lib.statusIsPinned(book), true);

  // Opening it is not reading it: still on hold.
  await store.queuePosition({ bookId: id, chapterIndex: 0, offset: 0, percent: 0.2 });
  await store.flushPosition();
  book = await store.get('books', id);
  assert.equal(lib.statusOf(book), 'onHold', 'merely opening the book undid the status');

  // Reading it is.
  await store.markRead(id);
  book = await store.get('books', id);
  assert.equal(book.status, undefined, 'the status stayed set after reading');
  assert.equal(lib.statusOf(book), 'reading');
  assert.equal(lib.statusIsPinned(book), false);

  // Marked finished, it stays finished when read again: the mark is kept in
  // the dates, not only in the status that reading lets go of.
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  const set = app.slice(app.indexOf('function setStatusOn'), app.indexOf('async function applyStatus'));
  assert.match(set, /status === 'finished'\) \{ book\.finishedAt = book\.finishedAt \|\| Date\.now\(\); book\.percent = 1; \}/);
  assert.match(set, /reader\.noteStatusSet\(book\.id\)/);
  book.status = 'finished'; book.finishedAt = 7; book.percent = 1;
  await store.put('books', book);
  await store.markRead(id);
  assert.equal(lib.statusOf(await store.get('books', id)), 'finished');

  // Every way of setting one goes through it -- one book, a bundle, several.
  assert.match(app, /if \(pickedStatus !== undefined\) setStatusOn\(book, pickedStatus\)/);
  assert.match(app, /if \(pickedStatus !== undefined\) setStatusOn\(edition, pickedStatus\)/);
  assert.match(app, /for \(const book of books\) \{\s*setStatusOn\(book, status\)/);
  // Details is left on Automatic, and says what the status is now.
  assert.match(app, /chip\.setAttribute\('aria-pressed', String\(value === null\)\)/);
  assert.match(app, /as you set it, until you next read it/);
  await library.binBooks([id]);
});

await t('tags: one of each, spelled as the list spells them, and found by search', async () => {
  const tg = await import(new URL('../app/src/main/assets/www/js/tags.js', import.meta.url).href);
  const screensMod = await import(new URL('../app/src/main/assets/www/js/screens.js', import.meta.url).href);
  // The list: every kind from the directory, the Chinese table left out, each tag once.
  assert.equal(tg.TAG_GROUPS.length, 16);
  const all = tg.TAG_GROUPS.flatMap(([, list]) => list);
  assert.equal(new Set(all.map(tg.tagKey)).size, all.length, 'a tag is listed twice');
  assert.ok(!all.some((t) => /[一-鿿]/.test(t)), 'a Chinese tag got in');
  assert.ok(all.includes('Slow Burn') && all.includes('Kingdom Building') && all.includes('LitRPG'));
  // Typed any which way, a listed tag is the listed tag; anything else is kept as typed.
  assert.equal(tg.normaliseTag('  slow-burn '), 'Slow Burn');
  assert.equal(tg.normaliseTag('litrpg'), 'LitRPG');
  assert.equal(tg.normaliseTag('cozy vibes'), 'cozy vibes');
  assert.deepEqual(tg.uniqueTags(['System', 'system', ' SYSTEM ', '', 'Harem']), ['System', 'Harem']);
  assert.deepEqual(tg.tagsOf({ tags: 'Fantasy, Harem' }), ['Fantasy', 'Harem']);
  assert.ok(tg.sameTags(['Harem', 'Fantasy'], ['fantasy', 'harem']));

  // Search: the Tags scope finds books with every tag picked.
  const a = await aBook({ title: 'Tagged A', tags: ['Slow Burn', 'Regression'] });
  const b = await aBook({ title: 'Tagged B', tags: ['Slow Burn', 'Harem'] });
  const c = await aBook({ title: 'Tagged C', tags: ['Fantasy'] });
  screensMod.initFind(() => {}, false);
  const scopes = [...el('find-scope').children];
  const tagScope = scopes.find((chip) => chip.textContent === 'Tags');
  assert.ok(tagScope, 'there is no Tags search');
  tagScope.click();
  await settle(300);
  const row = () => [...el('find-results').querySelectorAll('.find-tags .chip')];
  assert.ok(row().some((chip) => chip.textContent.startsWith('Slow Burn')), 'the shelf\'s tags are not offered');
  // Only tags in use are offered there -- not the long list.
  assert.ok(row().length < 20, `${row().length} tags offered`);
  const found = () => [...el('find-results').querySelectorAll('[data-book]')].map((n) => Number(n.dataset.book));
  row().find((chip) => chip.textContent.startsWith('Slow Burn')).click();
  await settle(300);
  assert.deepEqual(found().sort(), [a, b].sort());
  row().find((chip) => chip.textContent.startsWith('Harem')).click();
  await settle(300);
  assert.deepEqual(found(), [b], 'a second tag did not narrow it');
  el('find-scope').firstElementChild.click();   // Everything
  el('find-input').value = 'regression';
  el('find-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  await settle(450);
  assert.ok(found().includes(a), 'Everything does not search tags');
  await library.binBooks([a, b, c]);
});

await t('tags are set from Details, for one book, a bundle, or several', async () => {
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  // One book: its own tags and a button; the list is in its own sheet.
  assert.match(app, /add\.textContent = tagList\.length \? '＋ Tags…' : '＋ Add tags…'/);
  assert.match(app, /if \(tagsChanged\) book\.tags = tagList/);
  // A bundle's other editions get what was added and lose what was taken off.
  assert.match(app, /if \(tagsChanged\) edition\.tags = retag\(edition, tagList, startTags\)/);
  // Several: take one off all of them, or put more on all of them.
  assert.match(app, /const next = tags\.uniqueTags\(\[\.\.\.kept, \.\.\.adding\]\)/);
  // Back shuts the picker before anything else.
  assert.match(app, /if \(tags\.closeTagPicker\(\)\) return true;/);
  const src = fs.readFileSync(new URL('../app/src/main/assets/www/js/tags.js', import.meta.url), 'utf8');
  // The long list stays out of the way: folded until searched, capped when it is.
  assert.match(src, /section\(label, tags\.filter\(fits\), \{ open: searching \|\| tags === SERIAL_TAGS, cap: searching \? 8 : Infinity \}\)/);
});

await t('serialisation tags: their own kind, first, one at a time; a book of many tags shows a few', async () => {
  const tg = await import(new URL('../app/src/main/assets/www/js/tags.js', import.meta.url).href);
  assert.deepEqual(tg.TAG_GROUPS[0], ['Serialisation', ['Ongoing', 'Completed', 'Hiatus', 'Season Break', 'Dropped', 'Axed']]);
  assert.equal(tg.normaliseTag('season-break'), 'Season Break');
  assert.ok(tg.isSerialTag('completed') && !tg.isSerialTag('Fantasy'));
  assert.deepEqual(tg.serialFirst(['Fantasy', 'Harem', 'Completed']), ['Completed', 'Fantasy', 'Harem']);

  // In the picker: open where the other kinds are folded, and picking one takes off the one it had.
  const picking = tg.openTagPicker({ chosen: ['Fantasy', 'Ongoing'], used: [] });
  const groups = [...el('tag-list').querySelectorAll('.tag-group')];
  const serial = groups.find((g) => g.querySelector('summary').textContent.startsWith('Serialisation'));
  assert.ok(serial?.open, 'Serialisation folded');
  assert.ok(!groups.find((g) => g.querySelector('summary').textContent.startsWith('Genres')).open);
  [...serial.querySelectorAll('.tag-chip')].find((c) => c.textContent === 'Completed').click();
  const chosen = () => [...el('tag-chosen').querySelectorAll('.chip')].map((c) => c.textContent.replace(/\s+✕$/, ''));
  assert.deepEqual(chosen(), ['Completed', 'Fantasy']);
  assert.equal([...serial.querySelectorAll('.tag-chip')].find((c) => c.textContent === 'Ongoing').getAttribute('aria-pressed'), 'false');
  el('tag-done').click();
  assert.deepEqual(await picking, ['Fantasy', 'Completed']);

  // The search's tags: serialisation first after what is picked.
  const a = await aBook({ title: 'Serial A', tags: ['Fantasy', 'Harem', 'Ongoing'] });
  const b = await aBook({ title: 'Serial B', tags: ['Fantasy', 'Harem'] });
  const screensMod = await import(new URL('../app/src/main/assets/www/js/screens.js', import.meta.url).href);
  screensMod.initFind(() => {}, false);
  [...el('find-scope').children].find((chip) => chip.textContent === 'Tags').click();
  await settle(300);
  const first = el('find-results').querySelector('.find-tags .chip');
  assert.ok(first.textContent.startsWith('Ongoing'), first.textContent);
  el('find-scope').firstElementChild.click();   // back to Everything, for what follows
  await settle(300);
  await library.binBooks([a, b]);

  // Details: ten shown, serialisation first, the rest on asking -- unless there are only a couple more.
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  assert.match(app, /const DETAILS_TAGS = 10;/);
  assert.match(app, /const ordered = tags\.serialFirst\(tagList\);/);
  assert.match(app, /const shown = allTagsShown \|\| ordered\.length <= DETAILS_TAGS \+ 2 \? ordered : ordered\.slice\(0, DETAILS_TAGS\);/);
  assert.match(app, /fold\.textContent = allTagsShown \? 'Fewer' : `\$\{ordered\.length - shown\.length\} more`;/);
});

await t('a folder hidden from the shelf is only found under Folders', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const screensMod = await import(new URL('../app/src/main/assets/www/js/screens.js', import.meta.url).href);
  const panelsMod = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  const out = await aBook({ title: 'Brambleway Out', folder: 'Shelved' });
  const kept = await aBook({ title: 'Brambleway Kept', folder: 'Private' });
  const nested = await aBook({ title: 'Brambleway Nested', folder: 'Private/Old' });
  const lookalike = await aBook({ title: 'Brambleway Lookalike', folder: 'Private stuff' });

  // Nested folders go with the one they are in; a name that merely starts
  // the same does not.
  assert.equal(library.hiddenBy('Private/Old', ['Private']), 'Private');
  assert.equal(library.hiddenBy('Private stuff', ['Private']), null);
  assert.equal(library.hiddenBy('', ['Private']), null);

  await library.setFolderHidden('Private', true);
  const tiles = () => [...el('shelf').querySelectorAll('[data-book]')].map((n) => Number(n.dataset.book));
  const handlers = { onOpen() {}, onLongPress() {}, selection: new Set(), selecting: false };

  await library.renderShelf({ ...handlers, folder: null });
  let shown = tiles();
  assert.ok(shown.includes(out) && shown.includes(lookalike), 'the rest of the shelf went with it');
  assert.ok(!shown.includes(kept), 'a hidden folder is still on the shelf');
  assert.ok(!shown.includes(nested), 'a folder inside a hidden one is still on the shelf');
  assert.ok(!library.shownOnShelf.has(kept), '"select all" would reach a hidden book');

  // Opened from Folders, it shows what is in it.
  await library.renderShelf({ ...handlers, folder: 'Private' });
  shown = tiles();
  assert.ok(shown.includes(kept) && shown.includes(nested), 'opening the folder does not show its books');
  assert.ok(!shown.includes(out));

  // The shelf's search leaves it out too -- typed as much as this, less than most of its title.
  screensMod.initFind(() => {}, false);
  el('find-input').value = 'Bram';
  el('find-input').dispatchEvent(new window.Event('input', { bubbles: true }));
  await settle(450);
  const found = [...el('find-results').querySelectorAll('[data-book]')].map((n) => Number(n.dataset.book));
  assert.ok(found.includes(out));
  assert.ok(!found.includes(kept) && !found.includes(nested), 'search finds a hidden folder');

  // Unless enough of its title is typed right: 40% of it, every word in it -- then found, and said where.
  const findFor = async (text) => {
    el('find-input').value = text;
    el('find-input').dispatchEvent(new window.Event('input', { bubbles: true }));
    await settle(450);
    return [...el('find-results').querySelectorAll('[data-book]')].map((n) => Number(n.dataset.book));
  };
  assert.ok((await findFor('brambleway kep')).includes(kept), 'most of a hidden book\u2019s title typed right, not found');
  assert.match(el('find-results').textContent, /in Private \(hidden\)/);
  assert.ok(!(await findFor('kept')).includes(kept), 'a word of a hidden book\u2019s title found it');
  assert.ok(!(await findFor('brambleway kepx')).includes(kept), 'a hidden book found by a title typed wrong');
  assert.ok((await findFor('Brambleway Nested')).includes(nested));
  const sweet = { id: -1, title: "A Sweet Girl Won't Be Fooled By The Villainess" };
  // Two in five of its letters and numbers, typed right.
  assert.equal(library.TITLE_SHARE, 0.4);
  assert.equal(library.titleTyped(sweet, 'a sweet girl wont be fooled by'), true);   // 24 of 37
  assert.equal(library.titleTyped(sweet, 'a sweet girl wont be'), true);             // 16 of 37
  assert.equal(library.titleTyped(sweet, 'a sweet girl wont'), false);               // 14 of 37: just short
  assert.equal(library.titleTyped(sweet, 'sweet girl'), false);
  assert.equal(library.titleTyped(sweet, 'a sweet girl wont be foolex by'), false);
  assert.equal(library.titleTyped({ id: -2, title: '快穿女配：反派BOSS有毒' }, '快穿女配：反派BOSS'), true);
  assert.equal(library.titleTyped({ id: -2, title: '快穿女配：反派BOSS有毒' }, '有毒'), false);
  await findFor('');

  // Still listed under Folders, and marked.
  await panelsMod.openFolders(() => {});
  const rows = [...el('folders-list').querySelectorAll('.folder-row')];
  const row = (name) => rows.find((r) => r.querySelector('b')?.textContent === name);
  assert.ok(row('Private')?.classList.contains('off-shelf'), 'the hidden folder is not listed, or not marked');
  assert.match(row('Private').textContent, /Hidden from the shelf/);
  assert.match(row('Private/Old').textContent, /Hidden with “Private”/);
  assert.ok(!row('Private stuff').classList.contains('off-shelf'));

  // And back again.
  await library.setFolderHidden('Private', false);
  await library.renderShelf({ ...handlers, folder: null });
  assert.ok(tiles().includes(kept), 'showing it again did not put it back');
  await library.binBooks([out, kept, nested, lookalike]);
});

await t('a shelf of only hidden folders does not say there are no books', async () => {
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/library.js', import.meta.url), 'utf8');
  assert.match(app, /kept \? 'Nothing on the shelf' : 'No books yet'/);
  assert.match(app, /in folders hidden from the shelf\. They are under Folders/);
});

await t('a hidden folder is not what the app opens on', async () => {
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  const boot = app.slice(app.indexOf('async function boot()'));
  assert.match(boot, /library\.hiddenBy\(activeFolder, library\.hiddenFolderList\(settings\)\)[\s\S]{0,80}activeFolder = null/);
  // The choice is in the folder's own menu, both ways.
  assert.match(app, /'Hide from the shelf'/);
  assert.match(app, /'Show on the shelf'/);
  assert.match(app, /await library\.setFolderHidden\(target, showing\)/);
});
await t('a text file imported as one frozen block is read again when picked again', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const text = '第一章 开始\n他走了。\n第二章 回来\n她笑了。\n';
  const file = new File([text], 'frozen-novel.txt');
  // What the old reading of text left behind: the whole book in one paragraph.
  const old = await store.add('books', {
    title: 'frozen-novel', format: 'TXT', fingerprint: `frozen-novel.txt:${file.size}`, addedAt: 1, chapterCount: 1,
  });
  await store.put('chapters', { bookId: old, index: 0, title: 'Beginning', words: 1, html: `<p>${'字'.repeat(90 * 1024)}</p>` });
  const out = await library.importFiles([file], {});
  assert.equal(out.reread, 1, 'the frozen copy was kept instead of read again');
  assert.equal(out.added, 1);
  assert.equal(await store.get('books', old), undefined, 'the frozen copy is still there');
  const fresh = (await store.byIndex('books', 'fingerprint', `frozen-novel.txt:${file.size}`))[0];
  const chapters = await store.byIndex('chapters', 'bookId', fresh.id);
  assert.deepEqual(chapters.sort((a, b) => a.index - b.index).map((c) => c.title), ['第一章 开始', '第二章 回来']);
  // Picked a third time, the good copy is kept.
  const again = await library.importFiles([file], {});
  assert.equal(again.added, 0);
  assert.equal(again.already, 1);
});

await t('a chosen cover goes into the book: over its cover page, or in front as one', async () => {
  const covers = await import(new URL('../app/src/main/assets/www/js/coverpage.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const picture = (n) => new Blob([`cover ${n}`], { type: 'image/webp' });
  const words = (html) => html.replace(/<[^>]+>/g, '');
  const firstHtml = async (id) => parse.chapterHtml((await store.byIndex('chapters', 'bookId', id)).find((c) => c.index === 0));

  // A book that opens on its cover: the picture on that page is swapped.
  const comic = await aBook({ title: 'Opens on a cover', imageCount: 2 });
  await store.put('chapters', { bookId: comic, index: 0, title: 'One', words: 3, html: '<figure><img data-img="old.jpg"></figure><p>Once upon a time.</p>' });
  await store.put('images', { bookId: comic, href: 'old.jpg', order: 0, chapterIndex: 0, blob: new Blob(['old']) });
  assert.equal(await covers.placeCover(comic, picture(1)), 'swapped');
  let html = await firstHtml(comic);
  const first = (await store.get('books', comic)).coverPage.href;
  assert.match(html, new RegExp(`^<figure><img data-img="${first}"></figure><p>Once upon a time\\.</p>$`));
  assert.ok(first.startsWith('grimoire-cover/') && first.endsWith('.webp'));
  const kept = await store.get('images', [comic, first]);
  assert.ok(kept && kept.cover === true && kept.chapterIndex === 0, 'the picture is not among the book\'s own');
  assert.equal((await store.get('books', comic)).imageCount, 3);

  // Chosen again: it replaces the last choice instead of stacking up.
  await covers.placeCover(comic, picture(2));
  html = await firstHtml(comic);
  const second = (await store.get('books', comic)).coverPage.href;
  assert.equal((html.match(/<img/g) || []).length, 1);
  assert.ok(html.includes(second) && !html.includes(first));
  assert.equal(await store.get('images', [comic, first]), undefined, 'the replaced choice was left behind');
  assert.equal((await store.get('books', comic)).coverPage.swapped, 'old.jpg', 'the original was forgotten');

  // Removed: the book is as it came.
  assert.equal(await covers.placeCover(comic, null), 'removed');
  assert.equal(await firstHtml(comic), '<figure><img data-img="old.jpg"></figure><p>Once upon a time.</p>');
  assert.equal((await store.get('books', comic)).coverPage, undefined);
  assert.equal((await store.get('books', comic)).imageCount, 2);

  // A book that opens on words: a cover page goes in front, and moves no text,
  // so every mark and reading position counted in characters stays put.
  const novel = await aBook({ title: 'Opens on words' });
  const prose = '<h1>Chapter One</h1><p>It was a dark night.</p>';
  await store.put('chapters', { bookId: novel, index: 0, title: 'One', words: 6, html: prose });
  assert.equal(await covers.placeCover(novel, picture(3)), 'added');
  html = await firstHtml(novel);
  assert.match(html, /^<figure class="grimoire-cover"><img data-img="grimoire-cover\/[^"]+" alt="Cover"><\/figure><h1>/);
  assert.equal(words(html), words(prose), 'the cover page moved the text');
  await covers.placeCover(novel, null);
  assert.equal(await firstHtml(novel), prose);

  // It has a page of its own when reading, and in the exported book.
  assert.match(css, /body\[data-mode="paged"\] \.page-flow figure\.grimoire-cover \{\s*break-after: column/);
  assert.match(read('app/src/main/assets/www/js/epub.js'), /figure\.grimoire-cover \{[^}]*page-break-after: always/);
});

await t('Save in the details puts the cover into the book, and opening a book does not undo it', async () => {
  // Wired where the cover is chosen...
  assert.match(app, /await covers\.placeCover\(book\.id, newCover\)/);
  // ...and the book is never overwritten by an older copy of itself: the
  // shelf's tile record, written back on opening, brought the old cover back.
  const open = app.slice(app.indexOf('async function openBook'), app.indexOf('/* ── selection'));
  // On the book as stored, in one transaction -- and a book gone not written back from the tapped copy.
  assert.match(open, /await store\.update\('books', book\.id, \(current\) => \(\{ \.\.\.current, lastOpenedAt: Date\.now\(\) \}\)\);/);
  assert.ok(!/await store\.put\('books', book\);/.test(open), 'opening writes the tapped copy back');
  assert.match(app, /async function openDetails\(tapped, \{ editions = \[\] \} = \{\}\) \{[\s\S]{0,300}await store\.get\('books', tapped\.id\)/);
});

await t('a backup puts a chosen cover back into the book, not only onto the shelf', async () => {
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const id = await aBook({ title: 'Restored cover', fingerprint: 'restored-cover.epub:10' });
  await store.put('chapters', { bookId: id, index: 0, title: 'One', words: 2, html: '<p>Two words.</p>' });
  const report = await store.importBackup({
    format: 'grimoire-backup',
    version: 1,
    books: [{ fingerprint: 'restored-cover.epub:10', title: 'Restored cover', coverCustom: true }],
    covers: [{ fingerprint: 'restored-cover.epub:10', dataUrl: 'data:image/webp;base64,UklGRgAAAABXRUJQ' }],
    positions: [], marks: [],
  });
  assert.equal(report.covers, 1);
  const book = await store.get('books', id);
  assert.ok(book.coverPage?.href, 'the cover came back to the shelf only');
  const html = parse.chapterHtml((await store.byIndex('chapters', 'bookId', id))[0]);
  assert.ok(html.includes(book.coverPage.href));
});

await t('a backup from a library imported twice over: each book here gets its record, the furthest along', async () => {
  /* A library that held each book twice (it and a copy imported over it,
   * alike but for their files) restored into the books imported afresh: every
   * such title was left unmatched rather than guessed at -- a third put back,
   * and the books being read none at all. Measured on a real backup: 330 of
   * 844 books put back before, 809 after (the rest two books of one title,
   * added apart: still not guessed between). */
  const reading = await aBook({ title: 'Twice Read', fingerprint: '[9] Twice Read.epub:999' });
  const plain = await aBook({ title: 'Twice Unread', fingerprint: '[8] Twice Unread.epub:998' });
  const report = await store.importBackup({
    format: 'grimoire-backup', version: 1,
    books: [
      { fingerprint: 'Twice Read.epub:100', title: 'Twice Read', addedAt: 5, folder: 'kept', lastReadAt: 900, percent: 0.6 },
      { fingerprint: '[1] [1] Twice Read.epub:101', title: 'Twice Read', addedAt: 5, folder: 'kept', lastReadAt: 900, percent: 0.6 },
      // Added as a copy of it, but read less: not the one put back.
      { fingerprint: 'Twice Read (2).epub:102', title: 'Twice Read', addedAt: 5, folder: 'kept' },
      { fingerprint: 'Twice Unread.epub:200', title: 'Twice Unread', addedAt: 7, folder: 'other', status: 'onHold' },
      { fingerprint: '[2] Twice Unread.epub:201', title: 'Twice Unread', addedAt: 7, folder: 'other', status: 'onHold' },
    ],
    positions: [{ fingerprint: '[1] [1] Twice Read.epub:101', bookId: 1, chapterIndex: 3, anchor: 40, percent: 0.6, updatedAt: 900 }],
    covers: [], marks: [],
  });
  const read = await store.get('books', reading);
  assert.equal(read.lastReadAt, 900, 'the book being read was not put back');
  assert.equal(read.percent, 0.6);
  assert.equal(read.folder, 'kept');
  assert.equal((await store.get('positions', reading))?.chapterIndex, 3, 'its place was not put back');
  assert.equal((await store.get('books', plain)).status, 'onHold');
  // The copies are the same books: not said to be waiting for an import.
  assert.equal(report.missing, 0);
  assert.equal(report.copies, 3);
  // A bundle led by a copy is led by the book it was a copy of.
  const leader = await aBook({ title: 'Led Book', fingerprint: '[7] Led Book.epub:5' });
  const edition = await aBook({ title: 'Led Edition', fingerprint: 'Led Edition.epub:6' });
  await store.importBackup({
    format: 'grimoire-backup', version: 1,
    books: [
      { fingerprint: 'Led Book.epub:1', title: 'Led Book', addedAt: 3, folder: 'f' },
      { fingerprint: '[4] [4] Led Book.epub:2', title: 'Led Book', addedAt: 3, folder: 'f', lastReadAt: 50 },
      { fingerprint: 'Led Edition.epub:6', title: 'Led Edition', bundleLeader: 'Led Book.epub:1' },
    ],
    positions: [], covers: [], marks: [],
  });
  assert.equal((await store.get('books', edition)).bundleId, leader, 'a bundle led by a copy was not joined');
});

await t('a restore never takes a book back: read since the backup, it keeps its own place and shelf', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const now = Date.now();
  const DAY = 86400000;
  const backup = (over = {}) => ({
    format: 'grimoire-backup', version: 1,
    books: [{ fingerprint: 'Since.epub:1', title: 'Read Since', folder: 'kept', lastReadAt: now - 20 * DAY, percent: 0.2, status: 'onHold', heldAt: now - 10 * DAY, heldAutomatically: true, ...over }],
    positions: [{ fingerprint: 'Since.epub:1', bookId: 1, chapterIndex: 2, anchor: 0, percent: 0.2, updatedAt: now - 20 * DAY }],
    covers: [], marks: [],
  });
  // Read here since: its own reading kept, its place too; the rest (the folder) from the backup.
  const id = await aBook({ title: 'Read Since', fingerprint: 'Since.epub:1', lastReadAt: now - DAY, percent: 0.7 });
  await store.put('positions', { bookId: id, chapterIndex: 9, anchor: 0, percent: 0.7, updatedAt: now - DAY });
  await store.importBackup(backup());
  let book = await store.get('books', id);
  assert.equal(book.percent, 0.7, 'taken back to the backup');
  assert.equal(library.statusOf(book), 'reading', 'put On hold by an older backup');
  assert.equal(book.folder, 'kept');
  assert.equal((await store.get('positions', id)).chapterIndex, 9, 'its place taken back');
  // Not read since: as backed up -- On hold, by the app, and said so.
  const other = await aBook({ title: 'Not Since', fingerprint: 'NotSince.epub:1' });
  await store.importBackup({ ...backup({ fingerprint: 'NotSince.epub:1', title: 'Not Since' }), positions: [] });
  book = await store.get('books', other);
  assert.equal(book.status, 'onHold');
  assert.equal(book.heldAutomatically, true, 'a hold by the app restored as one by hand');
  // Backups carry it.
  const out = await store.exportBackup();
  assert.equal(out.books.find((b) => b.fingerprint === 'NotSince.epub:1').heldAutomatically, true);
});

await t('after a restore, books being read stay Reading: days to On hold counted from the restore', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const now = Date.now();
  const DAY = 86400000;
  const shelf = [
    { id: 1, title: 'Being read', lastReadAt: now - 8 * DAY },
    { id: 2, title: 'Read last', lastReadAt: now - 6 * DAY },
  ];
  assert.deepEqual(library.goneQuiet(shelf, { days: 5, now }).map((b) => b.title), ['Being read']);
  assert.deepEqual(library.goneQuiet(shelf, { days: 5, now, since: now - 2 * DAY }), [], 'held at once after a restore');
  assert.deepEqual(library.goneQuiet(shelf, { days: 5, now: now + 4 * DAY, since: now - 2 * DAY }).map((b) => b.title), ['Being read']);
  // A restore says when it was, and it is this phone's alone.
  await store.importBackup({ format: 'grimoire-backup', version: 1, books: [], positions: [], covers: [], marks: [] });
  assert.ok(Date.now() - (await store.settings()).restoredAt < 60000);
  assert.ok(store.DEVICE_SETTINGS.includes('restoredAt'));
});

await t('books kept twice: one of each kept, bundles kept whole, nothing the copies held lost', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const same = (title, extra = {}) => aBook({ title, words: 5000, chapterCount: 10, ...extra });
  const put = async (id, fields) => { const b = await store.get('books', id); await store.put('books', { ...b, ...fields }); };
  // Two bundles of the same editions (English and Korean), one also holding a Japanese edition of its own.
  const a1 = await same('Knight Twice', { lastReadAt: 900 });
  const a2 = await aBook({ title: '기사 두 번', words: 7000, chapterCount: 10 });
  const b1 = await same('Knight Twice');
  const b2 = await aBook({ title: '기사 두 번', words: 7000, chapterCount: 10 });
  const b3 = await aBook({ title: '騎士', words: 6000, chapterCount: 10 });
  await put(a1, { bundleId: a1 }); await put(a2, { bundleId: a1 });
  await put(b1, { bundleId: b1 }); await put(b2, { bundleId: b1 }); await put(b3, { bundleId: b1 });
  // A book and its own copy in one bundle, the copy read further, with a bookmark and a session.
  const c1 = await same('Maze Tale', { lastReadAt: 100, percent: 0.1 });
  const c2 = await same('Maze Tale', { lastReadAt: 500, percent: 0.5, tags: ['Ongoing'] });
  const c3 = await aBook({ title: 'Maze Tale (EN)', words: 9000, chapterCount: 10 });
  await put(c1, { bundleId: c1 }); await put(c2, { bundleId: c1 }); await put(c3, { bundleId: c1 });
  await store.put('positions', { bookId: c2, chapterIndex: 6, anchor: 0, percent: 0.5, updatedAt: 500 });
  await store.add('marks', { bookId: c2, kind: 'bookmark', chapterIndex: 6, anchor: 3 });
  const session = await store.add('events', { bookId: c2, day: '2026-11-20', at: 500, pages: 3, words: 900, activeMs: 60000, chapters: 1 });
  // Not doubles: a chapter more, or another title.
  const longer = await aBook({ title: 'Knight Twice', words: 5600, chapterCount: 11 });

  const sets = library.findDoubles(await store.all('books'));
  const mine = sets.filter((set) => set.some((b) => [a1, a2, c1].includes(b.id)));
  assert.equal(mine.length, 3);
  // The bundle read last is kept whole: English and Korean from the same one.
  assert.deepEqual(mine.map((set) => set[0].id).sort(), [a1, a2, c1].sort());
  assert.ok(!sets.flat().some((b) => b.id === longer || b.id === b3 || b.id === c3), 'a book that is not a double was taken for one');

  const moved = await library.removeDoubles(mine);
  assert.equal(moved, 3);
  for (const id of [b1, b2, c2]) assert.ok((await store.get('books', id)).binnedAt, `${id} not in the Bin`);
  // The edition only in the bundle going joins the bundle kept, not the Bin.
  const japanese = await store.get('books', b3);
  assert.ok(!japanese.binnedAt);
  assert.equal(japanese.bundleId, a1);
  assert.equal((await store.get('books', a2)).bundleId, a1);
  // The copy read further: its reading, place, bookmark, session and tags on the one kept, in its bundle.
  const maze = await store.get('books', c1);
  assert.equal(maze.lastReadAt, 500);
  assert.equal(maze.percent, 0.5);
  assert.deepEqual(maze.tags, ['Ongoing']);
  assert.equal(maze.bundleId, c1);
  assert.equal((await store.get('positions', c1)).chapterIndex, 6);
  assert.equal((await store.byIndex('marks', 'bookId', c1)).length, 1);
  assert.equal((await store.get('events', session)).bookId, c1);
  assert.equal((await store.get('books', c3)).bundleId, c1);
  // Found again: none left.
  assert.equal(library.findDoubles(await store.all('books')).filter((set) => set.some((b) => [a1, a2, c1].includes(b.id))).length, 0);

  // A copy leading the bundle, the book kept a member of it: the kept one leads, the others follow it.
  const d1 = await same('Led Copy', { lastReadAt: 50 });
  const d2 = await same('Led Copy', { lastReadAt: 10 });
  const d3 = await aBook({ title: 'Led Copy (KR)', words: 4000, chapterCount: 10 });
  await put(d2, { bundleId: d2 }); await put(d1, { bundleId: d2 }); await put(d3, { bundleId: d2 });
  const [set] = library.findDoubles(await store.all('books')).filter((s2) => s2.some((b) => b.id === d1));
  // Within one bundle the leader is kept, so make the member the one kept by hand, as a set ordered so.
  await library.removeDoubles([[set.find((b) => b.id === d1), set.find((b) => b.id === d2)]]);
  assert.equal((await store.get('books', d1)).bundleId, d1, 'the kept book does not lead');
  assert.equal((await store.get('books', d3)).bundleId, d1, 'an edition left following a binned leader');
  // A bundle left with its leader alone is unbundled.
  const e1 = await same('Alone After', { lastReadAt: 9 });
  const e2 = await same('Alone After');
  await put(e1, { bundleId: e1 }); await put(e2, { bundleId: e1 });
  await library.removeDoubles(library.findDoubles(await store.all('books')).filter((s2) => s2.some((b) => b.id === e1)));
  assert.equal((await store.get('books', e1)).bundleId, undefined);
});

await t('a book and its copy both found by what they came from: put back as one, the copy read on, moved and bundled winning', async () => {
  // As the restore was run: the library imported from the app's exports, each book carrying its original.
  const kept = await aBook({ title: 'Sweet Copy', fingerprint: 'Books/1.epub:9', sourceId: 'built:100' });
  const edition = await aBook({ title: 'Sweet Copy (KR)', fingerprint: 'Books/2.epub:8', sourceId: 'raw.epub:7' });
  await store.importBackup({
    format: 'grimoire-backup', version: 1,
    books: [
      // The original: read to Nov 13, in the old folder, not bundled.
      { fingerprint: 'built:100', title: 'Sweet Copy', addedAt: 1000, folder: 'not slop', lastReadAt: 13, percent: 0.385 },
      // Its copy: read on to Nov 20, moved deeper, bundled with the Korean raw.
      { fingerprint: 'Sweet Copy.epub:55', title: 'Sweet Copy', addedAt: 1000, folder: 'not slop/favourites', lastReadAt: 20, percent: 0.598, bundleLeader: 'Sweet Copy.epub:55' },
      { fingerprint: 'raw.epub:7', title: 'Sweet Copy (KR)', addedAt: 1001, folder: 'not slop/favourites', bundleLeader: 'Sweet Copy.epub:55' },
    ],
    positions: [
      { fingerprint: 'built:100', bookId: 1, chapterIndex: 153, anchor: 0, percent: 0.385, updatedAt: 13 },
      { fingerprint: 'Sweet Copy.epub:55', bookId: 2, chapterIndex: 245, anchor: 0, percent: 0.598, updatedAt: 20 },
    ],
    covers: [], marks: [{ fingerprint: 'built:100', kind: 'bookmark', chapterIndex: 2, anchor: 1 }],
  });
  const book = await store.get('books', kept);
  assert.equal(book.percent, 0.598, 'put back as the original was, before the copy was read on');
  assert.equal(book.folder, 'not slop/favourites', 'the folder it was moved to lost');
  assert.equal((await store.get('positions', kept)).chapterIndex, 245);
  assert.equal(book.bundleId, kept, 'not leading its bundle');
  assert.equal((await store.get('books', edition)).bundleId, kept, 'the edition bundled through the copy lost');
  // The original's bookmark is kept too.
  assert.equal((await store.byIndex('marks', 'bookId', kept)).length, 1);
});

await t('storage: a book deleted takes its translations; what deleted books left behind is cleared, nothing else', async () => {
  const keep = await aBook({ title: 'Kept Here' });
  const doomed = await aBook({ title: 'Deleted Now' });
  for (const id of [keep, doomed]) {
    await store.put('chapters', { bookId: id, index: 0, title: 'One', html: '<p>x</p>' });
    await store.put('translations', { key: `t:${id}:0`, bookId: id, field: 'chapter', lang: 'en', value: 'x', at: 1 });
    await store.put('layout', { bookId: id, size: 18 });
  }
  await store.deleteBook(doomed);
  assert.equal(await store.get('translations', `t:${doomed}:0`), undefined, 'its translations left behind');
  assert.equal(await store.get('layout', doomed), undefined);
  assert.ok(await store.get('translations', `t:${keep}:0`));
  // Left behind by a delete from before: rows of a book that is no longer here
  // (one older than a book still here, as every deleted book is but the newest).
  const ghost = doomed;
  const later = await aBook({ title: 'Added Since' });
  // Rows of a number newer than any book -- a book being added -- are never touched.
  const coming = later + 1000;
  await store.put('chapters', { bookId: coming, index: 0, title: 'Coming', html: '<p>c</p>' });
  await store.put('chapters', { bookId: ghost, index: 0, title: 'Gone', html: '<p>g</p>' });
  await store.put('images', { bookId: ghost, href: 'a.png', blob: new Blob(['a']) });
  await store.add('marks', { bookId: ghost, kind: 'bookmark', chapterIndex: 0, anchor: 0 });
  await store.put('positions', { bookId: ghost, chapterIndex: 0, anchor: 0 });
  await store.put('translations', { key: `t:${ghost}:0`, bookId: ghost, field: 'chapter', lang: 'en', value: 'g', at: 1 });
  await store.put('translations', { key: 'glossary:any', bookId: -1, field: 'glossary', lang: 'glossary', value: 'kept', at: 1 });
  const removed = await store.tidyStorage();
  assert.deepEqual(removed, { chapters: 1, images: 1, marks: 1, translations: 1, positions: 1 });
  assert.ok(await store.get('chapters', [keep, 0]), 'a live book tidied away');
  assert.ok(await store.get('chapters', [coming, 0]), 'a book being added tidied away');
  await store.del('chapters', [coming, 0]);
  // A book imported while it tidies: its record, then its chapters -- all kept.
  const tidying = store.tidyStorage();
  const arriving = await aBook({ title: 'Arriving', importing: true });
  await store.putAll('chapters', [0, 1, 2].map((index) => ({ bookId: arriving, index, title: `C${index}`, html: '<p>a</p>' })));
  await tidying;
  assert.equal((await store.byIndex('chapters', 'bookId', arriving)).length, 3, 'an import under way had its chapters cleared');
  assert.equal((await store.tidyStorage()).chapters, undefined);
  assert.equal((await store.byIndex('chapters', 'bookId', arriving)).length, 3);
  await store.deleteBook(arriving);
  await store.deleteBook(later);
  // One transaction, the book list read in it; an empty list clears nothing.
  const src = read('app/src/main/assets/www/js/store.js');
  const tidy = src.slice(src.indexOf('export async function tidyStorage'), src.indexOf('/* ── settings'));
  assert.match(tidy, /const t = await transaction\(\['books', \.\.\.names\], 'readwrite'\);/);
  assert.match(tidy, /if \(!live\.size\) return;/);
  assert.equal((tidy.match(/await transaction\(/g) || []).length, 1);
  assert.ok(await store.get('translations', 'glossary:any'), 'a glossary for no one book tidied away');
  assert.ok(store.DEVICE_SETTINGS.includes('tidiedAt'));
});

await t('what takes the room: books ranked by all they hold -- pictures, text, cover -- the Bin’s apart; a book named there made smaller from there', async () => {
  // Sizes as the records give them (the harness's storage keeps a size, not a Blob).
  const big = await aBook({ title: 'Mostly Pictures', coverBytes: 400 });
  const binned = await aBook({ title: 'Binned Pictures', binnedAt: 5, coverThumb: { size: 50 } });
  await store.putAll('images', [
    { bookId: big, href: 'a.png', blob: { size: 5000 } },
    { bookId: big, href: 'b.png', blob: { size: 3000 } },
    { bookId: binned, href: 'c.png', blob: { size: 1000 }, original: { size: 500 } },
  ]);
  // A long novel of text, no pictures: more room than the book of pictures, so ranked above it.
  const novel = await aBook({ title: 'Long Novel' });
  const prose = 'word '.repeat(1000);                // 5,000 characters, a byte each
  await store.putAll('chapters', [0, 1].map((index) => ({ bookId: novel, index, title: '', html: prose })));
  // Its saved translation, in Japanese: two bytes a character.
  await store.put('translations', { key: `t:${novel}:0`, bookId: novel, html: 'あ'.repeat(500) });
  // Text in Chinese counts double.
  const wide = await aBook({ title: 'Wide Text' });
  await store.put('chapters', { bookId: wide, index: 0, title: '', html: '字'.repeat(1000) });
  const realStorage = Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage');
  Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: { estimate: async () => ({ usage: 1e9, quota: 5e9 }) } });
  try {
    const told = [];
    const room = await store.storageBreakdown({ top: 500, onProgress: (n, what) => told.push(what) });
    const mine = room.biggest.filter((b) => [big, binned, novel, wide].includes(b.id));
    // Each title as written in aBook, its text counted with it.
    const textOf = (id) => room.biggest.find((b) => b.id === id).text;
    const titleBytes = (id) => textOf(id) - (id === novel ? 10000 + 1000 : id === wide ? 2000 : 0);
    assert.deepEqual(mine.map((b) => [b.title, b.pictures, b.count, b.cover, b.binned]), [
      ['Long Novel', 0, 0, 0, false],
      ['Mostly Pictures', 8000, 2, 400, false],
      ['Wide Text', 0, 0, 0, false],
      ['Binned Pictures', 1500, 1, 50, true],
    ]);
    assert.equal(textOf(novel) - titleBytes(novel), 11000, 'the chapters and their translation not counted as kept');
    assert.equal(textOf(wide) - titleBytes(wide), 2000, 'Chinese not counted two bytes a character');
    for (const book of mine) assert.equal(book.bytes, book.pictures + book.text + book.cover);
    // Ranked by the whole: the novel above the pictures, though it has none.
    const order = mine.map((b) => b.title);
    assert.ok(order.indexOf('Long Novel') < order.indexOf('Mostly Pictures'));
    assert.ok(room.pictures >= 9500 && room.pictureCount >= 3);
    assert.ok(room.picturesInBin >= 1500);
    assert.ok(room.inBin >= 1550, 'the Bin’s share of the room not counted whole');
    assert.ok(room.text >= 13000 && room.chapterCount >= 3);
    assert.ok(room.covers >= 400 && room.shelfCovers >= 50);
    assert.equal(room.rest, 1e9 - room.pictures - room.covers - room.shelfCovers - room.text);
    assert.equal(room.usage, 1e9);
    // Read a stretch at a time: every record, a picture's and a chapter's alike.
    const again = [];
    const src = read('app/src/main/assets/www/js/store.js');
    assert.match(src, /async function everyRecord\(name, visit, stretch = 2000\)/);
    void again;
    void told;
    // Shown in Settings, beside Tidy storage.
    const panelsMod = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
    await panelsMod.openSettings(() => {});
    const find = () => [...document.querySelectorAll('#settings-body button')].find((b) => b.textContent === 'What takes the room');
    let look = find();
    for (const tab of document.getElementById('settings-strip').children) {
      if (look) break;
      tab.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      look = find();
    }
    assert.ok(look, 'no "What takes the room" in Settings');
    look.click();
    for (let i = 0; i < 40 && !document.querySelector('.room-book'); i += 1) await new Promise((r) => setTimeout(r, 50));
    const shown = document.querySelector('.room-shown').textContent;
    assert.match(shown, /Pictures in books/);
    assert.match(shown, /in books in the Bin/);
    assert.match(shown, /Text.*about .*chapters, and their saved translations/);
    assert.match(shown, /Reading log and the rest/);
    assert.match(shown, /In books in the Bin[\d.]+ [kMG]BGiven back when the Bin is emptied/);
    assert.match(shown, /Taking the most room:/);
    assert.ok(!/Most pictures:/.test(shown));
    const rows = [...document.querySelectorAll('.room-book')];
    const row = rows.find((r) => r.textContent.includes('Mostly Pictures'));
    // No text in it: only what it has is said.
    assert.match(row.textContent, /^Mostly Pictures8 kB — 2 pictures 8 kBSmaller$/);
    assert.ok(row.querySelector('button'), 'no Smaller beside a book on the shelf');
    // A book of text alone: its room told, and no Smaller (nothing to make smaller).
    const novelRow = rows.find((r) => r.textContent.includes('Long Novel'));
    assert.match(novelRow.textContent, /— text 11 kB$/);
    assert.ok(!novelRow.querySelector('button'), 'Smaller offered for a book with no pictures');
    assert.ok(rows.indexOf(novelRow) < rows.indexOf(row), 'shown by pictures, not by room');
    const binnedRow = [...document.querySelectorAll('.room-book')].find((r) => r.textContent.includes('Binned Pictures'));
    assert.ok(!binnedRow.querySelector('button'), 'Smaller offered for a book in the Bin');
    let asked = null;
    const hear = (event) => { asked = event.detail; };
    window.addEventListener('grimoire:keep-smaller', hear);
    row.querySelector('button').click();
    window.removeEventListener('grimoire:keep-smaller', hear);
    assert.deepEqual(asked, { ids: [big] });
    assert.match(read('app/src/main/assets/www/js/app.js'), /window\.addEventListener\('grimoire:keep-smaller', async \(event\) => \{[\s\S]{0,200}askKeepSmaller\(books,/);
  } finally {
    if (realStorage) Object.defineProperty(globalThis.navigator, 'storage', realStorage);
    else delete globalThis.navigator.storage;
    await store.deleteBook(big);
    await store.deleteBook(binned);
    await store.deleteBook(novel);
    await store.deleteBook(wide);
  }
});

await t('the shelf’s covers: small copies, kept with the book and remade when the cover changes; loaded as they come near', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const big = new Blob([new Uint8Array(300 * 1024)], { type: 'image/jpeg' });
  const thumb = new Blob([new Uint8Array(20 * 1024)], { type: 'image/webp' });
  const fits = { coverBlob: big, coverBytes: big.size, coverThumb: thumb, coverThumbOf: big.size };
  assert.ok(library.thumbFits(fits));
  // The cover changed: the copy is not its any more.
  assert.ok(!library.thumbFits({ ...fits, coverBytes: 123 }));
  // A small cover is its own copy; without a way to decode, none is made.
  assert.equal(await library.makeThumb(new Blob([new Uint8Array(1000)], { type: 'image/png' })), typeof createImageBitmap === 'function' ? 'self' : null);
  const src = read('app/src/main/assets/www/js/library.js');
  assert.match(src, /const coverUrl = shelfCoverUrl\(book\);/);
  assert.match(src, /<img src="\$\{coverUrl\}" alt="\$\{escape\(book\.title\)\}" loading="lazy" decoding="async">/);
  assert.match(src, /createImageBitmap\(blob, \{ resizeWidth: THUMB_WIDTH, resizeQuality: 'high' \}\)/);
  // Never in a backup or an export: only the cover is.
  const store_ = read('app/src/main/assets/www/js/store.js');
  assert.ok(!/'coverThumb'/.test(store_.slice(store_.indexOf('const BOOK_FIELDS'), store_.indexOf('const READING_FIELDS'))));
  assert.ok(!/coverThumb/.test(read('app/src/main/assets/www/js/epub.js')));
});

await t('every book held once: read again only after a write, each caller its own copy', async () => {
  const id = await aBook({ title: 'Held', tags: ['a'], building: { webParts: [{ url: 'x' }] } });
  const first = await store.all('books');
  // The first read overlaps the add finishing, so is given and not kept; the next is kept.
  await store.all('books');
  assert.ok(store.booksHeldForTest(), 'not held after a quiet read');
  // Each caller's own: what one changes, the next does not see.
  const mine = first.find((b) => b.id === id);
  mine.title = 'Changed in hand';
  mine.tags.push('b');
  mine.building.webParts[0].url = 'y';
  const again = (await store.all('books')).find((b) => b.id === id);
  assert.equal(again.title, 'Held');
  assert.deepEqual(again.tags, ['a']);
  assert.equal(again.building.webParts[0].url, 'x');
  // Every way a book is written lets it go, and the next read is the library as it is.
  const seen = async () => (await store.all('books')).find((b) => b.id === id);
  await store.put('books', { ...(await store.get('books', id)), title: 'Put' });
  assert.equal((await seen()).title, 'Put');
  await store.update('books', id, (b) => ({ ...b, title: 'Updated' }));
  assert.equal((await seen()).title, 'Updated');
  await store.putAll('books', [{ ...(await store.get('books', id)), title: 'All' }]);
  assert.equal((await seen()).title, 'All');
  const added = await aBook({ title: 'Added' });
  assert.ok((await store.all('books')).some((b) => b.id === added));
  await store.del('books', added);
  assert.ok(!(await store.all('books')).some((b) => b.id === added));
  const gone = await aBook({ title: 'Gone' });
  await store.all('books');
  await store.deleteBook(gone);
  assert.ok(!(await store.all('books')).some((b) => b.id === gone));
  // Written and read at once, not waiting between: the read sees the write.
  store.put('books', { ...(await store.get('books', id)), title: 'Not waited for' });
  assert.equal((await seen()).title, 'Not waited for');
  // Read while a write is under way: given, not kept.
  const writing = store.put('books', { ...(await store.get('books', id)), title: 'During' });
  await store.all('books');
  assert.ok(!store.booksHeldForTest(), 'kept a list read across a write');
  await writing;
  assert.equal((await seen()).title, 'During');
  // A write that fails: let go all the same, and read again true.
  await assert.rejects(store.add('books', { ...(await store.get('books', id)) }));
  assert.equal((await seen()).title, 'During');
  // Binned: seen.
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const binned = await aBook({ title: 'Binned Held' });
  await store.all('books');
  await library.binBooks([binned]);
  assert.ok((await store.all('books')).find((b) => b.id === binned).binnedAt);
  await store.deleteBook(binned);
  // A restore writes books too.
  const backup = JSON.parse(JSON.stringify(await store.exportBackup()));
  await store.put('books', { ...(await store.get('books', id)), folder: 'Moved away' });
  await store.all('books');
  backup.books.find((b) => b.title === 'During').folder = 'Restored';
  await store.importBackup(backup);
  const restored = (await store.all('books')).find((b) => b.id === id);
  assert.equal(restored.folder, (await store.get('books', id)).folder);
  // Other stores are not held.
  await store.all('marks');
  // A connection dropped under it: still the library as it is.
  await store.dropConnectionForTest();
  await store.put('books', { ...(await store.get('books', id)), title: 'After drop' });
  assert.equal((await seen()).title, 'After drop');
  await store.deleteBook(id);
});

await t('covers made small wait while many books are written out, and start again after', async () => {
  const src = read('app/src/main/assets/www/js/library.js');
  // Held: the next cover is not begun; let go: begun again if any are waiting.
  assert.match(src, /if \(next\.done \|\| document\.hidden \|\| thumbsHeld\) \{ thumbing = false; return; \}/);
  assert.match(src, /export function holdThumbs\(on\) \{\s*thumbsHeld = !!on;\s*if \(!thumbsHeld && thumbQueue\.size && !thumbing\) \{ thumbing = true; setTimeout\(nextThumb, 1500\); \}/);
  // The canvas a cover is made small on is emptied, made or not.
  assert.match(src, /finally \{\s*bitmap\.close\?\.\(\);\s*canvas\.width = 0;\s*canvas\.height = 0;\s*\}/);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  library.holdThumbs(true);
  library.holdThumbs(false);
});

await t('a cover’s small copy is written onto the book as it is by then, and never onto one still landing', async () => {
  // Read and written in one go: two changes made at once both stay. (Read,
  // wait, write -- as the copy was first written -- lost whichever came first:
  // an import marking itself finished, put back to still importing.)
  const id = await aBook({ importing: true, chapters: 0 });
  await Promise.all([
    store.update('books', id, (fresh) => ({ ...fresh, coverThumb: 'self', coverThumbOf: 5 })),
    store.update('books', id, (fresh) => ({ ...fresh, importing: false, chapters: 3 })),
  ]);
  const both = await store.get('books', id);
  assert.equal(both.coverThumb, 'self');
  assert.equal(both.importing, false);
  assert.equal(both.chapters, 3);
  // Nothing to change: nothing written.
  assert.equal(await store.update('books', id, () => null), null);
  assert.equal(await store.update('books', 999999, (b) => b), null);
  assert.deepEqual(await store.get('books', id), both);
  // A book still being imported or downloaded is not given one, at the shelf or when made.
  const src = read('app/src/main/assets/www/js/library.js');
  assert.match(src, /const inMotion = \(book\) => !!\(book\.importing \|\| book\.transient\);/);
  assert.match(src, /if \(book\.coverBlob && !thumbFits\(book\) && !inMotion\(book\)\) queueThumb\(book\);/);
  assert.match(src, /store\.update\('books', id, \(fresh\) =>\s*\(inMotion\(fresh\) \|\| coverSign\(fresh\) !== sign \? null/);
  assert.ok(!/await store\.put\('books', fresh\)/.test(src.slice(src.indexOf('async function nextThumb'), src.indexOf('async function nextThumb') + 1500)));
});

await t('with small copies kept: an export and its import, and a backup restores round it', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const epub = await import(new URL('../app/src/main/assets/www/js/epub.js', import.meta.url).href);
  const cover = new window.Blob([new Uint8Array(70 * 1024)], { type: 'image/png' });
  const copy = new window.Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/webp' });
  const id = await aBook({
    title: 'Round Trip Cover', author: 'Someone', fingerprint: 'trip:cover', words: 30, chapters: 2,
    coverBlob: cover, coverBytes: cover.size, coverThumb: copy, coverThumbOf: cover.size,
    folder: 'Kept', percent: 0.5, status: 'reading', lastReadAt: 5000,
  });
  for (let i = 0; i < 2; i++) {
    await store.put('chapters', { bookId: id, index: i, title: `Part ${i + 1}`, html: `<p>Part ${i + 1} is here, and it goes on.</p>`, words: 15 });
  }
  /* The export. (Which picture it carries -- the cover, never the copy -- is
   * pinned above: the harness's storage gives Blobs back empty, so a stored
   * cover cannot be followed into the file here.) */
  const { blob, name } = await epub.buildEpub(id);
  const bytes = Buffer.from(await new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  }));
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(bytes);
  assert.ok(!Object.keys(zip.files).some((f) => /thumb/i.test(f)));
  assert.match(await zip.file('OEBPS/text/ch0002.xhtml').async('string'), /Part 2 is here/);
  // A backup: no copy in it.
  const backup = JSON.parse(JSON.stringify(await store.exportBackup()));
  assert.ok(!JSON.stringify(backup).includes('coverThumb'));
  // Imported again on its own -- the same book on the shelf: kept once, its copy untouched.
  const again = await library.importFiles([new window.File([bytes], name)], {});
  assert.deepEqual(again.existing, [id]);
  assert.ok(library.thumbFits(await store.get('books', id)));
  // The shelf lost (a reinstall), the export imported: all its chapters, no copy carried over.
  await store.deleteBook(id);
  const before = new Set((await store.all('books')).map((b) => b.id));
  await library.importFiles([new window.File([bytes], name)], {});
  const imported = (await store.all('books')).find((b) => !before.has(b.id));
  assert.ok(imported, 'not imported');
  assert.equal(imported.title, 'Round Trip Cover');
  assert.ok(!imported.importing);
  assert.equal((await store.byIndex('chapters', 'bookId', imported.id)).length, 2);
  assert.equal(imported.coverThumb, undefined);
  // And the backup restored onto it: its folder and its reading back.
  await store.importBackup(backup);
  const restored = await store.get('books', imported.id);
  assert.equal(restored.folder, 'Kept');
  assert.equal(restored.percent, 0.5);
  assert.equal(restored.coverThumb, undefined);
  await store.deleteBook(imported.id);
});

await t('editions on the shelf: a set held and a book tapped, then Editions: the book joins the set, the set not taken apart', async () => {
  const lead = await aBook({ title: 'Set Lead', fingerprint: 'ed:1' });
  await store.update('books', lead, (b) => ({ ...b, bundleId: lead }));
  const raw = await aBook({ title: 'Set Raw', fingerprint: 'ed:2', bundleId: lead });
  // Still marked as an edition of a set whose leader is gone (deleted, binned, removed as a double).
  const stale = await aBook({ title: 'Stale Mark', fingerprint: 'ed:3', bundleId: 987001 });
  const otherLead = await aBook({ title: 'Other Set', fingerprint: 'ed:4' });
  await store.update('books', otherLead, (b) => ({ ...b, bundleId: otherLead }));
  const otherRaw = await aBook({ title: 'Other Raw', fingerprint: 'ed:5', bundleId: otherLead });
  const shelfTile = (id) => el('shelf').querySelector(`[data-book="${id}"]`);
  const open = async () => {
    tap([...el('tabbar').children].find((b) => b.dataset.go === 'folders'));
    await settle();
    tap([...el('tabbar').children].find((b) => b.dataset.go === 'library'));
    await settle(400);
  };
  const hold = async (id) => {
    shelfTile(id).dispatchEvent(new window.Event('touchstart', { bubbles: true }));
    await settle(650);
    shelfTile(id)?.dispatchEvent(new window.Event('touchend', { bubbles: true }));
    // The tap that ends a press is not a tap: the next one comes after.
    await settle(900);
  };
  const editions = async () => {
    tap(el('select-actions').querySelector('[data-act="bundle"]'));
    await settle(500);
  };
  const of = async (...ids) => Promise.all(ids.map(async (id) => (await store.get('books', id)).bundleId));
  await open();
  assert.ok(shelfTile(lead), 'the set is not on the shelf');
  assert.ok(!shelfTile(raw), 'the set is not one tile');
  await hold(lead);
  tap(shelfTile(stale));
  await settle(300);
  await editions();
  assert.deepEqual(await of(lead, raw, stale), [lead, lead, lead], 'taken apart, not joined');
  assert.ok(!shelfTile(stale), 'the book added still has its own tile');
  // Another set added to it: that set comes whole.
  await open();
  await hold(lead);
  tap(shelfTile(otherLead));
  await settle(300);
  await editions();
  assert.deepEqual(await of(lead, raw, stale, otherLead, otherRaw), [lead, lead, lead, lead, lead]);
  // And the set alone, Editions: taken apart, every edition.
  await open();
  await hold(lead);
  await editions();
  assert.deepEqual(await of(lead, raw, stale, otherLead, otherRaw), [undefined, undefined, undefined, undefined, undefined]);
  for (const id of [lead, raw, stale, otherLead, otherRaw]) await store.deleteBook(id);
});

await t('on starting: a half-written book is cleared, but a finished or read one marked as landing is kept, the mark taken off', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  // Half written, as each kind is begun: an import, a download, a join -- nothing finished, never opened.
  const half = [
    await aBook({ title: 'Half Import', importing: true, percent: 0, lastReadAt: null, chapterCount: undefined }),
    await aBook({ title: 'Half Download', importing: true, format: 'WEB', words: 0, chapterCount: undefined }),
    await aBook({ title: 'Half Join', importing: true, words: 0, chapterCount: undefined }),
  ];
  for (const id of half) await store.put('chapters', { bookId: id, index: 0, title: 'Came', html: '<p>so far</p>' });
  // Passing through, opened from a file: cleared, read or not, as ever.
  const passing = await aBook({ title: 'Passing Through', transient: true, lastOpenedAt: 5, chapterCount: 3 });
  // Finished, or read, with the mark put back by a stale copy: kept.
  const kept = [
    await aBook({ title: 'Imported, Marked', importing: true, chapterCount: 12 }),
    await aBook({ title: 'Built, Marked', importing: true, chapters: 30 }),
    await aBook({ title: 'Read, Marked', importing: true, lastReadAt: 9, percent: 0.4 }),
    await aBook({ title: 'Opened, Marked', importing: true, lastOpenedAt: 9 }),
  ];
  for (const id of kept) await store.put('chapters', { bookId: id, index: 0, title: 'One', html: '<p>whole</p>' });
  const plain = await aBook({ title: 'Plain Book', chapterCount: 2, lastReadAt: 3 });
  const gone = await library.sweepUnfinishedImports();
  assert.equal(gone, 4);
  for (const id of [...half, passing]) {
    assert.equal(await store.get('books', id), undefined, 'a half-written book left');
    assert.equal((await store.byIndex('chapters', 'bookId', id)).length, 0);
  }
  for (const id of kept) {
    const book = await store.get('books', id);
    assert.ok(book, 'a finished or read book cleared as half written');
    assert.equal(book.importing, undefined, 'its mark left on');
    assert.equal((await store.byIndex('chapters', 'bookId', id)).length, 1, 'its chapters lost');
  }
  assert.ok(await store.get('books', plain));
  // Run again: nothing more.
  assert.equal(await library.sweepUnfinishedImports(), 0);
  for (const id of [...kept, plain]) await store.deleteBook(id);
});

await t('a page turned, a page read, a book opened as it finishes landing: the finishing is never undone', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  // The reading's write begun first, the finishing a moment after -- landing
  // between the reading's look at the book and its write, when they were two.
  const tick = () => Promise.resolve();
  for (let round = 0; round < 6; round += 1) {
    const id = await aBook({ title: `Landing ${round}`, importing: true, chapterCount: undefined });
    const kind = round % 3;
    const reading = kind === 2 ? store.markRead(id)
      : (store.queuePosition({ bookId: id, chapterIndex: 0, offset: 0, percent: 0.25, at: Date.now() }), store.flushPosition());
    const also = kind === 1 ? store.markRead(id) : null;
    for (let i = 0; i < round - (round > 2 ? 3 : 0); i += 1) await tick();
    const finishing = store.update('books', id, (b) => { delete b.importing; return { ...b, chapterCount: 9, words: 900 }; });
    await Promise.all([finishing, reading, also]);
    const kind0 = kind;
    const book = await store.get('books', id);
    assert.equal(book.importing, undefined, 'put back to still importing');
    assert.equal(book.chapterCount, 9);
    if (kind0 !== 2) assert.equal(book.percent, 0.25);
    if (kind0 !== 0) assert.ok(book.lastReadAt);
    await store.deleteBook(id);
  }
  // Read and written in one transaction each, these fields alone.
  const src = read('app/src/main/assets/www/js/store.js');
  assert.match(src, /async function positionOnBook\(row\) \{[\s\S]{0,700}await update\('books', row\.bookId, \(book\) => \{/);
  assert.match(src, /async function noteRead\(bookId\) \{[\s\S]{0,200}const book = await update\('books', bookId, \(fresh\) => \{/);
  const lib = read('app/src/main/assets/www/js/library.js');
  assert.match(lib, /const done = await store\.update\('books', book\.id, \(fresh\) => \(\s*statusOf\(fresh\) === 'reading' && touchedAt\(fresh\) === touchedAt\(book\) && !fresh\.importing && !fresh\.transient/);
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /const written = await store\.update\('books', job\.bookId, \(book\) => \(\{ \.\.\.book, \.\.\.pending\.changes \}\)\);/);
  assert.match(app, /const written = await store\.update\('books', job\.bookId, \(fresh\) => \(jobOwns\(job, fresh\)/);
  void library;
});

await t('put on hold when left: as the book is then, never over a page read meanwhile', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  await store.saveSettings({ autoHoldDays: 5, restoredAt: 0 });
  const now = Date.now();
  const day = 24 * 3600e3;
  const recent = await aBook({ title: 'Read Lately', lastReadAt: now - day, percent: 0.3, chapterCount: 5 });
  const quiet = await aBook({ title: 'Left a While', lastReadAt: now - 20 * day, percent: 0.5, chapterCount: 5 });
  const held = await library.holdQuietBooks({ now });
  assert.ok(held >= 1);
  const book = await store.get('books', quiet);
  assert.equal(book.status, 'onHold');
  assert.equal(book.heldAutomatically, true);
  assert.equal(book.percent, 0.5);
  assert.equal((await store.get('books', recent)).status, undefined);
  await store.deleteBook(recent);
  await store.deleteBook(quiet);
});

await t('a book imported from an export is matched by what it came from, recorded in the backup', async () => {
  const src = read('app/src/main/assets/www/js/store.js');
  assert.match(src, /if \(book\.sourceId\) kept\.sourceId = book\.sourceId;/);
  const id = await aBook({ title: 'Came From', fingerprint: '[5] Came From.epub:77', sourceId: 'built:42:origin' });
  await store.importBackup({
    format: 'grimoire-backup', version: 1,
    // Saved as the reimported copy it was then, with the export it came from.
    books: [{ fingerprint: '[3] Came From.epub:55', sourceId: 'built:42:origin', title: 'Something else now', addedAt: 9, folder: 'by source' }],
    positions: [], covers: [], marks: [],
  });
  assert.equal((await store.get('books', id)).folder, 'by source');
});

await t('an exported book names its cover for what the picture is', async () => {
  const epub = await import(new URL('../app/src/main/assets/www/js/epub.js', import.meta.url).href);
  const source = read('app/src/main/assets/www/js/epub.js');
  assert.match(source, /const coverName = `cover\.\$\{extensionFor\(book\.coverBlob, 'cover\.jpg'\)\}`/);
  assert.match(source, /media-type="\$\{mediaFor\(coverName\)\}"/);
  assert.equal(epub.extensionFor(new Blob(['x'], { type: 'image/webp' }), 'cover.jpg'), 'webp');
});

await t('many books are written into one zip a book at a time, and it opens anywhere', async () => {
  const { zipWriter } = await import(new URL('../app/src/main/assets/www/js/zipwriter.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  const book = new Uint8Array(5 * 1024 * 1024).map((_, i) => (i * 7 + (i >> 11)) & 255);
  for (const zip64At of [undefined, 1000]) {          // and with the forms used past 4GB
    const parts = [];
    const zip = zipWriter((bytes) => { parts.push(Buffer.from(bytes)); }, zip64At ? { zip64At } : {});
    await zip.add('Volume 1.epub', new Blob([book]));
    await zip.add('Том 2 — 第二.epub', new Blob(['small']));
    await zip.finish();
    const read = await JSZip.loadAsync(Buffer.concat(parts), { checkCRC32: true });
    assert.deepEqual(Object.keys(read.files), ['Volume 1.epub', 'Том 2 — 第二.epub']);
    const back = await read.file('Volume 1.epub').async('uint8array');
    assert.equal(back.length, book.length);
    assert.ok(back.every((v, i) => v === book[i]), 'the book came out changed');
    assert.equal(await read.file('Том 2 — 第二.epub').async('string'), 'small');
  }
  // And the export builds each book, writes it, and lets it go -- not every
  // book held, then the whole archive again.
  const many = app.slice(app.indexOf('async function exportMany'), app.indexOf('function exportSink'));
  assert.ok(!/new JSZip|generateAsync/.test(many), 'the batch is still built whole in memory');
  assert.match(many, /await open\.writer\.add\(entry, blob/);
  assert.match(many, /await open\.writer\.finish\(\);\s*if \(early\) \{/);
  assert.match(many, /staged\.push\(open\.sink\);\s*open = null;/);
  assert.match(many, /if \(staged\.length === 1\) await staged\[0\]\.done\('application\/zip'\);\s*else await exportSinksDone\(staged, 'application\/zip', startedReading\);/);
});

await t('many books written out in zips under a size: whole books, folder order, saved into one folder chosen once', async () => {
  const app = read('app/src/main/assets/www/js/app.js');
  const fn = (name) => { const at = app.search(new RegExp(`(?:async )?function ${name}\\(`)); return app.slice(at, app.indexOf('\n}\n', at) + 3); };
  const label = app.match(/const limitLabel = .*;/)[0];
  // How warm the phone says it is, in turn; the waits made short for the test.
  const heats = [];
  const said = [];
  const fakeWindow = { GrimoireNative: { heat: () => JSON.stringify(heats.shift() || { status: 0, celsius: 30 }), working: (what) => said.push(what) } };
  const heatSrc = app.slice(app.indexOf('const HEAT_WARM = '), app.indexOf('/** In folder order, then by name'))
    .replace(/const HEAT_REST = \{[^}]*\};/, 'const HEAT_REST = { between: 1, warm: 5, hot: 10 };');
  const MB = 1048576;
  const waits = [];
  const events = [];
  const ref = {};
  const folderSrc = app.slice(app.indexOf('const exportFolder = (() => {'), app.indexOf('async function exportMany('));
  const saved = {};
  const pictureSizes = [];
  const thumbHolds = [];
  const fakeStore = { settings: async () => saved, saveSettings: async (patch) => { Object.assign(saved, JSON.parse(JSON.stringify(patch))); }, all: async () => [] };
  const run = async (books, limitMB, { stopAfter = Infinity, ...options } = {}) => {
    const sinks = [];
    let stop = null;
    let built = 0;
    const toasts = [];
    let together = null;
    const exportSink = (name) => {
      const sink = { name, bytes: 0, entries: [], async write(b) { sink.bytes += b.length; }, async done() { together = [sink]; }, discard() { sink.discarded = true; },
        // Room taken while it is written, given back when let go (the phone's free space, below).
        get taken() { return this.discarded ? 0 : this.bytes; },
        async close() { events.push(`close ${name}`); return name; } };
      sinks.push(sink);
      events.push(`open ${name}`);
      return sink;
    };
    // A zip that counts what it writes: each entry's bytes and a header.
    const zipWriter = (write) => ({
      async add(name, blob) { sinks.at(-1).entries.push(name); await write(new Uint8Array(blob.size + 60)); },
      async finish() { await write(new Uint8Array(40)); },
    });
    const sizes = new Map(books.map((b) => [b.id, b.mb * MB]));
    const epub = { buildEpub: async (id, opts = {}) => {
      if (++built > stopAfter) stop?.();
      // The picture size each book is asked at; a smaller copy saves something.
      pictureSizes.push(opts.size);
      return { blob: { size: sizes.get(id) }, name: `${books.find((b) => b.id === id).title}.epub`, saved: opts.size ? MB : 0 };
    }, safeName: (x) => x };
    const progress = {
      start: () => Object.assign(() => {}, { say() {}, fail() {}, activity(now) { if (now) waits.push(now.why); }, controls({ cancel }) { stop = cancel; } }) };
    const exportMany = new Function('ref', 'window', 'store', 'library', 'epub', 'progress', 'exportSink', 'zipWriter', 'exportSinksDone', 'toast', 'commonTitle', 'clearSelection', 'refreshShelf', 'inBook', 'shrink',
      `${label}\n${heatSrc}\n${folderSrc}\n${fn('exportOrder')}\n${fn('zipIsFull')}\n${fn('working')}\n${app.match(/const EXPORT_KEEP_FREE = .*;/)[0]}\n${fn('freeSpace')}\n${fn('exportMany')}\nref.exportFolder = exportFolder;\nref.runLeft = runLeft;\nreturn exportMany;`)(ref, fakeWindow, fakeStore,
      { displayTitle: (b) => b.title, holdThumbs: (on) => thumbHolds.push(on) }, epub, progress, exportSink, zipWriter,
      async (staged) => { together = staged; }, (text) => toasts.push(text), () => 'Library', () => {}, async () => {}, false, shrink);
    await exportMany(books, limitMB, options);
    return { sinks, together, toasts, progress };
  };
  const books = [];
  for (let i = 0; i < 30; i += 1) books.push({ id: i, title: `Novel ${i}`, folder: i % 3 ? 'Korean' : 'Chinese', mb: i === 7 ? 140 : 9 });
  // Under 100 MB each: nothing over, every book once and whole, a folder's books together.
  const { sinks, together, toasts } = await run(books, 100);
  assert.ok(sinks.length > 3, `${sinks.length} zips`);
  assert.equal(together.length, sinks.length, 'not all saved into the one folder');
  for (const sink of sinks) {
    if (sink.entries.length > 1) assert.ok(sink.bytes <= 100 * MB, `${sink.name} is ${(sink.bytes / MB).toFixed(1)} MB`);
  }
  // A book bigger than the limit by itself has a zip to itself.
  assert.deepEqual(sinks.find((sink) => sink.entries.includes('Novel 7.epub')).entries, ['Novel 7.epub']);
  const all = sinks.flatMap((sink) => sink.entries);
  assert.equal(all.length, 30);
  assert.equal(new Set(all).size, 30);
  assert.ok(all.slice(0, 10).every((name) => +name.match(/\d+/)[0] % 3 === 0), 'Chinese first, all together');
  assert.deepEqual(sinks.map((sink) => sink.name).slice(0, 2), ['Library (part 1).zip', 'Library (part 2).zip']);
  assert.match(toasts.at(-1), new RegExp(`30 books in ${sinks.length} zips, each under 100 MB`));
  // Stopped from the popup: the book under way finished, then nothing more -- and nothing offered to save.
  const halted = await run(books, 100, { stopAfter: 12 });
  assert.equal(halted.together, null, 'a stopped export was still saved');
  assert.ok(halted.sinks.length && halted.sinks.every((sink) => sink.discarded), 'a stopped zip kept');
  assert.equal(halted.sinks.flatMap((sink) => sink.entries).length, 13);
  assert.match(halted.toasts.at(-1), /Export stopped — nothing saved/);
  // Each book said to Android as it is written, so a crash can name it; cleared when done.
  assert.ok(said.includes('writing out “Novel 7” (book 13 of 30)') || said.some((w) => /^writing out “Novel \d+” \(book \d+ of 30\)$/.test(w)));
  assert.equal(said.at(-1), '');
  const app2 = read('app/src/main/assets/www/js/app.js');
  assert.match(app2, /const cut = \(\(\) => \{ try \{ return window\.GrimoireNative\?\.cutOff\?\.\(\); \} catch \{ return null; \} \}\)\(\);/);
  assert.match(read('app/src/main/java/com/grimoire/ereader/MainActivity.java'), /" while " \+ was \+ "\. Your library is untouched\."/);
  // The phone warm: a breath before the next book; hot, waited out till it is not -- and nothing skipped.
  heats.push({ status: 0, celsius: 40.4 }, { status: 2, celsius: 43 }, { status: 3, celsius: 44 }, { status: 0, celsius: 38.5 });
  waits.length = 0;
  const warm = await run(books.slice(0, 6), 0);
  assert.equal(warm.sinks[0].entries.length, 6);
  assert.match(app, /const HEAT_REST = \{ between: 400, warm: 3000, hot: 20000 \};/);
  assert.equal(waits.length, 3, `rested ${waits.length} times`);
  assert.match(waits[0], /the phone is warm \(40°C\) — letting it cool/);
  assert.match(waits[1], /43°C/);
  // Turned off: however warm, no pause and no wait -- the heat not even asked.
  saved.exportCoolDown = false;
  heats.length = 0;
  heats.push({ status: 3, celsius: 46 }, { status: 3, celsius: 46 });
  waits.length = 0;
  const off = await run(books.slice(0, 3), 0);
  assert.equal(off.sinks[0].entries.length, 3);
  assert.equal(waits.length, 0, 'waited with it turned off');
  assert.equal(heats.length, 2, 'asked how warm with it turned off');
  delete saved.exportCoolDown;
  heats.length = 0;
  // Turned off during a wait: the wait ends, rather than running out its time.
  const longSrc = heatSrc.replace(/const HEAT_REST = \{[^}]*\};/, 'const HEAT_REST = { between: 1, warm: 5, hot: 60000 };');
  const letCool = new Function('window', 'store', `${longSrc}\nreturn letCool;`)(
    { GrimoireNative: { heat: () => JSON.stringify({ status: 3, celsius: 46 }) } }, fakeStore);
  const began = Date.now();
  setTimeout(() => { saved.exportCoolDown = false; }, 300);
  await letCool({ activity() {} });
  assert.ok(Date.now() - began < 3000, `still waited ${Date.now() - began} ms`);
  delete saved.exportCoolDown;
  // In Settings and on the export sheet alike.
  assert.match(read('app/src/main/assets/www/js/panels.js'), /toggle\(settings\.exportCoolDown !== false, \(on\) => store\.saveSettings\(\{ exportCoolDown: on \}\)\)/);
  assert.match(read('app/src/main/assets/www/index.html'), /<button class="switch" id="export-many-cool" aria-pressed="true"/);
  // Where the phone can: the folder asked for first, and each zip saved into it the moment it is full --
  // before the next is begun -- so a crash part-way leaves those already full in the folder.
  const savedParts = [];
  let asked = 0;
  fakeWindow.GrimoireNative.chooseExportSetFolder = () => { asked += 1; setTimeout(() => ref.exportFolder.chosen('Books backup'), 0); };
  fakeWindow.GrimoireNative.saveExportPart = (handle, mime, reply) => { savedParts.push(handle); events.push(`saved ${handle}`); setTimeout(() => ref.exportFolder.saved(reply, true, ''), 0); };
  fakeWindow.GrimoireNative.releaseExportSetFolder = () => events.push('released');
  events.length = 0;
  const early = await run(books, 100);
  assert.equal(asked, 1);
  assert.equal(early.together, null, 'asked for a folder again at the end');
  assert.deepEqual(savedParts, early.sinks.map((sink) => sink.name));
  for (let i = 1; i < early.sinks.length; i += 1) {
    assert.ok(events.indexOf(`saved ${early.sinks[i - 1].name}`) < events.indexOf(`open ${early.sinks[i].name}`), `zip ${i} not saved before zip ${i + 1} began`);
  }
  assert.equal(events.at(-1), 'released');
  assert.match(early.toasts.at(-1), new RegExp(`30 books in ${early.sinks.length} zips, each under 100 MB, saved in “Books backup”`));
  // No folder chosen: nothing written at all.
  fakeWindow.GrimoireNative.chooseExportSetFolder = () => setTimeout(() => ref.exportFolder.chosen(null), 0);
  const none = await run(books, 100);
  assert.equal(none.sinks.length, 0);
  assert.match(none.toasts.at(-1), /Not exported — no folder was chosen/);
  // A zip that will not save: stopped there, saying how many are already in the folder.
  let n = 0;
  fakeWindow.GrimoireNative.chooseExportSetFolder = () => setTimeout(() => ref.exportFolder.chosen('Books backup'), 0);
  fakeWindow.GrimoireNative.saveExportPart = (handle, mime, reply) => { n += 1; setTimeout(() => ref.exportFolder.saved(reply, n < 3, n < 3 ? '' : 'the phone is full'), 0); };
  pictureSizes.length = 0;
  const full = await run(books, 100, { kind: 'everything', size: 'small' });
  // Pictures made smaller, as asked, in every book it wrote.
  assert.ok(pictureSizes.length && pictureSizes.every((size) => size === 'small'), `asked at ${[...new Set(pictureSizes)]}`);
  assert.match(full.toasts.at(-1), /Zip 3 could not be saved: the phone is full — the 2 before it are in “Books backup”\. Export again to carry on from there\./);
  // Written down: the two zips saved, and exactly the books in them.
  const cut = saved.exportRun;
  assert.equal(cut.zips, 2);
  assert.deepEqual(cut.done, full.sinks.slice(0, 2).flatMap((sink) => sink.entries).map((name) => +name.match(/\d+/)[0]));
  assert.equal(cut.order.length, 30);
  // Carried on: the books in no saved zip, in the order it began with, zips numbered on from 3, into the same folder.
  fakeWindow.GrimoireNative.exportSetFolderName = () => 'Books backup';
  fakeWindow.GrimoireNative.chooseExportSetFolder = () => { throw new Error('asked for the folder again'); };
  const carriedParts = [];
  fakeWindow.GrimoireNative.saveExportPart = (handle, mime, reply) => { carriedParts.push(handle); setTimeout(() => ref.exportFolder.saved(reply, true, ''), 0); };
  const left = await ref.runLeft(cut, books);
  assert.equal(left.length, 30 - cut.done.length);
  // Covers made small waited while it wrote, and were taken up again after -- stopped short or not.
  assert.equal(thumbHolds[0], true);
  assert.equal(thumbHolds.at(-1), false);
  assert.equal(thumbHolds.filter((on) => on).length, thumbHolds.filter((on) => !on).length);
  // Carried on at the size it began with -- written down with the run -- whatever else is passed.
  assert.equal(cut.size, 'small');
  pictureSizes.length = 0;
  const carried = await run(left, 100, { run: cut, kind: 'everything', size: 'full' });
  assert.ok(pictureSizes.every((size) => size === 'small'), 'carried on at another size');
  assert.match(carried.toasts.at(-1), /pictures at .+, .+ smaller/);
  assert.match(carriedParts[0], /\(part 3\)\.zip$/);
  const everyEntry = [...full.sinks.slice(0, 2), ...carried.sinks].flatMap((sink) => sink.entries);
  assert.equal(everyEntry.length, 30, 'a book missed or written twice');
  assert.equal(new Set(everyEntry).size, 30);
  // Finished: nothing left to carry on, and the folder let go of.
  assert.equal(saved.exportRun, null);
  // Closed part-way through a book: carried on, that book is tried once more; closed by it again, left out and named.
  const culprit = cut.order.find((id) => !cut.done.includes(id));
  const cutAt = { ...cut, trying: culprit };
  const again = await run(await ref.runLeft(cutAt, books), 100, { run: cutAt, kind: 'everything' });
  assert.ok(again.sinks.flatMap((sink) => sink.entries).includes(`Novel ${culprit}.epub`), 'not tried once more');
  const cutTwice = { ...cut, trying: culprit, crashes: { [culprit]: 1 } };
  const twice = await run(await ref.runLeft(cutTwice, books), 100, { run: cutTwice, kind: 'everything' });
  assert.ok(!twice.sinks.flatMap((sink) => sink.entries).includes(`Novel ${culprit}.epub`), 'tried a third time');
  assert.match(twice.toasts.at(-1), new RegExp(`left out, having closed the app twice: “Novel ${culprit}” — export it on its own`));
  // Which book it is on, written down before each.
  assert.match(app, /if \(early\) \{ run = \{ \.\.\.run, trying: book\.id \}; await store\.saveSettings\(\{ exportRun: run \}\); \}/);
  // A book added meanwhile goes in the rest of an export of every book; a book gone is just not there.
  const added = [...books.filter((b) => b.id !== 29), { id: 99, title: 'New one', folder: 'Korean', mb: 1 }];
  const leftNow = await ref.runLeft({ ...cut, kind: 'everything' }, added);
  assert.ok(leftNow.some((b) => b.id === 99) && !leftNow.some((b) => b.id === 29));
  assert.equal(leftNow.at(-1).id, 99, 'not after the rest');
  delete fakeWindow.GrimoireNative.exportSetFolderName;
  delete fakeWindow.GrimoireNative.chooseExportSetFolder;
  delete fakeWindow.GrimoireNative.saveExportPart;
  /* Room on the phone: an export stops before it runs short -- what is saved
   * kept to carry on, what waits in the app's storage let go -- and never
   * starts with too little. The phone's free space told by Android. */
  const GB = 1073741824;
  let free = 50 * GB;
  fakeWindow.GrimoireNative.freeSpace = () => String(free);
  // Into a folder, zips under 100 MB: the first zip saved, then the phone short of room.
  const roomFor = 2 * GB + 100 * MB;
  fakeWindow.GrimoireNative.chooseExportSetFolder = () => setTimeout(() => ref.exportFolder.chosen('Roomy'), 0);
  fakeWindow.GrimoireNative.saveExportPart = (handle, mime, reply) => setTimeout(() => { free = roomFor - 1; ref.exportFolder.saved(reply, true, ''); }, 0);
  const short = await run(books, 100, { kind: 'everything' });
  assert.match(short.toasts.at(-1), /^Stopped to keep room on your phone: 2\.1 GB free, and an export keeps 2\.1 GB free while it writes — the 1 zip before is in “Roomy”\./);
  assert.match(short.toasts.at(-1), /Your library is untouched\. Free some space, then export again to carry on from there\.$/);
  // What was saved stays written down to carry on; the zip under way let go.
  assert.ok(saved.exportRun, 'nothing kept to carry on');
  assert.equal(saved.exportRun.zips, 1);
  assert.deepEqual(saved.exportRun.done, short.sinks[0].entries.map((name) => +name.match(/\d+/)[0]));
  assert.equal(saved.exportRun.trying, null, 'a book blamed for a full phone');
  assert.ok(short.sinks.at(-1).discarded, 'the zip under way kept, taking room');
  // Never begun with too little.
  free = GB;
  const roomless = await run(books.slice(0, 3), 0);
  assert.match(roomless.toasts.at(-1), /^Stopped to keep room on your phone: 1\.0 GB free, and an export keeps 3\.0 GB free/);
  assert.ok(roomless.sinks.every((sink) => sink.discarded), 'a zip left in the app’s storage');
  assert.ok(!/to carry on from there/.test(roomless.toasts.at(-1)));
  // Android not saying (an older app): not stopped for it.
  fakeWindow.GrimoireNative.freeSpace = () => '';
  const unsaid = await run(books.slice(0, 3), 0);
  assert.ok(!/Stopped to keep room/.test(unsaid.toasts.at(-1)));
  delete fakeWindow.GrimoireNative.freeSpace;
  delete fakeWindow.GrimoireNative.chooseExportSetFolder;
  delete fakeWindow.GrimoireNative.saveExportPart;
  saved.exportRun = null;
  // No limit: one zip, saved as ever -- at full size unless asked, nothing said of pictures.
  pictureSizes.length = 0;
  const one = await run(books, 0);
  assert.ok(pictureSizes.every((size) => size === undefined), 'made smaller unasked');
  assert.ok(!/pictures at/.test(one.toasts.at(-1)));
  const smallOne = await run(books.slice(0, 3), 0, { size: 'screen' });
  assert.match(smallOne.toasts.at(-1), /^3 books written out · pictures at .+, 3(\.0)? MB smaller — choose where to save them$/);
  // An older run written down without a size carries on at full size.
  pictureSizes.length = 0;
  const { size: _gone, ...older } = cut;
  void _gone;
  await run(await ref.runLeft(older, books), 100, { run: older, kind: 'everything' });
  assert.ok(pictureSizes.every((size) => size === undefined));
  assert.equal(one.sinks.length, 1);
  assert.equal(one.sinks[0].name, 'Library.zip');
  assert.equal(one.sinks[0].entries.length, 30);
  // The size asked once and remembered; the choices; a book named twice kept twice.
  assert.match(app, /const EXPORT_LIMITS = \[0, 2048, 1024, 500, 250, 100\];/);
  assert.match(app, /store\.saveSettings\(\{ exportZipMB: limit, exportManySize: size \}\)/);
  assert.match(app, /return askExportParts\(books\);/);
  assert.match(app, /while \(open\.used\.has\(entry\)\) entry = first\.replace/);
  assert.match(app, /bridge\.finishExportSet\(JSON\.stringify\(closed\.map\(\(each\) => each\.made\)\), mimeType\);/);
  const java = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');
  assert.match(java, /new Intent\(Intent\.ACTION_OPEN_DOCUMENT_TREE\)/);
  assert.match(java, /DocumentsContract\.createDocument\(\s*getContentResolver\(\), folder, type, file\.getName\(\)\);/);
  assert.match(java, /if \(written >= 0 && written != file\.length\(\)\)/);
  // Kept should Android close the app while the folder is chosen; never dropped without a word.
  assert.match(java, /\.putString\(STAGED_SET, files\.isEmpty\(\) \? null : paths\.toString\(\)\)/);
  assert.match(java, /if \(stagedSet\.isEmpty\(\)\) restoreSet\(\);/);
  assert.match(java, /Not saved — no folder was chosen/);
  assert.match(read('app/src/main/java/com/grimoire/ereader/GrimoireBridge.java'), /public void finishExportSet\(String handles, String mimeType\)/);
});

await t('an export survives Android closing the app while the save screen is open', () => {
  const java = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');
  // Where the file is, kept across the restart...
  assert.match(java, /outState\.putString\(STAGED_PATH, staged\.getAbsolutePath\(\)\)/);
  assert.match(java, /restoreStagedExport\(savedInstanceState\);/);
  assert.match(java, /getSharedPreferences\("exports", MODE_PRIVATE\)/);
  // ...and never dropped without a word.
  const result = java.slice(java.indexOf('protected void onActivityResult'), java.indexOf('staging.execute(() -> {', java.indexOf('protected void onActivityResult')));
  assert.ok(!/if \(target == null \|\| source == null\) return;/.test(result), 'a lost export is still silent');
  assert.match(result, /The export was lost while the save screen was open/);
  assert.match(result, /Not saved — no place was chosen/);
  // What it says is held until the page that will show it is ready.
  assert.match(java, /if \(!readerReady \|\| webView == null\) \{\s*heldCalls\.add\(call\);/);
  assert.match(java, /readerReady = true;\s*flushHeldCalls\(\);/);
  const rebuild = java.slice(java.indexOf('private void rebuildWebView'), java.indexOf('webView.loadUrl(START_URL);', java.indexOf('private void rebuildWebView')));
  assert.match(rebuild, /readerReady = false;/);
});

await t('a book written out and given back is the same book, not a second copy', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const epub = await import(new URL('../app/src/main/assets/www/js/epub.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  const fixture = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  const bytesOf = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(Buffer.from(reader.result));
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });
  const original = new File([fixture], 'round-trip-almanac.epub');
  const first = await library.importFiles([original], {});
  assert.equal(first.added, 1);
  const book = (await store.byIndex('books', 'fingerprint', `round-trip-almanac.epub:${original.size}`))[0];

  // Written out, it says which book it is -- the same thing every time.
  const { blob } = await epub.buildEpub(book.id, {});
  const opf = await (await JSZip.loadAsync(await bytesOf(blob))).file('OEBPS/content.opf').async('string');
  assert.match(opf, new RegExp(`<dc:identifier id="pub-id">urn:grimoire:${encodeURIComponent(book.fingerprint).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</dc:identifier>`));
  const again = await epub.buildEpub(book.id, {});
  const opf2 = await (await JSZip.loadAsync(await bytesOf(again.blob))).file('OEBPS/content.opf').async('string');
  assert.equal(/<dc:identifier[^>]*>([^<]*)</.exec(opf)[1], /<dc:identifier[^>]*>([^<]*)</.exec(opf2)[1]);

  // Given back while the book is on the shelf: recognised, not added.
  const exported = new File([await bytesOf(blob)], 'The Salt Almanac.epub');
  const back = await library.importFiles([exported], {});
  assert.equal(back.added, 0, 'the export came in as a second copy');
  assert.equal(back.already, 1);
  assert.deepEqual(back.existing, [book.id]);

  // With the book in the Bin, the export takes its place -- and remembers
  // which book it is, so the original file is then the same book too.
  await library.binBooks([book.id]);
  const replaced = await library.importFiles([exported], {});
  assert.equal(replaced.added, 1);
  assert.equal(replaced.replaced, 1);
  const now = (await store.all('books')).filter((b) => b.sourceId === book.fingerprint);
  assert.equal(now.length, 1);
  const theOriginal = await library.importFiles([original], {});
  assert.equal(theOriginal.added, 0, 'the original file came in beside its own export');
  assert.equal(theOriginal.already, 1);

  /* A different book sharing that identity is not it. Books the queue built
   * side by side once got one between them ("built:<time>"), and a file
   * written out of one was said to be on the shelf as the other. */
  await store.put('books', { ...now[0], title: '凶猛道侣也重生了', chapterCount: 4705 });
  const notIt = await library.importFiles([new File([await bytesOf(blob)], 'given back.epub')], {});
  assert.equal(notIt.added, 1, 'a file written out of one book was taken for another sharing its identity');
  assert.ok(!notIt.already);
  assert.match(read('app/src/main/assets/www/js/build.js'), /fingerprint: `built:\$\{Date\.now\(\)\}:\$\{Math\.random\(\)/);
});

await t('a book sent from another app is opened once, not every time the app is', async () => {
  const java = fs.readFileSync(new URL('../app/src/main/java/com/grimoire/ereader/MainActivity.java', import.meta.url), 'utf8');
  const create = java.slice(java.indexOf('protected void onCreate('), java.indexOf('private static boolean launchedFromHistory'));
  // Opened from recent apps, the activity is handed the file it was first
  // started with; rebuilt after Android reclaimed it, it has saved state.
  // Neither is a file being sent.
  assert.match(create, /if \(savedInstanceState == null && !launchedFromHistory\(getIntent\(\)\)\) \{\s*handleIncomingIntent\(getIntent\(\)\);/);
  assert.match(java, /\(intent\.getFlags\(\) & Intent\.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY\) != 0/);
  // Handled, it is forgotten.
  const handle = java.slice(java.indexOf('private void handleIncomingIntent('), java.indexOf('void onReaderReady()'));
  assert.match(handle, /pendingUri = data\.toString\(\);[\s\S]{0,200}setIntent\(new Intent\(Intent\.ACTION_MAIN\)\);/);
  // A file sent while the app is already open still arrives.
  assert.match(java, /protected void onNewIntent\(@NonNull Intent intent\) \{\s*super\.onNewIntent\(intent\);\s*setIntent\(intent\);\s*handleIncomingIntent\(intent\);/);
  // And nothing in the page opens a book by itself at launch.
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  const boot = app.slice(app.indexOf('async function boot()'));
  assert.ok(!/openBook\(/.test(boot.slice(0, boot.indexOf('\n}\n'))), 'boot opens a book');
});

/* ── MOBI ────────────────────────────────────────────────────────────── */

console.log('mobi');

await t('a MOBI reads as a book: its title, author, chapters, picture and cover', async () => {
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const bytes = fs.readFileSync(new URL('./fixtures/lantern.mobi', import.meta.url));
  const book = await parse.parse(new File([bytes], 'lantern.mobi'), null, {});
  assert.equal(book.format, 'MOBI');
  assert.equal(book.title, 'The Lantern Keeper');
  assert.equal(book.author, 'Ada Lantern');
  assert.equal(book.lang, 'en');
  // Cut at its page break, each named by its heading.
  assert.deepEqual(book.chapters.map((c) => c.title), ['The Lantern Keeper', 'Second Light']);
  // PalmDOC-packed, UTF-8, and across more than one text record.
  assert.match(book.chapters[0].html, /The café below stayed open late, and the naïve visitors/);
  assert.match(book.chapters[0].html, /Line 60 of the first chapter/);
  assert.match(book.chapters[1].html, /the keeper slept/);
  // The picture in the text, taken out of its record and pointed at.
  assert.equal(book.images.length, 1);
  assert.equal(book.images[0].blob.type, 'image/png');
  assert.ok(book.chapters[0].html.includes(`data-img="${book.images[0].href}"`));
  assert.equal(book.coverBlob?.type, 'image/png');
  // Through the same reader as an EPUB: nothing of Kindle markup survives.
  assert.ok(!/mbp:|recindex/i.test(book.chapters.map((c) => c.html).join('')));
  assert.ok(book.words > 1000);
});

await t('a Kindle book locked with DRM says so, rather than coming out as nonsense', async () => {
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const bytes = Buffer.from(fs.readFileSync(new URL('./fixtures/lantern.mobi', import.meta.url)));
  const first = bytes.readUInt32BE(78);
  bytes.writeUInt16BE(2, first + 12);          // encryption: Mobipocket DRM
  await assert.rejects(parse.parse(new File([bytes], 'Locked.mobi'), null, {}), /locked to a Kindle \(DRM\)/);
});

await t('importing a MOBI, or a MOBI in a zip, or one with no extension, puts it on the shelf', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  const bytes = fs.readFileSync(new URL('./fixtures/lantern.mobi', import.meta.url));
  const before = new Set((await store.all('books')).map((b) => b.id));
  const out = await library.importFiles([new File([bytes], 'Lantern.mobi')], {});
  assert.equal(out.added, 1, JSON.stringify(out.failed));
  const [book] = (await store.all('books')).filter((b) => !before.has(b.id));
  assert.equal(book.title, 'The Lantern Keeper');
  assert.equal(book.format, 'MOBI');
  assert.equal(book.chapterCount, 2);
  assert.equal((await store.byIndex('images', 'bookId', book.id)).length, 1);
  assert.ok(book.coverBlob, 'no cover');
  before.add(book.id);

  const zip = new JSZip();
  zip.file('Kindle/Zipped Lantern.mobi', bytes);
  const zipped = await library.importFiles([new File([await zip.generateAsync({ type: 'uint8array' })], 'kindle.zip')], {});
  assert.equal(zipped.added, 1, JSON.stringify(zipped.failed));
  const [inZip] = (await store.all('books')).filter((b) => !before.has(b.id));
  assert.equal(inZip.folder, 'Kindle');
  assert.equal(await parse.nameWithFormat('download', new File([bytes], 'download')), 'download.mobi');
  for (const b of [book, inZip]) await store.deleteBook(b.id);
});

await t('Build takes a MOBI as a part', async () => {
  build.clear();
  const bytes = fs.readFileSync(new URL('./fixtures/lantern.mobi', import.meta.url));
  const epub = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  await build.add([new File([bytes], 'Volume 1.mobi'), new File([epub], 'Volume 2.epub')]);
  const { book, failed } = await build.build({ title: 'Lantern and Almanac' });
  assert.equal(failed.length, 0, JSON.stringify(failed));
  const chapters = (await store.byIndex('chapters', 'bookId', book.id)).sort((a, b) => a.index - b.index);
  // Named with the part it came from, as Build names every part's chapters.
  assert.equal(chapters[0].title, 'Volume 1 — The Lantern Keeper');
  assert.ok(chapters.length >= 3, `${chapters.length} chapters`);
  assert.equal((await store.byIndex('images', 'bookId', book.id)).length >= 1, true);
  build.clear();
  await store.deleteBook(book.id);
});

await t('a big MOBI builds without holding its pictures, and moves the bar while it opens', async () => {
  // Pictures go to storage as each part is read, a dozen at a time, as an
  // import's do -- an omnibus is fifty megabytes of them.
  const buildSrc = fs.readFileSync(new URL('../app/src/main/assets/www/js/build.js', import.meta.url), 'utf8');
  assert.match(buildSrc, /const onImage = async \(image\) => \{[\s\S]{0,400}if \(pending\.length >= 12\) await flush\(\);/);
  assert.match(buildSrc, /\{ prefix: part\.prefix \?\? null, onImage \}/);
  // Behaviour: the pictures land, keyed to the part and the right chapter.
  build.clear();
  const bytes = fs.readFileSync(new URL('./fixtures/lantern.mobi', import.meta.url));
  await build.add([new File([bytes], 'One.mobi'), new File([bytes], 'Two.mobi')]);
  const { book } = await build.build({ title: 'Two lanterns' });
  const images = await store.byIndex('images', 'bookId', book.id);
  assert.deepEqual(images.map((i) => i.href.split('/')[0]).sort(), ['p0', 'p1']);
  const chapters = (await store.byIndex('chapters', 'bookId', book.id)).sort((a, b) => a.index - b.index);
  const second = images.find((i) => i.href.startsWith('p1/'));
  assert.ok(chapters[second.chapterIndex].html.includes(`data-img="${second.href}"`), 'a picture points at the wrong chapter');
  build.clear();
  await store.deleteBook(book.id);

  const mobiSrc = fs.readFileSync(new URL('../app/src/main/assets/www/js/mobi.js', import.meta.url), 'utf8');
  // Opening is counted, record by record, rather than sitting at nothing.
  assert.match(mobiSrc, /const counted = source\(file, \(\) => \{/);
  // Chapters from the book's index of every chapter, not its short contents page.
  assert.match(mobiSrc, /ncx = await mobi\.getNCX\(\)/);
  assert.match(mobiSrc, /if \(group\.label \|\| !open \|\| !named\) \{/);
});

await t('the Kindle reader runs on the oldest WebView the app supports', async () => {
  const vendor = fs.readFileSync(new URL('../app/src/main/assets/www/vendor/foliate/mobi.js', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');   // the code, not what is said about it
  // Chrome 80: no private methods, no ??=, no replaceAll.
  assert.ok(!/^\s*(async\s+)?#\w+\s*\(/m.test(vendor), 'a private method');
  assert.ok(!/this\.#\w+\(/.test(vendor), 'a call to a private method');
  assert.ok(!/\?\?=|\|\|=|&&=/.test(vendor), 'a logical assignment');
  assert.ok(!/\.replaceAll\(/.test(vendor), 'replaceAll');
  // Loaded only when a Kindle book arrives.
  const parseSrc = fs.readFileSync(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url), 'utf8');
  assert.match(parseSrc, /await \(await import\('\.\/mobi\.js'\)\)\.parseMobi\(/);
  const mobiSrc = fs.readFileSync(new URL('../app/src/main/assets/www/js/mobi.js', import.meta.url), 'utf8');
  assert.match(mobiSrc, /await import\('\.\.\/vendor\/foliate\/mobi\.js'\)/);
  const manifest = fs.readFileSync(new URL('../app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.ok(manifest.includes('android:mimeType="application/x-mobipocket-ebook"'));
});

await t('what finishes while you read waits for the book to be put down', async () => {
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  // One place decides: in a book (the reader, or its own screens), or not.
  assert.match(app, /function viewChanged\(\) \{[\s\S]{0,300}?if \(current === 'reader'\) inBook = true;\s*else if \(!BESIDE_THE_BOOK\.has\(current\)\) inBook = false;/);
  assert.equal((app.match(/viewChanged\(\);/g) || []).length, 2, 'show() and back() both report the change');
  // A finished build opens its book only if Build is still on screen.
  // (Overnight, not between tries: Build stays up, saying when the next is.)
  assert.match(app, /if \(made && current === 'workshop' && !again\) await openBook\(made\);/);
  assert.match(app, /whenNotReading\(\(\) => toast\(paused\s*\?[\s\S]{0,400}?: failed\.length/);
  // An import's report, and the save screen of an export, wait too.
  const importer = app.slice(app.indexOf('async function importNow('), app.indexOf('return results;\n}', app.indexOf('async function importNow(')));
  assert.ok(!/(?<![\w.])toast\(/.test(importer.slice(importer.indexOf('const besides'))), 'an import still reports over the page');
  // (The save screen of one file, of parts saved together, and an import's report.)
  assert.equal((app.match(/await untilNotReading\(startedReading\);/g) || []).length, 3);
  // And the progress panel is a pill in a book, gone with the bars.
  const css = fs.readFileSync(new URL('../app/src/main/assets/www/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /body\.on-page\[data-chrome="none"\] \.import-progress/);
  // Beside the book (search, contents) the tab bar is there: the strip sits on it, not over their chips.
  assert.ok(!/body\.in-book[^{]*\.import-progress/.test(css), 'the pill placed on screens beside the book too');
  assert.match(read('app/src/main/assets/www/js/app.js'), /document\.body\.classList\.toggle\('on-page', current === 'reader'\);/);
  // A back that slips past the keyboard (Samsung's clipboard, deleting its items) does not leave the screen typed in.
  const activity = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');
  assert.match(activity, /public void handleOnBackPressed\(\) \{[\s\S]{0,500}?if \(keyboardUp\(\)\) return;/);
  assert.match(activity, /return insets != null && insets\.isVisible\(WindowInsetsCompat\.Type\.ime\(\)\) && hasWindowFocus\(\);/);
  /* And one that comes as the keyboard hides for a moment (the clipboard,
   * deleting): the page tells it by the keyboard's last showing, pushed with
   * the insets, and lets it go while a field is being typed in. */
  assert.match(activity, /boolean ime = windowInsets\.isVisible\(WindowInsetsCompat\.Type\.ime\(\)\) && hasWindowFocus\(\);/);
  assert.match(activity, /pushInsets\(bars, ime\);/);
  // Split screen: the keyboard counted only while this window has the focus, and again whenever that changes.
  assert.match(activity, /public void onWindowFocusChanged\(boolean hasFocus\) \{[\s\S]{0,200}if \(lastWindowInsets != null\) pushFrom\(lastWindowInsets\);/);
  assert.match(activity, /return insets != null && insets\.isVisible\(WindowInsetsCompat\.Type\.ime\(\)\) && hasWindowFocus\(\);/);
  assert.match(activity, /var ime=%b;if\(ime\|\|window\.GrimoireIme\)window\.GrimoireImeAt=Date\.now\(\);window\.GrimoireIme=ime;/);
  const field = document.createElement('input');
  field.type = 'search';
  document.body.appendChild(field);
  field.focus();
  const where = [...document.querySelectorAll('.view')].filter((v) => !v.hidden).map((v) => v.id).join();
  window.GrimoireIme = true;
  assert.equal(window.Grimoire.onBack(), true, 'a back with the keyboard up left');
  // Hidden a moment ago (the clipboard): still let go, the screen as it was.
  window.GrimoireIme = false;
  window.GrimoireImeAt = Date.now() - 300;
  assert.equal(window.Grimoire.onBack(), true, 'a back as the keyboard hid for a moment left');
  assert.equal([...document.querySelectorAll('.view')].filter((v) => !v.hidden).map((v) => v.id).join(), where);
  assert.equal(document.activeElement, field, 'the typing was ended');
  // Long closed, or a box that is not typed in: back as ever.
  assert.match(read('app/src/main/assets/www/js/app.js'), /return !!window\.GrimoireIme \|\| Date\.now\(\) - \(window\.GrimoireImeAt \|\| 0\) < TYPING_BACK_MS;/);
  assert.match(read('app/src/main/assets/www/js/app.js'), /onBack\(\) \{\s+if \(backWhileTyping\(\)\) return true;/);
  field.remove();
  window.GrimoireImeAt = 0;
});

await t('the copy button\'s amount part is about a fifth of the copy part', async () => {
  const css = fs.readFileSync(new URL('../app/src/main/assets/www/css/app.css', import.meta.url), 'utf8');
  // Specific enough to win over ".copy-row .btn.primary { flex: 1 }".
  assert.match(css, /\.copy-row \.copy-split \.copy-amount \{ flex: 0 0 18%;/);
  assert.match(css, /\.copy-row \.copy-split #copy-chapter \{ flex: 1 1 auto;/);
});

await t('a Kindle book is read in blocks, and its pictures are kept as pieces of the file', async () => {
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const bytes = fs.readFileSync(new URL('./fixtures/lantern.mobi', import.meta.url));
  let slices = 0;
  const file = new File([bytes], 'lantern.mobi');
  const counting = new Proxy(file, {
    get(target, key) {
      if (key === 'slice') return (...args) => { slices += 1; return target.slice(...args); };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  Object.defineProperty(counting, 'name', { value: 'lantern.mobi' });
  const book = await parse.parse(counting, null, {});
  assert.equal(book.chapters.length, 2);
  // A handful of reads, not one per record.
  assert.ok(slices < 25, `${slices} reads of a ${bytes.length}-byte book`);
  const mobiSrc = fs.readFileSync(new URL('../app/src/main/assets/www/js/mobi.js', import.meta.url), 'utf8');
  assert.match(mobiSrc, /return type \? file\.slice\(from, to, type\) : null;/);
});

await t('a tap in the middle shows or hides the bars without moving the page', async () => {
  const src = fs.readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  // The place is measured against the flow of columns, so a page turn still
  // sliding cannot make it read a page late (which was "the start of the
  // chapter" on its second page).
  const measure = src.slice(src.indexOf('function pageOfRange('), src.indexOf('/** Distance from the top'));
  assert.match(measure, /const origin = flow\.getBoundingClientRect\(\)\.left;/);
  assert.ok(!/state\.page \* pageWidth\(\)/.test(measure), 'still measured from the screen');
  // A re-flow keeps the place it was given, rather than taking the top of
  // the new page -- which walked the reader backwards a part-page per tap.
  assert.match(src, /if \(!keepAnchor\) state\.anchor = currentAnchor\(\);/);
  const repaginate = src.slice(src.indexOf('export function repaginate('), src.indexOf('function keepPassageWhole('));
  assert.match(repaginate, /show\(pageAtAnchor\(anchor, chapter\) \?\? state\.page, \{ animate: false, keepAnchor: true \}\)/);
});

/* ── RAR ─────────────────────────────────────────────────────────────── */

console.log('rar');

/* Two real archives, small enough to carry here rather than as files.
 *
 * RAR5_SOLID is RAR 5, compressed and solid -- libarchive's
 * test_read_format_rar5_solid.rar (BSD 2-clause). It proves the decoder
 * itself, which the stored archives the fixture builder makes cannot.
 * LOCKED has encrypted headers, password 1234 -- node-unrar-js's
 * HeaderEnc1234.rar (MIT). */
const RAR5_SOLID = 'UmFyIRoHAQAJ78hvCwEFBwQGAQGAgIAA5TdjDCYCAwunAwSwCaSDAs1wynyAHQEIdGVzdC5iaW4KAxOLV6xb+BitHs01owEodlVWQfRgWNsMfHGMGDHxxiyyxjGWTGDBZZZZDHxsssmMYskJ8ZCSST4yEhJJJISfOSSSEISSQhCSSQkkhCEvfnvmvfNaSlc5nqnT7me2XOjL3N9v7m97810a5zfXrl+/zvlq1rVa6df3Oct+a8/ebrdvo3u5W9/4ZoAEABANSlwHzz9fn7/b6fP4/D3+72+z1en0efzeXyeLw9/vdzt9rs9jr9XqdLo8/nc3mcvlcnkcbicLg8Dfb3ebvdbncbfbbTZ7LYa/XazVanUafTaXSaLQ6DPZzN5nMV2Xy2VylVU1GTyOPx2MpqWko8XicRhsLhJ+enZybmpnAX+/Xy9Xm73a6XO5XG3222SCoUa+yogW3hbbde0swbc8IjZlzQJhCQzSUcGW0JJtLIxSrP0XCT1Vq/flrHkjIlJW4pW4FLyRYKTKilCp7qVbKlo7wWxli397LoX0vHLl9ZgpSZKgmiq5stXOFxZ0vBPE9nywNAVZQltcOXWoi/GKLB0ZZ2kLh0peumKYxpZqnLj5AvlkioagtbUl3aoparLP1hdOtKTriMzcbuknAgMLgQEEgCCkgwLGshN+wB0BCXRlc3QxLmJpbgoDE2dfrFsaWp4QRmJ+aABABADVGzBJC0+9ne/6RJBbxBbbr2oJg254RGzLmgTAEhmko4MtoSTaWRjG/BHxpLn6A2kojZlzQJfCQzSUcGW0JJtLIxjegj40lz1AbSURsy5oEvBIZpKODLaEk2lkYpTvhdljrlxu+Wuxb3V2EX64vXy4r3i4o3X/rjPwrqeSBCcCAwuYAASAIKSDAsuvZvHAHQEJdGVzdDIuYmluCgMTel+sWy1UcxdGCRVoAEAEANbPj+/xgYzU/lO+I/x/M/Bo7yzjJwIDC6kABIAgpIMC2SOxn8AdAQl0ZXN0My5iaW4KAxN+X6xb0D0AA0Y6JmgAQAQA4TPj+sIf382Nq2gcSCNYAcSCNYAcSCNYAb5TviP8fzPwGKwj+ScCAwuYAASAIKSDAtQ+xBDAHQEJdGVzdDQuYmluCgMTgV+sW6EmHRJFChVoAEAEAOCz4/ojAxmx/Kd8R/j+Z+Dn4U6XJwIDC64ABIAgpIMC8lXRucAdAQl0ZXN0NS5iaW4KAxNcZ6xbG9RFEEQ1K2gAQAQA4DPj+saf395GaEuH2oQzQIMPtQhmfP4fahDM8ew/4U74j/H8z8BtS83NJwIDC5gABIAgpIMC/0ikNsAdAQl0ZXN0Ni5iaW4KAxNfZ6xbO4/UF0UKFWgAQAQA37Pj+iMDGbH8p3xH+P5n4B13VlEDBQQA';
const LOCKED = 'UmFyIRoHAM6Zc4AADQAAAAAAAAAAAAAAAAAAAJPPq+tC7kb+20uYk0gq0MEW0RnMY87mJjVfk2pZ2l1hswZtLi3a3Tttx7+sAOo3yWhEDDlEV4/ZPa5HRtzk4ixxzAUX3NLdvGFtZzwNvrKER1U11CO58cEJYwMAb00mSQAAAAAAAAAAZe5YSqjdugsoKY2ljG5uBLezMVJhXr3/OEQAsi/rqqu2TzNN2+YlsYs7VgvvGm43ULoFeXNCHpwVtn+Ce+97gvXUeBs7k5xe4jIY084mD1tZyoG78cgcVKKhGnVpbN0DAAAAAAAAAACmAnZVHOHZezeKX5/8e6oS0CvlpebpmGzHcMoWvlyhcaDIZ38lgTkb5o2AbvKIpRYV1gIDXx+H2bbpACoTobXN7ge5vwHtUrbs64LyxHHoyjr/KtejMtZ69osAIX1DDpUAAAAAAAAAACQnI+yOgBdTJlP42jhLQRE=';

const rar = await import(new URL('../app/src/main/assets/www/js/rar.js', import.meta.url).href);
{
  // The page fetches the decoder; a test has no page to fetch from.
  const unrar = await import(new URL('../app/src/main/assets/www/vendor/unrar/index.js', import.meta.url).href);
  const wasm = fs.readFileSync(new URL('../app/src/main/assets/www/vendor/unrar/unrar.wasm', import.meta.url));
  rar.useDecoder(unrar, Uint8Array.from(wasm).buffer);
}
const fixtureFile = (name, as = name) => new File([Uint8Array.from(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url)))], as);
const zipNames = async (file) => {
  const JSZip = (await import('jszip')).default;
  const { readArrayBuffer } = await import(new URL('../app/src/main/assets/www/js/blobs.js', import.meta.url).href);
  const zip = await JSZip.loadAsync(await readArrayBuffer(file));
  return Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
};

await t('a RAR is unpacked into the ZIP it could have been', async () => {
  const comic = await rar.rarToZip(fixtureFile('comic.cbr'));
  assert.equal(comic.name, 'comic.cbz', 'a .cbr did not stay a comic');
  assert.deepEqual(await zipNames(comic), ['page1.png', 'page10.png', 'page2.png']);
  const books = await rar.rarToZip(fixtureFile('books.rar'));
  assert.equal(books.name, 'books.zip');
  assert.deepEqual(await zipNames(books), ['Comics/Nested Comic.cbr', 'Volume 1/Salt Almanac.epub']);
});

await t('RAR 5, compressed and solid, comes out whole', async () => {
  const solid = new File([Buffer.from(RAR5_SOLID, 'base64')], 'solid.rar');
  assert.ok(await rar.isRar(solid));
  const out = await rar.rarToZip(solid);
  const JSZip = (await import('jszip')).default;
  const { readArrayBuffer } = await import(new URL('../app/src/main/assets/www/js/blobs.js', import.meta.url).href);
  const zip = await JSZip.loadAsync(await readArrayBuffer(out));
  const sizes = {};
  for (const name of Object.keys(zip.files)) sizes[name] = (await zip.files[name].async('uint8array')).length;
  assert.deepEqual(sizes, {
    'test.bin': 1200, 'test1.bin': 4096, 'test2.bin': 4096, 'test3.bin': 4096,
    'test4.bin': 4096, 'test5.bin': 4096, 'test6.bin': 4096,
  });
});

await t('a locked, damaged or empty RAR says which', async () => {
  await assert.rejects(rar.rarToZip(new File([Buffer.from(LOCKED, 'base64')], 'Locked.rar')),
    /“Locked\.rar” is locked with a password/);
  const whole = fs.readFileSync(new URL('./fixtures/comic.cbr', import.meta.url));
  await assert.rejects(rar.rarToZip(new File([whole.subarray(0, 40)], 'Cut.cbr')), /“Cut\.cbr” is damaged or did not finish downloading|“Cut\.cbr” could not be unpacked/);
});

await t('importing a .cbr makes a comic; a .rar of books makes its books, folders kept', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const before = new Set((await store.all('books')).map((b) => b.id));
  const fresh = async () => (await store.all('books')).filter((b) => !before.has(b.id));

  const one = await library.importFiles([fixtureFile('comic.cbr', 'Rar Comic.cbr')], {});
  assert.equal(one.added, 1, `a .cbr came in as ${one.added}: ${JSON.stringify(one.failed)}`);
  const [comic] = await fresh();
  assert.equal(comic.format, 'CBZ');
  assert.equal(comic.imageCount, 3);
  assert.equal(comic.title, 'Rar Comic');

  // The same file again is the same book.
  const again = await library.importFiles([fixtureFile('comic.cbr', 'Rar Comic.cbr')], {});
  assert.equal(again.added, 0);
  assert.equal(again.already, 1, 'the same .cbr imported twice made two books');

  before.add(comic.id);
  const many = await library.importFiles([fixtureFile('books.rar', 'Rar Books.rar')], {});
  assert.equal(many.added, 2, `a .rar of books came in as ${many.added}: ${JSON.stringify(many.failed)}`);
  const made = await fresh();
  const almanac = made.find((b) => b.title === 'The Salt Almanac');
  const nested = made.find((b) => b.format === 'CBZ');
  assert.equal(almanac?.folder, 'Volume 1', 'the folder inside the RAR was not kept');
  // A .cbr inside it is unpacked in its turn, and is a comic too.
  assert.equal(nested?.folder, 'Comics');
  assert.equal(nested?.imageCount, 3);
  for (const b of [comic, ...made]) await store.deleteBook(b.id);
});

await t('archives inside archives are opened on import, three deep, folders kept', async () => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  const zipped = async (entries) => {
    const zip = new JSZip();
    for (const [name, body] of Object.entries(entries)) zip.file(name, body);
    return zip.generateAsync({ type: 'uint8array' });
  };
  const story = (title) => `${title.toUpperCase()}\n\nCHAPTER ONE\n\nText of ${title}.\n`;
  const before = new Set((await store.all('books')).map((b) => b.id));
  const fresh = async () => (await store.all('books')).filter((b) => !before.has(b.id));

  // Outer zip (1) › Volumes.zip (2) › Extras.zip (3) › Too Deep.zip (4).
  const tooDeep = await zipped({ 'Lost.txt': story('Lost') });
  const extras = await zipped({ 'Extra One.txt': story('Extra One'), 'Too Deep.zip': tooDeep });
  const volumes = await zipped({
    'Volume 1.txt': story('Volume 1'),
    'Volume 2.txt': story('Volume 2'),
    'Extras.zip': extras,
  });
  const single = await zipped({ 'Lonely.txt': story('Lonely') });
  const comic = await zipped({ 'p1.png': PNG, 'p2.png': PNG, 'p3.png': PNG });
  const rarBooks = fs.readFileSync(new URL('./fixtures/books.rar', import.meta.url));
  const outer = new File([await zipped({
    'Top.txt': story('Top'),
    'Series/Volumes.zip': volumes,
    'Single.zip': single,
    'Comics/Picture Book.zip': comic,
    'Packed.rar': rarBooks,
  })], 'Nested Library.zip');

  const out = await library.importFiles([outer], {});
  const made = await fresh();
  const folderOf = (title) => made.find((b) => b.title === title)?.folder;
  // Top, Volume 1, Volume 2, Extra One, Lonely, the comic, and the RAR's two.
  assert.equal(out.added, 8, `came in as ${out.added}: ${JSON.stringify(out.failed)}`);
  assert.equal(folderOf('Top'), '');
  assert.equal(folderOf('Volume 1'), 'Series/Volumes', 'an inner archive of several books is a folder');
  assert.equal(folderOf('Extra One'), 'Series/Volumes/Extras', 'three deep');
  assert.equal(folderOf('Lonely'), '', 'an inner archive of one book is just that book');
  assert.equal(made.find((b) => b.format === 'CBZ' && b.imageCount === 3 && b.folder === 'Comics')?.title, 'Picture Book',
    'a zip of pictures inside is a comic');
  assert.equal(folderOf('The Salt Almanac'), 'Packed/Volume 1', 'a RAR inside a zip is opened, its folders kept');
  assert.ok(made.some((b) => b.folder === 'Packed/Comics' && b.format === 'CBZ'), 'and the .cbr inside that RAR');
  // Four deep is not opened, and says so -- naming where it was.
  assert.equal(out.failed.length, 1, JSON.stringify(out.failed));
  assert.match(out.failed[0].name, /Nested Library\.zip \/ Series\/Volumes\.zip \/ Extras\.zip \/ Too Deep\.zip/);
  assert.match(out.failed[0].reason, /3 deep at most/);
  assert.ok(!made.some((b) => b.title === 'Lost'));

  // The same archive again adds nothing: every book, however deep, is known.
  const again = await library.importFiles([outer], {});
  assert.equal(again.added, 0, `a second import added ${again.added}`);
  for (const b of made) await store.deleteBook(b.id);
});

await t('Build still reads one level: an archive of archives is not opened there', async () => {
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  zip.file('inner.zip', 'x');
  const file = new File([await zip.generateAsync({ type: 'uint8array' })], 'outer.zip');
  await assert.rejects(parse.expandArchive(file), /Extract it once/);
  const opened = await parse.expandArchive(file, null, { nested: true });
  assert.deepEqual(opened.archives.map((a) => a.name), ['inner.zip']);
  assert.match(fs.readFileSync(new URL('../app/src/main/assets/www/js/build.js', import.meta.url), 'utf8'),
    /expandArchive\(file, \(fraction, name\) =>\s*onProgress\?\.\(`Opening \$\{name\}`, fraction\)\);/, 'Build does not ask for nested archives');
});

await t('named wrong either way: a ZIP called .cbr, a RAR called .cbz, a RAR with no name', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const before = new Set((await store.all('books')).map((b) => b.id));
  const out = await library.importFiles([
    fixtureFile('comic.cbz', 'Zip Called Cbr.cbr'),
    fixtureFile('comic.cbr', 'Rar Called Cbz.cbz'),
  ], {});
  assert.equal(out.added, 2, JSON.stringify(out.failed));
  const made = (await store.all('books')).filter((b) => !before.has(b.id));
  assert.ok(made.every((b) => b.format === 'CBZ' && b.imageCount === 3));
  for (const b of made) await store.deleteBook(b.id);
  // Named by its first bytes when it has no extension.
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  assert.equal(await parse.nameWithFormat('download', fixtureFile('comic.cbr')), 'download.rar');
  // A locked one fails on its own, with the reason.
  const locked = await library.importFiles([new File([Buffer.from(LOCKED, 'base64')], 'Locked.cbr')], {});
  assert.equal(locked.added, 0);
  assert.match(locked.failed[0].reason, /locked with a password/);
});

await t('Build takes a RAR as a part, as it takes a ZIP', async () => {
  build.clear();
  const parts = await build.add([fixtureFile('comic.cbr', 'Chapter 1.cbr')]);
  assert.equal(parts.length, 1);
  assert.match(parts[0].name, /^Chapter 1/);
  const { book } = await build.build({ title: 'Built from a RAR' });
  assert.equal(book.chapters >= 1, true);
  const images = await store.byIndex('images', 'bookId', book.id);
  assert.equal(images.length, 3, 'the pages of the RAR did not make it into the book');
  build.clear();
  await store.deleteBook(book.id);
});

await t('the decoder is the app\'s own, loaded only when a RAR arrives', async () => {
  const src = fs.readFileSync(new URL('../app/src/main/assets/www/js/rar.js', import.meta.url), 'utf8');
  assert.match(src, /import\('\.\.\/vendor\/unrar\/index\.js'\)/);
  assert.match(src, /fetch\(new URL\('\.\.\/vendor\/unrar\/unrar\.wasm', import\.meta\.url\)\)/);
  // Nothing at the top of the module pulls it in.
  assert.ok(!/^import .*unrar/m.test(src));
  const manifest = fs.readFileSync(new URL('../app/src/main/AndroidManifest.xml', import.meta.url), 'utf8');
  for (const type of ['application/vnd.comicbook-rar', 'application/vnd.rar', 'application/x-rar-compressed']) {
    assert.ok(manifest.includes(`android:mimeType="${type}"`), `${type} is not offered to the app`);
  }
});

await t('a cover chosen in Build is the built book\'s, and is in the book', async () => {
  const covers = await import(new URL('../app/src/main/assets/www/js/coverpage.js', import.meta.url).href);
  const { chapterHtml } = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const fixture = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const chosen = new Blob([png, new Uint8Array(32)], { type: 'image/png' });

  build.clear();
  await build.add([new File([fixture], 'Covered Almanac.epub')]);
  const { book } = await build.build({ title: 'Built with a cover', cover: chosen });
  const made = await store.get('books', book.id);
  assert.equal(made.coverBytes, chosen.size, 'the chosen cover is not the book\'s');
  assert.equal(made.coverCustom, true);
  // The app then puts it into the book, as Details does.
  assert.ok(await covers.placeCover(book.id, chosen));
  const [first] = (await store.byIndex('chapters', 'bookId', book.id)).sort((a, b) => a.index - b.index);
  assert.match(chapterHtml(first), /data-img="grimoire-cover\//, 'the cover is not in the book');

  // Not chosen: the first part's, as before.
  build.clear();
  await build.add([new File([fixture], 'Plain Almanac.epub')]);
  const { book: plain } = await build.build({ title: 'Built without one' });
  assert.ok(!(await store.get('books', plain.id)).coverCustom);
  build.clear();
  await store.deleteBook(book.id);
  await store.deleteBook(plain.id);

  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  assert.match(app, /cover: buildCover,/);
  assert.match(app, /if \(buildCover\) \{\s*try \{\s*await covers\.placeCover\(book\.id, buildCover\);/);
  const html = fs.readFileSync(new URL('../app/src/main/assets/www/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('id="build-cover-pick"') && html.includes('id="build-cover-clear"'));
});

await t('Build shows the first book\'s cover, and offers every picture in every book', async () => {
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const { readArrayBuffer } = await import(new URL('../app/src/main/assets/www/js/blobs.js', import.meta.url).href);
  const fixture = (name, as = name) => new File([fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url))], as);
  // Found without reading the book: a Kindle book's cover record, a comic's
  // first page.
  const kindle = await parse.coverOf(fixture('lantern.mobi'));
  assert.equal(kindle?.type, 'image/png');
  const comic = await parse.coverOf(fixture('comic.cbz'));
  assert.ok(comic && comic.size > 0, 'no first page for a comic');
  assert.equal(await parse.coverOf(fixture('sample.pdf')), null, 'a PDF was read through for a cover');
  // Every picture, listed, each loaded only when asked for.
  const inComic = await parse.picturesInFile(fixture('comic.cbz'));
  // The fixtures' pictures are 1x1 spacers, which a cover is never chosen
  // from -- so none are offered.
  assert.deepEqual(inComic, []);
  assert.deepEqual(await parse.picturesInFile(fixture('lantern.mobi')), []);
  // A real picture is.
  const JSZip = (await import('jszip')).default;
  const zip = new JSZip();
  const big = new Uint8Array(4096); big.set([0x89, 0x50, 0x4E, 0x47, 13, 10, 26, 10]);
  zip.file('p/2.png', big); zip.file('p/10.png', big); zip.file('p/spacer.png', big.subarray(0, 100));
  const listed = await parse.picturesInFile(new File([await zip.generateAsync({ type: 'uint8array' })], 'pages.cbz'));
  assert.deepEqual(listed.map((p) => p.name), ['2.png', '10.png']);
  assert.equal(new Uint8Array(await readArrayBuffer(await listed[0].load()))[1], 0x50);   // PNG, when loaded

  build.clear();
  await build.add([fixture('lantern.mobi', 'Volume 1.mobi'), fixture('comic.cbz', 'Volume 2.cbz')]);
  assert.equal((await build.firstCover())?.type, 'image/png', 'Build does not know the first book\'s cover');
  const lists = await Promise.all(build.contents().map((part) => build.picturesOf(part)));
  assert.deepEqual(lists.map((list) => list.length), [0, 0], 'spacers were offered as covers');
  build.clear();

  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  assert.match(app, /shown = await build\.firstCover\(\);/);
  assert.match(app, /pictures: \(\) => build\.picturesOf\(part\)/);
  assert.match(app, /buildCoverFrom = 'book';/);
  assert.match(app, /if \(closeCoverPick\(\)\) return true;/);
  const html = fs.readFileSync(new URL('../app/src/main/assets/www/index.html', import.meta.url), 'utf8');
  for (const id of ['build-cover-clear', 'build-cover-from-books', 'build-cover-pick', 'cover-pick-sheet']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
});

await t('Details counts a book\u2019s chapters, whatever its record says, and keeps the count', async () => {
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  const details = app.slice(app.indexOf('async function openDetails'), app.indexOf('async function folderPicker'));
  // Split, joined, translated and web-made books carry no chapterCount (or a stale "chapters"): counted.
  assert.match(details, /store\.chapterCount\(book\.id\)\.then\(async \(count\) => \{/);
  assert.match(details, /shown\.textContent = count\.toLocaleString\(\);/);
  assert.match(details, /await store\.put\('books', \{ \.\.\.held, chapterCount: count \}\);/);
  assert.doesNotMatch(details, /\['Chapters', book\.chapterCount \?\? '—'\]/);
});

await t('a book or bundle takes its cover from any of its pictures, in Details', async () => {
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  const details = app.slice(app.indexOf('async function openDetails'), app.indexOf('async function folderPicker'));
  assert.match(details, /id="details-cover-from">From its pictures…</);
  // The book's own pictures, and every edition's for a bundle.
  assert.match(details, /const withPictures = \[book, \.\.\.editionBooks\];/);
  assert.match(details, /pictures: \(\) => picturesOfBook\(b\.id\)/);
  // Chosen, it is the new cover on Save, as a picture of your own is.
  assert.match(details, /onPick: \(cover\) => \{\s*newCover = cover;/);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  void library;
});

await t('a build is named for its first book when its parts share no name', async () => {
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  assert.equal(build.suggestedName([{ name: 'Reincarnated vol 1.epub' }, { name: 'Reincarnated vol 2.epub' }]), 'Reincarnated');
  assert.equal(build.suggestedName([{ name: 'The Long Road.epub' }, { name: 'Side Stories.epub' }]), 'The Long Road',
    'parts that share nothing were called "Built book"');
  assert.equal(build.suggestedName([{ name: '[Group] Title v01.cbz' }, { name: 'Title v02.cbz' }]), '[Group] Title v01');
  assert.equal(build.suggestedName([{ name: 'Only One.mobi' }]), 'Only One');
  assert.equal(build.suggestedName([]), '');
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  assert.match(app, /const suggested = build\.suggestedName\(parts\);/);
  assert.doesNotMatch(app, /'Built book'/);
  build.clear();
  const fixture = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  await build.add([new File([fixture], 'Almanac One.epub'), new File([fixture], 'Different Thing.epub')]);
  const { book } = await build.build({});
  assert.equal((await store.get('books', book.id)).title, 'Almanac One');
  build.clear();
});

await t('opened at a folder, imports and builds are filed in it', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  // A folder inside an archive is kept, beneath the one the shelf is open at.
  assert.equal(library.filedUnder('Manhwa', ''), 'Manhwa');
  assert.equal(library.filedUnder('Manhwa', 'Volume 2'), 'Manhwa/Volume 2');
  assert.equal(library.filedUnder('', 'Volume 2'), 'Volume 2');
  assert.equal(library.filedUnder('/Manhwa/', '/Sub/'), 'Manhwa/Sub');

  const fixture = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  const out = await library.importFiles([new File([fixture], 'Filed Almanac.epub')], { into: 'Manhwa' });
  assert.equal(out.added, 1);
  const filed = (await store.all('books')).filter((b) => b.fingerprint?.startsWith('Filed Almanac.epub')).pop();
  assert.equal(filed.folder, 'Manhwa', 'an import made in a folder is not in it');

  const zip = new JSZip();
  zip.file('Volume 2/Zipped Almanac.epub', fixture);
  const archive = new File([await zip.generateAsync({ type: 'uint8array' })], 'series.zip');
  await library.importFiles([archive], { into: 'Manhwa' });
  const zipped = (await store.all('books')).filter((b) => b.fingerprint?.startsWith('Zipped Almanac.epub')).pop();
  assert.equal(zipped?.folder, 'Manhwa/Volume 2', `a zip's folder was not kept beneath: ${zipped?.folder}`);

  // Opened for reading only, it is not filed.
  const passing = await library.importFiles([new File([fixture], 'Passing Almanac.epub')], { into: 'Manhwa', transient: true });
  assert.equal(passing.added, 1);
  const glance = (await store.all('books')).filter((b) => b.fingerprint?.startsWith('Passing Almanac.epub')).pop();
  assert.ok(!glance.folder, 'a book only opened to read was filed');

  // A build, into the folder it was asked for...
  build.clear();
  await build.add([new File([fixture], 'Built Almanac.epub')]);
  const { book } = await build.build({ title: 'Built in a folder', folder: 'Manhwa' });
  assert.equal((await store.get('books', book.id)).folder, 'Manhwa');
  // ...or, not asked, where the book it was built onto is.
  build.clear();
  build.addBook(filed);
  const { book: onto } = await build.build({ title: 'Built onto a filed book' });
  assert.equal((await store.get('books', onto.id)).folder, 'Manhwa', 'built onto a filed book, the result was not filed with it');
  build.clear();

  // The app passes the folder the shelf is open at, captured when it is asked.
  const app = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  assert.match(app, /const into = options\.transient \? '' : \(activeFolder \|\| ''\);/);
  assert.match(app, /folder: \(buildFolder \?\? activeFolder\) \|\| null,/);
  assert.match(app, /const where = into \? ` to “\$\{into\}”` : '';/);
  for (const b of [filed, zipped, glance, book, onto]) await store.deleteBook(b.id);
});

await t('a book called ".zip" is one book, on import and in Build -- not its pages', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const fixture = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  const before = (await store.all('books')).length;
  const out = await library.importFiles([new File([fixture], 'Renamed Almanac.zip')], {});
  assert.equal(out.added, 1, `a renamed EPUB came in as ${out.added} things`);
  const added = (await store.all('books')).filter((b) => b.title === 'The Salt Almanac').pop();
  assert.equal(added.format, 'EPUB');
  assert.equal((await store.all('books')).length, before + 1);
  build.clear();
  const parts = await build.add([new File([fixture], 'Renamed Almanac.epub.zip')]);
  assert.deepEqual(parts.map((p) => p.name), ['Renamed Almanac.epub']);
  build.clear();
});

await t('an archive saved over an older file gives back its own books, not the older one', async () => {
  const { zipWriter } = await import(new URL('../app/src/main/assets/www/js/zipwriter.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  const fixture = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  // An older, larger file: a book of many chapters.
  const old = new JSZip();
  old.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  for (let i = 1; i <= 40; i++) old.file(`OEBPS/text/ch${String(i).padStart(4, '0')}.xhtml`, `<p>${'Old words. '.repeat(400)}</p>`);
  const oldBytes = await old.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
  // A newer, smaller export written over the start of it, the rest left behind.
  const parts = [];
  const zip = zipWriter((bytes) => { parts.push(Buffer.from(bytes)); });
  await zip.add('Overwritten Almanac.epub', new Blob([fixture]));
  await zip.finish();
  const fresh = Buffer.concat(parts);
  assert.ok(fresh.length < oldBytes.length);
  const damaged = Buffer.from(oldBytes);
  fresh.copy(damaged, 0);

  // Read from the front, as a file manager would: the new book, and none of
  // the old one's pages.
  const before = (await store.all('books')).filter((b) => /^ch\d{4}/.test(b.title)).length;
  const out = await library.importFiles([new File([damaged], 'Overwritten.zip')], {});
  assert.equal(out.recovered?.[0]?.books, 1, 'it was not read from the front');
  assert.equal(out.failed.length, 0, out.failed[0]?.reason);
  assert.equal((await store.all('books')).filter((b) => /^ch\d{4}/.test(b.title)).length, before,
    'the older file\'s pages came in as books');
  assert.match(app, /was damaged at the end, so its/);

  // Cut off partway, it gives back what is whole.
  const twoParts = [];
  const two = zipWriter((bytes) => { twoParts.push(Buffer.from(bytes)); });
  await two.add('First.epub', new Blob([fixture]));
  await two.add('Second.epub', new Blob([fixture]));
  await two.finish();
  const whole = Buffer.concat(twoParts);
  const zipreader = await import(new URL('../app/src/main/assets/www/js/zipreader.js', import.meta.url).href);
  const cut = await zipreader.openZip(new File([whole.subarray(0, whole.length - 500)], 'cut.zip'));
  assert.deepEqual(cut.names(), ['First.epub'], 'a book cut off partway was taken, or a whole one was lost');
  assert.equal(cut.recovered, true);

  // Nothing whole at all: refused, with the reason, rather than read as anything.
  const ruined = Buffer.from(oldBytes);
  ruined.fill(0, 0, 200);
  await assert.rejects(zipreader.openZip(new File([ruined], 'ruined.zip')), /damaged: its contents do not match its own index/);

  // And it is not made that way: the file is written over entirely, and checked.
  const java = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');
  assert.match(java, /openOutputStream\(target, "wt"\)/);
  assert.ok(!/openOutputStream\(target\)\)/.test(java), 'still written with a mode that may not truncate');
  assert.match(java, /if \(written >= 0 && written != expected\)/);
  const saved = java.slice(java.indexOf('copyInto(target, source);'), java.indexOf('} catch (Throwable e) {', java.indexOf('copyInto(target, source);')));
  assert.match(saved, /exportSaved/, '"Saved" is said before the file is checked');
});

await t('a bundle of editions is one book in every count', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const panels = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  // Start from an empty library, so the counts are only these.
  for (const b of await store.all('books')) await store.deleteBook(b.id);
  for (const e of await store.all('events')) await store.del('events', e.id);

  // One novel kept in Korean and in English, bundled; one book on its own;
  // one in the bin; one only opened from a file manager.
  const raw = await store.add('books', { title: 'Raw', lang: 'ko', folder: 'Novels', addedAt: 1 });
  const english = await store.add('books', { title: 'English', lang: 'en', folder: 'Novels', addedAt: 2, finishedAt: 5 });
  for (const id of [raw, english]) { const b = await store.get('books', id); b.bundleId = raw; await store.put('books', b); }
  const alone = await store.add('books', { title: 'Alone', lang: 'en', folder: 'Novels', addedAt: 3 });
  await store.add('books', { title: 'Binned', addedAt: 4, binnedAt: 9, finishedAt: 6, folder: 'Novels' });
  await store.add('books', { title: 'Passing', addedAt: 5, transient: true, folder: 'Novels' });
  // Read a little of both editions, and of the other book.
  for (const bookId of [raw, english, alone]) {
    await store.add('events', { bookId, day: store.dayKey(Date.now()), at: Date.now(), pages: 3, words: 900, activeMs: 60000, chapters: 1 });
  }

  assert.equal(library.countWorks(await store.all('books')), 4, 'the helper does not see the bundle');

  await panels.openStats();
  // The streak grid in the theme's gradient: today, read, coloured from it; a day not read, the empty shade.
  const cells = [...document.querySelectorAll('#stats-body .heat i')];
  const today = cells.at(-1);
  assert.match(today.style.getPropertyValue('--heat-c'), /^color-mix\(in srgb, var\(--heat-a\d\) [\d.]+%, var\(--heat-a\d\)\)$/, 'a day read is not in the gradient');
  assert.equal(cells[0].dataset.l, '0');
  assert.equal(cells[0].style.getPropertyValue('--heat-c'), '');
  // A calendar: whole weeks from a Monday, ending today.
  const firstDay = cells[0].dataset.day.split('-').map(Number);
  assert.equal(new Date(firstDay[0], firstDay[1] - 1, firstDay[2]).getDay(), 1, 'the grid does not start on a Monday');
  assert.equal(today.dataset.day, store.dayKey(Date.now()));
  assert.ok(today.classList.contains('today'));
  assert.equal(cells.length, 25 * 7 + ((new Date().getDay() + 6) % 7) + 1);
  assert.equal([...document.querySelectorAll('#stats-body .heat-days span')].map((x) => x.textContent).join(','), 'Mon,,Wed,,Fri,,Sun');
  // A day tapped: its date, pages and time, by it; another tapped, that one instead; a tap elsewhere, closed.
  const tip = document.querySelector('#stats-body .heat-tip');
  assert.equal(tip.hidden, true);
  today.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /9 pages · 3 min/);
  assert.match(tip.textContent, /2,700 words/);
  assert.ok(today.classList.contains('picked'));
  cells[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(tip.hidden, false);
  assert.match(tip.textContent, /Nothing read/);
  assert.ok(!today.classList.contains('picked') && cells[0].classList.contains('picked'));
  document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.equal(tip.hidden, true, 'a tap elsewhere did not close it');
  assert.ok(!cells[0].classList.contains('picked'));
  // Shaded against a real day's reading, not ranked: 62,400 words (four hours at 260 a minute) or more the
  // gradient's left end; half that, its middle; a light day near its right end -- and no day takes an end for being the heaviest.
  for (const [ago, words] of [[2, 50], [3, 400], [4, 1200], [5, 62400], [6, 31200], [7, 30000]]) {
    await store.add('events', { bookId: alone, day: store.dayKey(Date.now() - ago * 86400e3), at: Date.now() - ago * 86400e3, pages: 1, words, activeMs: 1000, chapters: 1 });
  }
  await panels.openStats();
  const shadeOf = (ago) => document.querySelector(`#stats-body .heat i[data-day="${store.dayKey(Date.now() - ago * 86400e3)}"]`).style.getPropertyValue('--heat-c');
  const mix = (first) => `color-mix(in srgb, var(--heat-a0) ${first}%, var(--heat-a1))`;
  assert.equal(shadeOf(5), mix(100));
  assert.equal(shadeOf(6), mix(50));
  assert.equal(shadeOf(2), mix(0.1));
  // 30,000 words, the heaviest of an ordinary run, is not the far end -- and not rounded to the middle either.
  assert.equal(shadeOf(7), mix(48.1));
  assert.equal(shadeOf(4), mix(1.9));
  assert.equal(shadeOf(3), mix(0.6));
  const stats = document.getElementById('stats-body').textContent;
  assert.match(stats, /2Books — in the library/, `the library is not two books: ${/\d+Books/.exec(stats)?.[0]}`);
  assert.match(stats, /1Finished/, 'finishing one edition is not finishing one book');
  assert.match(stats, /Books touched2of 2 on the shelf/, 'reading both editions counted as two books');
  assert.match(stats, /First book finished.*Earned/s);
  // What is in each folder: the bundle once, its English edition first and
  // the original with it; not the bin, not a book only passing through.
  const lists = [...document.querySelectorAll('#stats-body .folder-list')]
    .map((d) => [d.querySelector('summary span').textContent, [...d.querySelectorAll('.folder-title')]
      .map((t) => [t.querySelector('b').textContent, t.querySelector('small')?.textContent || ''])]);
  assert.deepEqual(lists, [['Novels', [['Alone', ''], ['English', 'Raw']]]]);
  // Filed elsewhere on the shelf, it is listed there the next time.
  const moved = await store.get('books', alone);
  moved.folder = 'Novels/Done';
  await store.put('books', moved);
  await panels.openStats();
  assert.deepEqual([...document.querySelectorAll('#stats-body .folder-list summary span')].map((x) => x.textContent),
    ['Novels', 'Novels / Done']);
  // Copied: the whole list, each folder under its name and count, numbered as shown; or just one folder's.
  let copied = null;
  const clipboard = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard');
  Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied = text; } } });
  const copyAll = document.querySelector('#stats-body .folder-lists-head .folder-copy');
  assert.equal(copyAll.textContent, 'Copy list');
  copyAll.click();
  await settle(30);
  assert.equal(copied, 'Novels (1)\n1. English (Raw)\n\nNovels / Done (1)\n1. Alone');
  const boxes = [...document.querySelectorAll('#stats-body .folder-list')];
  const wasOpen = boxes[1].open;
  boxes[1].querySelector('summary .folder-copy').click();
  await settle(30);
  assert.equal(copied, 'Novels / Done (1)\n1. Alone');
  // Copying from a folder's heading does not open or shut it.
  assert.equal(boxes[1].open, wasOpen);
  if (clipboard) Object.defineProperty(window.navigator, 'clipboard', clipboard);
  else delete window.navigator.clipboard;
  moved.folder = 'Novels';
  await store.put('books', moved);

  await panels.openFolders(() => {});
  assert.match(document.getElementById('folders-count').textContent, /1 folder · 2 books/);
  const novels = [...document.querySelectorAll('#folders-list .list-row')].find((r) => /Novels/.test(r.textContent));
  assert.equal(novels.querySelector('.trail').textContent, '2');

  // The Groups preview draws the shelf's way too.
  assert.match(read('app/src/main/assets/www/js/screens.js'), /groupBooks\(sortBooks\(collapseBundles\(all, draft\.group\), draft\.keys\), draft\.group\)/);
});

/* ── a file the page is not allowed to read ──────────────────────────────
 *
 * "The requested file could not be read, typically due to permission problems
 * that have occurred after a reference to a file was acquired." That is
 * Chromium's sentence, and on Android it means the renderer was refused the
 * file descriptor behind the content:// URI the picker handed over. This
 * process can almost always still read it, because the grant is held by the
 * activity rather than by the renderer.
 */

console.log('\na file the page cannot read');

const refusing = (name, size) => {
  const file = new window.File([], name, { type: 'application/zip' });
  Object.defineProperty(file, 'size', { value: size });
  const deny = () => {
    const error = new Error('The requested file could not be read, typically due to '
      + 'permission problems that have occurred after a reference to a file was acquired.');
    error.name = 'NotReadableError';
    throw error;
  };
  file.slice = deny;
  file.arrayBuffer = deny;
  file.stream = deny;
  file.text = deny;
  return file;
};

await t('the shell is asked to read it, and the import carries on', async () => {
  const fsMod = await import('node:fs');
  const bytes = fsMod.readFileSync(path.join(root, 'tests/fixtures/comic.cbz'));

  let asked = null;
  window.GrimoireNative = {
    stageForRead(stageId, name, size) {
      asked = { name, size };
      setTimeout(() => window.Grimoire.settleFile(stageId, true, 'handoff://rescued'), 20);
    },
  };
  globalThis.fetch = async (url) => ({
    ok: url === 'handoff://rescued',
    status: 200,
    blob: async () => new window.Blob([bytes], { type: 'application/zip' }),
  });

  const input = el('file-input');
  Object.defineProperty(input, 'files',
    { value: [refusing('rescued volume.zip', bytes.length)], configurable: true });
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle(1500);

  assert.ok(asked, 'the page gave up without asking the shell');
  assert.equal(asked.name, 'rescued volume.zip');
  assert.equal(asked.size, bytes.length, 'the shell cannot tell which file to read');

  const book = (await store.all('books')).find((b) => b.title === 'rescued volume');
  assert.ok(book, 'the rescued file never reached the library');

  /* Cleared after the import, not before it. Clearing the input is also
   * letting go of what was picked, and reading a File afterwards is exactly
   * what comes back refused. */
  assert.equal(input.value, '');
  assert.equal(el('import-progress').hidden, true);
});

await t('when nothing can read it, the reason is one somebody can act on', async () => {
  window.GrimoireNative = {
    stageForRead(stageId) {
      setTimeout(() => window.Grimoire.settleFile(
        stageId, false, 'Android would not let the app read it either'), 20);
    },
  };

  const input = el('file-input');
  Object.defineProperty(input, 'files',
    { value: [refusing('lost cause.zip', 4096)], configurable: true });
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle(1500);

  /* The refusal, not whatever the parser made of a file it never read.
   * Passed straight through, it failed again inside JSZip and reported
   * "corrupted zip" about a file that is not corrupt. */
  const said = el('toast').textContent;
  assert.match(said, /lost cause\.zip/);
  assert.match(said, /would not let the app read it/);
  assert.doesNotMatch(said, /[Cc]orrupt/);
});

await t('Chromium\'s own sentence is never what the person is shown', async () => {
  // Accurate and useless: it names no cause the person controls and suggests
  // nothing to do about it.
  const plain = app.slice(app.indexOf('function plainReason'), app.indexOf('function handleFiles'));
  assert.match(plain, /NotReadableError/);
  assert.match(plain, /copy it into a folder of your own/);
});

await t('the shell keeps what was picked, so there is something to retry with', async () => {
  /* The page is handed a File and never learns which URI it came from, so
   * without the URI kept on this side a refused read has nothing to retry. */
  assert.match(activity, /void stageForRead\(String id, String name, long size\)/);
  // Matched on name and size together, because a File carries nothing else
  // that identifies it -- and never by guessing.
  assert.match(activity, /name\.equals\(nameOf\(p\)\)/);
  assert.match(activity, /its == size\) return p\.uri/);
  /* Every pick kept, not only the latest. Clearing it on each pick lost the
   * files of an import still running when a second folder was chosen; and
   * a single-file pick was handed back for every request, so other files
   * were imported as copies of it. */
  assert.doesNotMatch(activity, /lastPicked\.clear\(\)/);
  assert.doesNotMatch(activity, /size\(\) == 1\) \{\s*found = /);
  assert.match(activity, /remember\(result\)/);
  // Copied on the staging thread: a bridge method blocks the page on its
  // return value, and a six-hundred-megabyte volume would stall the renderer.
  assert.match(activity, /staging\.execute/);

  const bridge = read('app/src/main/java/com/grimoire/ereader/GrimoireBridge.java');
  assert.match(bridge, /public void stageForRead\(String id, String name, double size\)/);
});

/* ── the workshop sorts files the same way ───────────────────────────── */

console.log('\nthe workshop and chapter files');

const JSZipMod = (await import('jszip')).default;
const savedPage = (novel, n) => [
  'MIME-Version: 1.0', 'Content-Type: multipart/related; boundary="----B"', '', '------B',
  'Content-Type: text/html; charset="utf-8"', 'Content-Transfer-Encoding: quoted-printable',
  `Content-Location: https://s.example/${n}`, '',
  `<html><head><title>${novel} - Chapter ${n}</title></head><body><article><h1>Chapter ${n}</h1>`
    + `<p>Chapter ${n} of ${novel}.</p></article></body></html>`, '', '------B--',
].join('\r\n');

await t('a zip of three novels is three parts, not one run of all of them', async () => {
  /* It used to be one volume of every saved page in the zip, so three
   * novels came out as one book whose chapters ran from the first into the
   * third. */
  const zip = new JSZipMod();
  for (const novel of ['Alpha Tide', 'Beta Fen', 'Gamma Reach']) {
    for (let n = 1; n <= 3; n++) zip.file(`novels/${novel}/${novel} - Chapter ${n}.mht`, savedPage(novel, n));
  }
  build.clear();
  await build.add([new window.File([await zip.generateAsync({ type: 'nodebuffer' })], 'three.zip')]);
  assert.deepEqual(build.contents().map((p) => `${p.name}:${p.pages?.length}`),
    ['Alpha Tide:3', 'Beta Fen:3', 'Gamma Reach:3']);
  build.clear();
});

await t('loose chapters join, and keep their place among the volumes', async () => {
  build.clear();
  // Volume two came as saved pages; one and three as whole files.
  await build.add([
    new window.File(['CHAPTER ONE\n\nThree.\n'], 'Volume 3.txt'),
    new window.File([savedPage('Volume 2', 2)], 'Volume 2 - Chapter 2.mht'),
    new window.File(['CHAPTER ONE\n\nOne.\n'], 'Volume 1.txt'),
    new window.File([savedPage('Volume 2', 1)], 'Volume 2 - Chapter 1.mht'),
  ]);
  const parts = build.contents();
  assert.deepEqual(parts.map((p) => p.name), ['Volume 1.txt', 'Volume 2', 'Volume 3.txt'],
    'the joined chapters were moved out of their place in the series');
  assert.deepEqual(parts[1].pages.map((f) => f.name),
    ['Volume 2 - Chapter 1.mht', 'Volume 2 - Chapter 2.mht']);

  // And it builds.
  const { book } = await build.build({ title: 'Mid series' });
  assert.equal(book.chapters, 4);
  build.clear();
});

await t('an import of chapter files says Build can join them', async () => {
  // Imported as they came, as in September -- and the place that joins them
  // is named, rather than left to be discovered.
  assert.match(app, /came as \$\{run\.count\} chapter files/);
  assert.match(app, /Build can join them into one book/);
  // And nothing is checked up front any more: a rescue is offered, used only
  // when a read is actually refused.
  assert.match(app, /rescue: \(file\) => rescueFile\(file, done\)/);
  assert.ok(!/async function openable/.test(app), 'every file is still read before the import starts');
});

/* ── several operations at once ──────────────────────────────────────── */

console.log('\nseveral operations at once');

await t('two imports at once are two bars -- one running, one waiting -- and both results are shown', async () => {
  const pick = (files) => {
    Object.defineProperty(el('file-input'), 'files', { value: files, configurable: true });
    el('file-input').dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const novels = (prefix, count) => Array.from({ length: count }, (_, i) =>
    new window.File([`${prefix} ${i + 1}\n\nCHAPTER ONE\n\n${'Words run on. '.repeat(400)}\n`],
      `${prefix} ${String.fromCharCode(65 + (i % 26))}${i}.txt`));

  el('toast').hidden = true;      // whatever earlier tests left on it
  /* Everything the banner shows, as it shows it -- and whether it ever shows
   * both results at once. How far apart the two finish depends on the
   * machine, and a line that has run its time is meant to go. */
  const seen = new Set();
  let together = false;
  const watch = new window.MutationObserver(() => {
    const now = [...el('toast').querySelectorAll('.toast-line')].map((line) => line.textContent);
    for (const line of now) seen.add(line);
    if (now.some((l) => /30 books added/.test(l)) && now.some((l) => /20 books added/.test(l))) together = true;
  });
  watch.observe(el('toast'), { childList: true, subtree: true, characterData: true });

  /* When the second began, measured against when the first finished --
   * rather than by looking at the bars a fixed time later, which on a fast
   * machine finds both imports already done and proves nothing either way. */
  let firstDoneAt = null;
  let secondStartedAt = null;
  const order = new window.MutationObserver(() => {
    if (!firstDoneAt && [...seen].some((l) => /30 books added/.test(l))) firstDoneAt = performance.now();
    const reading = [...el('jobs').querySelectorAll('.job-label')].some((n) => /Reading Beta/.test(n.textContent));
    if (reading && !secondStartedAt) secondStartedAt = performance.now();
  });
  order.observe(document.body, { childList: true, subtree: true, characterData: true });

  // Picked one straight after the other, so the second always arrives while
  // the first is running, however fast the machine.
  pick(novels('Alpha', 30));
  pick(novels('Beta', 20));

  /* At once: a row each. The first is under way; the second says it is
   * waiting for it, and how much it has waiting -- the two no longer run
   * side by side and break each other. */
  const rows = [...el('jobs').querySelectorAll('.job')];
  assert.equal(rows.length, 2, 'the two imports do not have a row each');
  const labels = rows.map((row) => row.querySelector('.job-label').textContent);
  assert.ok(/Waiting for the import before it/.test(labels[1]),
    `the second import did not wait for the first: ${labels.join(' / ')}`);
  assert.ok(!/Waiting/.test(labels[0]), `the first import is waiting on nothing: ${labels.join(' / ')}`);
  assert.match(rows[1].querySelector('.job-count').textContent, /20 files queued/,
    'the waiting import does not say what it is waiting with');
  for (const row of rows) assert.ok(row.querySelector('.bar-fill').style.width, 'a row has no bar');

  for (let i = 0; i < 120 && el('jobs').querySelectorAll('.job:not(.done):not(.failed)').length; i++) {
    await settle(100);
  }
  assert.ok([...el('jobs').querySelectorAll('.job')].every((row) => row.classList.contains('done')));

  // Both results, each marked finished -- and the second only begun once
  // the first was done.
  await settle(50);
  watch.disconnect();
  order.disconnect();
  assert.ok(firstDoneAt && secondStartedAt, 'the order of the two could not be seen');
  assert.ok(secondStartedAt >= firstDoneAt, 'the second import started before the first had finished');
  const said = [...seen];
  assert.ok(said.some((l) => /✓30 books added/.test(l)), `a result was never shown: ${said.join(' | ')}`);
  assert.ok(said.some((l) => /✓20 books added/.test(l)), `a result was never shown: ${said.join(' | ')}`);


  await settle(1200);
  assert.equal(el('import-progress').hidden, true, 'the panel stayed up after both finished');
});

await t('made small, the progress page lets go of a tap that was waiting -- it does not open the file picker', async () => {
  // Its buttons were wired when the imports above began; shown open, as a busy export leaves it.
  const host = el('import-progress');
  host.hidden = false;
  host.classList.add('open');
  const input = el('file-input');
  let picked = 0;
  const real = input.click;
  input.click = () => { picked += 1; };
  const importButton = document.querySelector('[data-import]');
  assert.ok(importButton, 'no Import files button to land on');
  // Made small, and a second tap -- held up while the app was busy -- arrives straight after.
  el('import-minimise').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(host.classList.contains('open'), false);
  importButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(picked, 0, 'the tap behind the minimise opened the file picker');
  // The strip itself is never let go of: tapped again, it opens the page.
  assert.match(read('app/src/main/assets/www/js/app.js'), /if \(event\.target\?\.closest\?\.\('#jobs-strip'\)\) return;/);
  // A moment later, taps are taps again.
  await settle(600);
  importButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(picked, 1);
  input.click = real;
  host.hidden = true;
});

await t('the progress strip sits on the tab bar by its real height, and at the foot when the bar is hidden', async () => {
  const app = read('app/src/main/assets/www/js/app.js');
  const css = read('app/src/main/assets/www/css/app.css');
  // No position measured off the window: the bar's own height, kept as it shows, hides and changes.
  assert.ok(!/window\.innerHeight - bar\.getBoundingClientRect\(\)\.top/.test(app), 'still measured off the window');
  // To the fraction of a pixel, and lapping the bar's top edge by one: no sliver of the shelf between them.
  assert.match(app, /const shown = bar && !bar\.hidden && bar\.getClientRects\(\)\.length;\s+const height = shown \? Math\.max\(0, bar\.getBoundingClientRect\(\)\.height - 1\) : 0;[\s\S]{0,400}const value = shown \? `\$\{height\.toFixed\(2\)\}px` : '0px';/);
  assert.ok(!/bar\.offsetHeight/.test(app.slice(app.indexOf('function seat()'), app.indexOf('function watchSeat()'))), 'still rounded to a whole pixel');
  assert.match(app, /new MutationObserver\(seat\)\.observe\(bar, \{ attributes: true, attributeFilter: \['hidden', 'class', 'style'\] \}\)/);
  assert.match(css, /\.import-progress \{ position: fixed;[^}]*bottom: max\(var\(--safe-bottom\), var\(--tabbar-real, calc\(var\(--safe-bottom\) \+ var\(--tabbar-h\) \+ 1px\)\)\); \}/);
  // In the harness: hidden, it is 0 -- the strip at the foot.
  el('tabbar').hidden = true;
  await settle(30);
  assert.equal(document.documentElement.style.getPropertyValue('--tabbar-real'), '0px');
  el('tabbar').hidden = false;
  await settle(30);
});

await t('a font of your own: checked, kept apart from the settings, a face to read in, let go', async () => {
  const fonts = await import(new URL('../app/src/main/assets/www/js/fonts.js', import.meta.url).href);
  const panels = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);
  const real = fs.readFileSync(new URL('../app/src/main/assets/www/fonts/archivo-latin-600-normal.woff2', import.meta.url));
  assert.equal(fonts.looksLikeFont(real.buffer.slice(real.byteOffset, real.byteOffset + 8)), true);
  assert.equal(fonts.looksLikeFont(new TextEncoder().encode('<html>').buffer), false);
  assert.equal(fonts.nameOfFile('Noto_Serif_JP.ttf'), 'Noto Serif JP');
  // Not a font: said so, nothing kept.
  await assert.rejects(fonts.add(new window.File(['not a font at all'], 'notes.ttf')), /not a font/);
  assert.deepEqual(await fonts.list(), []);
  // A font: kept -- its file apart from the settings, only its name in them.
  const font = await fonts.add(new window.File([real], 'My_Face.woff2', { type: 'font/woff2' }));
  assert.equal(font.name, 'My Face');
  assert.deepEqual((await fonts.list()).map((f) => f.name), ['My Face']);
  const kept = await store.get('settings', `font:${font.id}`);
  // (The test database keeps no Blob as a Blob -- as with covers here; the phone's does.)
  assert.ok(kept?.blob && kept.name === 'My Face', 'the font file is not kept');
  assert.ok(!JSON.stringify(await store.settings()).includes('wOF2'), 'the font file is in the settings');
  // A face to read in, beside the app's two, set in its own face.
  assert.equal(fonts.faceFamily(`font:${font.id}`), `"quire-font-${font.id}", var(--font-body)`);
  assert.equal(fonts.faceFamily('Archivo'), 'var(--font-heading)');
  assert.equal(fonts.faceFamily('Newsreader'), 'var(--font-body)');
  reader.applyLayout({ size: 18, leading: 1.6, para: 8, margin: 20, vmargin: 16, justified: false, face: `font:${font.id}` });
  assert.equal(document.documentElement.style.getPropertyValue('--read-face'), `"quire-font-${font.id}", var(--font-body)`);
  // In Appearance, listed in its own face; and Add a font asks for fonts, not only "font/*".
  const host = document.createElement('div');
  await panels.openAppearance(host);
  await settle(50);
  assert.ok(!/not possible yet/.test(host.textContent));
  assert.match(host.querySelector('.font-row .font-name').textContent, /My Face/);
  assert.match(host.querySelector('.fonts-field input[type="file"]').accept, /\.ttf.*\.otf.*\.woff.*application\/octet-stream/);
  // Let go: its file and its name.
  await fonts.remove(font.id);
  assert.deepEqual(await fonts.list(), []);
  assert.equal(await store.get('settings', `font:${font.id}`), undefined);
});

await t('the veil kept through a change of mode: white over the picture in light, dark in dark, as strong in both', async () => {
  const theme = await import(new URL('../app/src/main/assets/www/js/theme.js', import.meta.url).href);
  const panels = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  const before = await store.settings();
  const root = document.documentElement.style;
  try {
    theme.apply(await store.saveSettings({ themeMode: 'dark', backgroundImage: 'data:image/png;base64,iVBORw0KGgo=', veil: 0.7 }));
    const host = document.createElement('div');
    await panels.openAppearance(host);
    await settle(50);
    const mode = (label) => [...host.querySelectorAll('.seg button')].find((b) => b.textContent === label);
    mode('Light').click();
    await settle(80);
    // Not put back to 28%: the veil chosen, the light ground (white) laid over the picture by it.
    assert.equal((await store.settings()).veil, 0.7);
    assert.equal(document.documentElement.dataset.mode, 'light');
    assert.equal(root.getPropertyValue('--bg-image-opacity'), String(1 - 0.7));
    mode('Dark').click();
    await settle(80);
    assert.equal((await store.settings()).veil, 0.7);
    assert.equal(document.documentElement.dataset.mode, 'dark');
    assert.equal(root.getPropertyValue('--bg-image-opacity'), String(1 - 0.7));
  } finally {
    theme.apply(await store.saveSettings({ themeMode: before.themeMode, backgroundImage: before.backgroundImage, veil: before.veil }));
  }
});

await t('light mode is a light ground and dark text: over a dark picture the veil shows at least enough white, the slider left as set; dark mode as the slider says', async () => {
  const theme = await import(new URL('../app/src/main/assets/www/js/theme.js', import.meta.url).href);
  const panels = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  const before = await store.settings();
  const root = document.documentElement.style;
  const dim = 'data:image/png;base64,ZGFyay1waWN0dXJl';
  const pale = 'data:image/png;base64,cGFsZS1waWN0dXJl';
  theme.toneForTest(dim, 0.15);     // its darkest fifth: ink
  theme.toneForTest(pale, 0.9);     // a pale picture: light already
  try {
    const floor = theme.lightVeilFloor(dim);
    assert.ok(floor > 0.65 && floor < 0.8, `floor ${floor}`);
    assert.equal(theme.lightVeilFloor(pale), 0);
    assert.equal(theme.lightVeilFloor(null), 0);
    // Light, the slider at 30%: shown at the floor; the setting itself not touched.
    theme.apply(await store.saveSettings({ themeMode: 'light', backgroundImage: dim, veil: 0.3 }));
    assert.equal(root.getPropertyValue('--bg-image-opacity'), String(1 - floor));
    assert.equal((await store.settings()).veil, 0.3);
    const host = document.createElement('div');
    await panels.openAppearance(host);
    await settle(50);
    const note = host.querySelector('.veil-floor');
    assert.ok(note && !note.hidden, 'the floor is not said');
    assert.match(note.textContent, new RegExp(`at least ${Math.round(floor * 100)}%`));
    // Above the floor: the slider's own.
    theme.apply(await store.saveSettings({ veil: 0.9 }));
    assert.equal(root.getPropertyValue('--bg-image-opacity'), String(1 - 0.9));
    // A pale picture: as the slider says.
    theme.apply(await store.saveSettings({ backgroundImage: pale, veil: 0.3 }));
    assert.equal(root.getPropertyValue('--bg-image-opacity'), String(1 - 0.3));
    // Dark: as the slider says, the dark picture too; and nothing said under it.
    theme.apply(await store.saveSettings({ themeMode: 'dark', backgroundImage: dim, veil: 0.3 }));
    assert.equal(root.getPropertyValue('--bg-image-opacity'), String(1 - 0.3));
    const dark = document.createElement('div');
    await panels.openAppearance(dark);
    await settle(50);
    assert.ok(dark.querySelector('.veil-floor').hidden);
  } finally {
    theme.apply(await store.saveSettings({ themeMode: before.themeMode, backgroundImage: before.backgroundImage, veil: before.veil }));
  }
});

await t('the theme gradient: the accent by default, two to five colours of your own with their shares, one direction, kept with a theme', async () => {
  const theme = await import(new URL('../app/src/main/assets/www/js/theme.js', import.meta.url).href);
  const panels = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  const root = document.documentElement.style;
  theme.apply({ ...(await store.settings()), gradient: null, gradientDir: 'auto' });
  const steps = theme.ramp((await store.settings()).accent);
  assert.equal(root.getPropertyValue('--grad-from'), steps[2]);
  assert.equal(root.getPropertyValue('--grad-to'), steps[5]);
  // An older two-colour gradient reads as two equal shares: the plain blend, end to end, as before.
  theme.apply({ ...(await store.settings()), gradient: { from: '#ff8800', to: '#3355ff' } });
  assert.equal(root.getPropertyValue('--grad-from'), '#ff8800');
  assert.equal(root.getPropertyValue('--grad-to'), '#3355ff');
  assert.equal(document.documentElement.dataset.gradient, 'own');
  assert.equal(root.getPropertyValue('--grad-bar'), 'linear-gradient(90deg, #ff8800 0.0%, #ff8800 0.0%, #3355ff 100.0%, #3355ff 100.0%)');
  // A larger share holds its colour solid for longer before it blends.
  const placed = theme.placeStops([{ color: '#ff0000', share: 70 }, { color: '#0000ff', share: 30 }]);
  assert.deepEqual(placed.map((p) => [p.color, Number(p.at.toFixed(3))]), [['#ff0000', 0], ['#ff0000', 0.4], ['#0000ff', 1], ['#0000ff', 1]]);
  // Three equal: each solid at its own place, blended between, never out of order.
  const three = theme.placeStops([{ color: '#ff0000', share: 50 }, { color: '#00ff00', share: 50 }, { color: '#0000ff', share: 50 }]);
  for (let i = 1; i < three.length; i += 1) assert.ok(three[i].at >= three[i - 1].at - 1e-9, 'stops out of order');
  assert.equal(theme.colourAt(three, 0.5), '#00ff00');
  // Five at most; a bad colour is passed over; shares kept 1 to 100.
  const many = theme.gradientOf({ stops: [1, 2, 3, 4, 5, 6].map((n) => ({ color: `#0${n}0${n}0${n}`, share: n * 30 })).concat([{ color: 'red', share: 5 }]) });
  assert.equal(many.stops.length, 5);
  assert.deepEqual(many.stops.map((s) => s.share), [30, 60, 90, 100, 100]);
  assert.equal(theme.gradientOf({ stops: [{ color: '#112233' }] }), null);
  // The marks and pause and resume drawn in samples of it, in the direction set -- turned when it changes.
  assert.match(read('app/src/main/assets/www/js/library.js'), /gradientSvg\(id, 'mark'\)/);
  assert.match(read('app/src/main/assets/www/js/app.js'), /theme\.gradientSvg\(id, 'icon'\)/);
  const svg = theme.gradientSvg('g1', 'icon');
  assert.equal((svg.match(/<stop /g) || []).length, theme.GRADIENT_SAMPLES);
  assert.match(svg, /x1="0" y1="0" x2="1" y2="1"/);
  const holder = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  holder.innerHTML = theme.gradientSvg('g2', 'mark');
  document.body.appendChild(holder);
  assert.match(holder.innerHTML, /x1="12" y1="3.6" x2="12" y2="19.5"/);
  theme.apply({ ...(await store.settings()), gradient: { from: '#ff8800', to: '#3355ff' }, gradientDir: 'right' });
  const g = holder.querySelector('linearGradient');
  assert.deepEqual(['x1', 'y1', 'x2', 'y2'].map((k) => g.getAttribute(k)), ['4.4', '11.55', '19.6', '11.55']);
  assert.match(root.getPropertyValue('--grad-bar'), /^linear-gradient\(90deg,/);
  // Turned by degree: any angle, the marks' lines through their boxes as CSS draws one.
  theme.apply({ ...(await store.settings()), gradient: { from: '#ff8800', to: '#3355ff' }, gradientDir: 200 });
  assert.match(root.getPropertyValue('--grad-bar'), /^linear-gradient\(200deg,/);
  // Thin bars run along their length: pointing left of straight down, right to left.
  assert.match(root.getPropertyValue('--grad-across'), /^linear-gradient\(270deg,/);
  assert.deepEqual([theme.gradientAngle('up'), theme.gradientAngle(-30), theme.gradientAngle(725), theme.gradientAngle('auto'), theme.gradientAngle('sideways')], [0, 330, 5, null, null]);
  holder.remove();
  // Every progress bar in it too -- and nothing later in the stylesheet painting one plain over it.
  const css = read('app/src/main/assets/www/css/app.css');
  // Spread over the whole track -- filled and still to fill -- the fill uncovering its share.
  assert.match(css, /\.bar-fill, \.progress-fill, \.tile-bar > span, \.jobs-strip-fill \{\s+background: var\(--grad-across, linear-gradient\(90deg, var\(--grad-from, var\(--accent-300\)\), var\(--grad-to, var\(--accent\)\)\)\);\s+background-size: 100cqw 100%; background-repeat: no-repeat;/);
  assert.match(css, /\.tile-bar, \.bar, \.progress-track, \.jobs-strip \{ container-type: inline-size; \}/);
  const gradientRule = css.indexOf('.jobs-strip-fill {\n  background: var(--grad-across');
  assert.ok(gradientRule > 0);
  const after = css.slice(css.indexOf('}', gradientRule) + 1);
  for (const name of ['.bar-fill', '.progress-fill', '.tile-bar > span', '.jobs-strip-fill']) {
    const later = [...after.matchAll(new RegExp(`(^|\\n)${name.replace(/[.>]/g, (c) => `\\${c}`)} \\{[^}]*background:`, 'g'))];
    assert.equal(later.length, 0, `${name} painted plain after the gradient`);
  }
  // Kept with a theme, read back from a file; a bad colour or direction is not taken.
  assert.ok(theme.THEME_KEYS.includes('gradient') && theme.THEME_KEYS.includes('gradientDir'));
  const [read1] = theme.readThemes({ name: 'Sunset', gradient: { from: '#FF8800', to: '#3355ff' }, gradientDir: 'down' });
  assert.deepEqual(read1.gradient, { from: '#ff8800', to: '#3355ff', stops: [{ color: '#ff8800', share: 50 }, { color: '#3355ff', share: 50 }] });
  assert.equal(read1.gradientDir, 180);
  const odd = theme.readThemes({ name: 'Odd', accent: '#112233', gradient: { from: 'red', to: '#3355ff' }, gradientDir: 'sideways' })[0];
  assert.equal('gradient' in odd, false);
  assert.equal('gradientDir' in odd, false);

  // In Appearance: each colour with its share, more added, one taken out, a direction, and back to the accent's.
  await store.saveSettings({ gradient: { from: '#ff8800', to: '#3355ff' }, gradientDir: 'auto' });
  const host = document.createElement('div');
  await panels.openAppearance(host);
  const field = () => host.querySelector('.gradient-field');
  let colours = field().querySelectorAll('.gradient-stop input[type="color"]');
  assert.deepEqual([...colours].map((i) => i.value), ['#ff8800', '#3355ff']);
  assert.deepEqual([...field().querySelectorAll('.gradient-stop output')].map((o) => o.textContent), ['50%', '50%']);
  assert.equal(field().querySelectorAll('.gradient-drop').length, 0, 'two colours cannot lose one');
  colours[1].value = '#00aa66';
  colours[1].dispatchEvent(new window.Event('change'));
  await settle(50);
  assert.deepEqual((await store.settings()).gradient.stops.map((s) => s.color), ['#ff8800', '#00aa66']);
  const shares = field().querySelectorAll('.gradient-stop input[type="range"]');
  shares[0].value = '75';
  shares[0].dispatchEvent(new window.Event('input'));
  assert.deepEqual([...field().querySelectorAll('.gradient-stop output')].map((o) => o.textContent), ['60%', '40%']);
  shares[0].dispatchEvent(new window.Event('change'));
  await settle(50);
  assert.deepEqual((await store.settings()).gradient.stops.map((s) => s.share), [75, 50]);
  const button = (re) => [...field().querySelectorAll('button')].find((b) => re.test(b.textContent));
  for (let n = 3; n <= theme.GRADIENT_MAX; n += 1) { button(/Add a colour/).click(); await settle(50); }
  assert.equal((await store.settings()).gradient.stops.length, theme.GRADIENT_MAX);
  assert.equal(button(/Add a colour/), undefined, 'more than five could be added');
  // Added in before the last, ends unchanged.
  colours = field().querySelectorAll('.gradient-stop input[type="color"]');
  assert.equal(colours[0].value, '#ff8800');
  assert.equal(colours[colours.length - 1].value, '#00aa66');
  field().querySelectorAll('.gradient-drop')[1].click();
  await settle(50);
  assert.equal((await store.settings()).gradient.stops.length, theme.GRADIENT_MAX - 1);
  // Turned by degree: seen as it moves, kept when let go; Auto no longer pressed.
  const turn = field().querySelector('.gradient-dirs input[type="range"]');
  turn.value = '200';
  turn.dispatchEvent(new window.Event('input'));
  assert.equal(field().querySelector('.gradient-dirs output').textContent, '200°');
  assert.match(field().querySelector('.gradient-dial g').getAttribute('transform'), /rotate\(200 20 20\)/);
  turn.dispatchEvent(new window.Event('change'));
  await settle(50);
  assert.equal((await store.settings()).gradientDir, 200);
  assert.equal(field().querySelector('.gradient-dirs [data-dir="auto"]').getAttribute('aria-pressed'), 'false');
  field().querySelector('.gradient-dirs [data-dir="auto"]').click();
  await settle(50);
  assert.equal((await store.settings()).gradientDir, 'auto');
  button(/Follow the accent/).click();
  await settle(50);
  assert.equal((await store.settings()).gradient, null);
  assert.equal(document.documentElement.dataset.gradient, undefined);
  await store.saveSettings({ gradientDir: 'auto' });
  theme.apply(await store.settings());
});

await t('the heat map takes the gradient smoothly: a day between two colours is the two mixed, never snapped to one', async () => {
  const theme = await import(new URL('../app/src/main/assets/www/js/theme.js', import.meta.url).href);
  const root = document.documentElement.style;
  const before = await store.settings();
  // Five equal colours: at 0, a quarter, a half, three quarters and the end; between, mixed by where it stands.
  const five = ['#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff'];
  theme.apply({ ...before, gradient: { stops: five.map((color) => ({ color, share: 20 })) } });
  assert.deepEqual(theme.heatPointsForTest().map((x) => Number(x.toFixed(6))), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => root.getPropertyValue(`--heat-a${i}`)), five);
  assert.equal(theme.heatMix(0), 'color-mix(in srgb, var(--heat-a0) 100%, var(--heat-a1))');
  assert.equal(theme.heatMix(0.1), 'color-mix(in srgb, var(--heat-a0) 60%, var(--heat-a1))');
  assert.equal(theme.heatMix(0.3), 'color-mix(in srgb, var(--heat-a1) 80%, var(--heat-a2))');
  assert.equal(theme.heatMix(0.9), 'color-mix(in srgb, var(--heat-a3) 40%, var(--heat-a4))');
  assert.equal(theme.heatMix(1), 'color-mix(in srgb, var(--heat-a3) 0%, var(--heat-a4))');
  // Every amount its own colour: a hundred amounts, a hundred colours (not five, nor seventeen).
  assert.equal(new Set(Array.from({ length: 100 }, (_, i) => theme.heatMix(i / 99))).size, 100);
  // Shares move the colours' points (the middle of each share), the ends staying the ends.
  theme.apply({ ...before, gradient: { stops: [{ color: '#ff0000', share: 60 }, { color: '#00ff00', share: 20 }, { color: '#0000ff', share: 20 }] } });
  assert.deepEqual(theme.heatPointsForTest().map((x) => Number(x.toFixed(4))), [0, 0.6667, 1]);
  // Fewer colours than before: the ones not used stand in as the last, never a stale colour.
  assert.equal(root.getPropertyValue('--heat-a3'), '#0000ff');
  assert.equal(root.getPropertyValue('--heat-a4'), '#0000ff');
  // The accent alone (no colours of your own): its two ends, end to end.
  theme.apply({ ...before, gradient: null });
  assert.deepEqual(theme.heatPointsForTest(), [0, 1]);
  assert.equal(theme.heatMix(0.25), 'color-mix(in srgb, var(--heat-a0) 75%, var(--heat-a1))');
  theme.apply(before);
  // Where colours cannot be mixed, the nearest sample of the gradient, as before.
  const css = fs.readFileSync(new URL('../app/src/main/assets/www/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /@supports not \(background: color-mix\(in srgb, red 50%, blue\)\) \{[^@]*background: var\(--heat-s, var\(--accent\)\);/);
});

await t('the gradient colours the app: ranked by share into roles, the largest leading as the accent; solid or the gradient itself', async () => {
  const theme = await import(new URL('../app/src/main/assets/www/js/theme.js', import.meta.url).href);
  const panels = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  const root = document.documentElement.style;
  // Ranked by share, level ones in their order; fewer than five go round again.
  assert.deepEqual(theme.rolesOf([{ color: '#111111', share: 40 }, { color: '#222222', share: 70 }, { color: '#333333', share: 40 }]),
    ['#222222', '#111111', '#333333', '#222222', '#111111']);
  // Colours of your own: the largest share is the accent the whole app is drawn from.
  const own = { stops: [{ color: '#3fc1c0', share: 40 }, { color: '#d6a2ae', share: 70 }, { color: '#8a7bd6', share: 30 }] };
  theme.apply({ ...(await store.settings()), gradient: theme.gradientOf(own), colourStyle: 'solid' });
  const steps = theme.ramp('#d6a2ae');
  assert.equal(root.getPropertyValue('--accent'), steps[3]);
  assert.equal(root.getPropertyValue('--role-1'), steps[3]);
  assert.equal(root.getPropertyValue('--role-2'), '#3fc1c0');
  assert.equal(root.getPropertyValue('--role-3'), '#8a7bd6');
  assert.ok(root.getPropertyValue('--role-2-ink'));
  assert.equal(document.documentElement.dataset.colourStyle, 'solid');
  // Following the accent, the accent is the one chosen.
  theme.apply({ ...(await store.settings()), gradient: null });
  assert.equal(root.getPropertyValue('--accent'), theme.ramp((await store.settings()).accent)[3]);
  // Its parts: solid in their roles, or the gradient filling and edging them.
  const css = read('app/src/main/assets/www/css/app.css');
  assert.match(css, /:root \.btn\.ghost \{ border-color: color-mix\(in srgb, var\(--role-2/);
  assert.match(css, /:root \.card, :root \.build-leftover \{ border-color: color-mix\(in srgb, var\(--role-3/);
  assert.match(css, /\[data-colour-style="solid"\] \.play-btn svg circle \{ stroke: var\(--role-2-ink\); \}/);
  assert.match(css, /\[data-colour-style="gradient"\] \.btn\.primary,[\s\S]{0,300}\{ background: var\(--grad-bar\); color: var\(--on-grad\);/);
  // Kept with a theme; a style that is not one is not taken.
  assert.ok(theme.THEME_KEYS.includes('colourStyle'));
  assert.equal(theme.readThemes({ name: 'G', colourStyle: 'gradient' })[0].colourStyle, 'gradient');
  assert.equal('colourStyle' in theme.readThemes({ name: 'G', accent: '#112233', colourStyle: 'neon' })[0], false);
  // In Appearance: what each colour colours, and the choice of solid or gradient.
  await store.saveSettings({ gradient: theme.gradientOf(own), colourStyle: 'solid' });
  const host = document.createElement('div');
  await panels.openAppearance(host);
  const roles = [...host.querySelectorAll('.gradient-roles li')];
  assert.equal(roles.length, 5);
  assert.match(roles[0].textContent, /Primary/);
  assert.match(roles[1].textContent, /Secondary.*Pause and resume/);
  host.querySelector('.gradient-style [data-style="gradient"]').click();
  await settle(50);
  assert.equal((await store.settings()).colourStyle, 'gradient');
  assert.equal(document.documentElement.dataset.colourStyle, 'gradient');
  await store.saveSettings({ gradient: null, colourStyle: 'solid' });
  theme.apply(await store.settings());
});

await t('a file picker made for the moment is held in the page until what is chosen comes back', async () => {
  await import(new URL('../app/src/main/assets/www/js/app.js', import.meta.url).href);
  const picker = document.createElement('input');
  picker.type = 'file';
  assert.equal(picker.isConnected, false);
  picker.click();
  assert.equal(picker.isConnected, true, 'a loose picker was left loose while choosing');
  assert.equal(picker.hidden, true);
  picker.dispatchEvent(new window.Event('change'));
  await settle(10);
  assert.equal(picker.isConnected, false, 'the picker was left in the page after the choosing');
  // One already in the page is left as it is.
  const kept = el('file-input');
  kept.click();
  assert.equal(kept.parentNode !== null, true);
});

await t('the strip holds still while a field is typed in (the system\u2019s Paste bubble is not taken away), and catches up after', async () => {
  const app = await import(new URL('../app/src/main/assets/www/js/app.js', import.meta.url).href);
  const field = document.createElement('input');
  field.type = 'search';
  document.body.appendChild(field);
  const finish = app.progress.start('Holding still');
  finish.say('Reading', 0.1);
  await settle(320);
  const summary = el('jobs-summary');
  const before = summary.textContent;
  field.focus();
  finish.say('Reading', 0.6);
  await settle(320);
  assert.equal(summary.textContent, before, 'the strip changed under the field');
  field.blur();
  // Redrawn a few times a second at most (paintSoon), not on every word.
  await settle(320);
  assert.notEqual(summary.textContent, before, 'the strip did not catch up once the field was left');
  finish();
  field.remove();
  // The page's root property set only when it changes.
  assert.match(read('app/src/main/assets/www/js/app.js'), /if \(value !== seatedAt\) \{\s+seatedAt = value;\s+document\.documentElement\.style\.setProperty\('--tabbar-real', value\);/);
});

await t('a book resumed after a pause: its cover mark goes on from where it was, not from nothing', async () => {
  const app = await import(new URL('../app/src/main/assets/www/js/app.js', import.meta.url).href);
  const job = { links: new Array(60).fill('x') };
  // 40 chapters before the pause, 60 to come: 40% at the start of the run, not 0.
  assert.equal(app.jobDone(job, { had: 40, at: -1, parts: 2 }), 0.4);
  // Copying the book so far in first: its counts are not the website's.
  assert.equal(app.jobDone(job, { had: 40, at: 0, parts: 2, done: 30, total: 40 }), 0.4);
  // On the website part: 30 of its 60 come -- 70 of 100.
  assert.equal(app.jobDone(job, { had: 40, at: 1, parts: 2, done: 30, total: 60 }), 0.7);
  // A first run, nothing before it: as it was.
  assert.equal(app.jobDone(job, { had: 0, at: 0, parts: 1, done: 15, total: 60 }), 0.25);
  // Drawn from its record: still to come is the links less this part's own, not less every chapter it has.
  assert.match(read('app/src/main/assets/www/js/library.js'), /- \(Number\.isFinite\(came\) \? came : have\)\)/);
  assert.match(read('app/src/main/assets/www/js/build.js'), /book\.building\.at = \{ part: at, next, chapters: index, words, came: streamed \};/);
});

await t('the opening scene: only for a slow open, faded in and out, faint behind the queue, calm when motion is reduced', async () => {
  const opening = await import(new URL('../app/src/main/assets/www/js/opening.js', import.meta.url).href);
  // Where no canvas can be drawn on (here), it starts nothing and stops cleanly.
  const scene = opening.playScene(document.createElement('canvas'), { glyphs: 'Test' });
  assert.equal(typeof scene.stop, 'function');
  scene.stop();
  assert.doesNotThrow(() => opening.playScene(null).stop());
  // Letters to come that never do, or fail: nothing thrown, the scene stops as ever.
  assert.doesNotThrow(() => opening.playScene(document.createElement('canvas'), { letters: Promise.reject(new Error('gone')) }).stop());
  const src = read('app/src/main/assets/www/js/opening.js');
  // The quill held as a right hand holds it: nib at the foot on the left, plume to the top right (mirrored, turned the other way).
  assert.match(src, /ctx\.rotate\(lerp\(0\.95 - lean, UPRIGHT, upright\)\);\s+ctx\.scale\(-S, S\);/);
  // Dipped, then tapped twice on the rim, a drop shaken loose each time and falling back into the ink.
  assert.match(src, /for \(const at of \[1\.45, 1\.85\]\)/);
  assert.match(src, /state\.drops\.push\(/);
  assert.match(src, /if \(d\.z <= INK_Z\) \{ d\.done = true; state\.ripples\.push/);
  assert.match(src, /if \(k > 2\.75\) \{ state\.phase = 'wait';/);
  // The inkwell clear glass, the ink inside it the gradient's own colours mixed; the nib dipped down into it, seen through the glass.
  assert.match(src, /function inkMix\(from, to, t, c, rx, ry\)/);
  assert.match(src, /across\.addColorStop\(0, rgba\(from, 1\)\); across\.addColorStop\(1, rgba\(to, 1\)\);/);
  assert.match(src, /const DIP = INK_Z - 3 - WELL\.top;/);
  // A round flask of thick glass, a rolled collar at its mouth, its cork beside it; the ink a wall's thickness in, in its belly.
  assert.match(src, /const WELL = \{ x: PW \* 0\.74, y: -PH \/ 2 - 36, r: 15, zc: 14, neck: 5\.5, collar: 7\.2, collarH: 3\.2 \};/);
  assert.match(src, /const INK_R = Math\.sqrt\(\(WELL\.r - WALL\) \*\* 2 - \(INK_Z - WELL\.zc\) \*\* 2\);/);
  assert.match(src, /function drawCork\(\)/);
  // No cage round it: the flask alone.
  assert.doesNotMatch(src, /drawCage|CAGE/);
  // The quill's hardware: a two-tone nib with a heart-shaped breather, a leather grip bound in brass, a crown retainer set with a gem, a second feather tucked in.
  for (const part of ['The breather: a small heart', 'The grip: dark leather', 'The retainer: brass, rising to a crown']) assert.ok(src.includes(part), part);
  // No second feather tucked in behind: it looked odd.
  assert.ok(!src.includes('A second, smaller feather'));
  // The quill: a steel nib with its slit and breather hole, wet from the ink and drying as it writes, in a banded brass holder.
  assert.match(src, /function drawQuill\(at, lean, from, to, wet = 0, upright = 0\)/);
  // Into the flask it stands up, the lower the straighter, eased: through the mouth, never the glass.
  assert.match(src, /ctx\.rotate\(lerp\(0\.95 - lean, UPRIGHT, upright\)\);/);
  assert.match(src, /const wantUpright = overMouth \? clamp\(\(wellTop\(\) \+ 8 - state\.nib\.z\) \/ 8\) : 0;/);
  assert.match(src, /if \(state\.nib\.z < INK_Z\) state\.wet = 1;/);
  assert.match(src, /state\.wet = Math\.max\(0, state\.wet - dt \* 0\.07\);/);
  assert.match(src, /if \(under\) drawInk\(from, to, swirl, true\);\s+drawWellFront\(to\);/);
  // Still with reduced motion.
  assert.match(src, /const swirl = calm \? 0 : now \/ 1000;/);
  // Four times in ten the circle lies dark; otherwise one effect of six, at random.
  assert.match(src, /Math\.random\(\) < 0\.4 \? 'dark' : EFFECTS\[Math\.floor\(Math\.random\(\) \* EFFECTS\.length\)\]/);
  assert.match(src, /const EFFECTS = \['shine', 'fluctuate', 'poison', 'erode', 'burn', 'freeze'\];/);
  // Each effect seen, not just a tint: flames, ice crystals, toxic drips and bubbles, crumbling, sparkle, lightning -- none with reduced motion.
  for (const fx of ['burn(c, place, k, now, dt)', 'freeze(c, place, k, now, dt)', 'poison(c, place, k, now, dt)', 'erode(c, place, k, now, dt, from, to)', 'shine(c, place, k, now)', 'fluctuate(c, place, k, now, dt, from, to)']) assert.ok(src.includes(fx), fx);
  // Fire is a particle fire of motes cooling as they rise; ice stands in faceted clusters with icicles under; poison glows, its slime run together, smoke curling off it.
  assert.match(src, /kind: 'flame'/);
  assert.match(src, /globalCompositeOperation = 'lighter'/);
  assert.match(src, /The lit face and the face in shadow, by one light for every\b/);
  assert.match(src, /Icicles under a few/);
  assert.match(src, /A wisp: a ribbon rising and curling over/);
  // At random along every line, each with its own character -- not evenly spaced, not in step.
  assert.match(src, /const count = Math\.round\(rand\(36, 62\)\);/);
  // One page turned a dip: the dip outlasts the turn, which was started again when it ended.
  assert.match(src, /if \(!state\.leaf && !state\.turned && k > 0\.3\) \{\s+state\.turned = true;/);
  assert.match(src, /if \(!calm\) \{\s+const strength = ease\(c\.blend\) \* fade;/);
  // A quarter faster than it was; reduced motion read from the phone; an effect handed over from where it was.
  assert.match(src, /const WRITE_SPEED = 37\.5;/);
  assert.match(src, /matchMedia\('\(prefers-reduced-motion: reduce\)'\)/);
  assert.match(src, /const b = effectLook\(c\.was, c, seed, now, c\.wasT \|\| 0\);/);
  // Lighter to draw, moving the same: the theme's colours read once a second, not every frame; faint, a pixel to the CSS pixel.
  assert.match(src, /if \(!colours \|\| now - colours\.at > 1000\) colours = \{ at: now, from: hexToRgb\(css\('--grad-from'\)\), to: hexToRgb\(css\('--grad-to'\)\) \};/);
  assert.equal(src.match(/css\('--grad-from'\)/g).length, 1, 'the colours read somewhere else every frame');
  assert.match(src, /const dpr = faint \? 1 : Math\.min\(2, window\.devicePixelRatio \|\| 1\);/);
  // Every circle is put together at random, and the pages are plain (no grain).
  for (const part of ["'spiked'", "'crescents'", "'broken'", "'script'", "'petals'", "'orbit'", "'hexagram'"]) assert.ok(src.includes(part), part);
  assert.ok(!/grain(Pattern)?\b/.test(src.replace(/no grain/g, '')), 'no paper grain left');
  const app = read('app/src/main/assets/www/js/app.js');
  // Only for an open that takes more than a moment; stays long enough not to blink; faded out.
  assert.match(app, /const SOON_MS = 330;\s+const STAY_MS = 600;/);
  assert.match(app, /const opened = openingScreen\.soon\(book\);[\s\S]{0,200}finally \{\s+ready\(\);\s+opened\(\);/);
  const css = read('app/src/main/assets/www/css/app.css');
  assert.match(css, /\.opening \{[^}]*background: var\(--bg\); opacity: 0;\s+transition: opacity \.4s/);
  assert.match(css, /\.import-progress\.open \.jobs-scene \{[^}]*opacity: var\(--jobs-scene-opacity, \.22\);/);
  // Its strength is the person's: 0 stops it; a change of faintness starts it afresh.
  assert.match(app, /host\.classList\.contains\('open'\) && sceneOpacity > 0;/);
  assert.match(app, /if \(scene && \(!showing \|\| faint !== sceneFaint\)\) \{ scene\.stop\(\); scene = null; \}/);
  assert.match(app, /store\.saveSettings\(\{ queueSceneOpacity: sceneOpacity \}\)/);
  // From the queue page's head: a slider, seen as it moves, kept once let go. (Wired when the imports above began.)
  const button = el('jobs-scene-btn'), row = el('jobs-scene-row'), range = el('jobs-scene-opacity');
  assert.equal(row.hidden, true);
  button.click();
  assert.equal(row.hidden, false);
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  range.value = '65';
  range.dispatchEvent(new window.Event('input'));
  assert.equal(document.documentElement.style.getPropertyValue('--jobs-scene-opacity'), '0.65');
  assert.equal(el('jobs-scene-shown').textContent, '65%');
  range.value = '0';
  range.dispatchEvent(new window.Event('change'));
  await settle(30);
  assert.equal(el('jobs-scene-shown').textContent, 'Off');
  assert.equal((await store.settings()).queueSceneOpacity, 0);
  range.value = '22';
  range.dispatchEvent(new window.Event('change'));
  await settle(30);
  button.click();
  assert.equal(row.hidden, true);
  // A book that opens at once never shows it.
  assert.equal(el('opening').hidden, true);
});

await t('the scene\'s letters in the library\'s own writing, however each book gives its language', async () => {
  const opening = await import(new URL('../app/src/main/assets/www/js/opening.js', import.meta.url).href);
  // Korean however it is said; nothing told from "und", nor from "uk" (Ukrainian or British?).
  for (const said of ['ko', 'kr', 'KOR', 'Korean', '한국어', 'ko-KR', 'ko_KR', 'Korean (South Korea)']) assert.equal(opening.spokenWriting(said), 'hangul', said);
  for (const said of ['ja', 'JP', 'jpn', 'Japanese', '日本語']) assert.equal(opening.spokenWriting(said), 'japanese', said);
  for (const said of ['zh', 'zh-TW', 'cn', 'Chinese', '中文']) assert.equal(opening.spokenWriting(said), 'han', said);
  for (const said of ['en', 'eng', 'English', 'en-US']) assert.equal(opening.spokenWriting(said), 'latin', said);
  for (const said of ['fr', 'French', 'Français', 'de', 'pt-BR', 'Español']) assert.equal(opening.spokenWriting(said), 'accented', said);
  for (const said of ['', null, undefined, 'und', 'uk', 'xx']) assert.equal(opening.spokenWriting(said), null, String(said));
  // From a tag only a whole name, or a code no word shares: "Cat" and "It" are not languages.
  assert.equal(opening.spokenWriting('Korean', { strict: true }), 'hangul');
  assert.equal(opening.spokenWriting('KR', { strict: true }), 'hangul');
  assert.equal(opening.spokenWriting('Cat', { strict: true }), null);
  assert.equal(opening.spokenWriting('It', { strict: true }), null);
  assert.equal(opening.spokenWriting('Korean Drama', { strict: true }), null);
  // A book's writing: its characters over a wrong "en"; a Latin title on a Korean book, half each; kanji with "ja", Japanese.
  assert.deepEqual(opening.writingOfBook({ title: '전지적 독자 시점', lang: 'en' }), { hangul: 1 });
  assert.deepEqual(opening.writingOfBook({ title: 'Solo Leveling', lang: 'kr' }), { latin: 0.5, hangul: 0.5 });
  assert.deepEqual(opening.writingOfBook({ title: 'Solo Leveling', tags: ['Action', 'Korean'] }), { latin: 0.5, hangul: 0.5 });
  assert.deepEqual(opening.writingOfBook({ title: '三体', lang: 'ja' }), { kana: 0.55, han: 0.45 });
  assert.deepEqual(opening.writingOfBook({ title: 'Les Misérables' }), { latin: 0.75, accented: 0.25 });
  assert.deepEqual(opening.writingOfBook({ title: 'Dune' }), { latin: 1 });
  assert.equal(opening.writingOfBook({ title: '', lang: '' }), null);
  const tally = (pool) => {
    const n = { hangul: 0, latin: 0, accented: 0, other: 0 };
    for (const ch of pool) n[/[가-힯]/.test(ch) ? 'hangul' : /[A-Za-z]/.test(ch) ? 'latin' : /[À-ɏ]/.test(ch) ? 'accented' : 'other'] += 1;
    return n;
  };
  const korean = Array.from({ length: 30 }, (_, i) => ({ title: `나 혼자만 레벨업 ${i}`, lang: 'ko' }));
  const french = Array.from({ length: 20 }, () => ({ title: 'Le Rouge et le Noir', lang: 'fr' }));
  // A Korean library: Hangul nearly all of it, a little of the rest now and then.
  const allKorean = tally(opening.letterMix(korean));
  assert.ok(allKorean.hangul > 100 && allKorean.latin > 0 && allKorean.latin < 8, JSON.stringify(allKorean));
  // With French in it as well: Latin letters again, some with their accents.
  const withFrench = tally(opening.letterMix([...korean, ...french]));
  assert.ok(withFrench.latin > 30 && withFrench.accented > 5 && withFrench.hangul > withFrench.latin, JSON.stringify(withFrench));
  // The Bin, and books still coming in, do not count.
  const binned = tally(opening.letterMix([...korean.map((b) => ({ ...b, binnedAt: 1 })), { title: 'Dune', lang: 'en' }]));
  assert.ok(binned.latin > 100, JSON.stringify(binned));
  // An empty library: the mix as it always was. The library's own characters drift too, and the open book's title, whole letters.
  const empty = tally(opening.letterMix([]));
  assert.ok(empty.latin > 30 && empty.hangul > 20, JSON.stringify(empty));
  assert.ok(opening.letterMix(korean).includes('혼'));
  assert.deepEqual(opening.letterMix([], { title: 'Ab 🌞' }).slice(-3), ['A', 'b', '🌞']);
  assert.match(read('app/src/main/assets/www/js/app.js'), /const libraryLetters = \(title\) => store\.all\('books'\)\.then\(\(books\) => letterMix\(books, \{ title \}\)\)\.catch\(\(\) => null\);/);
});

await t('a second notice joins the first instead of replacing it', async () => {
  const screensMod = await import(new URL('../app/src/main/assets/www/js/screens.js', import.meta.url).href);
  el('toast').hidden = true;
  screensMod.toast('Built “Witch City” — 40 chapters', 6000, { kind: 'done' });
  screensMod.toast('Divided into 3 parts', 6000, { kind: 'done' });
  const lines = [...el('toast').querySelectorAll('.toast-line')].map((line) => line.textContent);
  assert.deepEqual(lines, ['✓Built “Witch City” — 40 chapters', '✓Divided into 3 parts']);

  // Each line keeps its own time: a short one goes, a long one stays.
  el('toast').hidden = true;
  screensMod.toast('Brief', 120);
  screensMod.toast('Lasting', 4000, { kind: 'done' });
  await settle(300);
  assert.deepEqual([...el('toast').querySelectorAll('.toast-line')].map((l) => l.textContent), ['✓Lasting']);
});

await t('a notice repeated is counted, not stacked', async () => {
  const screensMod = await import(new URL('../app/src/main/assets/www/js/screens.js', import.meta.url).href);
  el('toast').hidden = true;
  screensMod.toast('That is the last chapter');
  screensMod.toast('That is the last chapter');
  screensMod.toast('That is the last chapter');
  assert.equal(el('toast').textContent, 'That is the last chapter (×3)');
});

/* ── the choices in Behaviour ────────────────────────────────────────── */

console.log('\nthe choices in Behaviour');

await t('every choice is drawn as chosen once it is tapped', async () => {
  /* At the end of a chapter, Pictures and Colour pages in grey are lists of
   * choices that carried aria-pressed and nothing drew it: tapping one saved
   * it and changed nothing on screen, so they looked broken. */
  assert.match(css, /\.list-row\[aria-pressed="true"\] \{[^}]*background/);
  assert.match(css, /\.list-row\[aria-pressed\]::after/);
  assert.match(css, /\.list-row\[aria-pressed="true"\]::after/);

  const panelsMod = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  panelsMod.onSettingsChange(() => panelsMod.openSettings(() => {}));
  const body = await behaviourPane();

  for (const [section, choice, key, value] of [
    ['At the end of a chapter', 'Carry straight on', 'chapterOnEdge', 'immediate'],
    ['At the end of a chapter', 'Only the buttons', 'chapterOnEdge', 'buttons'],
    ['At the end of a chapter', 'Tap again to carry on', 'chapterOnEdge', 'confirm'],
    ['Pictures', 'Fit width', 'imageFit', 'width'],
    ['Pictures', 'Smart fit', 'imageFit', 'smart'],
    ['Pictures', 'Fit screen', 'imageFit', 'screen'],
  ]) {
    const block = () => [...body.querySelectorAll('section.block')]
      .find((b) => b.querySelector('h2')?.textContent === section);
    const button = [...block().querySelectorAll('button.list-row')].find((b) => b.textContent.includes(choice));
    assert.ok(button, `no "${choice}" in ${section}`);
    tap(button);
    await settle(200);

    assert.equal((await store.settings())[key], value, `"${choice}" was not saved`);
    const pressed = [...block().querySelectorAll('button.list-row[aria-pressed="true"]')]
      .map((b) => b.querySelector('b').textContent);
    assert.deepEqual(pressed, [choice], `after "${choice}", ${section} shows ${pressed.join(', ') || 'nothing'} as chosen`);
  }

  // And the grey choices, by whichever names they have.
  const grey = [...body.querySelectorAll('section.block')]
    .find((b) => /grey/i.test(b.querySelector('h2')?.textContent || ''));
  const options = [...grey.querySelectorAll('button.list-row')];
  assert.ok(options.length >= 3);
  tap(options[1]);
  await settle(200);
  const greyNow = [...body.querySelectorAll('section.block')]
    .find((b) => /grey/i.test(b.querySelector('h2')?.textContent || ''));
  assert.equal(greyNow.querySelectorAll('button.list-row[aria-pressed="true"]').length, 1);
  assert.notEqual((await store.settings()).greyscale, 'off');
  assert.equal(document.body.dataset.grey, (await store.settings()).greyscale, 'chosen but not applied');
  tap(greyNow.querySelectorAll('button.list-row')[0]);
  await settle(200);
});

await t('choosing something does not throw you back to the top of the pane', async () => {
  /* The pane is redrawn on every choice, and emptying it collapsed the
   * scroll: tap "Fit width" halfway down and you were back at Annotations,
   * never seeing the option change. */
  const panelsMod = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);
  const body = el('settings-body');
  // jsdom has no layout, so the browser's clamp is played here: emptied, a
  // scrolled box is back at the top.
  let top = 0;
  Object.defineProperty(body, 'scrollTop', { get: () => top, set: (v) => { top = v; }, configurable: true });
  const clamp = new window.MutationObserver(() => { if (!body.childElementCount) top = 0; });
  clamp.observe(body, { childList: true });

  await behaviourPane();
  body.scrollTop = 900;
  const fit = [...body.querySelectorAll('button.list-row')].find((b) => b.textContent.includes('Fit width'));
  tap(fit);
  await settle(250);
  assert.equal(body.scrollTop, 900, 'the pane jumped back to the top');

  // A different pane still opens at its top.
  tap([...el('settings-strip').children].find((b) => /^\s*Text/i.test(b.textContent)));
  await settle(250);
  assert.equal(body.scrollTop, 0);
  clamp.disconnect();
  delete body.scrollTop;
  await panelsMod.openSettings(() => {});
});

/* ── one import at a time ────────────────────────────────────────────── */

console.log('\none import at a time');

const queuedFile = (name, words) => new window.File([`${name.toUpperCase()}\n\n${words}\n`], `${name}.txt`);
const pickFiles = (files) => {
  const input = el('file-input');
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
};
const untilIdle = async () => {
  for (let i = 0; i < 200; i++) {
    await settle(100);
    if (el('import-progress').hidden) return;
  }
};
const shelfCount = async (pattern) => (await store.all('books')).filter((b) => pattern.test(b.fingerprint)).length;

await t('a second folder picked mid-import waits its turn instead of breaking the first', async () => {
  delete window.GrimoireNative;
  const first = Array.from({ length: 6 }, (_, i) => queuedFile(`queue first ${i + 1}`, `Text ${i}.`));
  const second = Array.from({ length: 4 }, (_, i) => queuedFile(`queue second ${i + 1}`, `More ${i}.`));
  pickFiles(first);
  pickFiles(second);
  const labels = [...document.querySelectorAll('#jobs .job-label')].map((n) => n.textContent);
  assert.ok(labels.some((l) => /Waiting for the import before it/.test(l)),
    `the second pick did not queue: ${labels.join(' | ')}`);
  await untilIdle();
  assert.equal(await shelfCount(/^queue first/), 6, 'the first import did not finish');
  assert.equal(await shelfCount(/^queue second/), 4, 'the second import did not run');
});

await t('picking the same folder again and again while it imports makes no duplicates', async () => {
  const folder = () => Array.from({ length: 5 }, (_, i) => queuedFile(`spam ${i + 1}`, `Same ${i}.`));
  for (let i = 0; i < 4; i++) { pickFiles(folder()); await settle(2); }
  await untilIdle();
  const books = (await store.all('books')).filter((b) => /^spam /.test(b.fingerprint));
  assert.equal(books.length, 5, `${books.length} books for 5 files`);
  assert.equal(new Set(books.map((b) => b.fingerprint)).size, 5);
});

await t('a copy from the shell that is not the same file is refused, not imported under its name', async () => {
  const fsMod = await import('node:fs');
  const bytes = fsMod.readFileSync(path.join(root, 'tests/fixtures/comic.cbz'));
  window.GrimoireNative = {
    stageForRead(stageId) {
      setTimeout(() => window.Grimoire.settleFile(stageId, true, 'handoff://somebody-else'), 10);
    },
  };
  // The shell hands back a different file -- the one picked most recently.
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    blob: async () => new window.Blob([bytes.subarray(0, bytes.length - 100)], { type: 'application/zip' }),
  });
  pickFiles([refusing('wanted volume.zip', bytes.length)]);
  await untilIdle();
  await settle(200);
  assert.equal((await store.all('books')).find((b) => b.title === 'wanted volume'), undefined,
    'another file was imported under this one\'s name');
  assert.match(el('toast').textContent, /wanted volume\.zip/);
  delete window.GrimoireNative;
});

await t('a copy the shell found by its name goes in, though Android keeps an old size for it; every copy at an address of its own', async () => {
  const fsMod = await import('node:fs');
  const bytes = fsMod.readFileSync(path.join(root, 'tests/fixtures/comic.cbz'));
  let how = null;
  window.GrimoireNative = {
    stageForRead(stageId) {
      setTimeout(() => window.Grimoire.settleFile(stageId, true, 'handoff://s9-1-renewed volume.zip#named'), 10);
    },
  };
  // Saved over with a fresh copy: the size Android gives is the old one.
  globalThis.fetch = async (url, options) => { how = options; return { ok: true, status: 200, blob: async () => new window.Blob([bytes], { type: 'application/zip' }) }; };
  pickFiles([refusing('renewed volume.zip', bytes.length + 321)]);
  await untilIdle();
  await settle(200);
  assert.ok((await store.all('books')).find((b) => b.title === 'renewed volume'), 'the rescued file never came in');
  assert.equal(how?.cache, 'no-store', 'a copy fetched from before could be handed back');
  delete window.GrimoireNative;
  // Named apart: a Korean title was all underscores, the same as others of its lengths.
  const activity = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');
  assert.match(activity, /String safe = id \+ "-" \+ System\.currentTimeMillis\(\) \+ "-"/);
  assert.match(activity, /\(named \? "#named" : ""\)/);
});

await t('picked again while a copy is here but off the shelf: where it is, by the title it has here', async () => {
  delete window.GrimoireNative;
  const file = queuedFile('tucked away', 'Kept in a hidden folder.');
  pickFiles([file]);
  await untilIdle();
  const book = (await store.all('books')).find((b) => b.fingerprint === `${file.name}:${file.size}`);
  assert.ok(book);
  await store.put('books', { ...book, folder: 'Private/Old', title: '숨은 책' });
  const before = await store.settings();
  await store.saveSettings({ hiddenFolders: ['Private'] });
  pickFiles([queuedFile('tucked away', 'Kept in a hidden folder.')]);
  await untilIdle();
  await settle(100);
  const said = el('toast').textContent;
  assert.match(said, /Nothing new to add · 1 already on your shelf · “숨은 책” — in “Private”, a folder hidden from the shelf/);
  await store.saveSettings({ hiddenFolders: before.hiddenFolders || [] });
  await store.deleteBook(book.id);
});

/* ── blurred covers, kept ────────────────────────────────────────────── */

console.log('\nblurred covers, kept');

const storyFile = (name, words) => new window.File([`${name.toUpperCase()}\n\n${words}\n`], `${name}.txt`);
const byPrint = async (fingerprint) => (await store.byIndex('books', 'fingerprint', fingerprint))[0];
// Fingerprints are the file's name and size, as the importer makes them.
const VEILED = `veiled.txt:${storyFile('veiled', 'Behind a curtain.').size}`;
const OPEN = `open.txt:${storyFile('open', 'In plain sight.').size}`;
const LEAD = `lead.txt:${storyFile('lead', 'First edition.').size}`;
const FOLLOW = `follow.txt:${storyFile('follow', 'Second edition.').size}`;

await t('a backup restored before the books are imported still blurs them as they arrive', async () => {
  /* After a reinstall the obvious order is restore, then import -- and the
   * restore found no books, counted them all as missing, and dropped what it
   * held for them. The blurs were the first thing anyone noticed. */
  await library.importFiles([storyFile('veiled', 'Behind a curtain.'), storyFile('open', 'In plain sight.')], {});
  const veiled = await byPrint(VEILED);
  const open = await byPrint(OPEN);
  assert.ok(veiled && open, 'the two books did not import as expected');
  await library.blurCovers([veiled.id], true);
  veiled.folder = 'Private';
  veiled.status = 'reading';
  await store.put('books', { ...(await store.get('books', veiled.id)), folder: 'Private', status: 'reading' });
  await store.put('positions', { bookId: veiled.id, chapterIndex: 0, anchor: 5, percent: 0.4, pageInBook: 2, totalPages: 5 });
  await store.addMark({ bookId: veiled.id, kind: 'bookmark', chapterIndex: 0, anchor: 3, end: 3, at: 1 });

  const backup = JSON.parse(JSON.stringify(await store.exportBackup()));

  // The reinstall: the books are gone.
  await store.deleteBook(veiled.id);
  await store.deleteBook(open.id);

  // Restore first.
  const report = await store.importBackup(backup);
  assert.ok(report.missing >= 2, 'the books were not counted as still to come');
  assert.ok(await store.pendingRestoreCount() >= 2, 'nothing was held for the books');

  // A backup made in the meantime does not lose what is being held.
  const between = await store.exportBackup();
  assert.ok(between.books.some((b) => b.fingerprint === VEILED && b.coverBlur),
    'a backup made while waiting dropped the blur');

  // Then import.
  const out = await library.importFiles([storyFile('veiled', 'Behind a curtain.'), storyFile('open', 'In plain sight.')], {});
  assert.equal(out.added, 2);
  assert.ok(out.restored >= 2, 'the import did not say it restored anything');

  const back = await byPrint(VEILED);
  assert.equal(back.coverBlur, true, 'the blur did not come back');
  assert.equal(back.folder, 'Private');
  assert.equal(back.status, 'reading');
  assert.equal((await store.get('positions', back.id))?.anchor, 5, 'the place in the book did not come back');
  assert.equal((await store.byIndex('marks', 'bookId', back.id)).length, 1, 'the bookmark did not come back');
  assert.ok(!(await byPrint(OPEN)).coverBlur, 'a cover that was never blurred came back blurred');
  assert.equal(await store.pendingRestoreCount(), 0, 'what was held was not let go');

  // And restoring it again changes nothing and doubles nothing.
  await store.importBackup(backup);
  assert.equal((await store.byIndex('marks', 'bookId', back.id)).length, 1);
  assert.equal((await byPrint(VEILED)).coverBlur, true);
});

await t('restoring with the books already there still works as it did', async () => {
  const [book] = (await store.all('books')).filter((b) => b.fingerprint === VEILED);
  const backup = JSON.parse(JSON.stringify(await store.exportBackup()));
  await library.blurCovers([book.id], false);
  assert.ok(!(await store.get('books', book.id)).coverBlur);
  const report = await store.importBackup(backup);
  assert.equal(report.missing, 0);
  assert.equal((await store.get('books', book.id)).coverBlur, true);

  // A blur taken off after the backup was made: the backup is what comes back.
  const unblurred = JSON.parse(JSON.stringify(backup));
  delete unblurred.books.find((b) => b.fingerprint === VEILED).coverBlur;
  await store.importBackup(unblurred);
  assert.ok(!(await store.get('books', book.id)).coverBlur, 'a restore could not take a blur off');
});

await t('a bundle waiting on its leader is joined when the leader arrives', async () => {
  await library.importFiles([storyFile('lead', 'First edition.'), storyFile('follow', 'Second edition.')], {});
  const lead = await byPrint(LEAD);
  const follow = await byPrint(FOLLOW);
  assert.ok(lead && follow);
  await store.put('books', { ...lead, bundleId: lead.id });
  await store.put('books', { ...follow, bundleId: lead.id });
  const backup = JSON.parse(JSON.stringify(await store.exportBackup()));
  await store.deleteBook(lead.id);
  await store.deleteBook(follow.id);
  await store.importBackup(backup);

  // The member first, the leader after it.
  await library.importFiles([storyFile('follow', 'Second edition.')], {});
  await library.importFiles([storyFile('lead', 'First edition.')], {});
  const newLead = await byPrint(LEAD);
  const newFollow = await byPrint(FOLLOW);
  assert.equal(newFollow.bundleId, newLead.id, 'the member was not joined to its leader');
  assert.equal(newLead.bundleId, newLead.id);
});

await t('a blurred book is blurred in Continue reading too', async () => {
  assert.match(css, /\.continue-card\[data-blur\] \.continue-cover img \{[^}]*filter: blur/);
  const lib = read('app/src/main/assets/www/js/library.js');
  assert.match(lib, /card\.toggleAttribute\('data-blur', !!book\.coverBlur\)/);

  // Drawn for real: the book read last is the blurred one.
  await import(new URL('../app/src/main/assets/www/js/app.js', import.meta.url).href);
  const book = await byPrint(VEILED);
  await library.blurCovers([book.id], true);
  await store.put('books', { ...(await store.get('books', book.id)), coverBlob: new window.Blob(['x'], { type: 'image/png' }), coverBytes: 1, lastOpenedAt: Date.now() + 1000, lastReadAt: Date.now() + 1000 });
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'folders'));
  await settle();
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'library'));
  await settle(400);
  const card = el('continue-card');
  assert.equal(card.hidden, false);
  assert.match(el('continue-title').textContent, /VEILED|veiled/i);
  assert.ok(card.hasAttribute('data-blur'), 'the blurred cover is shown plainly at the top of the shelf');
  assert.ok(el('continue-cover').querySelector('img'), 'the cover is not drawn as a picture that can be blurred');

  await library.blurCovers([book.id], false);
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'folders'));
  await settle();
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'library'));
  await settle(400);
  assert.ok(!el('continue-card').hasAttribute('data-blur'), 'the blur stayed after the cover was shown again');
});

await t('a novel downloading now is on the shelf from the start, in its folder, marked -- not yet a book to open or change', async () => {
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const links = Array.from({ length: 40 }, (_, i) => ({ url: `https://novel.example/c/${i + 1}`, text: `Chapter ${i + 1}` }));
  // The book it carries on, from where it paused.
  const before = await store.add('books', { title: 'Carried', folder: 'Novels', addedAt: 1, chapters: 10, lastOpenedAt: 1 });
  const making = await store.add('books', {
    title: 'Carried', folder: 'Novels', addedAt: 2, importing: true, queueJob: 'job-x',
    coverBlob: new window.Blob(['x'], { type: 'image/png' }), coverBytes: 1,
    builtFrom: [{ name: 'Carried', bookId: before }, { name: 'Carried' }],
    building: { webParts: [{ at: 1, links }], at: { part: 1, next: 12, chapters: 22, words: 0 } },
  });
  // Something else half read in (an import cut short) is still not a book.
  const half = await store.add('books', { title: 'Half', folder: 'Novels', addedAt: 3, importing: true });
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'folders'));
  await settle();
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'library'));
  await settle(500);
  const tileOf = (id) => document.querySelector(`.tile[data-book="${id}"]`);
  assert.ok(tileOf(making), 'the downloading novel is not on the shelf');
  assert.ok(tileOf(making).hasAttribute('data-downloading'));
  assert.equal(tileOf(making).dataset.job, 'job-x');
  assert.ok(tileOf(making).querySelector('.tile-cover img'), 'its cover is not shown');
  const mark = tileOf(making).querySelector('.tile-unfinished');
  assert.ok(mark, 'no wash and mark on it');
  assert.equal(Number(mark.style.getPropertyValue('--done')).toFixed(2), (22 / 40).toFixed(2));
  assert.equal(tileOf(before), null, 'the book it carries on is shown beside it');
  assert.equal(tileOf(half), null, 'an import cut short is on the shelf');
  // Tapped or held: said how far it has come, not opened, not picked.
  el('toast').hidden = true;
  tileOf(making).click();
  await settle(100);
  assert.notEqual(document.body.dataset.view, 'reader');
  assert.match(el('toast').textContent, /still downloading — 22 of 40 chapters/);
  // Never caught up in Select all.
  assert.equal(library.isDownloading(await store.get('books', making)), true);
  assert.match(read('app/src/main/assets/www/js/app.js'), /library\.shownOnShelf\.has\(book\.id\) && !library\.isDownloading\(book\)/);
  // Not counted as a book anywhere else until it is one.
  assert.equal(library.onShelf(await store.get('books', making)), false);
  for (const id of [before, making, half]) await store.deleteBook(id);
});

await t('the soft accent behind text is a deep tint on a dark ground, not the palest step under light text', async () => {
  const css = read('app/src/main/assets/www/css/app.css');
  assert.ok(!/background: var\(--accent-100\)/.test(css), 'the palest step still sits behind text');
  assert.match(css, /\.list-row\.current \{ background: var\(--accent-soft\);/);
  assert.match(css, /:root\[data-mode="dark"\] \{ --accent-soft: color-mix\(in srgb, var\(--accent\) 26%, var\(--surface\)\); \}/);
});

await t('the shelf drawn twice at once ends drawn from the library as it is now', async () => {
  // As the queue does, while a book is read: a drawing under way, the book written, another asked for.
  const books = (await store.all('books')).filter((b) => !b.binnedAt && !b.transient && b.bundleId == null && !b.inVault && !b.status && !b.finishedAt);
  const [first, second] = books;
  assert.ok(first && second, 'two books to draw');
  const at = Date.now() + 1e9;
  await store.put('books', { ...(await store.get('books', first.id)), lastOpenedAt: at, lastReadAt: at });
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'folders'));
  await settle();
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'library'));      // a drawing, reading the library
  const written = store.put('books', { ...(await store.get('books', second.id)), folder: first.folder, lastOpenedAt: at + 1000, lastReadAt: at + 1000 });
  // Another asked for before the first is done (away and back, without waiting).
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'folders'));
  tap([...el('tabbar').children].find((b) => b.dataset.go === 'library'));
  await written;
  await settle(800);
  assert.equal(el('continue-title').textContent, library.displayTitle(await store.get('books', second.id)),
    'the shelf was left as an older drawing had it');
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /if \(shelfDrawing\) \{\s+shelfAgain = true;\s+return shelfDrawing;\s+\}/);
});

/* ── the picture frame ───────────────────────────────────────────────── */

console.log('\nthe picture frame');

const frames = await import(new URL('../app/src/main/assets/www/js/frame.js', import.meta.url).href);

await t('a preset is the largest frame of its shape the screen holds, centred', () => {
  const f = frames.presetFrame(2 / 3, 400, 800);
  const w = (f.r - f.l) * 400;
  const h = (f.b - f.t) * 800;
  assert.ok(Math.abs(w / h - 2 / 3) < 0.01, `shape ${w / h}`);
  assert.ok(Math.abs(f.l - (1 - f.r)) < 0.001 && Math.abs(f.t - (1 - f.b)) < 0.001, 'not centred');
  assert.ok(w <= 400 * 0.94 + 0.5 && h <= 800 * 0.94 + 0.5);
  assert.equal(frames.describe(f, 400, 800), '2:3');
  assert.equal(frames.describe(null, 400, 800), 'Whole page');
});

await t('a corner moves its two edges, an edge itself, the inside the whole frame -- never off the screen', () => {
  const f = { l: 0.1, t: 0.1, r: 0.9, b: 0.9 };
  assert.deepEqual(frames.dragFrame(f, 'tl', 0.05, 0.1), { l: 0.15, t: 0.2, r: 0.9, b: 0.9 });
  assert.deepEqual(frames.dragFrame(f, 'r', -0.2, 0.3), { l: 0.1, t: 0.1, r: 0.7, b: 0.9 });
  assert.deepEqual(frames.dragFrame(f, 'move', 0.5, -0.5), { l: 0.2, t: 0, r: 1, b: 0.8 });
  // Not inside out, and not smaller than the least it can be.
  const crushed = frames.dragFrame(f, 'br', -2, -2);
  assert.ok(crushed.r - crushed.l >= 0.15 - 1e-9 && crushed.b - crushed.t >= 0.15 - 1e-9);
  // What is under a finger.
  assert.equal(frames.partAt(f, 40, 80, 400, 800), 'tl');
  assert.equal(frames.partAt(f, 200, 80, 400, 800), 't');
  assert.equal(frames.partAt(f, 200, 400, 400, 800), 'move');
  assert.equal(frames.partAt(f, 5, 5, 400, 800), null);
});

const pointerAt = (type, x, y, id = 1) => {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(event, 'pointerId', { value: id });
  return event;
};

await t('the frame is drawn by dragging its corners, over the whole screen', async () => {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const done = frames.editFrame({ l: 0.1, t: 0.1, r: 0.9, b: 0.9 });
  const editor = document.querySelector('.frame-edit');
  assert.ok(editor, 'no editor');
  assert.equal(editor.querySelectorAll('.frame-edit-svg .corner').length, 4, 'not four corners');
  assert.equal(editor.querySelectorAll('.frame-edit-svg .edge').length, 4);
  assert.ok(editor.querySelectorAll('.frame-edit [data-preset]').length >= 4, 'no shapes to start from');

  const svg = editor.querySelector('.frame-edit-svg');
  svg.dispatchEvent(pointerAt('pointerdown', 0.1 * W, 0.1 * H));
  assert.ok(editor.classList.contains('dragging'), 'the bar does not get out of the way');
  svg.dispatchEvent(pointerAt('pointermove', 0.2 * W, 0.3 * H));
  svg.dispatchEvent(pointerAt('pointerup', 0.2 * W, 0.3 * H));
  assert.ok(!editor.classList.contains('dragging'));
  tap(editor.querySelector('[data-act="save"]'));
  const frame = await done;
  assert.ok(Math.abs(frame.l - 0.2) < 0.001 && Math.abs(frame.t - 0.3) < 0.001, JSON.stringify(frame));
  assert.equal(frame.r, 0.9);
  assert.equal(document.querySelector('.frame-edit'), null, 'the editor stayed up');

  // Cancel changes nothing; Whole page is "no frame".
  const cancelled = frames.editFrame(frame);
  tap(document.querySelector('.frame-edit [data-act="cancel"]'));
  assert.equal(await cancelled, undefined);
  const none = frames.editFrame(frame);
  tap(document.querySelector('.frame-edit [data-act="none"]'));
  assert.equal(await none, null);
  // Back closes it.
  const backed = frames.editFrame(frame);
  assert.equal(window.Grimoire.onBack(), true);
  assert.equal(await backed, undefined);
});

await t('every picture gets a box of the frame\'s size, where the frame was drawn', async () => {
  const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);
  const viewport = el('page-viewport');
  const flow = el('page-flow');
  const W = window.innerWidth;
  const H = window.innerHeight;
  viewport.getBoundingClientRect = () => ({ left: 0, top: 50, right: W, bottom: H - 100, width: W, height: H - 150 });
  const pad = (side) => parseFloat(getComputedStyle(viewport)[side] || 0) || 0;
  const roomTop = 50 + pad('paddingTop');
  const roomBottom = H - 100 - pad('paddingBottom');
  reader.setPictureFrame({ l: 0.25, t: 0.2, r: 0.75, b: 0.7 });
  assert.ok(document.body.hasAttribute('data-frame'));
  const top = Math.max(roomTop, 0.2 * H);
  const bottom = Math.min(roomBottom, 0.7 * H);
  assert.equal(flow.style.getPropertyValue('--pic-w'), `${Math.floor(0.75 * W - 0.25 * W)}px`);
  assert.equal(flow.style.getPropertyValue('--pic-x'), `${Math.round(0.25 * W - pad('paddingLeft'))}px`);
  assert.equal(flow.style.getPropertyValue('--pic-y'), `${Math.round(top - roomTop)}px`);
  assert.equal(flow.style.getPropertyValue('--pic-h'), `${Math.floor(bottom - top)}px`);
  // More than the page can show -- running under the bars -- it is shrunk to
  // fit rather than cut down, so it keeps the shape that was drawn.
  reader.setPictureFrame({ l: 0, t: 0, r: 1, b: 1 });
  const scale = (roomBottom - roomTop) / H;
  assert.equal(flow.style.getPropertyValue('--pic-y'), '0px');
  assert.equal(flow.style.getPropertyValue('--pic-h'), `${Math.floor(roomBottom - roomTop)}px`);
  assert.equal(flow.style.getPropertyValue('--pic-w'), `${Math.floor(W * scale)}px`);
  assert.equal(flow.style.getPropertyValue('--pic-x'), `${Math.round((W - W * scale) / 2 - pad('paddingLeft'))}px`);
  const shown = parseFloat(flow.style.getPropertyValue('--pic-w')) / parseFloat(flow.style.getPropertyValue('--pic-h'));
  assert.ok(Math.abs(shown - W / H) < 0.01, `the frame changed shape to fit: ${shown} for ${W / H}`);
  // None at all: the pictures use the page as before.
  reader.setPictureFrame(null);
  assert.ok(!document.body.hasAttribute('data-frame'));
  assert.equal(flow.style.getPropertyValue('--pic-w'), '');
  delete viewport.getBoundingClientRect;

  assert.match(css, /body\[data-frame\] \.page-flow \.pic:not\(\.small\) \{[^}]*width: var\(--pic-w\); height: var\(--pic-h\)/);
  assert.match(css, /body\[data-frame\]\[data-mode="paged"\] \.page-flow \.pic:not\(\.small\) \{[^}]*break-before: column/);
  assert.match(css, /body\[data-frame\]\[data-images="fill"\] \.page-flow \.pic:not\(\.small\) img \{ object-fit: cover; \}/);
});

await t('a picture in a figure, a quote or a list still lands on the frame, with no empty page before it', async () => {
  const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);
  const flow = el('page-flow');
  const viewport = el('page-viewport');
  viewport.getBoundingClientRect = () => ({ left: 0, top: 50, right: 400, bottom: 750, width: 400, height: 700 });
  const keep = [...flow.childNodes];
  flow.innerHTML = '<section class="chapter"><p>Words.</p>'
    + '<figure style="margin: 16px 40px"><span class="pic" id="in-figure"><img alt=""></span><figcaption>Caption</figcaption></figure>'
    + '<blockquote style="margin: 0; padding-left: 12px; border-left: 2px solid"><p>Quoted.</p><span class="pic" id="in-quote"><img alt=""></span></blockquote>'
    + '<p>Before <span class="pic small in-text" id="emoji"><img alt=""></span> after.</p></section>';
  try {
    reader.setPictureFrame({ l: 0.1, t: 0.1, r: 0.9, b: 0.9 });
    const figure = flow.querySelector('figure');
    // The figure's indent is taken back off, so the box sits where the frame is.
    assert.equal(document.getElementById('in-figure').style.getPropertyValue('--pic-in'), '40px');
    assert.equal(document.getElementById('in-quote').style.getPropertyValue('--pic-in'), '14px');
    // The figure opens with its picture, so it gives up its top spacing; the
    // quote and the chapter do not, since words come first in both.
    assert.ok(figure.classList.contains('pic-lead'), 'the figure keeps a margin that pushes its picture a page on');
    assert.ok(!flow.querySelector('blockquote').classList.contains('pic-lead'));
    assert.ok(!flow.querySelector('section').classList.contains('pic-lead'));
    // A picture small enough to sit in a sentence is not framed, so leads nothing.
    assert.ok(!flow.querySelectorAll('p')[2].classList.contains('pic-lead'));
    // No frame: nothing is marked.
    reader.setPictureFrame(null);
    reader.setPictureFrame({ l: 0.1, t: 0.1, r: 0.9, b: 0.9 });
    document.getElementById('in-figure').classList.add('small');
    reader.setPictureFrame({ l: 0.1, t: 0.1, r: 0.9, b: 0.8 });
    assert.ok(!figure.classList.contains('pic-lead'), 'an ornament took the figure\'s spacing away');
  } finally {
    reader.setPictureFrame(null);
    flow.replaceChildren(...keep);
    delete viewport.getBoundingClientRect;
  }
  // Moved into place, not pushed there by margins -- a margin before a page
  // break is what left a blank page in front of every framed picture.
  assert.match(css, /body\[data-frame\] \.page-flow \.pic:not\(\.small\) \{[^}]*margin: 0;[^}]*position: relative;[^}]*left: calc\(var\(--pic-x, 0px\) - var\(--pic-in, 0px\)\);[^}]*top: var\(--pic-y, 0px\)/);
  assert.match(css, /body\[data-frame\]\[data-mode="paged"\] \.page-flow \.pic-lead \{[^}]*margin-top: 0/);
  assert.match(css, /\.page-flow \.pic\.small\.in-text \{[^}]*display: inline-block/);
  const readerSource = fs.readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  assert.match(readerSource, /Math\.min\(w, h\) < 100/, 'a thin divider would be given a page of its own');
});

await t('a picture drawn through SVG comes in as a picture', async () => {
  const JSZip = (await import('jszip')).default;
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const zip = new JSZip();
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/c.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('OEBPS/c.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Plates</dc:title></metadata><manifest>'
    + '<item id="a" href="text/a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="text/b.xhtml" media-type="application/xhtml+xml"/>'
    + '<item id="p" href="img/plate.png" media-type="image/png"/><item id="q" href="img/plain.png" media-type="image/png"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>');
  // A page that is only an SVG-wrapped picture, and one with words and both kinds.
  zip.file('OEBPS/text/a.xhtml', '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><body><div><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><image width="10" height="10" xlink:href="../img/plate.png"/></svg></div></body></html>');
  zip.file('OEBPS/text/b.xhtml', '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Words.</p><img src="../img/plain.png" alt=""/><svg xmlns="http://www.w3.org/2000/svg"><image href="../img/plate.png"/></svg></body></html>');
  zip.file('OEBPS/img/plate.png', PNG);
  zip.file('OEBPS/img/plain.png', PNG);
  const book = await parse.parse(new File([await zip.generateAsync({ type: 'nodebuffer' })], 'plates.epub'));
  assert.equal(book.chapters.length, 2, 'the page that is only a picture was dropped');
  assert.deepEqual(book.images.map((i) => i.href).sort(), ['OEBPS/img/plain.png', 'OEBPS/img/plate.png']);
  assert.match(parse.chapterHtml(book.chapters[0]), /^<div><img data-img="OEBPS\/img\/plate\.png"><\/div>$/);
  const second = parse.chapterHtml(book.chapters[1]);
  assert.match(second, /data-img="OEBPS\/img\/plain\.png"/);
  assert.match(second, /data-img="OEBPS\/img\/plate\.png"/);
  assert.ok(!/<svg|<image/i.test(second), 'SVG got through the sanitiser');
});

await t('the frame belongs to the glass: turned with the screen, same shape, same place', async () => {
  // Drawn upright: a 2:3 frame in the upper-left of the phone.
  const upright = { l: 0.1, t: 0.1, r: 0.6, b: 0.5 };
  assert.deepEqual(frames.toScreen(upright, 0), upright);
  // Screen turned anticlockwise (top of the phone to the left): the phone's
  // top-left corner is now bottom-left, and the frame runs across, not down.
  assert.deepEqual(frames.toScreen(upright, 90), { l: 0.1, t: 0.4, r: 0.5, b: 0.9 });
  // Clockwise (top to the right): the same corner is now top-right.
  assert.deepEqual(frames.toScreen(upright, 270), { l: 0.5, t: 0.1, r: 0.9, b: 0.6 });
  assert.deepEqual(frames.toScreen(upright, 180), { l: 0.4, t: 0.5, r: 0.9, b: 0.9 });
  // And back: whatever way it is drawn, it is kept upright.
  for (const turn of [0, 90, 180, 270]) {
    assert.deepEqual(frames.toUpright(frames.toScreen(upright, turn), turn), upright);
  }
  // On a phone (393 x 851 upright, 851 x 393 sideways) the shape survives the
  // turn: a tall frame upright is the same frame lying down.
  const W = 393; const H = 851;
  const tall = frames.presetFrame(2 / 3, W, H);
  const lying = frames.toScreen(tall, 90);
  const ratio = ((lying.r - lying.l) * H) / ((lying.b - lying.t) * W);
  assert.ok(Math.abs(ratio - 3 / 2) < 0.01, `the frame changed shape when turned: ${ratio}`);
  // The turn is what the screen reports -- the rotation the phone has
  // actually made, not how it is being held. Rotation lock means no turn.
  const real = Object.getOwnPropertyDescriptor(window.screen, 'orientation');
  try {
    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: { angle: 270 } });
    assert.equal(frames.screenTurn(), 270);
    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: { angle: 0 } });
    assert.equal(frames.screenTurn(), 0);
  } finally {
    if (real) Object.defineProperty(window.screen, 'orientation', real);
    else delete window.screen.orientation;
  }
  const source = fs.readFileSync(new URL('../app/src/main/assets/www/js/frame.js', import.meta.url), 'utf8');
  assert.ok(!/deviceorientation|devicemotion/i.test(source), 'the frame follows the sensors, not the screen');
  const readerSource = fs.readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  assert.match(readerSource, /const frame = frames\.toScreen\(pictureFrame, turn\)/);
});

await t('the editor draws the frame as the screen runs now and keeps it upright', async () => {
  const real = Object.getOwnPropertyDescriptor(window.screen, 'orientation');
  Object.defineProperty(window.screen, 'orientation', { configurable: true, value: { angle: 90 } });
  try {
    const upright = { l: 0.1, t: 0.1, r: 0.6, b: 0.5 };
    const editing = frames.editFrame(upright);
    // Shown turned...
    const outline = document.querySelector('.frame-edit-svg .outline');
    const W = window.innerWidth; const H = window.innerHeight;
    assert.equal(+outline.getAttribute('x'), 0.1 * W);
    assert.equal(+outline.getAttribute('y'), 0.4 * H);
    // ...and saved upright again, unchanged, with its exact shape.
    document.querySelector('.frame-edit [data-act="save"]').click();
    const saved = await editing;
    assert.deepEqual({ l: saved.l, t: saved.t, r: saved.r, b: saved.b }, upright);
    assert.equal(saved.ratio, frames.shapeOf(frames.toScreen(upright, 90), W, H, 90));
  } finally {
    if (real) Object.defineProperty(window.screen, 'orientation', real);
    else delete window.screen.orientation;
  }
});

await t('16:9 drawn sideways is exactly 9:16 upright -- the corners stay the corners of the shape', async () => {
  const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);
  const real = Object.getOwnPropertyDescriptor(window.screen, 'orientation');
  const realW = window.innerWidth; const realH = window.innerHeight;
  const size = (w, h) => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: w });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: h });
  };
  const viewport = el('page-viewport');
  const flow = el('page-flow');
  try {
    // Sideways, with the navigation bar at the side: 805 x 393, not 851 x 393.
    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: { angle: 90 } });
    size(805, 393);
    const editing = frames.editFrame(null);
    document.querySelector('.frame-edit [data-preset="16:9"]').click();
    assert.match(document.querySelector('.frame-edit-caption').textContent, /16:9/);
    document.querySelector('.frame-edit [data-act="save"]').click();
    const saved = await editing;
    assert.ok(Math.abs(saved.ratio - 9 / 16) < 0.001, `kept as ${saved.ratio}, not 9:16 upright`);

    // Upright again, a little taller than the sideways screen was wide.
    Object.defineProperty(window.screen, 'orientation', { configurable: true, value: { angle: 0 } });
    size(393, 851);
    assert.equal(frames.describeKept(saved), '9:16');
    assert.equal(frames.describeKept(saved, 90), '16:9');
    viewport.getBoundingClientRect = () => ({ left: 0, top: 0, right: 393, bottom: 851, width: 393, height: 851 });
    reader.setPictureFrame(saved);
    const w = parseFloat(flow.style.getPropertyValue('--pic-w'));
    const h = parseFloat(flow.style.getPropertyValue('--pic-h'));
    assert.ok(Math.abs(w / h - 9 / 16) < 0.01, `upright it is ${w} x ${h}, not 9:16`);
    // And the turned preset is named that way round in Settings.
    assert.equal(frames.describe({ l: 0, t: 0, r: 1, b: 1 }, 1600, 900), '16:9');
    assert.equal(frames.describe({ l: 0, t: 0, r: 1, b: 1 }, 900, 1600), '9:16');
    assert.equal(frames.describe({ l: 0, t: 0, r: 1, b: 1 }, 1500, 1000), '3:2');
  } finally {
    reader.setPictureFrame(null);
    delete viewport.getBoundingClientRect;
    size(realW, realH);
    if (real) Object.defineProperty(window.screen, 'orientation', real);
    else delete window.screen.orientation;
  }
});

await t('Settings offers the frame, and Fill, beside the other fittings', async () => {
  const pane = await behaviourPane();
  assert.match(pane.textContent, /Picture frame/);
  assert.match(pane.textContent, /Fill/);
  assert.ok(pane.querySelector('#picture-frame-edit'), 'nothing to draw the frame with');
  const defaults = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  assert.equal(defaults.DEFAULT_SETTINGS.pictureFrame, null);
});

await t('a book of pictures read by scrolling reaches its end, and is Finished', async () => {
  const src = fs.readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  // The last screen of a chapter is its last page, not a screen short of it.
  const within = src.slice(src.indexOf('function pageInChapter('), src.indexOf('/* ── layout override'));
  assert.match(within, /if \(atEnd\) return screens - 1;/);
  assert.match(within, /Math\.min\(screens - 1, within\)/);
  // The bottom of the last chapter is the end of the book.
  const inBook = src.slice(src.indexOf('export function pageInBook('), src.indexOf('function pageInChapter('));
  assert.match(inBook, /if \(isScroll\(\) && atBottomOfBook\(\)\) return state\.totalPages;/);
  // ...but not while the pictures are still arriving, when every comic is short.
  assert.match(inBook, /if \(arriving > 0 \|\| !state\.loaded\.includes\(last\)\) return false;/);
  // The count is made again as the chapter grows, not only at a new chapter.
  const scrolled = src.slice(src.indexOf('function onScrolled('), src.indexOf('/* ── book-level position'));
  assert.match(scrolled, /screensInChapter\(\) !== state\.measuredPages\) estimateTotals\(\);/);
  // Showing the bars at the end keeps the end in view.
  const cycle = src.slice(src.indexOf('export function cycleChrome('), src.indexOf('export function setChrome('));
  assert.ok(cycle.indexOf('endKept()') > 0 && cycle.indexOf('endKept()') < cycle.indexOf('document.body.dataset.chrome'), 'asked after the bars moved');
  /* ...the end of the book, in endless scroll: not of the chapters loaded so
   * far. Measured in Chromium: a tap for the bars just as the view reached
   * the end of what was loaded kept it at the end of the next chapter, put on
   * in the meantime -- a chapter skipped, as long as it is, each time. */
  assert.match(src, /function endKept\(\) \{\s*return state\.endless \? atBottomOfBook\(\) : scrolledToEnd\(\);\s*\}/);
  assert.doesNotMatch(src.slice(src.indexOf('export function repaginate('), src.indexOf('function keepPassageWhole(')), /scrolledToEnd\(\)/);
  assert.match(cycle, /repaginate\(\{ atEnd, viewTop \}\)/);
  const repag = src.slice(src.indexOf('export function repaginate('), src.indexOf('function keepPassageWhole('));
  assert.match(repag, /if \(atEnd\) viewport\.scrollTop = viewport\.scrollHeight;/);
});

await t("margins are every book's, and a book keeps only what was changed in it", async () => {
  await store.resetLayout(0);
  await store.saveLayout(0, { size: 17, margin: 24, vmargin: 16 });
  // Changed in one book: the font stays with it, the margin goes to all.
  await store.saveLayout(901, { size: 22, margin: 40, vmargin: 30 });
  let own = await store.layoutFor(901);
  assert.equal(own.size, 22);
  assert.equal(own.margin, 40);
  assert.equal(own.vmargin, 30);
  const other = await store.layoutFor(902);
  assert.equal(other.size, 17, 'the font leaked into another book');
  assert.equal(other.margin, 40, 'the margin stayed in one book');
  assert.equal(other.vmargin, 30);
  // A default changed later in Settings reaches the book, apart from what
  // was set in it.
  await store.saveLayout(0, { leading: 2, margin: 12 });
  own = await store.layoutFor(901);
  assert.equal(own.leading, 2, 'the book froze every setting when one was changed');
  assert.equal(own.margin, 12);
  assert.equal(own.size, 22);
  // A row from before -- a full copy of the layout -- keeps what it set
  // differently, and its margins give way to the app's.
  await store.put('layout', { bookId: 903, value: { ...store.DEFAULT_LAYOUT, size: 25, leading: 2, margin: 60 } });
  const legacy = await store.layoutFor(903);
  assert.equal(legacy.size, 25);
  assert.equal(legacy.margin, 12, 'an old row still pins the margin');
  await store.resetLayout(0);
});

await t("the book's own indents give way to the reader's margins", async () => {
  const src = fs.readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  assert.match(src, /section\.innerHTML = html;\n[^\n]*\n  if \(spacedByLines\(html\)\) section\.classList\.add\('lines'\);\n  flattenLayoutIndents\(section\);/);
  const css = fs.readFileSync(new URL('../app/src/main/assets/www/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.page-flow \.book-indent \{ margin: 0 !important; padding: 0 !important; border: 0 !important; \}/);
  // Top and bottom margins: the page's padding when paged, the edges of the
  // window the text scrolls through when scrolling.
  assert.match(css, /padding: var\(--read-vmargin-t\) var\(--read-margin-r\) var\(--read-vmargin-b\) var\(--read-margin-l\);/);
  assert.match(css, /top: var\(--read-vmargin-t\); bottom: var\(--read-vmargin-b\);/);
  assert.match(src, /root\.setProperty\('--read-vmargin-t'/);
});

await t('the text border: drawn on the page, each side its own, kept for every book', async () => {
  const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);
  const frames = await import(new URL('../app/src/main/assets/www/js/frame.js', import.meta.url).href);
  // Before one is drawn: the side and top-and-bottom margins of before.
  assert.deepEqual(reader.textEdges({ margin: 20, vmargin: 10 }), { l: 20, r: 20, t: 10, b: 10 });
  assert.deepEqual(reader.textEdges({ margin: 20, vmargin: 10, edges: { l: 30, r: 12, t: 40, b: 8 } }), { l: 30, r: 12, t: 40, b: 8 });
  // Applied: each side to the page.
  reader.applyLayout({ size: 17, leading: 1.6, para: 8, margin: 24, vmargin: 16, edges: { l: 30, r: 12, t: 40, b: 8 }, justified: false, face: 'Newsreader' });
  const rootStyle = document.documentElement.style;
  assert.deepEqual(['l', 'r'].map((k) => rootStyle.getPropertyValue(`--read-margin-${k}`)), ['30px', '12px']);
  assert.deepEqual(['t', 'b'].map((k) => rootStyle.getPropertyValue(`--read-vmargin-${k}`)), ['40px', '8px']);
  // The screen's, as margins are: drawn in one book, there in every book.
  await store.resetLayout(0);
  await store.saveLayout(911, { edges: { l: 50, r: 20, t: 30, b: 10 } });
  assert.deepEqual((await store.layoutFor(912)).edges, { l: 50, r: 20, t: 30, b: 10 });
  await store.resetLayout(0);

  // The editor: dragged as the picture frame is; each drag let go tried on the page.
  const tries = [];
  const box = { left: 0, top: 0, width: 400, height: 800 };
  const editing = frames.editTextBorder({ l: 24, r: 24, t: 16, b: 16 }, { box: () => box, onTry: (e) => tries.push(e) });
  const host = document.querySelector('.frame-edit.text-border');
  assert.ok(host, 'no border over the page');
  const svg = host.querySelector('.frame-edit-svg');
  const fire = (type, x, y) => svg.dispatchEvent(Object.assign(new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }), { pointerId: 1 }));
  // The left edge's dot, from 24 to 64.
  fire('pointerdown', 24, 400); fire('pointermove', 64, 400); fire('pointerup', 64, 400);
  assert.deepEqual(tries.at(-1), { l: 64, r: 24, t: 16, b: 16 });
  assert.match(host.querySelector('.frame-edit-caption').textContent, /left 64 · right 24 · top 16 · bottom 16/);
  // The bottom-right corner, up and in.
  fire('pointerdown', 376, 784); fire('pointermove', 356, 744); fire('pointerup', 356, 744);
  assert.deepEqual(tries.at(-1), { l: 64, r: 44, t: 16, b: 56 });
  // Even sides: left and right alike, top and bottom alike.
  host.querySelector('[data-act="even"]').click();
  assert.deepEqual(tries.at(-1), { l: 54, r: 54, t: 36, b: 36 });
  host.querySelector('[data-act="save"]').click();
  assert.deepEqual(await editing, { l: 54, r: 54, t: 36, b: 36 });
  assert.ok(!document.querySelector('.frame-edit'));
  // Cancelled (Back): nothing kept.
  const cancelled = frames.editTextBorder({ l: 24, r: 24, t: 16, b: 16 }, { box: () => box });
  assert.ok(frames.closeFrameEditor());
  assert.equal(await cancelled, undefined);

  // No sliders for it any more: a button to the page, in Layout and in Settings.
  const screensSrc = fs.readFileSync(new URL('../app/src/main/assets/www/js/screens.js', import.meta.url), 'utf8');
  assert.ok(!/margin: \[8, 64, 1, 'px'\]/.test(screensSrc));
  assert.match(screensSrc, /button\.onclick = \(\) => window\.dispatchEvent\(new CustomEvent\('grimoire:text-border'\)\);/);
  const panelsSrc = fs.readFileSync(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url), 'utf8');
  assert.ok(!/\['margin', 'Side margins'/.test(panelsSrc));
  assert.match(panelsSrc, /body\.appendChild\(textBorderField\(layout\)\);/);
  const appSrc = fs.readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /window\.addEventListener\('grimoire:text-border'/);
  assert.match(appSrc, /edges: kept, margin: Math\.round\(\(kept\.l \+ kept\.r\) \/ 2\), vmargin: Math\.round\(\(kept\.t \+ kept\.b\) \/ 2\)/);
});

await t('the bars coming and going leave the page where it is', async () => {
  const src = fs.readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  const cycle = src.slice(src.indexOf('export function cycleChrome('), src.indexOf('export function setChrome('));
  // Measured before the bars change anything.
  const change = cycle.indexOf('document.body.dataset.chrome');
  assert.ok(cycle.indexOf('topOfPage()') < change && cycle.indexOf('getBoundingClientRect().top') < change);
  // Paged: the page begins where it began, divided there if need be.
  assert.match(cycle, /if \(top\) holdPageAt\(top\);/);
  const hold = src.slice(src.indexOf('function holdPageAt('), src.indexOf('/* ── copy'));
  assert.match(hold, /part\.classList\.add\('continued'\)/);
  assert.match(hold, /starts\.classList\.add\('page-start'\)/);
  assert.match(hold, /starts\.style\.paddingTop = `\$\{lift\}px`/);
  // Any other re-flow lets the held page go.
  const repag = src.slice(src.indexOf('export function repaginate('), src.indexOf('function keepPassageWhole('));
  assert.match(repag, /releaseHeldPage\(sectionFor\(chapter\)\);/);
  // Scroll: moved back by as far as the top of the view moved.
  assert.match(repag, /after \+ within \+ shift/);
  const css = fs.readFileSync(new URL('../app/src/main/assets/www/css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.page-flow \.page-start \{ break-before: column; -webkit-column-break-before: always; \}/);
});

await t('a divided paragraph is made whole again, with its text as it was', async () => {
  // The same steps holdPageAt and releaseHeldPage take, on a paragraph with a
  // highlight running across the place it is divided.
  const host = document.createElement('section');
  host.innerHTML = '<p>One two <mark data-id="4">three four</mark> five.</p>';
  const p = host.firstChild;
  const text = p.textContent;
  const mark = p.querySelector('mark').firstChild;
  const rest = document.createRange();
  rest.setStart(mark, 6);
  rest.setEnd(p, p.childNodes.length);
  const part = p.cloneNode(false);
  part.classList.add('continued', 'page-start');
  part.appendChild(rest.extractContents());
  p.after(part);
  assert.equal(p.textContent + part.textContent, text);
  assert.equal(part.textContent, 'four five.');
  while (part.firstChild) p.appendChild(part.firstChild);
  part.remove();
  p.normalize();
  assert.equal(host.textContent, text);
  assert.equal(host.querySelectorAll('p').length, 1);
});

await t('an imported EPUB checked for problems is read from the pages it came as -- not every chapter "EMPTY"', async () => {
  const check = await import(new URL('../app/src/main/assets/www/js/check.js', import.meta.url).href);
  const fsMod = await import('node:fs');
  const bytes = fsMod.readFileSync(path.join(root, 'tests/fixtures/salt-almanac.epub'));
  const result = await library.importFiles([new File([bytes], 'checked almanac.epub')], {});
  assert.equal(result.added, 1);
  const book = (await store.all('books')).find((b) => b.fingerprint === `checked almanac.epub:${bytes.length}`);
  const chapters = (await store.byIndex('chapters', 'bookId', book.id)).sort((a, b) => a.index - b.index);
  // Kept as it came, not as HTML: what the check read as nothing.
  assert.ok(chapters.every((c) => !c.html && c.source));
  const pictures = new Set((await store.byIndex('images', 'bookId', book.id)).map((i) => i.href));
  const got = await check.fromStored({ meta: { title: book.title, creator: book.author, language: book.lang }, chapters, pictures });
  const res = check.analyse(got);
  assert.ok(res.summary.totalChars > 0, 'no text read from the book');
  assert.ok(!res.items.some((x) => /EMPTY chapter/.test(x.msg)), check.reportText(res));
  assert.ok(!res.items.some((x) => /image missing/.test(x.msg)), check.reportText(res));
  // The app reads its books through it.
  assert.match(read('app/src/main/assets/www/js/app.js'), /return check\.fromStored\(\{ meta, chapters, pictures \}/);
  await store.deleteBook(book.id);
});

await t('notices that faded are kept a day: the bell on the Library, a notice held down, cleared', async () => {
  const screensMod = await import(new URL('../app/src/main/assets/www/js/screens.js', import.meta.url).href);
  screensMod.clearNotices();
  el('notices-sheet').hidden = true;
  assert.equal(el('notices-btn').hidden, true, 'a bell with nothing behind it');
  screensMod.toast('Nothing new to add · 1 already on your shelf · “Somewhere”', 7000);
  screensMod.toast('3 books added', 6000, { kind: 'done' });
  screensMod.toast('3 books added', 6000, { kind: 'done' });
  assert.equal(el('notices-btn').hidden, false);
  assert.equal(el('notices-dot').hidden, false, 'no sign of unread notices');
  el('notices-btn').click();
  assert.equal(el('notices-sheet').hidden, false);
  const rows = [...el('notices-list').querySelectorAll('.notice-row')];
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /3 books added \(×2\)/);
  assert.match(rows[1].textContent, /already on your shelf · “Somewhere”/);
  assert.ok(rows[0].classList.contains('done'));
  assert.equal(el('notices-dot').hidden, true, 'still unread once read');
  el('notices-close').click();
  // Held down, a notice opens the same list.
  screensMod.toast('One more', 4000);
  el('toast').dispatchEvent(new window.Event('pointerdown'));
  await settle(650);
  assert.equal(el('notices-sheet').hidden, false);
  assert.equal(el('toast').hidden, true);
  // A day on, gone.
  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 60 * 60 * 1000;
  try { assert.equal(screensMod.notices().length, 0); } finally { Date.now = realNow; }
  el('notices-clear').click();
  assert.equal(screensMod.notices().length, 0);
  el('notices-close').click();
  // Each of a kind, in the theme's colours; a kind turned off is kept here but no longer pops up.
  assert.equal(screensMod.topicOf('Queue locked — nothing in it can be removed or moved.'), 'downloads');
  assert.equal(screensMod.topicOf('0 added · x.epub: the copy Android handed back was a different file', 'failed'), 'problem');
  assert.equal(screensMod.topicOf('Nothing new to add · 1 already on your shelf'), 'files');
  assert.equal(screensMod.topicOf('3 books added', 'done'), 'done');
  assert.equal(screensMod.topicOf('Cover blurred', null, 'other'), 'other');
  el('notices-btn').click();
  const chip = el('notices-topics').querySelector('[data-topic="downloads"]');
  assert.equal(chip.getAttribute('aria-pressed'), 'true');
  chip.click();
  await settle(50);
  assert.deepEqual(screensMod.noticeTopicsOff(), ['downloads']);
  assert.deepEqual((await store.settings()).noticesOff, ['downloads']);
  el('notices-close').click();
  screensMod.dismissToast();
  screensMod.toast('Queue unlocked.');
  assert.equal(el('toast').hidden, true, 'a kind turned off still popped up');
  assert.equal(screensMod.notices()[0].text, 'Queue unlocked.');
  // Nor lights the bell: it never popped up, so it is nothing new to see.
  assert.equal(screensMod.unseenNotices(), 0);
  assert.equal(el('notices-dot').hidden, true, 'a kind turned off still lit the bell');
  screensMod.toast('That file could not be read', 4000);
  assert.equal(el('toast').hidden, false);
  assert.equal(el('toast').dataset.topic, 'problem');
  // Out of the list too: turned off and still listed read as the switch doing nothing. Shown again on asking.
  el('notices-btn').click();
  const listed = () => [...el('notices-list').querySelectorAll('.notice-row .text')].map((n) => n.textContent);
  assert.ok(!listed().some((t) => /Queue (un)?locked/.test(t)), 'a kind turned off still listed');
  assert.ok(listed().some((t) => /could not be read/.test(t)));
  const more = el('notices-list').querySelector('.notices-hidden');
  assert.match(more.textContent, /Show \d+ of the kinds turned off/);
  more.click();
  assert.ok(listed().some((t) => /Queue unlocked/.test(t)));
  el('notices-list').querySelector('.notices-hidden').click();
  // Turned on again from the list: shown at once.
  el('notices-topics').querySelector('[data-topic="downloads"]').click();
  await settle(50);
  assert.ok(listed().some((t) => /Queue unlocked/.test(t)));
  el('notices-close').click();
  screensMod.setNoticeTopicsOff([]);
  await store.saveSettings({ noticesOff: [] });
  const css = read('app/src/main/assets/www/css/app.css');
  assert.match(css, /\[data-topic="problem"\] \{ --topic: var\(--notice-1/);
  assert.match(read('app/src/main/assets/www/js/theme.js'), /root\.setProperty\(`--notice-\$\{i \+ 1\}`, colour\);/);
  // Memory only: nothing of it written anywhere, so a fresh start (or an update) has none.
  const source = read('app/src/main/assets/www/js/screens.js');
  const kept = source.slice(source.indexOf('const HISTORY_FOR'), source.indexOf('export function onToastHold'));
  assert.doesNotMatch(kept, /localStorage|sessionStorage|store\.|indexedDB/);
});

console.log(`\n${pass} assertions passed`);
