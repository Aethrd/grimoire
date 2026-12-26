/* A book run through a JSON file of edits (jsonedits.js): an editorial pass --
 * chapter, paragraph, find → replace -- or find → replace pairs. Planned and
 * shown, applied on Apply, and undone as a whole while it is the last run. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot } from './harness.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const window = await boot();
let pass = 0;
const t = async (name, fn) => { await fn(); console.log('  ok  ' + name); pass++; };

const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
const je = await import(new URL('../app/src/main/assets/www/js/jsonedits.js', import.meta.url).href);
const textOf = (html) => new window.DOMParser().parseFromString(`<div>${html}</div>`, 'text/html').body.textContent;

// As crazy_lich_1_editorial.json is (2026-12): meta, then chapters of paragraph edits.
const editorial = {
  meta: { book: 'Experimental Log of the Crazy Lich', how_to_apply: ['…'] },
  chapters: [
    { chapter: 535, file: 'OEBPS/text/ch0536.xhtml', edits: [
      { id: 'ED-535-001', paragraph: 2, find: 'The Sage Civilisation’s granting of selfhood', replace: 'What the Hailatedum generation did to grant a sense of self', category: 'terminology_consistency', reason: '贤者文明' },
      { id: 'ED-535-002', paragraph: 3, find: 'break off the proverbial shackle', replace: 'break free of the shackle', category: 'english_smoothing' },
      { id: 'ED-535-003', paragraph: 0, find: 'Selfhood', replace: 'A Self', category: 'english_smoothing' },
      { id: 'ED-535-004', paragraph: 4, find: ' from the moment of their birth', replace: '', category: 'mistranslation' },
      { id: 'ED-535-005', paragraph: 5, find: 'This whole line was added.', replace: '', category: 'added_or_wrong_content_removed' },
    ] },
    { chapter: 536, file: 'OEBPS/text/ch0537.xhtml', edits: [
      // Off by one paragraph (an empty one dropped on import): found nearby.
      { id: 'ED-536-001', paragraph: 2, find: 'shouted Roland', replace: 'Roland shouted', category: 'grammar_punctuation' },
      // Across markup: the italic word and the plain words after it.
      { id: 'ED-536-002', paragraph: 3, find: 'very strange indeed', replace: 'truly odd', category: 'english_smoothing' },
      // Already fixed in the book: said, never guessed.
      { id: 'ED-536-003', paragraph: 3, find: 'text that is not there', replace: 'x', category: 'english_smoothing' },
      // Its whole paragraph, by its start.
      { id: 'ED-536-004', paragraph: 4, action: 'replace_paragraph', find_paragraph_starting: 'He said nothing', original_length: 40, replace: 'He said nothing at all, and left.', category: 'omission_restored' },
    ] },
    { chapter: 900, file: 'OEBPS/text/ch0901.xhtml', edits: [{ id: 'ED-900-001', paragraph: 1, find: 'a', replace: 'b', category: 'english_smoothing' }] },
  ],
};

await t('a JSON file of edits is read in either shape; anything else is said to be no such file', () => {
  const chapters = je.readEditFile(JSON.stringify(editorial), 'lich.json');
  assert.equal(chapters.kind, 'chapters');
  assert.equal(chapters.total, 10);
  assert.equal(chapters.title, 'Experimental Log of the Crazy Lich');
  // Flat: each edit saying its chapter.
  const flat = je.readEditFile(JSON.stringify({ edits: [{ chapter: 3, paragraph: 1, find: 'a', replace: 'b' }, { chapter: 3, paragraph: 2, find: 'c', replace: 'd' }, { chapter: 4, paragraph: 1, find: 'e', replace: '' }] }));
  assert.deepEqual(flat.chapters.map((c) => [c.chapter, c.edits.length]), [[3, 2], [4, 1]]);
  // Pairs, every way they come.
  for (const shape of [{ Suhyeok: 'Su-hyeok', Hailatedum: 'Hailatedum' }, [{ find: 'Suhyeok', replace: 'Su-hyeok' }, { find: 'Hailatedum', replace: 'Hailatedum' }],
    [['Suhyeok', 'Su-hyeok'], ['Hailatedum', 'Hailatedum']], { replacements: [{ from: 'Suhyeok', to: 'Su-hyeok' }, { old: 'Hailatedum', new: 'Hailatedum' }] }]) {
    const pairs = je.readEditFile(JSON.stringify(shape));
    assert.equal(pairs.kind, 'pairs');
    assert.deepEqual(pairs.pairs[0], { find: 'Suhyeok', replace: 'Su-hyeok' });
    assert.equal(pairs.total, 2);
  }
  // A byte-order mark at its start: still read.
  assert.equal(je.readEditFile('\uFEFF{"a":"b"}').kind, 'pairs');
  for (const bad of ['not json', '{"meta":{}}', '[1,2,3]', '{"a":1}', '{"chapters":[{"chapter":1,"edits":[{"paragraph":1}]}]}']) {
    assert.throws(() => je.readEditFile(bad), je.NotAnEditFile, bad);
  }
});

await t('a chapter\u2019s edits: where they say, else nearby, else once in the chapter; deleted text drops an emptied paragraph; its heading renames it; nothing guessed', () => {
  const html = '<h1>Chapter 535 Selfhood</h1>'
    + '<p>First.</p>'
    + '<p>The Sage Civilisation’s granting of selfhood resembled the equivalent exchange.</p>'
    + '<p>His aim was to break off the proverbial shackle on his neck.</p>'
    + '<p>No one would enjoy being controlled from the moment of their birth.</p>'
    + '<p>This whole line was added.</p>'
    + '<p>Last.</p>';
  const r = je.editChapter(html, 'Chapter 535 Selfhood', editorial.chapters[0].edits);
  assert.deepEqual(r.failed, []);
  assert.equal(r.done.length, 5);
  const text = textOf(r.html);
  assert.match(text, /What the Hailatedum generation did to grant a sense of self resembled/);
  assert.match(text, /break free of the shackle on his neck/);
  assert.match(text, /No one would enjoy being controlled\./);
  assert.doesNotMatch(r.html, /This whole line was added|<p><\/p>/);
  assert.match(r.html, /^<h1>Chapter 535 A Self<\/h1>/);
  assert.equal(r.title, 'Chapter 535 A Self');
  assert.equal(r.done[0].paragraph, 2);
  assert.match(r.done[0].before, /The Sage Civilisation’s granting/);
  assert.match(r.done[0].after, /Hailatedum generation/);

  const html2 = '<h1>Chapter 536</h1><p>“Stop!” shouted Roland.</p><p>The door was <em>very</em> strange indeed, he thought.</p><p>Second.</p><p>He said nothing and walked off.</p>';
  const r2 = je.editChapter(html2, 'Chapter 536', editorial.chapters[1].edits);
  assert.deepEqual(r2.done.map((d) => d.id), ['ED-536-001', 'ED-536-002', 'ED-536-004']);
  assert.equal(r2.done[0].paragraph, 1, 'found a paragraph away from where it said');
  assert.match(textOf(r2.html), /“Stop!” Roland shouted\./);
  assert.match(textOf(r2.html), /The door was truly odd, he thought\./);
  assert.match(r2.html, /<p>He said nothing at all, and left\.<\/p>/);
  assert.deepEqual(r2.failed.map((f) => [f.id, f.why]), [['ED-536-003', 'its text is not in the chapter (already changed, or the book differs)']]);
  // There twice, neither where it said: which is meant is not clear -- left.
  const twice = je.editChapter('<p>a cat</p><p>x</p><p>a cat</p>', 'T', [{ id: 'T1', paragraph: 1, find: 'a cat', replace: 'a dog' }]);
  assert.equal(twice.html, null);
  assert.match(twice.failed[0].why, /in the chapter 2 times/);
  // Spaces as the book has them (a no-break space from the import): still found.
  const spaced = je.editChapter('<p>He\u00a0said  so.</p>', 'T', [{ id: 'S1', paragraph: 0, find: 'He said so.', replace: 'He agreed.' }]);
  assert.equal(spaced.html, '<p>He agreed.</p>');
});

await t('find → replace pairs: every time each occurs, in the text only (never in markup), the title too', () => {
  const r = je.pairChapter('<h2>Suhyeok returns</h2><p>Suhyeok saw <a href="/Suhyeok">Suhyeok</a>.</p><p class="Suhyeok">Nothing.</p>', 'Suhyeok returns',
    [{ find: 'Suhyeok', replace: 'Su-hyeok' }, { find: 'absent', replace: 'x' }]);
  assert.deepEqual(r.counts, [3, 0]);
  assert.equal(r.total, 3);
  assert.equal(r.html, '<h2>Su-hyeok returns</h2><p>Su-hyeok saw <a href="/Suhyeok">Su-hyeok</a>.</p><p class="Suhyeok">Nothing.</p>');
  assert.equal(r.title, 'Su-hyeok returns');
  assert.equal(je.pairChapter('<p>none here</p>', 'T', [{ find: 'zzz', replace: 'y' }]).html, null);
});

await t('a book planned (nothing written), applied, and undone as a whole -- its chapters found by their file in the EPUB it came from', async () => {
  const id = await store.add('books', { title: 'Lich', fingerprint: 'lich', addedAt: 1, words: 1000, lang: 'en' });
  const chapter = (index, html, extra = {}) => store.put('chapters', { bookId: id, index, title: `Chapter ${index}`, html, words: 100, base: `OEBPS/text/ch${String(index + 1).padStart(4, '0')}.xhtml`, ...extra });
  const c535 = '<h1>Chapter 535 Selfhood</h1><p>First.</p><p>The Sage Civilisation’s granting of selfhood resembled it.</p><p>His aim was to break off the proverbial shackle.</p><p>Controlled from the moment of their birth.</p><p>This whole line was added.</p>';
  const c536 = '<h1>Chapter 536</h1><p>“Stop!” shouted Roland.</p><p>The door was <em>very</em> strange indeed.</p><p>x</p><p>He said nothing and walked off.</p>';
  await chapter(0, '<p>Untouched.</p>');
  await chapter(535, c535, { title: 'Chapter 535 Selfhood' });
  await chapter(536, c536, { unedited: '<p>hand-edited before</p>' });
  const book = await store.get('books', id);
  const file = je.readEditFile(JSON.stringify(editorial), 'lich.json');
  const plan = await je.planBook(book, file);
  assert.deepEqual(plan.chapters.map((c) => c.index), [535, 536]);
  assert.equal(plan.done, 8);
  assert.deepEqual(plan.failed.map((f) => f.id).sort(), ['ED-536-003', 'ED-900-001']);
  assert.deepEqual(plan.unmatched, [{ chapter: 900, file: 'OEBPS/text/ch0901.xhtml', edits: 1 }]);
  // Planned: nothing written.
  assert.equal((await store.get('chapters', [id, 535])).html, c535);
  // Kinds left out: only those kept planned.
  const terms = await je.planBook(book, file, { only: new Set(['terminology_consistency']) });
  assert.equal(terms.done, 1);

  const run = await je.applyPlan(book, plan);
  assert.deepEqual(run.chapters, [535, 536]);
  const after = await store.get('chapters', [id, 535]);
  assert.match(after.html, /Hailatedum generation/);
  assert.equal(after.title, 'Chapter 535 A Self');
  assert.equal(after.unedited, c535, 'its undo-edits point lost');
  assert.ok(after.words > 0 && after.words < 100, String(after.words));
  // A chapter hand-edited before keeps its first original for "Undo chapter's edits".
  assert.equal((await store.get('chapters', [id, 536])).unedited, '<p>hand-edited before</p>');
  const heldBook = await store.get('books', id);
  assert.equal(heldBook.lastEditRun.id, run.id);
  assert.ok(heldBook.words < 1000);
  assert.equal((await store.get('chapters', [id, 0])).html, '<p>Untouched.</p>');

  // Changed again by hand after the run: left as it is by the undo.
  const later = await store.get('chapters', [id, 536]);
  await store.put('chapters', { ...later, html: '<p>changed since</p>', editedAt: Date.now() + 5 });
  const undone = await je.undoRun(heldBook);
  assert.deepEqual(undone, { restored: 1, kept: 1 });
  const back = await store.get('chapters', [id, 535]);
  assert.equal(back.html, c535);
  assert.equal(back.title, 'Chapter 535 Selfhood');
  assert.equal(back.unedited, undefined);
  assert.equal(back.beforeRun, undefined);
  assert.equal((await store.get('chapters', [id, 536])).html, '<p>changed since</p>');
  assert.equal((await store.get('books', id)).lastEditRun, undefined);

  // Pairs over the whole book.
  const pairs = await je.planBook(book, je.readEditFile(JSON.stringify({ proverbial: 'old', Untouched: 'Kept' })));
  assert.deepEqual(pairs.counts, [1, 1]);
  assert.deepEqual(pairs.chapters.map((c) => c.index), [0, 535]);
});

await t('long-pressed, a book has Edits: a file chosen, what it would do shown, Apply, and the last run undone', () => {
  const html = read('app/src/main/assets/www/index.html');
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(html, /<button data-act="jsonedit">[\s\S]*?<span>Edits<\/span>/);
  assert.match(html, /id="jsonedit-sheet"[\s\S]*?id="jsonedit-undo"[\s\S]*?id="jsonedit-pick"[\s\S]*?id="jsonedit-apply"/);
  assert.match(app, /jsonedit: \(\) => oneSelected\(/);
  assert.match(app, /const single = act === 'open' \|\| act === 'check' \|\| act === 'jsonedit';/);
  assert.match(app, /s\.file = jsonEdits\.readEditFile\(text, chosen\.name\);/);
  assert.match(app, /s\.plan = await jsonEdits\.planBook\(s\.book, s\.file, \{/);
  assert.match(app, /const run = await jsonEdits\.applyPlan\(s\.book, plan, \{/);
  assert.match(app, /await jsonEdits\.undoRun\(s\.book\);/);
  // Apply at the top too, so the list need not be scrolled first: the same action, shown together.
  assert.match(html, /id="jsonedit-summary"><\/p>\s*<!--[^>]*-->\s*<div class="jsonedit-top" id="jsonedit-top" hidden>\s*<button class="btn primary" id="jsonedit-apply-top">Apply<\/button>/);
  assert.match(app, /el\('jsonedit-top'\)\.hidden = el\('jsonedit-apply'\)\.hidden;/);
  assert.match(app, /el\('jsonedit-apply'\)\.onclick = applyEdits;\s*el\('jsonedit-apply-top'\)\.onclick = applyEdits;/);
  assert.match(app, /if \(closeJsonEdits\(\)\) return true;/);
});

console.log(`${pass} json-edit checks passed`);
process.exit(0);
