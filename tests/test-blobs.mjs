import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { boot } from './harness.mjs';

const window = await boot();

/* A blob: URL is scoped to the document that created it. Persist one and it
 * resolves fine for the rest of the session and never again — which is why
 * covers came back blank after the app was closed and reopened while the text
 * was still there.
 *
 * These tests make that failure mode impossible to reintroduce quietly: they
 * count URL creation and assert that what reaches storage is Blob data. */

let created = 0;
let revoked = 0;
window.URL.createObjectURL = globalThis.URL.createObjectURL = () => `blob:stub/${++created}`;
window.URL.revokeObjectURL = globalThis.URL.revokeObjectURL = () => { revoked++; };
globalThis.Image = class {
  set src(v) { this.naturalWidth = 600; this.naturalHeight = 900;
    setTimeout(() => this.onload && this.onload(), 0); }
};

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
const blobs = await import(new URL('../app/src/main/assets/www/js/blobs.js', import.meta.url).href);

let pass = 0;
const t = async (name, fn) => { await fn(); console.log('  ok  ' + name); pass++; };

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64');

async function epubWithCover() {
  const zip = new JSZip();
  zip.file('META-INF/container.xml', `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="c.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  zip.file('c.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Pictured</dc:title></metadata>
<manifest>
<item id="c1" href="a.xhtml" media-type="application/xhtml+xml"/>
<item id="img" href="cover.png" media-type="image/png" properties="cover-image"/>
</manifest><spine><itemref idref="c1"/></spine></package>`);
  zip.file('a.xhtml', `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body>
<h1>Pictured</h1><p>Text.</p><img src="cover.png" alt="plate"/></body></html>`);
  zip.file('cover.png', PNG);
  return new File([await zip.generateAsync({ type: 'nodebuffer' })], 'pictured.epub');
}

console.log('what reaches storage');

const parsed = await parse.parse(await epubWithCover());

await t('the cover is stored as a Blob, not a URL', () => {
  assert.ok(parsed.coverBlob, 'no cover extracted');
  assert.equal(typeof parsed.coverBlob, 'object');
  assert.ok(!('cover' in parsed), 'a cover URL field is back');
  assert.ok(typeof parsed.coverBlob !== 'string',
    'the cover is a string — almost certainly a blob: URL that will not survive a restart');
});

await t('images are stored as Blobs, keyed by href', () => {
  assert.equal(parsed.images.length, 1);
  const image = parsed.images[0];
  assert.ok(image.blob, 'image has no blob');
  assert.equal(image.url, undefined, 'an image URL field is back');
  assert.equal(image.href, 'cover.png');
});

await t('chapter HTML references an href, never a blob URL', () => {
  const html = parse.chapterHtml(parsed.chapters[0]);
  assert.ok(!/blob:/.test(html), 'a blob: URL was baked into the chapter markup');
  assert.match(html, /data-img="cover\.png"/);
  assert.ok(!/<img[^>]*\ssrc=/.test(html), 'chapter markup carries a src that will dangle');
});

await t('dimensions are deferred, not measured at import', () => {
  // Measuring means decoding, and decoding a whole library's artwork at
  // import is minutes of work for numbers only the image reel reads.
  assert.equal(parsed.images[0].width, 0);
  assert.equal(parsed.images[0].height, 0);
  const screens = read('app/src/main/assets/www/js/screens.js');
  assert.match(screens, /images\.filter\(\(i\) => i\.blob && !i\.width\)/,
    'the reel does not fill them in either');
  assert.match(screens, /store\.putAll\('images', unmeasured\)/,
    'measured sizes are not written back, so it re-measures every time');
});

console.log('URL lifetime');

await t('parsing mints no object URLs at all', () => {
  // Stronger than balancing them: the parsers now deal only in blobs, so
  // there is nothing to leak and nothing that can be persisted by mistake.
  assert.equal(created, 0, `parsing created ${created} object URL(s)`);
  assert.equal(created, revoked);
});

await t('the pool releases everything it handed out', () => {
  const before = revoked;
  const p = blobs.pool();
  p.url(new Blob(['a']));
  p.url(new Blob(['b']));
  assert.equal(p.size, 2);
  p.release();
  assert.equal(p.size, 0);
  assert.equal(revoked - before, 2);
});

await t('the pool ignores a missing blob rather than minting a dead URL', () => {
  const p = blobs.pool();
  assert.equal(p.url(null), null);
  assert.equal(p.url(undefined), null);
  assert.equal(p.size, 0);
});

console.log('no persisted URLs anywhere');

await t('no module writes a blob: URL into storage', () => {
  // The parsers hand back blobs; only the render layer makes URLs, and only
  // through the pool, which can release them.
  const parseSrc = read('app/src/main/assets/www/js/parse.js');
  assert.ok(!/createObjectURL/.test(parseSrc),
    'parse.js mints object URLs again — those cannot be persisted');

  for (const file of ['library.js', 'reader.js', 'screens.js']) {
    const src = read(`app/src/main/assets/www/js/${file}`);
    assert.ok(!/createObjectURL/.test(src),
      `${file} mints object URLs directly; use pool() so they can be released`);
  }
});

await t('every rendered chapter releases its URLs when dropped', () => {
  const src = read('app/src/main/assets/www/js/reader.js');
  // Endless scroll drops chapters off the far end; without a per-chapter
  // release those URLs accumulate for as long as the app is open.
  assert.match(src, /releaseSection/);
  assert.match(src, /sectionPools/);
  const trim = src.slice(src.indexOf('function trimWindow'));
  assert.equal((trim.slice(0, trim.indexOf('\n}\n')).match(/releaseSection/g) || []).length, 2,
    'both trim directions must release');
});

await t('the schema migrates rather than leaving dead references', () => {
  const src = read('app/src/main/assets/www/js/store.js');
  assert.match(src, /DB_VERSION = \d+/);
  assert.match(src, /oldVersion === 1/);
  assert.match(src, /imagesLost/);
});

console.log('cover images');

await t('the picker offers every image type, by MIME and by extension', () => {
  // SAF hands plenty of files over as octet-stream, so the extensions matter
  // as much as the types.
  assert.match(blobs.COVER_ACCEPT, /image\/\*/);
  for (const type of ['image/webp', 'image/avif', 'image/heic', 'image/svg\\+xml']) {
    assert.ok(new RegExp(type).test(blobs.COVER_ACCEPT), `${type} is not offered`);
  }
  for (const ext of ['.avif', '.heic', '.tiff', '.apng', '.jfif']) {
    assert.ok(blobs.COVER_ACCEPT.includes(ext), `${ext} is not offered`);
  }
});

await t('an image that cannot be decoded is refused, not stored blank', async () => {
  // Being offered by the picker is not the same as being drawable: a HEIC off
  // a phone camera renders as nothing.
  const before = globalThis.Image;
  globalThis.Image = class { set src(v) { setTimeout(() => this.onerror && this.onerror(), 0); } };
  const previousBitmap = globalThis.createImageBitmap;
  globalThis.createImageBitmap = undefined;
  await assert.rejects(
    blobs.normaliseCover(new File([new Uint8Array([1])], 'x.heic', { type: 'image/heic' })),
    (e) => /could not be read/.test(e.message) && /JPEG/.test(e.message));
  globalThis.Image = before;
  globalThis.createImageBitmap = previousBitmap;
});

await t('a decodable image is kept even where it cannot be re-encoded', async () => {
  // jsdom has no canvas. The image decoded, so it will display; keeping it is
  // better than refusing it.
  const before = globalThis.Image;
  globalThis.Image = class { set src(v) { this.naturalWidth = 60; this.naturalHeight = 90;
    setTimeout(() => this.onload && this.onload(), 0); } };
  const previousBitmap = globalThis.createImageBitmap;
  globalThis.createImageBitmap = undefined;
  const file = new File([new Uint8Array([1, 2, 3])], 'c.webp', { type: 'image/webp' });
  assert.equal(await blobs.normaliseCover(file), file);
  globalThis.Image = before;
  globalThis.createImageBitmap = previousBitmap;
});

await t('the background picker goes through the same check', () => {
  const panels = fs.readFileSync(
    new URL('../app/src/main/assets/www/js/panels.js', import.meta.url), 'utf8');
  assert.match(panels, /blobs\.COVER_ACCEPT/);
  assert.match(panels, /blobs\.normaliseCover/);
});

await t('a keyed cache reuses a URL until the data changes', async () => {
  // A pool is for things rebuilt wholesale; this is for things redrawn often
  // from the same data. Re-minting a shelf's covers on every render made the
  // browser decode every image again, and until they landed each tile was an
  // empty placeholder.
  const before = created;
  const cache = blobs.urlCache();
  const first = new Blob(['a']);

  const url = cache.url(7, first, 100);
  assert.equal(cache.url(7, new Blob(['a']), 100), url, 'a redraw minted a new URL');
  assert.equal(created - before, 1);

  // A different signature is a different picture.
  const changed = cache.url(7, new Blob(['bb']), 200);
  assert.notEqual(changed, url);

  // And keys that have gone are released.
  const releasedBefore = revoked;
  cache.forget(new Set([7]));
  assert.equal(revoked - releasedBefore, 0);
  cache.forget(new Set());
  assert.equal(revoked - releasedBefore, 1);
  assert.equal(cache.size, 0);
});

console.log('backup');

await t('a backup carries everything except the books', async () => {
  // The text and pictures are gigabytes and already exist as the files they
  // came from. What cannot be re-created is what you did afterwards.
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const a = await store.add('books', { title: 'A', fingerprint: 'a:1', addedAt: 1, folder: 'Fic', status: 'onHold' });
  const b = await store.add('books', { title: 'B', fingerprint: 'b:2', addedAt: 2 });
  for (const id of [a, b]) {
    const book = await store.get('books', id);
    book.bundleId = a;
    await store.put('books', book);
  }
  await store.put('chapters', { bookId: a, index: 0, title: 'One', html: '<p>secret</p>', words: 1 });
  await store.put('positions', { bookId: a, chapterIndex: 12, anchor: 340, percent: 0.4 });
  await store.add('marks', { bookId: a, kind: 'bookmark', chapterIndex: 12, anchor: 340 });

  const backup = await store.exportBackup();
  assert.equal(backup.format, 'grimoire-backup');
  // Its own two, not every book an earlier test left on the shelf.
  const mine = backup.books.filter((x) => ['a:1', 'b:2'].includes(x.fingerprint));
  assert.equal(mine.length, 2);
  assert.ok(!JSON.stringify(backup).includes('secret'), 'chapter text is in the backup');
  // Bundles are ids, which do not survive a re-import; the leader is recorded
  // by fingerprint instead.
  assert.equal(backup.books.find((x) => x.fingerprint === 'b:2').bundleLeader, 'a:1');
});

await t('a chapter sent to the end, its placeholder further back: put in its place, in a queued list and in a built book', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const web = await import(new URL('../app/src/main/assets/www/js/web.js', import.meta.url).href);
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  // A queued list: the placeholder at 249, the real 249 at the end. Only that moves.
  const real = (n) => ({ url: `https://dreamy-translations.com/novel/hhh/chapter/${n}`, text: n === 249 ? "Ch. 249 Heungbu's Wife (3) [Please read Author's Note]88" : `Ch. ${n} Title ${n}` });
  const kept = [...Array.from({ length: 249 }, (_, n) => real(n)), web.placeholderLink(249), ...Array.from({ length: 83 }, (_, n) => real(250 + n)), real(249)];
  const settled = web.settlePlaceholders(kept);
  assert.equal(settled.length, 333);
  assert.equal(settled[249].url, real(249).url);
  assert.ok(!settled.some(web.isPlaceholder));
  assert.deepEqual(settled.map((l) => l.url), Array.from({ length: 333 }, (_, n) => real(n).url));
  // Nothing to settle: the same list back.
  const plain = Array.from({ length: 5 }, (_, n) => real(n));
  assert.equal(web.settlePlaceholders(plain), plain);

  // A built book: chapters 0-5 with 3 a placeholder, the real 3 at the end (6).
  const bookId = await store.add('books', { title: 'HHH', chapters: 7, words: 600, webSources: ['https://dreamy-translations.com/novel/hhh'], addedAt: Date.now() });
  const placeholder = web.placeholderChapter(web.placeholderLink(3), 3).chapter;
  for (let i = 0; i < 7; i += 1) {
    const chapter = i === 3 ? { title: placeholder.title, html: placeholder.html, words: 0 }
      : i === 6 ? { title: "Ch. 3 Heungbu's Wife [Please read Author's Note]", html: '<p>the real three</p>', words: 100 }
      : { title: `Ch. ${i} Title`, html: `<p>chapter ${i}</p>`, words: 100 };
    await store.put('chapters', { bookId, index: i, ...chapter });
  }
  const onReal = await store.addMark({ bookId, chapterIndex: 6, start: 0, end: 4, kind: 'highlight' });
  const onFour = await store.addMark({ bookId, chapterIndex: 4, start: 0, end: 4, kind: 'highlight' });
  const onHole = await store.addMark({ bookId, chapterIndex: 3, start: 0, end: 4, kind: 'highlight' });
  await store.put('positions', { bookId, chapterIndex: 6, anchor: 12, page: 2 });
  assert.equal(await build.settleMisplaced(bookId), 1);
  const after = (await store.byIndex('chapters', 'bookId', bookId)).sort((a, b) => a.index - b.index);
  assert.deepEqual(after.map((c) => c.index), [0, 1, 2, 3, 4, 5]);
  assert.equal(after[3].html, '<p>the real three</p>');
  assert.ok(!after.some((c) => /placeholder/.test(c.title)));
  // Its marks went with it; one in the placeholder's text is gone with that text; where the reader was, followed.
  const marks = await store.byIndex('marks', 'bookId', bookId);
  const markAt = (id) => marks.find((m) => m.id === id)?.chapterIndex;
  assert.equal(markAt(onReal), 3);
  assert.equal(markAt(onFour), 4);
  assert.equal(markAt(onHole), undefined);
  assert.deepEqual(await store.get('positions', bookId), { bookId, chapterIndex: 3, anchor: 12, page: 2 });
  assert.equal((await store.get('books', bookId)).chapters, 6);
  // Again: nothing more to do.
  assert.equal(await build.settleMisplaced(bookId), 0);
});

