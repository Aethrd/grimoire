/* The stats page's charts: a month's exact numbers on a tap of its column,
 * and the books' languages as their own text says them -- a pie with a
 * legend, small shares folded into Other. And the reading of a language from
 * text that is rarely one language only. */
import assert from 'node:assert/strict';
import { boot } from './harness.mjs';

const window = await boot();
let pass = 0;
const t = async (name, fn) => { await fn(); console.log(`  ok  ${name}`); pass += 1; };
const www = (name) => new URL(`../app/src/main/assets/www/js/${name}`, import.meta.url).href;
const settle = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
const store = await import(www('store.js'));
const lang = await import(www('langdetect.js'));

const KO = '발렌은 천천히 고개를 들어 루디를 바라보았다. 그녀의 녹색 눈이 흔들렸다. 기사들의 발소리가 점점 커졌다. ';
const EN = 'The knight looked at her and said that the Emperor would not wait for them any longer, and she was afraid. ';
const JA = '彼は静かに部屋を出て行った。そして、空を見上げた。明日もまた来ると約束した。';
const ZH = '他慢慢地抬起头，看着远处的山。我们明天再说吧。天已经黑了，他还没有回来。';
const ES = 'El caballero miró a la reina y dijo que no podía esperar más por ellos en el castillo. ';

await t('a language is the one most of the words are in: a little of another never moves it', async () => {
  // A Korean chapter with English status windows: Korean.
  const korean = lang.languageOfText(`${KO.repeat(6)}[Status Window] Name: Valen Level: 12 HP 120/120 Strength 10 Agility 14 Skill: Swordsmanship (C) `.repeat(2));
  assert.equal(korean.code, 'ko');
  assert.ok(korean.shares.en > 0 && korean.shares.en < 0.45);
  // An English translation keeping Korean names, a term in brackets: English.
  assert.equal(lang.languageOfText(`${EN.repeat(6)}Rudy (루디) bowed. The Great Purge (대숙청) was a month away. `).code, 'en');
  // Japanese, its kanji with it; Chinese, no kana; Korean with Hanja in it.
  assert.equal(lang.languageOfText(JA.repeat(6)).code, 'ja');
  assert.equal(lang.languageOfText(ZH.repeat(6)).code, 'zh');
  assert.equal(lang.languageOfText(`${KO.repeat(5)}皇帝 陛下 大肅清 `).code, 'ko');
  // Latin-script languages by their commonest words.
  assert.equal(lang.languageOfText(ES.repeat(6)).code, 'es');
  assert.equal(lang.languageOfText('Der Ritter sah die Königin an und sagte, dass er nicht mehr auf sie warten könne. '.repeat(6)).code, 'de');
  assert.equal(lang.languageOfText('Le chevalier regarda la reine et dit qu’il ne pouvait pas les attendre dans le château. '.repeat(6)).code, 'fr');
  // Cyrillic: Ukrainian by its own letters.
  assert.equal(lang.languageOfText('Он медленно поднял голову и посмотрел на неё. '.repeat(10)).code, 'ru');
  assert.equal(lang.languageOfText('Він повільно підняв голову і подивився на неї. Їхні очі зустрілися. '.repeat(10)).code, 'uk');
  // Half and half (a parallel text): mixed. Too few words, or none: no language.
  assert.equal(lang.languageOfText(`${KO.repeat(4)}${EN.repeat(3)}`).code, 'mixed');
  assert.equal(lang.languageOfText('Chapter 1').code, null);
  assert.equal(lang.languageOfText('').code, null);
});

await t('the text of a chapter: no markup, readings, scripts or addresses', async () => {
  const html = '<html><head><title>Ch 1</title><style>p{}</style></head><body><p>漢字<ruby>漢<rt>かん</rt></ruby></p>'
    + '<script>var english = "the the the";</script><p>see https://example.com/the-and-of</p></body></html>';
  const text = lang.textOfHtml(html);
  assert.doesNotMatch(text, /かん|english|the-and|Ch 1|p\{\}/);
  assert.match(text, /漢字/);
});

await t('chapters read from across the middle of a book, never its front matter alone', async () => {
  assert.deepEqual(lang.sampleIndexes(0), []);
  assert.deepEqual(lang.sampleIndexes(3), [0, 1, 2]);
  const many = lang.sampleIndexes(300);
  assert.equal(many.length, 6);
  assert.ok(many[0] >= 30 && many.at(-1) < 270, String(many));
  assert.deepEqual(many, [...many].sort((a, b) => a - b));
});

const books = [];
const addBook = async (title, chapters, { words = 1000, pictureBook = false } = {}) => {
  const id = await store.add('books', { title, fingerprint: `t:${title}`, addedAt: books.length + 1, chapters: chapters.length, words, pictureBook, lang: 'en' });
  for (const [index, html] of chapters.entries()) await store.put('chapters', { bookId: id, index, html, title: `Chapter ${index + 1}`, words: 100 });
  const book = await store.get('books', id);
  books.push(book);
  return book;
};
const p = (text) => `<p>${text}</p>`;

