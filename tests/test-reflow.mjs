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

/* Reader behaviour, in its own file and so its own process.
 *
 * The reader is a single module holding a single book, rendering into one
 * DOM. Tests that open books therefore tread on each other: measurements one
 * relies on are pulled out from under it by work still settling in another,
 * and a book opened anywhere re-applies its layout over whatever mode was
 * set. These passed alone and failed in company, which is a fact about
 * sharing a file rather than about the reader.
 */

let pass = 0;
const t = async (name, fn) => { await fn(); console.log('  ok  ' + name); pass++; };

await (async () => {
  /* The mode has to outlast the book it was chosen on. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?modes`);

  const make = async (title) => {
    const id = await store.add('books', { title, fingerprint: title, addedAt: 1 });
    await store.put('chapters', { bookId: id, index: 0, title: 'One', html: '<p>x</p>', words: 5 });
    return id;
  };

  await t('a mode chosen on one book applies to the next', async () => {
    const a = await make('First');
    const b = await make('Second');
    reader.init({ onChange() {} });

    await reader.open(a);
    assert.equal(reader.state.mode, 'paged');

    await reader.setMode('scroll');
    assert.equal((await store.settings()).readingMode, 'scroll', 'the choice was not saved');

    // The book it was never chosen on.
    await reader.open(b);
    assert.equal(reader.state.mode, 'scroll');

    // And still there on returning to the first.
    await reader.open(a);
    assert.equal(reader.state.mode, 'scroll');
  });
})();

await (async () => {
  /* Highlights could not be created at all until text became selectable --
   * the store, the Highlights tab and the data model were all there, waiting
   * for a way to make one. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?marks`);

  const id = await store.add('books', { title: 'Marked', fingerprint: 'mk', addedAt: 1 });
  await store.put('chapters', {
    bookId: id, index: 0, title: 'One', words: 20,
    html: '<p>The quick brown fox jumps over the lazy dog.</p><p>A second paragraph.</p>',
  });

  reader.init({ onChange() {} });
  await reader.open(id);

  await t('a highlight is made from a selection and survives a re-render', async () => {
    const paragraph = document.querySelector('#page-flow p');
    const range = document.createRange();
    range.setStart(paragraph.firstChild, 4);
    range.setEnd(paragraph.firstChild, 19);          // "quick brown fox"
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);

    const found = reader.selectionRange();
    assert.ok(found, 'the selection was not recognised');
    assert.equal(found.text, 'quick brown fox');
    assert.equal(found.anchor, 4);

    await reader.addMark(found, 'underline', 'green', 'compare with chapter 9');

    const painted = document.querySelector('#page-flow mark.hl');
    assert.ok(painted, 'the mark was not drawn');
    assert.equal(painted.textContent, 'quick brown fox');
    assert.ok(painted.classList.contains('hl-underline'));
    assert.ok(painted.classList.contains('hl-green'));
    assert.equal(painted.dataset.note, 'compare with chapter 9');
  });

  await t('it comes back when the chapter is loaded again', async () => {
    await reader.open(id);
    const painted = document.querySelector('#page-flow mark.hl');
    assert.ok(painted, 'the mark did not survive reopening');
    assert.equal(painted.textContent, 'quick brown fox');
  });

  await t('removing one takes it off the page', async () => {
    const stored = (await store.byIndex('marks', 'bookId', id))
      .filter((m) => m.kind === 'highlight');
    assert.equal(stored.length, 1);
    await reader.removeMark(stored[0].id);
    assert.equal(document.querySelector('#page-flow mark.hl'), null);
  });

  /* Selecting by character offset into the chapter, the way the reader
     addresses text.
     Two things make the obvious approach wrong: painting a mark replaces the
     whole section, so a node held from before is detached; and once part of a
     paragraph is marked its first child is a <mark> element rather than a
     text node, so offsets into it mean nothing. */
  const pickIn = (from, to) => {
    const section = document.querySelector('#page-flow .chapter') || document.getElementById('page-flow');
    const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let at = 0;
    let node;
    while ((node = walker.nextNode())) {
      nodes.push({ node, start: at, length: node.nodeValue.length });
      at += node.nodeValue.length;
    }
    const locate = (offset) => {
      const entry = nodes.find((n) => offset >= n.start && offset <= n.start + n.length);
      return [entry.node, offset - entry.start];
    };
    const range = document.createRange();
    range.setStart(...locate(from));
    range.setEnd(...locate(to));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return reader.selectionRange();
  };

  await t('two marks that touch become one', async () => {
    // Marking a sentence, then the next, then the next leaves three ranges
    // that are really one passage -- and they render with seams where the
    // gaps fall.
    const pick = pickIn;

    await reader.addMark(pick(0, 9), 'highlight', 'yellow');    // "The quick"
    await reader.addMark(pick(10, 19), 'highlight', 'yellow');  // "brown fox"

    const marks = reader.marksInOrder();
    assert.equal(marks.length, 1, 'the two were not joined');
    assert.equal(marks[0].anchor, 0);
    assert.equal(marks[0].end, 19);
  });

  await t('marks that disagree are left alone', async () => {
    // A different colour is saying something different about the words.
    await reader.addMark(pickIn(20, 25), 'underline', 'blue');
    assert.equal(reader.marksInOrder().length, 2);
  });

  await t('a phrase can be split out of a longer mark', async () => {
    for (const mark of reader.marksInOrder()) await reader.removeMark(mark.id);

    await reader.addMark(pickIn(0, 30), 'highlight', 'yellow');

    // A phrase inside it.
    const found = pickIn(4, 9);
    const around = reader.markAround(found);
    assert.ok(around, 'the surrounding mark was not recognised');

    await reader.splitMark(around, found, 'box', 'green');
    const after = reader.marksInOrder();
    assert.equal(after.length, 3, 'the remainder was not kept');
    assert.deepEqual(after.map((m) => m.style), ['highlight', 'box', 'highlight']);
  });

  await t('stepping moves between marks without opening a list', async () => {
    const all = reader.marksInOrder();
    const second = await reader.stepToMark(all[0].id, 1);
    assert.equal(second.id, all[1].id);
    // And wraps rather than stopping at the end.
    const wrapped = await reader.stepToMark(all[all.length - 1].id, 1);
    assert.equal(wrapped.id, all[0].id);
  });

  await t('density is a setting the reader keeps to hand', async () => {
    await reader.setMarkDensity('hidden');
    assert.equal(document.body.dataset.marks, 'hidden');
    assert.equal((await store.settings()).markDensity, 'hidden');
    await reader.setMarkDensity('full');
  });
})();

