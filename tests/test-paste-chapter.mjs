/* A chapter with no text of its own -- a placeholder for one the site lacked, one
 * that could not be downloaded, one blank on the site -- had nothing to select, so
 * nothing to edit: its own button takes the chapter's text, pasted from elsewhere.
 * Its own file, its own process: the reader is one module over one DOM. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot } from './harness.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const window = await boot();
window.URL.createObjectURL = globalThis.URL.createObjectURL = () => 'blob:x';
window.URL.revokeObjectURL = globalThis.URL.revokeObjectURL = () => {};
let pass = 0;
const t = async (name, fn) => { await fn(); console.log('  ok  ' + name); pass++; };

const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
const web = await import(new URL('../app/src/main/assets/www/js/web.js', import.meta.url).href);
const reader = await import(`${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?paste`);

const id = await store.add('books', { title: 'Holes', fingerprint: 'holes', addedAt: 1, words: 1200 });
const full = (i) => Array.from({ length: 8 }, (_, p) => `<p>Chapter ${i} paragraph ${p} has words in it.</p>`).join('');
const stand = {
  // A number the site's list did not have (withPlaceholders).
  1: web.placeholderChapter({ placeholder: 455, text: 'Chapter 455 — placeholder (missing)' }, 1).chapter,
  // One that could not be had.
  2: web.missingChapter({ text: 'Chapter 466' }, 2, 'that page does not exist (404)').chapter,
  // One the site has blank, as kept: its title, "next", and the note.
  3: { index: 3, title: '6화', words: 4, html: '<h2>6화 공허로 향하려는 자들. 完</h2><p>next</p><p><strong>[Blank on the site — this chapter has no text there</strong> (only its title and “next”). It came out the same each time it was read, so it is kept as a placeholder and the rest of the book was downloaded.]</p>' },
};
for (let i = 0; i < 5; i++) {
  await store.put('chapters', { bookId: id, ...(stand[i] || { index: i, title: `Ch ${i}`, words: 300, html: full(i) }) });
}
const asked = [];
reader.init({ onChange() {}, onPasteChapter: (index) => asked.push(index) });
await reader.open(id);
await reader.setMode('scroll');
await new Promise((r) => setTimeout(r, 200));
const section = (i) => document.querySelector(`#page-flow [data-chapter="${i}"]`);
const button = (i) => section(i)?.querySelector('.paste-chapter-btn');
const visit = async (i) => { await reader.goTo({ chapter: i }); await new Promise((r) => setTimeout(r, 120)); };

await t('placeholders, missing chapters and chapters blank on the site have a button to paste their text in; a whole chapter has none', async () => {
  for (const i of [1, 2, 3]) { await visit(i); assert.ok(button(i), `chapter ${i} has no paste button`); }
  for (const i of [0, 4]) { await visit(i); assert.ok(section(i)); assert.equal(button(i), null, `chapter ${i} has one`); }
  await visit(2);
  assert.equal(button(2).textContent, 'Paste this chapter’s text');
  // Pressed: the app is asked to open the sheet for that chapter.
  button(2).click();
  assert.deepEqual(asked, [2]);
  // A tap on it is no page turn (the page's own tap handling leaves it alone).
  assert.match(read('app/src/main/assets/www/js/app.js'), /const onControl = \(e\) => !!e\.target\?\.closest\?\.\('#chapter-pad, #edge-hint, \.paste-chapter'\)/);
});

await t('pasted, it is the chapter: each line a paragraph, kept in the book, counted, the stand-in gone -- and undo puts it back', async () => {
  const before = (await store.get('books', id)).words;
  const pasted = 'Chapter 455\r\n\r\nSuhyeok  looked up at the tower.\n“Again?” he asked <quietly>.\n\n\nThe end.';
  await visit(1);
  const words = await reader.pasteChapterText(1, pasted);
  const kept = await store.get('chapters', [id, 1]);
  assert.equal(kept.html, '<p>Chapter 455</p><p>Suhyeok looked up at the tower.</p><p>“Again?” he asked &lt;quietly&gt;.</p><p>The end.</p>');
  assert.equal(kept.words, words);
  assert.ok(words >= 10, String(words));
  assert.equal(kept.placeholder, undefined);
  assert.equal(kept.title, 'Chapter 455');
  assert.match(kept.unedited, /Placeholder — this chapter is missing/);
  assert.equal((await store.get('books', id)).words, before + words);
  // Drawn at once, without its button now.
  assert.match(section(1).textContent, /looked up at the tower/);
  assert.equal(button(1), null);
  assert.equal(reader.chapterEdited(1), true);
  // Nothing pasted: nothing changed.
  assert.equal(await reader.pasteChapterText(2, '  \n \n'), null);
  await visit(2);
  assert.ok(button(2));
  await visit(1);
  // Undone: the placeholder again, as it was, with its button.
  assert.equal(await reader.undoChapterEdits(1), true);
  const back = await store.get('chapters', [id, 1]);
  assert.equal(back.placeholder, true);
  assert.equal(back.title, 'Chapter 455 — placeholder (missing)');
  assert.match(back.html, /Placeholder — this chapter is missing/);
  assert.ok(button(1));
  // The blank one, too.
  await visit(3);
  await reader.pasteChapterText(3, '6화 공허로 향하려는 자들. 完\n그는 공허를 향해 걸었다.');
  assert.match(section(3).textContent, /그는 공허를 향해 걸었다/);
  assert.equal(button(3), null);
});

await t('the paste sheet is the edit sheet in a second way: empty, larger, saying what it does', () => {
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /reader\.init\(\{ onChange: paintReader, onPasteChapter: \(index\) => openPasteChapter\(index\) \}\);/);
  assert.match(app, /openPasteChapter = \(index\) => \{\s*editing = \{ paste: true, chapterIndex: index \};[\s\S]*?editSheetAs\('chapter'\);\s*el\('edit-text'\)\.value = '';/);
  assert.match(app, /if \(target\.paste\) \{[\s\S]*?reader\.pasteChapterText\(target\.chapterIndex, text\)/);
  assert.match(app, /'Paste chapter text' : 'Edit paragraph'/);
});

console.log(`${pass} paste-chapter checks passed`);
process.exit(0);