await t('a book: read from a few of its chapters -- a Korean novel with an English contents page is Korean; kept until it changes', async () => {
  // The file says "en" and its first chapters are an English title page and contents.
  const chapters = [p('Title page. Translated by somebody. All rights reserved. Table of contents for this book.'.repeat(4)), p('Contents: Chapter one, Chapter two, Chapter three and the rest of them.'.repeat(4))];
  for (let i = 0; i < 28; i += 1) chapters.push(p(KO.repeat(8)));
  const book = await addBook('폭군의 망나니 오빠로 사는 법', chapters);
  assert.equal((await lang.bookLanguage(book)).code, 'ko');
  // Kept: known without reading anything.
  assert.equal(lang.knownLanguage(book)?.code, 'ko');
  // Changed (its words): read again.
  assert.equal(lang.knownLanguage({ ...book, words: book.words + 5000 }), null);
  // A picture book: no language, said so.
  const comic = await addBook('Comic', [p('<img src="1.jpg">'), p('<img src="2.jpg">')], { pictureBook: true });
  assert.deepEqual([(await lang.bookLanguage(comic)).code, (await lang.bookLanguage(comic)).pictures], [null, true]);
});

await t('a book whose chapters are still their file\u2019s XHTML (most EPUBs, until a chapter is shown) is read from that', async () => {
  // The bug: only html was read, and an EPUB's chapters keep source -- 845 books of a real shelf came out "No text".
  const xhtml = (text) => `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter</title></head><body><p>${text}</p></body></html>`;
  const id = await store.add('books', { title: 'From an EPUB', fingerprint: 't:epub', addedAt: 99, chapters: 6, words: 9000, lang: 'en' });
  for (let index = 0; index < 6; index += 1) await store.put('chapters', { bookId: id, index, title: `Ch ${index}`, source: xhtml(KO.repeat(8)), base: 'OEBPS/', words: 1500 });
  const book = await store.get('books', id);
  const read = await lang.bookLanguage(book);
  assert.equal(read.code, 'ko');
  assert.equal(read.pictures, undefined);
  await store.del('books', id);
  for (let index = 0; index < 6; index += 1) await store.del('chapters', [id, index]);
});

await t('read once and kept: a book as the library keeps it (no chapter count on it) is not read again on the next visit', async () => {
  // The bug: the kept result was checked against a chapter count books do not carry, so every visit read every book again.
  const id = await store.add('books', { title: 'As kept', fingerprint: 't:kept', addedAt: 98, words: 4000 });
  for (let index = 0; index < 4; index += 1) await store.put('chapters', { bookId: id, index, title: `Ch ${index}`, html: p(KO.repeat(8)), words: 1000 });
  const book = await store.get('books', id);
  assert.equal(book.chapters, undefined);
  assert.equal((await lang.bookLanguage(book)).code, 'ko');
  assert.equal(lang.knownLanguage(book)?.code, 'ko');
  // Its chapters gone from under it: still known, nothing read.
  for (let index = 0; index < 4; index += 1) await store.del('chapters', [id, index]);
  assert.equal((await lang.bookLanguage(book)).code, 'ko');
  // Changed (words): read again -- and with no chapters now, nothing to read.
  assert.equal((await lang.bookLanguage({ ...book, words: 10 })).code, null);
  await store.del('books', id);
  // Kept as v2 kept it (a chapter count in front): still good, not read again.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const kept = JSON.parse(window.localStorage.getItem('grimoire.contentLanguage.v2'));
  kept.legacy = { sig: '12:500:Old one', result: { code: 'ja', share: 0.9, shares: { ja: 0.9 } } };
  window.localStorage.setItem('grimoire.contentLanguage.v2', JSON.stringify(kept));
  const fresh = await import(`${www('langdetect.js')}?legacy`);
  assert.equal(fresh.knownLanguage({ id: 'legacy', words: 500, title: 'Old one' })?.code, 'ja');
  assert.equal(fresh.knownLanguage({ id: 'legacy', words: 501, title: 'Old one' }), null);
});

// More books for the page: English, Japanese, Chinese, Spanish, and a sliver of others.
await addBook('Knight', Array.from({ length: 8 }, () => p(EN.repeat(6))));
await addBook('Knight 2', Array.from({ length: 8 }, () => p(EN.repeat(6))));
await addBook('Ko 2', Array.from({ length: 8 }, () => p(KO.repeat(6))));
await addBook('Ko 3', Array.from({ length: 8 }, () => p(KO.repeat(6))));
await addBook('Ja', Array.from({ length: 8 }, () => p(JA.repeat(6))));
await addBook('Zh', Array.from({ length: 8 }, () => p(ZH.repeat(6))));
for (let i = 0; i < 24; i += 1) await addBook(`Ko more ${i}`, Array.from({ length: 4 }, () => p(KO.repeat(6))));
await addBook('Es', Array.from({ length: 4 }, () => p(ES.repeat(6))));
await addBook('De', Array.from({ length: 4 }, () => p('Der Ritter sah die Königin an und sagte, dass er nicht mehr auf sie warten könne. '.repeat(6))));
// Reading: a year of it, and this month's.
const now = Date.now();
const month = (back) => { const d = new Date(); d.setDate(15); d.setMonth(d.getMonth() - back); return d.getTime(); };
await store.add('events', { bookId: books[0].id, day: store.dayKey(month(3)), at: month(3), pages: 40, words: 12000, activeMs: 3_600_000, chapters: 4 });
await store.add('events', { bookId: books[2].id, day: store.dayKey(month(3) + 86400000), at: month(3) + 86400000, pages: 10, words: 3000, activeMs: 1_200_000, chapters: 1 });
await store.add('events', { bookId: books[3].id, day: store.dayKey(now), at: now, pages: 5, words: 1500, activeMs: 600_000, chapters: 1 });