await t('a Syosetu PDF made into an EPUB, rebuilt: a chapter an episode, cleaned up, checked -- as syosetu_pdf2epub.py does', async () => {
  const syosetu = await import(new URL('../app/src/main/assets/www/js/syosetu.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  // As Syosetu's PDF comes out as an EPUB: its pages one run, numbered, set vertically.
  const pages = [
    ['テスト小説', '︻Ｎコード︼', 'Ｎ１２３４ＡＢ', '︻作者名︼', '山田太郎', '︻あらすじ︼', 'これはテストのあらすじです︒', '注意事項 このＰＤＦは'],
    ['第一部', '始まりの朝', '朝が来た︒ 彼は目を覚ました︒ ﹁おはよう︒﹂ と母が言った︒', 'そして彼は学校へ向かって歩き'],
    ['出した︒ 空は青かった︒', '＜ｉ12345｜6789＞', '絵の後の文︒', '始まりの朝（後書き） 読んでくれてありがとう︒'],
    ['二日目（前書き） 今回は短いです︒', '二日目', '二日目の話︵前編︶だ︒ ﹁行くぞ！﹂ ﹁うん︕﹂', 'ーーと言った︒'],
    ['最後の話', 'これで終わり︒', 'テスト小説', '発行 https://ncode.syosetu.com/n1234ab/'],
  ];
  const paras = pages.flatMap((page, i) => [...page, String(i + 1)]);
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('OEBPS/content.opf', '<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:test:1</dc:identifier><dc:title>テスト小説</dc:title></metadata><manifest><item id="p1" href="text.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p1"/></spine></package>');
  zip.file('OEBPS/text.xhtml', `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>${paras.map((p) => `<p>${p}</p>`).join('')}</body></html>`);
  const input = new File([await zip.generateAsync({ type: 'uint8array' })], 'in.epub', { type: 'application/epub+zip' });
  const toc = '# 第一部\n始まりの朝\n2015/03/24 00:00\n二日目\n最後の話\n';
  const made = await syosetu.rebuild(input, { askTitles: async () => toc });
  assert.deepEqual({ title: made.title, author: made.author, chapters: made.chapters, missing: made.missing, illustrations: made.illustrations, notes: made.notes, joined: made.joined },
    { title: 'テスト小説', author: '山田太郎', chapters: 3, missing: [], illustrations: 1, notes: 2, joined: 3 });
  const bytesOf = (blob) => new Promise((resolve) => { const reader = new window.FileReader(); reader.onload = () => resolve(reader.result); reader.readAsArrayBuffer(blob); });
  const out = await JSZip.loadAsync(await bytesOf(made.file));
  const page = async (n) => out.file(`OEBPS/text/${n}`).async('string');
  // The same pages syosetu_pdf2epub.py writes for it (checked against the script itself).
  const one = await page('ep0001.xhtml');
  assert.match(one, /<p class="chapter-number"><span class="chapter-arc">第一部<\/span> 第1話<\/p><h1 class="chapter-title">始まりの朝<\/h1>/);
  // The checker finds nothing to put right in it: the arc's name sits in the number's line, not before it.
  const checker = await import(new URL('../app/src/main/assets/www/js/check.js', import.meta.url).href);
  assert.deepEqual(checker.textLines(one).slice(0, 2), ['第一部 第1話', '始まりの朝']);
  assert.match(one, /<p class="gap">朝が来た。<\/p>\n<p>彼は目を覚ました。<\/p>\n<p>「おはよう。」<\/p>\n<p>と母が言った。<\/p>/);
  assert.match(one, /<p class="gap">そして彼は学校へ向かって歩き出した。<\/p>\n<p>空は青かった。<\/p>/, 'a sentence cut by a page break not joined back');
  assert.match(one, /<p class="illust">［挿絵］<\/p>/);
  assert.match(one, /<aside class="note"><p class="note-label">後書き<\/p>\n<p class="gap">読んでくれてありがとう。<\/p>/);
  const two = await page('ep0002.xhtml');
  assert.match(two, /<aside class="note"><p class="note-label">前書き<\/p>\n<p class="gap">今回は短いです。<\/p>/);
  assert.match(two, /<p class="gap">二日目の話（前編）だ。<\/p>\n<p>「行くぞ！」<\/p>\n<p>「うん！」ーーと言った。<\/p>/);
  const three = await page('ep0003.xhtml');
  assert.ok(!/発行|syosetu\.com/.test(three), 'the closing 発行 line kept');
  assert.match(await page('intro.xhtml'), /これはテストのあらすじです。/);
  assert.match(await out.file('OEBPS/content.opf').async('string'), /<dc:creator>山田太郎<\/dc:creator>\n<dc:language>ja<\/dc:language>/);
  assert.equal(out.file('OEBPS/'), null, 'folder entries in the zip');
  // An episode the PDF lacks: said, the rest still made.
  const short = await syosetu.rebuild(input, { askTitles: async () => `${toc}番外編\n` });
  assert.deepEqual(short.missing, ['第4話 番外編']);
  // Not such a PDF: left as it came, saying why.
  const plain = new File([fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url))], 'salt.epub');
  await assert.rejects(syosetu.rebuild(plain, { askTitles: async () => null }), (error) => error instanceof syosetu.NotSyosetu);
  // The site's contents page, new layout: arcs and episodes in order, its "read from the start" link not an episode.
  const listed = syosetu.parseTocHtml('<div class="p-eplist__chapter-title">第一部</div><a href="/n1234ab/1/" class="p-eplist__subtitle">始まりの朝</a>'
    + '<a href="/n1234ab/1/">1話目から読む</a><a href="/n1234ab/2/" class="p-eplist__subtitle">二日目</a>', 'n1234ab');
  assert.deepEqual(listed, [{ kind: 'arc', text: '第一部', no: null }, { kind: 'ep', text: '始まりの朝', no: 1 }, { kind: 'ep', text: '二日目', no: 2 }]);
  // In Build: pressed for such a novel; its EPUBs rebuilt before they go in, as any file.
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /if \(syosetuOn\) files = await rebuildSyosetu\(files\);/);
  assert.match(app, /el\('build-syosetu'\)\.onclick = \(\) => \{ syosetuOn = !syosetuOn; paintSyosetu\(\); \};/);
});

