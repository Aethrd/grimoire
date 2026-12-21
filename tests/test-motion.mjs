import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { boot } from './harness.mjs';
await boot();

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const css = read('app/src/main/assets/www/css/app.css');

const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
const reader = await import(new URL('../app/src/main/assets/www/js/reader.js', import.meta.url).href);

let pass = 0;
const t = (name, fn) => { fn(); console.log('  ok  ' + name); pass++; };

/* Scroll geometry needs a real layout engine, and jsdom has none -- every
 * getBoundingClientRect here returns zeros. What follows tests the contract
 * around the reader rather than pretending to test the reader's measurement.
 * The scrolling itself needs a device. */

console.log('reading mode');

t('paged is the default, endless is on for when scroll is chosen', () => {
  assert.equal(store.DEFAULT_SETTINGS.readingMode, 'paged');
  assert.equal(store.DEFAULT_SETTINGS.endlessScroll, true);
  // A mode for each kind of book: picture books in pages, long strips scrolled, to begin with.
  assert.equal(store.DEFAULT_SETTINGS.pictureMode, 'paged');
  assert.equal(store.DEFAULT_SETTINGS.stripMode, 'scroll');
});

t('how you read is a setting, not a property of one book', () => {
  // It used to live in the per-book layout, where choosing scroll on one book
  // left every other one paged -- which reads as the app forgetting.
  assert.ok(!('mode' in store.DEFAULT_LAYOUT), 'reading mode is back in the layout');
  assert.ok(!('endless' in store.DEFAULT_LAYOUT));

  const reader = read('app/src/main/assets/www/js/reader.js');
  // Saved for the kind of book open -- text, picture books, long strips -- not for the one book.
  assert.match(reader, /await store\.saveSettings\(\{ \[modeKeyFor\(kind\)\]: mode \}\);/);
  assert.match(reader, /const MODE_KEY = \{ text: 'readingMode', pictures: 'pictureMode', strips: 'stripMode' \};/);
  assert.match(reader, /store\.saveSettings\(\{ endlessScroll: on \}\)/);
  // An older install still carrying it in a layout row is honoured once, so
  // nobody loses the mode they had.
  assert.match(reader, /settings\.readingMode \|\| layout\.mode \|\| 'paged'/);
  // And re-applying the layout with no settings -- every slider in the layout
  // sheet does -- keeps the mode on screen rather than falling back to paged.
  assert.match(reader, /\(state\.book \? state\.mode : layout\.mode \|\| state\.mode \|\| 'paged'\)/);
});

t('the reader exposes both switches', () => {
  assert.equal(typeof reader.setMode, 'function');
  assert.equal(typeof reader.setEndless, 'function');
});