const app = await import(www('app.js'));
await settle(600);
const doc = window.document;
doc.querySelector('#tabbar [data-go="stats"]').click();
await settle(400);
const body = doc.getElementById('stats-body');
// A legend row as it reads: name, then what Other holds, its share, its books.
const legendRows = () => [...body.querySelectorAll('.lang-legend .lang-row')].map((row) => [
  row.querySelector('.lang-name').firstChild.textContent, row.querySelector('.lang-name small')?.textContent,
  row.querySelector('b').textContent, row.querySelector('.lang-count').textContent,
].filter(Boolean).join(' '));

await t('a month\'s column, tapped: its exact words, pages, time, chapters, books and days; again or elsewhere, closed', async () => {
  const columns = body.querySelectorAll('.spark .spark-col');
  assert.equal(columns.length, 12);
  assert.equal(body.querySelectorAll('.spark-labels span').length, 12);
  const tip = body.querySelector('.spark-tip');
  assert.ok(tip.hidden);
  columns[8].click();   // three months back
  assert.ok(!tip.hidden);
  assert.ok(columns[8].classList.contains('picked'));
  assert.match(tip.textContent, /15,000 words · 91% of the year/);
  assert.match(tip.textContent, /50 pages · 1 h 20 min/);
  assert.match(tip.textContent, /5 chapters · 2 books · 2 days read/);
  // Another column: moved to it. A month with nothing: said so.
  columns[5].click();
  assert.ok(!columns[8].classList.contains('picked'));
  assert.match(tip.textContent, /Nothing read/);
  columns[5].click();
  assert.ok(tip.hidden);
  columns[11].click();
  assert.match(tip.textContent, /1,500 words/);
  doc.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  assert.ok(tip.hidden);
});

await t('languages: a pie with nothing on it, and a legend of each language, its share and its books; slivers folded into Other', async () => {
  // Read in the background, a book at a time.
  for (let i = 0; i < 60 && body.querySelector('.lang-status:not([hidden])'); i += 1) await settle(100);
  const rows = legendRows();
  const total = books.length;
  assert.equal(total, 34);
  // 27 Korean, 2 English; Japanese, Chinese, Spanish, German and one with no text each under 3%.
  assert.deepEqual(rows.map((r) => r.split(' ')[0]), ['Korean', 'English', 'Other']);
  assert.match(rows[0], /Korean 79% 27 books/);
  assert.match(rows[1], /English 6% 2 books/);
  assert.match(rows[2], /^Other /);
  assert.match(rows[2], /15% 5 books/);
  for (const name of ['Chinese 1', 'German 1', 'Japanese 1', 'Spanish 1', 'No text (pictures) 1']) assert.ok(rows[2].includes(name), `${name} in ${rows[2]}`);
  // On the pie: slices only, no words.
  const pie = body.querySelector('.lang-pie');
  assert.equal(pie.querySelectorAll('.lang-slice').length, 3);
  assert.equal(pie.querySelectorAll('text').length, 0);
  // Not a thing to tap: no tip, nothing picked.
  body.querySelector('.lang-slice').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(body.querySelector('.lang-block .heat-tip'), null);
  // The Totals say the same languages: the text's, not the files' ("en" on every one of them).
  assert.match(body.querySelector('.fact-languages').textContent, /^6Languages — Chinese, English, German, Japanese, Korean, Spanish$/);
});

await t('a language of its own when it is the only small one: never an "Other" of one', async () => {
  const panels = await import(www('panels.js'));
  assert.equal(typeof panels.openStats, 'function');
  // Four of the five small ones binned: the one left keeps its name, not an Other of one.
  for (const book of books.filter((b) => ['Ja', 'Zh', 'Es', 'De', 'Comic'].includes(b.title)).slice(1)) await store.put('books', { ...book, binnedAt: Date.now() });
  await panels.openStats();
  await settle(300);
  const rows = legendRows();
  assert.equal(rows.length, 3);
  assert.ok(!rows.some((r) => r.startsWith('Other')), rows.join(' | '));
});

void app;
console.log(`\n${pass} stats-chart checks passed`);
process.exit(0);