await t('the check, told by a finished book (101번째 용사가 되었다): what is so by design said once, never doubted -- and what is wrong still caught', async () => {
  /* Its report was 9 problems and 41 to look at, every one a false alarm:
   * an interlude series "missing" its earlier parts each time it came
   * round, its short entries "cut", the section pages "EMPTY", fan art and
   * illustration posts "very short", a notice on paid platforms a "locked
   * page", "26화 이후의 시점입니다!" a heading, ":D" an unfinished sentence,
   * a game's messages "duplicated", "선작" told of in a story "site text".
   * And it missed the one real fault, in the book as downloaded: the
   * author's posts before the prologue. */
  const check = await import(new URL('../app/src/main/assets/www/js/check.js', import.meta.url).href);
  const prose = (n, k = 12) => Array.from({ length: k }, (_, j) => `그는 ${n}번째 날의 ${j + 1}번째 일을 천천히 끝냈다. 하늘은 맑고 바람은 조용했다. 그리고 다시 길을 나섰다.`);
  const ch = (title, lines) => ({ file: `${title}.xhtml`, title, lines: [title, ...lines], imgs: 0 });
  const run = (chapters) => {
    const res = check.analyse({ meta: { title: '용사', creator: '작가', language: 'ko' }, chapters, toc: chapters.map((c) => [c.file, c.title]), names: new Set(chapters.map((c) => c.file)), missingImgs: [], coverDupes: [] });
    const said = (sev, rx) => res.items.some((x) => x.sev === sev && rx.test(`${x.where} ${x.msg} ${x.excerpt.join(' ')}`));
    return { res, said, text: check.reportText(res) };
  };
  const finished = [
    ch('본편', []),
    ch('프롤로그', prose(0)),
    ch('거래 (1)', prose(1)), ch('외부의 기록 (1)', ['제목: 뉴비 신기한 npc 봤음.', '작성자: ㅇㅇ', '<내용> 공략대로 했는데 이상한 애가 있음.']),
    ch('거래 (2)', prose(2)), ch('유서라 (1)', prose(3)), ch('외부의 기록 (2)', ['방송일자: 2021.07.09', '[비에 젖어 체온이 떨어졌습니다.]', '- ? -']),
    ch('유서라 (2)', [...prose(4), '[레조넌스의 공명으로 화살 3발이 공명합니다.]', '[레조넌스의 공명으로 화살 3발이 공명합니다.]', '[레조넌스의 공명으로 화살 3발이 공명합니다.]', '그는 숨을 골랐다.', '[레조넌스의 공명으로 화살 3발이 공명합니다.]', '[레조넌스의 공명으로 화살 3발이 공명합니다.]', '[레조넌스의 공명으로 화살 3발이 공명합니다.]']),
    ch('검술', prose(5)), ch('외부의 기록 (3)', ['제목: 이거 왜 이럼?', '<내용> 나 기억 나냐?', '작성자: ㅇㅇ']),
    ch('결전', [...prose(6), '선작 5천을 찍었다던가요?']),
    ch('외전 · 작가 공지 · 일러스트', []),
    ch('와이스 씨의 여관일기 (완)', ['26화 이후의 시점입니다!', ...prose(7)]),
    ch('단체 일러스트', ['이번에도 물뱀 작가님께서 수고해주셨습니다!']),
    ch('101용사콘이 출시되었습니다!', ['독자님들을 위해 준비한 알찬 구성!', '많이 사랑해주세용! :D']),
    ch('신작 공지', ['안녕하세요. 완결 이후 오랜만이네요.', '저는 편결(편당결제) 플랫폼을 경험해보고자 다녀왔습니다.', '그렇지만 결국 돌아왔습니다.']),
  ];
  const ok = run(finished);
  assert.equal(ok.res.items.filter((x) => x.sev === '✗').length, 0, ok.text);
  assert.ok(!ok.said('?', /starts at part|earlier part missing/), ok.text);
  assert.ok(!ok.said('?', /very short|short:/), ok.text);
  assert.ok(!ok.said('?', /ends without finishing/), ok.text);
  assert.ok(!ok.said('?', /lines repeated|site\/translator/), ok.text);
  assert.ok(ok.said('·', /"외부의 기록": 3 short entries between the chapters .* short by design/), ok.text);
  assert.ok(ok.said('·', /#1 본편 section heading page/), ok.text);
  assert.ok(ok.said('·', /단체 일러스트 author's post/), ok.text);
  assert.ok(ok.said('·', /신작 공지 author notice/), ok.text);
  assert.ok(ok.said('·', /3 system messages repeated/), ok.text);

  // As downloaded: the posts and the afterword before the prologue -- the one real fault.
  const downloaded = run([ch('일러스트 모음', ['앨런의 유년기 모습입니다!']), ch('본편 완결 후기 + 앞으로의 계획', prose(9, 3)), ch('신작 공지', ['안녕하세요.']), ...finished.slice(0, 12)]);
  assert.ok(downloaded.said('✗', /#1–#3 3 author notices \/ posts before the story begins — .*an afterword among them \(spoilers\)/), downloaded.text);
  // An afterword with the story going on after it.
  const middle = run([ch('프롤로그', prose(0)), ch('1화', prose(1)), ch('완결 후기', prose(2, 3)), ch('2화', prose(2)), ch('3화', prose(3)), ch('4화', prose(4))]);
  assert.ok(middle.said('?', /완결 후기 an afterword with 3 story chapters after it/), middle.text);

  // And what is wrong is still said.
  const wrong = run([
    ch('프롤로그', prose(0)),
    ch('거래 (1)', prose(1)), ch('외부의 기록 (1)', ['짧은 기록이다.', '작성자: ㅇㅇ']),
    ch('거래 (2)', prose(2)), ch('외부의 기록 (3)', ['짧은 기록이다.', '작성자: ㅇㅇ']),     // (2) of the series never came
    ch('여정', prose(11)), ch('귀환', prose(12)), ch('재회', prose(13)), ch('출발', prose(14)),
    ch('검술 (1)', ['그는 칼을 들었다.']), ch('검술 (2)', ['그는 칼을 내렸다.']), ch('검술 (3)', ['그는 웃었다.']),   // an arc cut short, one after another
    ch('9화', ['로그인 후 이용 가능합니다. 유료 회차입니다.']),                               // locked
    ch('결계', [...prose(5), '27화 결계의 바깥', ...prose(6)]),                             // a heading inside
    ch('시련', [...prose(7).slice(0, 11), '그리고 그는 문을 열고,']),                       // cut on a comma
    ch('성유물', [...prose(8), '선작과 추천 부탁드립니다!']),                                // a request: site text
  ]);
  assert.ok(wrong.said('✗', /외부의 기록 \(3\) part \(3\) comes after \(1\) of the same series — part 2 missing/), wrong.text);
  assert.ok(wrong.said('✗', /검술 \(1\) very short/), wrong.text);
  assert.ok(wrong.said('✗', /9화 looks like a placeholder \/ locked page/), wrong.text);
  assert.ok(wrong.said('✗', /결계 chapter heading in the middle of the chapter/), wrong.text);
  assert.ok(wrong.said('?', /시련 ends without finishing the sentence/), wrong.text);
  assert.ok(wrong.said('?', /성유물 site\/translator text\?/), wrong.text);
  assert.ok(!wrong.said('·', /short by design/), 'a series that skipped a part was called short by design');
});

await t('the check, told by a book downloaded with the site\'s page (My Wife Is an Elf): the page said once, the story\'s ends read past it, a chapter told twice caught', async () => {
  /* Its report: 165 chapters "ending without finishing" on "Speed1×" -- the
   * reading page's player, ratings and "You may also like", taken with every
   * chapter -- one "split in the wrong place" from "...Ah.", "Rene hurried to
   * support me" called site text; and the one real fault in it missed: #51
   * and #52 the same as #49 and #50, in another translation. */
  const check = await import(new URL('../app/src/main/assets/www/js/check.js', import.meta.url).href);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const vocab = Array.from({ length: 600 }, (_, k) => `w${k.toString(36)}${'aeiou'[k % 5]}`);
  const sentence = () => {
    const n = 9 + Math.floor(rnd() * 8);
    const w = Array.from({ length: n }, () => vocab[Math.floor(rnd() * vocab.length)]);
    return `${w[0][0].toUpperCase()}${w.join(' ').slice(1)}.`;
  };
  const prose = () => Array.from({ length: 40 }, sentence);
  // The same telling, other words: every fourth word another.
  const retold = (lines) => lines.map((l) => l.split(' ').map((w, k) => (k % 4 === 1 ? vocab[(vocab.indexOf(w.replace('.', '')) + 301) % 600] + (w.endsWith('.') ? '.' : '') : w)).join(' '));
  const page = (k) => ['You may also like', 'A Farmer and a Goblin Village', 'Comedy', 'Rewriting the Ending', 'Drama',
    'What did you think of this chapter?', `${k % 7} reactions`, 'Rate this chapter', '1 out of 5 stars', '5 out of 5 stars',
    'Reading width', 'Focused', 'Wide', 'Auto-Scroll', 'Speed', '240 wpm', 'Tap to turn pages', 'Pitch1', 'Vol100', 'Speed1×'];
  const told = [];
  for (let k = 0; k < 20; k += 1) told.push(prose());
  told[13] = retold(told[11]);          // #14 tells #12 again
  told[6][0] = 'Rene hurried to support me, her eyes wide with alarm.';
  told[8].push('"...Ah."');
  told[9][0] = '...Ah.';
  const chapters = told.map((lines, k) => ({
    file: `c${k + 1}.xhtml`, title: `Chapter ${k + 1}${k >= 17 ? ` ${20 - k}d ago` : ''}`, imgs: 0,
    lines: [`Chapter ${k + 1}`, ...lines, ...page(k)],
  }));
  const run = (list, meta = { title: 'My Wife Is an Elf', creator: '', language: '' }) => {
    const res = check.analyse({ meta, chapters: list, toc: list.map((c) => [c.file, c.title]), names: new Set(list.map((c) => c.file)), missingImgs: [], coverDupes: [] });
    const said = (sev, rx) => res.items.some((x) => x.sev === sev && rx.test(`${x.where} ${x.msg} ${x.excerpt.join(' ')}`));
    return { res, said, text: check.reportText(res) };
  };
  const r = run(chapters);
  assert.ok(r.said('✗', /the site's page after the story in 20 chapters \(about 20 lines each\)/), r.text);
  assert.ok(!r.said('?', /ends without finishing|same line at the start\/end/), r.text);
  assert.ok(!r.said('✗', /split in the wrong place/), r.text);
  assert.ok(!r.said('?', /site\/translator text/), r.text);
  assert.ok(r.said('✗', /#14 Chapter 14 tells the same as #12 Chapter 12, in other words/), r.text);
  assert.equal(r.res.items.filter((x) => /tells the same/.test(x.msg)).length, 1, r.text);
  assert.ok(r.said('?', /3 chapter names end with the site's time stamp \("3d ago"\)/), r.text);
  assert.ok(r.said('?', /no language tag; the text is English/), r.text);

  // The page put in the middle as well, where a chapter's two pages were joined.
  const joined = chapters.map((c, k) => (k < 10 ? c : { ...c, lines: [...c.lines.slice(0, 21), ...page(k), ...c.lines.slice(21)] }));
  const j = run(joined);
  assert.ok(j.said('✗', /the site's page text inside 10 chapters as well, in the middle of the story/), j.text);
  assert.ok(!j.said('?', /ends without finishing|very short|short:/), j.text);

  // A book with none of it: nothing of it said.
  const clean = run(told.map((lines, k) => ({ file: `c${k + 1}.xhtml`, title: `Chapter ${k + 1}`, imgs: 0, lines: [`Chapter ${k + 1}`, ...lines] })).filter((c, k) => k !== 13),
    { title: 'Clean', creator: 'x', language: 'en' });
  assert.ok(!clean.said('✗', /site's page|tells the same/), clean.text);
  assert.ok(!clean.said('?', /time stamp|language tag/), clean.text);
  // A story's "support me" is the story's; a site's ask is still the site's.
  assert.ok(!check.analyse({ meta: { title: 'x', creator: 'x', language: 'en' }, chapters: [{ file: 'a', title: 'Chapter 1', imgs: 0, lines: ['Chapter 1', 'She came to support me.'] }], toc: [], names: new Set(['a']) }).items.some((x) => /site\/translator/.test(x.msg)));
  assert.ok(check.analyse({ meta: { title: 'x', creator: 'x', language: 'en' }, chapters: [{ file: 'a', title: 'Chapter 1', imgs: 0, lines: ['Chapter 1', 'It rained.', 'Support me on Patreon for early chapters!'] }], toc: [], names: new Set(['a']) }).items.some((x) => /site\/translator/.test(x.msg)));
});

await t('the check, told by a book with named chapters (I Pulled Excalibur): its arcs, renamed parts, section pages and own page not called faults', async () => {
  /* Its report: 8 problems, none real -- an arc's chapters ("Blue Spear" on
   * every page) called the same chapter told twice; parts (7)(8) "missing",
   * there as "The Codex Written in Blood (7)"; "The End■, An ■■ to
   * Everything" with letters blacked out by the author; "Main Story", an
   * empty page heading the book, called an EMPTY chapter; "About this book"
   * very short; 445 chapters "without a number" in a book that names them;
   * "the next chapter of Arthur's epic" called site text. */
  const check = await import(new URL('../app/src/main/assets/www/js/check.js', import.meta.url).href);
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const vocab = Array.from({ length: 900 }, (_, k) => `w${k.toString(36)}${'aeiou'[k % 5]}`);
  const arcWords = ['blue', 'spear', 'erosion', 'outland', 'najin', 'knight', 'desert', 'hourglass'];
  const sentence = (arc) => {
    const n = 9 + Math.floor(rnd() * 8);
    const w = Array.from({ length: n }, () => (arc && rnd() < 0.3 ? arcWords[Math.floor(rnd() * arcWords.length)] : vocab[Math.floor(rnd() * vocab.length)]));
    if (arc && rnd() < 0.5) w.splice(2, 0, 'the', 'blue', 'spear');
    return `${w[0][0].toUpperCase()}${w.join(' ').slice(1)}.`;
  };
  const prose = (arc = false) => Array.from({ length: 60 }, () => sentence(arc));
  const named = [
    'Hound Najin (1)', 'Hound Najin (2)', 'Dissonance (1)', 'Dissonance (2)', 'Dissonance (3)',
    'The Forgotten (1)', 'The Forgotten (2)', 'The Forgotten (3)', 'The Forgotten (4)', 'The One Who Remembers (5)',
    'Rules Written in Blood (1)', 'Rules Written in Blood (2)', 'The Codex Written in Blood (3)', 'The Codex Written in Blood (4)', 'Rules Written in Blood (5)',
    'The End, An End to Everything (1)', 'The End■, An ■■ to Everything (2)', 'The End■, An ■ to Everything (3)', 'The End, An End to Everything (4)', 'Turning Point',
  ];
  const chapters = [
    { file: 'c1.xhtml', title: 'About this book', imgs: 0, lines: ['I Will Pull Excalibur', 'NariaTa · 엑스칼리버 뽑습니다', 'In a place where no stars could be seen, I swore an oath.', 'Fantasy · Constellations · Swordmaster'] },
    { file: 'c2.xhtml', title: 'Main Story', imgs: 0, lines: ['Main Story'] },
    ...named.map((title, k) => {
      const lines = prose(k >= 5 && k <= 9);
      if (k === 3) lines[20] = '"The story is continuing. It\'s not over—it goes on to the next chapter and beyond."';
      return { file: `n${k}.xhtml`, title, imgs: 0, lines: [title, ...lines] };
    }),
    { file: 'z1.xhtml', title: 'Afterword & Side Stories', imgs: 0, lines: ['Afterword & Side Stories'] },
    { file: 'z2.xhtml', title: 'Afterword', imgs: 0, lines: ['Afterword', ...prose()] },
  ];
  const run = (list) => {
    const res = check.analyse({ meta: { title: 'I Pulled Excalibur', creator: 'NariaTa', language: 'en' }, chapters: list, toc: list.map((c) => [c.file, c.title]), names: new Set(list.map((c) => c.file)), missingImgs: [], coverDupes: [] });
    const said = (sev, rx) => res.items.some((x) => x.sev === sev && rx.test(`${x.where} ${x.msg} ${x.excerpt.join(' ')}`));
    return { res, said, text: check.reportText(res) };
  };
  const r = run(chapters);
  assert.equal(r.res.items.filter((x) => x.sev === '✗').length, 0, r.text);
  assert.ok(!r.said('✗', /tells the same/), r.text);
  assert.ok(r.said('·', /#17 Rules Written in Blood \(5\).*parts 3, 4 of this series named otherwise: "The Codex Written in Blood"/), r.text);
  assert.ok(r.said('·', /#21 The End, An End to Everything \(4\).*parts 2, 3 of this series named otherwise/), r.text);
  assert.ok(r.said('·', /#2 Main Story.*section heading page/), r.text);
  assert.ok(r.said('·', /Afterword & Side Stories.*section heading page/), r.text);
  // Named, with one numbered among them (its "Chapter 0"): said once, not each.
  const once = run([chapters[0], { file: 'c0.xhtml', title: 'Chapter 0', imgs: 0, lines: ['Chapter 0', ...prose()] }, ...chapters.slice(1)]);
  assert.ok(once.said('·', /chapters are named, not numbered \(\d+ without a number\)/), once.text);
  assert.ok(!once.said('?', /no chapter number found/), once.text);
  assert.ok(!r.said('?', /no chapter number found|ends without finishing|site\/translator text/), r.text);
  assert.ok(!r.said('✗', /About this book/), r.text);

  // What it still says: a part truly missing, under no name like its own; a site's link; an empty chapter of the story.
  const cut = chapters.filter((c) => !/Codex/.test(c.title)).map((c) => (c.title === 'Dissonance (2)' ? { ...c, lines: ['Dissonance (2)'] } : c));
  cut.find((c) => c.title === 'Hound Najin (2)').lines.push('Next Chapter »');
  const m = run(cut);
  assert.ok(m.said('✗', /Rules Written in Blood \(5\).*part \(2\) is followed by \(5\) — part missing/), m.text);
  assert.ok(m.said('✗', /Dissonance \(2\).*EMPTY chapter/), m.text);
  assert.ok(m.said('?', /site\/translator text/), m.text);
});

await t('a book checked for what goes wrong in a download: gaps, typos, duplicates, placeholders, cut chapters, site text -- as epub_check.py does', async () => {
  const check = await import(new URL('../app/src/main/assets/www/js/check.js', import.meta.url).href);
  const prose = (n) => Array.from({ length: 12 }, (_, k) => `그는 ${n}번째 날의 ${k + 1}번째 일을 천천히 끝냈다. 하늘은 맑고 바람은 조용했다.`);
  const ch = (n, lines, title = `${n}화`) => ({ file: `c${n}.xhtml`, title, lines: [title, ...lines], imgs: 0 });
  const chapters = [
    ch(1, prose(1)), ch(2, prose(2)), ch(3, prose(3)),
    ch(5, prose(5)),                                     // 4 missing
    ch(6, ['로그인 후 이용 가능합니다. 유료 회차입니다.']),      // a locked page
    ch(7, [...prose(7).slice(0, 11), '그리고 그는 문을 열고,']),   // cut off on a comma
    ch(8, prose(8)),
    ch(9, prose(8)),                                     // the same text as 8
    ch(10, [...prose(10), 'Read the latest chapters at novelsite.com']),
  ];
  const toc = chapters.map((c) => [c.file, c.title]);
  const res = check.analyse({ meta: { title: '테스트', creator: '', language: 'ko' }, chapters, toc, names: new Set(chapters.map((c) => c.file)), missingImgs: [], coverDupes: [] });
  const said = (sev, rx) => res.items.some((x) => x.sev === sev && rx.test(`${x.where} ${x.msg} ${x.excerpt.join(' ')}`));
  assert.ok(said('✗', /#4 5화 .*GAP — missing 1 chapter\(s\): 4/), check.reportText(res));
  assert.ok(said('✗', /#5 6화 .*placeholder \/ locked page \("로그인"\)/), check.reportText(res));
  assert.ok(said('?', /#6 7화 .*ends without finishing the sentence/));
  assert.ok(said('✗', /#7 8화 100% of its text also appears in #8 9화/));
  assert.ok(said('?', /#9 10화 site\/translator text\?.*novelsite\.com/));
  assert.ok(said('·', /no author in the metadata/));
  assert.equal(res.summary.chapters, 9);
  assert.match(check.reportText(res), /PROBLEMS \(\d+\)/);
  assert.match(check.boundariesText(res), /=== #1 1화  →  #2 2화\n  … /);
  // A number typo'd mid-run is a typo, not a gap and a step back.
  const typo = [1, 2, 3, 40, 5, 6].map((n) => ch(n, prose(n)));
  const t2 = check.analyse({ meta: { title: '', creator: 'x', language: 'ko' }, chapters: typo, toc: typo.map((c) => [c.file, c.title]), names: new Set(typo.map((c) => c.file)) });
  assert.deepEqual(t2.items.filter((x) => x.sev === '✗').map((x) => x.msg), ['says 40 but sits where 4 should be (typo in the number?)']);
  // As the script reads a page: <br> and block ends are lines, entities undone once, the 　 a space.
  assert.deepEqual(check.textLines('<html><body><p>가&amp;나</p><p>&amp;nbsp;　x<br/>y</p></body></html>'), ['가&나', '&nbsp; x', 'y']);
  // Held down on a book: Check for problems, its report in a sheet, a chapter's line opening the book there.
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /choice\('Check for problems', [^\n]*\(\) => checkBook\(book\)\);/);
  // And on the shelf, books selected by holding one: Check, in the actions under them.
  assert.match(app, /check: \(\) => oneSelected\(\{ text: 'Choose one book to check'[^\n]*\n\s+clearSelection\(\);\n\s+checkBook\(book\);/);
  assert.match(read('app/src/main/assets/www/index.html'), /<button data-act="check">/);
  // Opened to look at it: the book's place, progress and status left as they were.
  assert.match(app, /row\.onclick = \(\) => \{\s*sheet\.hidden = true;\s*openBook\(book, \{ chapter: chapter\.index, look: true \}\);/);
  assert.match(app, /check\.boundariesText\(res\)/);
  const html = read('app/src/main/assets/www/index.html');
  assert.match(html, /id="check-sheet"/);
  // Shown by kind: problems (✗), things to look at (?), notes (·) -- a kind alone, or several, or all.
  assert.match(html, /<div class="chip-row check-filter" id="check-filter" role="group" aria-label="Show"><\/div>\s*<div class="check-list" id="check-list">/);
  assert.match(app, /const CHECK_KINDS = \[\['✗', 'Problems'\], \['\?', 'Check these'\], \['·', 'Notes'\]\];/);
  assert.match(app, /if \(all\) checkShown = new Set\(\[sev\]\);\s*else if \(checkShown\.has\(sev\)\) checkShown\.delete\(sev\);\s*else checkShown\.add\(sev\);/);
  assert.match(app, /if \(!present\.some\(\(kind\) => checkShown\.has\(kind\)\)\) checkShown = new Set/);
  assert.match(app, /if \(!xs\.length \|\| \(!all && !checkShown\.has\(sev\)\)\) continue;/);
  // The report saved is every finding, whatever is shown.
  assert.match(app, /el\('check-save'\)\.onclick = \(\) => save\(check\.reportText\(res\), /);
});

await t('a Syosetu PDF itself, read by its columns: paragraphs, blank lines, page breaks mended, furigana and page numbers out', async () => {
  const syosetu = await import(new URL('../app/src/main/assets/www/js/syosetu.js', import.meta.url).href);
  const JSZip = (await import('jszip')).default;
  // Laid out as Syosetu's PDFs are (pdf.js runs): 14pt columns, right to left
  // 22.7 apart, 30 characters from the top at 510.2, a paragraph's first one
  // a character down, a blank line a column left empty.
  const S = 14; const TOP = 510.2; const P = 22.7; const RIGHT = 748.4;
  const col = (slot, text, { indent = false, header = false } = {}) => {
    const runs = [];
    let y = header ? 496.3 : indent ? TOP - S : TOP;
    const x = header ? 742.7 : RIGHT - slot * P;
    for (const piece of text.split(/( )/)) {
      if (!piece) continue;
      const h = piece === ' ' ? S : [...piece].length * S;
      runs.push({ str: piece, x, y, w: piece === ' ' ? 0 : S, h, size: S });
      y -= h;
    }
    return runs;
  };
  const number = (n) => ({ str: String(n), x: 391.2, y: 56.7, w: 7.4, h: 12, size: 12 });
  const filler = (n) => 'いろはにほへとちりぬるを'.repeat(10).slice(0, n);
  // A paragraph of full columns from `from` to `to`, its last column ending in `last`.
  const para = (from, to, last) => {
    const runs = [col(from, filler(29), { indent: true })];
    for (let s = from + 1; s < to; s += 1) runs.push(col(s, filler(30)));
    runs.push(col(to, filler(30 - [...last].length) + last));
    return runs.flat();
  };
  const runs = [
    [{ str: 'テスト小説', x: 300, y: 400, w: 100, h: 20, size: 20 }, { str: '山田', x: 320, y: 300, w: 24, h: 12, size: 12 }, { str: ' ', x: 344, y: 300, w: 12, h: 0, size: 12 }, { str: '太郎', x: 356, y: 300, w: 24, h: 12, size: 12 }],
    [number(1), ...col(0, '︻作品タイトル︼'), ...col(1, 'テスト小説', { indent: true }), ...col(3, '︻Ｎコード︼'), ...col(4, 'Ｎ１２３４ＡＢ', { indent: true }),
      ...col(6, '︻作者名︼'), ...col(7, '山田 太郎', { indent: true }), ...col(9, '︻あらすじ︼'), ...col(10, 'これはテストのあらすじです︒', { indent: true })],
    [number(2), ...col(0, '始まりの朝', { header: true }), ...col(4, '朝が来た︒', { indent: true }), ...col(5, '﹁おはよう︕ 元気︖﹂'),
      { str: 'るび', x: RIGHT - 5 * P + 11.3, y: 480, w: 7, h: 14, size: 7 }, ...para(7, 29, '歩き')],
    [number(3), ...col(0, '出した︒'), ...col(2, '絵の後の文︒', { indent: true }), ...para(4, 29, '終えた︒')],
    [number(4), ...col(0, '新しい段落︒', { indent: true }), ...para(2, 29, '終わり︒')],
    [number(5), ...col(0, '始まりの朝︵後書き︶', { header: true }), ...col(4, '読んでくれてありがとう︒', { indent: true })],
    [number(6), ...col(0, '二日目', { header: true }), ...col(4, '二日目の話︒', { indent: true }), ...para(6, 29, 'だった︒')],
    [{ str: 'テスト小説', x: 425, y: 107.7, w: 70, h: 12, size: 12 }, { str: '2025年1月1日発行', x: 425, y: 85, w: 100, h: 12, size: 12 },
      { str: 'https://ncode.syosetu.com/n1234ab/', x: 428, y: 132.8, w: 200, h: 12, size: 12 }],
  ];
  const pages = syosetu.pagesFromPdf(runs);
  assert.deepEqual(pages[7], [], 'the closing 発行 page kept');
  assert.ok(!pages.flat().some((b) => /^\s*\d+\s*$/.test(b)), 'a page number kept');
  assert.ok(!pages.flat().join('').includes('るび'), 'furigana kept in the text');

  const input = new File(['%PDF-1.4 as Syosetu makes it'], 'N1234AB.pdf', { type: 'application/pdf' });
  let progressed = 0;
  const made = await syosetu.rebuild(input, {
    askTitles: async () => '始まりの朝\n二日目\n',
    readPdf: async (file, onProgress) => { onProgress?.(1); return runs; },
    onProgress: () => { progressed += 1; },
  });
  assert.equal(progressed, 1);
  assert.deepEqual({ title: made.title, author: made.author, chapters: made.chapters, missing: made.missing, name: made.file.name },
    { title: 'テスト小説', author: '山田 太郎', chapters: 2, missing: [], name: 'N1234AB.epub' });
  const bytesOf = (blob) => new Promise((resolve) => { const reader = new window.FileReader(); reader.onload = () => resolve(reader.result); reader.readAsArrayBuffer(blob); });
  const out = await JSZip.loadAsync(await bytesOf(made.file));
  const one = await out.file('OEBPS/text/ep0001.xhtml').async('string');
  // A blank line is a gap; paragraphs with none between follow on; the text's own space kept, full width.
  assert.match(one, /<p class="gap">朝が来た。<\/p>\n<p>「おはよう！　元気？」<\/p>\n<p class="gap">いろは/);
  // Cut by a page break, mid-sentence: one paragraph again, no space where the column wrapped.
  assert.match(one, /をいろは[^<]*歩き出した。<\/p>\n<p class="gap">絵の後の文。<\/p>/);
  // A page ending on a full column and a sentence, the next starting a paragraph: two paragraphs, no gap.
  assert.match(one, /終えた。<\/p>\n<p>新しい段落。<\/p>\n<p class="gap">いろは/);
  assert.match(one, /<aside class="note"><p class="note-label">後書き<\/p>\n<p class="gap">読んでくれてありがとう。<\/p>/);
  assert.ok(!/[\u2007\u2028\u2029\uFE10-\uFE4F]/.test(one), 'a marker or a vertical form left in');
  const two = await out.file('OEBPS/text/ep0002.xhtml').async('string');
  assert.ok(!/発行|syosetu\.com/.test(two));
  assert.match(two, /<p class="gap">二日目の話。<\/p>/);
  // In Build: PDFs too, the pages read with a bar.
  assert.match(read('app/src/main/assets/www/js/app.js'), /if \(!\/\\\.\(epub\|pdf\)\$\/i\.test/);
});

await t('the look goes in a backup and comes back: gradient colours and shares, direction, solid or gradient, the queue animation', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const before = await store.settings();
  const look = {
    gradient: { from: '#3fc1c0', to: '#8a7bd6', stops: [{ color: '#3fc1c0', share: 40 }, { color: '#d6a2ae', share: 70 }, { color: '#8a7bd6', share: 30 }] },
    gradientDir: 'down-right', colourStyle: 'gradient', queueSceneOpacity: 55, noticesOff: ['downloads', 'other'],
  };
  await store.saveSettings(look);
  const backup = JSON.parse(JSON.stringify(await store.exportBackup()));
  for (const key of Object.keys(look)) assert.deepEqual(backup.settings[key], look[key], `${key} left out of the backup`);
  // Changed since, then restored: as it was in the backup.
  await store.saveSettings({ gradient: null, gradientDir: 'auto', colourStyle: 'solid', queueSceneOpacity: 22, noticesOff: [] });
  await store.importBackup(backup);
  const after = await store.settings();
  for (const key of Object.keys(look)) assert.deepEqual(after[key], look[key], `${key} not restored`);
  // The look is put on at once after a restore, not at the next launch.
  assert.match(read('app/src/main/assets/www/js/panels.js'), /const one = await store\.importBackup\(data\);[\s\S]{0,700}?theme\.apply\(await store\.settings\(\)\);\s+\/\/ And which kinds of notice pop up\.\s+setNoticeTopicsOff\(\(await store\.settings\(\)\)\.noticesOff\);\s+refreshTheme\(\);/);
  // A settings file carries it too.
  assert.equal(await store.importSettings({ noticesOff: ['other'] }), 1);
  assert.deepEqual((await store.settings()).noticesOff, ['other']);
  await store.saveSettings({ gradient: before.gradient ?? null, gradientDir: before.gradientDir ?? 'auto', colourStyle: before.colourStyle ?? 'solid', queueSceneOpacity: before.queueSceneOpacity ?? 22, noticesOff: before.noticesOff ?? [] });
});

await t('restoring matches books by file, not by id', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const backup = await store.exportBackup();

  for (const book of await store.all('books')) await store.deleteBook(book.id);
  // The same files imported again, with new ids.
  const a = await store.add('books', { title: 'A', fingerprint: 'a:1', addedAt: 9 });
  const b = await store.add('books', { title: 'B', fingerprint: 'b:2', addedAt: 9 });

  const report = await store.importBackup(JSON.parse(JSON.stringify(backup)));
  assert.equal(report.books, 2);
  assert.equal(report.missing, 0);

  const restored = await store.get('books', a);
  assert.equal(restored.folder, 'Fic');
  assert.equal(restored.status, 'onHold');
  assert.equal((await store.get('books', b)).bundleId, a, 'the bundle was not rebuilt');
  assert.equal((await store.get('positions', a)).chapterIndex, 12);
});

await t('restoring finds books imported again another way: from a zip, written out by the app, downloaded again', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  for (const book of await store.all('books')) await store.deleteBook(book.id);
  const backup = {
    format: 'grimoire-backup', version: 1,
    books: [
      { fingerprint: 'Hero.epub:65465871', title: 'The Hero', folder: 'nefarious' },
      { fingerprint: 'Exported.epub:500', title: 'Exported', folder: 'slop' },
      { fingerprint: 'built:1794000000000-ab12', title: '괴력 난신', folder: 'not slop (hopefully)' },
      { fingerprint: 'built:1794000000001-cd34', title: 'Twin', folder: 'one' },
      { fingerprint: 'built:1794000000002-ef56', title: 'Twin', folder: 'two' },
      { fingerprint: 'Later.epub:77', title: 'Later', folder: 'nsfw' },
    ],
  };
  // From inside a zip: its path in the zip in front of the same name and size.
  const hero = await store.add('books', { title: 'The Hero (retitled)', fingerprint: 'Backup/nefarious/Hero.epub:65465871', addedAt: 9 });
  // Written out by the app and imported again: a new file naming the old one.
  const exported = await store.add('books', { title: 'Exported', fingerprint: 'Exported (1).epub:612', sourceId: 'Exported.epub:500', addedAt: 9 });
  // Downloaded again: a new "built:", the only book of its title on each side.
  const novel = await store.add('books', { title: '괴력  난신', fingerprint: 'built:1794700000000-zz99', addedAt: 9 });
  // Two of one title in the backup: which is which cannot be known, so neither is guessed.
  const twin = await store.add('books', { title: 'Twin', fingerprint: 'built:1794700000001-yy88', addedAt: 9 });

  const report = await store.importBackup(JSON.parse(JSON.stringify(backup)));
  assert.equal(report.books, 3);
  assert.equal(report.missing, 3);
  assert.equal((await store.get('books', hero)).folder, 'nefarious');
  assert.equal((await store.get('books', exported)).folder, 'slop');
  assert.equal((await store.get('books', novel)).folder, 'not slop (hopefully)');
  assert.ok(!(await store.get('books', twin)).folder, 'a book of a title the backup has twice was guessed at');
  // Imported after the restore, from a zip: handed what was held for it.
  const later = await store.add('books', { title: 'Later', fingerprint: 'Books/Later.epub:77', addedAt: 9 });
  assert.equal(await store.restorePending(await store.get('books', later)), true);
  assert.equal((await store.get('books', later)).folder, 'nsfw');
  // The keys: a file's own name and size, wherever it sat; never a book built in the app.
  assert.equal(store.looseKey('A/B/Name.EPUB:12'), 'name.epub:12');
  assert.equal(store.looseKey('Name.epub:12:vol2'), 'name.epub:12');
  assert.equal(store.looseKey('built:1794:abc'), '');
  for (const book of await store.all('books')) await store.deleteBook(book.id);
});

await t('a backup saved by hand is one file again; several can still be restored together', async () => {
  // Splitting was for the books' zips, not the backup -- which is small.
  const panelsSrc = read('app/src/main/assets/www/js/panels.js');
  assert.ok(!/saveBackupHook|onSaveBackup/.test(panelsSrc), 'the backup still asks for parts');
  assert.ok(!/splitBackup/.test(read('app/src/main/assets/www/js/store.js')));
  assert.ok(!/backup-parts-sheet/.test(read('app/src/main/assets/www/index.html')));
  assert.match(panelsSrc, /`mythos-backup-\$\{store\.dayKey\(\)\}\.json`, 'application\/json', \{ share \}\);/);
  // Parts saved by an earlier version still come back, chosen together.
  assert.match(panelsSrc, /picker\.multiple = true;/);
  assert.match(panelsSrc, /read\.sort\(\(a, b\) => \(a\.part\?\.n \|\| 1\) - \(b\.part\?\.n \|\| 1\)\);/);
});

await t('a cover chosen by hand is carried in the backup', async () => {
  // The rest of a book comes back by re-importing the file. A cover someone
  // went and found does not -- it exists nowhere else.
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const id = await store.add('books', {
    title: 'Replaced', fingerprint: 'cover:1', addedAt: 1, coverBytes: 8, coverCustom: true,
  });

  const report = await store.importBackup({
    format: 'grimoire-backup', version: 1,
    covers: [{ fingerprint: 'cover:1', dataUrl: 'data:image/webp;base64,AQIDBAUGBwg=' }],
  });
  assert.equal(report.covers, 1);

  const restored = await store.get('books', id);
  assert.equal(restored.coverBytes, 8);
  assert.equal(restored.coverCustom, true);
  // Not the Blob's own type: this test database does not round-trip a Blob,
  // it hands back a plain object. The size recorded on the book is the thing
  // that survives here, and it comes from the decoded picture.
  assert.ok(restored.coverBlob);
});

await t('an unreadable cover costs the cover, not the backup', async () => {
  // A backup that throws part-way through is everything lost, which is not a
  // trade worth making for one picture.
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  await store.add('books', {
    title: 'Broken cover', fingerprint: 'cover:2', addedAt: 1,
    coverCustom: true, coverBlob: { notABlob: true },
  });
  const backup = await store.exportBackup();
  assert.ok(Array.isArray(backup.covers), 'the export gave up');

  const report = await store.importBackup({
    format: 'grimoire-backup', version: 1,
    covers: [{ fingerprint: 'cover:2', dataUrl: 'not a data url at all' }],
  });
  assert.equal(report.covers, 0);
});

await t('a book not back on the shelf is reported, not invented', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const report = await store.importBackup({
    format: 'grimoire-backup', version: 1,
    books: [{ fingerprint: 'not-here:1', folder: 'Ghost' }],
  });
  assert.equal(report.books, 0);
  assert.equal(report.missing, 1);
  assert.ok(!(await store.all('books')).some((x) => x.folder === 'Ghost'));
});

await t('something that is not a backup is refused', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  await assert.rejects(store.importBackup({ hello: true }), /not a backup file from this app/);
  await assert.rejects(
    store.importBackup({ format: 'grimoire-backup', version: 99 }), /newer version/);
});

console.log('joining volumes');

await t('volumes sort the way they are numbered, not the way they spell', async () => {
  // A serial arrives as volume 1, 2, 10 — and plain text sorting puts 10
  // second, which is the difference between a readable serial and a shuffled
  // one.
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const titles = ['Witch City Vol. 10', 'Witch City Vol. 2', 'Witch City Vol. 1'];
  assert.deepEqual(titles.sort(library.naturalOrder),
    ['Witch City Vol. 1', 'Witch City Vol. 2', 'Witch City Vol. 10']);
});

await t('joined volumes keep their own pictures', async () => {
  /* Two volumes of a serial almost always name their pictures the same way —
   * OEBPS/images/001.jpg in both — so without a per-volume prefix the second
   * volume's pictures quietly replace the first's. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);

  const bytes = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  await library.importFiles([
    new File([bytes], 'Serial Vol. 1.epub'),
    new File([bytes], 'Serial Vol. 2.epub'),
  ], {});

  const volumes = (await store.all('books'))
    .filter((b) => /^Serial Vol/.test(b.title || '') || /^Serial Vol/.test(b.fingerprint || ''))
    .sort((a, b) => library.naturalOrder(a.fingerprint, b.fingerprint));
  assert.equal(volumes.length, 2, `found ${volumes.length} volumes to join`);

  const made = await library.mergeBooks(volumes.map((b) => b.id), { title: 'Serial' });
  assert.equal(made.title, 'Serial');

  const chapters = (await store.byIndex('chapters', 'bookId', made.id))
    .sort((a, b) => a.index - b.index);
  const images = await store.byIndex('images', 'bookId', made.id);

  // Both volumes' chapters, in order, and every picture reference still
  // pointing at a picture that exists.
  // However many chapters a volume has, the join keeps all of both.
  const perVolume = (await store.byIndex('chapters', 'bookId', volumes[0].id)).length;
  assert.equal(chapters.length, perVolume * 2);
  const refs = chapters.flatMap((c) =>
    [...parse.chapterHtml(c).matchAll(/data-img="([^"]*)"/g)].map((m) => m[1]));
  assert.ok(refs.length >= 2, 'the pictures went missing');
  assert.equal(new Set(refs).size, refs.length, 'two volumes share a picture reference');
  assert.ok(refs.every((r) => images.some((i) => i.href === r)),
    'a chapter points at a picture that is not there');

  // The volumes are left alone: a join that turns out badly costs a delete
  // rather than a re-import.
  assert.ok(await store.get('books', volumes[0].id));
  assert.ok(await store.get('books', volumes[1].id));
});

await t('a joined book can be taken apart again', async () => {
  // Usually the volumes are still on the shelf, because joining copies rather
  // than consumes -- then splitting is removing the joined copy, and
  // recreating them would leave two of everything.
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const bytes = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  await library.importFiles([
    new File([bytes], 'Split Vol. 1.epub'),
    new File([bytes], 'Split Vol. 2.epub'),
  ], {});
  const volumes = (await store.all('books'))
    .filter((b) => /^Split Vol/.test(b.fingerprint || ''))
    .sort((a, b) => library.naturalOrder(a.fingerprint, b.fingerprint));

  const joined = await library.mergeBooks(volumes.map((b) => b.id), { title: 'Split Serial' });
  assert.ok(library.wasJoined(joined));

  const out = await library.splitBook(joined.id);
  assert.equal(out.kept, 2);
  assert.equal(out.restored.length, 0, 'it rebuilt volumes that were never gone');
  assert.equal(await store.get('books', joined.id), undefined);
  assert.ok(await store.get('books', volumes[0].id));
});

await t('a joined book rebuilds volumes that were deleted', async () => {
  // Every chapter still carries the volume it came from and the per-volume
  // prefix on its paths, which is exactly what is needed to undo the join.
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);

  const bytes = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  await library.importFiles([
    new File([bytes], 'Gone Vol. 1.epub'),
    new File([bytes], 'Gone Vol. 2.epub'),
  ], {});
  const volumes = (await store.all('books'))
    .filter((b) => /^Gone Vol/.test(b.fingerprint || ''))
    .sort((a, b) => library.naturalOrder(a.fingerprint, b.fingerprint));

  const joined = await library.mergeBooks(volumes.map((b) => b.id), { title: 'Gone Serial' });
  for (const v of volumes) await store.deleteBook(v.id);

  const out = await library.splitBook(joined.id);
  assert.equal(out.restored.length, 2);

  const rebuilt = (await store.all('books')).filter((b) => /^Gone Vol/.test(b.fingerprint || ''));
  assert.equal(rebuilt.length, 2);

  for (const book of rebuilt) {
    const chapters = (await store.byIndex('chapters', 'bookId', book.id))
      .sort((a, b) => a.index - b.index);
    const images = await store.byIndex('images', 'bookId', book.id);
    assert.ok(chapters.length > 0);
    // Numbered from the beginning again, and the joined book's volume marker
    // is gone from the first chapter's name.
    assert.equal(chapters[0].index, 0);
    assert.ok(!chapters[0].title.includes(' — '));
    // And the paths no longer carry the per-volume prefix.
    assert.ok(!(chapters[0].base || '').startsWith('v'), chapters[0].base);
    const refs = chapters.flatMap((c) =>
      [...parse.chapterHtml(c).matchAll(/data-img="([^"]*)"/g)].map((m) => m[1]));
    assert.ok(refs.every((r) => images.some((i) => i.href === r)),
      'a rebuilt chapter points at a picture that is not there');
  }
});

await t('joining needs more than one book', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const lone = await store.add('books', { title: 'Alone', fingerprint: 'alone', addedAt: 1 });
  await assert.rejects(library.mergeBooks([lone], {}), /two or more/);
});

console.log('the workshop');

await t('a mix of files becomes one book, in the order shown', async () => {
  const JSZip = (await import('jszip')).default;
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);

  const epub = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  const cbz = fs.readFileSync(new URL('./fixtures/comic.cbz', import.meta.url));

  // A zip of volumes is how a serial usually arrives; its contents become
  // parts rather than one part joined to itself.
  const bundle = new JSZip();
  bundle.file('Serial Vol. 2.epub', epub);
  bundle.file('Serial Vol. 10.epub', epub);

  build.clear();
  await build.add([
    new File([await bundle.generateAsync({ type: 'nodebuffer' })], 'volumes.zip'),
    new File([epub], 'Serial Vol. 1.epub'),
    new File([cbz], 'Serial colour pages.cbz'),
  ]);

  // Numbered parts in numbered order: 1, 2, 10 — not 1, 10, 2.
  const names = build.contents().map((p) => p.name);
  assert.equal(names.length, 4);
  assert.deepEqual(
    names.filter((n) => n.endsWith('.epub')),
    ['Serial Vol. 1.epub', 'Serial Vol. 2.epub', 'Serial Vol. 10.epub']);
  assert.equal(build.commonName(names), 'Serial');

  const { book, failed } = await build.build({});
  assert.equal(failed.length, 0);
  assert.ok(book.chapters >= 7);

  const chapters = (await store.byIndex('chapters', 'bookId', book.id))
    .sort((a, b) => a.index - b.index);
  const images = await store.byIndex('images', 'bookId', book.id);

  // Each part's name above its first chapter, so the seams are findable in a
  // book that is now very long.
  assert.equal(chapters.filter((c) => c.title.includes(' — ')).length, 4);

  /* Parts of a serial name their pictures identically, so without a
     per-part prefix the later ones quietly replace the earlier. A comic's
     chapters arrive as finished markup with references already resolved, and
     those need the prefix applying too. */
  const refs = chapters.flatMap((c) =>
    [...parse.chapterHtml(c).matchAll(/data-img="([^"]*)"/g)].map((m) => m[1]));
  assert.ok(refs.length > 0);
  assert.equal(new Set(refs).size, refs.length, 'two parts share a picture reference');
  assert.ok(refs.every((r) => images.some((i) => i.href === r)),
    'a chapter points at a picture that is not there');
});

await t('loose pictures become one chapter of pages', async () => {
  // Manga and manhwa are downloaded as a folder of numbered images. A hundred
  // and eighty separate parts is not a workshop anyone can use.
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);

  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const pages = [1, 2, 10, 11].map((n) => new File([png], `Ch 5 page ${n}.png`));

  build.clear();
  await build.add([
    ...pages,
    new File([fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url))],
      'Volume 2.epub'),
  ]);

  // One part for the pictures, one for the book.
  assert.equal(build.contents().length, 2);
  assert.equal(build.contents()[0].pictures.length, 4);
  assert.match(build.describe(build.contents()[0]), /4 pages/);

  const { book } = await build.build({ title: 'Manhwa' });
  const images = await store.byIndex('images', 'bookId', book.id);

  // Numbered order, which is not the order a file system gives them: page 10
  // sorts before page 2.
  const order = images.map((i) => i.href).filter((h) => h.includes('Ch 5'));
  assert.deepEqual(order.map((h) => h.split(' page ').pop()),
    ['1.png', '2.png', '10.png', '11.png']);

  const chapters = (await store.byIndex('chapters', 'bookId', book.id))
    .sort((a, b) => a.index - b.index);
  const refs = chapters.flatMap((c) =>
    [...parse.chapterHtml(c).matchAll(/data-img="([^"]*)"/g)].map((m) => m[1]));
  assert.ok(refs.every((r) => images.some((i) => i.href === r)));
  // The first page stands in as the cover.
  assert.ok(book.coverBlob);
});

await t('restoring a backup twice does not double anything', async () => {
  /* Marks and log entries were added outright, so a second restore -- after a
   * failed one, or simply to be sure -- doubled every bookmark and every
   * reading session. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  await library.importFiles([new File(
    [fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url))],
    'Twice.epub')], {});
  const book = (await store.all('books')).find((b) => b.fingerprint?.startsWith('Twice'));

  await store.add('marks', { bookId: book.id, kind: 'bookmark', chapterIndex: 1, anchor: 10, at: 1 });
  await store.recordEvent({ bookId: book.id, words: 500, chapters: 1 });

  const backup = await store.exportBackup();
  const marksBefore = (await store.all('marks')).length;
  const eventsBefore = (await store.all('events')).length;

  for (let round = 0; round < 3; round++) {
    await store.importBackup(JSON.parse(JSON.stringify(backup)));
  }

  assert.equal((await store.all('marks')).length, marksBefore);
  assert.equal((await store.all('events')).length, eventsBefore);

  // A mark that really is new still comes back.
  for (const mark of await store.all('marks')) await store.del('marks', mark.id);
  await store.importBackup(JSON.parse(JSON.stringify(backup)));
  assert.equal((await store.all('marks')).length, marksBefore);
});

await t('one book finishes before the next begins', async () => {
  /* Sorting everything added together by name is what made a build read
   * Chapter 1 of book one, Chapter 1 of book two, Chapter 2 of book one --
   * two volumes whose chapters are both numbered from one interleave
   * perfectly. */
  const JSZip = (await import('jszip')).default;
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);

  const page = (label) => [
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="----B"',
    '', '------B', 'Content-Type: text/html', '',
    `<html><head><title>${label}</title></head><body><article><h1>${label}</h1>`
    + '<p>Prose long enough to count as the body of a chapter here.</p></article></body></html>',
    '', '------B--',
  ].join('\r\n');

  const volume = async (n) => {
    const zip = new JSZip();
    for (const chapter of [1, 2, 10]) {
      zip.file(`Chapter ${chapter}.mht`, page(`Book ${n} Chapter ${chapter}`));
    }
    return new File([await zip.generateAsync({ type: 'nodebuffer' })], `Book ${n}.zip`);
  };

  build.clear();
  await build.add([await volume(1), await volume(2)]);

  const { book } = await build.build({ title: 'Two Books' });
  const titles = (await store.byIndex('chapters', 'bookId', book.id))
    .sort((a, b) => a.index - b.index)
    .map((c) => c.title);

  // All of book one, then all of book two — and 10 after 2 within each.
  assert.ok(titles[0].includes('Book 1 Chapter 1'), titles[0]);
  assert.ok(titles[1].includes('Book 1 Chapter 2'), titles[1]);
  assert.ok(titles[2].includes('Book 1 Chapter 10'), titles[2]);
  assert.ok(titles[3].includes('Book 2 Chapter 1'), titles[3]);
  assert.ok(titles[5].includes('Book 2 Chapter 10'), titles[5]);
});

await t('loose volumes are numbered, and later additions go after', async () => {
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const epub = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));

  build.clear();
  await build.add([
    new File([epub], 'Volume 10.epub'),
    new File([epub], 'Volume 2.epub'),
    new File([epub], 'Volume 1.epub'),
  ]);
  assert.deepEqual(build.contents().map((p) => p.name),
    ['Volume 1.epub', 'Volume 2.epub', 'Volume 10.epub']);

  // A second armful goes after the first, rather than being mixed into it.
  await build.add([new File([epub], 'Volume 3.epub')]);
  assert.equal(build.contents()[3].name, 'Volume 3.epub');
});

await t('a zip of pictures builds as a comic', async () => {
  // Kept under its .zip name it went to the parser as an archive, and the
  // parser refuses those outright: it expects them expanded. So every part
  // failed and the build had nothing to show for itself.
  const JSZip = (await import('jszip')).default;
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);

  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
  const chapter = async (n) => {
    const zip = new JSZip();
    for (const page of [1, 2, 10]) zip.file(`${String(page).padStart(3, '0')}.png`, png);
    return new File([await zip.generateAsync({ type: 'nodebuffer' })], `Chapter ${n}.zip`);
  };

  build.clear();
  await build.add([await chapter(1), await chapter(2)]);
  // Named for what the expander decided it is, not for what it arrived as.
  assert.deepEqual(build.contents().map((p) => p.name), ['Chapter 1.cbz', 'Chapter 2.cbz']);

  const { book, failed } = await build.build({ title: 'Manga' });
  assert.equal(failed.length, 0);
  assert.ok(book.chapters >= 2);
  assert.ok((await store.byIndex('images', 'bookId', book.id)).length >= 6);
});

await t('a build that fails says which part and why', async () => {
  // "None of those parts could be read" is true and useless: every part had a
  // reason, and throwing them away left nothing to act on.
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  build.clear();
  await build.add([
    new File(['not a book'], 'a.docx'),
    new File(['also not'], 'b.docx'),
  ]);
  await assert.rejects(build.build({}), /a\.docx: DOCX/);
});

await t('the reel is organised by volume, not by chapter number', async () => {
  /* The question anyone asks of a reel is "what was in volume four", not
   * "what was in chapter ninety-one". */
  const JSZip = (await import('jszip')).default;
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);

  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
  const volume = async (n) => {
    const zip = new JSZip();
    for (const page of [1, 2, 3]) zip.file(`${page}.png`, png);
    return new File([await zip.generateAsync({ type: 'nodebuffer' })], `Volume ${n}.zip`);
  };

  build.clear();
  await build.add([await volume(1), await volume(2), await volume(3)]);
  const { book } = await build.build({ title: 'Manhwa' });

  const images = (await store.byIndex('images', 'bookId', book.id))
    .sort((a, b) => a.order - b.order);

  // Each picture knows which volume it came from.
  assert.deepEqual([...new Set(images.map((i) => i.volume))],
    ['Volume 1', 'Volume 2', 'Volume 3']);

  /* And they are numbered across the whole book. Each part numbers its own
     from zero, and left that way the reel sorts them into one interleaved
     run: the first picture of every volume, then the second of every one. */
  assert.deepEqual(images.map((i) => i.volume.slice(-1)),
    ['1', '1', '1', '2', '2', '2', '3', '3', '3']);

  // The chapter a picture belongs to counts from where its volume starts, so
  // jumping from one lands in the right chapter.
  assert.deepEqual([...new Set(images.map((i) => i.chapterIndex))], [0, 1, 2]);
});

await t('a single part is a book too', async () => {
  // A zip of one volume's pages is a whole book, and the two-part minimum
  // turned the commonest case away at the door.
  const JSZip = (await import('jszip')).default;
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);

  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
  const zip = new JSZip();
  for (const page of [1, 2, 3]) zip.file(`${page}.png`, png);

  build.clear();
  await build.add([new File([await zip.generateAsync({ type: 'nodebuffer' })], 'Chapter 5.zip')]);
  assert.equal(build.contents().length, 1);

  const { book } = await build.build({});
  assert.ok(book.chapters >= 1);
  // No seam label, because with one part there is no seam.
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const first = (await store.byIndex('chapters', 'bookId', book.id))
    .sort((a, b) => a.index - b.index)[0];
  assert.ok(!first.title.includes(' — '), first.title);
});

await t('a built book is named when it is built', async () => {
  /* Naming only at export meant the book sat on the shelf under a filename
   * until someone thought to correct it, and anything written out before then
   * carried that name inside it. */
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const epub = await import(new URL('../app/src/main/assets/www/js/epub.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);

  const bytes = fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url));
  build.clear();
  await build.add([
    new File([bytes], 'Named Vol. 1.epub'),
    new File([bytes], 'Named Vol. 2.epub'),
  ]);

  const { book } = await build.build({ title: 'A Chosen Name', author: 'Someone' });
  assert.equal(book.title, 'A Chosen Name');
  assert.equal(book.author, 'Someone');

  // And it travels: the name is in the file, not only on the shelf.
  const { blob, name } = await epub.buildEpub(book.id);
  assert.equal(name, 'A Chosen Name.epub');

  const written = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(Buffer.from(reader.result));
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });
  const again = await parse.parse(new File([written], name));
  assert.equal(again.title, 'A Chosen Name');
  assert.equal(again.author, 'Someone');
});

await t('a book can be divided, and the cut is shown before it is made', async () => {
  /* A chapter list does not tell you what a cut separates -- "Chapter 12" and
   * "Chapter 13" look like a safe place to divide until you see that one runs
   * straight into the other. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const id = await store.add('books', {
    title: 'Omnibus', fingerprint: 'omnibus', addedAt: 1, words: 600,
  });
  for (let i = 0; i < 6; i++) {
    await store.put('chapters', {
      bookId: id, index: i, title: `Chapter ${i + 1}`, words: 100,
      html: `<p>Chapter ${i + 1} opens here and runs on before it closes.</p>`,
    });
  }
  // A picture belonging to a chapter in the last part.
  await store.put('images', {
    bookId: id, href: 'plate.png', order: 0, chapterIndex: 4, blob: new Blob(['x']),
  });

  const chapters = (await store.byIndex('chapters', 'bookId', id))
    .sort((a, b) => a.index - b.index);

  const look = library.previewCut(chapters, 3);
  assert.equal(look.endsAt, 'Chapter 3');
  assert.equal(look.beginsAt, 'Chapter 4');
  assert.match(look.endsWith, /closes\.$/);
  assert.match(look.beginsWith, /^Chapter 4 opens/);

  const made = await library.fragmentBook(id, [2, 4], { name: 'Omnibus' });
  assert.equal(made.length, 3);
  assert.deepEqual(made.map((m) => m.chapters), [2, 2, 2]);

  // Each part numbers its chapters from the beginning again.
  for (const part of made) {
    const mine = (await store.byIndex('chapters', 'bookId', part.id))
      .sort((a, b) => a.index - b.index);
    assert.equal(mine[0].index, 0);
  }

  /* Pictures follow their chapters and are renumbered against the part, or
   * they claim to belong to a chapter the part does not have. */
  const last = await store.byIndex('images', 'bookId', made[2].id);
  assert.equal(last.length, 1);
  assert.equal(last[0].chapterIndex, 0);
  assert.equal((await store.byIndex('images', 'bookId', made[0].id)).length, 0);

  // The original is left alone, as joining leaves its parts alone.
  assert.ok(await store.get('books', id));
});

await t('a cut in a comic shows the pages, not the chapter names', async () => {
  /* Repeating a chapter title tells you nothing about where a cut falls, and
   * for a comic that is the only thing worth knowing. */
  const JSZip = (await import('jszip')).default;
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
  const chapter = async (n) => {
    const zip = new JSZip();
    for (const page of [1, 2, 3]) zip.file(`${page}.png`, png);
    return new File([await zip.generateAsync({ type: 'nodebuffer' })], `Chapter ${n}.zip`);
  };

  build.clear();
  await build.add([await chapter(1), await chapter(2)]);
  const { book } = await build.build({ title: 'Comic' });

  const chapters = (await store.byIndex('chapters', 'bookId', book.id))
    .sort((a, b) => a.index - b.index);
  const look = library.previewCut(chapters, 1);

  // The last page before the cut and the first after it.
  assert.ok(look.endsPicture, 'no page shown before the cut');
  assert.ok(look.beginsPicture, 'no page shown after the cut');
  assert.notEqual(look.endsPicture, look.beginsPicture);

  // And both are pictures that actually exist, not references to nothing.
  const stored = new Set((await store.byIndex('images', 'bookId', book.id)).map((i) => i.href));
  assert.ok(stored.has(look.endsPicture));
  assert.ok(stored.has(look.beginsPicture));
});

await t('a cut in prose still shows the words', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const id = await store.add('books', { title: 'Prose', fingerprint: 'prose-cut', addedAt: 1 });
  for (let i = 0; i < 2; i++) {
    await store.put('chapters', {
      bookId: id, index: i, title: `Ch ${i + 1}`, words: 20,
      html: `<p>Chapter ${i + 1} runs on for a little while and then stops.</p>`,
    });
  }
  const chapters = (await store.byIndex('chapters', 'bookId', id)).sort((a, b) => a.index - b.index);
  const look = library.previewCut(chapters, 1);
  assert.match(look.endsWith, /then stops\.$/);
  assert.equal(look.endsPicture, null);
});

await t('parts can be any size, not only equal ones', async () => {
  /* Cuts are placed one at a time and anywhere; dividing evenly is a
   * shortcut, not the mechanism. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const id = await store.add('books', { title: 'Uneven', fingerprint: 'uneven', addedAt: 1 });
  for (let i = 0; i < 15; i++) {
    await store.put('chapters', {
      bookId: id, index: i, title: `Chapter ${i + 1}`, words: 100, html: '<p>x</p>',
    });
  }

  const made = await library.fragmentBook(id, [1, 10, 12], { name: 'Uneven' });
  assert.deepEqual(made.map((m) => m.chapters), [1, 9, 2, 3]);

  // Out of order and with duplicates, since the interface is a set of taps.
  const again = await library.fragmentBook(id, [12, 1, 12, 10], { name: 'Again' });
  assert.deepEqual(again.map((m) => m.chapters), [1, 9, 2, 3]);

  // A cut at the very end still makes a part of one.
  const late = await library.fragmentBook(id, [14], { name: 'Late' });
  assert.deepEqual(late.map((m) => m.chapters), [14, 1]);
});

await t('a book of one chapter is divided by what is in it', async () => {
  /* A comic volume is usually one archive of three hundred pages and a
   * scraped novel is often one long chapter. Neither can be cut at a chapter
   * boundary, because there are none. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const id = await store.add('books', { title: 'Volume', fingerprint: 'vol-one', addedAt: 1 });
  const pages = Array.from({ length: 6 }, (_, i) => `<img data-img="p${i + 1}.png" alt=""/>`).join('');
  await store.put('chapters', { bookId: id, index: 0, title: 'Volume', words: 0, html: pages });
  for (let i = 0; i < 6; i++) {
    await store.put('images', {
      bookId: id, href: `p${i + 1}.png`, order: i, chapterIndex: 0, blob: new Blob([`x${i}`]),
    });
  }

  const units = library.unitsOf(pages);
  assert.equal(units.length, 6);
  assert.ok(units.every((u) => u.picture), 'the pages were not recognised');

  // The cut shows the pages on either side of it, as it does between chapters.
  const look = library.previewUnitCut(units, 3);
  assert.equal(look.endsPicture, 'p3.png');
  assert.equal(look.beginsPicture, 'p4.png');

  const made = await library.fragmentChapter(id, [2, 4], { name: 'Volume' });
  assert.deepEqual(made.map((m) => m.units), [2, 2, 2]);

  /* Each part carries only the pictures its own pages use -- copying them all
   * would give every part the whole volume's artwork. */
  const first = await store.byIndex('images', 'bookId', made[0].id);
  assert.deepEqual(first.map((i) => i.href), ['p1.png', 'p2.png']);
  assert.equal((await store.byIndex('images', 'bookId', made[2].id)).length, 2);
});

await t('one long chapter of prose divides at its paragraphs', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const id = await store.add('books', { title: 'Long', fingerprint: 'long-one', addedAt: 1 });
  await store.put('chapters', {
    bookId: id, index: 0, title: 'Long', words: 40,
    html: Array.from({ length: 5 },
      (_, i) => `<p>Paragraph ${i + 1} says something worth reading about.</p>`).join(''),
  });

  const made = await library.fragmentChapter(id, [2], { name: 'Long' });
  assert.deepEqual(made.map((m) => m.units), [2, 3]);

  // The words go with them, so progress and percentages still mean something.
  const part = (await store.byIndex('chapters', 'bookId', made[0].id))[0];
  assert.ok(part.words > 0);
  assert.match(part.html, /Paragraph 1/);
  assert.ok(!/Paragraph 3/.test(part.html), 'a part kept text belonging to the next');
});

await t('an even division is a starting point, not the answer', async () => {
  /* The case that matters: two parts where the first is longer than the
   * second. A fixed "every 10 chapters" cannot express it at all. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const id = await store.add('books', { title: 'Lopsided', fingerprint: 'lop', addedAt: 1 });
  for (let i = 0; i < 12; i++) {
    await store.put('chapters', {
      bookId: id, index: i, title: `Chapter ${i + 1}`, words: 100, html: '<p>x</p>',
    });
  }

  // Two parts, nine and three.
  const twoUneven = await library.fragmentBook(id, [9], { name: 'Lopsided' });
  assert.deepEqual(twoUneven.map((m) => m.chapters), [9, 3]);

  // Three parts, none of them the same size.
  const threeUneven = await library.fragmentBook(id, [7, 8], { name: 'Lopsided' });
  assert.deepEqual(threeUneven.map((m) => m.chapters), [7, 1, 4]);
});

await t('a comic divides at chapters and at pages', async () => {
  /* Both are wanted: chapter boundaries are how it was put together, and any
   * page is how volumes actually fall. */
  const JSZip = (await import('jszip')).default;
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
  const chapter = async (n) => {
    const zip = new JSZip();
    for (const page of [1, 2, 3, 4]) zip.file(`${page}.png`, png);
    return new File([await zip.generateAsync({ type: 'nodebuffer' })], `Chapter ${n}.zip`);
  };

  build.clear();
  await build.add([await chapter(1), await chapter(2), await chapter(3)]);
  const { book } = await build.build({ title: 'Comic' });

  const chapters = (await store.byIndex('chapters', 'bookId', book.id))
    .sort((a, b) => a.index - b.index);
  assert.equal(chapters.length, 3);

  // Every page, in order, each knowing the chapter it came from.
  const pages = library.pagesOf(chapters);
  assert.equal(pages.length, 12);
  assert.ok(pages[0].chapterTitle);

  // By chapter.
  const byChapter = await library.fragmentBook(book.id, [1], { name: 'Comic' });
  assert.deepEqual(byChapter.map((m) => m.chapters), [1, 2]);

  /* By page, with the cut falling inside chapter two. The part keeps its
     chapter structure rather than collapsing into one undifferentiated run. */
  const byPage = await library.fragmentPages(book.id, [6], { name: 'Comic' });
  assert.deepEqual(byPage.map((m) => m.pages), [6, 6]);
  assert.deepEqual(byPage.map((m) => m.chapters), [2, 2]);

  // And each part carries only its own pages, numbered against its chapters.
  for (const part of byPage) {
    const carried = await store.byIndex('images', 'bookId', part.id);
    assert.equal(carried.length, 6);
    assert.deepEqual([...new Set(carried.map((i) => i.chapterIndex))].sort(), [0, 1]);
  }
});

await t('dividing needs somewhere to divide', async () => {
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const id = await store.add('books', { title: 'Lone', fingerprint: 'lone', addedAt: 1 });
  await store.put('chapters', { bookId: id, index: 0, title: 'Only', words: 5, html: '<p>x</p>' });
  // One chapter holding one block: there is genuinely nowhere to cut.
  await assert.rejects(library.fragmentBook(id, [1], {}), /only one chapter/);
  await assert.rejects(library.fragmentChapter(id, [1], {}), /nothing in that chapter/);
});

await t('building needs something to build from', async () => {
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  build.clear();
  await assert.rejects(build.build({}), /Add something/);
});

console.log('writing files out');

await t('a book can be written back out as a real EPUB', async () => {
  // A book built here exists only inside this app, which is fine until you
  // want it somewhere else.
  const JSZip = (await import('jszip')).default;
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const epub = await import(new URL('../app/src/main/assets/www/js/epub.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);

  await library.importFiles([new File(
    [fs.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url))],
    'Written Out.epub')], {});
  const book = (await store.all('books')).find((b) => b.fingerprint?.startsWith('Written Out'));

  const { blob, name } = await epub.buildEpub(book.id);
  assert.match(name, /\.epub$/);

  const bytes = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(Buffer.from(reader.result));
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });

  const archive = await JSZip.loadAsync(bytes);
  // The mimetype entry has to come first and be stored uncompressed: it is a
  // rule about the archive rather than its contents, and a reader that checks
  // will reject the file without it.
  assert.equal(Object.keys(archive.files)[0], 'mimetype');
  assert.equal(await archive.file('mimetype').async('string'), 'application/epub+zip');
  assert.ok(archive.file('META-INF/container.xml'));
  assert.ok(archive.file('OEBPS/nav.xhtml'));

  // And it reads back: the strongest check available here is our own
  // importer, which is the same one that reads everything else.
  const again = await parse.parse(new File([bytes], name));
  assert.equal(again.title, book.title);
  assert.equal(again.chapters.length, 2);
  assert.match(parse.chapterHtml(again.chapters[0]), /harbour kept its own accounts/);
});

await t('a Japanese web novel is written out as it reads: furigana, emphasis dots, its blank lines its spacing', async () => {
  const JSZip = (await import('jszip')).default;
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const epub = await import(new URL('../app/src/main/assets/www/js/epub.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  // As a Kakuyomu episode is: a line to a paragraph, empty ones between its beats.
  const page = new DOMParser().parseFromString(`<div class="widget-episodeBody js-episode-body">${[
    '<p id="p1">　<ruby><rb>魔法</rb><rp>（</rp><rt>まほう</rt><rp>）</rp></ruby>の国。</p>',
    '<p id="p2" class="blank"><br /></p>',
    '<p id="p3">「<em class="emphasisDots"><span>本</span><span>当</span></em>に？」</p>',
    '<p id="p4"><ruby>剣<rt>つるぎ</rt></ruby>を抜く。</p>',
    ...Array.from({ length: 10 }, (_, i) => (i % 3 === 2 ? '<p class="blank"><br /></p>' : `<p>　彼は歩いた、${i}。</p>`)),
  ].join('')}</div>`, 'text/html');
  const { html, text } = parse.readChapter(page.querySelector('.widget-episodeBody'), () => null);
  // Furigana kept as ruby, its brackets written round every reading alike; its reading not counted as words.
  assert.match(html, /<ruby><rb>魔法<\/rb><rp>（<\/rp><rt>まほう<\/rt><rp>）<\/rp><\/ruby>/);
  assert.match(html, /<ruby>剣<rp>（<\/rp><rt>つるぎ<\/rt><rp>）<\/rp><\/ruby>/);
  assert.ok(!/まほう|つるぎ/.test(text), 'the reading counted as words');
  // Emphasis dots kept as dots, not italics.
  assert.match(html, /<em class="dots"><span>本<\/span><span>当<\/span><\/em>/);
  assert.equal(parse.spacedByLines(html), true);
  assert.equal(parse.spacedByLines('<p>One.</p><p>Two.</p>'.repeat(10)), false);

  const bookId = await store.add('books', { title: '魔法の国', lang: 'ja', addedAt: Date.now() });
  await store.put('chapters', { bookId, index: 0, title: '第1話　始まり', html, words: 40 });
  const { blob } = await epub.buildEpub(bookId);
  const bytes = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(Buffer.from(reader.result));
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });
  const archive = await JSZip.loadAsync(bytes);
  const chapter = await archive.file('OEBPS/text/ch0001.xhtml').async('string');
  assert.match(chapter, /xml:lang="ja"/);
  assert.match(chapter, /<section epub:type="chapter" class="lines">/);
  assert.match(chapter, /<rt>まほう<\/rt>/);
  assert.match(chapter, /<em class="dots">/);
  const css = await archive.file('OEBPS/style.css').async('string');
  assert.match(css, /section\.lines p \{ margin: 0; text-indent: 0; \}/);
  assert.match(css, /em\.dots \{ font-style: normal;[^}]*text-emphasis: filled sesame/);
  assert.match(css, /rt \{ font-size: 0\.5em; \}/);
  await store.deleteBook(bookId);
});

await t('every file in a written book is in its manifest -- its stylesheet too', async () => {
  /* style.css was written, and every chapter linked to it, but the manifest never
   * listed it: EpubCheck failed every exported book on it, and a strict reader may
   * leave an undeclared stylesheet out. Each file in the zip, but the two every
   * EPUB has outside it, is now listed, and each listed one is there. */
  const JSZip = (await import('jszip')).default;
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const epub = await import(new URL('../app/src/main/assets/www/js/epub.js', import.meta.url).href);
  const bookId = await store.add('books', { title: 'Declared', addedAt: Date.now(),
    coverBlob: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], { type: 'image/jpeg' }) });
  for (let i = 0; i < 3; i++) await store.put('chapters', { bookId, index: i, title: `Chapter ${i + 1}`, html: `<p>Words of chapter ${i + 1}.</p>`, words: 4 });
  const { blob } = await epub.buildEpub(bookId);
  const bytes = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(Buffer.from(reader.result));
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });
  const archive = await JSZip.loadAsync(bytes);
  const opf = await archive.file('OEBPS/content.opf').async('string');
  assert.match(opf, /<item id="css" href="style\.css" media-type="text\/css"\/>/);
  const listed = [...opf.matchAll(/<item [^>]*href="([^"]+)"/g)].map((m) => `OEBPS/${m[1]}`).sort();
  const inZip = Object.keys(archive.files).filter((name) => !archive.files[name].dir
    && !['mimetype', 'META-INF/container.xml', 'OEBPS/content.opf'].includes(name)).sort();
  assert.deepEqual(listed, inZip);
  // Ids once each.
  const ids = [...opf.matchAll(/<item id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  await store.deleteBook(bookId);
});

await t('a written book is compressed', async () => {
  /* An EPUB is a zip, and a zip that stores rather than deflates is just a
   * container: a book came out roughly the size of its own markup. The
   * repeated per-chapter boilerplate compresses to almost nothing, which is
   * what made a book of thousands of short chapters so much worse than one of
   * ten long ones. */
  const JSZip = (await import('jszip')).default;
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);
  const epub = await import(new URL('../app/src/main/assets/www/js/epub.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);

  // A great many short chapters: the shape that suffered most.
  let text = '';
  let n = 1;
  while (text.length < 600 * 1024) {
    text += `Chapter ${n++}\n\n`
      + 'The wall ran on into the rain and she counted the lamps beneath it. '.repeat(12)
      + '\n\n';
  }
  const source = new File([text], 'Compressed.txt');
  await library.importFiles([source], {});
  const book = (await store.all('books')).find((b) => b.fingerprint?.startsWith('Compressed'));

  const chapters = await store.byIndex('chapters', 'bookId', book.id);
  assert.ok(chapters.length > 100, `only ${chapters.length} chapters`);

  const { blob, name } = await epub.buildEpub(book.id);
  assert.ok(blob.size < source.size * 0.6,
    `${blob.size} bytes out of ${source.size} in — it is not being compressed`);

  const bytes = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(Buffer.from(reader.result));
    reader.onerror = reject;
    reader.readAsArrayBuffer(blob);
  });
  const archive = await JSZip.loadAsync(bytes);

  /* The mimetype entry is the exception and must stay uncompressed and
     first, or a reader that checks will reject the file. */
  assert.equal(Object.keys(archive.files)[0], 'mimetype');
  assert.equal(await archive.file('mimetype').async('string'), 'application/epub+zip');

  // And it is still a book, not just a smaller file.
  const again = await parse.parse(new File([bytes], name));
  assert.equal(again.chapters.length, chapters.length);
  assert.match(parse.chapterHtml(again.chapters[0]), /counted the lamps/);
});

await t('pictures are stored rather than deflated again', () => {
  /* JPEG, PNG and WebP are compressed already. Deflating them costs real time
   * on a phone and saves a fraction of a percent, and for a comic that time
   * is most of the export. */
  const source = read('app/src/main/assets/www/js/epub.js');
  assert.match(source, /const PICTURE = \{ compression: 'STORE' \}/);
  // `written` rather than `image.blob`: a smaller copy substitutes a
  // downscaled blob here, and either way it is stored, never deflated.
  assert.match(source, /zip\.file\(`OEBPS\/\$\{name\}`, written, PICTURE\)/);
  // The cover too, under a name that says what kind of picture it is.
  assert.match(source, /zip\.file\(`OEBPS\/\$\{coverName\}`, book\.coverBlob, PICTURE\)/);
  // While the markup says DEFLATE rather than relying on the default alone.
  assert.match(source, /const TEXT = \{ compression: 'DEFLATE'/);
});

await t('a picture that cannot be written costs its place, not the book', () => {
  // A record whose data did not survive, or a blob the archive will not take.
  const source = read('app/src/main/assets/www/js/epub.js');
  assert.match(source, /typeof image\.blob\?\.size !== 'number'/);
  // Leaving it unnamed is also what drops its reference from the markup, so
  // nothing points at a picture the file does not contain.
  assert.match(source, /if \(!target\) return ''/);
});

await t('files leave in pieces, not in one', () => {
  // Handing a file over whole means holding it three times at the peak, which
  // is what killed the app when files came the other way.
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /const EXPORT_CHUNK/);
  assert.match(app, /if \(!\(await sendPiece\(bridge, handle, piece\)\)\) \{/);
  assert.match(app, /if \(!\(await sendPiece\(bridge, handle, chunk\.subarray\(0, fill\)\)\)\) throw failed\(\);/);
  assert.match(app, /return bridge\.appendExport\(handle, await blobBase64\(new Blob\(\[bytes\]\)\)\);/);
  // Turned to text by the browser, not a character at a time in script.
  assert.match(app, /reader\.readAsDataURL\(blob\);/);
  assert.ok(!/function base64Of\(/.test(app), 'the script-side base64 is still there');
  const bridge = read('app/src/main/java/com/grimoire/ereader/GrimoireBridge.java');
  assert.match(bridge, /public boolean appendExport/);
  // Saving somewhere chosen, not only handing it to whatever app will take
  // it: a backup belongs in a folder that can be found again.
  const main = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');
  assert.match(main, /ACTION_CREATE_DOCUMENT/);
  assert.match(main, /void offerExport/);
  const panels = read('app/src/main/assets/www/js/panels.js');
  assert.match(panels, /Save a backup/);
  assert.match(panels, /Send a copy/);
});

await t('a picture\'s size is read from its first bytes, in every common format', async () => {
  const png = new Uint8Array(PNG);
  assert.deepEqual(blobs.sizeFromBytes(png), { width: 1, height: 1 });
  const gif = new Uint8Array([...Buffer.from('GIF89a'), 0x20, 0x03, 0x58, 0x1b, 0, 0]);
  assert.deepEqual(blobs.sizeFromBytes(gif), { width: 800, height: 7000 });
  // A JPEG with an APP0 segment before its frame header.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0),
    0xff, 0xc2, 0x00, 0x11, 0x08, 0x13, 0x88, 0x02, 0xb2, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  assert.deepEqual(blobs.sizeFromBytes(jpeg), { width: 690, height: 5000 });
  const vp8x = new Uint8Array(40);
  vp8x.set(Buffer.from('RIFF'), 0); vp8x.set(Buffer.from('WEBP'), 8); vp8x.set(Buffer.from('VP8X'), 12);
  vp8x.set([719 & 0xff, 719 >> 8, 0], 24); vp8x.set([3999 & 0xff, 3999 >> 8, 0], 27);
  assert.deepEqual(blobs.sizeFromBytes(vp8x), { width: 720, height: 4000 });
  assert.equal(blobs.sizeFromBytes(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), null);
  // AVIF, by its 'ispe' box.
  const avif = new Uint8Array(64);
  avif.set(Buffer.from('ftypavif'), 4);
  avif.set(Buffer.from('ispe'), 30);
  avif.set([0, 0, 0x02, 0xb2, 0, 0, 0x17, 0x70], 38);
  assert.deepEqual(blobs.sizeFromBytes(avif), { width: 690, height: 6000 });
  // Unknown and not to be decoded: nothing, at once.
  assert.deepEqual(await blobs.pictureSize(new window.Blob([new Uint8Array(12)]), { decode: false }), { width: 0, height: 0 });
  // Through a Blob, as the reader asks.
  const got = await blobs.pictureSize(new window.Blob([gif], { type: 'image/gif' }));
  assert.deepEqual(got, { width: 800, height: 7000 });
});

await t('a book of two or more long strips opens scrolling at the width, and goes back when put down', async () => {
  const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);
  // Twice as tall for its width as a 20:9 phone.
  assert.ok(Math.abs(reader.STRIP_SHAPE - 40 / 9) < 1e-9);
  const sized = (list) => list.map(([width, height], order) => ({ order, blob: { width, height } }));
  const size = async (b) => b;
  // Pages of a comic, a photograph, a phone-shaped screenshot: none of them.
  assert.equal(await reader.tallStrips(sized([[800, 1200], [1080, 2400], [1200, 800], [690, 3000]]), { size }), false);
  // One strip is a book with a long picture in it, not a webtoon.
  assert.equal(await reader.tallStrips(sized([[800, 1200], [690, 5000]]), { size }), false);
  assert.equal(await reader.tallStrips(sized([[800, 1200], [690, 5000], [720, 9000]]), { size }), true);
  // A thin rule drawn as a picture is tall, and not a strip.
  assert.equal(await reader.tallStrips(sized([[20, 900], [30, 2000], [690, 5000]]), { size }), false);
  // Stops looking once it has two.
  let looked = 0;
  const counting = async (b) => { looked += 1; return b; };
  await reader.tallStrips(sized(Array.from({ length: 400 }, () => [690, 5000])), { size: counting });
  assert.ok(looked < 20, `looked at ${looked}`);
  // Bounded in time: a slow book still opens.
  const slow = (b) => new Promise((r) => setTimeout(() => r(b), 40));
  const began = Date.now();
  await reader.tallStrips(sized(Array.from({ length: 400 }, () => [800, 1200])), { size: slow, within: 200 });
  assert.ok(Date.now() - began < 600);

  // Tall but mostly blank -- white, black or see-through for more than 40% -- is no strip.
  assert.equal(reader.BLANK_LIMIT, 0.4);
  const tall2 = sized([[690, 5000], [690, 6000]]);
  assert.equal(await reader.tallStrips(tall2, { size, blank: async () => 0.5 }), false);
  assert.equal(await reader.tallStrips(tall2, { size, blank: async () => 0.4 }), true);
  let looks = 0;
  await reader.tallStrips(sized([[800, 1200], [690, 5000], [690, 6000]]), { size, blank: async () => { looks += 1; return 0; } });
  assert.equal(looks, 2, 'a picture not tall was decoded to look for blanks');
  // Rows in RGBA, 48 across: a row is blank when nearly all of it is white, black or see-through,
  // and only a run of them a quarter of the width tall is a patch.
  const W = 48;
  const rows = (kinds) => {
    const data = new Uint8ClampedArray(W * kinds.length * 4);
    kinds.forEach((kind, y) => {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 4;
        const [r, g, b, a] = kind === 'white' ? [250, 250, 250, 255] : kind === 'black' ? [5, 5, 5, 255]
          : kind === 'clear' ? [0, 0, 0, 0] : [(x * 37) % 200 + 30, 90, 140, 255];
        data.set([r, g, b, a], i);
      }
    });
    return [data, W, kinds.length];
  };
  const run = (kind, n) => Array(n).fill(kind);
  assert.equal(reader.blankRowsShare(...rows([...run('art', 50), ...run('white', 50)])), 0.5);
  assert.equal(reader.blankRowsShare(...rows([...run('black', 30), ...run('art', 40), ...run('clear', 30)])), 0.6);
  // Thin gaps -- between lines of speech -- are no patch, however many.
  assert.equal(reader.blankRowsShare(...rows(Array.from({ length: 100 }, (_, i) => (i % 4 ? 'white' : 'art')))), 0);
  assert.equal(reader.blankRowsShare(...rows(run('art', 100))), 0);

  // More pictures than words, in any language -- and titles and markup are not words.
  assert.equal(reader.countBodyWords(reader.bodyText('<h2>Chapter One: The Long Title Of It</h2><figure><img src="a.jpg" alt="Page one of many"></figure>')), 0);
  assert.equal(reader.countBodyWords(reader.bodyText('<p>He <b>went</b> home.</p>')), 3);
  // Chinese and Japanese have no spaces; a sentence is not one word.
  assert.ok(reader.countBodyWords(reader.bodyText('<p>他慢慢地走回了家，没有说一句话。</p>')) >= 6);
  assert.ok(reader.countBodyWords(reader.bodyText('<p>彼はゆっくりと家に帰った。</p>')) >= 4);
  assert.ok(reader.countBodyWords(reader.bodyText('<p>ผมกลับบ้านแล้ว</p>')) >= 3);
  assert.equal(reader.countBodyWords(reader.bodyText('<p>그는 집으로 돌아갔다</p>')), 3);
  const chapters = (...bodies) => bodies.map((html, index) => ({ index, html }));
  assert.equal(await reader.mostlyPictures(chapters('<h1>第一话</h1>', '<h1>第二话</h1><p>啊！</p>'), 40), true);
  assert.equal(await reader.mostlyPictures(chapters('<p>他慢慢地走回了家，没有说一句话。</p>'), 5), false);
  assert.equal(await reader.mostlyPictures(chapters('<p>one two three</p>'), 3), false);
  assert.equal(await reader.mostlyPictures(chapters('<p>one two</p>'), 3), true);
  assert.equal(await reader.mostlyPictures(chapters('<h1>Only a title</h1>'), 0), false);

  const src = read('app/src/main/assets/www/js/reader.js');
  // Pictures are only measured for a book that is mostly pictures.
  assert.match(src, /const pictures = mostlyPictures\(state\.chapters, pictured\.length\);\s+const tall = pictures\.then\(\(yes\) => \(yes \? tallStrips\(pictured\) : false\)\);/);
  // Checked while the book opens -- started before the layout is read, waited for before it is applied.
  assert.match(src, /const pictures = mostlyPictures\([\s\S]{0,200}store\.layoutFor\(bookId\)[\s\S]{0,200}applyLayout\(state\.layout, settings\);\s+holdForStrips\(await tall, settings\);/);
  // Never saved: the settings stay what they were.
  const hold = src.slice(src.indexOf('function holdForStrips'), src.indexOf('export async function releaseStrips'));
  assert.doesNotMatch(hold, /saveSettings/);
  assert.match(hold, /body\.dataset\.images = 'width'/);
  // Its mode is no longer forced to scrolling here: it is the one remembered for strips (takeModeFor).
  assert.doesNotMatch(hold, /state\.mode = /);
  assert.match(src, /const MODE_FIRST = \{ text: 'paged', pictures: 'paged', strips: 'scroll' \};/);
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /if \(wasInBook && !inBook\) reader\.releaseStrips\(\)/);
  // A theme change while reading does not undo the width.
  assert.match(read('app/src/main/assets/www/js/theme.js'), /dataset\.images = document\.body\.dataset\.imagesHeld \|\| settings\.imageFit/);
  // Choosing a fit or a mode by hand is the reader's own, and kept.
  for (const file of ['screens.js', 'panels.js']) {
    assert.match(read(`app/src/main/assets/www/js/${file}`), /delete document\.body\.dataset\.imagesHeld;/);
  }
  // Chosen in a book of strips: kept for strips, and nothing switched back on leaving it unless it differs from text's.
  assert.match(src, /state\.held = !!state\.book && kind !== 'text' && mode !== modeFor\(settings, 'text'\);/);
});

console.log(`\n${pass} assertions passed`);