await (async (name, fn) => { await fn(); console.log('  ok  ' + name); pass++; })('scroll or pages chosen with the book out of sight is taken up on going back to it, not on opening it again', async () => {
  /* Measured in Chromium: switched on the Layout screen, behind which the
   * reader is hidden, the book came back to the top of the chapter, would
   * not scroll, or turned to a blank page, until opened again. Now chosen,
   * saved, and taken up on going back -- from the same sentence. */
  const store = await import(new URL('../app/src/main/assets/www/js/store.js', import.meta.url).href);
  const was = await store.settings();
  const book = reader.state.book;
  const kind = reader.state.kind;
  try {
    reader.state.book = { id: 9999, title: 'Open' };
    reader.state.kind = 'text';
    reader.state.mode = 'paged';
    await reader.chooseWhileAway({ mode: 'scroll' });
    assert.equal((await store.settings()).readingMode, 'scroll', 'not saved');
    assert.equal(reader.state.mode, 'paged', 'switched behind the screen, with nothing to measure');
    assert.equal(reader.modeShowing(), 'scroll', 'the choice is not shown as made');
    await reader.chooseWhileAway({ endless: false });
    assert.equal((await store.settings()).endlessScroll, false);
    assert.equal(reader.modeShowing(), 'scroll', 'a later choice dropped the earlier one');
    // Nothing to measure (jsdom): let go of, not applied blind.
    await reader.takeUpChosen();
    assert.equal(reader.state.mode, 'paged');
    assert.equal(reader.modeShowing(), 'paged');
    // Chosen for another kind than the book open: saved for that kind, not taken up in this book.
    await reader.chooseWhileAway({ mode: 'scroll', kind: 'pictures' });
    assert.equal((await store.settings()).pictureMode, 'scroll');
    assert.equal((await store.settings()).readingMode, 'scroll', 'the text mode was changed by a picture-book choice');
    assert.equal(reader.modeShowing(), 'paged', 'a picture-book choice was to be taken up in a book of text');
    // A picture book open: chosen on its Layout screen, for picture books.
    reader.state.kind = 'pictures';
    await reader.chooseWhileAway({ mode: 'paged' });
    assert.equal((await store.settings()).pictureMode, 'paged');
    assert.equal((await store.settings()).readingMode, 'scroll');
    assert.equal(reader.modeShowing(), 'paged');
    await reader.takeUpChosen();
    reader.state.kind = 'text';
    // What each kind opens in, from the settings, and what an old or odd value falls back to.
    assert.equal(reader.modeFor({ readingMode: 'scroll' }, 'text'), 'scroll');
    assert.equal(reader.modeFor({}, 'text'), 'paged');
    assert.equal(reader.modeFor({}, 'pictures'), 'paged');
    assert.equal(reader.modeFor({}, 'strips'), 'scroll');
    assert.equal(reader.modeFor({ stripMode: 'sideways' }, 'strips'), 'scroll');
    assert.equal(reader.modeFor({ readingMode: 'scroll' }, 'nonsense'), 'scroll');
    // No book open: only saved.
    reader.state.book = null;
    await reader.chooseWhileAway({ mode: 'paged' });
    assert.equal((await store.settings()).readingMode, 'paged');
    assert.equal(reader.modeShowing(), 'paged');
    await reader.chooseWhileAway({ mode: 'sideways' });
    assert.equal((await store.settings()).readingMode, 'paged', 'an unknown mode was saved');
  } finally {
    reader.state.book = book;
    reader.state.kind = kind;
    reader.state.mode = 'paged';
    await store.saveSettings({ readingMode: was.readingMode, pictureMode: was.pictureMode, stripMode: was.stripMode, endlessScroll: was.endlessScroll });
  }
  const src = read('app/src/main/assets/www/js/reader.js');
  assert.match(src, /if \(!was \|\| !state\.book \|\| !measurable\(\)\) return;/);
  assert.match(src, /if \(was\.mode\) await setMode\(was\.mode\);/);
  assert.match(src, /paintEdges\(\);\s*\/\/ Opened afresh[^\n]*\n\s*chosen = null;/);
  const screens = read('app/src/main/assets/www/js/screens.js');
  assert.match(screens, /await reader\.chooseWhileAway\(\{ mode: value \}\);/);
  assert.match(screens, /await reader\.chooseWhileAway\(\{ endless: on \}\);/);
  assert.doesNotMatch(screens, /reader\.setMode\(|reader\.setEndless\(/);
  const panels = read('app/src/main/assets/www/js/panels.js');
  assert.match(panels, /reader\.chooseWhileAway\(\{ mode: value, kind \}\)/);
  // A row for each kind of book, each showing its own.
  assert.match(panels, /\['text', 'Books of text',[\s\S]{0,200}\['pictures', 'Picture books',[\s\S]{0,200}\['strips', 'Long strips',/);
  assert.match(panels, /reader\.modeFor\(settings, kind\) === value/);
  assert.match(panels, /reader\.chooseWhileAway\(\{ endless: on \}\)/);
  // Taken up on going back into the book: back() -> reloadReader.
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /if \(!stale \|\| !book \|\| stale\.bookId !== book\.id\) \{\s*try \{ await reader\.takeUpChosen\(\); paintReader\(\); \}/);
  assert.match(app, /if \(target === 'reader'\) reloadReader\(\);/);
});

t('state starts paged with one chapter and no assumptions', () => {
  assert.equal(reader.state.mode, 'paged');
  assert.deepEqual(reader.state.loaded, []);
});

console.log('motion');

t('reduced motion is honoured', () => {
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  const block = css.slice(css.indexOf('prefers-reduced-motion'));
  assert.match(block, /animation-duration:\s*1ms\s*!important/);
  assert.match(block, /transition-duration:\s*1ms\s*!important/);
  assert.match(block, /scroll-behavior:\s*auto\s*!important/);
});

t('nothing loops', () => {
  // A reader with a looping animation anywhere in it is a reader with
  // something moving in the corner of your eye while you read.
  assert.ok(!/animation-iteration-count:\s*infinite/.test(css));
  assert.ok(!/\binfinite\b/.test(css));
});

t('transitions stay short enough to read as feedback', () => {
  // Anything past a quarter of a second stops feeling like a response and
  // starts feeling like a wait.
  const durations = [...css.matchAll(/transition[^;{}]*?(\d+)ms/g)].map((m) => Number(m[1]));
  assert.ok(durations.length > 0, 'no transition durations found at all');
  const tooSlow = durations.filter((d) => d > 250);
  assert.deepEqual(tooSlow, [], `transitions over 250ms: ${tooSlow}`);
});

t('page turns animate but re-flows do not', () => {
  // Sliding to an arbitrary page after a font-size change looks like a fault,
  // so the reader drops the transition for anything that is not a turn.
  assert.match(css, /\.page-flow\s*\{[^}]*transition:\s*transform/s);
  assert.match(css, /\.page-flow\.no-motion\s*\{\s*transition:\s*none/);
  const js = read('app/src/main/assets/www/js/reader.js');
  assert.match(js, /withoutMotion/);
  // Every jump that is not a turn must go through it.
  // Staying put when the measurement fails, rather than reading "could not
  // measure" as "the beginning".
  // Without the slide -- and keeping the place it was given (see show()).
  assert.match(js, /show\(pageAtAnchor\(anchor, chapter\) \?\? state\.page, \{ animate: false, keepAnchor: true \}\)/);
});

t('the text itself never animates', () => {
  // Motion belongs on controls and page turns. Anything that moved the words
  // while someone was reading them would be a bug, not a flourish.
  assert.ok(!/\.page-flow p\s*\{[^}]*(animation|transition)/s.test(css));
  assert.ok(!/\.chapter\s*\{[^}]*animation/s.test(css));
});

console.log('scroll mode styling');

t('scroll mode scrolls and drops the column layout', () => {
  assert.match(css, /\.page-viewport\.scrolling\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(css, /\.page-flow\.scrolling\s*\{[^}]*column-width:\s*auto/s);
  assert.match(css, /\.page-flow\.scrolling\s*\{[^}]*height:\s*auto/s);
});

t('chapters running together get a visible seam', () => {
  // Endless scroll should not slide from one chapter into the next without
  // saying so.
  assert.match(css, /\.chapter \+ \.chapter::before/);
});

console.log('language packs');

t('only the languages the library uses are offered', () => {
  // ML Kit models are per language, ~30MB each. Offering all fifty, or
  // fetching them together, would be absurd; reading Korean in English needs
  // Korean and English and nothing else.
  const translate = read('app/src/main/assets/www/js/translate.js');
  assert.match(translate, /export function neededLanguages/);
  const fn = translate.slice(translate.indexOf('function neededLanguages'));
  assert.match(fn.slice(0, 600), /book\.lang/, 'packs are not derived from the books');
  assert.match(fn.slice(0, 600), /target/, 'the target language is not included');

  const java = read('app/src/main/java/com/grimoire/ereader/TranslateBridge.java');
  assert.match(java, /public void downloadModel/);
  assert.match(java, /public void deleteModel/);
  // Downloading a 30MB pack on mobile data without asking is not on.
  const download = java.slice(java.indexOf('public void downloadModel'));
  assert.match(download.slice(0, 500), /requireWifi/);
});

console.log('stats');

t('reading counts progress, not page turns', () => {
  // Flipping back and forth in one chapter used to raise the page count
  // every time, so the numbers went up for doing nothing.
  const js = read('app/src/main/assets/www/js/reader.js');
  assert.match(js, /furthest/);
  const count = js.slice(js.indexOf('function countPage'), js.indexOf('export async function flushSession'));
  assert.match(count, /if \(reached <= session\.furthest\) return/);
  // Time still accrues either way: re-reading a paragraph is reading.
  assert.ok(count.indexOf('session.active += gap') < count.indexOf('session.furthest'),
    'the clock stops when you turn back');
});

t('words counted from each chapter\'s own pages or screens -- not from everything loaded around it', () => {
  // Scrolling, a screen's words were the chapter's words over the screens of every chapter loaded,
  // so endless scroll logged about half of what was read. Paged and scrolled now count the same way.
  const js = read('app/src/main/assets/www/js/reader.js');
  const count = js.slice(js.indexOf('function countPage'), js.indexOf('export async function flushSession'));
  assert.match(count, /const screens = isScroll\(\) \? screensInChapter\(\) : state\.pageCount;/);
  assert.doesNotMatch(count, /chapter\.words \|\| 0\) \/ state\.pageCount/);
  // Each chapter's furthest page or screen kept: re-reading is not counted twice, a re-estimated place in the book loses nothing.
  assert.match(count, /const before = session\.reachedIn\.get\(state\.chapterIndex\) \|\| 0;/);
  assert.match(count, /Math\.min\(at - before, allowed\)/);
  // A chapter not laid out yet is not counted whole.
  assert.match(count, /const laidOut = !isScroll\(\) \|\| /);
  // Carried across a flush, as the furthest place is.
  assert.match(js, /furthest: done\.furthest, reachedIn: done\.reachedIn,/);
});

t('Ch \u203a and \u2039 in endless scroll: one press, the chapter\'s own top at the top of the window', () => {
  const js = read('app/src/main/assets/www/js/reader.js');
  // Never offsetTop as a scroll position: it is measured from the text column, which starts 30px into what scrolls,
  // so a chapter gone to by it stopped short in the gap below the last one, and that one was taken for the chapter read.
  assert.doesNotMatch(js.replace(/\/\*[\s\S]*?\*\//g, ''), /offsetTop/);
  assert.match(js, /function scrollTopOf\(section\) \{\s+return viewport\.scrollTop \+ section\.getBoundingClientRect\(\)\.top - viewport\.getBoundingClientRect\(\)\.top;/);
  const next = js.slice(js.indexOf('export async function nextChapter'), js.indexOf('export async function prevChapter'));
  const prev = js.slice(js.indexOf('export async function prevChapter'), js.indexOf('export async function goTo'));
  for (const go of [next, prev]) {
    // Smooth-scrolled there, and checked when the scroll settles: whatever moved on the way (a chapter added or dropped, a picture).
    assert.match(go, /goingTo\(state\.chapterIndex\);\s+viewport\.scrollTo\(\{ top: scrollTopOf\(section\)/);
    // Loaded fresh: put at its start, not at the end of the one put in above it.
    assert.match(go, /atStartOf\(state\.chapterIndex\)/);
  }
  assert.match(js.slice(js.indexOf('function onScrolled'), js.indexOf('function onScrolled') + 1200), /arrive\(\);/);
  // The reader taking over gives it up.
  assert.match(js, /viewport\.addEventListener\('touchstart', takeOver, \{ passive: true \}\);/);
  // The chapter list, to a chapter's start, the same.
  assert.match(js, /if \(!anchor && isScroll\(\) && atStartOf\(state\.chapterIndex\)\)/);
});

t('several language packs can be fetched in one go', () => {
  const panels = read('app/src/main/assets/www/js/panels.js');
  assert.match(panels, /Download all \$\{missing\.length\}/);
  // One failure must not abandon the rest of the queue.
  const bulk = panels.slice(panels.indexOf('Download all'), panels.indexOf('if (!needed.length)'));
  assert.match(bulk, /catch \(error\)/);
});

t('scroll mode can actually be scrolled', () => {
  // The tap layer covered the scrollable area and swallowed every drag, so
  // the text could not be moved at all. It takes no touches now, in either
  // mode -- which is also what lets a long press reach the words.
  assert.match(css, /\.tap-layer \{ pointer-events: none; \}/);
  const app = read('app/src/main/assets/www/js/app.js');
  // Taps are read from the host instead, and only when the finger did not
  // travel -- anything else is a scroll or a selection.
  assert.match(app, /Taps, in both modes/);
  assert.match(app, /moved \|\| Date\.now\(\) - tapAt > 400/);
});

t('dragging the rail does not fight endless loading', () => {
  // Appending the next chapter changes scrollHeight, and a thumb positioned
  // as a fraction of it jumps backwards the instant that happens.
  const reader = read('app/src/main/assets/www/js/reader.js');
  assert.match(reader, /export function setScrubbing/);
  assert.match(reader, /extending \|\| scrubbing/);
  // And a handle longer than its rail would overhang the bottom.
  assert.match(reader, /Math\.min\(1, viewport\.clientHeight \/ viewport\.scrollHeight\)/);
});

t('both bars come and go over the text: the page is the same page in every state of them', () => {
  /* In their own room, the top bar moved the page down and up and the reader
   * moved the text back each time -- a blank band where the bar had been, and
   * sometimes the text left a bar's height off -- and the bar at the foot put
   * the page's last lines onto the next. Measured in Chromium with this
   * stylesheet: the reading area is the same, top and foot, in all three
   * states of the bars, in scroll and in pages. */
  assert.match(css, /\.reader-screen \.reader-top \{\s*position: absolute; top: 0; left: var\(--safe-left\); right: var\(--safe-right\); z-index: 25;\s*\}/);
  assert.match(css, /\.reader-screen \.reader-bottom \{\s*position: absolute; bottom: 0; left: var\(--safe-left\); right: var\(--safe-right\); z-index: 25;\s*\}/);
  // Above the chapter pad, so a pad left low never sits on the bar's buttons.
  assert.match(css, /\.chapter-pad \{\s*position: absolute;\s*z-index: 24;/);
  // What sits at the foot rises above the bar while it shows; the end of a scroll has room to clear it.
  assert.match(css, /\.reader-screen \.scrub-rail \{ bottom: calc\(12% \+ var\(--reader-foot, 0px\)\); \}/);
  assert.match(css, /\.reader-screen \.edge-hint \{ bottom: calc\(14px \+ var\(--reader-foot, 0px\)\); \}/);
  assert.match(css, /\.page-flow\.scrolling \{[^}]*padding-bottom: var\(--reader-foot, 0px\);/);
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /foot\.parentElement\?\.style\.setProperty\('--reader-foot', `\$\{foot\.offsetHeight \|\| 0\}px`\)/);
  assert.match(app, /new ResizeObserver\(keepFoot\)\.observe\(foot\);/);
  // And no scrollbar of the WebView's own flashed on the page's edge as they did.
  const activity = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');
  assert.match(activity, /webView\.setVerticalScrollBarEnabled\(false\);/);
  assert.match(activity, /webView\.setHorizontalScrollBarEnabled\(false\);/);
});

t("Android's own bar at the foot is put away while a book is open, and comes back by a swipe", () => {
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /window\.GrimoireNative\?\.readingBars\?\.\(name === 'reader'\)/);
  const activity = read('app/src/main/java/com/grimoire/ereader/MainActivity.java');
  assert.match(activity, /bars\.setSystemBarsBehavior\(WindowInsetsControllerCompat\.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE\);/);
  assert.match(activity, /if \(readingBarsHidden\) bars\.hide\(WindowInsetsCompat\.Type\.navigationBars\(\)\);\s+else bars\.show\(WindowInsetsCompat\.Type\.navigationBars\(\)\);/);
  // Put away again after a dialog, the shade, or coming back to the app.
  assert.match(activity, /if \(hasFocus && readingBarsHidden\) applyReadingBars\(\);/);
  assert.match(activity, /webView\.onResume\(\);\s+if \(readingBarsHidden\) applyReadingBars\(\);/);
  const bridge = read('app/src/main/java/com/grimoire/ereader/GrimoireBridge.java');
  assert.match(bridge, /public void readingBars\(boolean hide\) \{/);
});

t('a chapter added above or dropped off the top keeps the place once, not twice', () => {
  /* The browser's scroll anchoring, left on, moved the view as well as the
   * reader: in Chromium it was thrown a whole chapter back on a trim and
   * forward on a prepend. Anchoring stays off; the reader keeps the place
   * itself, one way (keepPlace), with the observer for anything else. */
  assert.match(css, /\.page-viewport\.scrolling \{[^}]*overflow-anchor: none;/);
  const src = read('app/src/main/assets/www/js/reader.js');
  assert.match(src, /new ResizeObserver\(\(\) => keepPlace\(\)\)\.observe\(flow\)/);
  assert.ok(!/scrollHeight - before/.test(src), 'a sum still made for a chapter added above');
  assert.ok(!/viewport\.scrollTop -= height/.test(src), 'a sum still made for a chapter dropped');
});

/* The place kept, against a layout: jsdom lays nothing out, so a small one is
 * stood in for -- chapters of paragraphs, each so high, and the gap above
 * every chapter but the first (.chapter + .chapter, 2.5em) -- and the reader's
 * own keeping is driven against it. */
{
  const document = globalThis.document;
  const viewport = document.getElementById('page-viewport');
  const flow = document.getElementById('page-flow');
  reader.init({ onChange: () => {} });
  let scroll = 0;
  Object.defineProperty(viewport, 'scrollTop', { configurable: true, get: () => scroll, set: (v) => { scroll = Math.max(0, v); } });
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => 800 });
  const GAP = 40;
  const high = new WeakMap();
  // A hollow is as tall as it is set to be; the gap is between chapters (hollows are chapters to the stylesheet).
  const sectionHeight = (section) => (section.classList.contains('chapter-hollow')
    ? parseFloat(section.style.height) || 0
    : [...section.children].reduce((sum, p) => sum + (high.get(p) ?? 0), 0));
  const gapAbove = (section) => (section.previousElementSibling?.classList.contains('chapter') && section.classList.contains('chapter') ? GAP : 0);
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true,
    get: () => [...flow.children].reduce((sum, section) => sum + gapAbove(section) + sectionHeight(section), 0) });
  const top = (el) => {
    if (el.parentElement === flow) {
      let y = 0;
      for (const s of flow.children) {
        y += gapAbove(s);
        if (s === el) return y;
        y += sectionHeight(s);
      }
    }
    if (el.parentElement?.parentElement === flow) {
      let y = top(el.parentElement);
      for (const p of el.parentElement.children) { if (p === el) return y; y += high.get(p) ?? 0; }
    }
    return null;
  };
  const proto = Object.getPrototypeOf(Object.getPrototypeOf(viewport));
  const realRect = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const box = (y, h) => ({ top: y, bottom: y + h, height: h, left: 0, right: 400, width: 400, x: 0, y });
    if (this === viewport) return box(0, 800);
    const y = top(this);
    if (y == null) return realRect.call(this);
    const h = this.parentElement === flow ? sectionHeight(this) : (high.get(this) ?? 0);
    return box(y - scroll, h);
  };
  void proto;
  const chapter = (index, paragraphs = 10, each = 100) => {
    const section = document.createElement('section');
    section.className = 'chapter';
    section.dataset.chapter = String(index);
    for (let i = 0; i < paragraphs; i += 1) {
      const p = document.createElement('p');
      p.textContent = `c${index} p${i}`;
      high.set(p, each);
      section.appendChild(p);
    }
    return section;
  };
  const lay = (count, paragraphs, each) => {
    flow.innerHTML = '';
    for (let i = 0; i < count; i += 1) flow.appendChild(chapter(i, paragraphs, each));
    reader.state.mode = 'scroll';
    reader.state.loaded = [...Array(count).keys()];
  };
  const atTop = () => [...flow.querySelectorAll('p')].find((p) => p.getBoundingClientRect().bottom > 1);
  const { holdPlace, keepPlace, trimWindow } = reader.placeForTest;

  t('a chapter dropped off the top: emptied in its place, its room kept -- the line read stays put and the page is not moved at all', () => {
    lay(6, 10, 100);
    scroll = 5 * 1040 + 330;          // a third of a paragraph into the last chapter's fourth
    const line = atTop();
    const was = line.getBoundingClientRect().top;
    trimWindow('start');
    assert.equal(reader.state.loaded.length, 5);
    assert.ok(!flow.querySelector('[data-chapter="0"]'));
    assert.equal(line.getBoundingClientRect().top, was, 'the page skipped');
    // Nothing put back: where the page is scrolled to is not touched (under a finger, that was lost).
    assert.equal(scroll, 5 * 1040 + 330);
    const hollow = flow.firstElementChild;
    assert.ok(hollow.classList.contains('chapter-hollow'));
    assert.equal(hollow.dataset.from, '0');
    assert.equal(hollow.style.height, '1000px');
    assert.equal(hollow.textContent, '', 'its text kept');
  });

  t('hollows far behind are merged, their heights kept to part them again; nothing moves', () => {
    lay(20, 10, 100);
    scroll = 19 * 1040 + 200;
    const line = atTop();
    const was = line.getBoundingClientRect().top;
    trimWindow('start');
    assert.equal(reader.state.loaded.length, 5);
    assert.equal(line.getBoundingClientRect().top, was);
    assert.equal(scroll, 19 * 1040 + 200);
    const hollows = [...flow.querySelectorAll('.chapter-hollow')];
    assert.equal(hollows.length, 12);
    assert.deepEqual([hollows[0].dataset.from, hollows[0].dataset.to], ['0', '3']);
    // Which chapter a place among them is: by their heights.
    const { chapterInHollows, hollowBefore } = reader.placeForTest;
    assert.equal(chapterInHollows(hollows[0].getBoundingClientRect().top + 1040 * 2 + 5), 2);
    assert.equal(chapterInHollows(hollows[5].getBoundingClientRect().top + 5), 8);
    // The one before the first loaded, on its own: it was so already.
    const own = hollowBefore(15);
    assert.equal(own.dataset.from, '14');
    assert.equal(line.getBoundingClientRect().top, was);
  });

  t('a merged hollow parted for the chapter just before what is loaded: at its own height, nothing moving', () => {
    lay(20, 10, 100);
    scroll = 19 * 1040 + 200;
    trimWindow('start');
    const line = atTop();
    const was = line.getBoundingClientRect().top;
    // Fill back down to where only the merged one is before the first loaded.
    for (const h of [...flow.querySelectorAll('.chapter-hollow')].slice(1)) h.remove();
    const first = Number(flow.querySelector('[data-chapter]').dataset.chapter);
    const merged = flow.firstElementChild;
    const total = parseFloat(merged.style.height);
    merged.dataset.to = String(first - 1);
    const rooms = Array.from({ length: first }, () => 1000);
    merged.dataset.rooms = rooms.join(',');
    merged.dataset.boxes = Array.from({ length: first }, () => 1000).join(',');
    merged.dataset.from = '0';
    merged.style.height = `${rooms.reduce((a, b) => a + b, 0) + 40 * (first - 1)}px`;   // their gaps inside it
    void total;
    const at = line.getBoundingClientRect().top;
    const own = reader.placeForTest.hollowBefore(first);
    assert.equal(own.dataset.from, String(first - 1));
    assert.equal(own.style.height, '1000px');
    assert.equal(own.previousElementSibling.dataset.to, String(first - 2));
    assert.equal(line.getBoundingClientRect().top, at, 'parting moved the page');
    void was;
  });

  t('a picture above the screen arriving late: the page does not move', () => {
    lay(3, 10, 100);
    scroll = 2 * 1040 + 500;
    holdPlace();
    const line = atTop();
    const was = line.getBoundingClientRect().top;
    high.set(flow.children[1].children[2], 700);   // a picture in the chapter above, come in at its height
    keepPlace();
    assert.equal(line.getBoundingClientRect().top, was);
    // Growing below the line read: nothing to undo.
    const at = scroll;
    holdPlace();
    high.set(flow.children[2].children[9], 900);
    assert.equal(keepPlace(), 0);
    assert.equal(scroll, at);
  });

  t('a chapter added above: the line read stays put, at once and as its pictures come', () => {
    lay(2, 10, 100);
    scroll = 700;
    holdPlace();
    const line = atTop();
    const was = line.getBoundingClientRect().top;
    flow.insertBefore(chapter(9, 4, 250), flow.firstChild);
    keepPlace();
    assert.equal(line.getBoundingClientRect().top, was, 'moved by the chapter added');
    high.set(flow.firstChild.children[0], 1200);   // and one of its pictures arriving
    keepPlace();
    assert.equal(line.getBoundingClientRect().top, was, 'moved by its picture');
  });

  t('scrolled, or sent somewhere, since: never pulled back', () => {
    lay(3, 10, 100);
    scroll = 1500;
    holdPlace();
    scroll = 1900;                       // the reader scrolls on (or a mark is jumped to)
    high.set(flow.children[0].children[0], 600);
    assert.equal(keepPlace(), 0);
    assert.equal(scroll, 1900);
    // And from there it is held anew.
    const line = atTop();
    const was = line.getBoundingClientRect().top;
    high.set(flow.children[0].children[1], 300);
    keepPlace();
    assert.equal(line.getBoundingClientRect().top, was);
  });

  t('a chapter still on the screen is never dropped (chapters a few lines long)', () => {
    lay(7, 1, 100);
    scroll = 0;
    trimWindow('start');
    assert.equal(reader.state.loaded.length, 7);
    assert.ok(flow.querySelector('[data-chapter="0"]'));
    assert.equal(flow.querySelectorAll('.chapter-hollow').length, 0);
    // Read past them, they go.
    scroll = 6 * 140 - 40 + 10;
    trimWindow('start');
    assert.equal(reader.state.loaded.length, 5);
  });

  t('paged: nothing kept, nothing moved', () => {
    lay(2, 10, 100);
    reader.state.mode = 'paged';
    scroll = 300;
    holdPlace();
    high.set(flow.children[0].children[0], 900);
    assert.equal(keepPlace(), 0);
    assert.equal(scroll, 300);
  });

  t('a picture book in endless scroll runs edge to edge, top and bottom; its sides keep their margins', () => {
    const rule = css.match(/\.page-viewport\.scrolling\.edge-to-edge \{([^}]*)\}/);
    assert.ok(rule, 'no edge-to-edge rule');
    assert.match(rule[1], /^\s*top: 0; bottom: 0;\s*$/, 'more than the top and bottom changed');
    const edges = () => viewport.classList.contains('edge-to-edge');
    reader.state.mode = 'scroll';
    reader.state.pictureBook = true;
    reader.setEndless(true);
    assert.ok(edges(), 'a picture book in endless scroll kept its top and bottom bands');
    reader.setEndless(false);
    assert.ok(!edges(), 'scroll without endless: margins as set');
    reader.state.pictureBook = false;
    reader.setEndless(true);
    assert.ok(!edges(), 'a book of text lost its margins');
    reader.state.pictureBook = true;
    reader.state.mode = 'paged';
    reader.setEndless(true);
    assert.ok(!edges(), 'paged pictures lost their margins');
    reader.state.pictureBook = false;
    // Known when the book opens, the last book's never carried into the next.
    const src = read('app/src/main/assets/www/js/reader.js');
    assert.match(src, /state\.book = book;\s*\/\/[^\n]*\n\s*state\.pictureBook = false;\s*paintEdges\(\);/);
    assert.match(src, /state\.pictureBook = await pictures;\s*takeModeFor\([^\n]*\);\s*paintEdges\(\);/);
    // Long strips are picture books too: switched to scrolling for them first, then edged.
    assert.match(src, /holdForStrips\(await tall, settings\);\s*state\.pictureBook = await pictures;\s*takeModeFor\(\(await tall\) \? 'strips' : state\.pictureBook \? 'pictures' : 'text', settings\);\s*paintEdges\(\);/);
    assert.equal((src.match(/classList\.toggle\('scrolling', isScroll\(\)\);\s*paintEdges\(\);/g) || []).length, 3);
  });

  await t('the window only taller or shorter (bars, keyboard, insets sent again): a page being scrolled is not pulled back', async () => {
    lay(3, 10, 100);
    reader.state.mode = 'scroll';
    const book = reader.state.book;
    reader.state.book = { id: 'resized', title: 'Words' };
    reader.state.chapterIndex = 1;
    reader.placeForTest.relayout();          // laid out at this width
    scroll = 1500;
    reader.state.anchor = 0;                 // noted when scrolling last settled: the chapter's top
    reader.repaginate({ resized: true });
    scroll = 1564;                           // and the finger still moving, before the frame
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(scroll, 1564, 'pulled back to the place last noted');
    reader.state.book = book;
    // Sent from the app as resized, and only when the window or its insets really changed.
    const app = read('app/src/main/assets/www/js/app.js');
    assert.match(app, /if \(now === shape\) return;\s*shape = now;\s*if \(reader\.state\.book\) reader\.repaginate\(\{ resized: true \}\);/);
    // A change of width re-wraps the text: put back by the place, as before.
    const src = read('app/src/main/assets/www/js/reader.js');
    assert.match(src, /if \(isScroll\(\) && opts\.resized && flow\.clientWidth === wrapWidth\) \{/);
    assert.match(src, /flow\.style\.columnGap = '';\s*wrapWidth = flow\.clientWidth;/);
  });

  window.HTMLElement.prototype.getBoundingClientRect = realRect;
  flow.innerHTML = '';
  reader.state.mode = 'paged';
  reader.state.loaded = [];
}

t('the overlay never takes a touch, so text can be selected', () => {
  // It sat over the words, so a long press landed on it and Android's Copy,
  // Translate and Web search never appeared.
  assert.match(css, /\.tap-layer \{ pointer-events: none; \}/);
  assert.match(css, /\.page-flow \{\n  -webkit-user-select: text; user-select: text;/);
  assert.match(css, /-webkit-touch-callout: default/);
});

t('only the book\u2019s own words can be selected', () => {
  // One rule turns selection on, and it is on the container that holds
  // nothing but chapters. Everything else -- the header, the position line,
  // the copy row, every other screen -- inherits the app-wide `none`.
  const enabling = [...css.matchAll(/([^{}]+)\{[^}]*user-select:\s*text/g)]
    .map((m) => m[1].trim().split('\n').pop().trim());
  // The book, and anything typed into -- a field whose text cannot be
  // selected has no caret and no paste.
  assert.deepEqual(enabling.sort(), ['.page-flow', 'input, textarea'],
    `selection is enabled somewhere else: ${enabling.join(', ')}`);

  // And two things inside the flow that are not the author's words: the label
  // the app puts above a translated chapter, and illustrations, which would
  // otherwise offer the system's image menu.
  assert.match(css, /\.page-flow \.chapter::before \{ -webkit-user-select: none/);
  assert.match(css, /\.page-flow img, \.page-flow figure \{/);
  assert.match(css, /-webkit-touch-callout: none/);
});

t('the end of a chapter is reachable without the buttons', () => {
  /* Asked for both ways at different times, and both are right: a tap must
   * not turn a whole chapter by accident, and reaching the end should not
   * mean hunting for a button. Asking twice keeps them apart -- the second
   * tap is a page turn that happens to land on nothing, not a decision. */
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /edgeDirection === direction && Date\.now\(\) - edgeToldAt < 4000/);
  assert.match(app, /tap again to carry on/);
  assert.match(app, /await reader\.nextChapter\(\)/);
  // And it can be set to either extreme for anyone who wants one.
  const store = read('app/src/main/assets/www/js/store.js');
  assert.match(store, /chapterOnEdge: 'confirm'/);
  const panels = read('app/src/main/assets/www/js/panels.js');
  assert.match(panels, /Carry straight on/);
  assert.match(panels, /Only the buttons/);
});

t('pictures can be fitted more than one way', () => {
  // A page of prose and a page of comic want different things from the same
  // rule, and a scan of a two-page spread wants a third.
  for (const mode of ['screen', 'width', 'height', 'stretch', 'original', 'smart']) {
    assert.ok(css.includes(`[data-images="${mode}"]`), `no rule for ${mode}`);
  }
  // Fit screen neither crops nor distorts, so it is the default.
  const store = read('app/src/main/assets/www/js/store.js');
  assert.match(store, /imageFit: 'screen'/);
  // Smart fitting needs the shape of each picture, which is only known once
  // it has loaded.
  const reader = read('app/src/main/assets/www/js/reader.js');
  assert.match(reader, /classList\.toggle\('landscape'/);
  assert.match(reader, /classList\.toggle\('tall'/);
});

t('the body carries every setting the stylesheet reads', () => {
  // These were set from the reader and the settings panes but never from the
  // theme, so a fresh launch had none of them until a pane was opened.
  const theme = read('app/src/main/assets/www/js/theme.js');
  for (const key of ['marks', 'images', 'focus', 'keepParagraphs']) {
    assert.match(theme, new RegExp(`dataset\\.${key} =`), `${key} is not applied at launch`);
  }
  assert.match(theme, /--mark-opacity/);
});

t('a tap is a finger that neither moved nor lingered', () => {
  // Which is exactly what separates a page turn from the start of a
  // selection, and it is read from the host rather than the overlay.
  const app = read('app/src/main/assets/www/js/app.js');
  const taps = app.slice(app.indexOf('/* Taps, in both modes.'),
    app.indexOf('// Swipe, independently'));
  assert.match(taps, /moved \|\| Date\.now\(\) - tapAt > 400/);
  // And a tap that only dismisses an existing selection is not a turn either.
  assert.match(taps, /getSelection\?\.\(\)\.isCollapsed/);
  assert.match(taps, /reader\.cycleChrome\(\)/);

  // A swipe is the same shape as dragging out a selection, so it stands down
  // for one too -- otherwise the page turns out from under the selection.
  const swipe = app.slice(app.indexOf('// Swipe, independently'), app.indexOf("el('chapter-prev').onclick"));
  assert.match(swipe, /getSelection\?\.\(\)\.isCollapsed/);
});

t('turn() still refuses to change chapter in scroll mode', () => {
  // Tapping near the top jumped to the previous chapter, which is a violent
  // answer to "scroll up a bit".
  const reader = read('app/src/main/assets/www/js/reader.js');
  // Only the scroll branch. In paged mode turning past the last page moving
  // to the next chapter is exactly right.
  const turn = reader.slice(reader.indexOf('export function turn'), reader.indexOf('export function goToPage'));
  const scrollBranch = turn.slice(turn.indexOf('if (isScroll())'), turn.indexOf('const next = state.page'));
  assert.ok(!/Chapter\(/.test(scrollBranch), 'a tap can still fall through to a chapter change');
  assert.match(scrollBranch, /Math\.max\(0, Math\.min\(limit/, 'the scroll is not clamped at the ends');
});

t('the chapter buttons say when they cannot move', () => {
  // Doing nothing at the first chapter is correct, and indistinguishable
  // from being broken.
  const reader = read('app/src/main/assets/www/js/reader.js');
  assert.match(reader, /export function hasNextChapter/);
  assert.match(reader, /export function hasPrevChapter/);
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /Already at the first chapter/);
  assert.match(app, /el\('chapter-prev'\)\.disabled = !reader\.hasPrevChapter\(\)/);
});

t('the side tap zones leave a wide middle band', () => {
  const store = read('app/src/main/assets/www/js/store.js');
  const match = /tapZone: ([\d.]+)/.exec(store);
  assert.ok(match, 'no default tap zone');
  assert.ok(Number(match[1]) <= 0.2, `sides are ${match[1]} of the width each, which crowds the centre`);
});

t('an async bridge reply is parsed whichever shape it arrives in', () => {
  // The native side evaluated settle(id, true, {…}) with the JSON injected
  // raw, so the payload arrived already parsed -- and JSON.parse on an object
  // gives "[object Object]" and throws. Every translation failed on it.
  const translate = read('app/src/main/assets/www/js/translate.js');
  assert.match(translate, /if \(typeof value === 'object'\) return value/);
  const java = read('app/src/main/java/com/grimoire/ereader/TranslateBridge.java');
  assert.match(java, /JSONObject\.quote\(payloadJson\)/, 'the payload still crosses unquoted');
});

t('a book with no declared language is detected, not asked about', () => {
  // Switching translation on means wanting whatever is foreign translated.
  // Asking which language a scraped EPUB happens to be in is the wrong
  // question, and ML Kit does not detect on its own -- so identification is
  // run first, from the text.
  const java = read('app/src/main/java/com/grimoire/ereader/TranslateBridge.java');
  assert.match(java, /LanguageIdentification\.getClient\(\)/);
  assert.match(java, /"und"\.equals\(code\)/, 'an unidentifiable text is not handled');
  // Same language in and out is a no-op, not an error.
  assert.match(java, /if \(source\.equals\(target\)\)/);

  const store = read('app/src/main/assets/www/js/store.js');
  assert.ok(!/translateSource/.test(store), 'the source setting is back');
  const panels = read('app/src/main/assets/www/js/panels.js');
  assert.ok(!/Translate from/.test(panels), 'the source picker is back');

  const translate = read('app/src/main/assets/www/js/translate.js');
  assert.match(translate, /export function sourceFor\(book, text = ''\)/);
});

t('a failed translation can be diagnosed on the device', () => {
  // Six things can be wrong and unchanged titles distinguish none of them.
  const panels = read('app/src/main/assets/www/js/panels.js');
  assert.match(panels, /Check it works/);
  for (const row of ['Engine', 'Its language', 'Packs installed', 'Result']) {
    assert.ok(panels.includes(`'${row}'`), `the report does not mention ${row}`);
  }
});




t('the passage being read is held together across a re-flow', () => {
  // Changing the type size re-flows everything, and the paragraph someone is
  // halfway through can end up split across the break -- precisely the one
  // that should not be.
  const reader = read('app/src/main/assets/www/js/reader.js');
  assert.match(reader, /function keepPassageWhole/);
  // Only when it is actually split, and only that paragraph.
  assert.match(reader, /if \(startsIn === endsIn\) return/);
  assert.match(reader, /block\.classList\.add\('keep-whole'\)/);
  // One correction, not a loop: fixing a break can make another.
  const fn = reader.slice(reader.indexOf('function keepPassageWhole'));
  assert.equal((fn.slice(0, 1600).match(/keepPassageWhole\(/g) || []).length, 1,
    'the correction calls itself');
  assert.match(css, /\.page-flow \.keep-whole \{ break-inside: avoid/);
});

t('the desk is a workspace over the book, not a screen away from it', () => {
  const app = read('app/src/main/assets/www/js/app.js');
  // Where to come back to, recorded once when the desk opens.
  assert.match(app, /home: \{ chapterIndex: reader\.state\.chapterIndex/);
  assert.match(app, /async function closeDesk/);
  // Tapping outside is a peek at the page, not a close -- closing moves the
  // reader, which is not what tapping outside asks for.
  assert.match(app, /Dismissing by the scrim is a peek at the page/);
  // Pins belong to the desk and go with it.
  assert.match(app, /desk\.pinned\.push/);
  assert.match(app, /desk = null/);
});

t('a chapter does not wait forever for a picture', () => {
  // An image that fires neither load nor error would leave the chapter
  // waiting indefinitely, and a book that never opens is worse than one
  // measured a moment before its pictures arrive.
  const reader = read('app/src/main/assets/www/js/reader.js');
  const fn = reader.slice(reader.indexOf('function imagesSettled'));
  assert.match(fn.slice(0, 900), /Promise\.race/);
  assert.match(fn.slice(0, 900), /setTimeout\(res, 3000\)/);
});

t('the reel measures several pictures at once', () => {
  // Each measurement gives up after a few seconds if a picture will not
  // decode, and taken in turn that is a few seconds each -- a book with two
  // hundred illustrations would sit there for minutes before drawing
  // anything.
  const screens = read('app/src/main/assets/www/js/screens.js');
  assert.match(screens, /const AT_ONCE = 8/);
  assert.match(screens, /await Promise\.all\(unmeasured\.slice/);
  // Volumes lead the reel where a book has them.
  assert.match(screens, /new Set\(images\.map\(\(i\) => i\.volume\)\.filter\(Boolean\)\)/);
  assert.match(screens, /reelVolume && image\.volume !== reelVolume/);
  assert.match(css, /\.reel-volume \{/);
});

console.log('settings render for real');

// jsdom now has a working IndexedDB, so the panes can actually be rendered
// rather than pattern-matched. This exists because "the scroll toggle is
// absent" was reported twice and grepping the source said it was there.
const panels = await import(new URL('../app/src/main/assets/www/js/panels.js', import.meta.url).href);

async function renderPane(name) {
  await panels.openSettings(() => {});
  const button = [...document.getElementById('settings-strip').children]
    .find((b) => b.dataset.pane === name);
  button.onclick();
  await new Promise((r) => setTimeout(r, 80));
  return document.getElementById('settings-body').innerHTML;
}

const layoutPane = await renderPane('layout');
const behaviourPane = await renderPane('behaviour');

t('the layout pane really renders a paged/scroll switch', () => {
  assert.match(layoutPane, /Paged/);
  assert.match(layoutPane, /Scroll/);
  assert.match(layoutPane, /Endless/);
});

t('the behaviour pane renders its controls', async () => {
  // Not an empty pane pretending to be a feature.
  assert.ok(behaviourPane.length > 300, `behaviour pane was ${behaviourPane.length} chars`);
  assert.match(behaviourPane, /Tap the sides/);
});

t('a notice can be read through', () => {
  /* These say things about the page you are looking at -- that you have
   * reached the end of a chapter -- and a solid block covering the words it
   * is talking about is the wrong way round. */
  assert.match(css, /@supports \(backdrop-filter: blur\(6px\)\)/);
  assert.match(css, /color-mix\(in srgb, var\(--accent-900\) 62%, transparent\)/);
  assert.match(css, /backdrop-filter: blur\(7px\)/);

  /* The blur is what makes it legible: without it the text underneath shows
   * through as noise. So where it is unsupported the notice stays opaque
   * rather than becoming unreadable. */
  const plain = css.slice(css.indexOf('.toast {'), css.indexOf('@supports (backdrop-filter'));
  assert.match(plain, /background: var\(--accent-900\);/);
});

t('the annotation bar stays on the screen', () => {
  /* It used to measure the room above a selection and, finding little, place
   * itself above anyway -- so selecting a line near the top put the bar off
   * the top edge where most of it could not be seen. */
  const app = read('app/src/main/assets/www/js/app.js');
  const place = app.slice(app.indexOf('function placeAnnotateBar'), app.indexOf('function hideAnnotateBar'));
  assert.match(place, /if \(top > limit\) top = rect\.top - height - margin/);
  assert.match(place, /Math\.max\(margin, Math\.min\(top, Math\.max\(margin, limit\)\)\)/);
  // Measured, not guessed, so a taller bar is still placed correctly.
  assert.match(place, /bar\.offsetHeight/);
});

t('using the bar does not count as losing the selection', () => {
  /* Pressing a colour collapses the selection, which fired selectionchange,
   * which hid the bar -- so the press appeared to do nothing and the bar
   * vanished under the finger. */
  const app = read('app/src/main/assets/www/js/app.js');
  // (Now a moment from the press, ended by any end of the touch -- see test-select-chapters.)
  assert.match(app, /el\('annotate'\)\.addEventListener\('pointerdown', barUsed\)/);
  assert.match(app, /if \(usingBar\(\)\) return;/);
});

t('a mark can be taken off from the bar that made it', () => {
  // Removing was only reachable by tapping the mark afterwards to open its
  // note, which is not where anyone looks for it.
  const app = read('app/src/main/assets/www/js/app.js');
  assert.match(app, /el\('annotate-remove'\)\.hidden = !around/);
  assert.match(app, /await reader\.removeMark\(around\.id\)/);
  const reader = read('app/src/main/assets/www/js/reader.js');
  assert.match(reader, /export function markAt/);
});

t('a colour swatch is big enough to hit', () => {
  // A swatch was a 28px circle, about half what a finger needs, so taps
  // landed between them. The circle looks the same; the button is bigger.
  const rule = css.slice(css.indexOf('.annotate-colours button {'), css.indexOf('.annotate-colours button::before'));
  assert.match(rule, /width: 44px; height: 44px/);
  assert.match(css, /\.annotate-colours button::before/);
});

t('anything offered as a choice is big enough to press', () => {
  /* A chip is 23px tall at its own padding, which is half what a finger
   * needs. Finding an option and being unable to hit it is the same as the
   * option not being there. */
  const ruleFor = (selector) => {
    const at = css.indexOf(`${selector} {`);
    assert.ok(at > -1, `no rule for ${selector}`);
    return css.slice(at, css.indexOf('}', at));
  };
  assert.match(ruleFor('.chip'), /min-height: 40px/);
  assert.match(ruleFor('.seg button'), /min-height: 42px/);
  assert.match(ruleFor('.list-row'), /min-height: 48px/);
});

t('sideways scrolling does not fight the page turn', () => {
  // A paged layout is columns moved by a transform, and a scroller on the
  // same element competes with it: the flow shifts a little instead of the
  // page moving, and a tap meant for the middle lands on a surface that has
  // moved under it.
  for (const mode of ['height', 'original', 'smart']) {
    assert.ok(css.includes(`[data-mode="scroll"][data-images="${mode}"] .page-flow { overflow-x: auto; }`),
      `${mode} scrolls sideways in paged mode too`);
  }
});

t('picture fitting is reachable from the book, not only from settings', () => {
  // It is a decision made while looking at a page -- this volume is a scan of
  // a spread, that one is a long strip -- and a setting three screens away
  // from the page is a setting nobody finds.
  const screens = read('app/src/main/assets/www/js/screens.js');
  const layout = screens.slice(screens.indexOf('export async function openLayout'));
  for (const label of ['Fit screen', 'Fit width', 'Fit height', 'Stretch', 'Original', 'Smart']) {
    assert.ok(layout.includes(`'${label}'`), `${label} is not in the layout sheet`);
  }
  assert.match(layout, /store\.saveSettings\(\{ imageFit: value \}\)/);
});

t('every picture fitting is offered, drawn not just defined', () => {
  /* A rule in the stylesheet with no way to choose it is not a feature. */
  for (const label of ['Fit screen', 'Fit width', 'Fit height', 'Stretch',
    'Original size', 'Smart fit']) {
    assert.ok(behaviourPane.includes(label), `${label} is not offered`);
  }
});

console.log('settings panes update in place');

/* The Theme, Translation and Vault panes are each also a screen of their own,
 * and used to render into their own element which Settings then emptied into
 * itself. Every internal re-render went back to that now-hidden element, so
 * changing the engine, the target language, or downloading a pack all looked
 * like they did nothing at all. */

// A stand-in for the native bridge, so the pane has something to report.
window.GrimoireTranslate = {
  status: () => JSON.stringify({ engine: 'ondevice', configured: true }),
  supports: () => true,
  models: (id) => setTimeout(() => window.Grimoire.settle(id, true, '[]'), 0),
};
const translate = await import(new URL('../app/src/main/assets/www/js/translate.js', import.meta.url).href);
window.Grimoire = { settle: translate.settle };

const translationPane = await renderPane('translation');

t('the translation pane renders into the settings body', () => {
  assert.ok(translationPane.length > 500, `pane was ${translationPane.length} chars`);
  assert.equal(document.getElementById('language-body').innerHTML, '',
    'the pane rendered into its own hidden element instead');
});

t('changing the target language updates the pane you are looking at', async () => {
  const body = document.getElementById('settings-body');
  const chip = [...body.querySelectorAll('.chip')].find((c) => /Deutsch/.test(c.textContent));
  assert.ok(chip, 'no target-language chips rendered');
  chip.onclick();
  await new Promise((r) => setTimeout(r, 120));

  assert.equal(document.getElementById('language-body').innerHTML, '',
    'the re-render went to the hidden element again');
  const german = [...body.querySelectorAll('.chip')].find((c) => /Deutsch/.test(c.textContent));
  assert.equal(german.getAttribute('aria-pressed'), 'true',
    'the visible pane still shows the old selection');
});

t('every supported language can be downloaded, not just the library\u2019s', () => {
  assert.equal(typeof translate.allLanguages, 'function');
  // Well over the handful a library uses, and each with a readable name.
  const names = Object.keys(translate.LANGUAGE_NAMES);
  assert.ok(names.length >= 50, `only ${names.length} languages listed`);
  for (const tag of names) assert.ok(translate.LANGUAGE_NAMES[tag].length > 2);
  const panelsSrc = read('app/src/main/assets/www/js/panels.js');
  assert.match(panelsSrc, /Other languages \(\$\{rest\.length\}\)/);
});

t('scrolling, a swipe to read down the right edge or up from the progress bar is reading, not a jump', () => {
  /* Measured in Chromium with real touches, five chapters in the window: a
   * 165px swipe up that began on the rail moved the text 968px -- to where the
   * finger was on the rail -- against 205px a little further in; and a swipe
   * up that began on the progress bar went, on the lift, to the place under
   * where it started. Now the edge swipe moves the text as far as any other,
   * a quick swipe on the handle moves it by the finger's travel, the handle
   * rested on and dragged moves from where it was, and the bar lets a swipe
   * up or down go. A tap on the bar, and paged mode's rail, are as they were. */
  const css = read('app/src/main/assets/www/css/app.css');
  assert.match(css, /\[data-mode="scroll"\] \.scrub-rail \{ pointer-events: none; \}/);
  assert.match(css, /\[data-mode="scroll"\] \.scrub-thumb \{ pointer-events: auto; \}/);
  assert.match(css, /\[data-mode="scroll"\] \.scrub-thumb::after \{ content: ""; position: absolute; top: 0; bottom: 0; left: -11px; right: -11px; \}/);
  const app = read('app/src/main/assets/www/js/app.js');
  /* And the handle taken only when held still until it shows it: a right
   * thumb put down to read rests ~200ms before it swipes, and taken after
   * 180ms, a 250px swipe up threw the text back 10,583px (measured). Rested
   * up to 300ms and swiped now reads, 250px; held 700ms, it is taken. */
  assert.match(app, /const HOLD_MS = 450;/);
  assert.match(app, /from\.hold = setTimeout\(\(\) => \{\s*if \(railFrom !== from \|\| from\.moved \|\| from\.swiping\) return;\s*railOn = true;\s*scrub\(from\.y\);\s*\}, HOLD_MS\);/);
  assert.match(app, /if \(Math\.max\(dx, dy\) >= DRAG\) \{ railFrom\.moved = true; clearTimeout\(railFrom\.hold\); \}/);
  assert.match(app, /if \(railFrom\.handle\) \{\s*\/\/[^\n]*\n\s*railFrom\.swiping = true;\s*reader\.scrollTextBy\(railFrom\.last - touch\.clientY\);/);
  assert.match(app, /const railDone = \(\) => \{\s*clearTimeout\(railFrom\?\.hold\);/);
  assert.match(css, /\[data-mode="scroll"\] \.scrub-rail\.dragging \.scrub-thumb \{ width: 10px;/);
  assert.match(app, /railFrom\.fraction \+ \(clientY - railFrom\.y\) \/ Math\.max\(1, box\.height \* \(1 - Math\.min\(0\.94, reader\.viewportRatio\(\)\)\)\)/);
  // Paged, the rail goes to the finger still: a page marker within the chapter.
  assert.match(app, /handle: scrolling, fraction: scrolling \? reader\.scrollFraction\(\) : 0, swiping: false,/);
  // Nor an arc: a left thumb's flick goes up and to the right. Dragged only by a finger clearly along it (measured: an arc took chapter 1 to 17).
  assert.match(app, /const reading = barFrom\.along \? dy > 60 && dy > dx : dy >= 12 && dy \* 2 > dx;\s*if \(reading\) \{ barFrom = null; finish\(false\); return; \}\s*if \(!barFrom\.along && dx >= 14 && dx >= dy \* 2\) barFrom\.along = true;/);
  assert.match(app, /hit\.addEventListener\('touchend', \(\) => \{ barFrom = null; if \(at !== null\) finish\(true\); \}\);/);
  const reader = read('app/src/main/assets/www/js/reader.js');
  assert.match(reader, /export function scrollTextBy\(dy\) \{\s*if \(!isScroll\(\) \|\| !measurable\(\) \|\| !Number\.isFinite\(dy\)\) return;\s*viewport\.scrollTop \+= dy;/);
});

t('scrolling, the place is the first character at the top of the screen, and the book reopens at it to the pixel', () => {
  /* Measured in Chromium, scrolling: left with the top of the screen in a
   * chapter's last paragraph, the place saved was 0 and the book reopened at
   * the chapter's heading; reopened anywhere, it came back up to a screen
   * earlier each time (shown at the screenful, that saved as the place).
   * Now: the same line, every time, endless or not. */
  const src = read('app/src/main/assets/www/js/reader.js');
  assert.match(src, /if \(isScroll\(\)\) return scrollAnchor\(nodes, viewport\.scrollTop\);/);
  // Into the paragraph the top is in, halved to the character; below the last line, its last character -- never 0 for want of one.
  assert.match(src, /function scrollAnchor\(nodes, top\) \{[\s\S]*?if \(end < top - 2\) continue;[\s\S]*?while \(low < high\) \{[\s\S]*?return last \? last\.start \+ last\.length - 1 : 0;\s*\}/);
  // Opened at the place itself, not the screenful it falls in; on a last screen, the next chapter in first.
  assert.match(src, /const y = isScroll\(\) && anchor > 0 \? anchorOffset\(anchor\) : null;\s*const short = y !== null && !landAt\(y, anchor\);/);
  assert.match(src, /if \(short && state\.endless\) \{[\s\S]{0,200}await extendIfNeeded\(\);\s*const again = anchorOffset\(anchor, chapter\.index\);\s*if \(again !== null\) landAt\(again, anchor\);/);
  assert.match(src, /const reached = top >= y - 2;\s*state\.anchor = reached \? anchor : currentAnchor\(\);/);
});

console.log(`\n${pass} assertions passed`);
