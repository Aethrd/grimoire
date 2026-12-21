/* A long press in the reader that brought nothing up, sometimes: the
 * selection in a chapter other than the "current" one, a selection ending on
 * an element, and the highlight bar left "in use" by a cancelled touch.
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

await (async () => {
  /* A long press in the book brought nothing up, sometimes.
   *
   * Scrolling, two or three chapters are on the screen at once, and the reader's
   * "current" chapter is the one at the top. The selection was looked for in that
   * one only: a word held anywhere below a chapter's end -- in the next chapter --
   * was in no chapter, and neither the bar to mark it nor the edit came up. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?held`);
  const id = await store.add('books', { title: 'Held', fingerprint: 'held', addedAt: 1, words: 900 });
  for (let i = 0; i < 3; i++) {
    await store.put('chapters', { bookId: id, index: i, title: `Ch ${i}`, words: 300,
      html: Array.from({ length: 8 }, (_, p) => `<p>Chapter ${i} paragraph ${p} has words in it.</p>`).join('') });
  }
  reader.init({ onChange() {} });
  await reader.open(id);
  await reader.setMode('scroll');
  await new Promise((r) => setTimeout(r, 200));
  const section = (i) => document.querySelector(`#page-flow [data-chapter="${i}"]`);
  const choose = (range) => { window.getSelection().removeAllRanges(); window.getSelection().addRange(range); };
  const inChapter = (chapter, paragraph, from, to) => {
    const node = section(chapter).querySelectorAll('p')[paragraph].firstChild;
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    choose(range);
  };

  await t('a word held in the next chapter on the screen: it is selected there, and marked there', async () => {
    assert.ok(section(0) && section(1), 'two chapters on the screen');
    assert.equal(reader.state.chapterIndex, 0);
    inChapter(1, 2, 0, 9);   // "Chapter 1" of its third paragraph
    const found = reader.selectionRange();
    assert.ok(found, 'nothing found for a selection in the chapter below');
    assert.equal(found.chapterIndex, 1);
    assert.equal(found.text, 'Chapter 1');
    const text = section(1).textContent;
    assert.equal(text.slice(found.anchor, found.end), 'Chapter 1');
    await reader.addMark(found, 'highlight', 'yellow', null);
    // Drawn where it was made, at once; the reader still where it was.
    assert.equal(section(1).querySelector('mark.hl')?.textContent, 'Chapter 1');
    assert.equal(reader.state.chapterIndex, 0);
    const stored = (await store.byIndex('marks', 'bookId', id)).find((m) => m.kind === 'highlight');
    assert.equal(stored.chapterIndex, 1);
    // Taken off again: from that chapter.
    await reader.removeMark(stored.id);
    assert.equal(section(1).querySelector('mark.hl'), null);
  });

  await t('a paragraph in the next chapter is edited in that chapter, the reader\u2019s place left alone', async () => {
    inChapter(1, 4, 0, 7);
    const target = reader.paragraphForEdit();
    assert.equal(target?.chapterIndex, 1);
    assert.equal(target.text, 'Chapter 1 paragraph 4 has words in it.');
    const anchor = reader.state.anchor;
    assert.deepEqual(await reader.saveParagraphEdit(target, 'Chapter 1 paragraph 4, edited.'), { changed: true, removed: false });
    assert.match((await store.get('chapters', [id, 1])).html, /paragraph 4, edited\./);
    assert.doesNotMatch((await store.get('chapters', [id, 0])).html, /edited/);
    assert.equal(section(1).querySelectorAll('p')[4].textContent, 'Chapter 1 paragraph 4, edited.');
    assert.equal(reader.state.anchor, anchor);
    assert.equal(await reader.undoChapterEdits(1), true);
    assert.equal(section(1).querySelectorAll('p')[4].textContent, 'Chapter 1 paragraph 4 has words in it.');
  });

  await t('a selection grown to a paragraph\u2019s edge (ending on an element) still counts; one across two chapters does not', async () => {
    const p = section(0).querySelectorAll('p')[1];
    const range = document.createRange();
    range.setStart(p.firstChild, 10);
    range.setEnd(p, p.childNodes.length);
    choose(range);
    const found = reader.selectionRange();
    assert.ok(found, 'a selection ending on the paragraph itself was nowhere');
    assert.equal(section(0).textContent.slice(found.anchor, found.end), p.textContent.slice(10));
    const across = document.createRange();
    across.setStart(section(0).querySelectorAll('p')[7].firstChild, 0);
    across.setEnd(section(1).querySelectorAll('p')[0].firstChild, 5);
    choose(across);
    assert.equal(reader.selectionRange(), null);
    window.getSelection().removeAllRanges();
  });

  await t('the bar "in use" ends however the touch ends -- a cancelled touch too -- and never lasts', () => {
    const app = read('app/src/main/assets/www/js/app.js');
    assert.match(app, /for \(const end of \['pointerup', 'pointercancel', 'touchend', 'touchcancel'\]\) document\.addEventListener\(end, barDone/);
    assert.match(app, /const usingBar = \(\) => usingBarAt && Date\.now\(\) - usingBarAt < 1500;/);
    assert.match(app, /if \(usingBar\(\)\) return;/);
  });
})();

console.log(`\n${pass} assertions passed`);
process.exit(0);