await (async () => {
  /* Arriving at a chapter is not a measurement.
   *
   * loadChapter worked the page out from where the anchor's rectangle landed,
   * which needs the column layout to have settled. On arrival it sometimes
   * has not, and a result that comes back too large is clamped to the last
   * page -- so going forward landed at the end of the new chapter. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?arrival`);

  const id = await store.add('books', { title: 'Arrival', fingerprint: 'arr', addedAt: 1 });
  for (let i = 0; i < 4; i++) {
    await store.put('chapters', {
      bookId: id, index: i, title: `Ch ${i}`, words: 100,
      html: `<p>Chapter ${i} says something.</p>`.repeat(20),
    });
  }

  reader.init({ onChange() {} });
  await reader.open(id);

  await t('moving forward lands on the first page of the next chapter', async () => {
    await reader.setMode('paged');
    await reader.goTo({ chapter: 1, anchor: 0 });

    // The state a chapter is in before its layout has settled: a page count
    // left over from somewhere else.
    reader.state.pageCount = 9;
    reader.goToPage(8);
    assert.equal(reader.state.page, 8);

    await reader.nextChapter();
    assert.equal(reader.state.chapterIndex, 2);
    assert.equal(reader.state.page, 0, 'it arrived somewhere other than the beginning');
  });

  await t('a page that never measured cannot clamp to "the last page"', () => {
    // Math.min(page, pageCount - 1) with a count of zero puts every arrival
    // at -1, and with NaN it puts it anywhere at all.
    const source = read('app/src/main/assets/www/js/reader.js');
    assert.match(source, /Number\.isFinite\(state\.pageCount\) && state\.pageCount > 0/);
    assert.match(source, /Number\.isFinite\(page\) \? page : 0/);
  });
})();

await (async () => {
  /* Showing or hiding the chrome re-flows the text, and for a frame or two
   * the flow has no width. Measured then, a chapter of forty pages comes back
   * as one, and the position -- clamped to what exists -- lands on page one.
   * A tap in the middle of the screen did that every time. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?chrome`);

  const id = await store.add('books', { title: 'Chrome', fingerprint: 'chr', addedAt: 1 });
  for (let i = 0; i < 3; i++) {
    await store.put('chapters', {
      bookId: id, index: i, title: `Ch ${i}`, words: 400,
      html: Array.from({ length: 40 }, (_, p) => `<p>Chapter ${i} paragraph ${p}.</p>`).join(''),
    });
  }

  reader.init({ onChange() {} });
  await reader.open(id);

  await t('toggling the chrome does not move the reader', async () => {
    await reader.setMode('paged');
    // A measured page count, and nothing measurable afterwards — which is the
    // state a page is in while the chrome animates.
    reader.state.pageCount = 12;
    reader.goToPage(7);
    assert.equal(reader.state.page, 7);

    for (let tap = 0; tap < 3; tap++) {
      reader.cycleChrome();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(reader.state.page, 7, `a tap moved the reader to page ${reader.state.page}`);
      assert.equal(reader.state.pageCount, 12, 'the page count was thrown away');
    }
  });

  await t('an unmeasurable page is not page one', () => {
    // Null rather than zero, and the difference is the whole bug: every
    // caller took "could not measure" as "the beginning".
    const source = read('app/src/main/assets/www/js/reader.js');
    assert.match(source, /function pageAtAnchor[\s\S]{0,900}return null;/);
    assert.match(source, /pageAtAnchor\(anchor, chapter\) \?\? state\.page/);
    // A chapter being opened does start at its beginning; a re-flow does not.
    assert.match(source, /pageAtAnchor\(anchor\) \?\? 0/);
    assert.match(source, /if \(width <= 0\) return;/);
  });
})();

await (async () => {
  /* Position is kept as a character offset into the chapter, which is right
   * for prose and meaningless for a comic: every page is offset zero, so a
   * book of pictures always reopened at its first page however far through it
   * you were. */
  const JSZip = (await import('jszip')).default;
  globalThis.JSZip = JSZip;
  window.JSZip = JSZip;

  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const build = await import(new URL('../app/src/main/assets/www/js/build.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?pictures`);

  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');
  const chapter = async (n) => {
    const zip = new JSZip();
    for (let page = 1; page <= 8; page++) {
      zip.file(`${String(page).padStart(3, '0')}.png`, png);
    }
    return new File([await zip.generateAsync({ type: 'nodebuffer' })], `Chapter ${n}.zip`);
  };

  build.clear();
  await build.add([await chapter(1), await chapter(2), await chapter(3)]);
  const { book } = await build.build({ title: 'Pictures' });

  reader.init({ onChange() {} });

  await t('a book of pictures is measured in pictures', async () => {
    /* The estimate works from word counts, and a comic has none -- so every
     * chapter counted as one page, the total came to less than the page being
     * read, and the percentage saturated at a hundred before the first page
     * was turned. */
    await reader.open(book.id);
    assert.ok(reader.state.totalPages > 3,
      `a three-chapter comic totalled ${reader.state.totalPages} pages`);
    assert.ok(reader.percent() < 0.5, `it opened at ${Math.round(reader.percent() * 100)}%`);
  });

  await t('a book of pictures reopens where it was left', async () => {
    await reader.goTo({ chapter: 1, anchor: 0 });
    reader.state.pageCount = 8;
    reader.goToPage(5);
    await new Promise((r) => setTimeout(r, 150));
    await reader.pauseSession();

    const saved = await store.get('positions', book.id);
    assert.equal(saved.chapterIndex, 1);
    assert.equal(saved.page, 5);

    await reader.open(book.id);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(reader.state.chapterIndex, 1);
    assert.equal(reader.state.page, 5, `it reopened on page ${reader.state.page}`);
  });

  await t('a book of pictures with a heading in the chapter reopens where it was left', async () => {
    /* The page was looked at only for a chapter with no text at all: a
     * heading -- "Episode 2" -- and the book reopened at the chapter's first
     * picture, which was then saved as the place. */
    const chapters = await store.byIndex('chapters', 'bookId', book.id);
    const second = chapters.find((c) => c.index === 1);
    await store.put('chapters', { ...second, html: `<h2>Episode 2</h2>${second.html}` });
    await store.put('positions', { bookId: book.id, chapterIndex: 1, anchor: 0, page: 5, updatedAt: Date.now() });

    await reader.open(book.id);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(reader.state.chapterIndex, 1);
    assert.equal(reader.state.page, 5, `it reopened on page ${reader.state.page}`);
  });

  await t('a picture kept that cannot be measured falls back to the page, and saving goes on after', async () => {
    await store.put('positions', {
      bookId: book.id, chapterIndex: 1, anchor: 0, page: 4, updatedAt: Date.now(),
      picture: { picture: 3, within: 0.5 },
    });
    await reader.open(book.id);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(reader.state.page, 4, `it reopened on page ${reader.state.page}`);

    // The hold kept while the picture is gone back to is let go: the next page is saved.
    reader.state.pageCount = 8;
    reader.goToPage(6);
    await reader.pauseSession();
    const saved = await store.get('positions', book.id);
    assert.equal(saved.page, 6, `it saved page ${saved.page}`);
  });

  await t('a picture kept that is no number is no place', async () => {
    await store.put('positions', {
      bookId: book.id, chapterIndex: 1, anchor: 0, page: 2, updatedAt: Date.now(),
      picture: { picture: 'x', within: null },
    });
    await reader.open(book.id);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(reader.state.page, 2);
  });
})();

await (async () => {
  /* A page is one column of a fixed width and the viewport clips what leaves
   * it. Fit height, Original and Smart all allow a picture to be wider than
   * that -- the point of them, and fine in scroll mode where the flow can
   * scroll sideways. In paged mode the overflow is cut off and the picture
   * disappears entirely rather than partly, so the mode looks broken. */
  const css = fs.readFileSync(
    new URL('../app/src/main/assets/www/css/app.css', import.meta.url), 'utf8');

  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const picture = document.createElement('img');
  document.getElementById('page-flow').appendChild(picture);

  const fitted = (mode, fit, className = '') => {
    document.body.dataset.mode = mode;
    document.body.dataset.images = fit;
    picture.className = className;
    const computed = window.getComputedStyle(picture);
    return { maxWidth: computed.maxWidth, maxHeight: computed.maxHeight };
  };

  await t('no picture can escape the page in paged mode', () => {
    /* Every fitting either holds the picture to the page, or holds its box to
     * the page and lets the picture pan inside it. Sized against the page
     * itself (--page-h), not against 88% of the screen: with the reader's bars
     * up the page is shorter than that and a picture ran off its bottom; with
     * them down it is taller, and a band of it went unused. */
    const box = document.createElement('span');
    box.className = 'pic';
    picture.replaceWith(box);
    box.appendChild(picture);
    for (const fit of ['screen', 'width', 'height', 'stretch', 'original', 'smart']) {
      for (const shape of ['', 'landscape', 'tall']) {
        if (shape && fit !== 'smart') continue;
        const { maxWidth, maxHeight } = fitted('paged', fit, shape);
        const img = window.getComputedStyle(picture);
        const outside = window.getComputedStyle(box);
        const held = /--page-h/.test(`${maxHeight} ${img.height}`) && /100%|min\(100%/.test(`${maxWidth} ${img.width}`);
        const pans = outside.overflow === 'auto' && /--page-h/.test(outside.maxHeight);
        assert.ok(held || pans, `${fit}${shape ? ` (${shape})` : ''} lets a picture out of the page`);
      }
    }
    box.replaceWith(picture);
  });

  await t('a picture fills the width of the screen, not the width of the text', () => {
    // The text's side margins framed every picture in empty page.
    assert.match(css, /\.page-flow \.pic \{[^}]*margin: \.5em calc\(-1 \* var\(--read-margin-r\)\) \.5em calc\(-1 \* var\(--read-margin-l\)\);/);
    // And Fit screen is sized from the picture's own shape, so it fills the
    // page whichever way it runs out of room first.
    assert.match(css, /\[data-images="screen"\] \.page-flow img \{[^}]*width: min\(100%, calc\(var\(--page-h, 88vh\) \* var\(--ar/);
    const js = read('app/src/main/assets/www/js/reader.js');
    assert.match(js, /flow\.style\.setProperty\('--page-h'/);
    assert.match(js, /img\.style\.setProperty\('--ar'/);
    // Small pictures -- ornaments, dividers -- keep their own size.
    assert.match(css, /\.page-flow img\.small \{/);
  });

  await t('colour pages can be shown in grey, and put back', () => {
    /* CSS grayscale() is the luminance conversion worth having: the
     * specification defines it with the same coefficients (0.2126 R, 0.7152 G,
     * 0.0722 B), so this is not a naive desaturation. What it does not do is
     * replace the contrast that was carried by hue -- hence the later
     * settings. */
    const greyed = (mode) => {
      document.body.dataset.grey = mode;
      document.body.dataset.mode = 'paged';
      document.body.dataset.images = 'screen';
      return window.getComputedStyle(picture).filter || 'none';
    };

    assert.equal(greyed('off'), 'none');

    /* The conversion itself is a filter now, not CSS grayscale(), because
     * which conversion to use is measured per book: luminance is the default
     * and the wrong answer often enough to matter. */
    assert.match(greyed('plain'), /url\(#greymix\)/);

    // Contrast lifted, because grey alone flattens a coloured page.
    assert.match(greyed('contrast'), /url\(#greymix\) contrast\(/);

    /* And the edges put back, greying first: sharpening in colour exaggerates
     * chroma noise the greying would then average away. */
    const crisp = greyed('crisp');
    assert.match(crisp, /^url\(#greymix\)/);
    assert.match(crisp, /url\(#crisp\)$/);

    document.body.dataset.grey = 'off';
  });

  await t('the e-ink preset uses every level the panel has', () => {
    /* Raising contrast linearly clips both ends, and on sixteen levels losing
     * three to black is a fifth of the range. The preset sets a black and a
     * white point instead, lifts the midtones, and picks the sixteen levels
     * itself rather than letting the panel dither them. */
    document.body.dataset.grey = 'eink';
    assert.match(window.getComputedStyle(picture).filter, /url\(#eink\)/);

    const html = read('app/src/main/assets/www/index.html');
    const filter = html.slice(html.indexOf('<filter id="eink"'), html.indexOf('</filter>', html.indexOf('<filter id="eink"')));

    // The measured conversion, then levels, then gamma, then sixteen bands.
    assert.match(filter, /feColorMatrix id="eink-matrix" type="matrix"/);
    assert.match(filter, /type="linear" slope="1\.30" intercept="-0\.14"/);
    assert.match(filter, /type="gamma" exponent="0\.82"/);
    assert.equal((filter.match(/type="discrete"/g) || []).length, 3);

    const table = /tableValues="([^"]+)"/.exec(filter)[1].split(' ');
    assert.equal(table.length, 16, 'not sixteen levels');
    assert.equal(table[0], '0');
    assert.equal(table[15], '1');

    /* No sharpening: a halo is subtle at 256 levels and obvious at sixteen,
     * and it lingers in the ghosting of the next page. */
    assert.ok(!/feConvolveMatrix/.test(filter), 'the e-ink preset sharpens');

    document.body.dataset.grey = 'off';
  });

  await t('every fitting mode does something different in paged mode', () => {
    /* A page is one column with the overflow hidden, so Original, Fit height
     * and Smart had to be clamped back to Fit screen there -- four of the six
     * settings doing the same thing. Each picture has a box of its own now
     * that can scroll, so it can exceed the page and still be reachable. */
    const box = document.createElement('span');
    box.className = 'pic';
    const inner = document.createElement('img');
    box.appendChild(inner);
    document.getElementById('page-flow').appendChild(box);

    const shapeOf = (fit) => {
      document.body.dataset.mode = 'paged';
      document.body.dataset.images = fit;
      const outside = window.getComputedStyle(box);
      const picture = window.getComputedStyle(inner);
      return [outside.overflow, picture.maxWidth, picture.maxHeight, picture.height].join('/');
    };

    const shapes = ['screen', 'width', 'height', 'stretch', 'original', 'smart'].map(shapeOf);
    // The four that need room say so by scrolling their box.
    assert.equal(shapeOf('width').split('/')[0], 'auto');
    assert.equal(shapeOf('original').split('/')[0], 'auto');
    assert.equal(shapeOf('height').split('/')[0], 'auto');
    assert.equal(shapeOf('smart').split('/')[0], 'auto');
    // And Original is no longer indistinguishable from Fit screen.
    assert.notEqual(shapeOf('original'), shapeOf('screen'));
    assert.notEqual(shapeOf('height'), shapeOf('screen'));

    // At least five genuinely different results out of six.
    assert.ok(new Set(shapes).size >= 5, `only ${new Set(shapes).size} distinct modes`);

    box.remove();
    document.body.dataset.images = 'screen';
  });

  await t('scroll mode still lets a picture run off the side', () => {
    // Which is what makes Fit height and Original worth having.
    for (const fit of ['height', 'original']) {
      assert.equal(fitted('scroll', fit).maxWidth, 'none', fit);
    }
  });

  style.remove();
  picture.remove();
})();

await (async () => {
  /* Opening a book must not throw.
   *
   * A function was called that had never been defined -- an edit that looked
   * applied but matched nothing. Every book failed to open, and nothing
   * caught it: a syntax check passes on a name that does not exist, and no
   * test opened a book through the shell.
   */
  const fs2 = await import('node:fs');
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  await library.importFiles([new File(
    [fs2.readFileSync(new URL('./fixtures/salt-almanac.epub', import.meta.url))],
    'Opens.epub')], {});

  await import(`${new URL('../app/src/main/assets/www/js/app.js', import.meta.url).href}?open`);
  await new Promise((r) => setTimeout(r, 300));

  await t('tapping a book opens it', async () => {
    const tile = document.querySelector('#shelf .tile');
    assert.ok(tile, 'nothing on the shelf to tap');
    tile.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 800));

    assert.equal(document.body.dataset.view, 'reader', 'the book did not open');
    assert.ok((document.getElementById('page-flow').textContent || '').trim().length > 0,
      'the reader opened empty');
  });

  await t('the grey conversion is settled for whatever opened the book', async () => {
    /* There are several ways in -- a tile, a bundle, a search result, a file
     * handed over from another app -- so this hangs off the repaint rather
     * than off one of them. */
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(document.body.dataset.greyMix, 'no conversion was chosen');

    const app = read('app/src/main/assets/www/js/app.js');
    assert.match(app, /function paintReader\(\)[\s\S]{0,160}settleGreyMix\(state\.book\)/);
    // Defined, not merely called.
    assert.match(app, /function settleGreyMix\(book\) \{/);
  });
})();

await (async () => {
  /* Leaving a book in scroll mode used to record the top of the chapter.
   *
   * A hidden element has no layout and reports a scroll position of zero, and
   * in scroll mode the reading position is derived from exactly that. The
   * screen was hidden first and the position saved afterwards. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?leaving`);

  const id = await store.add('books', { title: 'Leaving', fingerprint: 'leaving', addedAt: 1, words: 900 });
  for (let i = 0; i < 3; i++) {
    await store.put('chapters', {
      bookId: id, index: i, title: `Ch ${i}`, words: 300,
      html: Array.from({ length: 60 }, (_, p) => `<p>Chapter ${i} paragraph ${p}.</p>`).join(''),
    });
  }

  reader.init({ onChange() {} });
  await reader.open(id);
  await reader.setMode('scroll');

  const viewport = document.getElementById('page-viewport');
  let laidOut = 700;
  let top = 0;
  Object.defineProperty(viewport, 'clientHeight', { get: () => laidOut, configurable: true });
  Object.defineProperty(viewport, 'scrollTop',
    { get: () => top, set: (v) => { top = v; }, configurable: true });

  await t('the position is taken before the screen is taken away', async () => {
    viewport.scrollTop = 4200;
    reader.holdPosition();
    await reader.pauseSession();

    const saved = await store.get('positions', id);
    assert.ok(saved.page > 0, `it saved page ${saved.page}`);
    assert.equal(saved.chapterIndex, 1);
  });

  await t('a scroll arriving after the screen is hidden changes nothing', async () => {
    const before = await store.get('positions', id);

    // What leaving mid-scroll does: the settle lands once there is no layout.
    laidOut = 0;
    viewport.scrollTop = 0;
    viewport.dispatchEvent(new window.Event('scroll'));
    await new Promise((r) => setTimeout(r, 300));
    reader.holdPosition();
    await reader.pauseSession();

    const after = await store.get('positions', id);
    assert.equal(after.page, before.page, `it moved to page ${after.page}`);
    assert.equal(after.chapterIndex, before.chapterIndex);

    laidOut = 700;
  });

  await t('in scroll mode a tap only ever toggles the chrome', () => {
    /* A side tap used to jump a screenful, which fights the thing scroll mode
     * is for: the text is already moving under your thumb. Two mechanisms
     * driving the same axis. */
    const app = read('app/src/main/assets/www/js/app.js');
    assert.match(app, /if \(middle \|\| reader\.state\.mode === 'scroll'\)/);
    // And the setting says so, rather than promising something it does not do.
    const panels = read('app/src/main/assets/www/js/panels.js');
    assert.match(panels, /Paged mode only: in scroll mode a tap toggles the chrome/);
  });
})();

await (async () => {
  /* Progress wandered on its own in a comic.
   *
   * Every picture that arrives changes the height of the chapter, and in
   * scroll mode the reading position is derived from exactly that height. A
   * chapter of forty pages is forty reflows, each one re-deriving the
   * position against a page about to be a different size. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?arriving`);

  const id = await store.add('books', { title: 'Arriving', fingerprint: 'arriving', addedAt: 1 });
  const pages = Array.from({ length: 6 }, (_, i) => `<img data-img="p${i}.png" alt=""/>`).join('');
  for (let c = 0; c < 2; c++) {
    await store.put('chapters', { bookId: id, index: c, title: `Ch ${c}`, words: 0, html: pages });
  }
  for (let i = 0; i < 6; i++) {
    await store.put('images', {
      bookId: id, href: `p${i}.png`, order: i, chapterIndex: 0, blob: new Blob([`x${i}`]),
    });
  }

  reader.init({ onChange() {} });
  await reader.open(id);
  await reader.setMode('scroll');

  const viewport = document.getElementById('page-viewport');
  let top = 0;
  let height = 700;
  Object.defineProperty(viewport, 'clientHeight', { get: () => height, configurable: true });
  Object.defineProperty(viewport, 'scrollTop',
    { get: () => top, set: (v) => { top = v; }, configurable: true });

  await t('the position holds while the pictures are still arriving', async () => {
    reader.state.page = 5;

    // The chapter growing under the reader, which is what a reflow looks like.
    for (const grown of [700, 1400, 2100]) {
      height = grown;
      top = 900;
      viewport.dispatchEvent(new window.Event('scroll'));
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.equal(reader.state.page, 5, `it moved to page ${reader.state.page}`);
  });

  await t('waiting for pictures is bounded', async () => {
    /* A picture that fires neither load nor error would otherwise hold the
     * position still for the rest of the session, which is a worse fault than
     * the one this prevents. */
    const source = read('app/src/main/assets/www/js/reader.js');
    assert.match(source, /function stopWaitingForPictures/);
    assert.match(source, /setTimeout\(stopWaitingForPictures, 4000\)/);
    // And a new chapter never inherits the last one's outstanding pictures.
    assert.match(source, /clearTimeout\(arrivingTimer\);\n  arrivingTimer = null;\n  arriving = 0;/);
  });

  await t('once they have arrived the position tracks again', async () => {
    for (const img of document.querySelectorAll('#page-flow img')) {
      img.dispatchEvent(new window.Event('load'));
    }
    await new Promise((r) => setTimeout(r, 200));

    height = 700;
    top = 2800;
    viewport.dispatchEvent(new window.Event('scroll'));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(reader.state.page, 4, `it settled on page ${reader.state.page}`);
  });
})();

console.log('what counts as reading');

await (async () => {
  /* Opening a book is not reading it, but every way of moving through one is
   * -- including scrolling, which for a while recorded nothing at all: taps
   * stopped turning pages in scroll mode, and scrolling was never wired to
   * take their place. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);
  const library = await import(new URL('../app/src/main/assets/www/js/library.js', import.meta.url).href);

  const make = async (title) => {
    const id = await store.add('books', { title, fingerprint: title, addedAt: 1 });
    for (let i = 0; i < 6; i++) {
      await store.put('chapters', {
        bookId: id, index: i, title: `Ch ${i}`, words: 200,
        html: Array.from({ length: 40 }, (_, p) => `<p>Line ${p}</p>`).join(''),
      });
    }
    return id;
  };
  const statusOf = async (id) => library.statusOf(await store.get('books', id));
  reader.init({ onChange() {} });

  await t('opening a book leaves it unread', async () => {
    const id = await make('Glanced at');
    await reader.open(id);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await statusOf(id), 'unread');
  });

  await t('turning a page counts as reading', async () => {
    // And on the first turn: counting before the move meant the first turn
    // recorded the position it was leaving, so it counted nothing.
    const id = await make('Paged');
    await reader.open(id);
    // Stated rather than assumed: an earlier test may have left the reader
    // scrolling, and turn() behaves differently in each mode.
    await reader.setMode('paged');
    assert.equal(reader.state.mode, 'paged');
    reader.state.pageCount = 10;          // jsdom measures nothing
    reader.turn(1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(await statusOf(id), 'reading');
  });

  await t('scrolling counts as reading', async () => {
    const id = await make('Scrolled');
    await reader.open(id);
    await reader.setMode('scroll');
    const viewport = document.getElementById('page-viewport');
    Object.defineProperty(viewport, 'clientHeight', { get: () => 800, configurable: true });
    Object.defineProperty(viewport, 'scrollHeight', { get: () => 8000, configurable: true });
    let top = 0;
    Object.defineProperty(viewport, 'scrollTop',
      { get: () => top, set: (v) => { top = v; }, configurable: true });

    assert.equal(await statusOf(id), 'unread');
    viewport.scrollTop = 2400;
    viewport.dispatchEvent(new window.Event('scroll'));
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await statusOf(id), 'reading');
  });

  await t('moving by chapter counts as reading', async () => {
    // Even though it credits no pages: jumping to chapter five does not mean
    // one to four were read.
    const id = await make('By chapter');
    await reader.open(id);
    await reader.nextChapter();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(await statusOf(id), 'reading');
  });
})();

console.log('re-flow in scroll mode');

await (async () => {
  /* Showing or hiding the chrome changes the viewport's height and re-flows
   * the text. Restoring the position through a page index rounded it to the
   * nearest whole screenful, so a tap moved the page under the reader. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  /* Its own instance of the reader.
   *
   * The reader is one module holding one book, and every test in this file
   * shares it. Opening a book re-applies its layout, so a mode set here can
   * be undone by anything else that opens one -- including work still
   * settling from an earlier test. A separate instance cannot be reached by
   * any of that. */
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?isolated`);

  const id = await store.add('books', { title: 'Scrolled', fingerprint: 'sc', addedAt: 1 });
  await store.put('chapters', {
    bookId: id, index: 0, title: 'One', words: 800,
    html: Array.from({ length: 80 }, (_, i) => `<p>Paragraph ${i}.</p>`).join(''),
  });

  reader.init({ onChange() {} });
  await reader.open(id);

  // jsdom measures nothing, so give the viewport a size and place ranges by
  // where their paragraph sits.
  const viewport = document.getElementById('page-viewport');
  Object.defineProperty(viewport, 'clientHeight', { get: () => 800, configurable: true });
  Object.defineProperty(viewport, 'scrollHeight', { get: () => 8000, configurable: true });
  viewport.getBoundingClientRect = () => ({ top: 0, left: 0, width: 400, height: 800 });
  let top = 0;
  Object.defineProperty(viewport, 'scrollTop',
    { get: () => top, set: (v) => { top = v; }, configurable: true });
  window.Range.prototype.getBoundingClientRect = function rect() {
    const paragraphs = [...document.querySelectorAll('#page-flow p')];
    const at = paragraphs.indexOf(this.startContainer.parentElement);
    return { top: (at < 0 ? 0 : at * 100) - top, left: 0, width: 5, height: 20 };
  };

  await t('a re-flow in scroll mode leaves the text where it was', async () => {
    await reader.setMode('scroll');
    assert.equal(reader.state.mode, 'scroll');

    // Deliberately not on a screen boundary: rounding to one is the bug.
    viewport.scrollTop = 1234;
    reader.state.anchor = 0;
    reader.repaginate();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(viewport.scrollTop, 1234,
      `the page moved ${Math.abs(viewport.scrollTop - 1234)}px`);
    // And it is not a multiple of the viewport height, which is what going
    // through a page index would have produced.
    assert.ok(viewport.scrollTop % 800 !== 0);
  });
})();

await (async () => {
  /* A webtoon opens as it was drawn, and leaves no trace on the settings. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?strips`);
  // Node's own Blob: the fake IndexedDB keeps it, where jsdom's comes back empty.
  const { Blob: NodeBlob } = await import('node:buffer');
  const gif = (w, h) => new NodeBlob([new Uint8Array([...Buffer.from('GIF89a'), w & 255, w >> 8, h & 255, h >> 8, 0, 0])], { type: 'image/gif' });
  const make = async (title, shapes) => {
    const id = await store.add('books', { title, fingerprint: title, addedAt: 1 });
    await store.put('chapters', { bookId: id, index: 0, title: 'One',
      html: shapes.map((_, n) => `<figure><img data-img="p${n}"></figure>`).join('') || '<p>x</p>', words: 0 });
    for (const [n, [w, h]] of shapes.entries()) await store.put('images', { bookId: id, href: `p${n}`, blob: gif(w, h), order: n });
    return id;
  };

  await t('a book of long strips is read scrolling at the width, and put back on leaving', async () => {
    // Each kind as it begins: the tests before this one chose scrolling with picture books open.
    await store.saveSettings({ readingMode: 'paged', pictureMode: 'paged', stripMode: 'scroll', imageFit: 'screen' });
    reader.init({ onChange() {} });
    const strips = await make('Webtoon', [[690, 5000], [690, 6200], [690, 4800]]);
    const comic = await make('Comic', [[800, 1200], [800, 1200], [690, 5000]]);
    // Long pictures, but more words than pictures: a novel, left alone.
    const novel = await make('Novel', [[690, 5000], [690, 6200], [690, 4800]]);
    await store.put('chapters', { bookId: novel, index: 1, title: 'Two', html: '<p>他慢慢地走回了家，没有说一句话。</p>', words: 0 });

    await reader.open(strips);
    assert.equal(reader.state.mode, 'scroll');
    assert.equal(window.document.body.dataset.images, 'width');
    assert.equal(window.document.body.dataset.mode, 'scroll');
    // Nothing saved.
    const settings = await store.settings();
    assert.equal(settings.readingMode, 'paged');
    assert.equal(settings.imageFit, 'screen');

    await reader.releaseStrips();
    assert.equal(reader.state.mode, 'paged');
    assert.equal(window.document.body.dataset.images, 'screen');
    assert.equal(window.document.body.dataset.imagesHeld, undefined);

    // One strip among pages: a picture book, in the mode for picture books.
    await reader.open(comic);
    assert.equal(reader.state.kind, 'pictures');
    assert.equal(reader.state.mode, 'paged');
    assert.equal(window.document.body.dataset.images, 'screen');

    await reader.open(novel);
    assert.equal(reader.state.kind, 'text');
    assert.equal(reader.state.mode, 'paged');
    assert.equal(window.document.body.dataset.images, 'screen');

    // Chosen by hand in a book of strips: kept for strips -- the next one opens in it -- and text left as it was.
    await reader.open(strips);
    await reader.setMode('paged');
    assert.equal((await store.settings()).stripMode, 'paged');
    assert.equal((await store.settings()).readingMode, 'paged');
    await reader.releaseStrips();
    await reader.open(strips);
    assert.equal(reader.state.mode, 'paged', 'strips did not open in the mode chosen for them');
    assert.equal(window.document.body.dataset.images, 'width', 'still at the width');
    await reader.setMode('scroll');
    assert.equal((await store.settings()).stripMode, 'scroll');
    assert.equal((await store.settings()).readingMode, 'paged', 'a choice for strips changed the mode for text');
    // Text and picture books are as they were.
    await reader.releaseStrips();
    assert.equal(reader.state.mode, 'paged');
    await reader.open(novel);
    assert.equal(reader.state.mode, 'paged');
    await reader.open(comic);
    assert.equal(reader.state.mode, 'paged');
    // Text chosen to scroll: the next book of text scrolls, the strips and pictures do not follow.
    await reader.open(novel);
    await reader.setMode('scroll');
    assert.equal((await store.settings()).readingMode, 'scroll');
    await reader.open(comic);
    assert.equal(reader.state.mode, 'paged');
    await reader.open(novel);
    assert.equal(reader.state.mode, 'scroll');
    await store.saveSettings({ readingMode: 'paged', pictureMode: 'paged', stripMode: 'scroll' });
  });
})();

await (async () => {
  /* Opened to look at a problem (a finding of Check for problems): looked
   * through, the book's status, place, progress and the stats are as they
   * were. Measured in Chromium before: an unread book Reading, a finished
   * one Reading at 8%, its saved place the problem's chapter. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const reader = await import(`${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?looking`);
  const old = Date.now() - 20 * 86400000;
  const id = await store.add('books', { title: 'Looked at', fingerprint: 'looked', addedAt: 1, percent: 1, finishedAt: old, lastReadAt: old, lastOpenedAt: old });
  for (let c = 0; c < 4; c += 1) await store.put('chapters', { bookId: id, index: c, title: `C${c}`, html: '<p>words</p>'.repeat(40), words: 40 });
  await store.put('positions', { bookId: id, chapterIndex: 3, anchor: 5, page: 2, updatedAt: old });
  const events = (await store.all('events')).length;

  await t('opened to look at a problem: its status, place, progress and the stats left as they were', async () => {
    reader.init({ onChange() {} });
    await reader.open(id, { chapter: 1, look: true });
    assert.equal(reader.state.looking, true);
    assert.equal(reader.state.chapterIndex, 1);
    // Looked through: turned, gone to another chapter, held, put down.
    reader.turn(1); reader.turn(1);
    await reader.goTo({ chapter: 2 });
    reader.holdPosition();
    await reader.endSession();
    await store.flushPosition();
    const book = await store.get('books', id);
    assert.equal(book.lastReadAt, old, 'marked as read');
    assert.equal(book.lastOpenedAt, old);
    assert.equal(book.percent, 1, 'its progress moved');
    assert.equal(book.finishedAt, old);
    const place = await store.get('positions', id);
    assert.deepEqual([place.chapterIndex, place.anchor, place.page], [3, 5, 2], 'its place moved');
    assert.equal((await store.all('events')).length, events, 'a session logged');
  });

  await t('opened as a book is, afterwards: from its own place, and read as ever', async () => {
    await reader.open(id);
    assert.equal(reader.state.looking, false);
    assert.equal(reader.state.chapterIndex, 3, 'not at its own place');
  });

  await t('the way in: a finding of the check opens the book to look, and says so; one put back after a removal still looks', async () => {
    const { readFileSync } = await import('node:fs');
    const app = readFileSync(new URL('../app/src/main/assets/www/js/app.js', import.meta.url), 'utf8');
    assert.match(app, /openBook\(book, \{ chapter: chapter\.index, look: true \}\);\s*toast\('Opened to look/);
    assert.match(app, /if \(!opts\?\.look\) await store\.update\('books', book\.id, \(current\) => \(\{ \.\.\.current, lastOpenedAt: Date\.now\(\) \}\)\);/);
    assert.match(app, /await reader\.open\(book\.id, \{ look: reader\.state\.looking \}\);/);
    const src = readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
    assert.match(src, /function save\(\) \{\s*\/\/[^\n]*\n\s*if \(!state\.book \|\| state\.looking \|\| holdingPlace\) return;/);
    assert.match(src, /if \(state\.looking\) session = null;\s*else startSession\(\);/);
  });
})();

await t('a picture book keeps its picture as its place, and the place kept in scroll is not lost to a chapter gone to', async () => {
  /* Measured in Chromium (no layout here): a picture book's chapter with a
   * heading reopened at its first picture; scrolled, reopened at the top; and
   * gone to in endless scroll, half the time at the start of the chapter
   * before, put in above while its pictures arrived. */
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  // Kept: the picture the screen begins at, with the chapter it is in.
  assert.match(src, /if \(state\.pictureBook\) \{\s*const at = pictureAt\(\);\s*if \(at\) lastSaved\.picture = \{ \.\.\.at, chapterIndex: state\.chapterIndex \};/);
  assert.match(src, /lastSaved\.picture\.chapterIndex === state\.chapterIndex\) \{\s*row\.picture = \{ picture: lastSaved\.picture\.picture, within: lastSaved\.picture\.within \};/);
  // Nothing saved until it is gone back to -- and let go however opening ends.
  assert.match(src, /holdingPlace = !!kept;\s*try \{\s*await loadChapter\(chapterIndex, anchor\);[\s\S]{0,120}\} finally \{\s*holdingPlace = false;\s*\}/);
  assert.match(src, /const found = !!kept && goToPicture\(kept\);\s*\/\/[^\n]*\n\s*if \(!found && \(!chapterHasText\(\) \|\| state\.pictureBook\)\)/);
  // A chapter's start gone to is held from there; a scroll's hold puts back what grew first.
  assert.match(src, /if \(Math\.abs\(off\) > 1\) \{ viewport\.scrollTop \+= off; holdPlace\(\); \}/);
  assert.match(src, /requestAnimationFrame\(\(\) => \{ holdFrame = 0; keepPlace\(\); \}\)/);
});

await t('endless scroll: nothing above the screen changed while a finger is on it or the page glides -- the top dropped, a chapter put on above, once it rests', async () => {
  /* The skips the reader met, minutes in, always with the finger down: a
   * chapter dropped off the top moved the page, and putting it back (setting
   * where it is scrolled to) was lost to the phone's own scrolling. */
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  assert.match(src, /function fingerFree\(\) \{\s*return !touching && Date\.now\(\) - lastScrollAt >= QUIET_MS;\s*\}/);
  assert.match(src, /viewport\.addEventListener\('touchstart', \(\) => \{ touching = true; \}, \{ passive: true \}\);/);
  assert.match(src, /viewport\.addEventListener\('touchend', lifted, \{ passive: true \}\);\s*viewport\.addEventListener\('touchcancel', lifted, \{ passive: true \}\);/);
  // Put on below at once; the top dropped only at rest, kept for then.
  assert.match(src, /if \(fingerFree\(\)\) trimWindow\('start'\);\s*else \{ trimPending = true; quietSoon\(\); \}/);
  // Put on above only at rest.
  assert.match(src, /if \(nearTop && first > 0\) \{\s*\/\/[^\n]*\n\s*if \(!fingerFree\(\)\) \{ quietSoon\(\); return; \}/);
  // At rest: the top dropped that was kept, and the edges looked at again.
  assert.match(src, /if \(trimPending\) \{\s*trimPending = false;\s*trimWindow\('start'\);[\s\S]{0,80}\}\s*extendIfNeeded\(\);/);
});

await t('endless scroll keeps chapters read past as their room: filled again where they were, let go when the type changes, nothing noted from one', async () => {
  // Measured in Chromium: read forward and back with a finger, no skip; a new type size kept the line read; the rail far up opened the chapter there.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../app/src/main/assets/www/css/app.css', import.meta.url), 'utf8');
  // Dropped off the top: emptied in its place, not taken away.
  assert.match(src, /\/\/ Not taken away: emptied, its room kept \(hollowOut\) -- nothing below it moves\.\s*hollowOut\(section, index\);\s*releaseSection\(index\);/);
  // Filled again where it was, held at least as tall.
  assert.match(src, /const hollow = hollowBefore\(first\);[\s\S]{0,500}section\.style\.minHeight = `\$\{box\}px`;\s*\}?\s*hollow\.replaceWith\(section\);/);
  // Laid out anew: let go, the view and the place held kept.
  assert.match(src, /const dropped = staleHollows\(\);\s*if \(dropped\) dropHollows\(\{ keep: true \}\);/);
  // Nothing noted with the top of the view in one.
  assert.match(src, /if \(state\.endless && hollowAtTop\(\)\) \{ quietSoon\(\); return; \}/);
  // Nothing drawn in one, nothing inside it laid out.
  assert.match(css, /\.page-flow \.chapter\.chapter-hollow \{[^}]*contain: strict;[^}]*visibility: hidden;/);
});

await (async () => {
  /* Editing the text as it is read: kept in the book, so the export has it. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const parse = await import(new URL('../app/src/main/assets/www/js/parse.js', import.meta.url).href);
  const reader = await import(
    `${new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href}?edit`);

  const original = '<p>Elnor raised her <i>white</i> sword and   faced the qi giant.</p><p>Second line, untouched.</p><p>A stray line from the site.</p><p>Katya watched.</p>';
  const id = await store.add('books', { title: 'Edited', fingerprint: 'ed', addedAt: 1, words: 21 });
  await store.put('chapters', { bookId: id, index: 0, title: 'One', words: 21, html: original });
  reader.init({ onChange() {} });
  await reader.open(id);

  const select = (paragraphIndex, from, to) => {
    const node = document.querySelectorAll('#page-flow p')[paragraphIndex].firstChild;
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(node, to);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  };

  await t('a paragraph is edited where it is: only what changed, its italics kept, saved in the book', async () => {
    // A mark on the last paragraph, to see it move with its words.
    select(3, 0, 5);
    await reader.addMark(reader.selectionRange(), 'highlight', 'yellow', null);
    const markBefore = (await store.byIndex('marks', 'bookId', id)).find((m) => m.kind === 'highlight');
    assert.equal(markBefore.text, 'Katya');

    select(0, 0, 5);
    const target = reader.paragraphForEdit();
    assert.equal(target.text, 'Elnor raised her white sword and faced the qi giant.');
    const result = await reader.saveParagraphEdit(target, 'Noel raised her white sword and faced the energy giant.');
    assert.deepEqual(result, { changed: true, removed: false });

    const stored = await store.get('chapters', [id, 0]);
    assert.match(stored.html, /^<p>Noel raised her <i>white<\/i> sword and\s+faced the energy giant\.<\/p>/);
    assert.equal(stored.unedited, original);
    assert.ok(stored.editedAt > 0);
    // What the export reads is the edited chapter.
    assert.match(parse.chapterHtml(stored), /Noel raised/);
    assert.doesNotMatch(parse.chapterHtml(stored), /Elnor|\bqi\b/);
    // And the page shows it.
    assert.match(document.querySelector('#page-flow p').textContent, /^Noel raised her white sword/);
    assert.equal(document.querySelector('#page-flow p i').textContent, 'white');
    // The mark after it moved with its words.
    const mark = (await store.byIndex('marks', 'bookId', id)).find((m) => m.kind === 'highlight');
    const text = [...document.querySelectorAll('#page-flow p')].map((p) => p.textContent).join('');
    assert.equal(text.slice(mark.anchor, mark.end), 'Katya');
    assert.equal(document.querySelector('#page-flow mark.hl').textContent, 'Katya');
  });

  await t('emptied, a paragraph goes; unchanged, nothing is written', async () => {
    select(2, 0, 7);
    const stray = reader.paragraphForEdit();
    assert.equal(stray.text, 'A stray line from the site.');
    assert.deepEqual(await reader.saveParagraphEdit(stray, '   '), { changed: true, removed: true });
    assert.equal(document.querySelectorAll('#page-flow p').length, 3);
    assert.doesNotMatch((await store.get('chapters', [id, 0])).html, /stray line/);

    select(1, 0, 6);
    const same = reader.paragraphForEdit();
    const before = (await store.get('chapters', [id, 0])).editedAt;
    assert.deepEqual(await reader.saveParagraphEdit(same, 'Second line,   untouched. '), { changed: false });
    assert.equal((await store.get('chapters', [id, 0])).editedAt, before);
  });

  await t('a chapter\u2019s edits can all be undone, and a translation on the page is not edited', async () => {
    assert.equal(reader.chapterEdited(0), true);
    assert.equal(await reader.undoChapterEdits(0), true);
    const stored = await store.get('chapters', [id, 0]);
    assert.equal(stored.html, original);
    assert.equal(stored.unedited, undefined);
    assert.equal(reader.chapterEdited(0), false);
    assert.match(document.querySelector('#page-flow p').textContent, /^Elnor/);
    reader.state.translated = reader.state.chapterIndex;
    select(0, 0, 5);
    assert.deepEqual(reader.paragraphForEdit(), { translated: true });
    reader.state.translated = null;
  });
})();

console.log(`\n${pass} assertions passed`);
