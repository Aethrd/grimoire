/* App shell: routing, gestures, and the two hooks MainActivity calls. */

import * as store from './store.js';
import * as theme from './theme.js';
import * as reader from './reader.js';
import * as library from './library.js';
import * as screens from './screens.js';
import * as panels from './panels.js';
import * as fonts from './fonts.js';
import { playScene, letterMix } from './opening.js';
import * as syosetu from './syosetu.js';
import * as check from './check.js';
import { nameWithFormat, chapterHtml, plainTextOf } from './parse.js';
import * as glossary from './glossary.js';
import * as jsonEdits from './jsonedits.js';
import * as booktranslate from './booktranslate.js';
import * as build from './build.js';
import * as epub from './epub.js';
import * as trim from './trim.js';
import * as covers from './coverpage.js';
import { zipWriter } from './zipwriter.js';
import { pictureType, pictureName } from './picturesave.js';
import * as tags from './tags.js';
import * as shrink from './shrink.js';
import * as translate from './translate.js';
import * as blobs from './blobs.js';
import * as redact from './redact.js';
import * as frames from './frame.js';
import * as web from './web.js';
import * as ocr from './ocr.js';
import * as ocrEval from './ocr-eval.js';

const el = (id) => document.getElementById(id);
const { toast } = screens;

/* ── routing ──────────────────────────────────────────────────────────── */

const stack = ['library'];
let current = 'library';

function screenNode(name) {
  // Scoped to the container on purpose. This used to be a bare
  // document.querySelector, and the moment <body> gained a data-screen
  // attribute of its own it started matching that instead -- so the real
  // section was never switched off and screens piled up on top of each other.
  return document.getElementById('screens').querySelector(`[data-screen="${name}"]`);
}

/* ── what finishes while you read ─────────────────────────────────────
 *
 * Imports, builds and exports run on while you do something else, and that
 * something is often reading. Finishing used to break in on it: a build
 * opened the book it had made in place of the one being read, an import's
 * summary sat over the text, and an export brought up Android's save screen
 * mid-page. Now, while a book is open -- the reader, or one of its own
 * screens such as the index -- what was started elsewhere keeps its news and
 * its save screen until the book is put down. What was started from inside
 * the book still answers straight away: that was asked for there. */
let inBook = false;
const held = [];

let lastView = null;
function viewChanged() {
  // Left the Website screen part-way through changing a queued book: let it all go.
  if (lastView === 'web' && current !== 'web') dropWebEdit();
  lastView = current;
  const wasInBook = inBook;
  if (current === 'reader') inBook = true;
  else if (!BESIDE_THE_BOOK.has(current)) inBook = false;
  // Put down: a book switched to scrolling for its long strips goes back.
  if (wasInBook && !inBook) reader.releaseStrips().catch(() => {});
  document.body.classList.toggle('in-book', inBook);
  // On the page itself: no tab bar, so the progress strip is a pill under the top bar (see app.css).
  document.body.classList.toggle('on-page', current === 'reader');
  liftProgress();
  progress.seat();
  if (!inBook && held.length) {
    for (const deliver of held.splice(0)) {
      try { deliver(); } catch (error) { console.warn('A held notice could not be shown', error); }
    }
  }
}

/** Now, or once the book is put down. */
function whenNotReading(deliver, startedReading = false) {
  if (inBook && !startedReading) held.push(deliver);
  else deliver();
}

/** Resolves now, or once the book is put down. */
function untilNotReading(startedReading = false) {
  return new Promise((resolve) => whenNotReading(resolve, startedReading));
}

async function show(name, { replace = false } = {}) {
  if (name === current) return;
  /* A screen that does not exist is not navigated to.
   *
   * Switching the current one off and finding nothing to switch on leaves the
   * app a blank page with no way back, which is the worst thing it can do and
   * was one missing attribute value away. */
  if (!screenNode(name)) return;

  // Leaving the reader ends the session, so the log never counts the time
  // someone spent on the stats page as reading.
  // Await it: the stats screen reads the log the moment it opens, and an
  // unawaited flush would land just after it had rendered the old numbers.
  if (current === 'divide' && name !== 'divide') dividePages.release();
  /* Thumbnails of six hundred pages, held only while the screen is up.
   * Leaving without releasing them is the whole volume kept decoded for the
   * rest of the session. */
  if (current === 'remove' && name !== 'remove') {
    removeThumbs.release();
    looking = null;
    el('remove-look').hidden = true;
    el('remove-confirm').hidden = true;
  }

  if (current === 'reader' && name !== 'reader') {
    hideRedactChip();
    // Before anything is hidden, for the same reason as in back().
    reader.holdPosition();
    if (desk) await closeDesk({ returnHome: false });
    await reader.pauseSession();
    // Only when leaving the book, not when stepping into one of its own
    // screens: the index, the picture reel and the rest all leave the reader
    // and coming back is the whole point of them.
    if (!BESIDE_THE_BOOK.has(name)) await forgetTransientBook();
  }

  // Recorded before the change, or it is simply the screen just arrived at --
  // which is how in-book search kept behaving as though it had come from the
  // shelf.
  cameFrom = current;
  screenNode(current)?.removeAttribute('data-active');
  screenNode(name)?.setAttribute('data-active', '');
  current = name;

  if (replace) stack[stack.length - 1] = name;
  else if (stack[stack.length - 1] !== name) stack.push(name);

  // Leaving the library ends selection: the bar refers to books you can no
  // longer see.
  if (name !== 'library') clearSelection();
  /* The shelf becomes the place to pick what goes in Build only when asked
   * for, with Build's "Add books from the shelf…": going back to the shelf
   * with a build in it -- mid-download, say, to read -- is going to the shelf.
   * Anywhere else, picking is over. */
  if (name === 'library' && pickNext) { pickNext = false; startPicking(); }
  if (name === 'library' && shelfStale) { shelfStale = false; refreshShelf().catch(() => {}); }
  // Build with nothing in it and novels queued: their index, first.
  if (name === 'workshop' && build.isEmpty() && !buildRun && (webQueue.length || queueState.running)) buildIndex = true;
  else if (name !== 'library') endPicking();
  // The tab bar is app furniture; it has no business over a page of prose.
  document.body.dataset.view = name;
  viewChanged();
  el('tabbar').hidden = name === 'reader' || selecting();
  // Android's own bar at the foot (Back, Home, Recents): put away while a book is open.
  try { window.GrimoireNative?.readingBars?.(name === 'reader'); } catch { /* an older app */ }
  if (name !== 'reader') { hideEdgeHint(); el('chapter-pad').hidden = true; }
  else store.settings().then(paintChapterPad);
  for (const button of el('tabbar').children) {
    button.setAttribute('aria-pressed', String(button.dataset.go === name));
  }

  await enter(name);
}

async function enter(name) {
  switch (name) {
    case 'library': return refreshShelf();
    case 'sort': return screens.openSort();
    case 'workshop': return renderWorkshop();
    case 'web': return renderWeb();
    case 'sites': return renderSites();
    case 'divide': return renderDivide();
    case 'remove': return renderRemove();
    case 'bin': return purgeSuperseded().catch(() => 0).then(renderBin);
    // From the shelf, what it finds can be written out as the shelf's picks can.
    case 'find': if (cameFrom === 'reader') await bookReady(); return screens.initFind(goToMatch, cameFrom === 'reader', exportFound);
    // The book's own screens: drawn once the book being opened is in (see bookReady).
    case 'toc':
      if (opening) el('toc-list').innerHTML = '<p class="muted" style="padding:24px 16px">Opening the book…</p>';
      return bookReady().then(() => current === 'toc' && screens.openToc(goToChapter));
    case 'reel': return bookReady().then(() => {
      if (current !== 'reel') return null;
      return reader.state.book ? screens.openReel(reader.state.book.id, jumpToImage) : emptyReel();
    });
    case 'layout': await bookReady(); return reader.state.book
      ? screens.openLayout(reader.state.book.id)
      : (el('layout-body').innerHTML = '<p class="muted" style="padding:24px 0">Open a book first.</p>');
    case 'folders': return panels.openFolders(openFolder);
    case 'settings': return panels.openSettings(refreshShelf);
    case 'appearance': return panels.openAppearance();
    case 'language': return panels.openLanguage();
    case 'stats': return statsLive.open();
    case 'vault': return panels.openVault(refreshShelf);
    case 'reader': return;   // opened by picking a book, never by a tab
    default: return;
  }
}

function emptyReel() {
  // A book still being opened is not "no book": said as what it is.
  if (opening) { el('reel-grid').innerHTML = '<p class="muted" style="padding:24px 0">Opening the book…</p>'; return; }
  el('reel-counts').textContent = '';
  el('reel-grid').innerHTML = '<p class="muted" style="padding:24px 0">Open a book to see its images.</p>';
}

function back() {
  if (stack.length <= 1) {
    // Tab screens replace rather than stack, so there is nothing to pop from
    // one. Back should still return to the shelf rather than leave the app --
    // only the shelf itself is a place you exit from.
    if (TABS.includes(current) && current !== 'library') {
      show('library', { replace: true });
      return true;
    }
    return false;
  }
  stack.pop();
  const target = stack[stack.length - 1];
  const previous = current;

  /* Where you were, captured before the screen is taken away.
   *
   * A hidden element has no layout, so its scroll position reads as zero --
   * and in scroll mode the position is derived from exactly that. Hiding the
   * reader first and saving afterwards recorded the top of the chapter for
   * anyone who left while part way down one.
   */
  if (previous === 'reader') reader.holdPosition();

  screenNode(current)?.removeAttribute('data-active');
  screenNode(target)?.setAttribute('data-active', '');
  current = target;
  document.body.dataset.view = target;
  viewChanged();
  /* Out of a book, the screen arrived at is drawn once what was read has
   * been written: the last position, the book finished, the status the
   * reading gives it. Drawn straight away, the shelf showed the book as it
   * was when opened -- a book just finished still said Reading, one picked
   * up again still said On hold -- until something else redrew it. (back()
   * itself stays synchronous: Android asks whether back was handled.) */
  const written = previous === 'reader' ? reader.pauseSession().catch(() => {}) : null;
  el('tabbar').hidden = target === 'reader';
  if (written) written.then(() => { if (current === target) enter(target); });
  else enter(target);
  // Back into a book that was changed while it was away.
  if (target === 'reader') reloadReader();
  return true;
}

/* ── library ──────────────────────────────────────────────────────────── */

/**
 * The folder the shelf is filtered to, or null for everything.
 *
 * Mirrored from settings so the shelf can render synchronously, but settings
 * is what survives a relaunch -- as a module variable alone it was forgotten
 * every time the app was closed.
 */
/**
 * Discard a book that was only being looked at.
 *
 * Deliberately on leaving the reader rather than at the next launch: someone
 * who opened a file to glance at it should not find it still taking up space
 * days later because the app was never restarted.
 */
/* Screens that belong to the book being read.
 *
 * Going to one of these is not leaving the book. Treating it as leaving meant
 * a book that was only passing through -- opened from a file manager and not
 * yet kept -- was deleted the moment its index or picture reel was opened,
 * and both came up empty because the book had just been thrown away.
 */
const BESIDE_THE_BOOK = new Set(['toc', 'reel', 'find', 'layout', 'settings', 'marks', 'remove']);

async function forgetTransientBook() {
  const book = reader.state.book;
  if (!book?.transient) return;
  await store.deleteBook(book.id).catch(() => {});
  reader.state.book = null;
}

let activeFolder = null;

/* The screen the current one was opened from. Search needs it: reader.state
   keeps the last book open so it can be resumed, so "has a book ever been
   opened" is true forever -- and searching from the shelf kept offering
   in-book scopes and the in-book query. */
let cameFrom = 'library';

async function openFolder(folder) {
  activeFolder = folder;
  // Kept for next time, not waited on: the folder opens even if saving is slow, or fails.
  store.saveSettings({ shelfFolder: folder }).catch(() => {});
  // show() returns early when the screen is already showing, so clearing the
  // filter from the shelf itself would otherwise change nothing on screen.
  if (current === 'library') await refreshShelf();
  else show('library', { replace: true });
}

/** Said once, briefly, when books have just been put on hold. */
function heldNote(count, days) {
  if (!count) return;
  toast(`${count} book${count === 1 ? '' : 's'} not read for ${days} day${days === 1 ? '' : 's'} put on hold`, 5000);
}

async function putQuietOnHold() {
  const count = await library.holdQuietBooks().catch(() => 0);
  if (!count) return;
  shelfChanged();
  heldNote(count, (await store.settings()).autoHoldDays ?? 5);
}

/* Drawn one at a time, the last always from the library as it is now.
 *
 * With novels downloading, the shelf is drawn again and again -- each book
 * coming in, each change in what is unfinished -- and a drawing reads every
 * book before it draws. Two at once, the one that read the library first
 * could finish last and draw over the other: back from a book, its "last
 * read" and status came up as they were before it was read. A drawing asked
 * for while one is under way now waits for it, and one more is drawn after,
 * from what the library is then; any number asked for meanwhile are that one. */
let shelfDrawing = null;
let shelfAgain = false;
/* The shelf changed behind another screen -- a download's book appearing on
 * it, a book done -- is drawn again when it is next shown, not left as it was
 * when it was last looked at (seven downloading, three on the shelf). On it
 * now: drawn at once. */
let shelfStale = false;
function shelfChanged() {
  if (current === 'library') refreshShelf().catch(() => {});
  else shelfStale = true;
}

function refreshShelf() {
  shelfStale = false;
  if (shelfDrawing) {
    shelfAgain = true;
    return shelfDrawing;
  }
  shelfDrawing = (async () => {
    do {
      shelfAgain = false;
      await drawShelf();
    } while (shelfAgain);
    noteLibrarySize();
  })().finally(() => { shelfDrawing = null; });
  return shelfDrawing;
}

async function drawShelf() {
  await library.renderShelf({
    onOpen: onTileTap, onLongPress: onTileHold, selection,
    selecting: selectMode, folder: activeFolder,
    onNotice: (message) => toast(message, 6000),
    onClearFolder: () => openFolder(null),
  });
  // The folder lists on the stats page follow the shelf, even while shown --
  // an import or a build finishing behind them: once it has (statsLive).
  if (current === 'stats') statsLive.changed();
}

/* The library's storage not answering, while the app is in use (store.js):
 * said once, plainly, with what to do -- not left as buttons that do nothing.
 * Not said over the "did not open" card, which says it already. */
let troubleSaid = false;
window.addEventListener('grimoire:storage-trouble', () => {
  if (troubleSaid || libraryHeld) return;
  troubleSaid = true;
  toast('The app’s storage has stopped answering. Your books are not lost: close the app fully (swipe it away) and open it again. Do not import or restore anything until they are back.', 15000, { topic: 'files' });
  setTimeout(() => { troubleSaid = false; }, 10 * 60 * 1000);
});

/* The text border, set on the page (frame.js editTextBorder): from Layout or
 * Settings, the reader is gone to, its bars put away, and the border drawn
 * over the open page. Each drag let go lays the page out in it; Save keeps
 * it for every book (it is the screen's, as margins are), Cancel puts back
 * what was there. */
async function openTextBorder() {
  if (!reader.state.book) { toast('Open a book first: the text border is set on its page.', 4000); return; }
  if (current !== 'reader') await show('reader');
  const bookId = reader.state.book.id;
  const before = await store.layoutFor(bookId);
  const chrome = reader.state.chrome;
  reader.setChrome('none');
  const box = () => {
    const r = el('page-host').getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };
  const shown = (edges) => { reader.applyLayout({ ...before, edges }); reader.repaginate(); };
  const kept = await frames.editTextBorder(reader.textEdges(before), {
    box,
    onTry: shown,
    defaults: { l: store.DEFAULT_LAYOUT.margin, r: store.DEFAULT_LAYOUT.margin, t: store.DEFAULT_LAYOUT.vmargin, b: store.DEFAULT_LAYOUT.vmargin },
  });
  if (kept) {
    // The two margins of before kept as near as they go, for what still reads them.
    const next = await store.saveLayout(bookId, {
      edges: kept, margin: Math.round((kept.l + kept.r) / 2), vmargin: Math.round((kept.t + kept.b) / 2),
    });
    reader.applyLayout(next);
  } else {
    reader.applyLayout(before);
  }
  reader.repaginate();
  reader.setChrome(chrome || 'none');
}
window.addEventListener('grimoire:text-border', () => { openTextBorder().catch((error) => toast(`Text border: ${error.message || error}`)); });
// A book named in "What takes the room" (panels.js), made smaller from there.
window.addEventListener('grimoire:keep-smaller', async (event) => {
  const books = (await Promise.all((event.detail?.ids || []).map((id) => store.get('books', id)))).filter(Boolean);
  if (books.length) askKeepSmaller(books, books.length === 1 ? `“${library.displayTitle(books[0])}”` : `${books.length} books`);
});

/* The stats page, kept up to date while it is open: every minute, the heat
 * map and all -- unless an operation is under way (a download, an export, an
 * import, a translation: anything with a row in the progress panel), when
 * it waits: drawn once the last of them has finished, or once a day if they
 * run that long. Redrawn where it was: the page scrolled where it was, the
 * weeks where they were, and not under a day's card left open. */
const STATS_EVERY_MS = 60 * 1000;
const STATS_AT_LEAST_MS = 24 * 60 * 60 * 1000;
const statsLive = (() => {
  let timer = null;
  let drawnAt = 0;
  let owed = false;
  const shown = () => current === 'stats';
  async function draw() {
    const body = el('stats-body');
    const scrolled = body?.scrollTop || 0;
    const weeks = body?.querySelector('.heat-scroll');
    // Scrolled back to older weeks: kept there. At this week (the end): this week still.
    const back = weeks && weeks.scrollLeft < weeks.scrollWidth - weeks.clientWidth - 2 ? weeks.scrollLeft : null;
    drawnAt = Date.now();
    owed = false;
    await panels.openStats({ onOpen: openFromStats });
    if (!body) return;
    body.scrollTop = scrolled;
    if (back != null) {
      const now = body.querySelector('.heat-scroll');
      requestAnimationFrame(() => { if (now) now.scrollLeft = back; });
    }
  }
  /** Drawn now, or owed until nothing is running (or a day has gone by). */
  function due() {
    if (!shown()) { stop(); return; }
    const reading = !!el('stats-body')?.querySelector('.heat-tip:not([hidden])');
    if (progress.running || reading) {
      owed = true;
      if (!reading && Date.now() - drawnAt >= STATS_AT_LEAST_MS) draw().catch(() => {});
      return;
    }
    draw().catch(() => {});
  }
  function stop() { clearInterval(timer); timer = null; }
  // Listened to from the first opening (progress is made further down this file).
  let listening = false;
  return {
    /** The page opened: drawn, and every minute after while it is open. */
    open() {
      if (!listening) {
        listening = true;
        progress.listen((running) => { if (!running && owed && shown()) due(); });
      }
      stop();
      timer = setInterval(due, STATS_EVERY_MS);
      return draw();
    },
    /** Something it shows has changed (the shelf): drawn, or once operations finish. */
    changed: due,
  };
})();

/** A title tapped in the stats page's folder lists: a book opens, a
 *  bundle asks which edition, as on the shelf. */
function openFromStats(book) {
  if (book.bundle) return openBundleSheet(book.bundle);
  return openBook(book);
}

/**
 * Point the grey filters at the conversion this book actually wants.
 *
 * Worked out once from a handful of its pages and remembered on the book, so
 * it costs a canvas pass the first time the book is greyed and nothing
 * afterwards. Not awaited: the book opens now and the filter follows.
 *
 * Nothing happens at all when greying is off, which is the default -- a
 * screen that shows colour shows the page as it was drawn.
 */
/* The book the grey conversion was last settled for. */
let greyMixFor = null;

function settleGreyMix(book) {
  /* Called from the repaint rather than from one way of opening a book.
   *
   * There are several ways in -- a tile, a bundle, a search result, a file
   * handed over from another app -- and hanging this off one of them meant it
   * ran for some books and not others. The repaint happens for all of them.
   */
  if (!book || greyMixFor === book.id) return;
  greyMixFor = book.id;

  store.settings().then((settings) => {
    if (settings.greyscale === 'off') {
      theme.useGreyMix('luminance');
      return null;
    }
    return library.greyMixFor(book).then((name) => theme.useGreyMix(name || 'luminance'));
  }).catch((error) => {
    // Swallowed silently, this hid the fact that the whole thing was never
    // running. Greying falls back to luminance either way, so a failure here
    // costs nothing except the measurement -- but it should still be visible.
    console.warn('Could not settle the grey conversion', error);
    theme.useGreyMix('luminance');
  });
}

/* The book being read in, while it is: the reader shows at once, and the book
 * is only its own once it has been written down as opened and its chapters
 * read in (not its first page drawn: see reader.open's onBook) -- which,
 * with downloads writing to the library meanwhile, can take a few seconds. Its
 * index, picture reel and the rest wait for it rather than draw nothing (they
 * came up "Open a book to see its images", and stayed so). */
let opening = null;
const bookReady = () => opening || Promise.resolve();

/* The scene's drifting letters in the library's own writing (opening.js
 * letterMix): read from the books held in memory, never waited for -- until
 * it comes, and if it fails, the mix as it always was. */
const libraryLetters = (title) => store.all('books').then((books) => letterMix(books, { title })).catch(() => null);

/* The opening scene (opening.js), over the page while a book opens -- only
 * if it takes longer than SOON_MS: a short book opens straight to its page,
 * with no loader flashed at it. Shown, it fades in, stays at least STAY_MS,
 * and fades out into the page. */
const openingScreen = (() => {
  const SOON_MS = 330;
  const STAY_MS = 600;
  let timer = null;
  let shownAt = 0;
  let scene = null;
  let leaving = null;
  function show(book) {
    const node = el('opening');
    if (!node) return;
    clearTimeout(leaving);
    el('opening-title').textContent = library.displayTitle(book);
    const chapters = book.chapters || book.chapterCount || 0;
    el('opening-meta').textContent = chapters ? `Opening · ${chapters.toLocaleString()} chapter${chapters === 1 ? '' : 's'}` : 'Opening';
    node.classList.remove('leaving');
    node.hidden = false;
    if (!scene) scene = playScene(el('opening-scene'), { glyphs: library.displayTitle(book), letters: libraryLetters(library.displayTitle(book)) });
    requestAnimationFrame(() => node.classList.add('shown'));
    shownAt = Date.now();
  }
  function hide() {
    const node = el('opening');
    if (!node || !shownAt) return;
    const stay = Math.max(0, STAY_MS - (Date.now() - shownAt));
    shownAt = 0;
    leaving = setTimeout(() => {
      node.classList.add('leaving');
      node.classList.remove('shown');
      leaving = setTimeout(() => {
        node.hidden = true;
        scene?.stop();
        scene = null;
      }, 320);
    }, stay);
  }
  return {
    /** A book begun opening: the scene comes if it is still opening in a moment. @returns done() */
    soon(book) {
      clearTimeout(timer);
      let over = false;
      timer = setTimeout(() => { if (!over) show(book); }, SOON_MS);
      return () => { over = true; clearTimeout(timer); hide(); };
    },
  };
})();

async function openBook(book, opts) {
  // Opened afresh, so nothing is waiting to be reopened.
  readerStale = null;
  // Another book: the last one's page and name are cleared before the reader
  // shows, not left up until this one has been read in.
  if (reader.state.book?.id !== book.id) blankReader(book);
  let done = () => {};
  const mine = new Promise((resolve) => { done = resolve; });
  opening = mine;
  // Ready once the book and its chapters are in -- not once its first page is drawn.
  const ready = () => { done(); if (opening === mine) opening = null; };
  // Slow to open (a long book, the library busy): the opening scene over it meanwhile.
  const opened = openingScreen.soon(book);
  try {
    await show('reader');
    await readIn(book, { ...opts, onBook: ready });
  } finally {
    ready();
    opened();
  }
}

async function readIn(book, opts) {
  try {
    // Opened, not read: neither Continue nor the status follows this, because
    // glancing at a book is not reading it. (Kept, so a book just opened is
    // never taken for a half-finished import and cleared.)
    /* Stamped on the book as it is stored now, not on the copy that was
     * tapped. The shelf hands over the record it drew the tile from, which
     * can be older than the book: writing that back undid whatever had been
     * saved since -- a cover just replaced came back as the old one, and the
     * new one's place in the book was forgotten, so it could not be removed. */
    // In one transaction, that field alone; a book no longer there not written back.
    // Opened only to look at a problem: not even that it was opened.
    if (!opts?.look) await store.update('books', book.id, (current) => ({ ...current, lastOpenedAt: Date.now() }));
    await reader.open(book.id, opts);
    paintReader();
    if ((await store.settings()).keepScreenOn) window.GrimoireNative?.keepScreenOn?.(true);
  } catch (error) {
    toast(error.message);
    back();
  }
}

/* ── a book run through a JSON file of edits ─────────────────────────────
 *
 * An editorial pass (chapter, paragraph, find → replace) or find → replace
 * pairs (jsonedits.js). Planned and shown first -- how many apply, which do
 * not and why, examples -- with its kinds of edit to leave out; applied only
 * on Apply, every chapter keeping what it was so the run can be undone.
 */
let jsonEditState = null;   // { book, file, plan, only: Set|null, categories: Map }

const CATEGORY_NAMES = {
  english_smoothing: 'Smoothing', grammar_punctuation: 'Grammar', mistranslation: 'Mistranslation',
  terminology_consistency: 'Terms', omission_restored: 'Restored', added_or_wrong_content_removed: 'Removed',
};
const categoryName = (key) => CATEGORY_NAMES[key] || String(key || 'other').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

async function openJsonEdits(book) {
  const held = await store.get('books', book.id);
  jsonEditState = { book: held || book, file: null, plan: null, only: null, categories: new Map() };
  el('jsonedit-title').textContent = `Edits · ${library.displayTitle(book)}`;
  paintJsonEdits();
  el('jsonedit-sheet').hidden = false;
}

function closeJsonEdits() {
  if (el('jsonedit-sheet').hidden) return false;
  el('jsonedit-sheet').hidden = true;
  jsonEditState = null;
  el('jsonedit-list').replaceChildren();
  return true;
}

function paintJsonEdits(working = '') {
  const s = jsonEditState;
  if (!s) return;
  const summary = el('jsonedit-summary');
  const list = el('jsonedit-list');
  const filter = el('jsonedit-filter');
  const run = s.book.lastEditRun;
  el('jsonedit-undo').hidden = !run || !!s.plan;
  if (run) el('jsonedit-undo').textContent = `Undo last run (${run.chapters.length} chapter${run.chapters.length === 1 ? '' : 's'})`;
  el('jsonedit-apply').hidden = !s.plan || !s.plan.chapters.length;
  el('jsonedit-top').hidden = el('jsonedit-apply').hidden;
  el('jsonedit-pick').textContent = s.plan ? 'Another file…' : 'Choose file…';
  filter.replaceChildren();
  list.replaceChildren();
  if (working) { summary.textContent = working; return; }
  if (!s.plan) {
    summary.textContent = 'Choose a JSON file of edits: an editorial pass that lists chapters, paragraphs and find → replace for each, '
      + 'or a list of find → replace pairs for the whole book. You will see what it would change before anything is changed.'
      + (run ? ` Last run: ${run.file}, ${run.edits.toLocaleString()} edit${run.edits === 1 ? '' : 's'} in ${run.chapters.length} chapters.` : '');
    return;
  }
  const p = s.plan;
  const failed = p.failed.length;
  summary.textContent = p.kind === 'chapters'
    ? `${p.file}: ${p.done.toLocaleString()} edit${p.done === 1 ? '' : 's'} will apply in ${p.chapters.length} chapter${p.chapters.length === 1 ? '' : 's'}`
      + (failed ? ` · ${failed.toLocaleString()} cannot (listed first, left as they are)` : ' · every edit found')
      + (p.unmatched.length ? ` · ${p.unmatched.length} chapter${p.unmatched.length === 1 ? '' : 's'} of the file not in this book` : '')
      + '. Each chapter keeps what it was: “Undo last run” puts the book back.'
    : `${p.file}: ${p.done.toLocaleString()} replacement${p.done === 1 ? '' : 's'} in ${p.chapters.length} chapter${p.chapters.length === 1 ? '' : 's'}. “Undo last run” puts the book back.`;
  // Kinds of edit, each to keep or leave out.
  if (p.kind === 'chapters' && s.categories.size > 1) {
    for (const [key, count] of [...s.categories].sort((a, b) => b[1] - a[1])) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      const on = !s.only || s.only.has(key);
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
      chip.textContent = `${on ? '✓ ' : ''}${categoryName(key)} ${count.toLocaleString()}`;
      chip.onclick = () => {
        const only = new Set(s.only || s.categories.keys());
        if (only.has(key)) only.delete(key); else only.add(key);
        if (!only.size) return;
        s.only = only.size === s.categories.size ? null : only;
        replanJsonEdits();
      };
      filter.appendChild(chip);
    }
  }
  const head = (text) => {
    const h = document.createElement('p');
    h.className = 'check-head';
    h.textContent = text;
    list.appendChild(h);
  };
  const item = (sev, where, text, ex) => {
    const row = document.createElement('div');
    row.className = 'check-item';
    row.dataset.sev = sev;
    row.innerHTML = '<span class="sev"></span><span class="what"></span>';
    row.querySelector('.sev').textContent = sev;
    row.querySelector('.what').innerHTML = `<span class="where"></span> <span class="txt"></span>`;
    row.querySelector('.where').textContent = where;
    row.querySelector('.txt').textContent = text;
    if (ex) {
      const e = document.createElement('span');
      e.className = 'ex';
      e.textContent = ex;
      row.appendChild(e);
    }
    list.appendChild(row);
  };
  // Chapters by the number the file gives them (its "chapter"), as it is read beside the file.
  const chapterName = (n) => `Chapter ${n}`;
  if (failed) {
    head(`Cannot apply · ${failed}`);
    for (const f of p.failed.slice(0, 200)) {
      item('✗', f.chapter != null ? `${chapterName(f.chapter)} · ${f.id || ''}` : (f.id || ''), f.why, f.find ? `“${f.find.slice(0, 140)}${f.find.length > 140 ? '…' : ''}”` : '');
    }
    if (failed > 200) item('·', '', `and ${failed - 200} more`, '');
  }
  if (p.kind === 'pairs') {
    head('Pairs');
    p.pairs.forEach((pair, i) => item(p.counts[i] ? '✓' : '·', `${p.counts[i].toLocaleString()}×`, `${pair.find} → ${pair.replace || '(removed)'}`, ''));
  }
  head(`Will change · ${p.chapters.length} chapter${p.chapters.length === 1 ? '' : 's'}`);
  let shown = 0;
  for (const change of p.chapters) {
    if (shown >= 150) { item('·', '', `and ${p.chapters.length - shown} more chapters`, ''); break; }
    shown += 1;
    const examples = (change.done || []).slice(0, 3)
      .map((d) => `− ${d.before || ''}\n+ ${d.after || ''}`).join('\n\n');
    const n = p.kind === 'chapters' ? change.done.length : change.total;
    const name = change.chapter != null ? chapterName(change.chapter) : (change.title || chapterName(change.index + 1));
    const renamed = change.newTitle && change.newTitle !== change.title ? `title now “${change.newTitle}” · ` : '';
    item('✓', name, `${renamed}${n} edit${n === 1 ? '' : 's'}`, examples);
  }
}

async function replanJsonEdits() {
  const s = jsonEditState;
  if (!s?.file) return;
  paintJsonEdits('Reading the book against the file…');
  try {
    s.plan = await jsonEdits.planBook(s.book, s.file, {
      only: s.only,
      onProgress: (f) => { el('jsonedit-summary').textContent = `Reading the book against the file… ${Math.round(f * 100)}%`; },
    });
  } catch (error) {
    s.plan = null;
    console.warn('json edits: plan failed', error);
    toast(`Could not read the book against that file: ${error.message || error}`, 6000, { kind: 'failed' });
  }
  if (jsonEditState === s) paintJsonEdits();
}

function wireJsonEdits() {
  el('jsonedit-close').onclick = () => closeJsonEdits();
  el('jsonedit-sheet').onclick = (e) => { if (e.target === el('jsonedit-sheet')) closeJsonEdits(); };
  el('jsonedit-pick').onclick = () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    // Typed loosely on purpose: a .json through a chat app is often "some file".
    picker.accept = 'application/json,text/plain,application/octet-stream,.json,.txt';
    picker.onchange = async () => {
      const chosen = picker.files?.[0];
      const s = jsonEditState;
      if (!chosen || !s) return;
      try {
        const text = await (typeof chosen.text === 'function' ? chosen.text() : new Response(chosen).text());
        s.file = jsonEdits.readEditFile(text, chosen.name);
      } catch (error) {
        toast(`That file cannot be used: ${error.message || error}`, 6000, { kind: 'failed' });
        return;
      }
      s.only = null;
      s.categories = new Map();
      if (s.file.kind === 'chapters') {
        for (const entry of s.file.chapters) for (const e of entry.edits) s.categories.set(e.category || 'other', (s.categories.get(e.category || 'other') || 0) + 1);
      }
      await replanJsonEdits();
    };
    picker.click();
  };
  const applyEdits = async () => {
    const s = jsonEditState;
    if (!s?.plan?.chapters.length || el('jsonedit-apply').disabled) return;
    const plan = s.plan;
    el('jsonedit-apply').disabled = true;
    el('jsonedit-apply-top').disabled = true;
    paintJsonEdits('Applying…');
    try {
      const run = await jsonEdits.applyPlan(s.book, plan, {
        onProgress: (f) => { el('jsonedit-summary').textContent = `Applying… ${Math.round(f * 100)}%`; },
      });
      if (reader.state.book?.id === s.book.id) readerStale = { bookId: s.book.id, land: null };
      closeJsonEdits();
      await refreshShelf();
      toast(`${run.edits.toLocaleString()} edit${run.edits === 1 ? '' : 's'} applied in ${run.chapters.length} chapter${run.chapters.length === 1 ? '' : 's'}`
        + (plan.failed.length ? ` · ${plan.failed.length} could not be (left as they were)` : '')
        + ' — long-press the book, Edits, to undo', 7000, { kind: 'done' });
    } catch (error) {
      console.warn('json edits: apply failed', error);
      toast(`The edits could not all be saved: ${error.message || error}`, 7000, { kind: 'failed' });
      paintJsonEdits();
    } finally {
      el('jsonedit-apply').disabled = false;
      el('jsonedit-apply-top').disabled = false;
    }
  };
  // Two Apply buttons, one at the top so the list needs no scrolling first: one action.
  el('jsonedit-apply').onclick = applyEdits;
  el('jsonedit-apply-top').onclick = applyEdits;
  el('jsonedit-undo').onclick = async () => {
    const s = jsonEditState;
    if (!s?.book.lastEditRun) return;
    const { restored, kept } = await jsonEdits.undoRun(s.book);
    if (reader.state.book?.id === s.book.id) readerStale = { bookId: s.book.id, land: null };
    closeJsonEdits();
    await refreshShelf();
    toast(`${restored} chapter${restored === 1 ? '' : 's'} put back as they were`
      + (kept ? ` · ${kept} changed since, left as they are` : ''), 6000, { kind: 'done' });
  };
}

/* ── a book's glossary ─────────────────────────────────────────────────
 *
 * Its names and terms, and how each is translated (glossary.js): edited here
 * row by row, found in the book by the AI model, brought in from a file --
 * Glossarion's own included -- and written out again. Nothing is kept until
 * Save, so a scan or an import can be looked over first.
 */

let glossaryState = null;   // { book, entries, scanned, fresh: Set, filter }

async function openGlossary(book) {
  const loaded = await glossary.load(book);
  glossaryState = { book, entries: loaded.entries.map((e) => ({ ...e })), scanned: { ...loaded.scanned }, fresh: new Set(), filter: '' };
  el('glossary-of').textContent = `Glossary · ${library.displayTitle(book)}`;
  const engine = translate.status().engine;
  el('glossary-note').textContent = `For ${loaded.scope.label}. `
    + (engine === 'llm' || engine === 'deepl'
      ? 'Every translation keeps to it: the names in what is translated go with it.'
      : 'It is used when the translator is an AI model or DeepL; on-device translation cannot take one.');
  el('glossary-find').hidden = false;
  el('glossary-filter').value = '';
  el('glossary-sheet').hidden = false;
  paintGlossary();
}

function closeGlossary() {
  if (el('glossary-sheet').hidden) return false;
  el('glossary-sheet').hidden = true;
  glossaryState = null;
  el('glossary-list').innerHTML = '';
  return true;
}

function paintGlossary() {
  const g = glossaryState;
  if (!g) return;
  const list = el('glossary-list');
  list.innerHTML = '';
  const needle = g.filter.trim().toLowerCase();
  const shown = g.entries
    .map((entry, at) => ({ entry, at }))
    .filter(({ entry }) => !needle || `${entry.source} ${entry.target} ${entry.note}`.toLowerCase().includes(needle));
  if (!g.entries.length) {
    list.innerHTML = '<p class="glossary-empty">No names yet. Add them one by one, let the AI model find them in the book, or import a glossary — Glossarion’s JSON, CSV and text glossaries all read.</p>';
    return;
  }
  for (const { entry, at } of shown) {
    const row = document.createElement('div');
    row.className = `glossary-row${g.fresh.has(entry) ? ' fresh' : ''}`;
    const field = (value, placeholder, key) => {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = value;
      input.placeholder = placeholder;
      input.spellcheck = false;
      input.oninput = () => { g.entries[at][key] = input.value; };
      return input;
    };
    const choose = (options, value, key, label) => {
      const select = document.createElement('select');
      select.setAttribute('aria-label', label);
      for (const [code, name] of options) {
        const option = document.createElement('option');
        option.value = code;
        option.textContent = name;
        option.selected = code === value;
        select.appendChild(option);
      }
      select.onchange = () => { g.entries[at][key] = select.value; };
      return select;
    };
    const more = document.createElement('div');
    more.className = 'glossary-more';
    const remove = document.createElement('button');
    remove.className = 'glossary-remove';
    remove.textContent = '✕';
    remove.setAttribute('aria-label', `Remove ${entry.source}`);
    remove.onclick = () => { g.entries.splice(at, 1); paintGlossary(); };
    more.append(
      choose([['', 'Kind'], ...glossary.KINDS], entry.kind, 'kind', 'Kind'),
      choose(glossary.GENDERS, entry.gender, 'gender', 'Said as'),
      field(entry.note, 'Note', 'note'),
      remove,
    );
    row.append(field(entry.source, 'As written', 'source'), field(entry.target, 'Translated as', 'target'), more);
    list.appendChild(row);
  }
}

/** The book's words, chapter by chapter, for the model to look through. */
async function glossaryScan() {
  const g = glossaryState;
  if (!g) return;
  if (translate.status().engine !== 'llm' || !translate.status().configured) {
    return toast('Finding names needs an AI model as the translator — Settings → Translation', 6000);
  }
  const book = g.book;
  const chapters = await store.byIndex('chapters', 'bookId', book.id);
  const from = g.scanned[book.id] || { chapter: 0, offset: 0 };
  const { pieces, next } = glossary.nextPieces(chapters, from, (c) => plainTextOf(chapterHtml(c)));
  if (!pieces.length) {
    return toast(from.chapter || from.offset
      ? 'The whole book has been looked through. Its names are all in the list.'
      : 'This book has no text to look for names in — add them by hand, or import a glossary.', 6000);
  }
  const settings = await store.settings();
  const target = translate.TARGETS.find(([code]) => code === settings.translateTarget)?.[1] || 'English';
  const button = el('glossary-find');
  button.disabled = true;
  let added = 0;
  try {
    for (let i = 0; i < pieces.length; i++) {
      button.textContent = `Looking… ${i + 1} of ${pieces.length}`;
      const known = g.entries.map((e) => e.source).filter(Boolean).slice(0, 300);
      const user = (known.length ? `Already in the glossary: ${known.join(', ')}\n\n` : '') + `Text:\n${pieces[i]}`;
      const found = glossary.parseFound(await translate.complete(glossary.findingInstructions(target), user));
      if (!glossaryState) return;
      const merged = glossary.merge(g.entries, found);
      for (const entry of merged.entries.slice(g.entries.length)) g.fresh.add(entry);
      added += merged.added;
      g.entries = merged.entries;
      paintGlossary();
    }
    g.scanned[book.id] = next;
    toast(added
      ? `${added} found — look them over, then Save. Tap again to look further into the book.`
      : 'Nothing new found there. Tap again to look further into the book.', 6000);
  } catch (error) {
    toast(error.message || 'The model could not be asked', 6000, { kind: 'failed' });
  } finally {
    button.disabled = false;
    button.textContent = 'Find names with AI';
  }
}

function wireGlossary() {
  el('glossary-cancel').onclick = () => closeGlossary();
  el('glossary-sheet').onclick = (e) => { if (e.target === el('glossary-sheet')) closeGlossary(); };
  el('glossary-filter').oninput = () => {
    if (!glossaryState) return;
    glossaryState.filter = el('glossary-filter').value;
    paintGlossary();
  };
  el('glossary-add').onclick = () => {
    const g = glossaryState;
    if (!g) return;
    const entry = { source: '', target: '', kind: '', gender: '', note: '' };
    g.entries.unshift(entry);
    g.fresh.add(entry);
    g.filter = '';
    el('glossary-filter').value = '';
    paintGlossary();
    el('glossary-list').querySelector('input')?.focus();
  };
  el('glossary-find').onclick = () => glossaryScan();
  el('glossary-import').onclick = () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    // Typed loosely on purpose: a .json or .csv through a chat app is often "some file".
    picker.accept = 'application/json,text/csv,text/plain,text/markdown,application/octet-stream,.json,.csv,.txt,.md,.tsv';
    picker.onchange = async () => {
      const file = picker.files?.[0];
      const g = glossaryState;
      if (!file || !g) return;
      try {
        const text = await (typeof file.text === 'function' ? file.text() : new Response(file).text());
        const merged = glossary.merge(g.entries, glossary.parseFile(text, file.name));
        for (const entry of merged.entries.slice(g.entries.length)) g.fresh.add(entry);
        g.entries = merged.entries;
        paintGlossary();
        toast(`${merged.added} added${merged.filled ? `, ${merged.filled} filled in` : ''} — Save to keep them. Names already here keep their translation.`, 6000);
      } catch (error) {
        toast(error.message || 'That glossary could not be read', 6000);
      }
    };
    picker.click();
  };
  const exportAs = (kind) => async () => {
    const g = glossaryState;
    if (!g) return;
    const name = `${epub.safeName(library.displayTitle(g.book))} glossary.${kind}`;
    const text = kind === 'json' ? glossary.toJson(g.entries) : glossary.toCsv(g.entries);
    await writeOut(new Blob([text], { type: kind === 'json' ? 'application/json' : 'text/csv' }), name,
      kind === 'json' ? 'application/json' : 'text/csv', { share: true });
  };
  el('glossary-export').onclick = exportAs('json');
  el('glossary-export-csv').onclick = exportAs('csv');
  el('glossary-save').onclick = async () => {
    const g = glossaryState;
    if (!g) return;
    const entries = glossary.clean(g.entries);
    await glossary.save(g.book, entries, { scanned: g.scanned });
    const missing = entries.filter((e) => !e.target).length;
    closeGlossary();
    toast(`${entries.length} kept${missing ? ` · ${missing} still to be given a translation` : ''}. New translations keep to them.`, 5000, { kind: 'done' });
  };
  el('ocr-glossary').onclick = () => {
    const book = reader.state.book;
    if (book) openGlossary(book);
  };
}

/* ── selection ────────────────────────────────────────────────────────────
 * Long press starts it; tapping adds and removes. Actions are buttons in a
 * bar, because choosing the books and then describing what to do with them in
 * words was the wrong way round.
 */

const selection = new Set();
let selectMode = false;

function selecting() { return selectMode || !!buildPicks; }

/* A novel still downloading is on the shelf, but not yet a book to open,
 * pick or change: what it holds is still being written. Said, with how far
 * it has come. */
function stillDownloading(book) {
  if (!library.isDownloading(book)) return false;
  const have = book.building?.at?.chapters || 0;
  const all = (book.building?.webParts || []).reduce((sum, part) => sum + (part.links?.length || 0), 0);
  toast(`“${library.displayTitle(book)}” is still downloading${all ? ` — ${have} of ${all} chapters` : ''}. It opens once it is paused or done.`);
  return true;
}

function onTileTap(book) {
  if (stillDownloading(book)) return;
  if (buildPicks) { pickTile(book); return; }
  if (!selectMode) {
    // A bundle is one thing on the shelf and several things to open, so it
    // asks which rather than guessing.
    if (book.bundle) return openBundleSheet(book.bundle);
    return openBook(book);
  }
  if (selection.has(book.id)) unselectTile(book);
  else selectTile(book);
  // Deliberately stays in the mode at zero: dropping out because you
  // deselected the last one loses your place in a long shelf.
  paintSelection();
  refreshShelf();
}

function onTileHold(book) {
  if (stillDownloading(book)) return;
  // While picking for Build a press is a tap: no second mode on top of it.
  if (buildPicks) { pickTile(book); return; }
  selectMode = true;
  selectTile(book);
  paintSelection();
  refreshShelf();
}

/* ── picking books for Build, on the shelf ────────────────────────────
 *
 * A build with a book in it, and the way back to the shelf to find what
 * goes after it: there, every book tapped is the next part, numbered in its
 * corner with the place it will have -- the books already in the build show
 * theirs too, darker -- and Finish puts them in, in that order. Tapping one
 * again takes it out, and the numbers after it close up.
 */
let buildPicks = null;   // { ids: [] } while books are being picked
let pickNext = false;    // Build's "Add books from the shelf…" was tapped

function startPicking() {
  if (buildPicks) return;
  buildPicks = { ids: [] };
  paintPicking();
}

function endPicking() {
  if (!buildPicks) return false;
  buildPicks = null;
  library.setBuildOrder(null);
  paintPicking();
  shelfChanged();
  return true;
}

function pickOrder() {
  const order = new Map();
  const parts = build.contents();
  parts.forEach((part, at) => { if (part.bookId) order.set(part.bookId, { place: at + 1, already: true }); });
  if (buildPicks) buildPicks.ids.forEach((id, at) => order.set(id, { place: parts.length + at + 1, already: false }));
  return order;
}

function paintPicking() {
  const on = !!buildPicks;
  document.body.classList.toggle('picking', on);
  el('pick-head').hidden = !on;
  el('library-head').hidden = on || selectMode;
  el('tabbar').hidden = on || selectMode || current === 'reader';
  if (!on) return;
  const parts = build.contents().length;
  const count = buildPicks.ids.length;
  el('pick-count').textContent = count ? `${count} to add to Build` : 'Add to Build';
  el('pick-note').textContent = `Tap in order · after part ${parts}`;
  el('pick-finish').textContent = count ? `Finish · ${count}` : 'Finish';
  library.setBuildOrder(pickOrder());
}

async function pickTile(book) {
  if (build.hasBook(book.id)) {
    const at = build.contents().findIndex((part) => part.bookId === book.id) + 1;
    toast(`Already in the build, as part ${at}`);
    return;
  }
  const at = buildPicks.ids.indexOf(book.id);
  if (at === -1) buildPicks.ids.push(book.id);
  else buildPicks.ids.splice(at, 1);
  paintPicking();
  await refreshShelf();
}

async function finishPicking() {
  if (!buildPicks) return;
  const ids = [...buildPicks.ids];
  let added = 0;
  for (const id of ids) {
    const book = await store.get('books', id);
    if (!book || build.hasBook(id)) continue;
    build.addBook(book);
    added += 1;
  }
  endPicking();
  await show('workshop');
  renderWorkshop();
  if (added) toast(`${added} book${added === 1 ? '' : 's'} added to the build, in the order picked`);
}

/* A bundle is one tile and several books.
 *
 * Its tile carries the leader's id, so selecting it selected the leader and
 * nothing else: filing, deleting, locking away or writing out a bundle did it
 * to one edition and left the rest where they were. Which editions a tile
 * stood for is kept with the selection, so everything done to the tile is
 * done to every book in it. Kept from the tile itself rather than looked up
 * by bundle: when the shelf is grouped so that a bundle's editions are shown
 * apart, each is its own tile and is selected on its own. */
const selectedBundles = new Map();   // leader id -> the ids of every edition

function selectTile(book) {
  selection.add(book.id);
  if (book.bundle?.length > 1) selectedBundles.set(book.id, book.bundle.map((b) => b.id));
}

function unselectTile(book) {
  selection.delete(book.id);
  selectedBundles.delete(book.id);
}

/** Every book the selection stands for: bundles opened out into editions. */
function selectedIds() {
  const ids = new Set(selection);
  for (const [leader, editions] of selectedBundles) {
    if (selection.has(leader)) for (const id of editions) ids.add(id);
  }
  return ids;
}

/** The one bundle selected, when a single tile that is a bundle is all
 *  that is selected. */
function soleBundle() {
  if (selection.size !== 1) return null;
  const [id] = selection;
  return selectedBundles.get(id) || null;
}

function paintSelection() {
  const on = selectMode;
  const count = selection.size;

  el('select-head').hidden = !on;
  el('library-head').hidden = on;
  el('select-actions').hidden = !on;
  el('tabbar').hidden = on || current === 'reader';
  if (!on) el('confirm-bar').hidden = true;

  // A bundle counts as the one tile it is, with what it holds said beside.
  const books = selectedIds().size;
  el('select-count').textContent = count === 0
    ? 'Select books'
    : books > count ? `${count} selected · ${books} books` : `${count} selected`;

  // Actions that only make sense for one book, or for any book at all.
  for (const button of el('select-actions').children) {
    const act = button.dataset.act;
    // Details works for several books too: their folder and status. Check reads one book.
    const single = act === 'open' || act === 'check' || act === 'jsonedit';
    button.disabled = single ? count !== 1 : count === 0;
  }
}

function clearSelection() {
  if (!selectMode) return false;
  selectMode = false;
  selection.clear();
  selectedBundles.clear();
  paintSelection();
  refreshShelf();
  return true;
}

/** The books selected, every edition of a selected bundle among them. */
async function selectedBooks() {
  const ids = selectedIds();
  const books = await store.all('books');
  return books.filter((b) => ids.has(b.id));
}

/**
 * For what is done to one book: which one, when the tile is a bundle.
 *
 * Taking pages out of a bundle, or dividing one, means one of its editions;
 * the bundle's sheet of editions is shown so the choice is yours rather than
 * whichever happens to lead.
 */
async function oneSelected(refusal, run) {
  const bundle = soleBundle();
  if (bundle) {
    const books = await store.all('books');
    const editions = bundle.map((id) => books.find((b) => b.id === id)).filter(Boolean);
    clearSelection();
    return openBundleSheet(editions, { verb: refusal.verb, run });
  }
  const books = await selectedBooks();
  if (books.length !== 1) return toast(refusal.text);
  return run(books[0]);
}

function wireSelection() {
  el('select-cancel').onclick = () => clearSelection();
  el('pick-cancel').onclick = () => endPicking();
  el('pick-finish').onclick = () => finishPicking();

  el('select-all').onclick = async () => {
    /* Everything on the shelf as it stands, not everything you own.
     *
     * Filtered to a folder, "select all" that reaches past the filter is a
     * trap: what it selects is not what is in front of you, and the next
     * thing pressed -- move, delete -- happens to books you cannot see.
     */
    // What the shelf drew, so nothing in a hidden folder is caught up in it
    // -- nor anything outside the folder the shelf is filtered to.
    // Not a novel still downloading: not a book yet to move or bin.
    const books = (await store.all('books')).filter((book) => library.shownOnShelf.has(book.id) && !library.isDownloading(book));

    // A second press clears, so the same button undoes itself.
    const all = books.every((book) => selection.has(book.id));
    if (all) for (const book of books) selection.delete(book.id);
    else for (const book of books) selection.add(book.id);

    paintSelection();
    refreshShelf();
  };

  const actions = {
    // A bundle asks which edition, as tapping it does.
    open: () => oneSelected({ text: 'Choose one book to open', verb: 'Open which edition?' }, (book) => {
      clearSelection();
      openBook(book);
    }),

    /* Writing a book out is a thing you do to a book, so it belongs with the
       other things you do to a book. It was only inside the details sheet,
       which is a long press and a scroll away -- far enough that it may as
       well not have been there. */
    /* Covering a cover, for a shelf that is looked at in public.
     *
     * A toggle rather than two actions: with several selected, any that are
     * showing get blurred, and a selection that is already entirely blurred
     * is revealed. */
    blur: async () => {
      const books = await selectedBooks();
      if (!books.length) return;

      const allBlurred = books.every((book) => book.coverBlur);
      const changed = await library.blurCovers(books.map((b) => b.id), !allBlurred);
      clearSelection();
      await refreshShelf();
      toast(allBlurred
        ? `${changed} cover${changed === 1 ? '' : 's'} showing again`
        : `${changed} cover${changed === 1 ? '' : 's'} blurred`);
    },

    export: async () => {
      const books = await selectedBooks();
      if (!books.length) return;
      if (books.length === 1) return askAboutExport(books[0]);
      return askExportParts(books);
    },

    /* Folder and status live here, for one book or many.
     *
     * They were two more buttons beside this one, doing part of what it does;
     * one book gets its whole details sheet, several get the part of it that
     * applies to all of them at once. */
    // Checked for missing or broken content, one book at a time; a bundle asks which edition.
    translate: () => oneSelected({ text: 'Choose one book to translate', verb: 'Translate which edition?' }, (book) => {
      clearSelection();
      return openTranslateBook(book);
    }),
    // Run through a JSON file of edits, shown before anything changes (openJsonEdits).
    jsonedit: () => oneSelected({ text: 'Choose one book to edit from a file', verb: 'Edit which edition?' }, (book) => {
      clearSelection();
      return openJsonEdits(book);
    }),
    check: () => oneSelected({ text: 'Choose one book to check', verb: 'Check which edition?' }, (book) => {
      clearSelection();
      checkBook(book);
    }),
    details: async () => {
      // One bundle: its leader's details, with folder and status for every
      // edition -- the title and cover are the leader's own.
      const bundle = soleBundle();
      if (bundle) {
        const [leader] = selection;
        return openDetails({ id: leader }, { editions: bundle.filter((id) => id !== leader) });
      }
      const books = await selectedBooks();
      if (books.length === 1) return openDetails(books[0]);
      if (books.length > 1) return openGroupDetails(books);
    },

    /* Only the undo lives here now.
     *
     * Joining books already on the shelf was the wrong shape for the job: the
     * parts of a serial are files, and importing thirty volumes in order to
     * join them and then delete thirty leftovers is a great deal of work to
     * arrive where you meant to start. Building happens in the workshop, from
     * the files themselves. Taking a built book apart still belongs here,
     * beside the book it applies to. */
    /* Taking something apart, whichever way it was put together.
     *
     * A book that was joined comes apart into what it was made from. Any
     * other book can be divided at chapters you choose -- which is the same
     * idea applied to a file that arrived as one piece. */
    merge: () => oneSelected({ text: 'Choose one book to take apart', verb: 'Take apart which edition?' }, (book) => {

      /* A book that was built can be taken apart two different ways, and
       * choosing for the reader was wrong: it went straight to undoing the
       * join, so a built comic could never be divided at all. */
      if (library.wasJoined(book) || book.builtFrom) return offerTakeApart(book);
      return openDivide(book);
    }),

    /* Bundling is one action that reads both ways: several books become a
       bundle, and a bundle already selected comes apart. Two buttons for
       something that is its own opposite is one too many. */
    bundle: async () => {
      const books = await selectedBooks();
      if (!books.length) return;

      const bundled = books.filter((b) => b.bundleId);
      // One set of editions selected, and nothing else: taken apart. (Any
      // more than that -- another book, another set -- is joined, below.)
      if (library.oneBundleOnly(books)) {
        /* Every member comes apart, not only the ones selected. A bundle
           shows as a single tile, so selecting it selects the leader alone --
           and releasing just the leader would leave the others pointing at a
           book that is no longer in a bundle. */
        const ids = new Set(bundled.map((b) => b.bundleId));
        const all = (await store.all('books')).filter((b) => ids.has(b.bundleId));
        for (const book of all) { delete book.bundleId; await store.put('books', book); }
        clearSelection();
        return toast(`${all.length} editions separated — each is a book of its own again`);
      }

      if (books.length < 2) return toast('Select two or more books to join as editions of one book');

      /* A set already among them keeps leading, and comes whole: every one of
       * its editions, and of any other set among them, joins -- not only the
       * books selected (library.editionsJoined). Written in one go, so a set
       * is never left half joined. */
      const { leader, books: joining } = library.editionsJoined(books, await store.all('books'));
      const was = joining.filter((b) => b.bundleId === leader.id && leader.bundleId === leader.id).length;
      const changed = joining.filter((b) => b.bundleId !== leader.id).map((b) => ({ ...b, bundleId: leader.id }));
      if (changed.length) await store.putAll('books', changed);
      clearSelection();
      toast(was
        ? `${changed.length} added to the editions of “${leader.title}” · ${joining.length} editions now`
        : `${joining.length} books joined as editions of “${leader.title}”`);
    },

    vault: async () => {
      const books = await selectedBooks();
      if (!books.length) return;
      const settings = await store.settings();
      if (!settings.vaultPassphrase) {
        // Otherwise the books simply disappear: hidden from the shelf, and
        // only reachable from a screen that asks for a passphrase nobody set.
        toast('Set a vault passphrase first — Settings, then Vault.', 5000);
        return;
      }
      const anyOut = books.some((b) => !b.inVault);
      for (const book of books) {
        book.inVault = anyOut;
        await store.put('books', book);
      }
      clearSelection();
      toast(anyOut ? `${books.length} moved to the vault` : `${books.length} taken out of the vault`);
    },

    /* Out of the way, not gone.
     *
     * A mistap on a grid of covers is not a decision, and deleting outright
     * treated it as one: the file had to be found again, which for something
     * downloaded a year ago often means not at all. */
    /* Adding more files to the end of a book: the same as "Build onto this
     * book" in a search result's menu, which was the only place it was. */
    build: () => oneSelected({ text: 'Choose one book to build onto', verb: 'Build onto which edition?' }, (book) => {
      clearSelection();
      return buildOnto(book);
    }),

    trim: () => oneSelected({ text: 'Choose one book to take pages out of', verb: 'Take pages out of which edition?' }, (book) => {
      clearSelection();
      return openRemove(book);
    }),

    redact: () => oneSelected({ text: 'Choose one book to black out panels in', verb: 'Black out panels in which edition?' }, (book) => {
      clearSelection();
      return openRedactPick(book);
    }),

    // Their pictures kept no bigger than this phone shows them (askKeepSmaller).
    shrink: async () => {
      const books = await selectedBooks();
      askKeepSmaller(books, books.length === 1 ? `“${library.displayTitle(books[0])}”` : `${books.length} books`);
    },

    delete: () => {
      resetConfirm();
      const n = selectedIds().size;
      el('confirm-text').textContent = selectedBundles.size && n > selection.size
        ? `Delete ${n} books, every edition of ${soleBundle() ? 'it' : 'them'}? They go to the bin.`
        : `Delete ${n} book${n === 1 ? '' : 's'}? They go to the bin.`;
      el('confirm-bar').hidden = false;
    },
  };

  for (const button of el('select-actions').children) {
    button.onclick = () => actions[button.dataset.act]?.();
  }

  resetConfirm();

  el('details-sheet').onclick = (e) => {
    if (e.target === el('details-sheet')) el('details-sheet').hidden = true;
  };

  el('folder-actions-cancel').onclick = () => { el('folder-actions').hidden = true; };
  el('folder-actions').onclick = (e) => {
    if (e.target === el('folder-actions')) el('folder-actions').hidden = true;
  };

  el('export-cancel').onclick = () => { el('export-sheet').hidden = true; };
  el('export-sheet').onclick = (e) => {
    if (e.target === el('export-sheet')) el('export-sheet').hidden = true;
  };

  el('merge-cancel').onclick = () => { el('merge-sheet').hidden = true; };
  el('merge-sheet').onclick = (e) => {
    if (e.target === el('merge-sheet')) el('merge-sheet').hidden = true;
  };

  el('bundle-cancel').onclick = () => { el('bundle-sheet').hidden = true; };
  el('bundle-sheet').onclick = (e) => {
    if (e.target === el('bundle-sheet')) el('bundle-sheet').hidden = true;
  };

}

/** How many of a book's tags its Details show before "N more". */
const DETAILS_TAGS = 10;

async function openDetails(tapped, { editions = [] } = {}) {
  // The book as it is stored, not the copy the menu was opened from -- which
  // can be older, and saving it would undo whatever changed since.
  const book = (await store.get('books', tapped.id)) || tapped;
  const body = el('details-body');
  const urls = blobs.pool();
  const coverUrl = urls.url(book.coverBlob);

  body.innerHTML = `
    <p class="eyebrow">${editions.length
      ? `Book details · ${editions.length + 1} editions · folder and status go to all of them`
      : 'Book details'}</p>
    <div class="details-head">
      <span class="details-cover" id="details-cover">
        ${coverUrl ? `<img src="${coverUrl}" alt="">` : ''}
      </span>
      <span class="col">
        <button class="btn ghost" id="details-cover-from">From its pictures…</button>
        <button class="btn ghost" id="details-cover-pick">Replace cover</button>
        <button class="btn ghost" id="details-cover-clear">Remove cover</button>
      </span>
    </div>`;

  const exports = document.createElement('div');
  exports.className = 'field';
  exports.innerHTML = '<label><span>Write out</span></label>';
  const row = document.createElement('div');
  row.className = 'chip-row';
  for (const [label, share] of [['Save as EPUB', false], ['Send a copy', true]]) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.style.textTransform = 'none';
    chip.textContent = label;
    chip.onclick = () => { close(); askAboutExport(book); };
    row.appendChild(chip);
  }
  exports.appendChild(row);
  body.appendChild(exports);

  // The names and terms its translations keep to (glossary.js).
  const terms = document.createElement('div');
  terms.className = 'field';
  const kept = await glossary.load(book);
  terms.innerHTML = `<label><span>Glossary</span><span class="muted">${escapeText(
    kept.scope.series ? 'shared by the series' : 'names and terms kept the same')}</span></label>`;
  const termsButton = document.createElement('button');
  termsButton.className = 'chip';
  termsButton.style.textTransform = 'none';
  termsButton.textContent = kept.entries.length
    ? `${kept.entries.length} name${kept.entries.length === 1 ? '' : 's'} and term${kept.entries.length === 1 ? '' : 's'}…`
    : 'Add names and terms…';
  termsButton.onclick = () => openGlossary(book);
  terms.appendChild(termsButton);
  body.appendChild(terms);

  const statusField = document.createElement('div');
  statusField.className = 'field';
  // Automatic is always what it is left on: a status chosen here is set once,
  // and holds only until the book is next read.
  // A bundle's status is the bundle's: where the edition read last stands.
  const editionBooks = (await Promise.all(editions.map((id) => store.get('books', id)))).filter(Boolean);
  const asRead = editionBooks.length ? { ...book, ...library.readAsOne([book, ...editionBooks]) } : book;
  const nowLabel = library.STATUS_LABELS[library.statusOf(asRead)];
  statusField.innerHTML = `<label><span>Status</span><span class="muted">${escapeText(
    library.statusIsPinned(asRead)
      ? `${nowLabel}, as you set it, until you next read it`
      : `${nowLabel}, from your reading`)}</span></label>`;
  const statusChips = document.createElement('div');
  statusChips.className = 'chip-row wrap';
  let pickedStatus;   // undefined = leave as it is
  for (const [value, label] of [...library.STATUSES, [null, 'Automatic']]) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.style.textTransform = 'none';
    chip.textContent = label;
    chip.setAttribute('aria-pressed', String(value === null));
    chip.onclick = () => {
      pickedStatus = value;
      for (const other of statusChips.children) other.setAttribute('aria-pressed', 'false');
      chip.setAttribute('aria-pressed', 'true');
    };
    statusChips.appendChild(chip);
  }
  statusField.appendChild(statusChips);
  body.appendChild(statusField);

  /* Tags: only the book's own are shown here, with one button to choose
   * more. The long list of common tags lives in its own sheet, folded away. */
  const startTags = tags.tagsOf(book);
  let tagList = [...startTags];
  const tagField = document.createElement('div');
  tagField.className = 'field';
  tagField.innerHTML = `<label><span>Tags</span>${
    editions.length ? '<span class="muted">for every edition</span>' : ''}</label>`;
  const tagRow = document.createElement('div');
  tagRow.className = 'chip-row wrap details-tags';
  tagField.appendChild(tagRow);
  /* A book of forty tags pushed its title and author off the sheet: a few are
   * shown -- where it is in being written first -- and the rest on asking. */
  let allTagsShown = false;
  const paintTags = () => {
    tagRow.innerHTML = '';
    const ordered = tags.serialFirst(tagList);
    const shown = allTagsShown || ordered.length <= DETAILS_TAGS + 2 ? ordered : ordered.slice(0, DETAILS_TAGS);
    for (const tag of shown) {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.setAttribute('aria-pressed', 'true');
      chip.textContent = `${tag}  ✕`;
      chip.title = `Take off ${tag}`;
      chip.onclick = () => { tagList = tagList.filter((t) => t !== tag); paintTags(); };
      tagRow.appendChild(chip);
    }
    if (ordered.length > DETAILS_TAGS + 2) {
      const fold = document.createElement('button');
      fold.className = 'chip details-tags-more';
      fold.textContent = allTagsShown ? 'Fewer' : `${ordered.length - shown.length} more`;
      fold.onclick = () => { allTagsShown = !allTagsShown; paintTags(); };
      tagRow.appendChild(fold);
    }
    const add = document.createElement('button');
    add.className = 'chip details-tags-add';
    add.textContent = tagList.length ? '＋ Tags…' : '＋ Add tags…';
    add.onclick = async () => {
      const picked = await tags.openTagPicker({
        chosen: tagList, used: await tagsInUse(), title: `Tags · ${library.displayTitle(book)}`,
      });
      if (picked) { tagList = picked; paintTags(); }
    };
    tagRow.appendChild(add);
  };
  paintTags();
  body.appendChild(tagField);

  const fields = [
    ['title', 'Title', book.title || ''],
    ['author', 'Author', book.author || ''],
    ['series', 'Series', book.series || ''],
    ['seriesIndex', 'Series number', book.seriesIndex ?? ''],
    ['lang', 'Language', book.lang || ''],
  ];
  const inputs = {};
  for (const [key, label, value] of fields) {
    const field = document.createElement('label');
    field.className = 'field';
    field.innerHTML = `<label><span>${label}</span></label>`;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value;
    if (key === 'lang') input.placeholder = 'e.g. en, ko, ja — used as the translation source';
    inputs[key] = input;
    field.appendChild(input);
    body.appendChild(field);
  }

  /* The folder, picked rather than typed.
   *
   * Typing it meant spelling an existing folder exactly as it was spelled
   * before, or quietly making a second one beside it. The folders there are
   * are offered as they are; a new one is still a tap and a name away. */
  inputs.folder = await folderPicker(body, book.folder || '');

  // Read-only, because these describe the file rather than the record.
  const facts = document.createElement('div');
  facts.className = 'facts';
  const bytes = book.words ? `${book.words.toLocaleString()} words` : '—';
  for (const [label, value] of [
    ['Format', book.format || '—'],
    ['Chapters', book.chapterCount ?? book.chapters ?? '…'],
    ['Length', bytes],
    ['Images', book.imageCount ?? 0],
    ['Added', book.addedAt ? new Date(book.addedAt).toLocaleDateString() : '—'],
    ['Last read', book.lastReadAt ? new Date(book.lastReadAt).toLocaleDateString() : 'Never'],
  ]) {
    const cell = document.createElement('div');
    cell.innerHTML = `<b>${label}</b><small>${escapeText(String(value))}</small>`;
    if (label === 'Chapters') cell.classList.add('fact-chapters');
    facts.appendChild(cell);
  }
  body.appendChild(facts);
  /* Chapters: counted, not taken from the record. Imports wrote chapterCount;
   * a book split, joined, translated or made from the web wrote "chapters" or
   * nothing, and taking chapters out changed neither -- so the cell was blank,
   * or wrong. The count of its chapters is the answer, and is put on the
   * record for the shelf's other uses of it. */
  store.chapterCount(book.id).then(async (count) => {
    const shown = facts.querySelector('.fact-chapters small');
    if (shown) shown.textContent = count.toLocaleString();
    if (book.chapterCount === count) return;
    const held = await store.get('books', book.id);
    if (!held || held.chapterCount === count) return;
    await store.put('books', { ...held, chapterCount: count });
    book.chapterCount = count;
  }).catch(() => {
    const shown = facts.querySelector('.fact-chapters small');
    if (shown && shown.textContent === '…') shown.textContent = '—';
  });

  let newCover;   // undefined = unchanged, null = cleared, Blob = replaced

  body.querySelector('#details-cover-pick').onclick = () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = blobs.COVER_ACCEPT;
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file) return;
      try {
        // Decoded and re-encoded, so a format the picker offered but the
        // WebView cannot draw is refused here rather than stored as a blank.
        newCover = await blobs.normaliseCover(file);
        const preview = urls.url(newCover);
        body.querySelector('#details-cover').innerHTML = `<img src="${preview}" alt="">`;
      } catch (error) {
        toast(error.message, 6000);
      }
    };
    picker.click();
  };
  /* Any picture in the book -- or, for a bundle, in any of its editions --
   * as its cover: the first page of a comic is often a credit page, and the
   * real cover is the third. */
  const withPictures = [book, ...editionBooks];
  body.querySelector('#details-cover-from').onclick = () => openCoverPick({
    title: editions.length ? 'Cover from the editions' : 'Cover from the book',
    none: editions.length ? 'None of these editions has pictures in it.' : 'This book has no pictures in it.',
    sources: withPictures.map((b) => ({ name: library.displayTitle(b), pictures: () => picturesOfBook(b.id) })),
    onPick: (cover) => {
      newCover = cover;
      body.querySelector('#details-cover').innerHTML = `<img src="${urls.url(newCover)}" alt="">`;
    },
  });
  body.querySelector('#details-cover-clear').onclick = () => {
    newCover = null;
    body.querySelector('#details-cover').innerHTML = '';
  };

  const actions = document.createElement('div');
  actions.className = 'sheet-actions';
  actions.style.cssText = 'border:0;background:none;padding:10px 0 0';
  actions.innerHTML = `
    <button class="btn ghost" id="details-cancel">Cancel</button>
    <button class="btn primary" id="details-save">Save</button>`;
  body.appendChild(actions);

  const close = () => { el('details-sheet').hidden = true; urls.release(); };
  actions.querySelector('#details-cancel').onclick = close;
  actions.querySelector('#details-save').onclick = async () => {
    book.title = inputs.title.value.trim() || book.title;
    book.author = inputs.author.value.trim() || null;
    book.series = inputs.series.value.trim() || null;
    const index = parseFloat(inputs.seriesIndex.value);
    book.seriesIndex = Number.isFinite(index) ? index : null;
    book.folder = inputs.folder.value.trim().replace(/^\/+|\/+$/g, '');
    book.lang = inputs.lang.value.trim() || null;
    if (newCover !== undefined) {
      book.coverBlob = newCover;
      book.coverBytes = newCover?.size ?? null;
      // Marked as chosen rather than found in the file. A cover taken from
      // the book comes back on its own when the book is imported again; one
      // picked by hand does not, so the backup has to carry it.
      book.coverCustom = !!newCover;
    }
    if (pickedStatus !== undefined) setStatusOn(book, pickedStatus);
    const tagsChanged = !tags.sameTags(tagList, startTags);
    if (tagsChanged) book.tags = tagList;

    await store.put('books', book);
    /* Into the book itself, not only onto the shelf: the cover page shows the
     * new picture, an export carries it, and removing it puts the book back
     * as it came. See coverpage.js. */
    if (newCover !== undefined && (newCover || book.coverPage)) {
      try {
        await covers.placeCover(book.id, newCover);
        // An open copy of this book is reread when it is next shown.
        if (reader.state.book?.id === book.id) readerStale = { bookId: book.id, land: null };
      } catch (error) {
        toast(`The cover is set, but could not be put into the book: ${error.message}`, 6000);
      }
    }
    // A bundle is filed and marked as one: its other editions follow.
    const others = [];
    for (const id of editions) {
      const edition = await store.get('books', id);
      if (!edition) continue;
      edition.folder = book.folder;
      if (!edition.folder) delete edition.folder;
      if (pickedStatus !== undefined) setStatusOn(edition, pickedStatus);
      // What was added or taken off, rather than the leader's list wholesale:
      // an edition may carry a tag of its own ("Raw", say).
      if (tagsChanged) edition.tags = retag(edition, tagList, startTags);
      await store.put('books', edition);
      others.push(edition);
    }
    // Titles were translated from the old text, so that cache is now wrong.
    await translate.clearCache(book.id).catch(() => {});
    close();
    clearSelection();
    toast(await hiddenNote([book, ...others], others.length
      ? `Details saved, for all ${others.length + 1} editions` : 'Details saved'), 5000);
  };

  el('details-sheet').hidden = false;
}

/**
 * A folder chooser: the folders that exist, "Not filed", and a new one.
 *
 * @returns something with a `value` -- the folder chosen, "" for none -- so
 *   it reads like the text field it replaces.
 */
async function folderPicker(body, current, { keep = false } = {}) {
  const field = document.createElement('div');
  field.className = 'field';
  field.innerHTML = '<label><span>Folder</span></label>';
  const row = document.createElement('div');
  row.className = 'chip-row wrap details-folders';
  field.appendChild(row);
  const typed = document.createElement('input');
  typed.type = 'text';
  typed.className = 'details-folder-new';
  typed.placeholder = 'Name the new folder — a / puts it inside another';
  typed.hidden = true;
  field.appendChild(typed);
  body.appendChild(field);

  let chosen = current;
  const chips = [];
  const press = (chip) => { for (const other of chips) other.setAttribute('aria-pressed', String(other === chip)); };
  const offer = (label, folder) => {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.style.textTransform = 'none';
    chip.textContent = label;
    chip.dataset.folder = folder ?? '';
    chip.setAttribute('aria-pressed', String(!keep && folder === current));
    chip.onclick = () => {
      if (folder === null) {
        // A new one: the name box, ready to type in.
        typed.hidden = false;
        chosen = typed.value.trim();
        typed.focus();
      } else {
        typed.hidden = true;
        chosen = folder;
      }
      press(chip);
    };
    chips.push(chip);
    row.appendChild(chip);
  };

  // For several books at once: change nothing unless a folder is picked.
  if (keep) { chosen = undefined; offer('Leave as they are', undefined); chips[0].setAttribute('aria-pressed', 'true'); }
  offer('Not filed', '');
  const folders = (await library.folderCounts()).map(([folder]) => folder).filter(Boolean)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  for (const folder of folders) offer(folder, folder);
  offer('＋ New folder…', null);
  typed.oninput = () => { chosen = typed.value.trim(); };

  return { get value() { return chosen; } };
}

/**
 * Details for several books at once: what can sensibly be the same for all of
 * them -- where they are filed and how far through they are. Nothing changes
 * that is not picked.
 */
async function openGroupDetails(books) {
  const body = el('details-body');
  body.innerHTML = `<p class="eyebrow">${books.length} books</p>`;

  const statusField = document.createElement('div');
  statusField.className = 'field';
  statusField.innerHTML = '<label><span>Status</span></label>';
  const statusChips = document.createElement('div');
  statusChips.className = 'chip-row wrap';
  let pickedStatus;   // undefined = leave them as they are
  for (const [value, label] of [[undefined, 'Leave as they are'], ...library.STATUSES, [null, 'Automatic']]) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.style.textTransform = 'none';
    chip.textContent = label;
    chip.setAttribute('aria-pressed', String(value === undefined));
    chip.onclick = () => {
      pickedStatus = value;
      for (const other of statusChips.children) other.setAttribute('aria-pressed', String(other === chip));
    };
    statusChips.appendChild(chip);
  }
  statusField.appendChild(statusChips);
  body.appendChild(statusField);

  /* Tags for all of them: each tag any of them has, with how many have it --
   * tapped, it comes off all of them -- and more to put on all of them. */
  const had = tags.usedTags(books);
  const dropping = new Set();
  let adding = [];
  const tagField = document.createElement('div');
  tagField.className = 'field';
  tagField.innerHTML = '<label><span>Tags</span><span class="muted">tap one to take it off all of them</span></label>';
  const tagRow = document.createElement('div');
  tagRow.className = 'chip-row wrap details-tags';
  tagField.appendChild(tagRow);
  const paintGroupTags = () => {
    tagRow.innerHTML = '';
    for (const [tag, count] of had) {
      const chip = document.createElement('button');
      const off = dropping.has(tags.tagKey(tag));
      chip.className = off ? 'chip struck' : 'chip';
      chip.setAttribute('aria-pressed', String(!off));
      chip.textContent = `${tag} ${count}/${books.length}`;
      chip.onclick = () => {
        const key = tags.tagKey(tag);
        if (dropping.has(key)) dropping.delete(key); else dropping.add(key);
        paintGroupTags();
      };
      tagRow.appendChild(chip);
    }
    for (const tag of adding) {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.setAttribute('aria-pressed', 'true');
      chip.textContent = `+ ${tag}  ✕`;
      chip.onclick = () => { adding = adding.filter((t) => t !== tag); paintGroupTags(); };
      tagRow.appendChild(chip);
    }
    const add = document.createElement('button');
    add.className = 'chip details-tags-add';
    add.textContent = '＋ Add tags to all…';
    add.onclick = async () => {
      const picked = await tags.openTagPicker({
        chosen: adding, used: await tagsInUse(), title: `Tags for ${books.length} books`,
      });
      if (picked) { adding = picked; paintGroupTags(); }
    };
    tagRow.appendChild(add);
  };
  paintGroupTags();
  body.appendChild(tagField);

  const folder = await folderPicker(body, null, { keep: true });

  const actions = document.createElement('div');
  actions.className = 'sheet-actions';
  actions.style.cssText = 'border:0;background:none;padding:10px 0 0';
  actions.innerHTML = `
    <button class="btn ghost" id="details-cancel">Cancel</button>
    <button class="btn primary" id="details-save">Save</button>`;
  body.appendChild(actions);

  const close = () => { el('details-sheet').hidden = true; };
  actions.querySelector('#details-cancel').onclick = close;
  actions.querySelector('#details-save').onclick = async () => {
    if (pickedStatus !== undefined) await applyStatus(books, pickedStatus, { quiet: true });
    if (dropping.size || adding.length) {
      for (const book of books) {
        const stored = (await store.get('books', book.id)) || book;
        const kept = tags.tagsOf(stored).filter((t) => !dropping.has(tags.tagKey(t)));
        const next = tags.uniqueTags([...kept, ...adding]);
        if (tags.sameTags(next, tags.tagsOf(stored))) continue;
        stored.tags = next;
        await store.put('books', stored);
      }
    }
    const chosen = folder.value;
    if (chosen !== undefined) {
      const clean = String(chosen).trim().replace(/^\/+|\/+$/g, '');
      for (const book of books) {
        const stored = (await store.get('books', book.id)) || book;
        stored.folder = clean;
        await store.put('books', stored);
      }
    }
    close();
    clearSelection();
    await refreshShelf();
    toast(await hiddenNote(books, `${books.length} books updated`), 5000);
  };

  el('details-sheet').hidden = false;
}

/** The tags used on the shelf, most used first: offered before the list. */
async function tagsInUse() {
  const books = (await store.all('books'))
    .filter((b) => !b.binnedAt && !b.importing && (!b.inVault || library.vaultUnlocked));
  return tags.usedTags(books);
}

/** An edition's tags, changed the way the leader's were: from `before` to `after`. */
function retag(book, after, before) {
  const gone = new Set(before.map(tags.tagKey));
  for (const tag of after) gone.delete(tags.tagKey(tag));
  const kept = tags.tagsOf(book).filter((t) => !gone.has(tags.tagKey(t)));
  return tags.uniqueTags([...kept, ...after]);
}

const escapeText = (s) => String(s ?? '').replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/**
 * Set the reading status of the selected books.
 *
 * More than finished-or-not: a book can be on hold or dropped, and those are
 * not the same as unread. Automatic puts it back to being worked out from
 * whether the book has been opened and finished, which is what it does until
 * someone says otherwise.
 */
/** Which edition of a bundled book to open. */
function openBundleSheet(members, { verb = null, run = null } = {}) {
  const list = el('bundle-list');
  list.innerHTML = '';
  // Asking which edition something is to be done to, or which to read.
  const heading = el('bundle-sheet').querySelector('.eyebrow');
  if (heading) {
    if (heading.dataset.plain == null) heading.dataset.plain = heading.textContent;
    heading.textContent = verb || heading.dataset.plain;
  }

  for (const book of members) {
    const row = document.createElement('button');
    // Language and format are what actually tell two editions apart.
    const marks = [book.lang ? book.lang.toUpperCase() : null, book.format]
      .filter(Boolean).join(' · ');
    row.innerHTML = `<span>${escapeText(library.displayTitle(book))}</span>`
      + `<span>${escapeText(marks)}</span>`;
    row.onclick = () => { el('bundle-sheet').hidden = true; (run || openBook)(book); };
    list.appendChild(row);
  }

  el('bundle-sheet').hidden = false;
}

/**
 * Join several volumes into one book.
 *
 * Shown in the order they will be joined, natural-sorted so volume 2 comes
 * before volume 10 — which plain text sorting gets backwards, and which is
 * the whole difference between a readable serial and a shuffled one.
 */
/**
 * Which way to take a built book apart.
 *
 * Undoing the join gives back what it was made from. Dividing cuts it
 * wherever you like, which is a different thing entirely -- and the one that
 * was unreachable.
 */
/* ── everything you can do to one book, where the book is ─────────────────
 *
 * All of it lived behind selecting a book on the shelf. So finding a book by
 * name and then wanting to move it, write it out or trim it meant leaving the
 * search, clearing the query and finding the same book again on a grid of
 * three hundred covers -- which is the opposite of what searching for it was
 * for.
 */
async function openBookMenu(book) {
  const sheet = el('folder-actions');
  el('folder-actions-name').textContent = library.displayTitle(book);

  const list = el('folder-actions-list');
  list.innerHTML = '';

  const choice = (text, note, run) => {
    const button = document.createElement('button');
    button.innerHTML = `<span>${escapeText(text)}</span><span>${escapeText(note)}</span>`;
    button.onclick = () => { sheet.hidden = true; run(); };
    list.appendChild(button);
  };

  choice('Open', 'Start reading', () => openBook(book));
  /* Its folder and its reading status are details of the book, and live
   * with the rest of them -- not as two more rows in a menu that was already
   * the longest thing on the screen. */
  choice('Details', 'Title, author, status, folder, cover', () => openDetails(book));
  choice('Take pages out', 'Credit pages, ads, afterwords', () => openRemove(book));
  // Offered unless the book is known to have no pictures at all.
  if (book.imageCount !== 0) {
    choice('Black out panels', 'Cover part of a picture, in the file itself', () => openRedactPick(book));
  }

  if (library.wasJoined(book) || book.builtFrom) {
    choice('Take apart', 'Undo the join, or divide it', () => offerTakeApart(book));
  } else {
    choice('Divide', 'Into parts of your own choosing', () => openDivide(book));
  }

  choice('Build onto this book', 'Add more files to the end of it', () => buildOnto(book));
  // Chapters that came out much shorter than the rest: fetched again, each in its place.
  const short = book.webSources?.length ? await shortOf(book.id).catch(() => []) : [];
  if (short.length) {
    choice(`Fetch ${short.length} short chapter${short.length === 1 ? '' : 's'} again`,
      `Much shorter than the rest of the book (${short.slice(0, 3).map((chapter) => chapter.title).join(', ')}${short.length > 3 ? '…' : ''}) — maybe cut off`,
      () => refetchShort(book, short));
  }
  choice('Check for problems', 'Missing, repeated, cut-off or empty chapters; site text left in', () => checkBook(book));
  choice('Check for new chapters', book.webSources?.length
    ? 'List its website again, and add what it does not have yet'
    : 'From its contents page: add what it does not have yet',
  () => checkNewChapters(book));
  choice('Write out', 'As an EPUB, whole or smaller', () => askAboutExport(book));
  choice(book.coverBlur ? 'Show the cover' : 'Blur the cover', 'For a shelf read in public', async () => {
    await library.blurCovers([book.id], !book.coverBlur);
    await refreshShelf();
    toast(book.coverBlur ? 'Cover showing again' : 'Cover blurred');
  });
  choice('Delete', 'To the bin, where it can be put back', async () => {
    await library.binBooks([book.id]);
    await refreshShelf();
    toast(`“${library.displayTitle(book)}” moved to the bin`, 6000);
  });

  sheet.hidden = false;
}

/* ── a book checked for missing or broken content (check.js) ──────────────
 *
 * Read as the app keeps it -- each chapter's text, the pictures it has --
 * and put through epub_check.py's checks. What it finds in a sheet: problems
 * (✗), things to look at (?), notes (·), each with what it saw; a chapter's
 * line opens the book there. The report, and every chapter's last and next
 * one's first lines, can be saved as text.
 */
async function bookForCheck(book, onProgress) {
  const chapters = (await store.byIndex('chapters', 'bookId', book.id)).sort((a, b) => a.index - b.index);
  const pictures = new Set((await store.byIndex('images', 'bookId', book.id).catch(() => [])).map((image) => image.href));
  const meta = { title: library.displayTitle(book) || book.title || '', creator: book.author || '', language: book.lang || '' };
  return check.fromStored({ meta, chapters, pictures }, {
    // A long book is read without the screen locking up meanwhile.
    every: async (at) => { if (at % 50 === 49) { onProgress?.((at + 1) / chapters.length); await new Promise((resolve) => setTimeout(resolve, 0)); } },
  });
}

async function checkBook(book) {
  const name = library.displayTitle(book);
  const finish = progress.start(`Checking “${name}”`);
  let res;
  try {
    finish.say('Reading its chapters', 0);
    const read = await bookForCheck(book, (fraction) => finish.say('Reading its chapters', fraction * 0.6));
    finish.say('Checking', 0.7);
    await new Promise((resolve) => setTimeout(resolve, 0));
    res = check.analyse(read);
  } catch (error) {
    toast(`Could not check “${name}”: ${error.message || error}`, 7000);
    return;
  } finally {
    finish();
  }
  showCheck(book, res);
}

/* What the check's list shows: problems (✗), things to look at (?), notes
 * (·). All of them to begin with; a kind tapped, that kind alone; more
 * tapped, those too. Kept while the app is open, from book to book. The
 * saved report is every finding, whatever is shown. */
const CHECK_KINDS = [['✗', 'Problems'], ['?', 'Check these'], ['·', 'Notes']];
let checkShown = new Set(CHECK_KINDS.map(([sev]) => sev));

function showCheck(book, res) {
  const sheet = el('check-sheet');
  const name = library.displayTitle(book);
  el('check-sheet-title').textContent = `Check · ${name}`;
  const problems = res.items.filter((x) => x.sev === '✗').length;
  const looks = res.items.filter((x) => x.sev === '?').length;
  el('check-summary').textContent = `${check.summaryLine(res.summary)}. `
    + (!problems && !looks ? 'No problems found.' : `${problems} problem${problems === 1 ? '' : 's'}, ${looks} to look at.`);
  const list = el('check-list');
  const filter = el('check-filter');
  const counts = Object.fromEntries(CHECK_KINDS.map(([sev]) => [sev, res.items.filter((x) => x.sev === sev).length]));
  const paint = () => {
    // A kind this book has none of is not what hides the rest.
    const present = CHECK_KINDS.map(([sev]) => sev).filter((sev) => counts[sev]);
    const showing = present.filter((sev) => checkShown.has(sev));
    const all = !showing.length || showing.length === present.length;
    filter.innerHTML = '';
    filter.hidden = present.length < 2;
    const chip = (label, pressed, onclick, sev = null) => {
      const button = document.createElement('button');
      button.className = 'chip';
      if (sev) button.dataset.sev = sev;
      button.textContent = label;
      button.setAttribute('aria-pressed', String(pressed));
      button.onclick = onclick;
      filter.appendChild(button);
      return button;
    };
    chip(`All ${res.items.length}`, all, () => { checkShown = new Set(CHECK_KINDS.map(([sev]) => sev)); paint(); });
    for (const [sev, head] of CHECK_KINDS) {
      const button = chip(`${sev} ${head} ${counts[sev]}`, !all && checkShown.has(sev), () => {
        if (all) checkShown = new Set([sev]);
        else if (checkShown.has(sev)) checkShown.delete(sev);
        else checkShown.add(sev);
        // Nothing left chosen: everything, rather than an empty list.
        if (!present.some((kind) => checkShown.has(kind))) checkShown = new Set(CHECK_KINDS.map(([kind]) => kind));
        paint();
      }, sev);
      button.disabled = !counts[sev];
    }
    list.innerHTML = '';
    for (const [sev, head] of CHECK_KINDS) {
      const xs = res.items.filter((x) => x.sev === sev);
      if (!xs.length || (!all && !checkShown.has(sev))) continue;
      const h = document.createElement('p');
      h.className = 'check-head';
      h.textContent = `${head} (${xs.length})`;
      list.appendChild(h);
      for (const x of xs) {
        const row = document.createElement('button');
        row.className = 'check-item';
        row.dataset.sev = sev;
        row.innerHTML = `<span class="sev">${escapeText(sev)}</span><span>${x.where ? `<span class="where">${escapeText(x.where)}</span> ` : ''}${escapeText(x.msg)}</span>`
          + (x.excerpt.length ? `<span class="ex">${escapeText(x.excerpt.join('\n'))}</span>` : '');
        // "#12 …": the twelfth chapter, opened there.
        const at = /^#(\d+)\b/.exec(x.where || '');
        const chapter = at ? res.chapters[Number(at[1]) - 1] : null;
        if (chapter) {
          row.classList.add('goes');
          row.title = 'Open the book at this chapter';
          // To look at it: the book's place, progress and status left as they were (reader.open's look).
          row.onclick = () => {
            sheet.hidden = true;
            openBook(book, { chapter: chapter.index, look: true });
            toast('Opened to look — your place and reading are left as they were', 3500);
          };
        } else row.tabIndex = -1;
        list.appendChild(row);
      }
    }
    list.scrollTop = 0;
  };
  paint();
  if (!res.items.length) {
    const ok = document.createElement('p');
    ok.className = 'check-ok';
    ok.textContent = 'Nothing found: no gaps, repeats, empty or cut-off chapters, and no site text.';
    list.appendChild(ok);
  }
  const safe = name.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'book';
  const save = (text, file) => writeOut(new Blob([text], { type: 'text/plain' }), file, 'text/plain')
    .catch((error) => toast(`Not saved: ${error.message || error}`, 6000));
  el('check-save').onclick = () => save(check.reportText(res), `${safe} - check.txt`);
  el('check-boundaries').onclick = () => save(check.boundariesText(res), `${safe} - boundaries.txt`);
  el('check-close').onclick = () => { sheet.hidden = true; };
  sheet.onclick = (event) => { if (event.target === sheet) sheet.hidden = true; };
  sheet.hidden = false;
}

/* ── a book named in a notice: tapped, the book on the shelf ─────────────
 * The notices put away, the shelf shown -- the folder it is in, if the shelf
 * is showing another or it is in a hidden one -- and the book brought to the
 * middle of the screen and lit (library.revealBook). */
async function goToBookOnShelf(id) {
  el('notices-sheet').hidden = true;
  screens.dismissToast();
  const book = await store.get('books', id).catch(() => null);
  if (!book || book.binnedAt || book.transient || (book.inVault && !library.vaultUnlocked)) {
    toast('That book is not on the shelf any more');
    return;
  }
  const folder = library.folderShowing(book, activeFolder, await store.settings());
  if (folder !== activeFolder) {
    activeFolder = folder;
    store.saveSettings({ shelfFolder: folder }).catch(() => {});
    shelfStale = true;
  }
  if (current !== 'library') await show('library');
  if (current !== 'library') return;
  if (shelfStale || shelfDrawing || !library.revealBook(id)) {
    await refreshShelf();
    // Drawn, and laid out, before it is looked for.
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    if (!library.revealBook(id)) toast(`“${library.displayTitle(book)}” is not on the shelf just now — it may still be coming in`);
  }
}
/* In the list of notices, always. In one that pops up, not while a book is
 * open to read: a tap on a notice there has only ever put it away, and a
 * stray one would have taken the reader out of the book to the shelf. */
screens.setBookLinks({
  find: (text) => library.bookNamesIn(text),
  open: (id) => { goToBookOnShelf(id).catch(() => {}); },
  inPopup: () => current !== 'reader',
});

/* ── recent notices (screens.js keeps them: a day, in memory) ───────────── */

function paintNoticesBell() {
  const button = el('notices-btn');
  if (!button) return;
  const all = screens.notices();
  button.hidden = !all.length;
  el('notices-dot').hidden = !screens.unseenNotices();
  if (!el('notices-sheet').hidden) paintNotices();
}

const noticeWhen = (at) => {
  const ago = Math.max(0, Date.now() - at);
  const clock = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (ago < 60000) return `just now · ${clock}`;
  if (ago < 3600000) return `${Math.round(ago / 60000)} min ago · ${clock}`;
  return `${Math.round(ago / 3600000)} h ago · ${clock}`;
};

function paintNotices() {
  const list = el('notices-list');
  list.innerHTML = '';
  const all = screens.notices();
  if (!all.length) {
    const none = document.createElement('p');
    none.className = 'notices-empty';
    none.textContent = 'Nothing in the last day.';
    list.appendChild(none);
    return;
  }
  /* A kind turned off is out of the list too, not only kept from popping
   * up: turned off and still listed read as the switch doing nothing. What
   * was hidden can be shown again below. */
  const off = new Set(screens.noticeTopicsOff());
  const shown = noticesShowHidden ? all : all.filter((entry) => !off.has(entry.topic || 'other'));
  const hidden = all.length - shown.length;
  if (!shown.length) {
    const none = document.createElement('p');
    none.className = 'notices-empty';
    none.textContent = 'Nothing of the kinds turned on in the last day.';
    list.appendChild(none);
  }
  for (const entry of shown) {
    const row = document.createElement('div');
    row.className = `notice-row${entry.kind ? ` ${entry.kind}` : ''}${off.has(entry.topic || 'other') ? ' off' : ''}`;
    row.dataset.topic = entry.topic || 'other';
    row.innerHTML = `<span class="mark">${entry.kind === 'failed' ? '✕' : entry.kind === 'done' ? '✓' : '•'}</span>`
      + `<span class="text"></span>`
      + `<span class="when">${escapeText(noticeWhen(entry.at))}</span>`;
    // A book named in it is a way to the book on the shelf.
    const words = row.querySelector('.text');
    screens.putNoticeText(words, entry.text);
    if (entry.repeat > 1) words.insertAdjacentHTML('beforeend', ` <span class="muted">(×${entry.repeat})</span>`);
    list.appendChild(row);
  }
  if (hidden || noticesShowHidden) {
    const more = document.createElement('button');
    more.className = 'btn ghost notices-hidden';
    more.textContent = noticesShowHidden ? 'Hide the kinds turned off' : `Show ${hidden} of the kinds turned off`;
    more.onclick = () => { noticesShowHidden = !noticesShowHidden; paintNotices(); };
    list.appendChild(more);
  }
}
let noticesShowHidden = false;

/* The kinds of notice, each in its colour: pressed, shown -- popping up as
 * it comes and in the list; let go, neither (still kept, behind "Show"). */
function paintNoticeTopics() {
  const row = el('notices-topics');
  row.innerHTML = '';
  const off = new Set(screens.noticeTopicsOff());
  for (const topic of screens.NOTICE_TOPICS) {
    const chip = document.createElement('button');
    chip.className = 'chip notice-topic';
    chip.dataset.topic = topic.key;
    const on = !off.has(topic.key);
    chip.setAttribute('aria-pressed', String(on));
    chip.title = on ? `${topic.label}: shown` : `${topic.label}: turned off — not popped up, not listed`;
    chip.innerHTML = `<span class="notice-swatch"></span>${escapeText(topic.label)}`;
    chip.onclick = async () => {
      if (on) off.add(topic.key); else off.delete(topic.key);
      screens.setNoticeTopicsOff([...off]);
      await store.saveSettings({ noticesOff: [...off] }).catch(() => {});
      paintNoticeTopics();
      paintNotices();
    };
    row.appendChild(chip);
  }
}

function openNotices() {
  const sheet = el('notices-sheet');
  paintNoticeTopics();
  screens.dismissToast();   // they are all in the list; the one on screen would only cover it
  paintNotices();
  // Opened at once; the names in it found afresh just after (a book come or gone since the shelf was drawn).
  library.refreshBookNames().then(() => { if (!sheet.hidden) paintNotices(); }).catch(() => {});
  el('notices-list').scrollTop = 0;
  el('notices-clear').onclick = () => { screens.clearNotices(); paintNotices(); paintNoticesBell(); };
  el('notices-close').onclick = () => { sheet.hidden = true; };
  sheet.onclick = (event) => { if (event.target === sheet) sheet.hidden = true; };
  sheet.hidden = false;
  screens.noticesSeen();
}

/** The delete confirmation is shared, so it is put back the way it was. */
function resetConfirm() {
  el('confirm-yes').textContent = 'Delete';
  el('confirm-no').onclick = () => { el('confirm-bar').hidden = true; resetConfirm(); };
  el('confirm-yes').onclick = async () => {
    const ids = [...selectedIds()];
    el('confirm-bar').hidden = true;
    const moved = await library.binBooks(ids);
    clearSelection();
    toast(`${moved} book${moved === 1 ? '' : 's'} moved to the bin`, 6000);
  };
}

/* ── the bin ──────────────────────────────────────────────────────────────
 *
 * Deleting means "out of the way"; this is where "gone" happens. Nothing is
 * freed until it is deleted from here, which is what makes the first step
 * worth having.
 */
const binSelection = new Set();

async function renderBin() {
  const books = await library.binnedBooks();
  const body = el('bin-body');
  body.innerHTML = '';

  for (const id of [...binSelection]) {
    if (!books.some((book) => book.id === id)) binSelection.delete(id);
  }

  el('bin-eyebrow').textContent = books.length
    ? `${books.length} book${books.length === 1 ? '' : 's'} · still taking up room`
    : 'Nothing in here';
  el('bin-foot').hidden = !books.length;

  if (!books.length) {
    const none = document.createElement('p');
    none.className = 'muted';
    none.style.lineHeight = '1.6';
    none.textContent = 'Books you delete wait here. They keep their place, their '
      + 'bookmarks and their pictures until they are deleted for good, so a '
      + 'mistap costs nothing.';
    body.appendChild(none);
    return;
  }

  const note = document.createElement('p');
  note.className = 'muted';
  note.style.cssText = 'font-size:12px;line-height:1.5;margin:0 0 10px';
  note.textContent = 'Tap to pick. Putting one back returns it to its folder with '
    + 'everything it had.';
  body.appendChild(note);

  const grid = document.createElement('div');
  grid.className = 'shelf find-shelf';
  for (const book of books) {
    const node = library.bookTile(book, () => {
      if (binSelection.has(book.id)) binSelection.delete(book.id);
      else binSelection.add(book.id);
      renderBin();
    });
    if (binSelection.has(book.id)) node.classList.add('selected');

    const when = document.createElement('span');
    when.className = 'tile-meta';
    when.textContent = sinceBinned(book.binnedAt);
    node.appendChild(when);
    grid.appendChild(node);
  }
  body.appendChild(grid);

  el('bin-count').textContent = binSelection.size
    ? `${binSelection.size} picked`
    : `${books.length} in the bin`;
  /* One bar, saying what it will do to: the picked books, or all of them.
   * There used to be an Empty at the top as well, doing what Delete for good
   * already did with nothing picked -- two buttons for one thing, at opposite
   * ends of the screen. */
  /* Put back is for what was picked, one book or many -- never everything at
   * a tap: nobody tips the bin out to get one thing back. With nothing
   * picked, the same place picks them all, to look over first. */
  el('bin-restore-all').textContent = binSelection.size ? 'Put back' : 'Select all';
  el('bin-destroy').textContent = binSelection.size ? 'Delete for good' : 'Empty bin';
  el('bin-destroy').disabled = false;
}

function sinceBinned(at) {
  const days = Math.floor((Date.now() - at) / 86400000);
  if (days <= 0) return 'Deleted today';
  if (days === 1) return 'Yesterday';
  if (days < 30) return `${days} days ago`;
  const months = Math.round(days / 30);
  return `${months} month${months === 1 ? '' : 's'} ago`;
}

/** Which books an action in the bin applies to: the picked ones, or all. */
async function binTargets() {
  const books = await library.binnedBooks();
  return binSelection.size ? books.filter((book) => binSelection.has(book.id)) : books;
}

function wireBin() {
  el('bin-restore-all').onclick = async () => {
    if (!binSelection.size) {
      for (const book of await library.binnedBooks()) binSelection.add(book.id);
      await renderBin();
      return;
    }
    const books = await binTargets();
    if (!books.length) return;
    const back = await library.restoreBooks(books.map((b) => b.id));
    binSelection.clear();
    await renderBin();
    await refreshShelf();
    toast(`${back} book${back === 1 ? '' : 's'} back on the shelf`, 5000);
  };

  el('bin-destroy').onclick = () => confirmDestroy(false);
}

/**
 * The irreversible step, asked for in the bar rather than a dialog.
 *
 * Said in full, because it is the only delete in the app that cannot be
 * undone and it has to read differently from the one that can.
 */
async function confirmDestroy(everything) {
  const books = everything ? await library.binnedBooks() : await binTargets();
  if (!books.length) return toast('The bin is empty');

  el('confirm-text').textContent = `Delete ${books.length} book${books.length === 1 ? '' : 's'} for good? `
    + 'This cannot be undone.';
  el('confirm-yes').textContent = 'Delete for good';
  el('confirm-bar').hidden = false;

  el('confirm-no').onclick = () => { el('confirm-bar').hidden = true; resetConfirm(); };
  el('confirm-yes').onclick = async () => {
    el('confirm-bar').hidden = true;
    resetConfirm();
    const finish = progress.start(`Deleting ${books.length} book${books.length === 1 ? '' : 's'}`);
    try {
      for (const [at, book] of books.entries()) {
        await library.destroyBooks([book.id]);
        finish.say(null, (at + 1) / books.length, `${at + 1} of ${books.length}`);
      }
    } finally {
      finish();
    }
    binSelection.clear();
    await renderBin();
    await refreshShelf();
    toast(`${books.length} book${books.length === 1 ? '' : 's'} deleted for good`, 6000, { kind: 'done' });
  };
}

function offerTakeApart(book) {
  const sheet = el('folder-actions');
  el('folder-actions-name').textContent = library.displayTitle(book);

  const list = el('folder-actions-list');
  list.innerHTML = '';

  const choice = (text, note, run) => {
    const button = document.createElement('button');
    button.innerHTML = `<span>${escapeText(text)}</span><span>${escapeText(note)}</span>`;
    button.onclick = () => { sheet.hidden = true; run(); };
    list.appendChild(button);
  };

  const from = book.builtFrom?.length || book.mergedFrom?.length || 0;
  choice('Undo the join', `Back into ${from} parts`, () => splitSelected(book));
  choice('Divide at chapters', 'Cut wherever you choose', () => openDivide(book, 'chapters'));
  choice('Divide at pages', 'Ignore the chapter boundaries', () => openDivide(book, 'pages'));
  /* Taking content out is the other direction entirely, and belongs here:
   * this is the sheet somebody opens when a book is not the shape they
   * wanted. */
  choice('Take pages out', 'Keep the book, lose the pages', () => openRemove(book, 'pages'));
  choice('Take chapters out', 'Afterwords, samples, notes', () => openRemove(book, 'chapters'));

  sheet.hidden = false;
}

/**
 * Start a build with a book already on the shelf as its first part.
 *
 * The series you have been reading for a year, and the new volume has just
 * come out. Building was files-only, so the only way to put one on the end
 * was to re-import all thirty -- which is why this exists where the book is
 * rather than in the workshop, where you would have to go and find it again.
 */
async function buildOnto(book) {
  if (build.hasBook(book.id)) {
    await show('workshop');
    return toast('That book is already in the build');
  }

  build.addBook(book);
  // Named after the book it is being built onto, unless a name has been typed.
  if (!buildTitleTouched && !el('build-title').value.trim()) {
    el('build-title').value = library.displayTitle(book);
    el('build-eyebrow').textContent = library.displayTitle(book);
  }
  clearSelection();
  renderWorkshop();
  await show('workshop');
  toast(`“${library.displayTitle(book)}” is the first part — go back to the shelf and tap what goes after it, in order`, 7000);
}

/** Take a joined book apart, and say what that actually did. */
async function splitSelected(book) {
  try {
    const { restored, kept } = await library.splitBook(book.id);
    clearSelection();
    await refreshShelf();
    // The two cases are different enough to be worth distinguishing: usually
    // the volumes were never gone, so nothing is rebuilt.
    toast(restored.length
      ? `Split back into ${restored.length + kept} volumes — ${restored.length} rebuilt`
      : `“${book.title}” removed; its ${kept} volumes were still on the shelf`, 7000);
  } catch (error) {
    toast(error.message || 'That book could not be split', 6000);
  }
}

/**
 * Write a book out as an EPUB.
 *
 * Saving goes to a folder the person picks; sending hands it to whatever app
 * will take it. Both are wanted, and only the second existed -- a backup
 * belongs somewhere findable, not in a chat thread.
 */
/**
 * Write several books out at once, as one file.
 *
 * Saving them individually would mean the system file picker opening once per
 * book, which for a shelf of twenty is twenty decisions to make about where
 * things go. One archive is one decision, and unpacks into the same files.
 */
/* In zips no larger than a size chosen once, remembered; 0 is every book in
 * one. A whole library in one zip runs to gigabytes, and an upload that large
 * to Drive or the like from a phone tends to stall or fail partway. Split by
 * size rather than by a count of books, because a count says nothing about how
 * big each zip ends up: twenty manga can outweigh three hundred novels. */
const EXPORT_LIMITS = [0, 2048, 1024, 500, 250, 100];
const DEFAULT_EXPORT_LIMIT = 1024;
const limitLabel = (mb) => (mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`);

/* ── a phone getting warm ─────────────────────────────────────────────
 *
 * Writing hundreds of books out is a core kept busy for a long time, and
 * however light each book is made, that warms a phone. Between books, then,
 * the phone is asked how warm it is (Android's own thermal status, and the
 * battery's temperature): warm, a breath before the next; hot, it waits --
 * said on its row -- until it has cooled. It only ever waits; nothing is
 * skipped. */
const HEAT_WARM = 40;      // degrees C at the battery: under load 38 is ordinary
const HEAT_HOT = 43;
/* How long a rest: after every book, always (`between` -- stability over
 * speed: the load never runs flat out for long, and memory is let go of
 * between books); a breath more when warm; a wait to cool when hot. */
const HEAT_REST = { between: 400, warm: 3000, hot: 20000 };
function phoneHeat() {
  try {
    const heat = JSON.parse(window.GrimoireNative?.heat?.() || 'null');
    return heat && typeof heat === 'object' ? heat : null;
  } catch { return null; }
}
const heatState = (heat) => {
  if (!heat) return 'cool';
  if (heat.status >= 2 || heat.celsius >= HEAT_HOT) return 'hot';
  if (heat.status === 1 || heat.celsius >= HEAT_WARM) return 'warm';
  return 'cool';
};
/* Whether to wait for it at all: on unless turned off (Settings, or the
 * export sheet). Read again each second of a wait, so turning it off ends
 * one already under way. */
const coolDownOn = async () => (await store.settings().catch(() => ({}))).exportCoolDown !== false;

async function letCool(row, { stopped = () => false } = {}) {
  if (HEAT_REST.between) await new Promise((resolve) => setTimeout(resolve, HEAT_REST.between));
  let rested = false;
  for (let rounds = 0; rounds < 90 && !stopped(); rounds += 1) {
    if (!(await coolDownOn())) break;
    const heat = phoneHeat();
    const state = heatState(heat);
    if (state === 'cool') break;
    const wait = HEAT_REST[state];
    const degrees = heat.celsius > 0 ? ` (${Math.round(heat.celsius)}°C)` : '';
    row.activity?.({ kind: 'wait', until: Date.now() + wait, why: `the phone is warm${degrees} — letting it cool (can be turned off in Settings)`, name: 'the next book' });
    const until = Date.now() + wait;
    while (Date.now() < until && !stopped() && (await coolDownOn())) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, until - Date.now())));
    }
    rested = true;
    // Warm: one breath a book. Hot: till it is not.
    if (state === 'warm') break;
  }
  if (rested) row.activity?.(null);
}

/** In folder order, then by name (numbers counted) -- so a folder's books sit together. */
function exportOrder(books) {
  return [...books].sort((a, b) => (a.folder || '').localeCompare(b.folder || '', undefined, { numeric: true, sensitivity: 'base' })
    || library.displayTitle(a).localeCompare(library.displayTitle(b), undefined, { numeric: true, sensitivity: 'base' }));
}

/**
 * Whether the next book starts a new zip: one has books in it already, and
 * this one would take it over the limit -- counting what is written so far,
 * the directory still to come at its end, and this entry's own headers.
 */
function zipIsFull(limit, { inZip, size, central }, next, entryName) {
  if (!limit || !inZip) return false;
  const headers = 2 * (100 + entryName.length * 3) + 64;
  return size + central + next + headers > limit;
}

/** The books a shelf search found, written out: one as its own file, several in one zip or in parts. */
function exportFound(books) {
  const kept = books.filter((book) => library.onShelf(book));
  if (!kept.length) return;
  if (kept.length === 1) return askAboutExport(kept[0]);
  return askExportParts(kept, { kind: 'chosen' });
}

/**
 * Every book written out, hidden folders included.
 *
 * Exporting from the shelf takes what the shelf shows -- and a hidden
 * folder's books are not on it, so a whole-shelf export left them out
 * without a word. From Settings it is the whole library: each book in its
 * folder inside the zips. The locked Vault only if unlocked, and said so.
 */
async function exportEverything() {
  const all = await store.all('books');
  const kept = all.filter((book) => !book.binnedAt && !book.transient && !book.importing);
  const books = kept.filter((book) => !book.inVault || library.vaultUnlocked);
  const locked = kept.length - books.length;
  if (!books.length) { toast(locked ? 'Every book is in the locked Vault — unlock it to export them' : 'There are no books to export'); return; }
  if (locked) toast(`${locked} book${locked === 1 ? '' : 's'} in the locked Vault left out — unlock it first to include ${locked === 1 ? 'it' : 'them'}`, 7000);
  await askExportParts(books, { kind: 'everything' });
}

async function askExportParts(books, { kind = 'chosen' } = {}) {
  const sheet = el('export-many-sheet');
  // An export cut off: carried on from here, or started over.
  const run = await exportRun();
  const resume = el('export-many-resume');
  if (resume) {
    resume.hidden = !run;
    if (run) {
      const left = await runLeft(run, kind === 'everything' && run.kind === 'everything' ? books : null);
      const folderNow = exportFolder.kept();
      const was = run.trying != null && !run.done.includes(run.trying) ? await store.get('books', run.trying).catch(() => null) : null;
      const twice = was && (run.crashes?.[was.id] || 0) >= 1;
      el('export-many-resume-note').textContent = `${run.zips} zip${run.zips === 1 ? '' : 's'} saved in “${folderNow || run.folder}”, `
        + `${run.done.length} books in them; ${left.length} left. Carrying on writes zip ${run.zips + 1} onward`
        + `${folderNow ? ' into the same folder' : ' (the folder is asked for again)'}, ${limitLabel(run.limitMB)} each`
        + `${run.size && run.size !== 'full' ? `, pictures at ${shrink.describeSize(run.size)}` : ''}.`
        + (was ? ` It was cut off while writing “${library.displayTitle(was)}”: ${twice
          ? 'that has happened twice, so it is left out this time and named at the end.'
          : 'that book is tried once more, and left out if it happens again.'}` : '');
      el('export-many-resume-go').onclick = () => {
        sheet.hidden = true;
        if (!left.length) { endExportRun(); toast('Nothing was left to export — that export is finished', 5000); return; }
        exportMany(left, run.limitMB, { kind: run.kind, run, size: run.size || 'full' });
      };
      el('export-many-restart').onclick = async () => {
        await endExportRun();
        resume.hidden = true;
        el('export-many-go').hidden = false;
      };
    }
  }
  // While there is an export to carry on, Save (a new export, from the start) is not offered beside it by mistake.
  el('export-many-go').hidden = !!run;
  const saved = (await store.settings()).exportZipMB;
  let limit = EXPORT_LIMITS.includes(saved) ? saved : DEFAULT_EXPORT_LIMIT;
  el('export-many-title').textContent = `Write out ${books.length} books`;
  const row = el('export-many-parts');
  const paint = () => {
    row.replaceChildren(...EXPORT_LIMITS.map((mb) => {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.textContent = mb ? limitLabel(mb) : 'One zip';
      chip.setAttribute('aria-pressed', String(mb === limit));
      chip.onclick = () => { limit = mb; paint(); };
      return chip;
    }));
    el('export-many-note').textContent = limit
      ? `As many zips as it takes, each under ${limitLabel(limit)}. A book bigger than that on its own gets a zip to itself. `
        + 'The folder is asked for first, and each zip is saved there as soon as it is full.'
      : `All ${books.length} in one zip, however large it gets.`;
  };
  paint();
  /* How big the pictures come out, for every book: the same sizes as one
   * book's export, each picture scaled down whole -- width and height alike,
   * its shape kept; a long strip by its width, its length in proportion.
   * Full size is the default, as there: a smaller copy is chosen, never
   * quietly made. Kept as last chosen here. */
  const savedSize = (await store.settings()).exportManySize;
  // Large or Screen, chosen before Smart replaced them: shown, and made, as Smart.
  let size = shrink.offeredSize(savedSize);
  const sizes = el('export-many-size');
  const paintSize = () => {
    sizes.replaceChildren(...Object.entries(shrink.SIZES).map(([key, each]) => {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.innerHTML = `<b>${escapeText(each.label)}</b>`;
      chip.title = each.note;
      chip.setAttribute('aria-pressed', String(key === size));
      chip.onclick = () => { size = key; paintSize(); };
      return chip;
    }));
    el('export-many-size-note').textContent = size === 'full'
      ? 'Every picture as it is in the book.'
      : `${shrink.SIZES[size].note}. Each picture made smaller whole, its shape kept; one already smaller is left as it is. The books on your shelf keep theirs.`;
  };
  paintSize();
  // Waiting for a warm phone to cool: said, and turned off here as in Settings.
  const cool = el('export-many-cool');
  if (cool) {
    cool.setAttribute('aria-pressed', String((await store.settings()).exportCoolDown !== false));
    cool.onclick = () => {
      const next = cool.getAttribute('aria-pressed') !== 'true';
      cool.setAttribute('aria-pressed', String(next));
      store.saveSettings({ exportCoolDown: next }).catch(() => {});
    };
  }
  el('export-many-cancel').onclick = () => { sheet.hidden = true; };
  sheet.onclick = (event) => { if (event.target === sheet) sheet.hidden = true; };
  el('export-many-go').onclick = () => {
    sheet.hidden = true;
    store.saveSettings({ exportZipMB: limit, exportManySize: size }).catch(() => {});
    exportMany(books, limit, { kind, size });
  };
  sheet.hidden = false;
}

/**
 * Write several books out at once, as one zip -- or several, none over a size.
 *
 * Saving them individually would mean the system file picker opening once per
 * book, which for a shelf of twenty is twenty decisions to make about where
 * things go. One archive is one decision, and unpacks into the same files;
 * several are one decision too, a folder for them all.
 */
/* An export of several zips: the folder asked for first, each zip saved
 * into it the moment it is full (MainActivity.saveExportPart), and deleted
 * from the app's own storage once there. A crash part-way leaves the zips
 * already full in the folder, and the phone never holds them all twice. */
const exportFolder = (() => {
  let choosing = null;
  const saving = new Map();
  let made = 0;
  return {
    get can() { const b = window.GrimoireNative; return !!(b?.chooseExportSetFolder && b?.saveExportPart); },
    /** The folder's name, or null if none was chosen. */
    choose() {
      return new Promise((resolve) => {
        choosing = resolve;
        try { window.GrimoireNative.chooseExportSetFolder(); } catch { choosing = null; resolve(null); }
      });
    },
    chosen(name) { const done = choosing; choosing = null; done?.(name || null); },
    /** One full zip into it: { ok, why }. */
    save(handle) {
      const reply = `part-${Date.now()}-${++made}`;
      return new Promise((resolve) => {
        saving.set(reply, resolve);
        try { window.GrimoireNative.saveExportPart(handle, 'application/zip', reply); } catch (error) { saving.delete(reply); resolve({ ok: false, why: error.message }); }
      });
    },
    saved(reply, ok, why) { const done = saving.get(reply); saving.delete(reply); done?.({ ok: !!ok, why: why || '' }); },
    release() { try { window.GrimoireNative?.releaseExportSetFolder?.(); } catch { /* nothing held */ } },
    /** The folder of an export cut off, if it can still be written to: its name, else ''. */
    kept() { try { return window.GrimoireNative?.exportSetFolderName?.() || ''; } catch { return ''; } },
  };
})();

/* ── an export carried on ────────────────────────────────────────────────
 *
 * Each time a zip is saved into its folder, which books are in it is written
 * down (settings.exportRun): the exact books, not a place in an order, so a
 * book added, renamed or moved meanwhile changes nothing. Cut off -- a
 * crash, Android closing the app, a zip that would not save, or Stop -- the
 * books in no saved zip are what is left, and the zips carry on from the
 * number after the last one saved, into the same folder (kept for it until
 * the export is finished or started over). */
const EXPORT_RUN_VERSION = 1;
/** The record of an export cut off -- only if it is one: anything else (damaged, or of another version) is not acted on. */
async function exportRun() {
  const run = (await store.settings()).exportRun;
  const ids = (list) => Array.isArray(list) && list.every((id) => Number.isInteger(id));
  // Version 1 is also the record the first build of this wrote, before it carried a version.
  const sound = run && (run.v ?? 1) === EXPORT_RUN_VERSION && ids(run.order) && ids(run.done)
    && Number.isInteger(run.zips) && run.zips >= 0 && EXPORT_LIMITS.includes(run.limitMB) && run.limitMB > 0
    && typeof run.base === 'string' && run.base && ['everything', 'chosen'].includes(run.kind);
  return sound ? run : null;
}
async function endExportRun() {
  await store.saveSettings({ exportRun: null });
  exportFolder.release();
}
/** What is left of a run: the books in no saved zip, in its order -- and, for every book, any come since. */
async function runLeft(run, everything = null) {
  const done = new Set(run.done);
  const books = (everything || (await store.all('books')))
    .filter((book) => !book.binnedAt && !book.transient && !book.importing && !done.has(book.id));
  const at = new Map(run.order.map((id, i) => [id, i]));
  const left = books.filter((book) => at.has(book.id) || (run.kind === 'everything' && everything));
  return left.sort((a, b) => (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity));
}

async function exportMany(books, limitMB = 0, { kind = 'chosen', run = null, size = 'full' } = {}) {
  // Carried on: at the size it began with.
  if (run?.size) size = run.size;
  // Carried on at the size it began with, an earlier one (Large, Screen) included.
  const smaller = size && size !== 'full' && shrink.sizeFor(size) ? size : null;
  let savedBytes = 0;
  /* The room an export leaves free: enough that the phone is never filled --
   * the zip under way (built in the app's storage, then copied into the
   * folder) on top of a floor kept for everything else. */
  const roomNeeded = EXPORT_KEEP_FREE + (limitMB > 0 ? limitMB * 1048576 : 1073741824);
  const gb = (bytes) => `${(bytes / 1073741824).toFixed(1)} GB`;
  const outOfRoom = (free) => {
    const error = new Error(`Stopped to keep room on your phone: ${gb(free)} free, and an export keeps ${gb(roomNeeded)} free while it writes`
      + `${savedZips ? ` — the ${savedZips} zip${savedZips === 1 ? '' : 's'} before ${savedZips === 1 ? 'is' : 'are'} in “${folder}”` : ''}.`
      + ` Your library is untouched. Free some space, then export again${early ? ' to carry on from there' : ''}.`);
    error.room = true;
    return error;
  };
  // Carried on: in the order it began with (runLeft), not sorted afresh.
  let ordered = run ? [...books] : exportOrder(books);
  /* Carried on after the app was closed part-way through a book (run.trying):
   * that book is tried once more -- most closings are Android's, not the
   * book's -- and if it closed the app a second time, it is left out and
   * said, so one book cannot stop the rest of the library being written. */
  let leftOut = [];
  if (run) {
    if (run.trying != null && !run.done.includes(run.trying)) {
      const crashes = { ...(run.crashes || {}) };
      crashes[run.trying] = (crashes[run.trying] || 0) + 1;
      run = { ...run, crashes, trying: null };
    }
    leftOut = ordered.filter((book) => (run.crashes?.[book.id] || 0) >= 2);
    ordered = ordered.filter((book) => !leftOut.includes(book));
  }
  const limit = limitMB > 0 ? limitMB * 1048576 : 0;
  const startedReading = inBook;
  // Zips under a size: their folder first, so each can go into it as it fills.
  const early = !!limit && exportFolder.can;
  let folder = '';
  if (early) {
    // Carried on: the same folder, if it can still be written to; else asked for.
    folder = (run && exportFolder.kept()) || await exportFolder.choose();
    if (!folder) { toast('Not exported — no folder was chosen', 5000); return; }
    // Written down as it goes (exportRun), so a cut-off export can be carried on.
    run = run ? { ...run, folder } : {
      v: EXPORT_RUN_VERSION, kind, limitMB, folder, at: Date.now(),
      base: epub.safeName(commonTitle(books.map((b) => b.title)) || 'Books'),
      order: ordered.map((book) => book.id), done: [], zips: 0, size: smaller || 'full',
    };
    await store.saveSettings({ exportRun: run });
  }
  const finish = progress.start(`Writing ${books.length} books${smaller ? `, pictures at ${shrink.describeSize(smaller)}` : ''}${limit ? ` in zips under ${limitLabel(limitMB)}` : ''}${folder ? ` into “${folder}”` : ''}`);
  const failed = [];
  const base = run?.base || epub.safeName(commonTitle(books.map((b) => b.title)) || 'Books');
  const staged = [];   // each zip, written and waiting to be saved (not early)
  let zips = run?.zips || 0;        // zips begun, for their names -- carried on, after the last saved
  let savedZips = run?.zips || 0;   // zips already in the folder (early)
  let written = 0;
  // Stopped from the popup: after the book under way; nothing half-made is saved.
  let stopped = false;
  finish.controls({ cancel: () => { stopped = true; } });

  /* The zip being filled. Opened only once a book is ready to go in it, so
   * none is ever left empty; closed when the next book would take it over. */
  let open = null;
  const start = () => {
    zips += 1;
    const sink = exportSink(limit ? `${base} (part ${zips}).zip` : `${base}.zip`);
    const zip = { sink, used: new Set(), inZip: 0, size: 0, central: 0, ids: [] };
    zip.writer = zipWriter(async (bytes) => { zip.size += bytes.size ?? bytes.length; await sink.write(bytes); }, { blobs: true });
    return zip;
  };
  const close = async () => {
    if (!open) return;
    await open.writer.finish();
    if (early) {
      // Into the folder now, before the next zip is begun.
      const { sink, ids } = open;
      open = null;
      finish.say(`Saving zip ${savedZips + 1} into “${folder}”`);
      const { ok, why } = await exportFolder.save(await sink.close());
      if (!ok) {
        const error = new Error(`Zip ${savedZips + 1} could not be saved: ${why}${savedZips ? ` — the ${savedZips} before it are in “${folder}”` : ''}. Export again to carry on from there.`);
        error.writeFailed = true;
        throw error;
      }
      savedZips += 1;
      // Its books written down as saved, before the next zip is begun.
      run = { ...run, done: [...run.done, ...ids], zips: savedZips };
      await store.saveSettings({ exportRun: run });
      return;
    }
    staged.push(open.sink);
    open = null;
  };

  // Covers made small wait until it is done (library.holdThumbs): memory kept for the export.
  library.holdThumbs(true);
  /* One book at a time, straight into the archive.
   *
   * Every book used to be built and kept, then packed into a zip built whole
   * in memory, then sent: the entire batch held two or three times over at
   * the peak. With enough books Android shut the app down while its save
   * screen was open, and the export never arrived. Now each book is built,
   * written into the archive on disk, and let go before the next. */
  try {
    for (const [at, book] of ordered.entries()) {
      if (stopped) break;
      if (at) await letCool(finish, { stopped: () => stopped });
      if (stopped) break;
      /* Room kept on the phone. Run out, and more than the export fails:
       * the library is kept in the same storage, and a phone with no room
       * left is where the system starts clearing what it may. So it stops
       * first -- with what is saved kept, to carry on once there is room. */
      const free = freeSpace();
      if (free != null && free < roomNeeded) throw outOfRoom(free);
      const zipNo = () => (limit ? ` · zip ${open ? zips : zips + 1}` : '');
      finish.say(`Writing ${library.displayTitle(book)}${zipNo()}`, null, `${at + 1} of ${books.length}`);
      working(`writing out “${library.displayTitle(book)}” (book ${at + 1} of ${books.length}${book.pictureBook ? ', pictures' : ''})`);
      // Which book it is on, written down: closed part-way through it, the next carry-on knows (above).
      if (early) { run = { ...run, trying: book.id }; await store.saveSettings({ exportRun: run }); }
      try {
        // In parts, not one Blob (exportSink): bytes the engine can see and free.
        let { blob, name: entry, saved } = await epub.buildEpub(book.id, {
          parts: true,
          size: smaller || undefined,
          onProgress: (fraction) => {
            finish.say(null, ((at + fraction * 0.8) / books.length));
          },
        });
        if (open && zipIsFull(limit, open, blob.size, entry)) await close();
        if (!open) open = start();
        // Two books of the same name would otherwise replace each other.
        const first = entry;
        let n = 2;
        while (open.used.has(entry)) entry = first.replace(/\.epub$/i, ` (${n++}).epub`);
        open.used.add(entry);
        await open.writer.add(entry, blob, (fraction) => {
          finish.say(null, ((at + 0.8 + fraction * 0.2) / books.length));
        });
        savedBytes += saved || 0;
        open.inZip += 1;
        open.ids.push(book.id);
        open.central += 100 + entry.length * 3;
        blob = null;
        written += 1;
      } catch (error) {
        if (error.writeFailed) throw error;
        // One book that will not write costs that book, not the batch.
        failed.push({ title: library.displayTitle(book), reason: error.message });
      }
    }
    if (stopped) {
      for (const sink of [...staged, open?.sink].filter(Boolean)) sink.discard();
      open = null;
      // Stopped by hand: no book closed the app.
      if (early && run) { run = { ...run, trying: null }; await store.saveSettings({ exportRun: run }); }
      toast(savedZips
        ? `Export stopped — the ${savedZips} zip${savedZips === 1 ? '' : 's'} already full ${savedZips === 1 ? 'is' : 'are'} in “${folder}”; the one under way was let go. Export again to carry on.`
        : 'Export stopped — nothing saved', 7000);
      return;
    }
    await close();

    if (!written) {
      throw new Error(failed[0] ? `${failed[0].title}: ${failed[0].reason}` : 'Nothing could be written');
    }

    // Early: every zip is in the folder already, and the run is over. Otherwise one zip saved as ever, or several into a folder asked for now.
    if (early) { run = null; await endExportRun(); }
    if (!early) {
      if (staged.length === 1) await staged[0].done('application/zip');
      else await exportSinksDone(staged, 'application/zip', startedReading);
    }

    clearSelection();
    await refreshShelf();
    // Smaller pictures asked for: said, with what they saved -- the reason they were asked for.
    const pictures = smaller ? ` · pictures at ${shrink.describeSize(smaller)}${savedBytes ? `, ${shrink.describeSaving(savedBytes)} smaller` : ''}` : '';
    const skipped = pictures + (failed.length ? ` · ${failed.length} skipped — ${failed[0].title}: ${failed[0].reason}` : '')
      + (leftOut.length ? ` · left out, having closed the app twice: ${leftOut.map((b) => `“${library.displayTitle(b)}”`).join(', ')} — export ${leftOut.length === 1 ? 'it' : 'them'} on ${leftOut.length === 1 ? 'its' : 'their'} own` : '');
    toast(early
      ? `${written} book${written === 1 ? '' : 's'} in ${savedZips} zip${savedZips === 1 ? '' : 's'}, each under ${limitLabel(limitMB)}, saved in “${folder}”${skipped}`
      : failed.length
        ? `${written} written${skipped}`
        : staged.length > 1
          ? `${written} books in ${staged.length} zips, each under ${limitLabel(limitMB)}${pictures} — choose a folder for them`
          : `${written} books written out${pictures} — choose where to save them`, leftOut.length ? 15000 : 8000, { kind: failed.length || leftOut.length ? 'failed' : 'done' });
  } catch (error) {
    finish.fail();
    open?.sink.discard();
    /* Stopped for room: the zips still waiting in the app's own storage
     * (no folder chosen yet) let go too -- they are the room. Only then:
     * after another failure they may already be handed over to be saved. */
    if (error.room) for (const sink of staged) sink.discard();
    // Failed, not closed: no book to blame.
    if (early && run) { run = { ...run, trying: null }; await store.saveSettings({ exportRun: run }).catch(() => {}); }
    toast(error.message || 'Those books could not be written out', 8000, { kind: 'failed' });
  } finally {
    // Covers made small again, however it ended.
    library.holdThumbs(false);
    // The folder kept only while there is an export to carry on (exportRun): let go of when none is.
    if (early && !savedZips && run && !run.done.length) await endExportRun();
    working(null);
    finish();
  }
}

/* Kept free on the phone while exporting, beside the zip being written. */
const EXPORT_KEEP_FREE = 2 * 1073741824;

/** What is free where the app keeps its library, from Android; null where it cannot say. */
function freeSpace() {
  try {
    const said = window.GrimoireNative?.freeSpace?.();
    if (said == null || said === '') return null;
    const bytes = Number(said);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

/** What is under way, told to the native side (GrimoireBridge.working): said after a crash. */
function working(what) {
  // The page's own memory beside it, where the WebView says (Chromium's performance.memory).
  const heap = what && performance?.memory?.usedJSHeapSize ? ` · page ${Math.round(performance.memory.usedJSHeapSize / 1048576)} MB` : '';
  try { window.GrimoireNative?.working?.(what ? what + heap : ''); } catch { /* no bridge: nothing to say it to */ }
}

/* ── automatic backups ────────────────────────────────────────────────
 *
 * The backup Settings saves by hand -- everything but the books: folders,
 * places, marks, covers chosen, the queue -- saved on its own into a folder
 * chosen once: every day or every week (checked when the app opens, comes
 * back, and every half hour while it is open), and when the queue finishes.
 * The native side writes it there and keeps the newest few. */
const autoBackups = (() => {
  const EVERY = { day: 24 * 3600e3, week: 7 * 24 * 3600e3 };
  let running = false;
  let manual = false;
  let picking = null;
  let writingBooks = 0;   // how many books the backup being written holds
  const bridge = () => window.GrimoireNative;
  const available = () => !!bridge()?.writeBackup;

  async function state() {
    const kept = (await store.settings()).autoBackup || {};
    let folder = '';
    try { folder = available() ? bridge().backupFolderName() || '' : ''; } catch { /* none */ }
    return { every: kept.every || null, afterQueue: !!kept.afterQueue, keep: kept.keep || 5,
      lastAt: kept.lastAt || 0, lastError: kept.lastError || '', lastBooks: kept.lastBooks || 0, folder };
  }
  async function set(changes) {
    const kept = (await store.settings()).autoBackup || {};
    await store.saveSettings({ autoBackup: { ...kept, ...changes } });
  }
  /** The folder asked for: its name, or '' if none was chosen. */
  function chooseFolder() {
    if (!available()) return Promise.resolve('');
    return new Promise((resolve) => {
      picking = resolve;
      bridge().chooseBackupFolder();
    });
  }

  async function run({ byHand = false } = {}) {
    if (running || !available()) return false;
    const now = await state();
    if (!now.folder) return false;
    running = true;
    manual = byHand;
    try {
      const pad = (n) => String(n).padStart(2, '0');
      const at = new Date();
      const name = `mythos-backup-auto-${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}.json`;
      const backup = await store.exportBackup();
      /* Far fewer books than the last one had: not written on its own. The
       * folder keeps only the newest few, and a backup of a library that did
       * not open properly would push a good one out. By hand, it is the
       * reader's say. */
      const books = backup.books?.length || 0;
      if (!byHand && now.lastBooks >= 10 && books < now.lastBooks * 0.5) {
        running = false;
        await failed(`only ${books} books, against ${now.lastBooks} at the last backup — not written, so it cannot replace a good one. Back up by hand if that is right`);
        return false;
      }
      writingBooks = books;
      const bytes = new TextEncoder().encode(JSON.stringify(backup));
      const sink = exportSink(name);
      for (let from = 0; from < bytes.length; from += 1024 * 1024) await sink.write(bytes.subarray(from, from + 1024 * 1024));
      bridge().writeBackup(await sink.close(), now.keep);
      return true;
    } catch (error) {
      running = false;
      await failed(error.message || 'it could not be written');
      return false;
    }
  }

  async function failed(reason) {
    const before = (await store.settings()).autoBackup?.lastError;
    await set({ lastError: reason });
    // Said once, not every half hour while it keeps failing.
    if (manual || before !== reason) toast(`Automatic backup failed: ${reason}`, 7000, { kind: 'failed' });
    backupPainted();
  }

  function backupPainted() { try { panelsRepaint(); } catch { /* not shown */ } }
  const panelsRepaint = () => panelHooks.repaint?.();

  /** Due: the schedule's time since the last one has passed. */
  async function check() {
    if (!available()) return;
    const now = await state();
    if (now.every && now.folder && Date.now() - now.lastAt >= EVERY[now.every]) run();
  }

  const panelHooks = {
    available,
    state,
    set: async (changes) => { await set(changes); check(); },
    chooseFolder,
    now: () => run({ byHand: true }),
  };

  return {
    start() {
      panels.onAutoBackup(panelHooks);
      // Only where it can be written (the app): nowhere else is anything due.
      if (!available()) return;
      setTimeout(check, 15000);
      setInterval(check, 30 * 60000);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(check, 3000); });
    },
    /** The queue has finished: a backup, if asked for then. */
    async afterQueue() {
      if ((await state()).afterQueue) run();
    },
    async written(ok, message) {
      running = false;
      if (!ok) { await failed(message); return; }
      await set({ lastAt: Date.now(), lastError: '', lastBooks: writingBooks });
      if (manual) toast(`Backed up: ${message}`, 5000, { kind: 'done' });
      manual = false;
      backupPainted();
    },
    folderChosen(name) {
      const resolve = picking;
      picking = null;
      resolve?.(name || '');
      if (name) check();
      backupPainted();
    },
    run,
  };
})();

/* An automatic export of every book as loose files into a folder was here.
 * It is gone: the export of zips is the export. Its settings, left from
 * before, are dropped once (see boot) -- so an export it had waiting on the
 * queue never runs. */

/**
 * A queued check of a book from a website: its contents page read (only as
 * far as it must be, to the chapters the book has), and what is new made
 * into this job's chapters, carrying the book on -- or, with nothing new,
 * the job gone from the queue.
 */
async function runCheck(job, under) {
  const book = await store.get('books', job.bookId);
  // Not this check's book (an old number, from a backup): nothing to check.
  if (!book || book.binnedAt || !jobOwns(job, book)) return { none: true };
  const chapters = await store.byIndex('chapters', 'bookId', book.id);
  const known = new Set(chapters.map((chapter) => chapter.from).filter(Boolean));
  const names = new Set(chapters.map((chapter) => tidyName(chapter.title)).filter(Boolean));
  const { gap, jitter } = delaysFor(siteOfJob(job));
  const sources = job.sources.slice(0, 1);
  under.finish.say(`Checking ${job.name} for new chapters`, null, '');
  const found = await web.findLinks(sources, {
    listGap: gap, listJitter: jitter, known: known.size ? known : null, shouldStop: () => under.pausing,
  });
  if (!found.links.length) return { reason: found.failed[0]?.reason || 'its contents page showed no chapters' };
  const likely = web.likelyChapters(found.links, sources[0]);
  const order = web.inReadingOrder(found.links.map((link) => ({ ...link, likely: likely.has(link.url) })),
    (link) => link.likely, found.newestFirstList);
  const fresh = order.links.filter((link) => link.likely && !known.has(link.url) && !(link.text && names.has(tidyName(link.text))));
  return { fresh };
}

/** Several archives, saved together: one folder asked for (the app), or a download each (a browser). */
async function exportSinksDone(sinks, mimeType, startedReading = inBook) {
  const closed = [];
  for (const sink of sinks) closed.push({ name: sink.name, made: await sink.close() });
  const bridge = window.GrimoireNative;
  await untilNotReading(startedReading);
  if (bridge?.finishExportSet) {
    bridge.finishExportSet(JSON.stringify(closed.map((each) => each.made)), mimeType);
    return;
  }
  for (const each of closed) {
    const url = URL.createObjectURL(each.made);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = each.name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
}

/**
 * Where an archive being written goes: a file on the native side, in pieces
 * of a few megabytes, or -- in an ordinary browser with no native side -- a
 * download made of the same pieces.
 */
function exportSink(name) {
  const startedReading = inBook;
  const bridge = window.GrimoireNative;
  const native = !!bridge?.beginExport;
  const handle = native ? bridge.beginExport(name) : null;
  if (native && !handle) throw new Error('There was nowhere to write the file');

  const held = [];              // bytes, or Blobs that already exist (a book's pictures, a file)
  let heldBytes = 0;
  const kept = [];             // the browser's download, which has to be whole

  /* Sent across in pieces of a few megabytes, as bytes -- one buffer, filled
   * and sent and filled again. No Blob is made of what goes through here:
   * a Blob's memory is out of the script engine's sight, so it was let go of
   * only whenever the engine happened to tidy up, and over gigabytes of an
   * export it piled up until the app was closed for it. Bytes it sees, and
   * frees as it goes. */
  let chunk = null;
  let fill = 0;
  const failed = () => {
    const error = new Error('The file could not be written — the phone may be out of space');
    error.writeFailed = true;
    return error;
  };
  const send = async () => {
    if (!fill) return;
    if (!(await sendPiece(bridge, handle, chunk.subarray(0, fill)))) throw failed();
    fill = 0;
    // A breath, so the progress bar paints and the app answers taps.
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const put = async (bytes) => {
    chunk ||= new Uint8Array(EXPORT_CHUNK);
    for (let at = 0; at < bytes.length;) {
      const n = Math.min(chunk.length - fill, bytes.length - at);
      chunk.set(bytes.subarray(at, at + n), fill);
      fill += n;
      at += n;
      if (fill === chunk.length) await send();
    }
  };
  const flush = async () => {
    if (!heldBytes) return;
    const items = held.splice(0);
    heldBytes = 0;
    if (!native) { kept.push(...items); return; }
    for (const item of items) {
      if (item instanceof Uint8Array) { await put(item); continue; }
      for (let at = 0; at < item.size; at += EXPORT_CHUNK) {
        await put(new Uint8Array(await blobs.readArrayBuffer(item.slice(at, Math.min(item.size, at + EXPORT_CHUNK)))));
      }
    }
    await send();
  };

  return {
    /** Bytes, a Blob, or a book made in parts (epub.buildEpub with parts: each part in turn). */
    async write(piece) {
      for (const part of piece?.parts || [piece]) {
        held.push(part);
        heldBytes += part.size ?? part.length;
      }
      if (heldBytes >= EXPORT_CHUNK) await flush();
    },
    /** Not wanted after all: what was written so far let go of. */
    discard() {
      held.length = 0;
      heldBytes = 0;
      kept.length = 0;
      fill = 0;
      chunk = null;
      if (native) { try { bridge.discardExport?.(handle); } catch { /* gone already */ } }
    },
    /** Written, and its name to save it under -- for saving with others (exportSinksDone). */
    async close() {
      await flush();
      chunk = null;
      return native ? handle : new Blob(kept, { type: 'application/zip' });
    },
    name,
    async done(mimeType, share = false) {
      await flush();
      chunk = null;
      // Android's save screen, not over a page being read.
      await untilNotReading(startedReading);
      if (native) { bridge.finishExport(handle, mimeType, share); return; }
      const url = URL.createObjectURL(new Blob(kept, { type: mimeType }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    },
  };
}

/* Remembered between exports, not between sessions.
 *
 * Writing out a series is one book after another at the same size; having to
 * choose again each time is the kind of small friction that makes people stop
 * at volume three. It resets on launch because full size is what an export
 * should mean when nobody has said otherwise. */
let exportSize = 'full';

/** Ask what the book should be called before writing it out. */
function askAboutExport(book) {
  el('export-title').value = library.displayTitle(book);
  el('export-author').value = book.author || '';
  el('export-file').value = `${epub.safeName(library.displayTitle(book))}.epub`;

  // A title typed here is what the book will be called; the file name follows
  // along unless it has been changed by hand.
  let fileTouched = false;
  el('export-file').oninput = () => { fileTouched = true; };
  el('export-title').oninput = () => {
    if (!fileTouched) el('export-file').value = `${epub.safeName(el('export-title').value)}.epub`;
  };

  /* How big the pictures come out.
   *
   * Full size is the default and stays the default: a smaller copy is a
   * choice somebody makes for a reason -- sending it, keeping thirty volumes
   * -- and quietly shrinking an export would be throwing away detail nobody
   * asked to lose. */
  const row = el('export-size');
  row.innerHTML = '';
  for (const [key, size] of Object.entries(shrink.SIZES)) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.innerHTML = `<b>${escapeText(size.label)}</b>`;
    chip.title = size.note;
    chip.setAttribute('aria-pressed', String(exportSize === key));
    chip.onclick = () => { exportSize = key; askAboutExport(book); };
    row.appendChild(chip);
  }

  const which = shrink.SIZES[exportSize] || shrink.SIZES.full;
  const note = document.createElement('span');
  note.className = 'muted';
  note.style.cssText = 'font-size:11px;align-self:center;margin-left:4px';
  note.textContent = which.note;
  row.appendChild(note);

  const go = (share) => () => {
    el('export-sheet').hidden = true;
    exportBook(book, {
      share,
      title: el('export-title').value.trim() || book.title,
      author: el('export-author').value.trim() || null,
      filename: el('export-file').value.trim(),
      size: exportSize,
    });
  };
  el('export-save').onclick = go(false);
  el('export-send').onclick = go(true);
  el('export-sheet').hidden = false;
}

async function exportBook(book, { share = false, title, author, filename, size } = {}) {
  const finish = progress.start(`Writing ${book.title}`);
  const named = `“${library.displayTitle(book)}”`;
  try {
    /* Each step told to Android as it goes (working): one book that closes
     * the app is then found to the picture or chapter it was on. */
    const { blob, name, saved } = await epub.buildEpub(book.id, {
      title,
      author,
      size,
      onProgress: (fraction, message) => finish.say(message, fraction * 0.9),
      onStep: (what) => working(`writing out ${named} on its own: ${what}`),
    });
    working(`writing out ${named} on its own: saving it`);
    const saveAs = filename && /\.epub$/i.test(filename) ? filename : name;
    await writeOut(blob, saveAs, 'application/epub+zip', {
      share,
      onProgress: (fraction) => finish.say(null, 0.9 + fraction * 0.1),
    });

    /* What it came out as, when it is not what the book is.
     *
     * A smaller copy is the one export whose result is not obvious from the
     * file name, and the saving is the whole reason it was asked for. */
    const smaller = size && size !== 'full'
      ? ` · ${shrink.describeSize(size)}${saved ? `, ${shrink.describeSaving(saved)} smaller` : ''}`
      : '';
    if (share) toast(`${saveAs} ready to send${smaller}`, 5000, { kind: 'done' });
    else if (smaller) toast(`${saveAs} written${smaller}`, 5000, { kind: 'done' });
  } catch (error) {
    finish.fail();
    toast(error.message || 'That book could not be written out', 6000, { kind: 'failed' });
  } finally {
    working(null);
    finish();
  }
}

async function openMergeSheet() {
  const books = await selectedBooks();
  if (books.length < 2) return toast('Pick two or more books to join');

  const ordered = [...books].sort((a, b) => library.naturalOrder(a.title, b.title));

  const list = el('merge-list');
  list.innerHTML = '';
  ordered.forEach((book, at) => {
    const row = document.createElement('div');
    row.className = 'list-row';
    row.style.pointerEvents = 'none';
    row.innerHTML = `<span class="body"><b>${at + 1}. ${escapeText(library.displayTitle(book))}</b></span>`;
    list.appendChild(row);
  });

  // A sensible name, from what the volumes have in common.
  el('merge-title').value = commonTitle(ordered.map((b) => b.title)) || ordered[0].title;

  el('merge-go').onclick = async () => {
    el('merge-sheet').hidden = true;
    const finish = progress.start('Joining');
    try {
      const made = await library.mergeBooks(ordered.map((b) => b.id), {
        title: el('merge-title').value.trim() || ordered[0].title,
        onProgress: finish.step,
      });
      clearSelection();
      await refreshShelf();
      toast(`Joined into “${made.title}” — ${made.chapters} chapters`, 6000, { kind: 'done' });
    } catch (error) {
      finish.fail();
      toast(error.message || 'Those books could not be joined', 6000, { kind: 'failed' });
    } finally {
      finish();
    }
  };

  el('merge-sheet').hidden = false;
}

/**
 * What a set of titles have in common, as a name for the whole.
 *
 * "Witch City Vol. 1" and "Witch City Vol. 2" should suggest "Witch City"
 * rather than the first one's full name.
 */
function commonTitle(titles) {
  if (!titles.length) return null;
  const words = titles.map((t) => String(t).split(/\s+/));
  const shared = [];
  for (let i = 0; i < words[0].length; i++) {
    const word = words[0][i];
    if (!words.every((w) => w[i] === word)) break;
    shared.push(word);
  }
  // Trailing "Vol." or "Volume" belongs to the part that differs.
  while (shared.length && /^(vol\.?|volume|part|book|#|-|—)$/i.test(shared[shared.length - 1])) {
    shared.pop();
  }
  return shared.join(' ').trim() || null;
}

/**
 * What can be done to a whole folder.
 *
 * Two of these are ordinary and one is not, so they are not presented as
 * three equal choices: deleting says how many books it will destroy, and asks
 * again before it does.
 */
/* The pictures books keep, made no bigger than this phone shows them
 * (shrink.keepSmaller). It changes the books for good, so it says what it
 * does and leaves alone, and each size asks twice. Shown in the folder sheet,
 * whether asked from a folder or for the books selected. */
function askKeepSmaller(books, label) {
  const ids = books.filter((b) => !b.importing && !b.transient).map((b) => b.id);
  if (!ids.length) { toast('No book there to make smaller'); return; }
  const sheet = el('folder-actions');
  el('folder-actions-name').textContent = `Keep pictures smaller · ${label}`;
  const list = el('folder-actions-list');
  list.innerHTML = '';
  const note = document.createElement('p');
  note.className = 'muted keep-small-note';
  note.textContent = 'Sized as an export at the same size is. '
    + 'Pictures bigger than that are made smaller for good: the originals are not kept, and exports carry the smaller ones '
    + '(an export at that size or larger then copies them as they are, never made worse twice). '
    + 'Long strips are never cut or squeezed: only their width is limited, their length scaled with it. '
    + 'Each picture must come out at least a tenth smaller, or it is left. Left as they are too: pictures already small enough, '
    + 'animations, see-through pictures, blacked-out ones and photos marked to be turned.';
  list.appendChild(note);
  for (const [key, size] of Object.entries(shrink.KEEP_SIZES)) {
    const button = document.createElement('button');
    const paint = (armed) => {
      button.innerHTML = armed
        ? `<span>Sure? ${escapeText(size.label)}, for good</span><span>Tap again</span>`
        : `<span>${escapeText(size.label)}</span><span>${escapeText(size.note)}</span>`;
    };
    paint(false);
    let armed = 0;
    button.onclick = () => {
      if (Date.now() - armed > 4000) {
        armed = Date.now();
        paint(true);
        setTimeout(() => { if (Date.now() - armed >= 4000) paint(false); }, 4100);
        return;
      }
      sheet.hidden = true;
      keepSmaller(ids, key, label);
    };
    list.appendChild(button);
  }
  sheet.hidden = false;
}

async function keepSmaller(ids, size, label) {
  const finish = progress.start(`Keeping pictures smaller: ${label}`);
  let stopped = false;
  finish.controls({ cancel: () => { stopped = true; } });
  try {
    const done = await shrink.keepSmaller(ids, {
      size,
      shouldStop: () => stopped,
      onProgress: ({ book, books, title, picture, pictures, saved }) => finish.say(
        `${title} · picture ${picture} of ${pictures}${saved ? ` · ${shrink.describeSaving(saved)} saved` : ''}`,
        (book + picture / Math.max(1, pictures)) / Math.max(1, books)),
    });
    const s = (n) => (n === 1 ? '' : 's');
    toast(done.pictures
      ? `${done.pictures} picture${s(done.pictures)} in ${done.books} book${s(done.books)} kept smaller · ${shrink.describeSaving(done.saved)} saved${done.stopped ? ' · stopped' : ''}`
      : `${done.stopped ? 'Stopped. ' : ''}Nothing made smaller: ${done.looked ? 'every picture already fits this screen, or is one left alone' : 'no pictures there'}`,
    6000, { kind: 'done' });
  } catch (error) {
    finish.fail();
    toast(`Pictures not made smaller: ${error.message || error}`, 6000, { kind: 'failed' });
  } finally {
    finish();
  }
}

async function openFolderActions(folder, label, count) {
  const sheet = el('folder-actions');
  el('folder-actions-name').textContent = `${label} · ${count} book${count === 1 ? '' : 's'}`;

  const list = el('folder-actions-list');
  list.innerHTML = '';

  const choice = (text, note, run) => {
    const button = document.createElement('button');
    button.innerHTML = `<span>${escapeText(text)}</span><span>${escapeText(note || '')}</span>`;
    button.onclick = run;
    list.appendChild(button);
    return button;
  };

  choice('Open it', 'Filter the shelf to this folder', () => {
    sheet.hidden = true;
    openFolder(folder);
  });

  choice('Take the books out', 'They stay in the library, unfiled', async () => {
    sheet.hidden = true;
    const books = (await store.all('books')).filter((b) => (b.folder || '') === folder);
    for (const book of books) {
      delete book.folder;
      await store.put('books', book);
    }
    // The folder is gone; a later one of the same name starts on the shelf.
    if (by === folder) await library.setFolderHidden(folder, false);
    if (activeFolder === folder) await openFolder(null);
    await refreshShelf();
    await panels.openFolders(openFolder);
    toast(`${books.length} book${books.length === 1 ? '' : 's'} taken out of “${label}”`);
  });

  /* Off the shelf, or back on it. A folder inside a hidden one is hidden by
   * that one, so the choice offered is the one that would change anything. */
  const hidden = library.hiddenFolderList(await store.settings());
  const by = library.hiddenBy(folder, hidden);
  if (folder) {
    const target = by || folder;
    const showing = !by;
    choice(
      showing ? 'Hide from the shelf' : by === folder ? 'Show on the shelf' : `Show “${by}” on the shelf`,
      showing ? 'Its books are only found here, under Folders'
        : by === folder ? 'Its books go back on the shelf'
        : `Hidden because it is inside “${by}”`,
      async () => {
        sheet.hidden = true;
        await library.setFolderHidden(target, showing);
        await refreshShelf();
        await panels.openFolders(openFolder);
        toast(showing ? `“${label}” is off the shelf. Open it from Folders.` : `“${target}” is back on the shelf`);
      });
  }

  choice('Keep its pictures smaller', 'Sized for this phone, for good — asked first', async () => {
    askKeepSmaller(await library.booksInFolder(folder), `“${label}”`);
  });

  choice('Blur every cover', 'Hide what is on them, on this shelf only', async () => {
    sheet.hidden = true;
    const books = await library.booksInFolder(folder);
    const changed = await library.blurCovers(books.map((b) => b.id), true);
    await refreshShelf();
    toast(`${changed} cover${changed === 1 ? '' : 's'} blurred in “${label}”`);
  });

  choice('Show every cover', 'Undo it for this folder', async () => {
    sheet.hidden = true;
    const books = await library.booksInFolder(folder);
    const changed = await library.blurCovers(books.map((b) => b.id), false);
    await refreshShelf();
    toast(`${changed} cover${changed === 1 ? '' : 's'} showing again`);
  });

  const remove = choice(`Delete all ${count}`, 'The books themselves, permanently', async () => {
    // Asked twice, because there is no undo and a folder can hold a lot.
    remove.innerHTML = `<span>Really delete ${count} book${count === 1 ? '' : 's'}?</span>`
      + '<span>Tap again</span>';
    remove.onclick = async () => {
      sheet.hidden = true;
      const books = (await store.all('books')).filter((b) => (b.folder || '') === folder);

      const finish = progress.start(`Deleting ${label}`);
      try {
        for (const [at, book] of books.entries()) {
          await library.binBooks([book.id]);
          finish.say(null, (at + 1) / books.length, `${at + 1} of ${books.length}`);
        }
      } finally {
        finish();
      }

      if (by === folder) await library.setFolderHidden(folder, false);
      if (activeFolder === folder) await openFolder(null);
      await refreshShelf();
      await panels.openFolders(openFolder);
      toast(`${books.length} book${books.length === 1 ? '' : 's'} deleted`, 4000, { kind: 'done' });
    };
  });
  remove.classList.add('danger');

  sheet.hidden = false;
}

/** A book filed into a hidden folder disappears from the shelf; say where. */
/**
 * Where the copy already here is, when a file picked again is skipped for it.
 *
 * "Already on your shelf" about a book nobody could see on the shelf, nor
 * find by searching, read as the app being wrong: the copy was in a folder
 * hidden from the shelf (found only by two in five of its title, which may not be
 * the file's name), or off the shelf while a download carries it on. So it
 * is named, by the title it has here, and where it is said.
 */
async function whereAlready(ids) {
  if (!ids?.length) return '';
  const book = await store.get('books', ids[0]);
  if (!book) return '';
  const hidden = library.hiddenFolderList(await store.settings());
  const hiddenIn = library.offShelf(book, hidden) ? library.hiddenBy(book.folder || '', hidden) : null;
  const carried = (await store.all('books')).some((other) => library.isDownloading(other)
    && (other.builtFrom || []).some((part) => part.bookId === book.id));
  const where = book.inVault ? ' — in the Vault'
    : hiddenIn ? ` — in “${hiddenIn}”, a folder hidden from the shelf: open it from Folders, or search most of this title`
      : carried ? ' — off the shelf while a download carries it on'
        : book.folder ? ` — in “${book.folder}”` : '';
  return ` · ${ids.length > 1 ? 'the first: ' : ''}“${library.displayTitle(book)}”${where}`;
}

async function hiddenNote(books, said) {
  if (activeFolder != null) return said;
  const hidden = library.hiddenFolderList(await store.settings());
  const fresh = await Promise.all(books.map((b) => store.get('books', b.id)));
  const off = fresh.filter((b) => b && library.offShelf(b, hidden));
  if (!off.length) return said;
  const where = library.hiddenBy(off[0].folder, hidden);
  return `${said}. ${off.length === 1 ? 'It is' : `${off.length} are`} in “${where}”, hidden from the shelf`;
}

/**
 * Set a status by hand, once.
 *
 * It holds until the book is next read, and then the reading takes over
 * (store.markRead). So the dates are made to agree with it: what the reading
 * says afterwards carries on from what was set -- a book marked finished
 * stays finished when it is next opened, instead of the mark simply being
 * forgotten.
 */
function setStatusOn(book, status) {
  if (status === null) delete book.status;
  else book.status = status;
  // Set by hand now, whatever put it there before.
  delete book.heldAt;
  delete book.heldAutomatically;
  if (status === 'finished') { book.finishedAt = book.finishedAt || Date.now(); book.percent = 1; }
  if (status === 'reading' || status === 'unread') book.finishedAt = null;
  if (status === 'unread') book.percent = 0;
  // Read on from here, even in the book already open, and the reading says.
  reader.noteStatusSet(book.id);
}

async function applyStatus(books, status, { quiet = false } = {}) {
  for (const book of books) {
    setStatusOn(book, status);
    await store.put('books', book);
  }
  if (quiet) return;
  clearSelection();
  toast(status === null
    ? `${books.length} book${books.length === 1 ? '' : 's'} back to automatic`
    : `${books.length} marked ${library.STATUS_LABELS[status].toLowerCase()}`);
}

/* ── import ───────────────────────────────────────────────────────────── */

function pickFiles() {
  // The shell turns this into the system document picker, multi-select.
  el('file-input').click();
}

/* ── a bar for every operation ───────────────────────────────────────────
 *
 * There is one panel and there was never one operation. Importing, building,
 * dividing, exporting, deleting a folder and writing a backup all use it.
 * The first version hid it when any of them finished, taking the bar away
 * from the others; the second counted them, but could only show one, so two
 * builds at once read as "2 things at once" with no bar at all -- no way to
 * tell which was nearly done and which had stalled.
 *
 * So each operation gets a row of its own: its name, how far along, and a
 * bar. The panel is up while any row is. A finished row stays for a moment
 * marked done, rather than vanishing mid-glance, so you see it complete.
 */
export const progress = (() => {
  const jobs = [];
  let counter = 0;

  const panel = () => el('import-progress');
  const list = () => el('jobs');

  /* Small, it sits on the tab bar itself: placed by where the bar's top
   * really is, not by the height it was meant to have -- a bar a few pixels
   * taller or shorter on a phone (its labels, its system inset) left a gap,
   * or an overlap, between the two. Again whenever the bar's size changes. */
  /* Seated on the tab bar by the bar's own height, not by where the bar was
   * measured to be: both are held to the foot of the screen, so the strip is
   * on the bar whatever the screen does -- the keyboard up, the phone's own
   * bars, a screen changed. Worked out from the window's height at one
   * moment, it was left where the bar had been: over it, or in the air. The
   * bar hidden (books being picked, a book open), it is at the foot. On a
   * book's page it is a pill at the top instead (app.css, body.on-page). */
  function seat() {
    const bar = el('tabbar');
    /* Its height as drawn, to the fraction of a pixel (offsetHeight rounds to a
     * whole one, and on a phone whose pixels are 2.625 to the CSS pixel that
     * left a sliver of the shelf showing between the two), and a pixel less:
     * the strip laps over the bar's top edge rather than stopping short of it. */
    const shown = bar && !bar.hidden && bar.getClientRects().length;
    const height = shown ? Math.max(0, bar.getBoundingClientRect().height - 1) : 0;
    /* Set only when it has changed: a property on the page's root, set again, has the
     * whole page worked out again -- once a second for each download, which took away
     * the system's Paste bubble from under the finger (sometimes, while downloading). */
    const value = shown ? `${height.toFixed(2)}px` : '0px';
    if (value !== seatedAt) {
      seatedAt = value;
      document.documentElement.style.setProperty('--tabbar-real', value);
    }
    // An older build's own placement, gone.
    const host = panel();
    if (host && host.style.bottom) host.style.bottom = '';
  }
  let seatedAt = '';
  let seated = false;
  function watchSeat() {
    if (seated) return;
    seated = true;
    window.addEventListener('resize', seat);
    // However the page comes to close -- everything finished, Back -- its scene stops with it.
    const host = panel();
    if (host && typeof MutationObserver === 'function') new MutationObserver(syncScene).observe(host, { attributes: true, attributeFilter: ['class', 'hidden'] });
    const bar = el('tabbar');
    if (!bar) return;
    // Its height as it changes, and its showing and hiding -- each said the moment it happens.
    if (typeof ResizeObserver === 'function') new ResizeObserver(seat).observe(bar);
    if (typeof MutationObserver === 'function') new MutationObserver(seat).observe(bar, { attributes: true, attributeFilter: ['hidden', 'class', 'style'] });
  }

  /** Open: the page of every row. Small (as each starts): the strip. */
  const isOpen = () => !!panel()?.classList.contains('open');
  /* Made small, the page is gone from under the finger -- and a second tap
   * that was waiting (an export busy writing a book can keep the app from
   * answering for a moment, so the first tap seems to do nothing) landed on
   * what had been under it: on the shelf, Import files, opening the phone's
   * file picker. Taps just after are let go of, not passed on. */
  const SETTLE_MS = 500;
  let quietUntil = 0;
  let guarded = false;
  function guardTaps() {
    quietUntil = Date.now() + SETTLE_MS;
    if (guarded) return;
    guarded = true;
    const swallow = (event) => {
      if (Date.now() >= quietUntil) return;
      // The strip itself still opens it again.
      if (event.target?.closest?.('#jobs-strip')) return;
      event.preventDefault();
      event.stopPropagation();
    };
    document.addEventListener('click', swallow, true);
  }
  function setOpen(open) {
    const host = panel();
    if (!host) return;
    if (!open && host.classList.contains('open')) guardTaps();
    host.classList.toggle('open', open);
    paint();
    syncScene();
  }
  /* The opening scene, faint, under the books' progress -- playing only while
   * the page is open and shown; stopped the moment it is not. */
  let scene = null;
  let sceneFaint = true;
  /* How strongly it shows, 0 to 100, as the person set it (22 until they do).
   * At 0 it does not play at all; faint, it draws every other frame, which
   * cannot be seen at that strength; stronger, every frame. */
  let sceneOpacity = 22;
  function syncScene() {
    const host = panel();
    const showing = !!host && !host.hidden && host.classList.contains('open') && sceneOpacity > 0;
    const faint = sceneOpacity < 40;
    if (scene && (!showing || faint !== sceneFaint)) { scene.stop(); scene = null; }
    if (showing && !scene) { sceneFaint = faint; scene = playScene(el('jobs-scene'), { faint, letters: libraryLetters('') }); }
  }
  function showSceneOpacity(n) {
    sceneOpacity = Math.max(0, Math.min(100, Math.round(n)));
    document.documentElement.style.setProperty('--jobs-scene-opacity', String(sceneOpacity / 100));
    const range = el('jobs-scene-opacity'), shown = el('jobs-scene-shown');
    if (range) { range.value = String(sceneOpacity); range.style.setProperty('--filled', `${sceneOpacity}%`); }
    if (shown) shown.textContent = sceneOpacity ? `${sceneOpacity}%` : 'Off';
    syncScene();
  }
  let sceneWired = false;
  function wireScene() {
    if (sceneWired) return;
    sceneWired = true;
    store.settings().then((settings) => {
      if (Number.isFinite(settings.queueSceneOpacity)) showSceneOpacity(settings.queueSceneOpacity);
    }).catch(() => {});
    const button = el('jobs-scene-btn'), row = el('jobs-scene-row'), range = el('jobs-scene-opacity');
    if (button && row) button.onclick = () => {
      row.hidden = !row.hidden;
      button.setAttribute('aria-expanded', String(!row.hidden));
    };
    if (range) {
      // Seen as it moves; kept once let go.
      range.oninput = () => showSceneOpacity(Number(range.value));
      range.onchange = () => { showSceneOpacity(Number(range.value)); store.saveSettings({ queueSceneOpacity: sceneOpacity }).catch(() => {}); };
    }
  }

  /* While a field is being typed in, the strip is left as it is -- caught up the
   * moment the field is left: anything moving on the page puts away the system's
   * Paste bubble and selection handles, and with downloads running the strip
   * moved every second. Its words and bar are changed only when they change. */
  let paintHeld = false;
  let paintTimer = null;
  function paintSoon() {
    if (paintTimer) return;
    paintTimer = setTimeout(() => { paintTimer = null; paint(); }, 250);
  }
  function paint() {
    const host = panel();
    if (!host) return;
    if (typingField(document.activeElement) && jobs.length) {
      if (!paintHeld) {
        paintHeld = true;
        document.addEventListener('focusout', () => {
          paintHeld = false;
          setTimeout(paint, 0);
        }, { once: true });
      }
      return;
    }
    const live = jobs.filter((job) => !job.ended);
    host.hidden = jobs.length === 0;
    if (!jobs.length) host.classList.remove('open');
    seat();
    // The screens make room for the strip while it is up (see --strip-h).
    document.body.classList.toggle('jobs-up', jobs.length > 0);

    // Small: what is running, in a line -- the one's own words, or how many and how far.
    const summary = el('jobs-summary');
    const average = live.length ? live.reduce((sum, job) => sum + (job.fraction || 0), 0) / live.length : 1;
    if (summary) {
      const said = live.length > 1
        ? `${live.length} running · ${Math.round(average * 100)}% on average · tap to see each`
        : live.length === 1
          ? `${live[0].label}${live[0].count ? ` · ${live[0].count}` : ` · ${Math.round((live[0].fraction || 0) * 100)}%`}`
          : 'Done';
      if (summary.textContent !== said) summary.textContent = said;
    }
    const fill = el('jobs-strip-fill');
    const width = `${Math.round(average * 100)}%`;
    if (fill && fill.style.width !== width) fill.style.width = width;
    const title = el('jobs-title');
    const named = live.length ? `Running · ${live.length}` : 'Done';
    if (title && title.textContent !== named) title.textContent = named;
  }

  function makeRow(label) {
    const row = document.createElement('div');
    row.className = 'job';
    row.innerHTML = '<div class="import-line"><span class="job-label"></span>'
      + '<span class="muted job-count"></span></div>'
      + '<span class="bar"><span class="bar-fill" style="width:0%"></span></span>'
      + '<div class="job-activity" hidden><span class="job-tag"></span><span class="job-now"></span></div>';
    row.querySelector('.job-label').textContent = label || 'Working';
    list()?.appendChild(row);
    return row;
  }

  /* Who wants to know when an operation starts, or the last one ends (the
   * stats page, which waits for them): told the number still running. */
  const listeners = new Set();
  const told = () => {
    const running = jobs.filter((job) => !job.ended).length;
    for (const listener of listeners) {
      try { listener(running); } catch { /* one listener's trouble is its own */ }
    }
  };

  function start(label) {
    watchSeat();
    wireScene();
    // Opening and making small are the panel's, not any one job's: wired once.
    const minimise = el('import-minimise');
    if (minimise && !minimise.onclick) minimise.onclick = () => setOpen(false);
    const strip = el('jobs-strip');
    if (strip && !strip.onclick) strip.onclick = () => setOpen(true);

    const job = { id: ++counter, label: label || 'Working', fraction: 0, ended: false };
    job.row = makeRow(job.label);
    jobs.push(job);
    paint();
    told();

    /** What this operation is doing now. Each row says only its own. */
    const say = (message, fraction, count, force = false) => {
      if (job.ended) return;
      // Asked to pause or stop: said so, until it has -- not talked over by the chapter it is finishing.
      if (message && job.asked && !force) message = null;
      /* Changed only where it changed, and the strip and its title redrawn at
       * most a few times a second (paintSoon): an export says how far it has
       * got after every chapter, thousands a book, and each redraw had the
       * screen laid out again -- a core kept busy for nothing to be seen. */
      if (message && message !== job.label) {
        job.label = message;
        job.row.querySelector('.job-label').textContent = message;
      }
      if (fraction != null && Number.isFinite(fraction)) {
        job.fraction = Math.max(0, Math.min(1, fraction));
        const width = `${Math.round(job.fraction * 100)}%`;
        if (width !== job.width) { job.width = width; job.row.querySelector('.bar-fill').style.width = width; }
      }
      if (count != null && count !== job.count) {
        job.count = count;
        job.row.querySelector('.job-count').textContent = count;
      }
      paintSoon();
    };

    /**
     * End it. Callable once; the closure is the only way to end a row, so a
     * count cannot drift and one operation cannot take down another's bar.
     *
     * @param failed  marks the row as having failed rather than finished.
     */
    /**
     * What it is doing right now, on a line of its own under the bar -- not
     * mixed into how far it has got. { kind: 'wait' | 'read' | 'retry' |
     * 'failed', name, until, attempt, of, reason }, or null for nothing.
     */
    const activity = (now) => {
      if (job.ended) return;
      clearInterval(job.ticker);
      const line = job.row.querySelector('.job-activity');
      if (!now) { line.hidden = true; return; }
      const tag = line.querySelector('.job-tag');
      const what = line.querySelector('.job-now');
      line.className = `job-activity ${now.kind}`;
      const name = now.name || 'the next page';
      const paint = () => {
        if (now.kind === 'wait') {
          const left = Math.max(0, Math.ceil((now.until - Date.now()) / 1000));
          tag.textContent = 'Waiting';
          // After the delay's own words: where the last chapter read by OCR spent its time (web.js, ocrNote).
          what.textContent = `${left} s left ${now.why ? `· ${now.why}` : 'of your delay'}, then ${name}${now.after || ''}`;
        } else if (now.kind === 'retry') {
          tag.textContent = `Try ${now.attempt} of ${now.of}`;
          what.textContent = `${name}${took()}${now.reason ? ` · last time: ${now.reason}` : ''}`;
        } else if (now.kind === 'network') {
          // Wi-Fi checked, mobile data taken, Wi-Fi back (web.js, tryMobileData).
          tag.textContent = now.on === 'mobile' ? 'Mobile data' : now.on === 'wifi' ? 'Wi-Fi' : 'Network';
          what.textContent = now.text || '';
        } else if (now.kind === 'failed') {
          tag.textContent = 'Failed';
          what.textContent = `${name} · ${now.reason || 'it did not come'} — trying again`;
        } else {
          tag.textContent = 'Reading';
          what.textContent = `${name}${took()}`;
        }
      };
      // How long this read has taken so far: what "reading takes long" is.
      const took = () => (now.since ? ` · ${Math.max(0, Math.round((Date.now() - now.since) / 1000))} s` : '');
      paint();
      if (now.kind === 'wait' || now.since) job.ticker = setInterval(paint, 1000);
      line.hidden = false;
    };

    const end = (failed = false) => {
      if (job.ended) return;
      clearInterval(job.ticker);
      job.ended = true;
      told();
      job.row.classList.add(failed ? 'failed' : 'done');
      if (!failed) job.row.querySelector('.bar-fill').style.width = '100%';
      paint();
      // Left up briefly, marked, so a finish is seen rather than inferred
      // from a row that has gone.
      setTimeout(() => {
        const at = jobs.indexOf(job);
        if (at !== -1) jobs.splice(at, 1);
        job.row.remove();
        paint();
      }, failed ? 2400 : 900);
    };

    /**
     * Pause and Stop on the row, for an operation that can do them: { pause,
     * cancel }, each called once when tapped. Made once, when the operation
     * says it can -- never redrawn while it runs, so nothing is being made
     * again every second, and no button is swapped out from under a finger.
     * A tap only asks: the operation stops at its next safe point (after the
     * chapter or book under way), which costs nothing to wait for. Stop asks
     * twice -- a slip of the thumb on a long download is hours.
     */
    const controls = ({ pause, cancel } = {}) => {
      if (job.ended) return;
      const line = job.row.querySelector('.import-line');
      let box = line.querySelector('.job-controls');
      if (!box) {
        box = document.createElement('span');
        box.className = 'job-controls';
        line.appendChild(box);
      }
      box.replaceChildren();
      const button = (kind, words, path) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `job-btn job-${kind}`;
        b.title = words;
        b.setAttribute('aria-label', words);
        b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
        box.appendChild(b);
        return b;
      };
      const asked = (kind, words) => {
        job.row.classList.add('stopping');
        for (const b of box.querySelectorAll('button')) b.disabled = true;
        job.asked = kind;
        say(words, null, null, true);
      };
      if (pause) {
        const b = button('pause', 'Pause', 'M8 5v14M16 5v14');
        b.onclick = (event) => {
          event.stopPropagation();
          if (b.disabled || job.ended) return;
          asked('pause', 'Pausing — after the part under way, which is kept…');
          try { pause(); } catch (error) { console.warn('pause', error); }
        };
      }
      if (cancel) {
        const b = button('cancel', 'Stop', 'M6 6l12 12M18 6L6 18');
        let armed = 0;
        b.onclick = (event) => {
          event.stopPropagation();
          if (b.disabled || job.ended) return;
          if (Date.now() - armed > 3000) {
            armed = Date.now();
            b.classList.add('armed');
            b.title = 'Tap again to stop';
            b.setAttribute('aria-label', 'Tap again to stop');
            setTimeout(() => { if (!b.disabled) { b.classList.remove('armed'); b.title = 'Stop'; b.setAttribute('aria-label', 'Stop'); } }, 3000);
            return;
          }
          asked('cancel', 'Stopping…');
          try { cancel(); } catch (error) { console.warn('stop', error); }
        };
      }
    };

    // Called as a function, as every caller already does; and with say and
    // step on it for routing progress to this row and no other.
    const handle = () => end(false);
    handle.controls = controls;
    handle.say = say;
    handle.activity = activity;
    handle.step = (message, fraction) => say(message, fraction);
    handle.fail = () => end(true);
    handle.end = end;
    return handle;
  }

  /** The newest live row, for anything that reports without a handle. */
  const newest = () => [...jobs].reverse().find((job) => !job.ended);

  return {
    start,
    seat,
    /** Back makes the open page small, before leaving anything. */
    close() {
      if (!isOpen()) return false;
      setOpen(false);
      return true;
    },
    get running() { return jobs.filter((job) => !job.ended).length; },
    /** Told the number running whenever one starts or ends; returns a way to stop. */
    listen(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /* Kept for callers outside an operation: they speak for the newest
     * row, which is the one they started. */
    say: (message, fraction, count) => {
      const job = newest();
      if (!job) return;
      if (message) job.row.querySelector('.job-label').textContent = message;
      if (fraction != null) job.row.querySelector('.bar-fill').style.width = `${Math.round(fraction * 100)}%`;
      if (count != null) job.row.querySelector('.job-count').textContent = count;
    },
  };
})();

/* ── a file the page is not allowed to read ──────────────────────────────
 *
 * "The requested file could not be read, typically due to permission problems
 * that have occurred after a reference to a file was acquired." That sentence
 * is Chromium's, and on Android it means one specific thing: the renderer was
 * refused the file descriptor behind the content:// URI the picker handed
 * over. It is a separate sandboxed process, and whether it inherits a usable
 * descriptor depends on the provider the file came from -- a download that is
 * still a placeholder, a provider that grants to the activity and not to the
 * renderer, a file picked through Recents whose grant has already lapsed.
 *
 * The app's own process can almost always still read it, because the grant is
 * held by the activity. So the file is read there instead and served back
 * over this origin, which is an ordinary fetch with no provider in the way.
 *
 * Checked before importing rather than after it fails. A one-byte read proves
 * the descriptor is usable, costs nothing, and means a book is either
 * importable or rescued before any work is done on it -- rather than failing
 * part-way through a two-hundred-chapter archive.
 */

const staging = new Map();
let stageCounter = 0;

/** Called from Java when a rescued file has been staged. Not a reader API. */
function settleFile(id, ok, payload) {
  const entry = staging.get(id);
  if (!entry) return;
  staging.delete(id);
  clearTimeout(entry.timer);
  if (ok) entry.resolve(payload);
  else entry.reject(new Error(payload || 'That file could not be read'));
}

const canStage = () => typeof window.GrimoireNative?.stageForRead === 'function';

function stageForRead(file) {
  return new Promise((resolve, reject) => {
    const id = `s${++stageCounter}`;
    // A copy that never answers would hang the import for good. Generous,
    // because the file being rescued may be a very large archive.
    const timer = setTimeout(() => {
      staging.delete(id);
      reject(new Error('That file took too long to read'));
    }, 180000);
    staging.set(id, { resolve, reject, timer });
    try {
      window.GrimoireNative.stageForRead(id, file.name, file.size || 0);
    } catch (error) {
      staging.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
}

/**
 * A copy of a file the page was refused, read by the shell instead.
 *
 * Handed to the importer and used only when a read actually fails. This
 * used to be a check of every file before the import began: one read per
 * file, in turn, before the first book was started -- which for a few
 * hundred files picked from a slow provider was a long wait spent proving
 * that files were readable when nearly all of them were.
 */
const refused = new Map();

async function rescueFile(file, job = null) {
  if (!canStage()) {
    refused.set(file.name, 'Android would not let the app read it');
    throw Object.assign(new Error('Android would not let the app read it'), { name: 'NotReadableError' });
  }
  try {
    (job || progress).say(`Reading ${file.name} another way`);
    const url = await stageForRead(file);
    // Each copy at an address of its own (MainActivity.stageForRead), and never one kept from before.
    const copy = await fetch(url, { cache: 'no-store' });
    if (!copy.ok) throw new Error(`could not fetch the staged copy (${copy.status})`);
    const blob = await copy.blob();
    /* The same file, or nothing. The shell finds the file by its name and
     * size; a copy that comes back a different size is some other file, and
     * imported under this one's name it was a duplicate of a book already
     * on the shelf wearing the wrong title. Unless the shell found it by its
     * name ("#named"): then it is the very file picked, and only the size
     * Android keeps for it is out of date -- a file saved over with a fresh
     * copy keeps its old size there, and the page, held to that size, cannot
     * read it at all (which is why the shell was asked). Which book it then
     * is, is the import's to say, by the file's own identity and title. */
    const named = /#named$/.test(url);
    if (!named && file.size > 0 && blob.size !== file.size) {
      throw new Error('the copy Android handed back was a different file');
    }
    return new File([blob], file.name, { type: file.type || blob.type });
  } catch (error) {
    /* Remembered by name so the failure is reported as what it was. Left to
     * the parser, a file nothing could read fails again further in as a
     * "corrupted zip" -- about a file that is not corrupt and was never
     * read. */
    refused.set(file.name, error.message || 'it could not be read');
    throw error;
  }
}

/**
 * A reason somebody can act on, where the browser gives one nobody can.
 *
 * "The requested file could not be read, typically due to permission problems
 * that have occurred after a reference to a file was acquired" is accurate
 * and useless: it names no cause the person controls and suggests nothing to
 * do. By the time it is shown the shell has already tried to read the file
 * itself and failed too, so the honest next step is a copy of the file
 * somewhere ordinary.
 */
function plainReason(reason) {
  const text = String(reason || '');
  if (/could not be read|NotReadableError|permission problems/i.test(text)) {
    return 'Android would not let the app read it. If it is in Downloads or '
      + 'came straight from another app, copy it into a folder of your own '
      + 'and pick it from there.';
  }
  return text;
}

/* ── one import at a time ─────────────────────────────────────────────────
 *
 * Picking a second folder while the first was still importing started a
 * second import alongside it. The two fought over the same storage, the same
 * memory and -- worst -- the same record of what had been picked, and the
 * first was the one that lost: its remaining files could no longer be read
 * and the whole of it failed. And both checked for duplicates before either
 * had written anything, so picking the same folder again in the meantime
 * imported it twice.
 *
 * So imports queue. A pick made while one is running gets its own bar at
 * once, saying it is waiting, and starts when the one before it finishes --
 * and by then the one before it has written everything it was going to, so
 * the duplicate check sees it.
 */
let importQueue = Promise.resolve();
let importsWaiting = 0;

function handleFiles(files, options = {}) {
  if (!files.length) return Promise.resolve();
  const job = progress.start(importsWaiting ? 'Waiting for the import before it' : 'Opening…');
  if (importsWaiting) {
    job.say(null, 0, `${files.length} file${files.length === 1 ? '' : 's'} queued`);
  }
  importsWaiting += 1;
  /* Into the folder the shelf is open at, as it is when the import is asked
   * for: a folder left while the import waits its turn does not change where
   * these books were meant to go. */
  const into = options.transient ? '' : (activeFolder || '');
  const run = importQueue.then(() => importNow(files, { ...options, into }, job));
  // The next one waits for this to finish, however it finishes.
  importQueue = run.catch(() => {}).then(() => { importsWaiting -= 1; });
  return run;
}

async function importNow(files, { transient = false, into = '' } = {}, done) {
  // Its report waits for the book to be put down, unless it was asked for
  // from inside one -- a file opened from another app, say.
  const startedReading = inBook;
  const say = (...args) => whenNotReading(() => toast(...args), startedReading);
  done.say('Opening…', 0, '');

  /* The shelf is refreshed as books land rather than only at the end, so an
     import can be watched -- and used -- while it runs. Not per book: on a
     large shelf that is a redraw a second competing with the parsing. */
  let shownAt = 0;

  /* Taken down in a finally, not on the line after the import.
   *
   * An import that threw -- a corrupt archive, storage full -- left the panel
   * up forever, which with the count behind it now would also hold it up for
   * every later operation. */
  let results;
  refused.clear();
  // Stopped from the popup: after the file under way. The books already in stay.
  let stopped = false;
  done.controls({ cancel: () => { stopped = true; } });
  try {
    results = await library.importFiles(files, {
      transient,
      into,
      shouldStop: () => stopped,
      // Anything the page is not allowed to read is read by the shell
      // instead -- but only when a read is actually refused.
      rescue: (file) => rescueFile(file, done),
      onProgress: (message, fraction, at, total) => {
        done.say(message, fraction || 0, total > 1 ? `${at + 1} of ${total}` : '');

        /* Only while the shelf is what is on screen. Redrawing a shelf
         * nobody is looking at, every three seconds, competes with the
         * import for the same thread -- and redraws a little more each
         * time. */
        if (current === 'library' && Date.now() - shownAt > 3000) {
          shownAt = Date.now();
          refreshShelf();
        }
      },
    });
  } finally {
    done();
  }
  await refreshShelf();

  /* What was skipped, said rather than counted as nothing.
   *
   * "0 books added" with a tick read as an import that had broken, when
   * every book in the zip was simply on the shelf already. */
  const besides = [
    results.stopped ? `stopped — ${results.stopped} not imported` : null,
    results.already ? `${results.already} already on your shelf` : null,
    results.inVault ? `${results.inVault} already in the Vault` : null,
    results.replaced ? `${results.replaced} replaced ${results.replaced === 1 ? 'its copy' : 'their copies'} in the Bin` : null,
    results.reread ? `${results.reread} read again and split properly, replacing the copy that froze` : null,
    results.restored ? `${results.restored} given back what your backup held for ${results.restored === 1 ? 'it' : 'them'}` : null,
  ].filter(Boolean).join(' · ');
  const note = besides ? ` · ${besides}` : '';

  if (results.failed.length) {
    // A parse failure is confined to its own file; the rest of the batch
    // still lands, and the reason is shown rather than swallowed.
    /* The first failure, with the reason that actually applies.
     *
     * A file nothing could read fails again inside the parser, which reports
     * what it made of nothing rather than why there was nothing -- so the
     * refusal wins where there was one. */
    const first = results.failed[0];
    const why = refused.get(first.name);
    // Failed only if nothing at all came of it; some books in and one refused
    // is a finish with a note, not a failure.
    say(`${results.added} added${note} · ${first.name}: ${
      why ? plainReason(why) : plainReason(first.reason)}`, 8000,
    { kind: results.added ? 'done' : 'failed' });
  } else if (!results.added && besides) {
    // Nothing new, and nothing wrong: not a failure, and not a tick either.
    say(`Nothing new to add · ${besides}${await whereAlready(results.existing)}`, 12000);
  } else {
    const folders = results.folders?.size || 0;
    const seconds = (results.elapsedMs || 0) / 1000;
    const each = results.added ? seconds / results.added : 0;
    // The time is part of the result. Without it there is no way to tell
    // whether a change to the importer helped, and no way to say where the
    // time actually went on a real phone.
    const took = seconds > 2 ? ` · ${seconds.toFixed(0)}s, ${each.toFixed(1)}s a book` : '';
    const one = results.added === 1 && results.titles?.[0];
    // Where they went, when that was the folder the shelf is open at.
    const where = into ? ` to “${into}”` : '';
    say((one
      ? `Added “${one}”${where}${took}`
      : folders
        ? `${results.added} book${results.added === 1 ? '' : 's'} added${where} across ${folders} folder${folders === 1 ? '' : 's'}${took}`
        : `${results.added} book${results.added === 1 ? '' : 's'} added${where}${took}`) + note, 6000, { kind: 'done' });
  }

  /* A zip whose index was damaged, read from the front instead. What came
   * of it is in the count above; this says why it might not be everything. */
  const [rescued] = results.recovered || [];
  if (rescued) {
    say(`“${rescued.name}” was damaged at the end, so its ${rescued.books} complete book${
      rescued.books === 1 ? ' was' : 's were'} read from the front of it. Anything that was cut off is not included.`, 10000);
  }

  /* A file that was ruined before it arrived, said plainly and on its own.
   *
   * Its characters were lost when something saved it in the wrong encoding,
   * so it imports as a page of question marks -- which looks exactly like a
   * reader that cannot read Chinese, unless it is told otherwise. */
  const [damaged] = results.damaged || [];
  if (damaged) {
    say(`“${damaged}” was already damaged before it reached the app — most of its characters `
      + 'were lost when it was saved in the wrong encoding. A fresh copy of the file should read properly.', 12000);
  }

  /* A web novel saved a page per chapter is imported as it came -- a book per
   * page -- and Build is where those become one book. Said once, as its own
   * line, so it is not mistaken for part of the result. */
  const [run] = results.chapterRuns || [];
  if (run && results.added) {
    const more = results.chapterRuns.length - 1;
    say(`“${run.title}” came as ${run.count} chapter files${
      more ? ` (and ${more} more like it)` : ''} — Build can join them into one book`, 9000);
  }

  return results;
}

/* ── reader wiring ────────────────────────────────────────────────────── */

/** The reader emptied for a book about to open: its name, and no page yet. */
function blankReader(book) {
  reader.blank();
  el('reader-book').textContent = library.displayTitle(book) || book.title || '';
  el('reader-pos').textContent = '';
  el('progress-fill').style.width = '0%';
  el('progress-knob').style.left = '0%';
  el('progress-pct').textContent = '';
  el('progress-page').textContent = '';
}

function paintReader() {
  const state = reader.state;
  if (!state.book) return;
  settleGreyMix(state.book);
  el('reader-book').textContent = state.book.title;
  const name = reader.chapterName(state.chapterIndex);
  const within = state.mode === 'scroll'
    ? `screen ${state.page + 1}/${state.pageCount}`
    : `p. ${state.page + 1}/${state.pageCount}`;
  // Only the chapter name is tinted: the page numbers beside it are not a
  // translation of anything.
  const shownName = reader.isTranslatedName(state.chapterIndex)
    ? `<span class="translated-text">${escapeText(name)}</span>`
    : escapeText(name);
  el('reader-pos').innerHTML =
    `${shownName} · ${within} · `
    + `${reader.pageInBook()} of ${state.totalPages} · ${Math.round(reader.percent() * 100)}%`;

  const pct = reader.percent();
  // Not while the bar is being dragged: it shows where the finger is.
  if (!barDragging) {
    el('progress-fill').style.width = `${pct * 100}%`;
    el('progress-knob').style.left = `${pct * 100}%`;
    el('progress-pct').textContent = `${Math.round(pct * 100)}%`;
  }
  el('progress-page').textContent = `p. ${reader.pageInBook()}`;
  // A new place in the book moves the copy icon's circles.
  const place = `${state.book.id}:${state.chapterIndex}:${reader.pageInBook()}`;
  if (place !== copyIconAt) {
    if (copyIconAt) { moveCopyIconKnobs(); drawOcrPanels(); }
    copyIconAt = place;
    syncOverlay();
  }
  // Only where there are pictures to read.
  el('ocr-btn').hidden = !(state.images && state.images.size);
  const thumb = el('scrub-thumb');
  const fraction = reader.scrollFraction();
  const ratio = Math.max(0.06, Math.min(1, reader.viewportRatio()));
  if (state.mode === 'scroll') {
    // A proportional handle, positioned so it never overruns the rail.
    thumb.style.height = `${ratio * 100}%`;
    thumb.style.top = `${fraction * (100 - ratio * 100)}%`;
  } else {
    thumb.style.height = '';
    thumb.style.top = `${fraction * 100}%`;
  }
  document.body.dataset.mode = state.mode;

  el('chapter-prev').disabled = !reader.hasPrevChapter();
  el('chapter-next').disabled = !reader.hasNextChapter();
  store.settings().then(paintChapterPad);
  refreshBookmarkState();
  refreshKeepButton();
  refreshTranslateButton();
}

/** Re-checked on every paint, so turning body translation on in settings does
 *  not require closing and reopening the book. */
/**
 * A book that is only passing through says so, and offers to stay.
 *
 * Without this it would be indistinguishable from one in the library right up
 * until it vanished.
 */
function refreshKeepButton() {
  const book = reader.state.book;
  const keep = el('keep-book');
  keep.hidden = !book?.transient;
  keep.onclick = async () => {
    delete book.transient;
    const stored = await store.get('books', book.id);
    if (stored) delete stored.transient;
    await store.put('books', stored || book);
    keep.hidden = true;
    await refreshShelf();
    toast('Kept in your library');
  };
}

async function refreshTranslateButton() {
  const settings = await store.settings();
  el('translate-chapter').hidden =
    !(settings.translateBody && translate.status().configured);
}

async function refreshBookmarkState() {
  const state = reader.state;
  if (!state.book) return;
  const marks = await store.byIndex('marks', 'bookId', state.book.id);
  // Fills when the current page carries a mark.
  const here = marks.some((m) => m.kind === 'bookmark'
    && m.chapterIndex === state.chapterIndex
    && Math.abs(m.anchor - state.anchor) < 400);
  el('bookmark-btn').setAttribute('aria-pressed', String(here));
}

function goToChapter({ chapter, anchor = 0 }) {
  back();
  if (current !== 'reader') show('reader');
  reader.goTo({ chapter, anchor });
}

async function goToMatch(hit) {
  if (hit.bookId) {
    const book = await store.get('books', hit.bookId);
    return openBook(book);
  }
  back();
  if (current !== 'reader') await show('reader');
  await reader.goTo({ chapter: hit.chapter, anchor: hit.anchor, flash: true });
}

/* ── coming back to a book that changed ─────────────────────────────────
 *
 * Taking pages out of the book being read changes it under the reader. It
 * is reopened when it is next shown -- at the saved place, which the removal
 * has already moved with the pages -- and where a picture was on screen, at
 * that picture, or the one after it if that was the page taken out.
 */
let readerStale = null;     // { bookId, land: href | null }
let readerLanding = null;   // the picture on screen when the book was left

async function reloadReader() {
  const stale = readerStale;
  const book = reader.state.book;
  // Scroll or pages, endless or not, chosen in Settings meanwhile: taken up now, from the same sentence.
  // (Reopened instead, below, the book reads the settings as they are.)
  if (!stale || !book || stale.bookId !== book.id) {
    try { await reader.takeUpChosen(); paintReader(); } catch { /* left as it was: reopening the book still takes it up */ }
    return;
  }
  readerStale = null;
  readerLanding = null;
  try {
    // Opened to look, it is still only being looked at.
    await reader.open(book.id, { look: reader.state.looking });
    paintReader();
    if (!stale.land) return;
    const was = await store.get('images', [book.id, stale.land]);
    if (!was) return;
    const live = (await library.livePictures(book.id)).sort((a, b) => (a.order || 0) - (b.order || 0));
    const target = !was.removed ? was
      : live.find((image) => (image.order || 0) > (was.order || 0)) || live[live.length - 1];
    if (!target) return;
    if (target.chapterIndex !== reader.state.chapterIndex) await reader.goTo({ chapter: target.chapterIndex });
    reader.flashImage(target.href);
  } catch (error) {
    toast(error.message || 'That book could not be reopened');
  }
}

async function jumpToImage(image) {
  back();
  if (current !== 'reader') await show('reader');
  if (image.chapterIndex !== reader.state.chapterIndex) {
    await reader.goTo({ chapter: image.chapterIndex });
  }
  reader.flashImage(image.href);
}

/**
 * A tap or swipe that could not move because the chapter has ended.
 *
 * Doing nothing is correct -- crossing into another chapter is a much bigger
 * jump than a page, and it should take the button that says so -- but silence
 * is indistinguishable from a missed tap. Said once, not on every attempt.
 */
let edgeToldAt = 0;
let edgeDirection = 0;
let edgeTimer = null;

/* ── the chapter edge, said quietly ──────────────────────────────────────
 *
 * This was a toast: an opaque slab across the bottom of the page, over the
 * last two lines of the chapter it is telling you about. Reaching the end of
 * a chapter is the most ordinary thing that happens while reading and it was
 * being announced like a failure.
 *
 * So it is a thin pill, mostly transparent, with the words still legible
 * underneath it -- and it never takes a tap, because the next tap is the one
 * that turns the chapter.
 */
function showEdgeHint(message) {
  const hint = el('edge-hint');
  if (!hint) return toast(message, 4000);
  hint.textContent = message;
  hint.hidden = false;
  // Two frames, so the transition runs from the hidden state rather than
  // being skipped because the element was display:none when it was set.
  requestAnimationFrame(() => requestAnimationFrame(() => hint.classList.add('up')));

  clearTimeout(edgeTimer);
  edgeTimer = setTimeout(hideEdgeHint, 4000);
}

function hideEdgeHint() {
  const hint = el('edge-hint');
  if (!hint) return;
  clearTimeout(edgeTimer);
  hint.classList.remove('up');
  // Left in the layout until the fade has finished, then taken out of it.
  edgeTimer = setTimeout(() => { hint.hidden = true; }, 260);
}

/* ── the page pad ────────────────────────────────────────────────────────
 *
 * Turning the page by tapping the edge of it means reaching across the
 * screen, and on a tall phone held in one hand the far edge is out of reach.
 * So the turn floats, and it goes where the hand is: dragged anywhere, made
 * bigger or smaller, and flipped to whichever side the thumb is on. Vertical
 * by default, with up as onward, because that is how a thumb reads a stack.
 *
 * It turns pages, and carries on into the next chapter at the end of one --
 * so it is the only control reading needs. It used to turn whole chapters,
 * which left the page itself to the far edge of the screen; the chapter
 * buttons are in the footer, as they always were.
 *
 * Locked by default, which is the part that makes it usable at all: an
 * unlocked control sitting over the page is one that moves every time you
 * meant to press it.
 */
const PAD = { on: false, x: 88, y: 64, scale: 1, vertical: true, locked: true, side: 'right' };

function padSettings(settings) {
  return { ...PAD, ...(settings?.chapterPad || {}) };
}

function paintChapterPad(settings) {
  const pad = el('chapter-pad');
  if (!pad) return;
  const own = padSettings(settings);

  pad.hidden = !own.on || current !== 'reader';
  if (pad.hidden) return;

  pad.dataset.vertical = own.vertical ? '' : 'no';
  pad.classList.toggle('locked', own.locked !== false);
  pad.style.setProperty('--pad-scale', String(own.scale || 1));
  // Percentages, so it stays where it was put when the window changes shape
  // -- rotation, the keyboard, the insets MainActivity pushes in.
  pad.style.left = `${Math.max(2, Math.min(98, own.x))}%`;
  pad.style.top = `${Math.max(6, Math.min(94, own.y))}%`;

  /* Up is the next page when it is vertical, and the right-hand button when
   * it is not. The two buttons swap rather than the labels, so the arrow
   * always points the way it goes. Only the very ends of the book stop it:
   * the end of a chapter is a page turn like any other. */
  el('pad-next').disabled = !reader.canTurn(1) && !reader.hasNextChapter();
  el('pad-prev').disabled = !reader.canTurn(-1) && !reader.hasPrevChapter();

  // It turns pages now, so the footer keeps its chapter pair.
  el('chapter-prev').hidden = false;
  el('chapter-next').hidden = false;
}

/**
 * Turn a page from the pad, and on into the next chapter (or back to the end
 * of the previous one) where the chapter runs out.
 *
 * No "tap again to carry on" here, which the page edge asks for: that guards
 * against a stray tap on the text, and a press on a button is not one.
 */
async function padTurn(direction) {
  if (!reader.turn(direction)) {
    if (direction > 0 && reader.hasNextChapter()) await reader.nextChapter();
    else if (direction < 0 && reader.hasPrevChapter()) await reader.prevChapter(true);
    else toast(`That is the ${direction > 0 ? 'end' : 'start'} of the book`);
  }
  paintReader();
}

function wireChapterPad() {
  const pad = el('chapter-pad');
  if (!pad) return;

  el('pad-next').onclick = () => padTurn(1);
  el('pad-prev').onclick = () => padTurn(-1);

  /* Dragged by the grip, and only while unlocked.
   *
   * The grip rather than the whole pad: dragging by a button means every
   * slightly imprecise press moves the thing you were trying to press.
   */
  const grip = el('pad-grip');
  let from = null;

  const begin = (event) => {
    const touch = event.touches ? event.touches[0] : event;
    from = { x: touch.clientX, y: touch.clientY };
  };

  const move = async (event) => {
    if (!from) return;
    const settings = await store.settings();
    if (padSettings(settings).locked !== false) return;

    const touch = event.touches ? event.touches[0] : event;
    const width = window.innerWidth || 1;
    const height = window.innerHeight || 1;
    const own = padSettings(settings);

    const x = Math.max(2, Math.min(98, own.x + ((touch.clientX - from.x) / width) * 100));
    const y = Math.max(6, Math.min(94, own.y + ((touch.clientY - from.y) / height) * 100));
    from = { x: touch.clientX, y: touch.clientY };

    // The side follows the pad rather than the other way round, so the
    // Left/Right choice in Settings never disagrees with where it is.
    const next = await store.saveSettings({
      chapterPad: { ...own, x, y, side: x < 50 ? 'left' : 'right' },
    });
    paintChapterPad(next);
    if (event.cancelable) event.preventDefault();
  };

  const end = () => { from = null; };

  grip.addEventListener('touchstart', begin, { passive: true });
  grip.addEventListener('touchmove', move, { passive: false });
  grip.addEventListener('touchend', end);
  grip.addEventListener('mousedown', (event) => { begin(event); event.preventDefault(); });
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', end);
}

async function atChapterEdge(direction) {
  const more = direction > 0 ? reader.hasNextChapter() : reader.hasPrevChapter();
  if (!more) {
    toast(`That is the ${direction > 0 ? 'last' : 'first'} chapter`);
    return;
  }

  const how = (await store.settings()).chapterOnEdge || 'confirm';
  if (how === 'buttons') {
    if (Date.now() - edgeToldAt > 2500) {
      edgeToldAt = Date.now();
      showEdgeHint(`End of the chapter — use ${direction > 0 ? 'Ch \u203a' : '\u2039 Ch'} to carry on`);
    }
    return;
  }

  // A second tap the same way, soon after the first, is the confirmation.
  const asked = how === 'immediate'
    || (edgeDirection === direction && Date.now() - edgeToldAt < 4000);

  if (!asked) {
    edgeToldAt = Date.now();
    edgeDirection = direction;
    showEdgeHint(direction > 0 ? 'End of the chapter — tap again to carry on'
      : 'Start of the chapter — tap again to go back');
    return;
  }

  edgeToldAt = 0;
  edgeDirection = 0;
  if (direction > 0) await reader.nextChapter();
  else await reader.prevChapter(true);
  paintReader();
}

/* ── annotating ───────────────────────────────────────────────────────────
 *
 * The bar is placed opposite Android's own selection menu rather than near
 * the selection. The system puts its toolbar above the selected text when
 * there is room above and below it otherwise, so going the other way is what
 * keeps the two from covering each other -- and covering Copy, Translate or
 * Web search would be worse than showing nothing at all.
 */

let pendingSelection = null;

function placeAnnotateBar(rect) {
  const bar = el('annotate');

  /* Below the selection where it fits, above where it does not, and always
   * inside the screen.
   *
   * This used to measure the room above and, finding little, place the bar
   * above anyway -- so selecting a line near the top of the page put the bar
   * off the top edge, where most of it could not be seen at all. Which side
   * it ends up on is decided by where it fits, and then clamped regardless.
   *
   * Below is preferred because Android puts its own selection menu above when
   * it can, and covering Copy or Translate is worse than being a little far
   * from the words.
   */
  bar.hidden = false;
  bar.style.bottom = '';

  const margin = 12;
  const height = bar.offsetHeight || 170;
  const limit = window.innerHeight - height - margin;

  let top = rect.bottom + margin;
  if (top > limit) top = rect.top - height - margin;

  bar.style.top = `${Math.max(margin, Math.min(top, Math.max(margin, limit)))}px`;
}

function hideAnnotateBar() {
  el('annotate').hidden = true;
  const note = el('annotate-text');
  note.value = '';
  note.hidden = true;
  pendingSelection = null;
}

async function wireAnnotations() {
  const settings = await store.settings();
  let style = settings.markStyle;
  let colour = settings.markColour;

  const styles = el('annotate-styles');
  for (const [value, label] of reader.MARK_STYLES) {
    const button = document.createElement('button');
    button.textContent = label.replace('Double underline', 'Double').replace('Wavy underline', 'Wavy');
    button.setAttribute('aria-pressed', String(style === value));
    button.onclick = () => {
      style = value;
      for (const other of styles.children) other.setAttribute('aria-pressed', String(other === button));
      store.saveSettings({ markStyle: value });
    };
    styles.appendChild(button);
  }

  const colours = el('annotate-colours');
  for (const [value, hex] of reader.MARK_COLOURS) {
    const button = document.createElement('button');
    button.style.setProperty('--swatch', hex);
    button.title = value;
    button.setAttribute('aria-pressed', String(colour === value));
    button.onclick = () => {
      colour = value;
      for (const other of colours.children) other.setAttribute('aria-pressed', String(other === button));
      store.saveSettings({ markColour: value });
    };
    colours.appendChild(button);
  }

  const save = async (note) => {
    if (!pendingSelection) return;
    // A selection inside an existing mark is a phrase being picked out of it,
    // not a second mark laid over the first -- two overlapping ranges saying
    // different things about the same words help nobody.
    const around = reader.markAround(pendingSelection);
    if (around) await reader.splitMark(around, pendingSelection, style, colour, note);
    else await reader.addMark(pendingSelection, style, colour, note);

    window.getSelection?.().removeAllRanges();
    hideAnnotateBar();
    toast(around ? 'Split out' : note ? 'Note saved' : 'Marked');
  };

  const noteField = el('annotate-text');

  el('annotate-save').onclick = () => save(noteField.value.trim() || null);

  /* One sheet, two ways: a paragraph's words to change, or a chapter's text to paste in. */
  const editSheetAs = (kind) => {
    const chapter = kind === 'chapter';
    el('edit-sheet').querySelector('.eyebrow').textContent = chapter ? 'Paste chapter text' : 'Edit paragraph';
    el('edit-note').textContent = chapter
      ? 'Paste the whole chapter here: each line becomes a paragraph. Saved in the book itself, in place of the placeholder; “Undo chapter’s edits” puts the placeholder back.'
      : 'Saved in the book itself: the exported book has it too. Empty it to remove the paragraph.';
    el('edit-text').rows = chapter ? 14 : 8;
    el('edit-text').placeholder = chapter ? 'Paste the chapter’s text…' : '';
  };

  /* Edit: the paragraph the selection is in, changed in the book itself (reader.
   * saveParagraphEdit) -- so the export, a search and a backup all have it as fixed. */
  let editing = null;
  el('annotate-edit').onclick = () => {
    const target = reader.paragraphForEdit();
    if (target?.translated) { toast('This is a translation on the page. Turn the translation off to edit the book’s own text.', 5000); return; }
    if (!target) { toast('Select some words in the paragraph to edit.', 3000); return; }
    editing = target;
    window.getSelection?.().removeAllRanges();
    hideAnnotateBar();
    editSheetAs('paragraph');
    el('edit-text').value = target.text;
    el('edit-undo').hidden = !reader.chapterEdited(target.chapterIndex);
    el('edit-sheet').hidden = false;
    setTimeout(() => el('edit-text').focus(), 50);
  };
  el('edit-cancel').onclick = () => { el('edit-sheet').hidden = true; editing = null; };
  el('edit-save').onclick = async () => {
    if (!editing) return;
    const target = editing;
    // A whole chapter's text, pasted where it had none (openPasteChapter).
    if (target.paste) {
      const text = el('edit-text').value;
      const words = await reader.pasteChapterText(target.chapterIndex, text).catch((error) => {
        console.warn('paste failed', error);
        return undefined;
      });
      if (words === null) { toast('Paste the chapter’s text first.', 3000); return; }
      el('edit-sheet').hidden = true;
      editing = null;
      if (words === undefined) { toast('The text could not be saved. Nothing was changed.', 4000, { kind: 'failed' }); return; }
      toast(`Chapter text saved in the book — ${words.toLocaleString()} word${words === 1 ? '' : 's'}`, 3000, { kind: 'done' });
      return;
    }
    const result = await reader.saveParagraphEdit(target, el('edit-text').value).catch((error) => {
      console.warn('edit failed', error);
      return null;
    });
    el('edit-sheet').hidden = true;
    editing = null;
    if (!result) { toast('That paragraph could not be found again. Nothing was changed.', 4000, { kind: 'failed' }); return; }
    if (!result.changed) return;
    toast(result.removed ? 'Paragraph removed — saved in the book' : 'Edit saved in the book', 2600, { kind: 'done' });
  };
  /* "Paste this chapter's text", on a chapter that has none to select (reader.awaitsText):
   * the same sheet, empty, for the whole chapter. */
  openPasteChapter = (index) => {
    editing = { paste: true, chapterIndex: index };
    hideAnnotateBar();
    editSheetAs('chapter');
    el('edit-text').value = '';
    el('edit-undo').hidden = !reader.chapterEdited(index);
    el('edit-sheet').hidden = false;
    setTimeout(() => el('edit-text').focus(), 50);
  };
  el('edit-undo').onclick = async () => {
    const index = editing?.chapterIndex;
    el('edit-sheet').hidden = true;
    editing = null;
    if (index == null) return;
    if (await reader.undoChapterEdits(index)) toast('This chapter is back as it came', 3000, { kind: 'done' });
  };

  // The field appears in place rather than as a dialog: a note is written
  // while looking at the sentence it is about.
  el('annotate-note').onclick = () => {
    noteField.hidden = !noteField.hidden;
    if (!noteField.hidden) noteField.focus();
  };

  // Offered as soon as there is something to mark, and withdrawn the moment
  // there is not.
  /* A tap on the bar is not the selection going away.
   *
   * Pressing a colour or a style collapses the selection, which fired
   * selectionchange, which hid the bar -- so the press appeared to do nothing
   * and the bar vanished under the finger. Anything begun inside the bar is
   * the bar being used. */
  /* Ended however the touch ends. It was cleared on pointerup only; a touch on the
   * bar that the system took over -- a little drag that became a scroll, a hold --
   * ends in pointercancel instead, and the bar was "in use" from then on: every
   * selection after it ignored, and a long press in the book brought nothing up,
   * until the app was closed. And never for more than a moment, whatever is missed. */
  let usingBarAt = 0;
  const usingBar = () => usingBarAt && Date.now() - usingBarAt < 1500;
  const barUsed = () => { usingBarAt = Date.now(); };
  const barDone = () => { setTimeout(() => { usingBarAt = 0; }, 0); };
  el('annotate').addEventListener('pointerdown', barUsed);
  el('annotate').addEventListener('touchstart', barUsed, { passive: true });
  for (const end of ['pointerup', 'pointercancel', 'touchend', 'touchcancel']) document.addEventListener(end, barDone, { passive: true });

  document.addEventListener('selectionchange', () => {
    if (current !== 'reader') return;
    if (usingBar()) return;
    // Typing in the note field selects text too; that is not a passage to
    // mark, and reacting to it would close the bar being typed into.
    if (document.activeElement === noteField) return;
    const found = reader.selectionRange();
    if (!found) { hideAnnotateBar(); return; }
    pendingSelection = found;

    /* What the bar offers depends on what is under the selection.
     *
     * Inside an existing mark there are two useful things to do -- pick a
     * phrase out of it, or take it off -- and removing was only reachable by
     * tapping the mark afterwards to open its note. */
    const around = reader.markAround(found) || reader.markAt(found);
    el('annotate-save').textContent = around && around.exact ? 'Mark' : (around ? 'Split out' : 'Mark');
    el('annotate-remove').hidden = !around;
    el('annotate-remove').onclick = async () => {
      await reader.removeMark(around.id);
      window.getSelection?.().removeAllRanges();
      hideAnnotateBar();
      toast('Mark removed');
    };

    placeAnnotateBar(found.rect);
  });

  /* A note is read where its marker is, not on another screen -- and the
     same card steps between marks, so going from one to the next does not
     mean opening a list and losing the thread. */
  let peekedMark = null;

  const showPeek = (mark, rect) => {
    const peek = el('peek');
    peekedMark = mark;
    el('peek-note').textContent = mark.note || '';
    peek.hidden = false;

    const below = rect.bottom + 12;
    peek.style.top = below + peek.offsetHeight > window.innerHeight
      ? `${Math.max(12, rect.top - peek.offsetHeight - 12)}px`
      : `${below}px`;
  };

  const step = async (delta) => {
    const next = await reader.stepToMark(peekedMark?.id, delta);
    if (!next) return;
    paintReader();
    // Wait for the page to settle before measuring where it landed.
    requestAnimationFrame(() => {
      const drawn = document.querySelector(`mark[data-mark="${next.id}"]`);
      showPeek(next, drawn ? drawn.getBoundingClientRect()
        : { top: 120, bottom: 140 });
    });
  };

  el('peek-prev').onclick = () => step(-1);
  el('peek-next').onclick = () => step(1);
  el('peek-remove').onclick = async () => {
    if (!peekedMark) return;
    await reader.removeMark(peekedMark.id);
    el('peek').hidden = true;
    peekedMark = null;
    toast('Removed');
  };

  el('page-host').addEventListener('click', (e) => {
    const marker = e.target.closest?.('mark[data-mark]');
    if (!marker) { el('peek').hidden = true; peekedMark = null; return; }
    const mark = reader.markById(Number(marker.dataset.mark));
    if (mark) showPeek(mark, marker.getBoundingClientRect());
  });

}

/* ── reading desk ─────────────────────────────────────────────────────────
 *
 * A workspace held over the book for as long as it is wanted.
 *
 * The problem it answers: comparing three passages means jumping between
 * them, and every jump costs the place you were reading. So opening the desk
 * records where you were, jumping from it is free, and closing it puts you
 * back exactly there. The pins are the desk's own -- they last as long as it
 * does and no longer, which is what makes pinning something cheap enough to
 * do without thinking about it.
 */

let desk = null;

function deskEntry(label, note, onGo) {
  const row = document.createElement('button');
  row.className = 'list-row';
  row.innerHTML = `<span class="body"><b>${escapeText(label)}</b>`
    + (note ? `<small>${escapeText(note)}</small>` : '') + '</span>';
  row.onclick = onGo;
  return row;
}

async function renderDesk() {
  const body = el('desk-body');
  body.innerHTML = '';
  if (!desk) return;

  const state = reader.state;
  const group = (title) => {
    const section = document.createElement('div');
    section.className = 'desk-group';
    section.innerHTML = `<h3>${title}</h3>`;
    body.appendChild(section);
    return section;
  };

  const here = group('Current');
  here.appendChild(deskEntry(
    reader.chapterName(state.chapterIndex),
    `p. ${reader.pageInBook()} of ${state.totalPages}`,
    () => jumpFromDesk(state.chapterIndex, state.anchor)));

  const pins = group('Pinned');
  if (!desk.pinned.length) {
    pins.insertAdjacentHTML('beforeend',
      '<p class="desk-empty">Nothing pinned. Pin this page to come back to it.</p>');
  }
  for (const pin of desk.pinned) {
    pins.appendChild(deskEntry(pin.label, pin.excerpt,
      () => jumpFromDesk(pin.chapterIndex, pin.anchor)));
  }

  const marks = await store.byIndex('marks', 'bookId', state.book.id);

  const bookmarks = group('Bookmarks');
  const saved = marks.filter((m) => m.kind === 'bookmark');
  if (!saved.length) bookmarks.insertAdjacentHTML('beforeend', '<p class="desk-empty">None yet.</p>');
  for (const mark of saved) {
    bookmarks.appendChild(deskEntry(reader.chapterName(mark.chapterIndex), null,
      () => jumpFromDesk(mark.chapterIndex, mark.anchor)));
  }

  const notes = group('Notes');
  const written = marks.filter((m) => m.note);
  if (!written.length) notes.insertAdjacentHTML('beforeend', '<p class="desk-empty">None yet.</p>');
  for (const mark of written) {
    notes.appendChild(deskEntry(mark.note, mark.text || reader.chapterName(mark.chapterIndex),
      () => jumpFromDesk(mark.chapterIndex, mark.anchor)));
  }
}

async function jumpFromDesk(chapterIndex, anchor) {
  el('desk').hidden = true;
  el('desk-tab').hidden = false;
  await reader.goTo({ chapter: chapterIndex, anchor });
  paintReader();
}

async function openDesk() {
  if (!reader.state.book) return toast('Open a book first');
  // Where to come back to. Recorded once, when the desk is opened, so that
  // jumping around from it costs nothing.
  if (!desk) {
    desk = {
      home: { chapterIndex: reader.state.chapterIndex, anchor: reader.state.anchor },
      pinned: [],
    };
  }
  el('desk-tab').hidden = true;
  el('desk').hidden = false;
  await renderDesk();
}

async function closeDesk({ returnHome = true } = {}) {
  const home = desk?.home;
  desk = null;
  el('desk').hidden = true;
  el('desk-tab').hidden = true;
  if (returnHome && home) {
    await reader.goTo({ chapter: home.chapterIndex, anchor: home.anchor });
    paintReader();
  }
}

function wireDesk() {
  el('desk-open').onclick = () => openDesk();
  el('desk-tab').onclick = () => openDesk();
  el('desk-hide').onclick = () => { el('desk').hidden = true; el('desk-tab').hidden = false; };
  el('desk-close').onclick = () => closeDesk();
  el('desk').onclick = (e) => {
    // Dismissing by the scrim is a peek at the page, not a close: closing
    // would move the reader, which is not what tapping outside asks for.
    if (e.target !== el('desk')) return;
    el('desk').hidden = true;
    el('desk-tab').hidden = false;
  };

  el('desk-pin').onclick = async () => {
    if (!desk) return;
    const state = reader.state;
    desk.pinned.push({
      chapterIndex: state.chapterIndex,
      anchor: state.anchor,
      label: `p. ${reader.pageInBook()} · ${reader.chapterName(state.chapterIndex)}`,
      excerpt: reader.excerptAt(state.anchor),
    });
    await renderDesk();
  };
}

/**
 * How much of each edge turns the page, as a fraction of the width.
 *
 * This setting used to be a percentage and is now a fraction, and an install
 * from before the change still has the old number in it. Compared against a
 * fraction, 26 is never exceeded -- so the middle of the screen was never the
 * middle, and every tap anywhere turned the page. Read either way now.
 */
function sideZone(value) {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return 0.18;
  const fraction = raw > 1 ? raw / 100 : raw;
  // Never so wide that there is no middle left to tap.
  return Math.min(0.35, Math.max(0.05, fraction));
}

/* ── reading guides ───────────────────────────────────────────────────────
 *
 * A band that follows the line being read, and a dimming of everything but
 * the passage in front of you. Both are aids for dense text, tired eyes and
 * dyslexia, and both are off unless asked for.
 */

let guideSettings = { readingRuler: false, focusMode: 'off' };

export async function refreshGuides() {
  const settings = await store.settings();
  guideSettings = settings;
  document.body.dataset.focus = settings.focusMode || 'off';
  el('ruler').hidden = !settings.readingRuler;
  if (!settings.readingRuler) return;
  // Parked in the middle until a line is chosen, rather than at the top where
  // it would sit over the first line by accident.
  const host = el('page-host').getBoundingClientRect();
  el('ruler').style.top = `${host.top + host.height / 2}px`;
}

/** Put the guides on whatever is under a given point. */
function moveGuides(clientY) {
  if (guideSettings.readingRuler) {
    const ruler = el('ruler');
    ruler.hidden = false;
    ruler.style.top = `${clientY - ruler.offsetHeight / 2}px`;
  }

  if ((guideSettings.focusMode || 'off') === 'off') return;

  // The block under the point, rather than the nearest by distance: a finger
  // resting in a margin should not light up the paragraph across the page.
  const target = document.elementFromPoint(window.innerWidth / 2, clientY);
  const block = target?.closest?.('#page-flow p, #page-flow li');
  for (const lit of document.querySelectorAll('#page-flow .in-focus')) {
    lit.classList.remove('in-focus');
  }
  if (block) block.classList.add('in-focus');
}

/* ── dividing a book ──────────────────────────────────────────────────────
 *
 * A single file often holds what are really several things: a bound set of
 * volumes, a year of serialised chapters, an omnibus. Reading it means one
 * enormous spine with no sense of where you are.
 *
 * The chapter list alone is not enough to divide it well -- "Chapter 12" and
 * "Chapter 13" look like a safe place to cut until you see that one runs
 * straight into the other. So every cut shows the words on each side of it.
 */

let dividing = null;      // { book, chapters, pictures }
let divideCuts = new Set();
/* Thumbnails live only as long as the screen does. */
const dividePages = blobs.urlCache();

/** Which of the two ways of cutting is being used: 'chapters' or 'pages'. */
let divideMode = 'chapters';

/* ── a whole book translated (booktranslate.js) ────────────────────────
 *
 * The sheet that begins one, carries one on, and shows what its check found:
 * which translator it will use (as set in Settings), into which language,
 * how freely, how long to rest between chapters -- and, once some is done,
 * how far it is and the chapters to look at, to be done again. */
const translateRunDeps = () => ({ progress, toast, refresh: () => refreshShelf().catch(() => {}) });

async function openTranslateBook(book) {
  if (book.translatedFrom) {
    const original = await store.get('books', book.translatedFrom.id);
    if (original) book = original;
  }
  const settings = await store.settings();
  const engine = translate.status();
  const existing = (await booktranslate.jobs()).filter((job) => job.sourceId === book.id);
  let job = existing.find((j) => j.status !== 'done') || existing[0] || null;
  let lang = job?.lang || settings.translateTarget || 'EN-US';
  let temperature = job ? job.temperature : booktranslate.DEFAULTS.temperature;
  let delay = job ? job.delay : booktranslate.DEFAULTS.delay;
  const terms = await glossary.termsFor(book.id).catch(() => []);

  const scrim = document.createElement('div');
  scrim.className = 'sheet-scrim';
  const sheet = document.createElement('div');
  sheet.className = 'sheet translate-book-sheet';
  scrim.appendChild(sheet);
  const close = () => scrim.remove();
  scrim.onclick = (event) => { if (event.target === scrim) close(); };

  const chips = (values, label, current, pick) => {
    const row = document.createElement('div');
    row.className = 'chip-row wrap';
    for (const value of values) {
      const chip = document.createElement('button');
      chip.className = 'chip';
      chip.style.textTransform = 'none';
      chip.textContent = label(value);
      chip.setAttribute('aria-pressed', String(value === current()));
      chip.onclick = () => { pick(value); for (const c of row.children) c.setAttribute('aria-pressed', String(c === chip)); };
      row.appendChild(chip);
    }
    return row;
  };
  const section = (title) => {
    const head = document.createElement('p');
    head.className = 'eyebrow';
    head.style.marginTop = '12px';
    head.textContent = title;
    sheet.appendChild(head);
  };
  const note = (text, style = '') => {
    const p = document.createElement('p');
    p.className = 'muted';
    p.style.cssText = `font-size:12px;line-height:1.5;margin:4px 0 0;${style}`;
    p.textContent = text;
    sheet.appendChild(p);
    return p;
  };

  const head = document.createElement('p');
  head.className = 'eyebrow';
  head.textContent = `Translate “${library.displayTitle(book)}”`;
  sheet.appendChild(head);

  if (!engine.configured) {
    note('Set up a translator first: Settings → Language. An AI model with your own keys translates best; on-device works with none.');
    const ok = document.createElement('button');
    ok.className = 'btn ghost block';
    ok.style.marginTop = '12px';
    ok.textContent = 'Close';
    ok.onclick = close;
    sheet.appendChild(ok);
    document.body.appendChild(scrim);
    return;
  }
  const using = engine.engine === 'llm'
    ? `${translate.LLM_PROVIDERS.find(([c]) => c === engine.llmProvider)?.[1] || engine.llmProvider}, model ${engine.llmModel}`
      + ` · ${engine.llmKeys || 0} key${engine.llmKeys === 1 ? '' : 's'}`
      + (engine.llmRotateEvery ? `, turned every ${engine.llmRotateEvery} requests` : '')
      + (engine.llmFallback ? ` · falls back to ${translate.LLM_PROVIDERS.find(([c]) => c === engine.llmFallback)?.[1] || engine.llmFallback}` : '')
    : (translate.ENGINES.find(([c]) => c === engine.engine)?.[1] || engine.engine);
  note(`A new edition of it, chapter by chapter, beside the original: readable as it comes in. Using ${using} (change in Settings → Language).`);

  // How far a run is, and what its check found.
  if (job) {
    const where = job.status === 'done' ? `Done: all ${job.total} chapters.`
      : booktranslate.isRunning(job.id) ? `Translating now: ${job.done} of ${job.total} chapters.`
        : `${job.done} of ${job.total} chapters translated so far${job.lastError ? ` — stopped: ${job.lastError}` : ''}.`;
    section(`Into ${translate.TARGETS.find(([c]) => c === job.lang)?.[1] || job.lang}`);
    note(where);
    if (job.flagged?.length) {
      section(`To look at · ${job.flagged.length}`);
      const list = document.createElement('div');
      list.className = 'translate-flags';
      for (const flag of job.flagged.slice().sort((a, b) => a.index - b.index).slice(0, 60)) {
        const line = document.createElement('p');
        line.className = 'translate-flag';
        line.textContent = `${flag.title || `Chapter ${flag.index + 1}`} — ${flag.problems.map((p) => booktranslate.PROBLEM_WORDS[p] || p).join('; ')}`;
        list.appendChild(line);
      }
      if (job.flagged.length > 60) note(`…and ${job.flagged.length - 60} more.`);
      sheet.appendChild(list);
    }
  } else {
    section('Into');
    sheet.appendChild(chips(translate.TARGETS.map(([code]) => code), (code) => translate.TARGETS.find(([c]) => c === code)?.[1] || code, () => lang, (v) => { lang = v; }));
  }

  if (engine.engine === 'llm') {
    section('How freely');
    sheet.appendChild(chips(booktranslate.TEMPERATURES, (t) => (t == null ? 'The model’s own' : t <= 0.2 ? `Close · ${t}` : t >= 0.8 ? `Free · ${t}` : `${t}`), () => temperature, (v) => { temperature = v; }));
    note('Lower keeps close to the original; higher reads more naturally but strays more.');
  }
  section('Rest between chapters');
  sheet.appendChild(chips(booktranslate.DELAYS, (d) => (d ? `${d} s` : 'None'), () => delay, (v) => { delay = v; }));
  note('Some services limit how fast they are asked; a rest keeps a long run from being turned away.');

  if (!terms.length && !(job?.status === 'done')) {
    note('This book has no glossary yet, so names may be spelt differently from chapter to chapter. Finding them first is worth it for a long book.', 'margin-top:12px');
    const names = document.createElement('button');
    names.className = 'btn ghost block';
    names.style.marginTop = '8px';
    names.textContent = 'Find names first';
    names.onclick = () => { close(); openGlossary(book); };
    sheet.appendChild(names);
  }

  const buttons = document.createElement('div');
  buttons.style.cssText = 'display:flex;gap:8px;margin-top:14px;flex-wrap:wrap';
  const button = (text, kind, act) => {
    const b = document.createElement('button');
    b.className = `btn ${kind}`;
    b.style.flex = '1';
    b.textContent = text;
    b.onclick = act;
    buttons.appendChild(b);
    return b;
  };
  button('Close', 'ghost', close);
  if (job?.flagged?.length && !booktranslate.isRunning(job.id)) {
    button(`Redo ${job.flagged.length}`, 'ghost', () => {
      close();
      booktranslate.redo(job.id, job.flagged.map((f) => f.index), translateRunDeps());
    });
  }
  if (job?.status === 'done' && !booktranslate.isRunning(job.id)) {
    button('Check again', 'ghost', async () => {
      close();
      const checked = await booktranslate.recheck(job.id);
      toast(checked?.flagged?.length ? `${checked.flagged.length} chapter${checked.flagged.length === 1 ? '' : 's'} to look at — open Translate to see them` : 'Checked: nothing to look at', 6000);
    });
  }
  if (!job || (job.status !== 'done' && !booktranslate.isRunning(job.id))) {
    button(job ? 'Carry on' : 'Start', 'primary', async () => {
      close();
      try {
        const begun = await booktranslate.begin(book.id, { lang, temperature, delay, sourceLang: book.lang || '' });
        refreshShelf().catch(() => {});
        booktranslate.run(begun.id, translateRunDeps());
      } catch (error) {
        toast(error.message, 6000, { kind: 'failed' });
      }
    });
  }
  sheet.appendChild(buttons);
  document.body.appendChild(scrim);
}

async function openDivide(book, mode) {
  const chapters = (await store.byIndex('chapters', 'bookId', book.id))
    .sort((a, b) => a.index - b.index);
  if (!chapters.length) return toast('That book has nothing in it');

  // The pages themselves, so a cut in a comic can be looked at rather than
  // read about.
  const images = await library.livePictures(book.id);
  const pictures = new Map(images.filter((i) => i.blob).map((i) => [i.href, i.blob]));

  /* Two ways of cutting, and a comic wants both.
   *
   * At chapter boundaries, which is how it was put together, and at any page,
   * which is how volumes actually fall. A book of one chapter has no
   * boundaries to use, so it only has the second.
   */
  const pages = library.pagesOf(chapters, await library.readUnits(chapters));
  const canCutChapters = chapters.length > 1;
  const canCutPages = pages.length > 1;

  if (!canCutChapters && !canCutPages) return toast('There is nothing in that book to divide');

  divideMode = mode || (canCutChapters ? 'chapters' : 'pages');
  if (divideMode === 'chapters' && !canCutChapters) divideMode = 'pages';
  if (divideMode === 'pages' && !canCutPages) divideMode = 'chapters';

  dividing = { book, chapters, pictures, pages, canCutChapters, canCutPages };
  divideCuts = new Set();
  divideShown = null;
  await show('divide');
}

/**
 * Place cuts for an even division into a given number of parts.
 *
 * A starting point, not an answer: almost no book divides evenly, and the
 * cuts can be moved one piece at a time afterwards. Getting from "nothing" to
 * "roughly right" by tapping through three hundred gaps is not reasonable.
 */
function divideInto(parts, total) {
  divideCuts = new Set();
  for (let n = 1; n < parts; n++) {
    divideCuts.add(Math.round((total * n) / parts));
  }
  // Rounding can land two cuts on the same place in a very short book.
  divideCuts = new Set([...divideCuts].filter((at) => at > 0 && at < total));
}

/** The two ways of cutting, offered only where both are possible. */
function renderModeChips() {
  const row = el('divide-mode');
  row.innerHTML = '';
  if (!dividing.canCutChapters || !dividing.canCutPages) {
    row.hidden = true;
    return;
  }
  row.hidden = false;

  for (const [mode, label] of [['chapters', 'By chapter'], ['pages', 'By page']]) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.textContent = label;
    chip.setAttribute('aria-pressed', String(divideMode === mode));
    chip.onclick = () => {
      if (divideMode === mode) return;
      divideMode = mode;
      divideShown = null;
      // Cuts are positions in one list or the other; they do not carry over.
      divideCuts = new Set();
      renderDivide();
    };
    row.appendChild(chip);
  }
}

function renderIntoChips(total) {
  const row = el('divide-into');
  row.innerHTML = '';

  /* Offered up to whatever the book can actually be divided into, so a
     six-page volume does not suggest making ten parts of it. */
  const most = Math.min(8, total);
  for (let parts = 2; parts <= most; parts++) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.textContent = `${parts}`;
    chip.title = `Into ${parts} parts`;
    chip.setAttribute('aria-pressed', String(divideCuts.size === parts - 1 && evenlyCut(parts, total)));
    chip.onclick = () => { divideInto(parts, total); renderDivide(); };
    row.appendChild(chip);
  }

  const label = document.createElement('span');
  label.className = 'muted';
  label.style.cssText = 'font-size:11px;align-self:center;margin-left:4px';
  label.textContent = 'parts';
  row.appendChild(label);
}

/** Whether the cuts are still where an even division would have put them. */
function evenlyCut(parts, total) {
  for (let n = 1; n < parts; n++) {
    if (!divideCuts.has(Math.round((total * n) / parts))) return false;
  }
  return true;
}

let divideShown = null;         // { from, to }: the rows of the list on screen

function renderDivide({ around = null } = {}) {
  if (!dividing) return;
  const { book, chapters } = dividing;
  const body = el('divide-body');
  body.innerHTML = '';

  // What is being cut between: whole chapters, or the pages inside them.
  const units = divideMode === 'pages' ? dividing.pages : null;
  const rows = units || chapters;
  const allPictures = !!units && units.every((u) => u.picture);
  const noun = units ? (allPictures ? 'pages' : 'sections') : 'chapters';

  renderModeChips();

  el('divide-of').textContent = `${library.displayTitle(book)} · ${rows.length} ${noun}`;
  renderIntoChips(rows.length);

  /* Said once, at the top, because none of it is obvious from an unmarked
     list: cuts are placed by tapping between rows, and a placed cut can then
     be dragged. */
  const how = document.createElement('p');
  how.className = 'muted';
  how.style.cssText = 'font-size:12px;line-height:1.5;margin:0 0 10px';
  how.textContent = divideCuts.size
    ? 'Drag a cut to move it, or tap between rows to add another.'
    : `Choose a number of parts above, or tap between ${noun} to place a cut.`;
  body.appendChild(how);

  /* Which part each chapter is going to end up in.
   *
   * Cuts can be placed anywhere and in any number, so the parts are rarely
   * the same size -- and a list of chapters with a few lines drawn through it
   * does not show what you have actually made. A part number against every
   * chapter does. */
  /* A stretch of the list at a time, as on the Take out screen: dividing a
   * novel at its paragraphs is tens of thousands of rows, each with a cut
   * above it. The part numbers carry on from the rows not drawn. */
  divideShown = stretchOf(divideShown, rows.length, around);
  const { from, to } = divideShown;
  const partAt = (at) => 1 + [...divideCuts].filter((n) => n > 0 && n <= at).length;

  const holder = document.createElement('div');
  body.appendChild(holder);
  if (from > 0) {
    holder.appendChild(earlierRows(body, from, () => {
      divideShown = { from: Math.max(0, from - STRETCH), to: divideShown.to };
      renderDivide();
    }));
  }

  const drawRow = (at, into, before = null) => {
    const row = rows[at];
    // A cut sits between two of them, so one is offered above every row
    // except the first.
    if (at > 0) into.insertBefore(cutControl(at), before);
    const part = partAt(at);

    const line = document.createElement('div');
    line.className = 'divide-chapter';

    const label = units
      ? (row.picture
        ? `Page ${at + 1}${row.chapterTitle ? ` · ${row.chapterTitle}` : ''}`
        : (row.text.slice(0, 60) || `Section ${at + 1}`))
      : row.title;
    const note = units
      ? (row.picture ? '' : `${row.text.split(/\s+/).filter(Boolean).length} words`)
      : (row.words ? `${row.words} words` : 'pictures');

    line.innerHTML = `<span class="divide-part">${divideCuts.size ? part : ''}</span>`
      + `<b>${escapeText(label)}</b><small>${escapeText(note)}</small>`;
    line.dataset.at = String(at);
    into.insertBefore(line, before);
  };

  for (let at = from; at < to; at++) drawRow(at, holder);
  if (to < rows.length) {
    moreRows(body, holder, {
      left: () => rows.length - divideShown.to,
      add: (more) => {
        const end = Math.min(rows.length, divideShown.to + STRETCH);
        for (let at = divideShown.to; at < end; at++) drawRow(at, holder, more);
        divideShown = { from: divideShown.from, to: end };
      },
    });
  }

  /* The shape of the division, in the footer.
   *
   * "4 parts" says nothing about whether they are 4, 4, 4, 3 or 1, 9, 2, 3 --
   * which is the whole question when the cuts are placed by hand. */
  const sizes = partSizes(rows.length, divideCuts);
  el('divide-count').textContent = divideCuts.size
    ? `${sizes.length} parts · ${sizes.join(', ')} ${noun}`
    : `Tap between ${noun} to cut`;
  el('divide-go').disabled = divideCuts.size === 0;
}

/** How many chapters each part would hold, in order. */
function partSizes(total, cuts) {
  const bounds = [0, ...[...cuts].sort((a, b) => a - b), total];
  return bounds.slice(1).map((end, i) => end - bounds[i]);
}

function cutControl(at) {
  const cut = document.createElement('button');
  cut.className = 'divide-cut';
  cut.setAttribute('aria-pressed', String(divideCuts.has(at)));
  cut.innerHTML = `<span class="divide-cut-line">${
    divideCuts.has(at) ? 'Cut here — drag to move' : '＋ cut here'}</span>`;

  cut.onclick = () => {
    if (divideCuts.has(at)) divideCuts.delete(at);
    else divideCuts.add(at);
    renderDivide();
  };

  if (!divideCuts.has(at)) return cut;

  /* What this cut separates, and a way to move it.
   *
   * Shown only once a cut is placed: a preview under every gap would bury the
   * list it is meant to explain. */
  const holder = document.createElement('div');
  holder.appendChild(cut);

  const preview = document.createElement('div');
  preview.className = 'divide-preview';
  holder.appendChild(preview);

  const total = (divideMode === 'pages' ? dividing.pages : dividing.chapters).length;

  /* A slider, because a cut can be anywhere.
   *
   * Stepping one piece at a time is fine for a book of twelve chapters and
   * hopeless for a volume of three hundred pages. Dragging shows each
   * position as it passes, and only the one it is let go on is kept -- so
   * finding the right place costs one gesture rather than two hundred taps.
   */
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.className = 'divide-slider';
  // Never onto a neighbouring cut, which would silently merge two into one.
  const others = [...divideCuts].filter((n) => n !== at).sort((a, b) => a - b);
  slider.min = String(Math.max(1, (others.filter((n) => n < at).pop() ?? 0) + 1));
  slider.max = String(Math.min(total - 1, (others.find((n) => n > at) ?? total) - 1));
  slider.value = String(at);
  slider.setAttribute('aria-label', 'Where this cut falls');

  fillPreview(preview, at, at);

  slider.oninput = () => {
    // Drawn as it moves, but not committed: the list above renumbers itself
    // on release rather than on every pixel.
    fillPreview(preview, Number(slider.value), at);
  };
  slider.onchange = () => {
    const to = Number(slider.value);
    if (to === at || divideCuts.has(to)) return;
    divideCuts.delete(at);
    divideCuts.add(to);
    renderDivide({ around: to });
  };

  // Labelled, so it reads as a control rather than a stray line.
  const sliderRow = document.createElement('div');
  sliderRow.className = 'divide-slider-row';
  const sliderLabel = document.createElement('b');
  sliderLabel.textContent = 'Move';
  sliderRow.appendChild(sliderLabel);
  sliderRow.appendChild(slider);
  preview.appendChild(sliderRow);
  return holder;
}

/**
 * Fill a cut's preview for a position.
 *
 * @param at       the position being shown, which during a drag is not yet
 *                 the position the cut is actually at
 * @param committed  where the cut currently sits, for working out which part
 *                 of the division is being changed
 */
function fillPreview(preview, at, committed) {
  const total = (divideMode === 'pages' ? dividing.pages : dividing.chapters).length;
  const look = divideMode === 'pages'
    ? library.previewUnitCut(dividing.pages, at)
    : library.previewCut(dividing.chapters, at);

  const side = (label, chapterName, words, href) => {
    const block = document.createElement('div');
    block.innerHTML = `<em>${escapeText(label)} ${escapeText(chapterName || '')}</em>`;

    /* A page, where there is one. For a comic the picture is the whole
       content, and a title is no substitute for seeing it. */
    const blob = href ? dividing.pictures.get(href) : null;
    if (blob) {
      const img = document.createElement('img');
      img.className = 'divide-page';
      img.src = dividePages.url(href, blob, blob.size);
      img.alt = '';
      block.appendChild(img);
    } else {
      const text = document.createElement('p');
      text.textContent = words || '—';
      block.appendChild(text);
    }
    return block;
  };

  const pair = document.createElement('div');
  pair.className = look.endsPicture || look.beginsPicture ? 'divide-pair pages' : 'divide-pair';
  pair.appendChild(side('Ends', look.endsAt, look.endsWith, look.endsPicture));
  pair.appendChild(side('Next part opens', look.beginsAt, look.beginsWith, look.beginsPicture));

  // What the division would be if the cut were let go here.
  const candidate = new Set([...divideCuts].filter((n) => n !== committed));
  candidate.add(at);
  const sizes = partSizes(total, candidate);
  const which = [...candidate].sort((a, b) => a - b).indexOf(at);

  const where = document.createElement('p');
  where.className = 'divide-where';
  where.textContent = `${sizes[which]} then ${sizes[which + 1]}`;

  const sliderRow = preview.querySelector('.divide-slider-row');
  preview.innerHTML = '';
  preview.appendChild(pair);
  preview.appendChild(where);
  if (sliderRow) preview.appendChild(sliderRow);
}

function wireDivide() {
  el('divide-clear').onclick = () => { divideCuts.clear(); renderDivide(); };

  el('divide-go').onclick = async () => {
    if (!dividing || !divideCuts.size) return;
    const finish = progress.start('Dividing');
    try {
      const divide = divideMode === 'pages' ? library.fragmentPages : library.fragmentBook;
      const made = await divide(dividing.book.id, [...divideCuts], {
        name: library.displayTitle(dividing.book),
        onProgress: finish.step,
      });
      dividing = null;
      divideCuts = new Set();
      dividePages.release();
      await refreshShelf();
      // Back to where it was asked for, not out to the shelf.
      back();
      toast(`Divided into ${made.length} parts — the original is still here`, 7000, { kind: 'done' });
    } catch (error) {
      finish.fail();
      toast(error.message || 'That book could not be divided', 6000, { kind: 'failed' });
    } finally {
      finish();
    }
  };
}

/* ── taking things out of a book ──────────────────────────────────────────
 *
 * Dividing cuts a book into books. This takes content out and keeps the
 * book, which is the other half of the same need and the one that was
 * missing: a download arrives with things attached that are not the work --
 * a scanlator's credit page in front of every chapter, the advertisement
 * spread bound into a volume, the duplicated scan, the sample chapter for a
 * different series.
 *
 * Picking those out is a different gesture from placing a cut. A cut is one
 * position chosen carefully; this is a handful of pages recognised on sight,
 * scattered through six hundred. So it is a grid of the pages themselves
 * rather than a list of their names, and the pages that repeat -- the first
 * of every chapter, the last of every chapter -- can be taken in one tap
 * instead of forty.
 */

let removing = null;                    // what inspect() found
let removePicked = new Set();
let removeMode = 'pages';
/* Thumbnails live only as long as the screen does. */
const removeThumbs = blobs.urlCache();

/* Where Take out was opened from: 'reader' when it was the book being read,
 * so finishing goes back to reading it rather than leaving it. */
let removeOrigin = null;

/**
 * @param options.from   'reader' when opened from the book being read
 * @param options.focus  the row to open at, as an index into what is shown
 * @param options.pick   rows to start with picked
 */
async function openRemove(book, mode, { from = null, focus = null, pick = null } = {}) {
  let look;
  try {
    look = await trim.inspect(book.id);
  } catch (error) {
    return toast(error.message || 'That book could not be opened');
  }

  if (!look.canChapters && !look.canPages) {
    return toast('There is nothing in that book to take out');
  }

  /* Pages for a book of pictures, chapters for a book of words.
   *
   * A "page" of prose is a paragraph, and a novel has tens of thousands of
   * them: offered first, that was a list nobody could use and a screen that
   * took so long to draw the app looked frozen. The chapters are what is
   * wanted out of a novel; the paragraphs are still a tap away. */
  const pictured = look.pages.filter((page) => page.picture).length;
  const mostlyPictures = look.pages.length > 0 && pictured * 2 >= look.pages.length;
  removeMode = mode || (look.canPages && (mostlyPictures || !look.canChapters) ? 'pages' : 'chapters');
  if (removeMode === 'pages' && !look.canPages) removeMode = 'chapters';
  if (removeMode === 'chapters' && !look.canChapters) removeMode = 'pages';

  removing = look;
  removeOrigin = from;
  removePicked = new Set(pick || []);
  removeShown = null;
  removeThumbs.release();
  renderRemove({ around: focus });
  await show('remove');
  // Opened at the part of the book that was on screen, not at page one of six
  // hundred.
  if (focus != null) {
    const row = el('remove-body').querySelector(`[data-at="${focus}"]`);
    if (row) el('remove-body').scrollTop = Math.max(0, row.offsetTop - el('remove-body').clientHeight / 3);
  }
}

/** Which of the two things can be taken out, offered only where both can --
 *  and, beside them, every picture but the cover, where there are any. */
function renderRemoveModes() {
  const row = el('remove-mode');
  row.innerHTML = '';
  const both = removing.canChapters && removing.canPages;
  const pictures = removing.canPages ? trim.picturesButCover(removing.pages, removing.book) : { picked: [], inText: 0 };
  if (!both && !pictures.picked.length) { row.hidden = true; return; }
  row.hidden = false;

  for (const [mode, text] of both ? [['pages', 'Pages'], ['chapters', 'Chapters']] : []) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.textContent = text;
    chip.setAttribute('aria-pressed', String(removeMode === mode));
    chip.onclick = () => {
      if (removeMode === mode) return;
      removeMode = mode;
      // A pick is a position in one list or the other; they do not carry over.
      removePicked = new Set();
      removeShown = null;
      renderRemove();
    };
    row.appendChild(chip);
  }

  /* Every picture but the cover: picked as pages, then asked about exactly
   * as any other picking is -- the same preview, the same Take out, the same
   * put back. Nothing goes at this tap. */
  if (pictures.picked.length) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.id = 'remove-pictures';
    chip.textContent = 'All pictures but the cover';
    chip.onclick = () => {
      removeMode = 'pages';
      removePicked = new Set(pictures.picked);
      removeShown = null;
      renderRemove();
      if (pictures.inText) {
        toast(`${pictures.inText} picture${pictures.inText === 1 ? ' sits' : 's sit'} in among words and stay${pictures.inText === 1 ? 's' : ''} — taking ${pictures.inText === 1 ? 'its page' : 'their pages'} would take the words`, 6000);
      }
      askAboutRemoval();
    };
    row.appendChild(chip);
  }
}

/**
 * Ways of picking that would otherwise be forty taps.
 *
 * The credit page at the front of every chapter is the single most common
 * thing anybody wants out of a comic, and picking it out by hand across
 * thirty volumes is the kind of job people give up on halfway through.
 */
function renderRemovePicks() {
  const row = el('remove-picks');
  row.innerHTML = '';

  const total = removeMode === 'pages' ? removing.pages.length : removing.rows.length;

  const pick = (text, run, title) => {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.textContent = text;
    if (title) chip.title = title;
    chip.onclick = () => { run(); renderRemove(); };
    row.appendChild(chip);
  };

  if (removeMode === 'pages') {
    const byChapter = new Map();
    removing.pages.forEach((page) => {
      if (!byChapter.has(page.chapterIndex)) byChapter.set(page.chapterIndex, []);
      byChapter.get(page.chapterIndex).push(page.at);
    });

    if (byChapter.size > 1) {
      pick('First of each chapter', () => {
        removePicked = new Set([...byChapter.values()].map((ats) => ats[0]));
      }, 'The credit page, usually');
      pick('Last of each chapter', () => {
        removePicked = new Set([...byChapter.values()].map((ats) => ats[ats.length - 1]));
      });
    }
  }

  pick('Invert', () => {
    const next = new Set();
    for (let at = 0; at < total; at++) if (!removePicked.has(at)) next.add(at);
    removePicked = next;
  });

  const note = document.createElement('span');
  note.className = 'muted';
  note.style.cssText = 'font-size:11px;align-self:center;margin-left:4px';
  note.textContent = 'Tap to pick';
  row.appendChild(note);
}

/* ── long lists, a stretch at a time ─────────────────────────────────────
 *
 * The lists on these screens can be enormous: every page of a long comic, or
 * every paragraph of a novel -- twenty-four thousand rows for one web novel,
 * which is a quarter of a million elements built in one go and built again
 * on every tap. On a phone the app simply stopped. So a list shows a stretch
 * of rows and adds the next as it is scrolled to, and opens at the stretch
 * that was asked for rather than at the top.
 */
const STRETCH = 120;

/** The rows to draw: the stretch already shown, or one around `around`. */
function stretchOf(shown, total, around = null) {
  let { from, to } = shown || { from: 0, to: 0 };
  if (!shown || (around != null && (around < from || around >= to))) {
    from = around == null ? 0 : Math.max(0, around - 40);
    to = from + STRETCH;
  }
  from = Math.max(0, Math.min(from, total - 1));
  to = Math.min(total, Math.max(to, from + Math.min(STRETCH, total)));
  return { from, to };
}

/**
 * The control at the bottom of a stretch: shows the next one when tapped, or
 * by itself when it is scrolled near.
 */
function moreRows(scroller, holder, { left, add }) {
  const more = document.createElement('button');
  more.className = 'list-more';
  const label = () => { more.textContent = `Show more · ${left()} after these`; };
  label();

  let watch = null;
  const extend = () => {
    add(more);
    if (left() <= 0) {
      watch?.disconnect();
      more.remove();
      return;
    }
    label();
    // Looked at again, so a stretch too short to push it out of reach is
    // followed by the next straight away.
    if (watch) { watch.unobserve(more); watch.observe(more); }
  };
  more.onclick = extend;

  if (typeof IntersectionObserver === 'function') {
    watch = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) extend();
    }, { root: scroller, rootMargin: '600px' });
    watch.observe(more);
  }
  holder.appendChild(more);
  return more;
}

/** The control at the top of a stretch that does not start at the beginning. */
function earlierRows(scroller, count, show) {
  const earlier = document.createElement('button');
  earlier.className = 'list-more';
  earlier.textContent = `Show ${Math.min(STRETCH, count)} before these · ${count} in all`;
  earlier.onclick = () => {
    // Kept still: the rows added above should not shove the one in view away.
    const first = earlier.nextElementSibling;
    const at = first?.dataset.at;
    const top = first ? first.getBoundingClientRect().top : 0;
    show();
    const again = at != null ? scroller.querySelector(`[data-at="${at}"]`) : null;
    if (again) scroller.scrollTop += again.getBoundingClientRect().top - top;
  };
  return earlier;
}

let removeShown = null;         // { from, to }: the rows of the list on screen

function renderRemove({ around = null } = {}) {
  if (!removing) return;
  const { book } = removing;
  const body = el('remove-body');
  body.innerHTML = '';

  const pages = removeMode === 'pages';
  const rows = pages ? removing.pages : removing.rows;
  const allPictures = pages && rows.every((row) => row.picture);
  const noun = pages ? (allPictures ? 'pages' : 'sections') : 'chapters';

  renderRemoveModes();
  renderRemovePicks();

  el('remove-of').textContent = `${library.displayTitle(book)} · ${rows.length} ${noun}`;

  if (removing.history.length) body.appendChild(removeHistory());

  const how = document.createElement('p');
  how.className = 'muted';
  how.style.cssText = 'font-size:12px;line-height:1.5;margin:0 0 10px';
  how.textContent = allPictures
    ? 'Tap a page to pick it, or the glass to see it full size. Nothing goes until you confirm, and it can be put back afterwards.'
    : `Tap ${noun === 'chapters' ? 'a chapter' : 'one'} to pick it, or the glass to read a little of it. `
      + 'Nothing goes until you confirm, and it can be put back afterwards.';
  body.appendChild(how);

  /* A grid of the pages for a comic, a list of names for anything else.
   *
   * A page of a comic has no name worth reading and is recognised on sight in
   * a moment; a chapter of prose is the other way round. Showing both the
   * same way means one of them is useless. */
  const holder = document.createElement('div');
  holder.className = allPictures ? 'remove-grid' : 'remove-list';
  const make = (at) => (allPictures ? removeCell(rows[at], at) : removeLine(rows[at], at, pages));

  removeShown = stretchOf(removeShown, rows.length, around);
  const { from, to } = removeShown;
  if (from > 0) {
    holder.appendChild(earlierRows(body, from, () => {
      removeShown = { from: Math.max(0, from - STRETCH), to: removeShown.to };
      renderRemove();
    }));
  }
  for (let at = from; at < to; at++) holder.appendChild(make(at));
  if (to < rows.length) {
    moreRows(body, holder, {
      left: () => rows.length - removeShown.to,
      add: (more) => {
        const end = Math.min(rows.length, removeShown.to + STRETCH);
        const batch = document.createDocumentFragment();
        for (let at = removeShown.to; at < end; at++) batch.appendChild(make(at));
        holder.insertBefore(batch, more);
        removeShown = { from: removeShown.from, to: end };
      },
    });
  }
  body.appendChild(holder);
  removeFooter();
}

/** The footer's count and buttons, which are all a pick changes. */
function removeFooter() {
  if (!removing) return;
  const total = (removeMode === 'pages' ? removing.pages : removing.rows).length;
  const left = total - removePicked.size;
  el('remove-count').textContent = removePicked.size
    ? `${removePicked.size} out · ${left} left`
    : `Nothing picked`;
  el('remove-go').disabled = removePicked.size === 0 || left === 0;
  el('remove-none').disabled = removePicked.size === 0;
}

/** A page of a comic, as the page. */
function removeCell(page, at) {
  const cell = document.createElement('button');
  cell.className = 'remove-cell';
  cell.dataset.at = String(at);
  cell.setAttribute('aria-pressed', String(removePicked.has(at)));
  cell.onclick = () => { toggleRemove(at); };

  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  cell.appendChild(img);

  const number = document.createElement('span');
  number.className = 'remove-number';
  number.textContent = String(at + 1);
  cell.appendChild(number);

  /* A separate target for looking, because tapping the page picks it.
   *
   * One gesture cannot mean both "I want to see this" and "remove this", and
   * making the tap open a viewer would turn picking forty credit pages into
   * forty viewers to dismiss. */
  const look = document.createElement('span');
  look.className = 'remove-look-btn';
  look.title = 'Look at this page';
  look.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/>'
    + '<path d="M20 20l-4.6-4.6"/></svg>';
  look.onclick = (event) => {
    event.stopPropagation();     // not a pick
    openRemoveLook(at);
  };
  cell.appendChild(look);

  /* Decoded when it comes into view, not all six hundred at once.
   *
   * A volume of three hundred pages is three hundred decodes, and doing them
   * on render is a screen that does not appear for several seconds on a
   * mid-range phone. Where there is no observer to lean on -- an old WebView,
   * or a test -- they are all drawn immediately, which is slow rather than
   * broken. */
  const blob = page.picture ? removing.pictures.get(page.picture) : null;
  const draw = () => { if (blob) img.src = removeThumbs.url(page.picture, blob, blob.size); };

  if (typeof IntersectionObserver === 'function') {
    const watch = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      draw();
      watch.disconnect();
    }, { rootMargin: '400px' });
    watch.observe(cell);
  } else {
    draw();
  }

  return cell;
}

/** A chapter, or a paragraph of prose, as a line of text. */
function removeLine(row, at, pages) {
  const line = document.createElement('button');
  line.className = 'remove-row';
  line.dataset.at = String(at);
  line.setAttribute('aria-pressed', String(removePicked.has(at)));
  line.onclick = () => { toggleRemove(at); };

  const label = pages
    ? (row.picture
      ? `Page ${at + 1}${row.chapterTitle ? ` · ${row.chapterTitle}` : ''}`
      : (row.text.slice(0, 70) || `Section ${at + 1}`))
    : row.title;

  const note = pages
    ? (row.picture ? (row.chapterTitle || 'page') : `${row.text.split(/\s+/).filter(Boolean).length} words`)
    : [row.pages === 1 ? '1 page' : `${row.pages} pages`,
      row.pictures ? `${row.pictures} pictures` : null,
      row.words ? `${row.words} words` : null].filter(Boolean).join(' · ');

  line.innerHTML = `<span class="remove-tick"></span>`
    + `<span class="col"><b>${escapeText(label)}</b><small>${escapeText(note)}</small></span>`;

  // The same split as the grid: tapping the row picks it, the glass looks at
  // it. A chapter called "Chapter 41" and an afterword called "Chapter 41"
  // are the same row until you read a paragraph of either.
  const look = document.createElement('span');
  look.className = 'remove-look-btn inline';
  look.title = 'Look at this';
  look.innerHTML = '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/>'
    + '<path d="M20 20l-4.6-4.6"/></svg>';
  look.onclick = (event) => { event.stopPropagation(); openRemoveLook(at); };
  line.appendChild(look);

  return line;
}

/**
 * Hold, then drag: every item the finger passes is set the way the first one
 * went, and dragging back puts them as they were.
 *
 * For lists and grids alike. Items are told apart by their data-at, and the
 * run is every index between the first item and the one under the finger --
 * across a grid that is whole rows at a time, as a run of pages is. Near the
 * top or bottom edge the view scrolls on by itself.
 *
 * @param host      the element holding the items (they may come and go)
 * @param scroller  what scrolls
 * @param item      selector for an item
 * @param ignore    selector for parts of an item that are not for picking
 * @param picked    (at) => whether it is picked
 * @param set       (at, value) => pick or unpick it
 * @param changed   () => after a run of changes
 */
function dragToPick({ host, scroller, item, ignore = null, picked, set, changed }) {
  let timer = null;
  let startX = 0;
  let startY = 0;
  let paint = null;     // { value, from, was: Map(at -> picked), x, y }
  let endedAt = 0;
  let creep = null;
  const itemAt = (target) => {
    const found = target?.closest?.(item);
    return found && host.contains(found) ? found : null;
  };
  const atOf = (node) => Number(node.dataset.at);

  const paintTo = (to) => {
    const [low, high] = paint.from < to ? [paint.from, to] : [to, paint.from];
    for (let at = low; at <= high; at += 1) {
      if (!paint.was.has(at)) paint.was.set(at, picked(at));
      if (picked(at) !== paint.value) set(at, paint.value);
    }
    // Dragged back over: those outside the run go back to how they were.
    for (const [at, was] of paint.was) {
      if ((at < low || at > high) && picked(at) !== was) set(at, was);
    }
    changed();
  };
  const under = () => {
    const node = itemAt(document.elementFromPoint(paint.x, paint.y));
    return node ? atOf(node) : null;
  };
  const creepOn = () => {
    creep = null;
    if (!paint) return;
    const box = scroller.getBoundingClientRect();
    const edge = 72;
    let by = 0;
    if (paint.y < box.top + edge) by = -Math.ceil((box.top + edge - paint.y) / 6);
    else if (paint.y > box.bottom - edge) by = Math.ceil((paint.y - (box.bottom - edge)) / 6);
    if (!by) return;
    scroller.scrollTop += by;
    const at = under();
    if (at !== null) paintTo(at);
    creep = requestAnimationFrame(creepOn);
  };
  const end = () => {
    clearTimeout(timer);
    timer = null;
    if (creep) cancelAnimationFrame(creep);
    creep = null;
    if (!paint) return false;
    paint = null;
    host.classList.remove('painting');
    endedAt = Date.now();
    return true;
  };

  host.addEventListener('touchstart', (e) => {
    const node = itemAt(e.target);
    if (!node || e.touches.length !== 1 || (ignore && e.target.closest(ignore))) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const from = atOf(node);
      paint = { value: !picked(from), from, was: new Map(), x: startX, y: startY };
      host.classList.add('painting');
      paintTo(from);
    }, 380);
  }, { passive: true });

  // Not passive: once a drag is picking, it must not also scroll.
  host.addEventListener('touchmove', (e) => {
    const touch = e.touches[0];
    if (timer && (Math.abs(touch.clientX - startX) > 10 || Math.abs(touch.clientY - startY) > 10)) {
      clearTimeout(timer);
      timer = null;
    }
    if (!paint) return;
    if (e.cancelable) e.preventDefault();
    paint.x = touch.clientX;
    paint.y = touch.clientY;
    const at = under();
    if (at !== null) paintTo(at);
    if (!creep) creep = requestAnimationFrame(creepOn);
  }, { passive: false });

  const lift = (e) => { if (end() && e.cancelable) e.preventDefault(); };
  host.addEventListener('touchend', lift);
  host.addEventListener('touchcancel', lift);
  // The system's own long press -- a menu, a picture to save -- is this one's.
  host.addEventListener('contextmenu', (e) => { if (itemAt(e.target)) e.preventDefault(); });
  // And the tap a browser may still make of the lift is not a pick.
  host.addEventListener('click', (e) => {
    if (Date.now() - endedAt < 350 && itemAt(e.target)) { e.stopPropagation(); e.preventDefault(); }
  }, true);
}

/* A pick changes one row and the footer, so that is all that is redrawn --
   not the list, which on a long book was the whole of the delay. */
function toggleRemove(at) {
  if (removePicked.has(at)) removePicked.delete(at);
  else removePicked.add(at);
  const row = el('remove-body').querySelector(`[data-at="${at}"]`);
  if (row) row.setAttribute('aria-pressed', String(removePicked.has(at)));
  else renderRemove({ around: at });
  removeFooter();
}

/* ── looking at one of them properly ─────────────────────────────────────
 *
 * A thumbnail is enough to find a page and not enough to be sure about it: a
 * scanlator's credit page and the first page of a chapter are the same shape
 * at that size, and so are two consecutive pages of the same spread. The
 * whole reason to preview a removal is to be able to trust it, and a grid of
 * eighty-pixel pictures cannot be trusted.
 *
 * So one of them can be opened full size and stepped through from there,
 * picked or unpicked on the way -- which is also the fastest way to go
 * through a volume: look, decide, next.
 */
let looking = null;          // { of: [at,…], cursor }

function openRemoveLook(at, only = null) {
  if (!removing) return;
  const total = (removeMode === 'pages' ? removing.pages : removing.rows).length;

  /* What it steps through: the picked ones when it was opened from the
   * confirmation, which is a review of a decision already made, and the whole
   * book when it was opened from a page, which is making the decision. */
  const of = only && only.length ? [...only] : Array.from({ length: total }, (_, n) => n);
  const cursor = Math.max(0, of.indexOf(at));

  looking = { of, cursor: cursor === -1 ? 0 : cursor };
  paintRemoveLook();
  el('remove-look').hidden = false;
}

function closeRemoveLook() {
  // Back at the one last looked at, which may be far from where it started.
  const last = looking ? looking.of[looking.cursor] : null;
  looking = null;
  el('remove-look').hidden = true;
  renderRemove({ around: last });
}

function paintRemoveLook() {
  if (!looking) return;
  const at = looking.of[looking.cursor];
  const pages = removeMode === 'pages';
  const row = (pages ? removing.pages : removing.rows)[at];
  if (!row) return closeRemoveLook();

  const stage = el('remove-look-stage');
  stage.innerHTML = '';

  const href = row.picture || row.pictureHrefs?.[0] || null;
  const blob = href ? removing.pictures.get(href) : null;

  // Covering part of a page is often what was wanted instead of taking the
  // whole page out -- one panel, not the chapter's opening spread.
  el('remove-look-redact').hidden = !blob;

  if (blob) {
    const img = document.createElement('img');
    img.src = removeThumbs.url(href, blob, blob.size);
    img.alt = '';
    stage.appendChild(img);
  } else {
    /* Prose, which is the other half of this: an afterword and a chapter are
     * indistinguishable by name, and a paragraph of either tells you which
     * one you are looking at. */
    const text = document.createElement('p');
    text.className = 'look-text';
    text.textContent = pages
      ? (row.text || 'Nothing to show for this one')
      : (row.extract || row.preview || 'Nothing to show for this one');
    stage.appendChild(text);
  }

  const label = pages
    ? `Page ${at + 1} of ${removing.pages.length}${row.chapterTitle ? ` · ${row.chapterTitle}` : ''}`
    : `${row.title} · ${[row.pages === 1 ? '1 page' : `${row.pages} pages`,
      row.pictures ? `${row.pictures} pictures` : null,
      row.words ? `${row.words} words` : null].filter(Boolean).join(' · ')}`;

  el('remove-look-caption').textContent = looking.of.length < (pages ? removing.pages : removing.rows).length
    ? `${label} · ${looking.cursor + 1} of ${looking.of.length} picked`
    : label;

  el('remove-look-prev').disabled = looking.cursor === 0;
  el('remove-look-next').disabled = looking.cursor >= looking.of.length - 1;

  // The same button says both things, so there is one place to look and one
  // place to press.
  const picked = removePicked.has(at);
  const pick = el('remove-look-pick');
  pick.textContent = picked ? 'Keep it' : 'Take this out';
  pick.className = picked ? 'btn ghost' : 'btn danger';
}

function stepRemoveLook(by) {
  if (!looking) return;
  const to = looking.cursor + by;
  if (to < 0 || to >= looking.of.length) return;
  looking.cursor = to;
  paintRemoveLook();
}

/* ── blacking out part of a picture ──────────────────────────────────────
 *
 * Each shape is drawn by tapping points round what is to be covered -- three
 * for a triangle, six for a six-sided shape, as many as it takes -- and
 * filled in with "Black out shape" (or a tap back on the first point). The
 * shapes are painted into the picture on Save -- the book's copy is
 * replaced, so the edit goes wherever the book goes. redact.js does the
 * geometry, the painting and the bookkeeping; this is the editor around it.
 *
 * Pressing a point and holding lets it be slid into place before letting go,
 * with the loupe showing what is under the finger. Once filled, a shape is
 * chosen, and each point -- or the middle of an edge, which moves the whole
 * edge -- can be dragged to fit. Pressing inside a shape chooses it again
 * later; dragging from inside moves it.
 *
 * The editor always shows the original with every shape drawn over it, never
 * the last saved edit: clearing every shape and saving is the picture as it
 * came.
 */

let redacting = null;
const redactUrls = blobs.pool();

/** How near a finger has to be to a corner or an edge to take hold of it, in screen pixels. */
const REDACT_REACH = 26;

/** The picture's own size, from the record where it was measured, or by loading it. */
function measureRedact(img, url) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 10000);
    img.onload = () => { clearTimeout(timer); resolve({ width: img.naturalWidth, height: img.naturalHeight }); };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = url;
  });
}

async function openRedact(bookId, href) {
  const image = await store.get('images', [bookId, href]);
  if (!image?.blob) {
    toast('That picture is no longer in the book', 4000, { kind: 'failed' });
    return;
  }
  const original = image.original || image.blob;

  redactUrls.release();
  const img = el('redact-img');
  const url = redactUrls.url(original);
  const loaded = measureRedact(img, url);

  let width = image.width;
  let height = image.height;
  if (!width || !height) {
    const got = await loaded;
    if (!got || !got.width || !got.height) {
      redactUrls.release();
      toast('That picture could not be opened for editing', 5000, { kind: 'failed' });
      return;
    }
    ({ width, height } = got);
  }

  if (redact.tooLarge(width, height)) {
    redactUrls.release();
    toast(`That picture is ${width}×${height} — too large for a phone to edit in one piece`, 6000, { kind: 'failed' });
    return;
  }

  const edits = redact.normalise(JSON.parse(JSON.stringify(image.edits || [])));
  redacting = {
    bookId, href, image, width, height, url,
    shapes: edits,
    saved: JSON.parse(JSON.stringify(edits)),
    past: [], future: [],   // { shapes, pending } as they were, for Undo and Redo
    tool: 'panel', colour: 'black', zoom: 1,
    textSize: 0,      // the size the next piece of text is lettered at
    editing: null,    // the text being typed: { before }
    pending: [],      // corners pressed so far for the next panel
    chosen: -1,       // the panel being adjusted
    drag: null,
    warn: '',
    busy: false,
  };

  // The record's numbers were measured once, by the reel; the picture itself
  // is the authority, and a disagreement is corrected before anything is drawn.
  loaded.then((got) => {
    const r = redacting;
    if (!r || r.href !== href || !got?.width) return;
    if ((got.width !== r.width || got.height !== r.height) && !r.shapes.length) {
      r.width = got.width;
      r.height = got.height;
      layoutRedact();
      paintRedact();
    }
  });

  el('redact-svg').setAttribute('viewBox', `0 0 ${width} ${height}`);
  el('redact-leave').hidden = true;
  el('redact-loupe').hidden = true;
  el('redact-save').disabled = false;
  el('redact-restore').hidden = !redact.isEdited(image);
  el('redact').hidden = false;
  el('redact-text').hidden = true;
  setRedactTool('panel');
  setRedactColour('black');
  el('redact-zoom').textContent = '1×';
  layoutRedact();
  paintRedact();
}

function closeRedact() {
  redacting = null;
  redactFingers.clear();
  redactIdle.clear();
  redactPan = null;
  el('redact-text').hidden = true;
  el('redact').hidden = true;
  el('redact-leave').hidden = true;
  el('redact-loupe').hidden = true;
  el('redact-svg').innerHTML = '';
  el('redact-img').removeAttribute('src');
  redactUrls.release();
}

function redactChanged() {
  if (redacting) finishText();
  return !!redacting && (redacting.pending.length > 0
    || !redact.sameShapes(redacting.shapes, redacting.saved));
}

/** Cancel, or the back gesture: straight out if nothing was marked, asked if something was. */
function leaveRedact() {
  if (!redacting) return;
  if (redactChanged()) el('redact-leave').hidden = false;
  else closeRedact();
}

/**
 * The picture at the size of the stage, times the zoom.
 *
 * Fitted whole, except a strip far taller than it is wide -- a webtoon
 * chapter -- which fitted whole is a line down the middle of the screen. That
 * is fitted to the width and scrolled with Move instead.
 */
function layoutRedact() {
  const r = redacting;
  if (!r) return;
  const stage = el('redact-stage');
  const frame = el('redact-frame');
  const roomW = Math.max(1, stage.clientWidth - 16);
  const roomH = Math.max(1, stage.clientHeight - 16);

  // Kept centred on what was in the middle of the screen before the zoom.
  const midX = stage.scrollWidth ? (stage.scrollLeft + stage.clientWidth / 2) / stage.scrollWidth : 0.5;
  const midY = stage.scrollHeight ? (stage.scrollTop + stage.clientHeight / 2) / stage.scrollHeight : 0.5;

  let fit = Math.min(roomW / r.width, roomH / r.height);
  if (r.height / r.width > 3) fit = roomW / r.width;
  if (!Number.isFinite(fit) || fit <= 0) fit = 1;

  frame.style.width = `${Math.round(r.width * fit * r.zoom)}px`;
  frame.style.height = `${Math.round(r.height * fit * r.zoom)}px`;
  el('redact-svg').setAttribute('viewBox', `0 0 ${r.width} ${r.height}`);

  stage.scrollLeft = midX * stage.scrollWidth - stage.clientWidth / 2;
  stage.scrollTop = midY * stage.scrollHeight - stage.clientHeight / 2;
  paintRedact();
}

/** Picture pixels to one screen pixel, so handles are the same size at every zoom. */
function redactScale() {
  const r = redacting;
  const rect = el('redact-svg').getBoundingClientRect();
  return rect.width ? r.width / rect.width : 1;
}

function paintRedact() {
  const r = redacting;
  if (!r) return;
  const scale = redactScale();
  const svg = el('redact-svg');
  const parts = r.shapes.map((shape, at) => {
    const drawn = redact.svgFor(shape);
    return redact.isPolygon(shape)
      ? drawn.replace('<polygon ', `<polygon class="panel${at === r.chosen ? ' chosen' : ''}" `)
      : drawn;
  });

  const chosen = r.shapes[r.chosen];
  if (redact.isText(chosen)) {
    // A box round it, a little clear of the letters.
    const box = redact.textBox(chosen);
    const pad = 4 * scale;
    parts.push(`<rect class="outline" x="${box.x - pad}" y="${box.y - pad}" width="${box.w + pad * 2}" height="${box.h + pad * 2}"/>`);
  } else if (redact.isPolygon(chosen)) {
    const pts = chosen.points.map(([x, y]) => `${x},${y}`).join(' ');
    parts.push(`<polygon class="outline" points="${pts}"/>`);
    for (const [x, y] of redact.edgeMiddles(chosen.points)) {
      parts.push(`<circle class="edge" cx="${x}" cy="${y}" r="${6 * scale}"/>`);
    }
    for (const [x, y] of chosen.points) {
      parts.push(`<circle class="corner" cx="${x}" cy="${y}" r="${10 * scale}"/>`);
    }
  } else if (chosen) {
    // An oval or brush stroke from the first version: it can be chosen and
    // deleted, though not reshaped.
    parts.push(redact.svgFor(chosen).replace(/fill="[^"]*"/, 'class="outline"'));
  }

  const n = r.pending.length;
  if (n && !(r.drag?.kind === 'aim' && !r.drag.text)) {
    // The outline as it will be filled: joined so that it never crosses.
    const pts = redact.outline(r.pending).map(([x, y]) => `${x},${y}`).join(' ');
    if (n >= 3) parts.push(`<polygon class="preview" points="${pts}"/>`);
    if (n > 1) parts.push(`<polygon class="pending" points="${pts}"/>`);
  }
  if (n) {
    // Small, however close together: each is where a finger was let go.
    r.pending.forEach(([x, y]) => {
      parts.push(`<circle class="placed" cx="${x}" cy="${y}" r="${5 * scale}"/>`);
    });
  }

  // Where the point being aimed will land when the finger is let go.
  const aim = r.drag?.kind === 'aim' ? r.drag.aim : null;
  if (aim) {
    const [ax, ay] = aim;
    // The outline as it will be with this point in it.
    if (n && !r.drag.text) {
      const next = redact.outline([...r.pending, aim]);
      const pts = next.map(([x, y]) => `${x},${y}`).join(' ');
      if (next.length >= 3) parts.push(`<polygon class="preview" points="${pts}"/>`);
      parts.push(`<polygon class="closing" points="${pts}"/>`);
    }
    const arm = 14 * scale;
    parts.push(`<path class="aim" d="M${ax - arm} ${ay}H${ax - arm / 3}M${ax + arm / 3} ${ay}H${ax + arm}`
      + `M${ax} ${ay - arm}V${ay - arm / 3}M${ax} ${ay + arm / 3}V${ay + arm}"/>`);
    parts.push(`<circle class="aim-dot" cx="${ax}" cy="${ay}" r="${3 * scale}"/>`);
  }

  svg.innerHTML = parts.join('');
  svg.classList.toggle('editing', r.chosen >= 0);

  el('redact-undo').disabled = !r.past.length && !r.editing;
  el('redact-redo').disabled = !r.future.length;
  el('redact-clear').disabled = !r.shapes.length && !n;
  el('redact-delete').disabled = r.chosen < 0;

  // Kept in the layout when idle, never taken out of it: see the CSS.
  el('redact-shape').classList.toggle('idle', !n);
  el('redact-shape').setAttribute('aria-hidden', String(!n));
  el('redact-shape-cancel').disabled = !n;
  el('redact-shape-count').textContent = `${n} point${n === 1 ? '' : 's'}`;
  el('redact-confirm').disabled = n < 3;

  const words = r.shapes.filter((shape) => redact.isText(shape)).length;
  const count = r.shapes.length - words;
  const said = [
    count ? `${count} shape${count === 1 ? '' : 's'}` : '',
    words ? `${words} text${words === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  el('redact-caption').textContent = said.length ? `Black out · ${said.join(' · ')}` : 'Black out';

  let note;
  if (r.warn) note = r.warn;
  else if (r.tool === 'move') note = 'Drag to look around the picture.';
  else if (aim) note = 'Let go to place the point at the middle of the circle.';
  else if (r.editing) note = 'Type the text. Drag it to move it; Done when it is right.';
  else if (r.tool === 'text') note = 'Tap where the text goes — it is centred there. Tap text to change it.';
  else if (n && n < 3) {
    note = 'Keep placing points round what you want covered. Each lands where your finger lifts — slide to aim.';
  } else if (n) {
    note = 'Add more points, or tap Black out shape to fill it in.';
  } else if (redact.isText(chosen)) {
    note = 'Drag the text to move it.';
  } else if (r.chosen >= 0) {
    note = 'Drag a point, or the dot in the middle of an edge, to adjust. Drag inside to move it.';
  } else {
    note = 'Place points round what you want covered — as many as the shape needs. Each lands where your finger lifts.';
  }
  const notes = [note];
  if (r.zoom > 1 && r.tool !== 'move') notes.push('Two fingers move the picture.');
  if (r.image.animated || r.image.wasAnimated) {
    notes.push('This picture moves — saved, it keeps only its first frame.');
  }
  el('redact-hint').textContent = notes.join(' ');
}

/**
 * Fill in the shape being drawn.
 *
 * @returns whether there was one to fill.
 */
function confirmShape() {
  const r = redacting;
  if (!r || r.pending.length < 3) return false;
  const shape = redact.poly(r.pending, r.colour);
  if (redact.isTiny(shape)) {
    // The points stay: Undo takes back the last, or more can be added.
    r.warn = 'Those points cover almost nothing — place them round the outline of what to cover.';
    paintRedact();
    return false;
  }
  r.warn = '';
  remember(r);
  r.pending = [];
  r.shapes = [...r.shapes, shape];
  r.chosen = r.shapes.length - 1;
  r.picked = false;
  paintRedact();
  return true;
}

/* Undo and Redo go step by step through everything: a point placed, a shape
 * filled, adjusted, recoloured or deleted, text typed. Each step keeps the
 * shapes and the points of the shape being drawn as they were before it. */
const redactState = (r) => ({ shapes: r.shapes, pending: r.pending.map((p) => [...p]) });

/** The state before a step, kept for Undo; anything undone is now out of reach. */
function remember(r, before = redactState(r)) {
  r.past.push(before);
  if (r.past.length > 300) r.past.shift();
  r.future = [];
}

function backTo(r, state) {
  r.shapes = state.shapes;
  r.pending = state.pending.map((p) => [...p]);
  r.chosen = -1;
  r.picked = false;
  r.warn = '';
}

function undoRedact() {
  const r = redacting;
  if (!r || r.drag) return;
  finishText();
  if (!r.past.length) return;
  r.future.push(redactState(r));
  backTo(r, r.past.pop());
  paintRedact();
}

function redoRedact() {
  const r = redacting;
  if (!r || r.drag) return;
  finishText();
  if (!r.future.length) return;
  r.past.push(redactState(r));
  backTo(r, r.future.pop());
  paintRedact();
}

/** A change that Undo can take back. */
function changeRedact(next, chosen = -1, picked = false) {
  const r = redacting;
  r.picked = picked;
  remember(r);
  r.shapes = next;
  r.chosen = chosen;
  paintRedact();
}

/* ── text on the picture ───────────────────────────────────────────── */

let measureCtx = null;
/** A line's width in a font, measured as the canvas will letter it. */
function measureLine(line, font) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext?.('2d') || null;
  const guess = () => [...line].length * (parseFloat(font.split(' ')[1]) || 12) * 0.56;
  if (!measureCtx) return guess();
  measureCtx.font = font;
  const width = measureCtx.measureText?.(line)?.width;
  return Number.isFinite(width) ? width : guess();
}

/** A size to start at: about what a bubble in a page this size is lettered at. */
const startingTextSize = (r) => r.textSize
  || Math.max(redact.TEXT_MIN, Math.min(48, Math.round(Math.min(r.width, r.height) / 45)));

/** Open the text at `at` for typing; the step it makes is kept for Undo when done. */
function editText(at, { focus = false } = {}) {
  const r = redacting;
  const shape = r.shapes[at];
  if (!redact.isText(shape)) return;
  r.chosen = at;
  r.picked = true;
  if (!r.editing) r.editing = { before: redactState(r) };
  const input = el('redact-text-input');
  input.value = shape.text;
  paintTextSize(shape.size);
  el('redact-text').hidden = false;
  if (focus) setTimeout(() => input.focus(), 0);
  paintRedact();
}

/** New text, centred where the finger was let go. */
function placeText(x, y) {
  const r = redacting;
  const before = redactState(r);
  const size = startingTextSize(r);
  r.shapes = [...r.shapes, redact.text(x, y, '', size, r.colour, measureLine)];
  r.editing = { before };
  editText(r.shapes.length - 1, { focus: true });
}

/** The text being typed, changed, and drawn again. */
function retext(change) {
  const r = redacting;
  const shape = r?.shapes[r.chosen];
  if (!r?.editing || !redact.isText(shape)) return;
  const next = redact.measured({ ...shape, ...change }, measureLine);
  r.shapes = r.shapes.map((s, at) => (at === r.chosen ? next : s));
  paintRedact();
}

function paintTextSize(size) {
  el('redact-text-size').value = String(size);
  el('redact-text-size-n').textContent = `${size}px`;
}

function setTextSize(size) {
  const r = redacting;
  if (!r) return;
  const next = Math.max(redact.TEXT_MIN, Math.min(redact.TEXT_MAX, Math.round(size * 2) / 2));
  r.textSize = next;
  paintTextSize(next);
  retext({ size: next });
}

/**
 * Close the text being typed: kept as one step for Undo if it changed
 * anything, taken away if it says nothing.
 */
function finishText() {
  const r = redacting;
  if (!r?.editing) return;
  const { before } = r.editing;
  r.editing = null;
  el('redact-text').hidden = true;
  el('redact-text-input').blur();
  r.shapes = r.shapes.filter((shape) => !(redact.isText(shape) && redact.isTiny(shape)));
  if (r.chosen >= r.shapes.length || !redact.isText(r.shapes[r.chosen])) r.chosen = -1;
  if (!redact.sameShapes(r.shapes, before.shapes)) remember(r, before);
  paintRedact();
}

function setRedactTool(tool) {
  if (!redacting) return;
  finishText();
  redacting.tool = tool;
  redacting.drag = null;
  redacting.warn = '';
  el('redact-loupe').hidden = true;
  el('redact').dataset.tool = tool;
  for (const button of el('redact-tool').querySelectorAll('[data-tool]')) {
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  }
  paintRedact();
}

/** The colour for the next panel -- and for the chosen one, if there is one. */
function setRedactColour(colour) {
  const r = redacting;
  if (!r) return;
  r.colour = colour;
  for (const button of el('redact-colour').querySelectorAll('[data-colour]')) {
    button.setAttribute('aria-pressed', String(button.dataset.colour === colour));
  }
  // Recoloured only when it was picked out on purpose: the shape just
  // finished is chosen too, so its points can be adjusted, and choosing white
  // for the next one turned that one white as well.
  const chosen = r.picked ? r.shapes[r.chosen] : null;
  // Text being typed takes the colour as part of the typing.
  if (r.editing && redact.isText(chosen)) { retext({ colour }); return; }
  if (chosen && chosen.colour !== colour) {
    changeRedact(r.shapes.map((shape, at) => (at === r.chosen ? { ...shape, colour } : shape)), r.chosen, true);
  }
}

function redactPoint(event) {
  const r = redacting;
  const rect = el('redact-svg').getBoundingClientRect();
  return redact.toPicture(event.clientX, event.clientY, rect, r.width, r.height);
}

/**
 * The finger's surroundings, magnified, in the top corner away from it.
 *
 * The picture as it is underneath, without the panels: what is being lined
 * up with is the art's own border, and that is what a black panel over it
 * would hide.
 */
function showLoupe(event) {
  const r = redacting;
  const loupe = el('redact-loupe');
  const frame = el('redact-frame').getBoundingClientRect();
  const stage = el('redact-stage').getBoundingClientRect();
  if (!frame.width) { loupe.hidden = true; return; }
  const size = 120;
  const zoom = 2.5;
  // Off the picture, the loupe shows its edge, where the point is held.
  const fx = Math.max(0, Math.min(frame.width, event.clientX - frame.left));
  const fy = Math.max(0, Math.min(frame.height, event.clientY - frame.top));
  loupe.style.backgroundImage = `url("${r.url}")`;
  loupe.style.backgroundSize = `${frame.width * zoom}px ${frame.height * zoom}px`;
  loupe.style.backgroundPosition = `${size / 2 - fx * zoom}px ${size / 2 - fy * zoom}px`;
  const onLeft = event.clientX > stage.left + stage.width / 2;
  loupe.style.left = `${onLeft ? stage.left + 12 : stage.left + stage.width - size - 12}px`;
  loupe.style.top = `${stage.top + 12}px`;
  loupe.hidden = false;
}

/**
 * A finger on the picture.
 *
 * A point for a shape is placed where the finger is let go, not where it
 * landed: pressed, it shows the loupe and a cross where the point will go,
 * and sliding moves both, so it can be aimed exactly -- right beside the
 * last point if that is where it belongs. Nothing already placed is taken
 * hold of while a shape is being drawn; Undo takes back a point.
 */
/* ── two fingers move the picture ──────────────────────────────────────
 *
 * Zoomed in, the picture is larger than the screen, and switching to Move
 * and back for every look round broke up the marking. So two fingers on the
 * picture move it, in any tool: whatever the first finger had started -- a
 * point being aimed, a corner being dragged -- is let go as if it never
 * began, and the picture follows the middle of the two fingers until either
 * lifts. The finger left on the glass does nothing more until it lifts too.
 */
const redactFingers = new Map();   // pointerId -> { x, y }, on the picture now
let redactPan = null;              // { ids, mid, left, top }
const redactIdle = new Set();      // fingers that ended a pan and are still down

const fingersMiddle = (ids) => {
  const [a, b] = ids.map((id) => redactFingers.get(id));
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
};

/** Let go of whatever one finger had started, leaving things as they were. */
function dropRedactDrag(r) {
  const drag = r.drag;
  if (!drag) return;
  r.drag = null;
  if (drag.kind !== 'aim') r.shapes = drag.before.shapes;
  el('redact-loupe').hidden = true;
}

function startRedactPan(r) {
  dropRedactDrag(r);
  const ids = [...redactFingers.keys()].slice(-2);
  const stage = el('redact-stage');
  redactPan = { ids, mid: fingersMiddle(ids), left: stage.scrollLeft, top: stage.scrollTop };
  paintRedact();
}

function redactDown(event) {
  const r = redacting;
  if (!r || r.busy || r.tool === 'move') return;
  redactFingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  event.preventDefault();
  // A second finger: the picture is being moved, not marked.
  if (redactFingers.size >= 2) {
    try { el('redact-svg').setPointerCapture?.(event.pointerId); } catch { /* not every WebView can */ }
    if (!redactPan) startRedactPan(r);
    return;
  }
  if (r.drag || redactPan) return;
  /* Held by the picture's layer itself, not by what was under the finger:
   * a corner's handle is drawn again on every move, and the capture went
   * with the old one -- so a finger carried off the picture was lost, the
   * drag never ended, and nothing more could be marked. */
  try { el('redact-svg').setPointerCapture?.(event.pointerId); } catch { /* not every WebView can */ }

  const point = redactPoint(event);
  const reach = REDACT_REACH * redactScale();
  const here = [point.x, point.y];
  r.warn = '';

  const begin = (drag) => {
    r.drag = { pointer: event.pointerId, from: point, ...drag };
    if (drag.kind !== 'aim') {
      r.drag.before = redactState(r);
      r.drag.base = r.shapes[r.chosen];
      r.shapes = r.shapes.slice();
    }
    if (drag.kind !== 'whole') showLoupe(event);
    paintRedact();
  };

  // Text being typed: pressing it moves it; anywhere else closes it first.
  if (r.editing) {
    const on = redact.shapeAt(r.shapes, point, reach / 2);
    if (on === r.chosen) return begin({ kind: 'whole', keepTyping: true });
    finishText();
  }

  // Partway through a shape: every press aims the next point.
  if (r.pending.length && r.tool === 'panel') return begin({ kind: 'aim', aim: here });

  // A corner or edge of the chosen panel.
  const handle = redact.handleAt(r.shapes[r.chosen], point, reach);
  if (handle) return begin(handle);

  // A corner of any other panel chooses that panel and takes hold of it --
  // drawing shapes only: placing text beside a panel should not move it.
  if (r.tool === 'panel') {
    for (let at = r.shapes.length - 1; at >= 0; at -= 1) {
      const corner = redact.handleAt(r.shapes[at], point, reach);
      if (corner?.kind === 'corner') {
        r.chosen = at;
        r.picked = true;
        return begin(corner);
      }
    }
  }

  // Inside a shape or on text: choose it, and dragging moves it.
  const inside = redact.shapeAt(r.shapes, point, redact.isText(r.shapes[r.chosen]) ? reach / 2 : 0);
  if (inside >= 0 && (r.tool === 'panel' || redact.isText(r.shapes[inside]))) {
    r.chosen = inside;
    r.picked = true;
    const shape = r.shapes[inside];
    if (redact.isPolygon(shape) || redact.isText(shape)) return begin({ kind: 'whole', openText: redact.isText(shape) });
    paintRedact();
    return undefined;
  }

  // Anywhere else: aim the first point of a new shape, or where text goes.
  r.chosen = -1;
  r.picked = false;
  return begin({ kind: 'aim', aim: here, text: r.tool === 'text' });
}

function redactMove(event) {
  const r = redacting;
  if (r && redactFingers.has(event.pointerId)) {
    redactFingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  }
  if (r && redactPan) {
    if (!redactPan.ids.includes(event.pointerId)) return;
    if (event.cancelable) event.preventDefault();
    const mid = fingersMiddle(redactPan.ids);
    const stage = el('redact-stage');
    stage.scrollLeft = redactPan.left - (mid.x - redactPan.mid.x);
    stage.scrollTop = redactPan.top - (mid.y - redactPan.mid.y);
    return;
  }
  const drag = r?.drag;
  if (!drag || drag.pointer !== event.pointerId) return;
  if (event.cancelable) event.preventDefault();
  const point = redactPoint(event);
  if (drag.kind === 'aim') {
    drag.aim = [point.x, point.y];
  } else {
    drag.moved = true;
    r.shapes[r.chosen] = redact.moveHandle(drag.base, drag, drag.from, point, r.width, r.height);
  }
  if (drag.kind !== 'whole') showLoupe(event);
  paintRedact();
}

function redactUp(event) {
  const r = redacting;
  redactFingers.delete(event.pointerId);
  // The end of a pan: the other finger is let be until it lifts as well.
  if (redactPan) {
    if (!redactPan.ids.includes(event.pointerId)) return;
    for (const id of redactPan.ids) if (id !== event.pointerId) redactIdle.add(id);
    redactPan = null;
    if (r) paintRedact();
    return;
  }
  if (redactIdle.delete(event.pointerId)) return;
  const drag = r?.drag;
  if (!drag || drag.pointer !== event.pointerId) return;
  const cancelled = event.type === 'pointercancel';
  r.drag = null;
  el('redact-loupe').hidden = true;

  if (drag.kind === 'aim') {
    if (cancelled) { paintRedact(); return; }
    const [x, y] = drag.aim;
    if (drag.text) { placeText(x, y); return; }
    // The point lands where the finger let go -- however near the last --
    // and joins the outline where it fits, so it never crosses itself.
    remember(r);
    r.pending.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10]);
    paintRedact();
    return;
  }

  // An adjustment is one step for Undo, however many moves it took -- and
  // none at all if nothing moved. Text being typed keeps its moves with its
  // typing, as one step.
  const unmoved = cancelled || redact.sameShapes(r.shapes, drag.before.shapes);
  if (unmoved) r.shapes = drag.before.shapes;
  else if (!drag.keepTyping) remember(r, drag.before);
  // Text tapped, not dragged, opens to be typed into.
  if (drag.openText && unmoved && !cancelled) { editText(r.chosen, { focus: true }); return; }
  if (drag.openText && !unmoved) { paintRedact(); return; }
  paintRedact();
}

/* ── which picture to black out ─────────────────────────────────────────
 *
 * The editor was reachable only by opening a book, finding the image reel in
 * the reader's toolbar, opening a picture full size and spotting a button at
 * the bottom of it -- four steps, none of which said black out, and it could
 * not be found. So it has its own place: "Black out panels" in a book's menu
 * and at the top of the reel, both opening every picture in the book to pick
 * from. The editor opens over the list and comes back to it, so a run of
 * pages can be done one after another.
 */

let picking = null;               // { book, only, near }
const pickUrls = blobs.pool();

/**
 * @param options.only  just these pictures -- the ones on screen, from the reader
 * @param options.near  a chapter to open the list at
 */
async function openRedactPick(book, { only = null, near = null } = {}) {
  if (!book) return;
  picking = { book, only, near };
  el('redact-pick-of').textContent = only
    ? `${library.displayTitle(book)} · on this page`
    : library.displayTitle(book);
  el('redact-pick').hidden = false;
  el('redact-pick-body').scrollTop = 0;
  await paintRedactPick();
  if (near != null) {
    const target = el('redact-pick-body').querySelector(`[data-chapter="${near}"]`);
    if (target) el('redact-pick-body').scrollTop = Math.max(0, target.offsetTop - 60);
  }
}

function closeRedactPick() {
  picking = null;
  el('redact-pick').hidden = true;
  el('redact-pick-body').innerHTML = '';
  pickUrls.release();
}

async function paintRedactPick() {
  if (!picking) return;
  const body = el('redact-pick-body');
  const keep = body.scrollTop;
  const images = (await library.livePictures(picking.book.id))
    .filter((image) => image.blob && (!picking.only || picking.only.includes(image.href)))
    .sort((a, b) => (a.order || 0) - (b.order || 0));

  pickUrls.release();
  body.innerHTML = '';
  if (!images.length) {
    body.innerHTML = '<p class="muted" style="padding:24px 0">This book has no pictures to black out.</p>';
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'reel-grid';
  images.forEach((image, at) => {
    const figure = document.createElement('figure');
    figure.className = 'reel-item';
    figure.dataset.href = image.href;
    figure.dataset.chapter = String(image.chapterIndex || 0);
    figure.innerHTML = `
      ${redact.isEdited(image) ? '<span class="edited">BLACKED OUT</span>' : ''}
      <img src="${pickUrls.url(image.blob)}" alt="" loading="lazy">
      <figcaption>Picture ${at + 1} · ch. ${(image.chapterIndex || 0) + 1}</figcaption>`;
    figure.onclick = () => openRedact(picking.book.id, image.href);
    grid.appendChild(figure);
  });
  body.appendChild(grid);
  body.scrollTop = keep;
}

/* ── while reading ─────────────────────────────────────────────────────
 *
 * Two ways from the page to the editor, without leaving the book. A button in
 * the reader's toolbar takes the picture on screen -- straight to it when
 * there is one, a choice of them when a page holds several. And holding a
 * finger on a picture offers it: offered rather than opened, because a thumb
 * resting on a comic page is a long press too, and finding yourself in an
 * editor for having held the phone would be its own kind of broken.
 */

/** The toolbar button: the picture on screen, or a choice. */
function redactHere() {
  const book = reader.state.book;
  if (!book) return;
  const here = reader.picturesInView();
  if (here.length === 1) return openRedact(book.id, here[0]);
  if (here.length > 1) return openRedactPick(book, { only: here });
  toast('No picture on this page — pick one from the book', 3500);
  return openRedactPick(book, { near: reader.state.chapterIndex });
}

let chipTimer = null;
let chipHide = null;

function hideRedactChip() {
  clearTimeout(chipTimer);
  clearTimeout(chipHide);
  chipTimer = null;
  el('redact-chip').hidden = true;
}

/**
 * Take the held page out, from the page itself.
 *
 * The same confirmation as the Take out screen -- the page, shown, and what
 * goes with it -- over the book rather than instead of it, and back to
 * reading at the page after it once it is gone.
 */
async function removePageHere(href) {
  const book = reader.state.book;
  if (!book) return;
  let look;
  try {
    look = await trim.inspect(book.id);
  } catch (error) {
    return toast(error.message || 'That book could not be opened');
  }
  const page = look.pages.find((p) => p.picture === href);
  if (!page) {
    return toast('That picture is not a page on its own — use Take out to choose what goes', 5000);
  }
  removing = look;
  removeMode = 'pages';
  removePicked = new Set([page.at]);
  removeOrigin = 'reader';
  readerLanding = href;
  await askAboutRemoval();
}

/**
 * The toolbar's Take out: the whole screen of pages, opened at the page on
 * screen with nothing picked -- and back into the book when it is done.
 */
async function removeHere() {
  const book = reader.state.book;
  if (!book) return;
  const here = reader.picturesInView();
  readerLanding = here[0] || null;
  let look;
  try {
    look = await trim.inspect(book.id);
  } catch (error) {
    return toast(error.message || 'That book could not be opened');
  }
  if (look.canPages && here.length) {
    const pages = look.pages.filter((p) => here.includes(p.picture));
    const ats = pages.map((p) => p.at);
    // Opened at the page on screen, with nothing picked: the page you were
    // on is where you are, not what you want gone. (Holding a finger on a
    // page and choosing Take out is how one page is taken.)
    return openRemove(book, 'pages', {
      from: 'reader',
      focus: ats.length ? Math.min(...ats) : null,
    });
  }
  // Prose: the chapters, opened at this one.
  const mode = look.canChapters ? 'chapters' : 'pages';
  const focus = mode === 'chapters'
    ? look.rows.findIndex((row) => row.index === reader.state.chapterIndex)
    : look.pages.findIndex((p) => p.chapterIndex === reader.state.chapterIndex);
  return openRemove(book, mode, { from: 'reader', focus: focus >= 0 ? focus : null });
}

function wireRedactWhileReading() {
  el('redact-here').onclick = () => redactHere();
  el('remove-here').onclick = () => removeHere();

  const host = el('page-host');
  const chip = el('redact-chip');
  let pressX = 0;
  let pressY = 0;

  host.addEventListener('touchstart', (e) => {
    hideRedactChip();
    if (e.touches.length !== 1) return;
    const img = e.target.closest?.('img[data-img]');
    if (!img || !reader.state.book) return;
    pressX = e.touches[0].clientX;
    pressY = e.touches[0].clientY;
    const href = img.getAttribute('data-img');
    const bookId = reader.state.book.id;
    chipTimer = setTimeout(() => {
      chipTimer = null;
      // Saving it -- a GIF as the GIF it is -- beside the two ways of changing it.
      el('chip-save').onclick = () => {
        hideRedactChip();
        offerPicture(reader.state.images?.get(href), { title: reader.state.book?.title, href });
      };
      el('chip-redact').onclick = () => { hideRedactChip(); openRedact(bookId, href); };
      el('chip-remove').onclick = () => { hideRedactChip(); removePageHere(href); };
      // Above the finger, so the finger is not on top of it; kept on screen.
      chip.hidden = false;
      const width = chip.offsetWidth || 300;
      chip.style.left = `${Math.max(12, Math.min(window.innerWidth - width - 12, pressX - width / 2))}px`;
      chip.style.top = `${Math.max(12, pressY - 76)}px`;
      chipHide = setTimeout(hideRedactChip, 4000);
    }, 550);
  }, { passive: true });

  // Moving is scrolling or selecting, not holding.
  host.addEventListener('touchmove', (e) => {
    if (!chipTimer) return;
    const t = e.touches[0];
    if (Math.abs(t.clientX - pressX) > 10 || Math.abs(t.clientY - pressY) > 10) hideRedactChip();
  }, { passive: true });
  host.addEventListener('touchend', () => {
    if (chipTimer) { clearTimeout(chipTimer); chipTimer = null; }
  }, { passive: true });
  el('page-viewport').addEventListener('scroll', () => { if (!chip.hidden || chipTimer) hideRedactChip(); }, { passive: true });
  // Holding an image is not a request for the browser's own menu.
  host.addEventListener('contextmenu', (e) => {
    if (e.target.closest?.('img[data-img]')) e.preventDefault();
  });
}

/** Everything showing this picture is shown the new one. */
async function afterRedact(bookId, href, blob) {
  // The save has happened by now. Anything here failing is a picture on
  // screen left stale until it is next drawn -- not a failed save, and not
  // to be reported as one.
  try {
    await showRedacted(bookId, href, blob);
  } catch (error) {
    console.warn('Could not redraw the edited picture', error);
  }
}

async function showRedacted(bookId, href, blob) {
  reader.refreshPicture(bookId, href, blob);
  if (picking && picking.book.id === bookId) await paintRedactPick();
  if (current === 'reel' && reader.state.book?.id === bookId) {
    await screens.openReel(bookId, jumpToImage);
  }
  if (removing && removing.book.id === bookId && removing.pictures.has(href)) {
    removing.pictures.set(href, blob);
    if (looking) paintRemoveLook();
    else if (current === 'remove') renderRemove();
  }
}

async function saveRedact() {
  const r = redacting;
  if (!r || r.busy) return;
  finishText();
  // A shape with enough points to be one is what was meant; fewer is not
  // a shape yet, and saying so beats guessing at it.
  if (r.pending.length >= 3) confirmShape();
  if (r.pending.length) {
    r.warn = `That shape has only ${r.pending.length} point${r.pending.length === 1 ? '' : 's'} — add more, or Cancel shape, then save.`;
    paintRedact();
    return;
  }
  if (!redactChanged()) { closeRedact(); return; }

  r.busy = true;
  el('redact-save').disabled = true;
  const covering = r.shapes.length > 0;
  const done = progress.start(covering ? 'Blacking out a picture' : 'Putting a picture back');
  try {
    done.say(covering ? 'Painting it into the book' : 'Putting the original back', 0.3);
    const next = await redact.saveEdits(r.bookId, r.href, r.shapes);
    done.say(null, 1);
    closeRedact();
    await afterRedact(r.bookId, r.href, next.blob);
    toast(covering
      ? 'Blacked out. It is in the book itself now, and goes with it when it is exported — the original is kept, so it can be put back'
      : 'The picture is back as it was', 7000, { kind: 'done' });
  } catch (error) {
    done.fail();
    r.busy = false;
    el('redact-save').disabled = false;
    toast(plainReason(error?.message) || 'That picture could not be saved', 6000, { kind: 'failed' });
  } finally {
    done();
  }
}

async function restoreRedact() {
  const r = redacting;
  if (!r || r.busy) return;
  r.busy = true;
  const done = progress.start('Putting a picture back');
  try {
    const next = await redact.restoreOriginal(r.bookId, r.href);
    closeRedact();
    await afterRedact(r.bookId, r.href, next.blob);
    toast('The picture is back as it was', 5000, { kind: 'done' });
  } catch (error) {
    done.fail();
    r.busy = false;
    toast(error?.message || 'That picture could not be put back', 6000, { kind: 'failed' });
  } finally {
    done();
  }
}

function wireRedact() {
  const svg = el('redact-svg');
  svg.addEventListener('pointerdown', redactDown);
  /* Followed wherever the finger goes, off the picture too: a point dragged
   * to the picture's edge is held there while the finger carries on past it
   * to see what it is lining up with. Listened for on the window, so a
   * finger let go off the picture still lets go. */
  window.addEventListener('pointermove', redactMove);
  window.addEventListener('pointerup', redactUp);
  window.addEventListener('pointercancel', redactUp);

  el('redact-tool').onclick = (event) => {
    const button = event.target.closest('[data-tool]');
    if (button) setRedactTool(button.dataset.tool);
  };
  el('redact-colour').onclick = (event) => {
    const button = event.target.closest('[data-colour]');
    if (button) setRedactColour(button.dataset.colour);
  };
  el('redact-zoom').onclick = () => {
    if (!redacting) return;
    redacting.zoom = redacting.zoom >= 3 ? 1 : redacting.zoom + 1;
    el('redact-zoom').textContent = `${redacting.zoom}×`;
    layoutRedact();
  };
  el('redact-undo').onclick = () => undoRedact();
  el('redact-redo').onclick = () => redoRedact();
  el('redact-delete').onclick = () => {
    const r = redacting;
    if (!r || r.drag) return;
    finishText();
    if (r.chosen < 0) return;
    changeRedact(r.shapes.filter((_, at) => at !== r.chosen));
  };
  el('redact-clear').onclick = () => {
    const r = redacting;
    if (!r || r.drag) return;
    finishText();
    r.warn = '';
    if (!r.shapes.length && !r.pending.length) { paintRedact(); return; }
    remember(r);
    r.pending = [];
    r.shapes = [];
    r.chosen = -1;
    paintRedact();
  };
  el('redact-confirm').onclick = () => confirmShape();
  el('redact-shape-cancel').onclick = () => {
    const r = redacting;
    if (!r || !r.pending.length) return;
    remember(r);
    r.pending = [];
    r.warn = '';
    paintRedact();
  };
  el('redact-text-input').addEventListener('input', () => retext({ text: el('redact-text-input').value }));
  el('redact-text-size').addEventListener('input', () => setTextSize(parseFloat(el('redact-text-size').value)));
  // A step at a time, and finer the smaller it is: half a pixel under ten.
  const step = (dir) => {
    const now = parseFloat(el('redact-text-size').value) || 12;
    setTextSize(now + dir * (now < 10 ? 0.5 : now < 30 ? 1 : 2));
  };
  el('redact-text-smaller').onclick = () => step(-1);
  el('redact-text-larger').onclick = () => step(1);
  el('redact-text-done').onclick = () => finishText();
  el('redact-text-delete').onclick = () => {
    const r = redacting;
    if (!r?.editing) return;
    r.shapes = r.shapes.filter((_, at) => at !== r.chosen);
    r.chosen = -1;
    finishText();
  };
  el('redact-restore').onclick = () => restoreRedact();
  el('redact-cancel').onclick = () => leaveRedact();
  el('redact-leave-no').onclick = () => { el('redact-leave').hidden = true; };
  el('redact-leave-yes').onclick = () => closeRedact();
  el('redact-save').onclick = () => saveRedact();
  /* Fitted again whenever the room for it changes -- a turned phone, or a
   * hint running to a second line under it -- or a picture fitted to the old room
   * spills off the new one. Not every WebView has the observer; those still
   * hear about the phone turning. */
  window.addEventListener('resize', () => { if (redacting) layoutRedact(); });
  if (typeof window.ResizeObserver === 'function') {
    new window.ResizeObserver(() => { if (redacting && redacting.zoom === 1) layoutRedact(); })
      .observe(el('redact-stage'));
  }

  screens.onRedact((bookId, href) => openRedact(bookId, href));
  screens.onPicture((blob, about) => offerPicture(blob, about));
  el('picture-cancel').onclick = () => { el('picture-sheet').hidden = true; };
  el('picture-sheet').onclick = (e) => {
    if (e.target === el('picture-sheet')) el('picture-sheet').hidden = true;
  };
  el('redact-pick-close').onclick = () => closeRedactPick();
  wireRedactWhileReading();
  el('reel-redact').onclick = () => {
    if (reader.state.book) openRedactPick(reader.state.book);
    else toast('Open a book first');
  };
  el('remove-look-redact').onclick = () => {
    if (!looking || !removing) return;
    const pages = removeMode === 'pages';
    const row = (pages ? removing.pages : removing.rows)[looking.of[looking.cursor]];
    const href = row?.picture || row?.pictureHrefs?.[0];
    if (href) openRedact(removing.book.id, href);
  };
}

/* ── the last word before it happens ─────────────────────────────────────
 *
 * Taking pages out is the one operation here that deleting the result does
 * not undo, so it is the one that gets a confirmation -- and the
 * confirmation is the pages themselves, because "12 pages" is not something
 * anybody can check.
 *
 * What it says about pictures, marks and what is left all comes from the same
 * plan the removal runs, read rather than written. A preview computed by a
 * second piece of code that is supposed to agree with the first will
 * eventually disagree, and then it is worse than none.
 */
async function askAboutRemoval() {
  if (!removing || !removePicked.size) return;

  let look;
  try {
    look = await trim.preview(removing.book.id, removeMode, pickedKeys());
  } catch (error) {
    return toast(error.message || 'That could not be taken out', 6000);
  }

  el('remove-confirm-what').textContent = `Taking out ${look.what}`;

  /* A strip of what is going, in the order it sits in the book.
   *
   * Capped, with the rest counted: a hundred thumbnails in a sheet is a
   * scroll nobody finishes, and the point is to recognise the kind of thing
   * being removed rather than to audit every one. Looking through all of them
   * is the button next to it. */
  const strip = el('remove-confirm-strip');
  strip.innerHTML = '';
  const SHOWN = 12;

  for (const item of look.items.slice(0, SHOWN)) {
    const cell = document.createElement('div');
    cell.className = 'remove-strip-cell';

    const blob = item.picture ? removing.pictures.get(item.picture) : null;
    if (blob) {
      const img = document.createElement('img');
      img.src = removeThumbs.url(item.picture, blob, blob.size);
      img.alt = '';
      cell.appendChild(img);
    } else {
      const text = document.createElement('span');
      text.className = 'remove-strip-text';
      text.textContent = item.text || item.note || item.label;
      cell.appendChild(text);
    }

    const name = document.createElement('small');
    name.textContent = item.label;
    cell.appendChild(name);
    strip.appendChild(cell);
  }

  if (look.items.length > SHOWN) {
    const more = document.createElement('div');
    more.className = 'remove-strip-cell more';
    more.innerHTML = `<span>+${look.items.length - SHOWN}</span><small>more</small>`;
    strip.appendChild(more);
  }

  /* Everything that goes with it, said rather than discovered afterwards.
   *
   * The marks line is the one that matters: a bookmark on text that is being
   * removed cannot stay where it is, and finding that out after the fact is
   * how somebody loses a note they cared about. */
  const parts = [];
  if (look.pictures) {
    parts.push(look.pictures === 1
      ? '1 picture stops being used'
      : `${look.pictures} pictures stop being used`);
  }
  if (look.marks) {
    parts.push(look.marks === 1
      ? '1 bookmark comes out with it'
      : `${look.marks} bookmarks come out with them`);
  }
  /* Only worth saying when pages are what is being removed.
   *
   * Taking chapters out obviously costs chapters, and repeating it under a
   * heading that already says "2 chapters" reads as a second, different
   * consequence. Taking pages out emptying a whole chapter is the surprise,
   * and that is the case this is here for. */
  const gone = look.chaptersWas - look.chaptersLeft;
  if (gone > 0 && look.mode === 'pages') {
    parts.push(gone === 1
      ? '1 chapter is emptied and goes with them'
      : `${gone} chapters are emptied and go with them`);
  }

  el('remove-confirm-note').innerHTML =
    `<b>${look.pagesLeft} page${look.pagesLeft === 1 ? '' : 's'} and ${
      look.chaptersLeft} chapter${look.chaptersLeft === 1 ? '' : 's'} left.</b>`
    + (parts.length ? ` ${escapeText(parts.join(' · '))}.` : '')
    + (removeOrigin === 'reader' && current !== 'remove'
      // Asked from the page itself, where there is no "this screen".
      ? ' It can be put back from Take out in the reader’s toolbar until you discard it.'
      : ' Everything here can be put back from this screen until you discard it.');

  el('remove-confirm').hidden = false;
}

/** The picks, as the numbers the removal itself takes. */
function pickedKeys() {
  if (removeMode === 'pages') return [...removePicked];
  // A chapter is picked by where it sits in the list; the removal wants the
  // chapter's own number, and after an earlier removal those are not the
  // same thing to rely on.
  return [...removePicked].map((at) => removing.rows[at]?.index).filter((n) => n != null);
}

/**
 * What has already been taken out of this book, and the two ways back.
 *
 * Put back is offered for the newest removal only, and that is the whole
 * reason it is exact rather than a guess: nothing has happened to the book
 * since, so the positions the removal recorded still describe the book it is
 * going back into.
 */
function removeHistory() {
  const panel = document.createElement('div');
  panel.className = 'remove-history';

  const records = trim.removalSummary(removing.book);
  const total = records.reduce((n, record) => n + record.count, 0);

  const line = document.createElement('p');
  line.innerHTML = `<b>${total} taken out of this book</b>`;
  panel.appendChild(line);

  const list = document.createElement('div');
  list.className = 'remove-history-list';
  for (const record of [...records].reverse()) {
    const item = document.createElement('p');
    item.className = 'muted';
    item.textContent = record.newest
      ? `${record.what} — the most recent`
      : `${record.what}`;
    list.appendChild(item);
  }
  panel.appendChild(list);

  const actions = document.createElement('div');
  actions.className = 'remove-history-actions';

  const back = document.createElement('button');
  back.className = 'btn ghost';
  back.textContent = 'Put the last one back';
  back.onclick = () => runPutBack();
  actions.appendChild(back);

  const gone = document.createElement('button');
  gone.className = 'btn ghost';
  gone.textContent = 'Discard for good';
  gone.title = 'Frees the space the removed pictures still take up';
  gone.onclick = () => runDiscard();
  actions.appendChild(gone);

  panel.appendChild(actions);
  return panel;
}

async function runPutBack() {
  if (!removing) return;
  const id = removing.book.id;
  const done = progress.start('Putting it back');
  try {
    const out = await trim.putBack(id, { onProgress: done.step });
    if (reader.state.book?.id === id) readerStale = { bookId: id, land: readerLanding };
    toast(`${out.what} back in the book`, 5000, { kind: 'done' });
    await refreshShelf();
    await reopenRemove(id);
  } catch (error) {
    done.fail();
    toast(error.message || 'That could not be put back', 6000, { kind: 'failed' });
  } finally {
    done();
  }
}

async function runDiscard() {
  if (!removing) return;
  const id = removing.book.id;
  const count = (removing.history || []).reduce((n, r) => n + (r.count || 0), 0);

  // Asked for in the footer rather than a dialog, as deleting books is.
  el('confirm-text').textContent = `Discard ${count} removed item${count === 1 ? '' : 's'}? They cannot be put back.`;
  el('confirm-yes').textContent = 'Discard';
  el('confirm-bar').hidden = false;

  el('confirm-no').onclick = () => { el('confirm-bar').hidden = true; resetConfirm(); };
  el('confirm-yes').onclick = async () => {
    el('confirm-bar').hidden = true;
    resetConfirm();
    const done = progress.start('Discarding');
    try {
      const out = await trim.discard(id, { onProgress: done.step });
      toast(out.pictures
        ? `Discarded — ${out.pictures} picture${out.pictures === 1 ? '' : 's'} freed`
        : 'Discarded', 5000, { kind: 'done' });
      await reopenRemove(id);
    } catch (error) {
      done.fail();
      toast(error.message || 'That could not be discarded', 6000, { kind: 'failed' });
    } finally {
      done();
    }
  };
}

/** Read the book again, so the screen shows what it is now. */
async function reopenRemove(bookId) {
  const book = await store.get('books', bookId);
  if (!book) { removing = null; return show('library'); }
  removeThumbs.release();
  removing = await trim.inspect(bookId);
  removePicked = new Set();
  removeShown = null;
  if (removeMode === 'pages' && !removing.canPages) removeMode = 'chapters';
  if (removeMode === 'chapters' && !removing.canChapters) removeMode = 'pages';
  renderRemove();
}

function wireRemove() {
  el('remove-none').onclick = () => { removePicked = new Set(); renderRemove(); };

  // Hold a chapter or a page and drag to pick a run of them.
  dragToPick({
    host: el('remove-body'),
    scroller: el('remove-body'),
    item: '.remove-row, .remove-cell',
    ignore: '.remove-look-btn',
    picked: (at) => removePicked.has(at),
    set: (at, value) => {
      if (value) removePicked.add(at); else removePicked.delete(at);
      const node = el('remove-body').querySelector(`[data-at="${at}"]`);
      if (node) node.setAttribute('aria-pressed', String(value));
    },
    changed: () => removeFooter(),
  });

  // The footer asks; the sheet is what actually sets it going.
  el('remove-go').onclick = () => askAboutRemoval();

  el('remove-confirm-cancel').onclick = () => { el('remove-confirm').hidden = true; };
  el('remove-confirm').onclick = (event) => {
    if (event.target === el('remove-confirm')) el('remove-confirm').hidden = true;
  };

  /* Straight from the confirmation into looking through exactly what it
   * listed, which is the honest answer to "are you sure": not a bigger
   * warning, the pages themselves. */
  el('remove-confirm-look').onclick = () => {
    el('remove-confirm').hidden = true;
    const picked = [...removePicked].sort((a, b) => a - b);
    if (picked.length) openRemoveLook(picked[0], picked);
  };

  el('remove-look-close').onclick = () => closeRemoveLook();
  el('remove-look-prev').onclick = () => stepRemoveLook(-1);
  el('remove-look-next').onclick = () => stepRemoveLook(1);
  el('remove-look-pick').onclick = () => {
    if (!looking) return;
    const at = looking.of[looking.cursor];
    if (removePicked.has(at)) removePicked.delete(at);
    else removePicked.add(at);
    paintRemoveLook();
  };

  el('remove-confirm-go').onclick = async () => {
    el('remove-confirm').hidden = true;
    if (!removing || !removePicked.size) return;
    const id = removing.book.id;
    const done = progress.start('Taking it out');
    try {
      // Where the reader is, written down first: the removal moves the saved
      // place along with the pages, and it can only move what was saved.
      if (current === 'reader' && reader.state.book?.id === id) {
        reader.holdPosition();
        await store.flushPosition();
      }
      const take = removeMode === 'pages' ? trim.removePages : trim.removeChapters;
      const out = await take(id, pickedKeys(), { onProgress: done.step });

      await refreshShelf();
      if (reader.state.book?.id === id) readerStale = { bookId: id, land: readerLanding };

      if (removeOrigin === 'reader') {
        /* Back to reading, at the same place -- not to the list of pages,
         * and certainly not to the shelf. */
        const marks = out.marks ? `, ${out.marks} mark${out.marks === 1 ? '' : 's'} with it` : '';
        removeOrigin = null;
        if (current === 'remove') back();
        else await reloadReader();
        toast(`${out.what} taken out${marks} — put it back from Take out in the toolbar`, 7000, { kind: 'done' });
        return;
      }
      await reopenRemove(id);

      /* Said in full, because it is the one operation here that changes a
       * book that already exists -- and the sentence that matters is the one
       * about getting it back. */
      const marks = out.marks
        ? `, ${out.marks} mark${out.marks === 1 ? '' : 's'} with it`
        : '';
      toast(`${out.what} taken out${marks} — put back from this screen`, 7000, { kind: 'done' });
    } catch (error) {
      done.fail();
      toast(error.message || 'That could not be taken out', 6000, { kind: 'failed' });
    } finally {
      done();
    }
  };
}

let lastEvery = 0;

/* ── the workshop ─────────────────────────────────────────────────────────
 *
 * Several files in, one book out. The order is the whole point of a serial,
 * so it is shown and movable rather than inferred and hoped for.
 */

/**
 * Shorten a long name from the middle, keeping both ends.
 *
 * The end of a filename is where the volume number lives, and cutting there
 * leaves a list of parts that all read the same: ordering them becomes
 * guesswork. Names short enough to fit are left alone.
 */
function shortenMiddle(name, limit = 64) {
  const text = String(name);
  if (text.length <= limit) return text;

  /* The cut is placed around the last number, not at a fixed midpoint.
   *
   * Which part a file is is almost always a number, and a blind middle cut
   * lands wherever it lands -- "Volume 14" came back as "lume 14", which is
   * worse than useless in a list being put in order. Finding the last run of
   * digits and keeping everything from a little before it onwards means the
   * part that identifies the file always survives.
   */
  const lastNumber = text.search(/\d+(?!.*\d)/);
  const fromNumber = lastNumber === -1 ? 0 : text.length - lastNumber;

  const MIN_HEAD = 12;
  // Enough lead-in to bring the word before the number with it: "14" alone
  // is ambiguous where "Volume 14" is not.
  const wanted = Math.max(Math.floor((limit - 1) * 0.55), fromNumber + 10);
  const tail = Math.min(wanted, limit - 1 - MIN_HEAD);
  const head = limit - 1 - tail;

  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

/** Whether the title field has been typed into, so suggestions stop. */
let buildTitleTouched = false;

/* The cover a build will have.
 *
 * Left alone, it is the first part's -- a book built onto keeps its own, a
 * run of pictures starts with its first page -- and that is shown here before
 * building, so it is not a surprise afterwards. One chosen here replaces it,
 * and goes into the book as a cover chosen in Details does. */
let buildCover = null;
/** Where the book Build makes is filed: picked with a website added (see paintWebFolder), else the shelf's open folder. */
let buildFolder = null;
// Where it came from: the first book ('first'), a picture in one of the
// books ('book', with what it was), or a picture of your own ('file').
let buildCoverFrom = 'first';
let buildCoverWhat = '';
const buildCoverUrls = blobs.pool();
const coverPickUrls = blobs.pool();

async function paintBuildCover() {
  const box = el('build-cover');
  const first = build.contents()[0];
  let shown = buildCover;
  let note = buildCoverFrom === 'book'
    ? `${buildCoverWhat}. It goes into the book as its cover.`
    : 'Your own picture. It goes into the book as its cover.';
  if (!shown && first) {
    // The first book's own, looked for in the file if it is not on the shelf.
    shown = await build.firstCover();
    note = shown
      ? `The cover of the first book, “${shortenMiddle(first.name)}”.`
      : 'The first book has no cover to show. The next one that does is used, or pick one.';
  }
  buildCoverUrls.release();
  const url = shown ? buildCoverUrls.url(shown) : null;
  box.classList.toggle('empty', !url);
  box.innerHTML = url ? `<img src="${url}" alt="">` : '<span>No cover yet</span>';
  el('build-cover-note').textContent = first ? note : '';
  el('build-cover-clear').setAttribute('aria-pressed', String(!buildCover));
  el('build-cover-from-books').setAttribute('aria-pressed', String(!!buildCover && buildCoverFrom === 'book'));
  el('build-cover-pick').setAttribute('aria-pressed', String(!!buildCover && buildCoverFrom === 'file'));
}

/* Any picture in any of the books, as the combined book's cover.
 *
 * Each book is looked into for its pictures -- a book on the shelf has them
 * already; a file is opened only as far as its list of pictures -- and they
 * are shown a few rows at a time, since a volume of a comic is hundreds of
 * pages and drawing them all at once is a wall and a lot of memory. */
const PICK_BATCH = 16;

/**
 * Any picture from a list of sources, chosen as a cover.
 *
 * @param sources  [{ name, pictures: () => [{ name, load() }] }] -- the parts
 *                 of a build, or a book and its other editions
 * @param onPick   (blob, label) once one is chosen and made a cover of
 */
async function openCoverPick({ sources, onPick, title = 'Cover from the books', none } = {}) {
  const sheet = el('cover-pick-sheet');
  const list = el('cover-pick-list');
  coverPickUrls.release();
  list.innerHTML = '';
  sheet.querySelector('.eyebrow').textContent = title;
  sheet.hidden = false;
  let any = false;
  for (const source of sources) {
    const section = document.createElement('section');
    section.className = 'cover-pick-part';
    section.innerHTML = `<h3>${escapeText(shortenMiddle(source.name))}</h3><p class="muted" style="font-size:12px;margin:0">Looking…</p>`;
    list.appendChild(section);
    const pictures = await source.pictures().catch(() => []);
    if (sheet.hidden) return;              // closed while looking
    const note = section.querySelector('p');
    if (!pictures.length) { note.textContent = 'No pictures in this one.'; continue; }
    any = true;
    note.remove();
    const grid = document.createElement('div');
    grid.className = 'cover-pick-grid';
    section.appendChild(grid);
    let shown = 0;
    const more = document.createElement('button');
    more.className = 'btn ghost cover-pick-more';
    const showMore = async () => {
      const batch = pictures.slice(shown, shown + PICK_BATCH);
      shown += batch.length;
      more.hidden = shown >= pictures.length;
      more.textContent = `Show more (${pictures.length - shown} left)`;
      for (const [n, picture] of batch.entries()) {
        const button = document.createElement('button');
        button.title = picture.name;
        grid.appendChild(button);
        const blob = await picture.load().catch(() => null);
        if (sheet.hidden) return;
        const url = blob ? coverPickUrls.url(blob) : null;
        if (!url) { button.remove(); continue; }
        button.innerHTML = `<img src="${url}" alt="" loading="lazy">`;
        // A spacer that slipped through by size is dropped by its shape.
        button.firstChild.onload = function () {
          if (this.naturalWidth < 60 && this.naturalHeight < 60) button.remove();
        };
        const number = shown - batch.length + n + 1;
        button.onclick = async () => {
          try {
            // Decoded and re-encoded, as a picture of your own is.
            const cover = await blobs.normaliseCover(new File([blob], picture.name || 'cover', { type: blob.type }));
            closeCoverPick();
            await onPick(cover, `Picture ${number} of “${shortenMiddle(source.name)}”`);
          } catch (error) {
            toast(error.message, 6000);
          }
        };
      }
    };
    more.onclick = showMore;
    section.appendChild(more);
    await showMore();
  }
  if (!any && !sheet.hidden) {
    list.insertAdjacentHTML('beforeend', `<p class="muted" style="padding:8px 0">${escapeText(none
      || 'None of these books has pictures in it that can be read before building. Choose a picture of your own instead.')}</p>`);
  }
}

/** The cover for a build, from any picture in its parts. */
function openBuildCoverPick() {
  return openCoverPick({
    sources: build.contents().map((part) => ({ name: part.name, pictures: () => build.picturesOf(part) })),
    onPick: async (cover, label) => {
      buildCover = cover;
      buildCoverFrom = 'book';
      buildCoverWhat = label;
      await paintBuildCover();
    },
  });
}

/** A book's pictures, in reading order, for choosing one as its cover. */
async function picturesOfBook(bookId) {
  return (await library.livePictures(bookId))
    .filter((image) => image.blob)
    .sort((a, b) => (a.chapterIndex || 0) - (b.chapterIndex || 0) || (a.order || 0) - (b.order || 0))
    .map((image) => ({ name: image.href, load: async () => image.blob }));
}

function closeCoverPick() {
  if (el('cover-pick-sheet').hidden) return false;
  el('cover-pick-sheet').hidden = true;
  coverPickUrls.release();
  el('cover-pick-list').innerHTML = '';
  return true;
}

/* ── a build under way ─────────────────────────────────────────────────
 *
 * The progress panel only reports: it takes no taps, so nothing on it gets
 * in the way of the shelf or the page (minimising aside). What a build can
 * be told -- "Pause & keep" -- is on Build's own footer instead, where it
 * was started: the Build button becomes Pause & keep while a website is
 * downloading, and the count beside it says how far it has got.
 */
let buildRun = null;   // { online, pausing, status, finish } while a build runs

/** The progress panel above Build's footer while that is on screen. */
function liftProgress() {
  const foot = el('build-foot');
  document.body.classList.toggle('build-foot-up', current === 'workshop' && !!foot && !foot.hidden);
}

function paintBuildFoot() {
  liftProgress();
  paintIndexCard();
  // Not while it builds: what it is building is settled.
  const fromShelf = el('build-from-shelf');
  if (fromShelf) fromShelf.hidden = !!buildRun;
  const go = el('build-go');
  const clear = el('build-clear');
  if (!go || !clear) return;
  const run = buildRun;
  go.classList.toggle('primary', !run);
  go.classList.toggle('ghost', !!run);
  clear.disabled = !!run;
  if (!run) {
    go.textContent = 'Build';
    go.disabled = false;
    return;
  }
  go.textContent = run.pausing ? 'Pausing…' : run.online ? 'Pause & keep' : 'Building…';
  go.disabled = run.pausing || !run.online;
  if (run.status) el('build-count').textContent = run.status;
}

/* ── how long it has been, and is to be ───────────────────────────────── */

/** "45 s", "12 m", "1 h 05 m". */
function span(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} m`;
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} m`;
}

/** A guess at reading one page, the delay apart, before any has come. */
/** A guess, before any page has come, at a page's time from asking to answer:
 *  its loading, and the few seconds it is stayed on to confirm its story. */
const PAGE_GUESS_MS = 9000;
const STAY_GUESS_MS = 3000;
/** How many measured pages count for as much as the guess. */
const GUESS_WEIGHT = 3;
/** How many of the latest chapters the fallback estimate goes by (no delay set). */
const RECENT_CHAPTERS = 20;
/** How many chapters until what they took counts for more than the guess. */
const TRUST_AFTER = 5;

/** The middle value; and the value a fraction of the way up (0.2, 0.8). */
const middleOf = (values) => quantileOf(values, 0.5);
function quantileOf(values, q) {
  if (!values?.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

/**
 * The fallback, where there is no delay to go by (none set): each chapter's
 * whole time, the latest 20, one more than three times the typical counted
 * as three.
 */
function chapterTime(samples, guess) {
  const recent = samples.slice(-RECENT_CHAPTERS);
  if (!recent.length) return guess;
  const typical = middleOf(recent);
  const mean = recent.reduce((sum, ms) => sum + Math.min(ms, typical * 3), 0) / recent.length;
  if (!Number.isFinite(guess)) return mean;
  const trust = Math.min(1, recent.length / TRUST_AFTER);
  return trust * mean + (1 - trust) * guess;
}

/**
 * What a chapter of this website costs, taken apart into what is known and
 * what is measured:
 *
 *   the delay   known: the reader set it, and its give-or-take evens out --
 *               it is not guessed from how the waits happened to fall (times
 *               how much slower the site has asked it to go);
 *   a page      measured: the middle of the latest pages' times from asking
 *               to answer -- the middle, so one long hold does not move it --
 *               blended from a guess while few have come (no step at the
 *               fifth); the time stayed to confirm it comes off the delay
 *               after, so a page costs (time − stay) + the longer of the stay
 *               and the delay;
 *   pages each  measured: how many requests a chapter has needed -- second
 *               pages, retries -- so a three-page chapter counts as three,
 *               not as a slow one;
 *   pauses      the pauses taken between tries, spread over the chapters.
 *
 * `band` is how wide the likely spread is, a chapter's worth: the pages'
 * own spread (the 20th to 80th of a hundred), for a range shown beside it.
 */
function chapterCost(run, part) {
  const stats = run.stats;
  if (!part || !(part.gap > 0 || part.jitter > 0) || !stats) return null;
  const delay = part.gap * (stats.slower || 1);
  const n = stats.times.length;
  const blend = (measured, guess) => (n ? (n * measured + GUESS_WEIGHT * guess) / (n + GUESS_WEIGHT) : guess);
  const page = blend(middleOf(stats.times), PAGE_GUESS_MS);
  const stay = Math.min(page, blend(middleOf(stats.dwells), STAY_GUESS_MS));
  const cycle = (page - stay) + Math.max(stay, delay);
  const pages = (stats.requests + 2) / (stats.chapters + 2);
  const pauses = stats.napMs / (stats.chapters + 2);
  const spread = n >= 5 ? (quantileOf(stats.times, 0.8) - quantileOf(stats.times, 0.2)) / 2 : NaN;
  return { each: pages * cycle + pauses, band: spread * pages, jitter: (part.jitter || 0) * (stats.slower || 1) };
}

/**
 * The time left, and how far either way it may well be (null if not yet
 * to be said): this chapter's rest, the chapters after it at what one
 * costs (chapterCost), a wait the site asked for still to run, and the
 * websites after this one at their delays and the pages measured here.
 */
function timeLeft(run, now) {
  const left = run.total - run.done;
  if (!(left > 0)) return { ms: 0, band: 0 };
  const part = run.delays?.[run.at];
  const cost = chapterCost(run, part);
  const each = cost ? cost.each : chapterTime(run.samples || [], part ? part.gap + PAGE_GUESS_MS - STAY_GUESS_MS : NaN);
  if (!Number.isFinite(each)) return null;
  const since = now - (run.lastCame || run.partStart || now);
  let ms = Math.max(0, each - since) + each * (left - 1);
  // Waiting out what the site asked for, or a pause before one more try: known, and beyond the usual.
  if (run.waitingUntil > now) ms += run.waitingUntil - now;
  const page = cost && run.stats?.times.length ? middleOf(run.stats.times) : PAGE_GUESS_MS;
  for (const later of (run.delays || []).slice(run.at + 1)) {
    if (later) ms += later.chapters * (Math.max(0, page - STAY_GUESS_MS) + Math.max(STAY_GUESS_MS, later.gap));
  }
  /* How far either way: the pages' spread for every chapter left, and the
   * delay's give-or-take, which evens out over many (its spread grows as the
   * square root of how many). */
  const band = cost && Number.isFinite(cost.band)
    ? cost.band * left + (cost.jitter / Math.sqrt(3)) * Math.sqrt(left)
    : NaN;
  return { ms, band };
}

/**
 * What is shown, counting down by the second, against a new estimate: left
 * as it is while the two are near (within 3%, or half a minute) -- so it does
 * not wobble with each chapter -- and otherwise moved toward it: quickly when
 * it is more (the site is slowing: worth knowing), slowly when it is less (a
 * few quick chapters are no promise).
 */
function steady(ticked, target) {
  if (ticked == null) return target;
  const off = target - ticked;
  if (Math.abs(off) <= Math.max(30000, ticked * 0.03)) return ticked;
  return ticked + off * (off > 0 ? 0.25 : 0.08);
}

/**
 * Time so far, and an estimate of the time left -- on the progress row, by
 * the count, and beside Pause & keep (see timeLeft). Shown counting down
 * second by second, and eased toward a new estimate rather than jumping to
 * it each time a chapter comes.
 */
function paintTimes() {
  const run = buildRun;
  if (!run) return;
  const now = Date.now();
  const elapsed = span(now - run.startedAt);
  let left = '';
  if (Number.isFinite(run.total) && Number.isFinite(run.done) && run.done < run.total) {
    const estimate = timeLeft(run, now);
    if (estimate === null) {
      left = 'estimating…';
    } else {
      run.shown = steady(run.shown == null ? null : Math.max(0, run.shown - (now - run.shownAt)), estimate.ms);
      run.shownAt = now;
      // A range once there is enough to say one, and when it is worth saying.
      const band = Number.isFinite(estimate.band) && estimate.band >= 120000 ? ` (± ${span(estimate.band)})` : '';
      left = `~${span(run.shown)} left${band}`;
    }
  }
  // Chapters, while a website downloads ("120 of 453"); otherwise which part of how many.
  // A book carried on counts what it had: "320 of 561", not "0 of 241".
  const onWeb = !!run.delays?.[run.at] && Number.isFinite(run.total) && Number.isFinite(run.done);
  const had = onWeb ? run.had || 0 : 0;
  const count = onWeb ? `${had + run.done} of ${had + run.total} · `
    : run.parts > 1 ? `part ${run.at + 1} of ${run.parts} · ` : '';
  run.finish?.say(null, null, `${count}${elapsed}${left ? ` · ${left}` : ''}`);
  if (!run.pausing && onWeb) {
    run.status = `${had + run.done} of ${had + run.total}${left ? ` · ${left}` : ''}`;
    paintBuildFoot();
  }
}

/** Pause & keep: the download stops now -- a chapter half-come is dropped,
 *  and is where it carries on -- the book is made of what came, and the
 *  rest is kept to carry it on. */
function pauseBuild() {
  const run = buildRun;
  if (!run || !run.online || run.pausing) return;
  run.pausing = true;
  run.status = 'Pausing — making the book…';
  run.finish?.say('Paused — making the book of the chapters that have come…');
  // Stopped now: what is on its way is dropped, and is where it carries on.
  // The queue's books downloading beside it are not stopped with it.
  if (!queueJobs.size) web.stopAll();
  paintBuildFoot();
}

/* ── the queue ─────────────────────────────────────────────────────────
 *
 * Novels from websites, each with its own chapters ticked and its own
 * title, built as books of their own -- outside Build, which stays free for
 * whatever is being put together by hand.
 *
 *   Several at once, never two from the same site: each site is asked at its
 *   own delay, just as one book alone would ask it, so to any one site
 *   nothing changes. (Sites that need the unseen browser take turns in it.)
 *
 *   A site that says stop -- blocked, a check to pass, "too many requests" --
 *   holds that book for the reader (Needs you), and every other book from
 *   that site with it; books from other sites go on.
 *
 *   Anything else that stops a book -- a timeout, the site's server failing,
 *   a chapter that would not come -- is tried again 15 minutes later, from
 *   where it got to, the book carried on rather than begun again; five stops
 *   at the same chapter and it waits for the reader.
 *
 *   Kept, every job and where it is, across the app being closed: a book cut
 *   off by Android goes back to its job, not to Build's leftovers.
 *
 * A job: { id, name, author, sources, cover, links (still to come), total,
 *          status, bookId (the book so far), done, note, retryAt, stops,
 *          lastStop } -- status one of queued, running, retry, attention,
 *          paused, done.
 */
let webQueue = [];
const queueState = { running: false, atOnce: 2, perSite: 1, timer: null, locked: false };
/** The most books downloaded side by side, and of those, from one site. */
const QUEUE_AT_ONCE_MAX = 10;
const QUEUE_PER_SITE_MAX = 5;

/* Each site's other settings, by the reader's say in Sites (renderSites): how many of
 * its books the queue downloads side by side (perSite; unset, the queue's "Per site"),
 * and whether a download from it may carry on over mobile data when the Wi-Fi loses the
 * internet (mobileData; unset, as set for new sites, under '*'). Saved as a setting, so
 * a backup carries it. */
let siteOptions = {};                       // site -> { perSite, mobileData, at }; '*' -> { mobileData }
const optionsOf = (site) => (site && siteOptions[site]) || {};
/** How many of a site's books may download at once: its own, or the queue's. */
function perSiteFor(site) {
  const own = optionsOf(site).perSite;
  return Number.isInteger(own) && own >= 1 && own <= QUEUE_PER_SITE_MAX ? own : queueState.perSite;
}
/** Whether a site's downloads may move to mobile data when the Wi-Fi has no internet. */
function mobileDataFor(site) {
  const own = optionsOf(site).mobileData;
  return typeof own === 'boolean' ? own : optionsOf('*').mobileData === true;
}
web.setMobileFallback((host) => mobileDataFor(siteKey(host)));
function setSiteOption(site, key, value) {
  const next = { ...optionsOf(site) };
  if (value === undefined) delete next[key];
  else next[key] = value;
  if (site !== '*') next.at = Date.now();
  if (Object.keys(next).every((each) => each === 'at')) delete siteOptions[site];
  else siteOptions[site] = next;
  store.saveSettings({ siteOptions }).catch(() => {});
}
const QUEUE_RETRY_MS = 15 * 60000;
const QUEUE_MAX_STOPS = 5;
const queueJobs = new Map();   // id -> { pausing, finish, run } for the jobs under way
let runBuild = async () => {};

/* ── Syosetu's PDFs, rebuilt as they are added (syosetu.js) ───────────
 *
 * Pressed for such a novel, on Build; off again by a press. Each EPUB added
 * while it is on is rebuilt -- one chapter an episode, cleaned up, checked
 * -- before it goes in as any file does. Its episode list from the site, by
 * the Nコード it carries, at the site's own delay for lists; or, where the
 * site will not give it, as pasted. One that is not such a PDF, or does not
 * rebuild whole, goes in as it came, and why is said.
 */
let syosetuOn = false;
function paintSyosetu() {
  const button = el('build-syosetu');
  if (!button) return;
  button.setAttribute('aria-pressed', String(syosetuOn));
  el('build-syosetu-note').textContent = syosetuOn
    ? 'On — each Syosetu PDF (or an EPUB made from one) is rebuilt as it is added: a chapter an episode.'
    : 'Off — files are added as they are.';
}
/** A page of the site, at its own delay for lists: one asked for after another, never together. */
let syosetuLast = 0;
async function syosetuPage(url) {
  let site = '';
  try { site = siteKey(new URL(url).host); } catch { /* said by the fetch */ }
  const { listGap, listJitter } = delaysFor(site);
  const gap = Math.max(0, (Number(listGap) || 0) + (Math.random() * 2 - 1) * (Number(listJitter) || 0));
  const wait = syosetuLast + gap - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  try {
    const page = await web.download(url, { list: true });
    return web.decodePage(new Uint8Array(await page.blob.arrayBuffer()), page.type || '');
  } finally {
    syosetuLast = Date.now();
  }
}
/** The episode list, pasted: the sheet, until it is used or put aside. */
function askSyosetuTitles({ ncode, title }) {
  return new Promise((resolve) => {
    const sheet = el('syosetu-sheet');
    const text = el('syosetu-titles');
    el('syosetu-sheet-what').textContent = `“${title}”${ncode ? ` (${ncode})` : ''}: its episode list could not be had from Syosetu. `
      + 'Paste it from the novel\u2019s 目次 page to split it into episodes.';
    text.value = '';
    sheet.hidden = false;
    const done = (value) => { sheet.hidden = true; el('syosetu-use').onclick = null; el('syosetu-skip').onclick = null; resolve(value); };
    el('syosetu-use').onclick = () => done(text.value.trim() || null);
    el('syosetu-skip').onclick = () => done(null);
  });
}
async function rebuildSyosetu(files) {
  const out = [];
  for (const file of files) {
    if (!/\.(epub|pdf)$/i.test(file.name || '') && !/^application\/(epub\+zip|pdf)$/.test(file.type || '')) { out.push(file); continue; }
    const finish = progress.start(`Syosetu · ${file.name}`);
    try {
      finish.say(/\.pdf$/i.test(file.name || '') ? 'Reading the PDF\u2019s pages' : 'Reading the episode list from Syosetu', null);
      const made = await syosetu.rebuild(file, {
        fetchText: syosetuPage,
        askTitles: askSyosetuTitles,
        // A PDF's pages are read first; the list after.
        onProgress: (fraction) => (fraction < 1 ? finish.say('Reading the PDF\u2019s pages', fraction) : finish.say('Reading the episode list from Syosetu', null)),
      });
      out.push(made.file);
      if (!el('build-author').value.trim() && made.author) el('build-author').value = made.author;
      toast(`“${made.title}” rebuilt — ${made.chapters} episode${made.chapters === 1 ? '' : 's'}`
        + (made.missing.length ? `; not in the PDF: ${made.missing.slice(0, 3).join(', ')}${made.missing.length > 3 ? ` and ${made.missing.length - 3} more` : ''}` : '')
        + '.', made.missing.length ? 9000 : 5000);
    } catch (error) {
      out.push(file);
      toast(`“${file.name}” added as it is: ${error.message || 'it could not be rebuilt'}.`, 8000);
    } finally {
      finish();
    }
  }
  return out;
}

/* Build seen as the book in it, or as the index of every novel -- that one
 * as a card, the queue's, and another to add (see index.html). */
let buildIndex = false;
let shownParts = 0;

function paintBuildIndex() {
  const index = el('build-index');
  if (!index) return;
  // Any not downloading this moment -- queued, paused, waiting to try again, held -- begun or not.
  const editing = buildIndex && webQueue.find((job) => job.id === editingJob && job.status !== 'running' && job.status !== 'done');
  if (!editing) editingJob = null;
  index.hidden = !buildIndex || !!editing;
  el('build-job-edit').hidden = !editing;
  el('build-detail').hidden = buildIndex;
  // Top left: up a level -- from the book to every novel, from a queued one back to them.
  el('build-minimise').hidden = buildIndex && !editing;
  if (buildIndex) el('build-eyebrow').textContent = editing ? `Queued · ${editing.name}` : 'Every novel: building and queued';
  if (editing) paintJobEdit(editing);
  paintIndexCard();
}

/* ── a queued novel, opened ───────────────────────────────────────────
 *
 * Whenever it is not downloading -- not started, paused, waiting to try
 * again -- it is named, given a cover and folder and its chapters changed as
 * a book in Build is; kept as it is typed. Begun, it is a book on the shelf
 * as well: what is changed here is changed on that book at once, and its
 * chapters here are the ones still to come. A picture chosen is kept with it (as a data address,
 * small); the site's own is fetched once, to be shown. */
let editingJob = null;
const jobCovers = new Map();   // job id -> object URL of the site's cover, as shown

/* A begun one's book, changed with it -- its name, author, folder -- a moment
 * after the last keystroke, not at each. */
const jobBookChanges = new Map();   // book id -> { changes, timer }
function onJobBook(job, changes) {
  if (job?.bookId == null) return;
  const pending = jobBookChanges.get(job.bookId) || { changes: {}, timer: null };
  Object.assign(pending.changes, changes);
  clearTimeout(pending.timer);
  pending.timer = setTimeout(async () => {
    jobBookChanges.delete(job.bookId);
    try {
      // On the book as it is then, in one transaction: a download's own writes to it kept.
      const written = await store.update('books', job.bookId, (book) => ({ ...book, ...pending.changes }));
      if (!written) return;
      shelfChanged();
    } catch (error) {
      console.warn('queued book', error);
    }
  }, 400);
  jobBookChanges.set(job.bookId, pending);
}

function openJobEdit(id) {
  editingJob = id;
  if (el('job-folder')) delete el('job-folder').dataset.job;   // drawn afresh: folders may have come and gone
  buildIndex = true;
  renderWorkshop();
  el('build-body')?.scrollTo?.({ top: 0 });
}

/* Its folder, picked as a book's is in its details: drawn once a book opened,
 * and kept as it is picked. A book carrying another on, not filed here, goes
 * where that book is. */
async function paintJobFolder(job) {
  const box = el('job-folder');
  if (!box || box.dataset.job === job.id) return;
  box.dataset.job = job.id;
  box.replaceChildren();
  const picked = await folderPicker(box, job.folder || '');
  const keep = () => setTimeout(() => {
    const it = webQueue.find((each) => each.id === box.dataset.job);
    if (!it || picked.value === undefined) return;
    const folder = String(picked.value || '').trim().replace(/^\/+|\/+$/g, '');
    if ((it.folder || '') === folder) return;
    if (folder) it.folder = folder; else delete it.folder;
    saveQueue();
    onJobBook(it, { folder });
  }, 0);
  box.addEventListener('click', keep);
  box.addEventListener('input', keep);
}

async function paintJobEdit(job) {
  /* Where it stands, and why it last stopped, said whole -- the row has room for a
   * line of it; what the page held instead of the chapter (a sign-in, an age
   * check, a reader left empty) is what says why. */
  const stopped = el('job-stopped');
  if (stopped) {
    const where = job.status === 'paused' ? 'Paused'
      : job.status === 'retry' ? `Trying again at ${clockAt(job.retryAt || Date.now())}`
        : job.status === 'attention' ? 'Waiting for you'
          : job.bookId != null ? 'Begun, waiting its turn' : '';
    const why = job.note ? `${where ? ' — ' : ''}it stopped: ${job.note}` : '';
    stopped.textContent = where || why ? `${where}${why}${job.bookId != null ? `. ${job.links.length} chapter${job.links.length === 1 ? '' : 's'} still to come; the rest are in its book on the shelf.` : ''}` : '';
    stopped.hidden = !stopped.textContent;
  }
  if (document.activeElement !== el('job-title')) el('job-title').value = job.name;
  if (document.activeElement !== el('job-author')) el('job-author').value = job.author || '';
  const first = job.links[0]?.text || '';
  const last = job.links.at(-1)?.text || '';
  el('job-chapters').textContent = `${job.links.length} chapter${job.links.length === 1 ? '' : 's'}`
    + `${first ? `: ${first}${job.links.length > 1 ? ` … ${last}` : ''}` : ''} · ${siteOfJob(job) || 'the web'}`;
  paintJobFolder(job);
  el('job-cover-site').setAttribute('aria-pressed', String(!job.coverData));
  el('job-cover-pick').setAttribute('aria-pressed', String(!!job.coverData));
  const box = el('job-cover');
  let url = job.coverData || jobCovers.get(job.id) || '';
  if (!url && job.cover && !jobCovers.has(job.id)) {
    jobCovers.set(job.id, '');
    const blob = await web.fetchCover(job.cover).catch(() => null);
    if (blob) jobCovers.set(job.id, URL.createObjectURL(blob));
    if (editingJob === job.id) paintJobEdit(job);
    return;
  }
  box.classList.toggle('empty', !url);
  box.innerHTML = url ? `<img src="${url}" alt="">` : '<span>No cover yet</span>';
  el('job-cover-note').textContent = job.coverData ? 'Your own picture. It goes into the book as its cover.'
    : url ? 'The site\'s picture of the book.' : (job.cover ? 'The site\'s picture, fetched when it is built.' : 'The site gave no picture of the book.');
}

function wireJobEdit() {
  const job = () => webQueue.find((each) => each.id === editingJob);
  el('job-title').addEventListener('input', () => {
    const it = job();
    if (!it) return;
    it.name = el('job-title').value.trim() || it.name;
    el('build-eyebrow').textContent = `Queued · ${it.name}`;
    saveQueue();
    onJobBook(it, { title: it.name });
  });
  el('job-author').addEventListener('input', () => {
    const it = job();
    if (!it) return;
    it.author = el('job-author').value.trim();
    saveQueue();
    onJobBook(it, { author: it.author || null });
  });
  el('job-cover-site').onclick = () => {
    const it = job();
    if (!it) return;
    delete it.coverData;
    saveQueue();
    paintJobEdit(it);
  };
  el('job-cover-pick').onclick = () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = blobs.COVER_ACCEPT;
    picker.onchange = async () => {
      const file = picker.files?.[0];
      const it = job();
      if (!file || !it) return;
      try {
        const blob = await blobs.normaliseCover(file);
        it.coverData = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        saveQueue();
        paintJobEdit(it);
        // On its book on the shelf now, if it has one -- not only once it is built.
        coverOnJobBook(it).catch(() => {});
      } catch (error) {
        toast(error.message, 6000);
      }
    };
    picker.click();
  };
  // Its chapters, on the Website screen: unticked there, or the site's list
  // read again with Find links; Queue saves them back to it, in its place.
  el('job-chapters-edit').onclick = () => {
    const it = job();
    if (!it) return;
    // Its book's short chapters, each going back in its own place: no list to change.
    if (it.kind === 'refetch') { toast('These are the book’s short chapters, fetched again in place — nothing to choose.'); return; }
    if (it.kind === 'check') { toast('Its new chapters are found when it is checked — nothing to choose yet.'); return; }
    clearWeb();
    // Begun: what its book has is marked so when the site's list is read again (as an update is).
    Object.assign(webState, { intent: 'queue', editing: it.id, ...(it.bookId != null ? { updating: it.bookId } : {}) });
    setWebAddress((it.sources || []).join('\n'));
    // Its placeholders are put back when it is queued again, where chapters are still missing.
    webState.links = it.links.filter((link) => !web.isPlaceholder(link)).map((link) => ({ ...keptLink(link), chrome: false, kind: null, likely: true, picked: true }));
    Object.assign(webState, { sources: it.sources || [], title: it.name, author: it.author || '', cover: it.cover || '', coverData: it.coverData || '', folder: it.folder || '' });
    el('web-title').value = it.name;
    el('web-author').value = it.author || '';
    webState.authorTouched = true;
    webNote(it.bookId != null
      ? `The ${it.links.length} chapters still to come for “${it.name}” (the rest are in its book). Untick any to leave out, or Find links to read the site's list again; Queue saves them.`
      : `The ${it.links.length} chapters queued for “${it.name}”. Untick any to leave out, or Find links to read the site's list again; Queue saves them.`);
    drawWebList();
    show('web');
    paintWebCount();
  };
}

/** The novel in Build, on the index: its name and how far it has got. */
function paintIndexCard() {
  const card = el('build-index-current');
  if (!card) return;
  const parts = build.contents();
  card.hidden = !parts.length && !buildRun;
  if (card.hidden) return;
  el('build-index-name').textContent = el('build-title').value || build.suggestedName(parts) || 'This book';
  el('build-index-state').textContent = buildRun
    ? `In Build · ${buildRun.status || 'starting…'}`
    : `In Build · ${parts.length} part${parts.length === 1 ? '' : 's'}, not built yet · tap to open`;
}

/**
 * The site a job is from, as one site however it is addressed. Books of one
 * site sit anywhere in the queue, and are started out of order as sites come
 * free; one at 013.bookkor.com five places back is the same site as one at
 * 012.bookkor.com under way, and so is marumaru110.com to marumaru109.com,
 * or a .net to its .com -- such sites move between numbered addresses. So:
 * the site's own name, without its subdomains, its number or its ending.
 * Two sites taken for one only go one after the other; never the other way.
 */
function siteOfJob(job) {
  try {
    return siteKey(new URL(job.sources?.[0] || job.links?.[0]?.url).hostname);
  } catch {
    return '';
  }
}

function siteKey(hostname) {
  const labels = String(hostname || '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length < 2) return labels[0] || '';
  // The name before the ending: "bookkor" of 012.bookkor.com, "site" of www.site.co.kr.
  const country = labels.length > 2 && labels.at(-1).length === 2 && labels.at(-2).length <= 3;
  const name = labels.at(country ? -3 : -2) || '';
  return name.replace(/[-_]?\d+$/, '') || name;
}

function saveQueue() {
  markUnfinished();
  // What is under way is kept as such: on a restart it is queued again (see loadQueue).
  store.saveSettings({ webQueue, queueRunning: queueState.running, queueAtOnce: queueState.atOnce, queuePerSite: queueState.perSite, queueLocked: queueState.locked, siteCosts }).catch(() => {});
  paintQueue();
}

/** The queue as kept: jobs from an older version made whole; what was under way when the app closed, queued again. */
function loadQueue(settings) {
  const jobs = Array.isArray(settings.webQueue) ? settings.webQueue : [];
  webQueue = jobs.filter((job) => job && Array.isArray(job.links)).map((job) => ({
    status: 'queued', total: job.links.length, done: 0, stops: 0, ...job,
    ...(job.status === 'running' ? { status: 'queued' } : {}),
  }));
  if (Number.isInteger(settings.queueAtOnce) && settings.queueAtOnce >= 1 && settings.queueAtOnce <= QUEUE_AT_ONCE_MAX) queueState.atOnce = settings.queueAtOnce;
  queueState.locked = settings.queueLocked === true;
  if (settings.siteCosts && typeof settings.siteCosts === 'object') siteCosts = { ...settings.siteCosts };
  if (Number.isInteger(settings.queuePerSite) && settings.queuePerSite >= 1 && settings.queuePerSite <= QUEUE_PER_SITE_MAX) queueState.perSite = settings.queuePerSite;
  if (settings.queueRunning && webQueue.some((job) => ['queued', 'retry'].includes(job.status))) {
    setTimeout(() => toast('The queue was running when the app closed — Start queue on Build carries on.', 7000), 1500);
  }
  paintQueue();
  // Pictures chosen for queued books, on their books on the shelf (those made before this was so, too).
  setTimeout(() => coversOnQueuedBooks().catch(() => {}), 500);
}

/** A failure that means a site wants no more asking for now. */
const queueHalts = (reason) => web.blocked(reason) || web.wantsCheck(reason) || web.tooMany(reason) || web.siteFailed(reason) || web.scrambled(reason);

/** The ticked chapters on the Website screen, into the queue: a book of their own, or carrying one on. */
async function queueWeb() {
  let chosen = webState.links.filter((link) => link.picked);
  if (!chosen.length) return;
  // Its site's delays, as set here: what the queue downloads it at.
  keepDelays({ site: siteOfJob({ sources: webState.sources, links: chosen }) || delaysShownFor });
  if (!webState.manualOrder) chosen = web.inReadingOrder(chosen, () => true).links;
  chosen = placeholdersFor(chosen);
  const name = (el('web-title').value || '').trim() || webState.title || 'From the web';
  // Its chapters changed from its own page: saved back to it, in its place.
  const editingId = webState.editing;
  const editing = webQueue.find((job) => job.id === editingId && job.status !== 'running');
  webState.editing = null;
  // Began downloading while it was being changed: its changes not made, and it not queued twice.
  if (editingId && !editing) {
    toast(webQueue.some((job) => job.id === editingId)
      ? 'It began downloading meanwhile, so it was left as it was — pause it to change it.'
      : 'It is no longer in the queue, so nothing was changed.', 6000);
    clearWeb();
    back();
    return;
  }
  if (editing) {
    Object.assign(editing, {
      // As typed here, even cleared; else as it was.
      name, author: webState.authorTouched ? webState.author : (webState.author || editing.author || ''), sources: webState.sources?.length ? webState.sources : editing.sources,
      cover: webState.cover || editing.cover || '', links: chosen.map(keptLink),
      total: chosen.length, status: 'queued', stops: 0, note: '',
    });
    if (webState.coverData) editing.coverData = webState.coverData;
    else delete editing.coverData;
    if (webState.folder) editing.folder = webState.folder;
    else delete editing.folder;
    saveQueue();
    // Begun: its book changed with it.
    onJobBook(editing, { title: name, author: editing.author || null, folder: editing.folder || '' });
    coverOnJobBook(editing).catch(() => {});
    clearWeb();
    toast(`“${name}” changed — ${chosen.length} chapter${chosen.length === 1 ? '' : 's'}.`, 4000);
    back();
    return;
  }
  /* Carrying a book on -- its new chapters, or the rest after where it stopped:
   * built onto it, as one book (runJob), named as it is. Gone from the shelf,
   * the chapters are a book of their own. */
  const carried = webState.carryOn != null ? await store.get('books', webState.carryOn).catch(() => null) : null;
  const onto = carried && !carried.binnedAt ? carried : null;
  const title = onto && !webState.titleTouched ? library.displayTitle(onto) : name;
  const into = webState.folder ?? activeFolder ?? '';
  webQueue.push({
    id: `q-${Date.now()}`, name: title, author: webState.author || onto?.author || '', sources: webState.sources || [],
    cover: webState.cover || '', links: chosen.map(keptLink),
    total: chosen.length, done: 0, status: 'queued', stops: 0,
    ...(webState.coverData ? { coverData: webState.coverData } : {}),
    // Filed, once built, where it was picked to be (the shelf's open folder unless changed).
    ...(into && !onto ? { folder: into } : {}),
    ...(onto ? { bookId: onto.id } : {}),
  });
  // Pages left over from an earlier build, looked over and queued: settled.
  if (webState.leftover) {
    webLeftovers = webLeftovers.filter((each) => each.id !== webState.leftover);
    saveLeftovers();
  }
  saveQueue();
  clearWeb();
  const waiting = webQueue.filter((job) => job.status !== 'done').length;
  toast(onto
    ? `${chosen.length} chapter${chosen.length === 1 ? '' : 's'} queued to carry “${title}” on — ${queueState.running ? 'downloading in turn' : 'Start queue on Build to download'}.`
    : `“${title}” queued — ${chosen.length} chapter${chosen.length === 1 ? '' : 's'}${into ? `, into “${into}”` : ''}. ${waiting} in the queue, on Build.`, 5000);
  if (queueState.running) pumpQueue();
  back();
}

/**
 * Start queue (and Resume): paused books go back in line, and the queue runs.
 *
 * And the books still stopping -- Pause all stops them after the page under
 * way, so the button offers Resume before they have -- go back in line too,
 * where they were, as the books already paused do. Left to stop, they were
 * settled as paused, and the queue, going again, gave their places to the
 * books behind them: the books that were downloading were the ones left
 * waiting. The same whether Resume comes before they have stopped or after.
 * A book being stopped and taken out of the queue is still taken out.
 */
function startQueue() {
  for (const job of webQueue) if (job.status === 'paused') job.status = 'queued';
  for (const [, under] of queueJobs) {
    if (under.pausing && !under.cancelled && !under.siteStop) under.yielding = true;
  }
  queueState.running = true;
  try { window.GrimoireNative?.keepScreenOn?.(true); } catch { /* not in a browser */ }
  saveQueue();
  pumpQueue();
}

/* Pause and resume, drawn: a ring with two bars, a ring with a triangle --
 * in the theme's own gradient, deep to bright. Where they stand says what
 * they do, so no word goes with them; each is named for a screen reader. */
let playIcons = 0;
function playIcon(kind) {
  const id = `play-grad-${++playIcons}`;
  const inner = kind === 'pause'
    ? '<rect x="9" y="8" width="2.2" height="8" rx="1.1"/><rect x="12.8" y="8" width="2.2" height="8" rx="1.1"/>'
    /* Centred as the eye takes it: halfway between its span's middle and its
     * centre of mass sits on the ring's centre (x = 12) -- its span's middle
     * alone put it to the right. Corners rounded by a stroke of its own fill. */
    : `<path d="M9.4 8.1L15.8 12L9.4 15.9Z" stroke="url(#${id})" stroke-width="1.3" stroke-linejoin="round"/>`;
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><defs>${theme.gradientSvg(id, 'icon')}`
    + `</defs><circle cx="12" cy="12" r="9.6" fill="none" stroke="url(#${id})" stroke-width="1.8"/>`
    + `<g fill="url(#${id})" stroke="none">${inner}</g></svg>`;
}
function playButton(button, kind, label) {
  button.classList.remove('btn', 'ghost', 'chip');
  button.classList.add('play-btn');
  button.dataset.kind = kind;
  button.innerHTML = playIcon(kind);
  button.setAttribute('aria-label', label);
  button.title = label;
  return button;
}

/**
 * A book paused by hand, resumed: it takes back its place. Pausing it let the
 * next book start in its slot; resumed, it goes first in line, and if every
 * slot is full -- or its site has as many going as it may -- the book that
 * started after it was paused (the latest such, of its own site where the
 * site is what is full) steps back into line, keeping what came, and this one
 * starts in its place. Never more at once, or from one site, than set: the
 * slot is handed over, not added. With the queue paused, it alone goes.
 */
export function resumeJob(job) {
  job.status = 'queued';
  job.resumed = true;
  saveQueue();
  if (!queueState.running) {
    delete job.resumed;
    try { window.GrimoireNative?.keepScreenOn?.(true); } catch { /* not in a browser */ }
    runJob(job);
    renderWorkshop();
    return;
  }
  const site = siteOfJob(job);
  const siteFull = (siteCounts().get(site) || 0) >= perSiteFor(site);
  const full = queueJobs.size >= queueState.atOnce;
  if (siteFull || full) {
    const since = job.pausedAt || 0;
    const took = webQueue
      .filter((other) => other.status === 'running' && !other.resumed)
      .map((other) => ({ other, under: queueJobs.get(other.id) }))
      .filter(({ other, under }) => under && !under.pausing && under.startedAt >= since && (!siteFull || siteOfJob(other) === site))
      .sort((a, b) => b.under.startedAt - a.under.startedAt)[0];
    if (took) {
      took.under.yielding = true;
      took.under.pausing = true;
      toast(`“${job.name}” resumes as “${took.other.name}” steps back into line.`, 4000);
    } else {
      toast(`“${job.name}” is first in line — it starts as soon as a download finishes.`, 4000);
    }
  }
  pumpQueue();
  renderWorkshop();
}

/** Pause all: the books under way stop now -- each keeps what came, the rest kept to resume -- and none starts. */
function pauseQueue() {
  queueState.running = false;
  clearTimeout(queueState.timer);
  // Resume before they have stopped puts them back in line (startQueue).
  for (const [, under] of queueJobs) under.pausing = true;
  // Stopped at once, not after the page under way -- unless Build is downloading too.
  if (queueJobs.size && !buildRun) web.stopAll();
  saveQueue();
  if (!queueJobs.size) letScreenGo();
}

function letScreenGo() {
  if (current !== 'reader' && !buildRun && !night.timer && !queueJobs.size && !queueState.running) {
    try { window.GrimoireNative?.keepScreenOn?.(false); } catch { /* not in a browser */ }
  }
}

/** The sites in use now: the queue's books under way, and a website Build is downloading. */
function sitesInUse() {
  return new Set(siteCounts().keys());
}

/** How many books of each site are downloading now: the queue's, and Build's own. */
/* The limits lowered with books under way: the books past them -- the latest
 * started -- step back into line once the chapter under way is in (as a book
 * resumed by hand takes its place back), and the rest carry on. Raised, it was
 * only that more could start; lowered, they all ran on, taking turns at one
 * site's pages, and the one meant to carry on waited on the other's. */
function stepBackOver() {
  const going = webQueue
    .filter((job) => job.status === 'running')
    .map((job) => ({ job, under: queueJobs.get(job.id) }))
    .filter(({ under }) => under && !under.pausing)
    .sort((a, b) => (a.under.startedAt || 0) - (b.under.startedAt || 0));
  const perSite = new Map();
  let kept = 0;
  for (const { job, under } of going) {
    const site = siteOfJob(job);
    const ofSite = perSite.get(site) || 0;
    if (kept < queueState.atOnce && ofSite < perSiteFor(site)) {
      kept += 1;
      perSite.set(site, ofSite + 1);
      continue;
    }
    under.yielding = true;
    under.pausing = true;
  }
}

function siteCounts() {
  const counts = new Map();
  const add = (site) => counts.set(site, (counts.get(site) || 0) + 1);
  for (const job of webQueue) if (job.status === 'running') add(siteOfJob(job));
  if (buildRun) {
    const sites = new Set();
    for (const part of build.contents()) if (part.web) sites.add(siteOfJob({ sources: part.web.sources, links: part.web.links }));
    sites.forEach(add);
  }
  return counts;
}

/** Sites holding their books for the reader: one of them said stop. */
const sitesHeld = () => new Set(webQueue.filter((job) => job.status === 'attention' && job.halted).map(siteOfJob));

/**
 * Starts what may start: up to "at once" books, from sites not already in
 * use and not holding for the reader, in the queue's order; a book waiting
 * to try again when its time comes. Ends the queue, said, when nothing is
 * left to do.
 */
function pumpQueue() {
  clearTimeout(queueState.timer);
  if (!queueState.running) { paintQueue(); return; }
  const now = Date.now();
  /* Per site: how many of one site's books may download side by side (1 unless
   * set higher). Each goes at the site's delay, so two ask it twice as often. */
  const busy = siteCounts();
  const held = sitesHeld();
  // A book resumed by hand goes first: it is taking back the place it gave up.
  const inTurn = [...webQueue].sort((a, b) => (b.resumed ? 1 : 0) - (a.resumed ? 1 : 0));
  for (const job of inTurn) {
    if (queueJobs.size >= queueState.atOnce) break;
    const due = job.status === 'queued' || (job.status === 'retry' && (job.retryAt || 0) <= now);
    if (!due) continue;
    const site = siteOfJob(job);
    if ((busy.get(site) || 0) >= perSiteFor(site) || held.has(site)) continue;
    busy.set(site, (busy.get(site) || 0) + 1);
    runJob(job);
  }
  // The next try that is waiting for its time.
  const next = webQueue.filter((job) => job.status === 'retry').map((job) => job.retryAt || now).sort((a, b) => a - b)[0];
  if (next) queueState.timer = setTimeout(pumpQueue, Math.max(1000, next - now + 500));
  const left = webQueue.some((job) => ['queued', 'retry', 'running'].includes(job.status));
  if (!left && !queueJobs.size) {
    queueState.running = false;
    const done = webQueue.filter((job) => job.status === 'done').length;
    const waiting = webQueue.filter((job) => job.status === 'attention').length;
    const message = `Queue done — ${done} book${done === 1 ? '' : 's'} built${waiting ? `; ${waiting} need${waiting === 1 ? 's' : ''} you` : ''}.`;
    whenNotReading(() => toast(message, 8000, { kind: 'done' }));
    notifyBuild({ title: 'Queue done', text: message });
    letScreenGo();
    autoBackups.afterQueue();
  }
  saveQueue();
}

/**
 * A book downloading in the queue, paused -- or stopped, and taken out of the
 * queue. Either way the same, light way: its own pages under way given up at
 * once by their exact addresses (each kept to carry on with), nothing else
 * touched. Stopping every page at once, or the book's earlier chapters
 * copied again, is what heated the phone; neither happens here. What came is
 * made into the book either way -- stopping keeps it, it only ends the download.
 */
function pauseRunningJob(job, { cancel = false } = {}) {
  const now = queueJobs.get(job.id);
  if (!now) return false;
  if (cancel) now.cancelled = true;
  if (!now.pausing) {
    now.pausing = true;
    web.stopPages([...job.links.map((link) => link.url), ...(job.kind === 'check' ? job.sources : [])]);
  }
  paintQueue();
  return true;
}

/** Stopped from the popup: out of the queue once it has stopped, and said what was kept. */
function dropCancelled(job, under) {
  if (!under.cancelled) return false;
  const at = webQueue.indexOf(job);
  if (at !== -1) webQueue.splice(at, 1);
  const kept = job.kind === 'check' || job.bookId == null ? '' : ' — the chapters that came are in the book on the shelf';
  whenNotReading(() => toast(`“${job.name}” stopped and taken out of the queue${kept}.`, 6000));
  return true;
}

/* ── a saved book number is not the book ───────────────────────────────
 *
 * The queue, Build's leftovers and where each website stopped keep the book
 * they carry on as its number in this app's storage. A number is only a
 * place: storage wiped and the books imported again, the numbers start over
 * and the same one is another book. A backup restored with an old queue in
 * it (as one did, before backups stopped carrying it) then carried on the
 * wrong book -- its chapters first, under its name, and that book put in the
 * Bin, deleted for good once the download finished; the queued book's chosen
 * picture went on it as well. So a number is trusted only if the book there
 * is that download's: made by that queue entry, from the same website, or of
 * the same name. Otherwise the download is begun as a book of its own --
 * never one built onto, or binned, or covered, that it was not for. */
const addressKey = (url) => {
  try { const u = new URL(url); return `${u.host.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`; } catch { return String(url || ''); }
};
const plainTitle = (text) => String(text || '').normalize('NFKC').toLowerCase()
  .replace(LEFTOVER_SUFFIX, '').replace(/[^\p{L}\p{N}]+/gu, '');
function sameBookAs(book, { jobId = null, title = '', sources = [] } = {}) {
  if (!book) return false;
  if (jobId && book.queueJob === jobId) return true;
  const want = new Set((sources || []).filter(Boolean).map(addressKey));
  if (want.size && (book.webSources || []).some((source) => want.has(addressKey(source)))) return true;
  const named = plainTitle(title);
  return !!named && [book.title, library.displayTitle(book)].some((each) => plainTitle(each) === named);
}
const jobOwns = (job, book) => sameBookAs(book, { jobId: job.id, title: job.name, sources: job.sources });

/**
 * Books an old restored queue may have mixed up, said once each.
 *
 * Carrying on the wrong book left a mark that can be read back: the book
 * the queue entry made is its own (queueJob), and is named after the book it
 * carried on -- so an entry's book whose name is not the entry's is the book
 * of another title with this entry's chapters after it. The book it took
 * the start from went to the Bin (the entry's `earlier`). Said in notices so
 * it can be read again from the bell; nothing is changed.
 */
async function findMixedBooks(look) {
  const said = new Set((await store.settings()).mixedSaid || []);
  const found = [];
  for (const job of webQueue) {
    if (job.bookId == null) continue;
    const book = await look(job.bookId);
    if (!book || book.queueJob !== job.id || said.has(book.id)) continue;
    if (sameBookAs(book, { title: job.name })) continue;
    const taken = [];
    for (const id of job.earlier || []) {
      const was = await look(id);
      if (was && was.id !== book.id && !sameBookAs(was, { title: job.name })) taken.push(was);
    }
    found.push({ book, job, taken });
  }
  for (const { book, job, taken } of found.slice(0, 12)) {
    const bin = taken.length
      ? ` The book it started from is in the Bin: ${taken.map((was) => `“${library.displayTitle(was)}”`).join(', ')}.`
      : ' If the book it started from is not on the shelf or in the Bin, it was deleted when the download finished — import it again from your zip.';
    toast(`May be mixed up: “${library.displayTitle(book)}” starts with that book’s chapters, then has “${job.name}” downloaded after them`
      + ` (from an old queue restored with a backup).${bin}`, 15000, { kind: 'failed' });
  }
  if (found.length > 12) toast(`…and ${found.length - 12} more books that may be mixed up the same way.`, 15000, { kind: 'failed' });
  if (found.length) {
    /* And the book it took the start from kept in the Bin: an entry that
     * finishes deletes for good the versions it carried on (purgeEarlier),
     * and the one here is not a version of it but another book. */
    for (const { job } of found) delete job.earlier;
    saveQueue();
    await store.saveSettings({ mixedSaid: [...said, ...found.map(({ book }) => book.id)] });
  }
  return found;
}

/** Every saved book number checked, once, as the app opens; any that is not its book let go of. */
async function checkSavedBooks() {
  const look = async (bookId) => (bookId == null ? null : store.get('books', bookId).catch(() => null));
  await findMixedBooks(look).catch((error) => console.warn('mixed books', error));
  let let_go = 0;
  let dropped = 0;
  const was = { queue: 0, leftovers: 0, stops: 0 };
  // Each said by name: which download, and which book it had wrongly been pointed at.
  const named = [];
  const titleOf = (book) => (book ? `“${library.displayTitle(book)}”` : 'a book no longer here');
  for (const job of [...webQueue]) {
    if (job.bookId == null || job.status === 'running') continue;
    const book = await look(job.bookId);
    if (jobOwns(job, book)) continue;
    // A check or a refetch is of its book alone: with no book, nothing to do.
    if (job.kind === 'check' || job.kind === 'refetch') {
      webQueue.splice(webQueue.indexOf(job), 1);
      dropped += 1;
      named.push(`the queue’s ${job.kind === 'check' ? 'check' : 'refetch'} of “${job.name}” (pointed at ${titleOf(book)}) — taken out`);
      continue;
    }
    named.push(`the queue’s “${job.name}” (pointed at ${titleOf(book)}) — will begin a book of its own`);
    // Said on its row in the queue too, so it can be found (jobState), until it has run.
    job.repointed = titleOf(book);
    delete job.bookId;
    delete job.earlier;
    let_go += 1;
    was.queue += 1;
  }
  was.queue += dropped;
  for (const left of webLeftovers) {
    if (left.bookId == null) continue;
    const book = await look(left.bookId);
    if (!sameBookAs(book, { title: left.bookTitle || left.name, sources: left.sources })) {
      named.push(`Build’s leftover “${String(left.bookTitle || left.name || '').replace(LEFTOVER_SUFFIX, '')}” (pointed at ${titleOf(book)})`);
      left.bookId = null; let_go += 1; was.leftovers += 1;
    }
  }
  for (const stop of webStops) {
    if (stop.bookId == null) continue;
    const book = await look(stop.bookId);
    if (!sameBookAs(book, { title: stop.bookTitle, sources: [stop.url] })) {
      named.push(`where “${stop.bookTitle || stop.url}” stopped (pointed at ${titleOf(book)})`);
      stop.bookId = null; let_go += 1; was.stops += 1;
    }
  }
  if (!let_go && !dropped) return 0;
  // Only what changed written back.
  if (was.queue) saveQueue();
  if (was.leftovers) saveLeftovers();
  if (was.stops) saveStops();
  const n = let_go + dropped;
  toast(`${n} saved download${n === 1 ? '' : 's'} pointed at a book not ${n === 1 ? 'its' : 'their'} own (from an older backup), caught before ${n === 1 ? 'it' : 'they'} ran — no book was changed: `
    + `${named.slice(0, 8).join('; ')}${named.length > 8 ? `; and ${named.length - 8} more` : ''}.`, 15000);
  return let_go + dropped;
}

/** One book of the queue, built on its own: carried on from the book so far, if there is one. */
/** Chapters a site would not give, kept in the book as marked placeholders: said, briefly. */
function missingSaid(title, missing) {
  if (!missing?.length) return '';
  const names = missing.slice(0, 3).map((hole) => hole.text || `chapter ${hole.at + 1}`).join(', ');
  const more = missing.length > 3 ? ` and ${missing.length - 3} more` : '';
  return `${title ? `“${title}”: ` : ''}${missing.length} chapter${missing.length === 1 ? '' : 's'} could not be had (${names}${more}) — `
    + `marked “Missing” in the book; the rest downloaded`;
}

/** Set where the edit sheet is wired: opens it to paste a chapter's text (reader's onPasteChapter). */
let openPasteChapter = () => {};

async function runJob(job) {
  const under = { pausing: false, finish: progress.start(job.name), run: null, startedAt: Date.now() };
  delete job.repointed;
  under.finish.controls({
    pause: () => pauseRunningJob(job),
    cancel: () => pauseRunningJob(job, { cancel: true }),
  });
  queueJobs.set(job.id, under);
  job.status = 'running';
  delete job.resumed;
  job.note = '';
  saveQueue();
  // A book checked for new chapters: what is new becomes its chapters, in line again; nothing new, gone.
  if (job.kind === 'check') {
    let result;
    try { result = await runCheck(job, under); } catch (error) { result = { reason: error.message || 'its contents page could not be read', paused: !!error.paused }; } finally {
      under.finish();
      queueJobs.delete(job.id);
    }
    if (under.pausing || result.paused) job.status = under.siteStop || under.yielding ? 'queued' : 'paused';
    else if (result.fresh?.length) {
      delete job.kind;
      Object.assign(job, { links: result.fresh.map(keptLink), total: result.fresh.length, done: 0, status: 'queued', note: '' });
    } else if (result.fresh || result.none) webQueue.splice(webQueue.indexOf(job), 1);
    else if (queueHalts(result.reason)) settleJob(job, { rest: [{ url: job.sources[0], text: 'its contents page' }], reason: result.reason, paused: false }, false);
    else { job.status = 'attention'; job.note = `could not check for new chapters: ${result.reason}`; }
    dropCancelled(job, under);
    saveQueue();
    if (queueState.running) pumpQueue();
    else letScreenGo();
    return;
  }
  // Kept from before a chapter was known for what it is: the real one into its placeholder's place.
  job.links = web.settlePlaceholders(job.links);
  let outcome = { rest: job.links, reason: '', paused: false };
  try {
    // A book's short chapters fetched again, in place: nothing built.
    if (job.kind === 'refetch') {
      outcome = await runRefetch(job, under);
    } else {
      const parts = [];
      let before = job.bookId != null ? await store.get('books', job.bookId) : null;
      // Not this download's book (see sameBookAs): begun as a book of its own, the other left alone.
      if (job.bookId != null && !jobOwns(job, before)) {
        before = null;
        delete job.bookId;
        delete job.earlier;
      }
      if (before) parts.push({ ...build.bookPart(before), seamless: true });
      /* The picture chosen for it wins, always -- over the site's, and over the
       * book it carries on. Without one: the book carried on keeps its own
       * cover; one that never had one is given the site's. */
      const chosen = job.coverData
        ? await fetch(job.coverData).then((response) => response.blob()).catch(() => null)
        : null;
      const cover = chosen || (before?.coverBlob ? null : await web.fetchCover(job.cover).catch(() => null));
      const part = build.webPart({
        name: job.name, links: job.links, pictures: webState.pictures, cover,
        author: job.author, sources: job.sources, gap: delaysFor(siteOfJob(job)).gap, jitter: delaysFor(siteOfJob(job)).jitter,
      });
      if (before) part.seamless = true;
      parts.push(part);
      under.run = {
        // `had`: the chapters the book carried on already has -- its mark goes on from there, not from nothing.
        had: before?.chapters || 0,
        at: -1, total: undefined, done: undefined, parts: parts.length, samples: [], shown: null, startedAt: Date.now(),
        delays: parts.map((p) => (p.web ? { gap: p.web.gap, jitter: p.web.jitter, chapters: p.web.links.length } : null)),
      };
      const { book, failed, missing = [] } = await build.build({
        parts, tag: job.id, title: before ? library.displayTitle(before) : job.name,
        author: job.author || undefined, cover: chosen, shouldPause: () => under.pausing,
        folder: job.folder || null,
        // Shown, never in the way: a slip in showing it does not stop the download.
        onProgress: (message, fraction, at, total, now, counts) => {
          try { trackJob(job, under, message, at, now, counts); } catch (error) { console.warn('queue progress', error); }
        },
      });
      // The book so far, carried on: the shorter one goes to the Bin.
      if (before && before.id !== book.id) {
        await library.binBooks([before.id]).catch(() => {});
        job.earlier = [...new Set([...(job.earlier || []), before.id])];
      }
      job.bookId = book.id;
      // A chapter that came at the end, its placeholder further back: put in its place.
      await build.settleMisplaced(book.id).catch(() => 0);
      noteShort(book).catch(() => {});
      // The chosen picture into the book itself, as Build puts its chosen cover.
      if (chosen) await covers.placeCover(book.id, chosen).catch(() => {});
      job.done = book.chapters;
      const rest = failed.flatMap((each) => each.web?.links || []);
      outcome = {
        rest, reason: failed[0]?.reason || '',
        paused: failed.length > 0 && failed.every((each) => each.paused),
        // Holes said, not hidden: the book came, with these marked in it as missing.
        said: missingSaid(library.displayTitle(book), missing),
      };
    }
  } catch (error) {
    outcome = { rest: job.links, reason: error.message || 'nothing came', paused: !!error.paused };
  } finally {
    under.finish();
    queueJobs.delete(job.id);
  }
  // Stepped back for a book resumed by hand: back in line, not paused.
  settleJob(job, outcome, under.pausing && !under.siteStop && !under.yielding);
  if (dropCancelled(job, under)) outcome.said = '';
  if (outcome.said) whenNotReading(() => toast(outcome.said, 8000, { kind: 'done' }));
  // This entry too, should a Stop have just taken it out of the queue.
  await purgeSuperseded({ jobs: [job] }).catch(() => 0);
  if (job.status === 'done' && job.kind !== 'refetch') {
    await purgeEarlier(job).catch(() => 0);
    await binOutgrown(job).catch(() => 0);
  }
  await refreshShelf().catch(() => {});
  saveQueue();
  if (queueState.running) pumpQueue();
  else letScreenGo();
}

/**
 * The book whole: the shorter versions of it -- each pause and resume left
 * the one before in the Bin -- deleted for good. They were only ever kept in
 * case the download went no further; it has gone all the way.
 */
async function purgeEarlier(job) {
  if (job.bookId == null) return 0;
  const carried = new Set(job.earlier || []);
  const earlier = (await library.binnedBooks())
    .filter((book) => book.id !== job.bookId && (carried.has(book.id) || book.queueJob === job.id));
  delete job.earlier;
  return earlier.length ? library.destroyBooks(earlier.map((book) => book.id)) : 0;
}

/**
 * The shorter versions of a download, in the Bin, deleted for good.
 *
 * Each pause and resume carries the book on into a new one and puts the one
 * before in the Bin -- every chapter of it already in the new one. Waiting
 * for the download to finish before letting them go left the Bin filling
 * with copies of books still downloading, holding their room for nothing.
 * So a binned book that a book on the shelf (or one downloading) carries on,
 * from the same website -- directly, or through the versions between -- is
 * deleted as soon as that is seen: after each turn of the queue, when the
 * Bin is opened, at start. A book put in the Bin by hand that nothing carries
 * on is left alone, and so are books joined in Build from files.
 *
 * And a version with no website of its own -- a book imported from a file,
 * then carried on from its contents page pasted in -- shares no address with
 * what carried it on, so it was kept in the Bin past every pause, and for
 * good if the download was then stopped. Those are let go of too, but only
 * where the queue itself put them there: one in a queue entry's `earlier`
 * (the versions it carried on and binned), that the entry's book is built
 * from, directly or through the versions between, and that is the entry's
 * book still (jobOwns) -- never another book an old restored queue mixed in.
 * `jobs`: entries just taken out of the queue (a Stop), not in it any more.
 */
async function purgeSuperseded({ jobs = [] } = {}) {
  const books = await store.all('books');
  const byId = new Map(books.map((book) => [book.id, book]));
  const doomed = new Set();
  // The versions a book is built from, directly or through the versions between.
  const versionsOf = (book, visit) => {
    const seen = new Set([book.id]);
    const stack = (book.builtFrom || []).map((part) => part.bookId).filter((id) => id != null);
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      const older = byId.get(id);
      if (!older) continue;
      visit(older);
      for (const part of older.builtFrom || []) if (part.bookId != null) stack.push(part.bookId);
    }
  };
  for (const book of books) {
    if (book.binnedAt || book.transient || !book.webSources?.length) continue;
    versionsOf(book, (older) => {
      if (older.binnedAt && (older.webSources || []).some((address) => book.webSources.includes(address))) doomed.add(older.id);
    });
  }
  for (const job of new Set([...webQueue, ...jobs])) {
    if (!job || job.bookId == null || !Array.isArray(job.earlier) || !job.earlier.length || job.kind === 'refetch') continue;
    const book = byId.get(job.bookId);
    if (!book || book.binnedAt || book.transient || book.importing || !jobOwns(job, book)) continue;
    const carried = new Set(job.earlier);
    versionsOf(book, (older) => {
      if (older.binnedAt && carried.has(older.id) && !older.importing && !older.inVault && jobOwns(job, older)) doomed.add(older.id);
    });
  }
  // Never one open to read: let go of next time instead.
  if (reader.state?.book?.id != null) doomed.delete(reader.state.book.id);
  if (!doomed.size) return 0;
  await library.destroyBooks([...doomed]);
  return doomed.size;
}

/**
 * Another copy of the same novel, now wholly inside this one: to the Bin.
 *
 * A download started afresh -- queued again, not carried on -- knows nothing
 * of an earlier one stopped part-way, so both stood on the shelf: the old
 * short copy beside the new one. Done, the new one holds every chapter the
 * old one has (by the address each came from), and the old one is only in
 * the way. Binned, not deleted: it can be put back.
 */
async function binOutgrown(job) {
  const book = job.bookId != null ? await store.get('books', job.bookId) : null;
  if (!book?.webSources?.length) return 0;
  const sources = new Set(book.webSources);
  const mine = new Set((await store.byIndex('chapters', 'bookId', book.id)).map((chapter) => chapter.from).filter(Boolean));
  const others = (await store.all('books')).filter((other) => other.id !== book.id && !other.binnedAt && !other.importing
    && !other.inVault && (other.webSources || []).some((address) => sources.has(address)));
  const outgrown = [];
  for (const other of others) {
    const froms = (await store.byIndex('chapters', 'bookId', other.id)).map((chapter) => chapter.from);
    if (froms.length && froms.every((from) => from && mine.has(from))) outgrown.push(other);
  }
  if (!outgrown.length) return 0;
  await library.binBooks(outgrown.map((other) => other.id));
  whenNotReading(() => toast(`“${library.displayTitle(book)}” is whole: the shorter copy of it that was also on the shelf is in the Bin`
    + (outgrown.length > 1 ? ` (${outgrown.length} of them)` : ''), 8000));
  return outgrown.length;
}

/** Where a book of the queue stands after a try: done, paused, held for the reader, or to try again. */
function settleJob(job, { rest, reason, paused }, byHand) {
  job.links = rest.map(keptLink);
  job.halted = false;
  if (!job.links.length) {
    job.status = 'done';
    job.note = '';
    return;
  }
  if (paused) {
    // Paused by hand: kept so. Stopped by Build's own Pause & keep: straight back in line.
    job.status = byHand ? 'paused' : 'queued';
    // When: a book started after this, in the place it gave up, steps back for it when it is resumed.
    if (byHand) job.pausedAt = Date.now();
    job.note = '';
    return;
  }
  if (queueHalts(reason)) {
    job.status = 'attention';
    job.halted = true;
    job.note = reason;
    notifyBuild({ title: 'A book needs you', text: `“${job.name}”: ${reason}. Its site's other books wait; the rest go on.` });
    // Its site's other books downloading beside it stop too, after the page under way, and wait with it.
    const site = siteOfJob(job);
    for (const other of webQueue) {
      const under = other !== job && other.status === 'running' && siteOfJob(other) === site ? queueJobs.get(other.id) : null;
      if (under) { under.siteStop = true; under.pausing = true; }
    }
    return;
  }
  const at = job.links[0]?.url || '';
  job.stops = job.lastStop === at ? (job.stops || 0) + 1 : 1;
  job.lastStop = at;
  if (job.stops >= QUEUE_MAX_STOPS) {
    job.status = 'attention';
    job.note = `stopped ${job.stops} times at ${job.links[0]?.text || 'the same chapter'}: ${reason}`;
    notifyBuild({ title: 'A book needs you', text: `“${job.name}”: ${job.note}` });
    return;
  }
  job.status = 'retry';
  job.retryAt = Date.now() + QUEUE_RETRY_MS;
  job.note = reason;
}

/** A queued book's progress: its own row in the progress panel, and its time left. */
let unfinishedAt = 0;
function trackJob(job, under, message, at, now, counts) {
  const run = under.run;
  // Its mark on the shelf, filled as the chapters come: once a second at most.
  if (counts && Date.now() - unfinishedAt > 1000) {
    unfinishedAt = Date.now();
    setTimeout(markUnfinished, 0);
  }
  const finish = under.finish;
  const chapters = run.delays.reduce((sum, part) => sum + (part?.chapters || 0), 0);
  const before = run.delays.slice(0, Math.max(0, at)).reduce((sum, part) => sum + (part?.chapters || 0), 0);
  const nowMs = Date.now();
  if (run.at !== at) Object.assign(run, { at, partStart: nowMs, lastCame: nowMs, done: undefined, total: undefined, samples: [], shown: null });
  if (counts) {
    const came = counts.done - (run.done ?? counts.done);
    if (came > 0) {
      const each = (nowMs - run.lastCame) / came;
      for (let i = 0; i < came; i += 1) run.samples.push(each);
      run.samples.splice(0, Math.max(0, run.samples.length - RECENT_CHAPTERS));
      run.lastCame = nowMs;
    }
    Object.assign(run, { done: counts.done, total: counts.total });
    if (counts.stats) {
      run.stats = counts.stats;
      noteSiteCost(siteOfJob(job), run);
    }
  }
  if (now !== undefined) {
    finish.activity(now);
    run.waitingUntil = now?.kind === 'wait' && now.why ? now.until : 0;
  }
  let left = '';
  if (Number.isFinite(run.total) && Number.isFinite(run.done) && run.done < run.total) {
    const estimate = timeLeft(run, nowMs);
    if (estimate) {
      run.shown = steady(run.shown == null ? null : Math.max(0, run.shown - (nowMs - run.shownAt)), estimate.ms);
      run.shownAt = nowMs;
      left = ` · ~${span(run.shown)} left`;
    }
  }
  /* Over the whole book, the chapters it had before this run counted -- a book resumed
   * after a pause goes on from where it was ("320 of 561"), its bar too, rather than
   * from nothing ("0 of 241"), as its mark on the shelf does (jobDone). While the book
   * so far is copied in first, it stands at what it had. */
  const had = run.had || 0;
  const onWeb = Number.isInteger(at) && !!run.delays[at] && Number.isFinite(run.total) && Number.isFinite(run.done);
  const count = onWeb ? `${had + run.done} of ${had + run.total}${left}`
    : had && chapters ? `${had} of ${had + chapters}` : '';
  finish.say(`Queue · ${job.name}`, chapters && Number.isInteger(at) ? Math.min(1, (had + before + (run.delays[at] ? counts?.done ?? 0 : 0)) / (had + chapters)) : null, count);
  job.progress = count;
  /* Its own line, said again in place: the list is not drawn anew at every
   * step of a download -- a tap that landed on a row just replaced went
   * nowhere, and with a book downloading the list could hardly be tapped. */
  paintJobLine(job);
}

/** One queued book's line, said again where it is; and the queue's heading. */
function paintJobLine(job) {
  const row = [...(el('build-queue-list')?.children || [])].find((each) => each.dataset.job === job.id);
  const line = row?.querySelector('small');
  if (line) line.textContent = jobState(job);
  paintQueueHead();
}

/** How long the queue has yet to go: each book's chapters at its site's pace, sites side by side up to "at once". */
function queueTimeLeft() {
  const now = Date.now();
  const held = sitesHeld();
  const running = [];
  const waiting = [];
  for (const job of webQueue) {
    if (!['queued', 'retry', 'running'].includes(job.status)) continue;
    const site = siteOfJob(job);
    // A site holding for the reader downloads nothing until it is seen to.
    if (job.status !== 'running' && held.has(site)) continue;
    const each = costOfSite(site);
    if (job.status === 'running') {
      const run = queueJobs.get(job.id)?.run;
      const known = run && Number.isFinite(run.total) ? timeLeft(run, now) : null;
      // Its part under way, as its own estimate has it; anything after it (none, mostly) at the site's cost.
      const later = run?.delays ? run.delays.slice((run.at ?? 0) + 1).reduce((sum, part) => sum + (part?.chapters || 0), 0) : 0;
      const ms = known ? known.ms : job.links.length * each;
      running.push({ site, end: now + ms + later * each });
    } else {
      waiting.push({ site, ms: job.links.length * each, from: job.status === 'retry' ? Math.max(now, job.retryAt || now) : now });
    }
  }
  if (!running.length && !waiting.length) return 0;
  /* Played out: the queue's order, up to "at once" side by side, no more of a
   * site than "per site", a book to try again not before its time. */
  const lanes = Math.max(1, queueState.atOnce);
  const active = running.map(({ site, end }) => ({ site, end }));
  let last = Math.max(now, ...active.map((each) => each.end));
  let t = now;
  for (let guard = 0; waiting.length && guard < 10000; guard += 1) {
    for (let i = active.length - 1; i >= 0; i -= 1) if (active[i].end <= t) active.splice(i, 1);
    for (let i = 0; i < waiting.length && active.length < lanes;) {
      const book = waiting[i];
      const ofSite = active.filter((each) => each.site === book.site).length;
      if (book.from <= t && ofSite < perSiteFor(book.site)) {
        active.push({ site: book.site, end: t + book.ms });
        last = Math.max(last, t + book.ms);
        waiting.splice(i, 1);
      } else {
        i += 1;
      }
    }
    if (!waiting.length) break;
    const next = Math.min(...active.map((each) => each.end).filter((end) => end > t), ...waiting.map((each) => each.from).filter((from) => from > t));
    if (!Number.isFinite(next)) break;
    t = next;
  }
  return Math.max(0, last - now);
}

/* What a chapter of a site costs, for books of it not yet begun: what one of
 * its books downloading now is taking (once a few chapters have come), else
 * what it took last time -- kept, and moved to the delay now set for it --
 * else a guess from the delay. Measured costs are kept between runs. */
let siteCosts = {};   // site -> { each, gap, at }
const SITE_COSTS_KEPT = 300;

function costOfSite(site) {
  const gap = delaysFor(site).gap;
  const cycle = (delay) => Math.max(STAY_GUESS_MS, delay);
  for (const job of webQueue) {
    if (job.status !== 'running' || siteOfJob(job) !== site) continue;
    const run = queueJobs.get(job.id)?.run;
    const part = run?.delays?.[run.at];
    const cost = run && run.stats?.chapters >= 3 ? chapterCost(run, part) : null;
    if (cost) return cost.each;
  }
  const kept = siteCosts[site];
  if (kept && kept.each > 0) return Math.max(1000, kept.each - cycle(kept.gap || 0) + cycle(gap));
  return (PAGE_GUESS_MS - STAY_GUESS_MS) + cycle(gap);
}

/** A book of the site has come far enough to say what its chapters cost: kept for next time. */
function noteSiteCost(site, run) {
  const part = run?.delays?.[run.at];
  if (!site || !(run?.stats?.chapters >= 3)) return;
  const cost = chapterCost(run, part);
  if (!cost || !(cost.each > 0)) return;
  siteCosts[site] = { each: Math.round(cost.each), gap: part.gap, at: Date.now() };
  const sites = Object.keys(siteCosts);
  if (sites.length > SITE_COSTS_KEPT) {
    sites.sort((a, b) => (siteCosts[a].at || 0) - (siteCosts[b].at || 0));
    for (const old of sites.slice(0, sites.length - SITE_COSTS_KEPT)) delete siteCosts[old];
  }
}

/** "07:35": when, by the clock, something is due. */
const clockAt = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** What a queued book is doing, said in a line. */
function jobState(job) {
  const host = siteOfJob(job);
  // Its saved book number was another book's (checkSavedBooks): said until it runs.
  const repointed = job.repointed && job.status !== 'done' && job.status !== 'running'
    ? ` · was pointed at ${job.repointed}, not its own book — begins a book of its own` : '';
  return jobWords(job, host) + repointed;
}

function jobWords(job, host) {
  const chapters = `${job.total || job.links.length} chapters${host ? ` · ${host}` : ''}`;
  switch (job.status) {
    case 'running': {
      // Paused by hand: said at once, though it stops only after the chapter under way.
      const under = queueJobs.get(job.id);
      if (under?.pausing && !under.yielding && !under.siteStop) return 'Pausing — after the chapter under way, which is kept';
      return `Downloading · ${job.progress || 'starting…'}`;
    }
    case 'retry': return `Trying again at ${clockAt(job.retryAt || Date.now())} — last time ${web.shortReason(job.note) || job.note || 'it stopped'} · ${job.links.length} left`;
    case 'attention': return `Needs you: ${job.note || 'it stopped'} · ${job.links.length} left`;
    case 'paused': return `Paused · ${job.links.length} of ${job.total} left`;
    case 'done': return job.kind === 'refetch'
      ? `Done · ${job.done || 0} of ${job.total} short chapters came back longer`
      : `Done · ${job.done || job.total} chapters, on the shelf`;
    default: {
      const held = sitesHeld().has(host) ? ' · waiting: its site needs you' : '';
      if (job.kind === 'refetch') return `${job.links.length} short chapter${job.links.length === 1 ? '' : 's'} to fetch again${host ? ` · ${host}` : ''}${held}`;
      if (job.kind === 'check') return `To check for new chapters${host ? ` · ${host}` : ''}${held}`;
      return `${job.bookId != null ? `${job.links.length} chapters to come, carrying its book on${host ? ` · ${host}` : ''}` : chapters}${held}`;
    }
  }
}

/** The queue's heading: how its books stand, the time to go, and start or pause. */
function paintQueueHead() {
  const box = el('build-queue');
  if (!box) return;
  const count = (status) => webQueue.filter((job) => job.status === status).length;
  const running = count('running');
  const waiting = count('queued') + count('retry');
  const parts = [];
  if (running) parts.push(`${running} downloading`);
  if (waiting) parts.push(`${waiting} waiting`);
  if (count('attention')) parts.push(`${count('attention')} need${count('attention') === 1 ? 's' : ''} you`);
  if (count('paused')) parts.push(`${count('paused')} paused`);
  if (count('done')) parts.push(`${count('done')} done`);
  el('build-queue-title').textContent = `Queue · ${parts.join(', ') || 'empty'}`;
  // Eased toward a new estimate, as a download's own time left is, not jumping with each chapter.
  const now = Date.now();
  const target = queueTimeLeft();
  queueState.shown = target ? steady(queueState.shown == null ? null : Math.max(0, queueState.shown - (now - queueState.shownAt)), target) : null;
  queueState.shownAt = now;
  const ms = queueState.shown;
  const perSite = (queueState.perSite === 1 ? 'never two from one site' : `up to ${queueState.perSite} from one site`)
    + (Object.values(siteOptions).some((options) => Number.isInteger(options?.perSite)) ? ' unless a site says otherwise in Sites' : '');
  el('build-queue-note').textContent = `${ms ? `About ${span(ms)} to go, done by ~${clockAt(now + ms)}. ` : ''}`
    + `Each a book of its own; up to ${queueState.atOnce} at once, ${perSite}. `
    + `Each site at its own remembered delay, pictures ${webState.pictures ? 'on' : 'off'}.`;
  const go = el('build-queue-go');
  playButton(go, queueState.running ? 'pause' : 'play', queueState.running ? 'Pause all' : (count('paused') ? 'Resume all' : 'Start queue'));
  go.disabled = !queueState.running && !webQueue.some((job) => ['queued', 'retry', 'paused'].includes(job.status));
}

/**
 * A slider set only on purpose: a drag along it, or a tap on it.
 *
 * Left to the browser, a swipe up the page that began on the slider set it to
 * wherever the finger first came down -- three-quarters across, where a right
 * thumb scrolls, is 4 of 5 -- and kept it: the queue's "Per site" went to 4 for
 * no one having touched it. So the slider itself takes no touch; its row does,
 * and moves it only once a finger has gone sideways (a scroll up or down is let
 * go to the page), or came down and up without moving. The keys still move it.
 */
function swipeSafeSlider(row, range, min, max, moved, set) {
  range.classList.add('swipe-safe');
  let touch = null;
  const valueAt = (x) => {
    const box = range.getBoundingClientRect();
    const thumb = 22;   // as drawn (app.css): its middle reaches the ends, not its edges
    const along = Math.max(0, Math.min(1, (x - box.left - thumb / 2) / Math.max(1, box.width - thumb)));
    return Math.round(min + along * (max - min));
  };
  const moveTo = (n) => {
    if (String(n) === range.value) return;
    range.value = String(n);
    moved();
  };
  row.addEventListener('pointerdown', (event) => {
    if (event.button > 0) return;
    touch = { id: event.pointerId, x: event.clientX, y: event.clientY, was: range.value, dragging: false };
  });
  row.addEventListener('pointermove', (event) => {
    if (!touch || event.pointerId !== touch.id) return;
    const dx = event.clientX - touch.x;
    const dy = event.clientY - touch.y;
    if (!touch.dragging) {
      // Up or down first: the page being scrolled, not the slider.
      if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) { touch = null; return; }
      if (Math.abs(dx) <= 8) return;
      touch.dragging = true;
      row.classList.add('dragging');
      try { row.setPointerCapture(event.pointerId); } catch { /* gone */ }
    }
    event.preventDefault();
    moveTo(valueAt(event.clientX));
  });
  const end = (event, kept) => {
    if (!touch || event.pointerId !== touch.id) return;
    const was = touch;
    touch = null;
    row.classList.remove('dragging');
    if (!kept) {
      if (was.dragging) { range.value = was.was; moved(); }
      return;
    }
    if (!was.dragging) moveTo(valueAt(event.clientX));   // a tap: there
    if (range.value !== was.was) set(Number(range.value));
  };
  row.addEventListener('pointerup', (event) => end(event, true));
  row.addEventListener('pointercancel', (event) => end(event, false));
}

/** The queue on Build's index: each book and what it is doing, the settings all share, start or pause. */
function paintQueue() {
  const box = el('build-queue');
  if (!box) return;
  box.hidden = !webQueue.length;
  paintQueueHead();
  /* The lock: shut, nothing in the queue is removed or moved -- no ✕, no arrows,
   * no Clear done -- so a slip of the finger costs nothing. Books are still
   * added, opened to be named, paused and retried. */
  const locked = queueState.locked;
  const lock = el('build-queue-lock');
  if (lock) {
    lock.setAttribute('aria-pressed', String(locked));
    lock.title = locked ? 'Unlock the queue' : 'Lock the queue';
    lock.setAttribute('aria-label', lock.title);
    lock.innerHTML = locked
      ? '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>'
      : '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/></svg>';
  }
  const count = (status) => webQueue.filter((job) => job.status === status).length;
  /* At once: up to ten books side by side -- each from a site of its own, each
   * site asked no faster than its delay, so more at once asks no one site more.
   * Two sliders, a row each, with what they are set to beside them. */
  const once = el('build-queue-once');
  // Not drawn again under a finger dragging one of its sliders (it is let go of, and kept, first).
  if (once && !once.querySelector('.queue-slider.dragging')) {
    once.replaceChildren();
    const slider = (name, max, value, set) => {
      const row = document.createElement('label');
      row.className = 'queue-slider';
      const label = document.createElement('span');
      label.className = 'muted';
      label.textContent = name;
      const range = document.createElement('input');
      range.type = 'range';
      range.min = '1';
      range.max = String(max);
      range.step = '1';
      range.value = String(value);
      range.setAttribute('aria-label', name);
      const shown = document.createElement('output');
      shown.textContent = String(value);
      const fill = () => range.style.setProperty('--filled', `${((Number(range.value) - 1) / (max - 1)) * 100}%`);
      fill();
      // Said as it moves; kept once let go.
      range.oninput = () => { shown.textContent = range.value; fill(); };
      range.onchange = () => { const n = Number(range.value); if (n >= 1 && n <= max) set(n); };
      swipeSafeSlider(row, range, 1, max, range.oninput, (n) => { if (n >= 1 && n <= max) set(n); });
      row.append(label, range, shown);
      once.appendChild(row);
      return range;
    };
    slider('At once', QUEUE_AT_ONCE_MAX, queueState.atOnce, (n) => { queueState.atOnce = n; stepBackOver(); saveQueue(); pumpQueue(); });
    // Per site: one, unless set higher -- each more asks that site as often again.
    slider('Per site', QUEUE_PER_SITE_MAX, queueState.perSite, (n) => {
      if (n === queueState.perSite) return;
      queueState.perSite = n;
      stepBackOver();
      saveQueue();
      pumpQueue();
      if (n > 1) toast(`Up to ${n} books from one site at once — each at the site's delay, so it is asked ${n} times as often. `
        + 'A site read in the browser (OCR, or "Read in the browser") still opens one page at a time, so its books take turns: no faster.', 8000);
    });
    // Each site's own: its delay, its books at once, mobile data (Sites).
    const sites = document.createElement('button');
    sites.className = 'btn ghost queue-sites';
    sites.id = 'build-queue-sites';
    sites.textContent = 'Sites…';
    sites.title = "Each site's delays, books at once, and mobile data";
    sites.onclick = () => show('sites');
    once.appendChild(sites);
    if (count('done') && !locked) {
      const clear = document.createElement('button');
      clear.className = 'chip';
      clear.textContent = 'Clear done';
      clear.onclick = () => { webQueue = webQueue.filter((job) => job.status !== 'done'); saveQueue(); renderWorkshop(); };
      once.appendChild(clear);
    }
  }
  const list = el('build-queue-list');
  const icon = (label, path, onclick, disabled = false) => {
    const button = document.createElement('button');
    button.className = 'icon-btn';
    button.title = label;
    button.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path}"/></svg>`;
    button.disabled = disabled;
    button.onclick = onclick;
    return button;
  };
  const word = (label, onclick) => {
    const button = document.createElement('button');
    button.className = 'chip';
    button.textContent = label;
    button.onclick = onclick;
    return button;
  };
  const makeRow = (job, at) => {
    const row = document.createElement('li');
    row.dataset.status = job.status;
    row.dataset.job = job.id;
    row.innerHTML = `<span class="col"><b>${escapeText(shortenMiddle(job.name))}</b>`
      + `<small class="muted">${escapeText(jobState(job))}</small></span>`;
    /* Not downloading this moment -- queued, paused, waiting to try again --
     * tapped anywhere but its buttons, it opens: title, author, cover, folder,
     * chapters. Done, its book opens. Downloading, said so. */
    const editable = job.status !== 'running' && job.status !== 'done';
    const readable = job.status === 'done' && job.bookId != null;
    if (editable || readable) row.querySelector('.col').classList.add('editable');
    row.onclick = async (event) => {
      if (event.target.closest('button')) return;
      if (editable) openJobEdit(job.id);
      else if (job.status === 'running') toast('Downloading now — pause it to change it, or wait till it is done.');
      else if (readable) {
        const book = await store.get('books', job.bookId).catch(() => null);
        if (book && library.onShelf(book)) openBook(book);
        else toast('Its book is no longer on the shelf.');
      }
    };
    const move = (by) => () => { webQueue.splice(at + by, 0, ...webQueue.splice(at, 1)); saveQueue(); renderWorkshop(); };
    if (job.status === 'running') {
      const under = queueJobs.get(job.id);
      // Asked to pause: said at once, and stops after the chapter under way (it is kept).
      const pause = playButton(word('', () => pauseRunningJob(job)), 'pause', `Pause “${job.name}”`);
      pause.disabled = !!under?.pausing;
      row.appendChild(pause);
    } else {
      /* Paused: carried on from where it stopped. With the queue going, it
       * takes its turn; with the queue paused, it alone goes -- the others
       * stay as they are. */
      if (job.status === 'paused') {
        row.appendChild(playButton(word('', () => resumeJob(job)), 'play', `Resume “${job.name}”`));
      }
      /* Waiting its turn: paused where it stands, so the queue goes on without it
       * until it is resumed. Each book, not only the one downloading. */
      if (job.status === 'queued' || job.status === 'retry') {
        row.appendChild(playButton(word('', () => {
          job.status = 'paused';
          job.pausedAt = Date.now();
          saveQueue();
        }), 'pause', `Pause “${job.name}”`));
      }
      if (job.status === 'attention') {
        // Past a check in the site itself, then tried again; or just tried again.
        if (web.wantsCheck(job.note) && web.canOpenSite()) {
          row.appendChild(word('Open site', async () => { await web.openSite(job.sources?.[0] || job.links[0]?.url).catch(() => {}); }));
        }
        const retry = () => { job.status = 'queued'; job.stops = 0; job.halted = false; saveQueue(); if (queueState.running) pumpQueue(); else resumeJob(job); };
        /* Stopped for scrambled text: read by OCR (from the page as it shows), or
         * downloaded anyway, its scrambled characters kept as gaps -- for the site. */
        if (web.scrambled(job.note)) {
          const site = siteOfJob(job);
          if (site && !ocrSites[site]) {
            row.appendChild(word('Read by OCR', () => {
              ocrSites[site] = 'always';
              delete scrambledSites[site];
              store.saveSettings({ ocrSites, scrambledSites }).catch(() => {});
              toast(`${site}: chapters read by OCR, from the page as it shows — slower. Off again from OCR on the website screen.`, 6000);
              retry();
            }));
          }
          row.appendChild(word('Download anyway', () => {
            if (site) {
              scrambledSites[site] = true;
              delete ocrSites[site];
              store.saveSettings({ ocrSites, scrambledSites }).catch(() => {});
            }
            toast(`${site || 'This site'}: its scrambled text kept as it comes — it shows as gaps in the book. Turn OCR on for the site to read it instead.`, 7000);
            retry();
          }));
        } else row.appendChild(word('Retry', retry));
      } else if (job.status === 'retry') {
        row.appendChild(word('Now', () => { job.retryAt = 0; saveQueue(); pumpQueue(); }));
      }
      if (locked) return row;
      if (job.status !== 'done') {
        row.appendChild(icon('Move up', 'M12 19V5M5 12l7-7 7 7', move(-1), at === 0));
        row.appendChild(icon('Move down', 'M12 5v14M5 12l7 7 7-7', move(1), at === webQueue.length - 1));
      }
      row.appendChild(icon('Remove from the queue', 'M6 6l12 12M18 6L6 18', () => {
        webQueue.splice(at, 1);
        saveQueue();
        renderWorkshop();
        if (queueState.running) pumpQueue();
      }));
    }
    return row;
  };
  /* Rows kept where nothing about them changed but the words under the
   * title. Redrawn every time anything in the queue moved, a row's pause
   * button was replaced under a finger -- the tap landed on a button no
   * longer there, and nothing paused. */
  const shown = [...list.children];
  const sameOrder = shown.length === webQueue.length && shown.every((row, i) => row.dataset.job === webQueue[i].id && row.jobRef === webQueue[i]);
  const fresh = [];
  webQueue.forEach((job, at) => {
    const sig = [job.status, job.name, at, webQueue.length, locked, job.note || '', !!queueJobs.get(job.id)?.pausing,
      sitesHeld().has(siteOfJob(job))].join('|');
    if (sameOrder && shown[at].dataset.sig === sig) {
      const words = shown[at].querySelector('small.muted');
      if (words) words.textContent = jobState(job);
      return;
    }
    const row = makeRow(job, at);
    row.dataset.sig = sig;
    row.jobRef = job;
    if (sameOrder) shown[at].replaceWith(row);
    else fresh.push(row);
  });
  if (!sameOrder) list.replaceChildren(...fresh);
}

/* ── overnight ─────────────────────────────────────────────────────────
 *
 * A website of six hundred chapters, left to build overnight with the phone
 * on. A site that turns requests away, a page that will not load, the app
 * cut off: any of them stops it, and nobody is awake to carry it on. With
 * Overnight ticked, a build that stops on its own (not by Pause & keep) is
 * carried on every 15 minutes -- the book it got to and the rest after it,
 * as Carry on does -- until it is all there. A chapter the site says is
 * gone (404) is passed over and said in the morning; the same chapter
 * stopping it five times running ends the night, and says so. The shorter
 * books each carry leaves behind go to the Bin, so the morning has one.
 */
const OVERNIGHT_MS = 15 * 60 * 1000;
const OVERNIGHT_SAME_STOPS = 5;
let overnight = false;
const night = { timer: null, at: 0, run: null, why: '', lastStop: '', sameStops: 0, made: new Set(), earlier: new Map(), skipped: [] };
store.settings().then((settings) => {
  overnight = settings.buildOvernight === true;
  const box = el('build-overnight');
  if (box) box.checked = overnight;
}).catch(() => {});

function keepAwake(on) {
  try { window.GrimoireNative?.keepScreenOn?.(on); } catch { /* not in the app */ }
}

/** Carry it on in 15 minutes; false when the night is over instead. */
function scheduleOvernight(run, why, stopAt = '') {
  if (stopAt && stopAt === night.lastStop) night.sameStops += 1;
  else { night.lastStop = stopAt; night.sameStops = 1; }
  if (night.sameStops >= OVERNIGHT_SAME_STOPS) {
    endOvernight();
    const text = `It stopped at the same chapter ${OVERNIGHT_SAME_STOPS} times running — ${why}. What came is on the shelf, and the rest is in Build.`;
    toast(`Overnight build gave up. ${text}`, 12000);
    notifyBuild({ title: 'Overnight build gave up', text });
    return false;
  }
  clearTimeout(night.timer);
  night.at = Date.now() + OVERNIGHT_MS;
  night.run = run;
  night.why = why;
  night.timer = setTimeout(() => {
    const go = night.run;
    night.timer = null;
    night.run = null;
    paintOvernight();
    Promise.resolve(go?.()).catch(() => {});
  }, OVERNIGHT_MS);
  keepAwake(true);
  paintOvernight();
  return true;
}

function endOvernight() {
  clearTimeout(night.timer);
  night.timer = null;
  night.run = null;
  night.lastStop = '';
  night.sameStops = 0;
  if (!buildRun) keepAwake(false);
  paintOvernight();
}

function paintOvernight() {
  const note = el('build-overnight-note');
  if (!note) return;
  if (!night.timer) { note.hidden = true; note.replaceChildren(); return; }
  const at = new Date(night.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  note.innerHTML = `<p><b>Overnight: carrying on at ${escapeText(at)}</b> — it stopped: ${escapeText(night.why)}.`
    + '<small>Keep the app open and the phone on. Tap Stop trying to leave it as it is.</small></p>'
    + '<div class="web-row"><button class="btn ghost" data-stop>Stop trying</button>'
    + '<button class="btn primary" data-now>Try now</button></div>';
  note.querySelector('[data-stop]').onclick = () => { endOvernight(); toast('Overnight stopped — what is left stays in Build'); };
  note.querySelector('[data-now]').onclick = () => {
    const go = night.run;
    clearTimeout(night.timer);
    night.timer = null;
    night.run = null;
    paintOvernight();
    Promise.resolve(go?.()).catch(() => {});
  };
  note.hidden = false;
}

/** After a build, with Overnight on: carry it on later, or the night is done. */
function overnightAfter({ book, failed, kept, paused }) {
  if (!overnight) return false;
  if (book) night.made.add(book.id);
  if (paused) { endOvernight(); return false; }
  // Blocked outright: coming back every 15 minutes would only keep it blocked.
  if (kept && web.blocked(kept.reason || failed[0]?.reason)) {
    endOvernight();
    const text = 'The site blocked this connection (Cloudflare). Overnight has stopped: wait some hours, then carry on, more slowly.';
    toast(`Overnight stopped. ${text}`, 15000);
    notifyBuild({ title: 'Overnight stopped', text });
    return true;   // said; no other notification
  }
  if (!kept) {
    // All there: the night's work is done.
    const skipped = night.skipped.splice(0);
    endOvernight();
    if (skipped.length && book) {
      toast(`Overnight: “${book.title}” is done. Passed over, gone from the site: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''}.`, 15000);
    }
    return false;
  }
  // A check that wants a person: nobody is there to pass it, and coming back every 15 minutes asks the site for nothing.
  if (web.wantsCheck(kept.reason || failed[0]?.reason)) {
    endOvernight();
    const text = 'The site wants its check passed by a person. Overnight has stopped: in Build, tap Open the site, pass it, then carry on.';
    toast(`Overnight stopped. ${text}`, 15000);
    notifyBuild({ title: 'Overnight stopped', text });
    return true;
  }
  // A chapter the site says is gone will never come: passed over, said in the morning.
  let left = kept;
  if (web.gone(kept.reason) && kept.links.length > 1) {
    night.skipped.push(kept.links[0].text || kept.links[0].url);
    left = { ...kept, links: kept.links.slice(1) };
    webLeftovers = webLeftovers.map((each) => (each.id === kept.id ? left : each));
    saveLeftovers();
  }
  return scheduleOvernight(() => carryOnLeftover(left), failed[0]?.reason || 'it stopped', kept.links[0]?.url || '');
}

function wireBuildOvernight() {
  const box = el('build-overnight');
  if (!box) return;
  box.onchange = () => {
    overnight = box.checked;
    store.saveSettings({ buildOvernight: overnight }).catch(() => {});
    if (!overnight) endOvernight();
    toast(overnight
      ? 'Overnight on — a website build that stops is carried on every 15 minutes until it is done. Keep the app open and the phone on.'
      : 'Overnight off');
  };
}

/* ── a notification when a build ends ─────────────────────────────────
 *
 * "Notify me when it's built or stops", in Build: a website of six hundred
 * chapters is an hour or two of downloading, not something to sit and
 * watch. Off until it is turned on; turning it on is when Android is asked
 * whether Grimoire may notify at all. Remembered.
 */
let buildNotify = false;
const canNotifyNow = () => {
  try { return !!window.GrimoireNative?.canNotify?.(); } catch { return false; }
};
store.settings().then((settings) => {
  buildNotify = settings.buildNotify === true;
  const box = el('build-notify');
  if (box) box.checked = buildNotify && canNotifyNow();
}).catch(() => {});

/** Said in a notification, if that was asked for: what became of a build. */
function notifyBuild({ title, text }) {
  if (!buildNotify) return;
  try { window.GrimoireNative?.notify?.(title, text); } catch { /* not in the app */ }
}

/** Android's answer to "may Grimoire notify?". */
function answerNotify(allowed) {
  buildNotify = !!allowed;
  const box = el('build-notify');
  if (box) box.checked = buildNotify;
  store.saveSettings({ buildNotify }).catch(() => {});
  toast(allowed
    ? 'You will get a notification when a build is done, paused or stopped'
    : 'Grimoire is not allowed to notify — turn its notifications on in Android settings, then tick this again', 7000);
}

function wireBuildNotify() {
  const box = el('build-notify');
  if (!box) return;
  box.onchange = () => {
    if (!box.checked) {
      buildNotify = false;
      store.saveSettings({ buildNotify }).catch(() => {});
      return;
    }
    if (canNotifyNow()) { answerNotify(true); return; }
    // Ticked once Android says yes, not before.
    box.checked = false;
    try { window.GrimoireNative.askToNotify(); } catch { answerNotify(false); }
  };
}

function wireBuildCover() {
  el('build-cover-pick').onclick = () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = blobs.COVER_ACCEPT;
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file) return;
      try {
        // Decoded and re-encoded, as in Details: a picture the picker offered
        // but the WebView cannot draw is refused here, not built in blank.
        buildCover = await blobs.normaliseCover(file);
        buildCoverFrom = 'file';
        await paintBuildCover();
      } catch (error) {
        toast(error.message, 6000);
      }
    };
    picker.click();
  };
  el('build-cover-clear').onclick = async () => {
    buildCover = null;
    buildCoverFrom = 'first';
    await paintBuildCover();
  };
  el('build-cover-from-books').onclick = () => openBuildCoverPick();
  el('cover-pick-cancel').onclick = () => closeCoverPick();
  el('cover-pick-sheet').onclick = (e) => { if (e.target === el('cover-pick-sheet')) closeCoverPick(); };
}

function renderWorkshop() {
  const list = el('build-list');
  const parts = build.contents();
  // Something just added (from the Website screen, the shelf, files): shown, not the index.
  if (parts.length > shownParts && !buildRun) buildIndex = false;
  shownParts = parts.length;
  paintBuildIndex();
  paintLeftovers(parts);

  el('build-empty').hidden = parts.length > 0;
  el('build-naming').hidden = parts.length === 0;
  el('build-foot').hidden = parts.length === 0;
  // Only where the app can notify at all (not in a plain browser).
  const notifyRow = el('build-notify-row');
  if (notifyRow) notifyRow.hidden = parts.length === 0 || typeof window.GrimoireNative?.notify !== 'function';
  const overnightRow = el('build-overnight-row');
  if (overnightRow) overnightRow.hidden = !parts.some((part) => part.web) && !night.timer && !webQueue.length;
  paintQueue();
  // Where it will be filed, said before it is built: the folder the shelf is
  // open at is two tabs away from here.
  el('build-count').textContent = parts.length
    ? `${parts.length} part${parts.length === 1 ? '' : 's'}${(buildFolder ?? activeFolder) ? ` · into “${buildFolder ?? activeFolder}”` : ''}` : '';
  paintBuildFoot();

  /* The suggested name follows what has been added, until it is typed over.
   *
   * Adding three more volumes should improve the suggestion; it should not
   * throw away a name someone has already chosen. */
  const suggested = build.suggestedName(parts);
  if (!buildTitleTouched) el('build-title').value = suggested;
  el('build-eyebrow').textContent = parts.length
    ? (el('build-title').value || suggested) : 'Join files into one';
  if (buildIndex) {
    const editing = editingJob && webQueue.find((job) => job.id === editingJob);
    el('build-eyebrow').textContent = editing ? `Queued · ${editing.name}` : 'Every novel: building and queued';
  }
  // Follows the first part as parts are added and moved.
  paintBuildCover();

  list.innerHTML = '';
  parts.forEach((part, at) => {
    const row = document.createElement('div');
    row.className = 'build-row';
    row.innerHTML = `<span class="build-num">${at + 1}</span>`
      + `<span class="build-what"><b>${escapeText(shortenMiddle(part.name))}</b>`
      + `<small>${escapeText(build.describe(part))}</small></span>`;

    const moves = document.createElement('div');
    moves.className = 'build-move';
    for (const [by, label, path] of [
      [-1, 'Move up', 'M12 19V5M5 12l7-7 7 7'],
      [1, 'Move down', 'M12 5v14M5 12l7 7 7-7'],
    ]) {
      const button = document.createElement('button');
      button.className = 'icon-btn';
      button.title = label;
      button.innerHTML = `<svg viewBox="0 0 24 24"><path d="${path}"/></svg>`;
      button.disabled = by < 0 ? at === 0 : at === parts.length - 1;
      button.onclick = () => { build.move(part.id, by); renderWorkshop(); };
      moves.appendChild(button);
    }
    const remove = document.createElement('button');
    remove.className = 'icon-btn';
    remove.title = 'Remove';
    remove.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    remove.onclick = () => { build.drop(part.id); renderWorkshop(); };
    moves.appendChild(remove);

    row.appendChild(moves);
    list.appendChild(row);
  });
}

/* ── chapters a website would not give ────────────────────────────────
 *
 * A site that has had enough -- "too many requests" -- or a page that was
 * down for a minute leaves a built book short a few chapters. Those pages
 * are kept, address and all, and offered in Build to download as another
 * book once the site is willing. Kept in the settings, so closing the app in
 * the meantime loses nothing.
 */

let webLeftovers = [];
store.settings().then((settings) => {
  webLeftovers = Array.isArray(settings.webLeftovers) ? settings.webLeftovers : [];
  markUnfinished();
  if (current === 'workshop') renderWorkshop();
}).catch(() => {});

const saveLeftovers = () => {
  markUnfinished();
  return store.saveSettings({ webLeftovers }).catch(() => {});
};

/* The books on the shelf with more to come: a stopped download's leftover
 * carries its book on, and so does a queued book until it is done. Their
 * covers say so (library.js). Redrawn only when which they are changes. */
/* A queued book's chosen picture, on its book on the shelf -- the book so far,
 * carried on -- straight away, not only once the queue has built it. Also
 * at start, for books made before this was so. */
async function coverOnJobBook(job) {
  if (!job?.coverData || job.bookId == null) return false;
  const book = await store.get('books', job.bookId);
  if (!jobOwns(job, book)) return false;
  if (!book) return false;
  const blob = await fetch(job.coverData).then((response) => response.blob());
  if (book.coverCustom && book.coverBytes === blob.size) return false;
  // On the book as it is by then (the picture took a moment to read), in one transaction.
  const written = await store.update('books', job.bookId, (fresh) => (jobOwns(job, fresh)
    ? { ...fresh, coverBlob: blob, coverBytes: blob.size, coverCustom: true } : null));
  return !!written;
}

async function coversOnQueuedBooks() {
  let any = false;
  for (const job of webQueue) {
    if (job.status === 'done') continue;
    try { if (await coverOnJobBook(job)) any = true; } catch { /* left as it is */ }
  }
  if (any && current === 'library') refreshShelf().catch(() => {});
}

let unfinishedKey = '';
/* A queued book under way: its website chapters come so far in this run, and
 * how many this run is for. Counts are the part's own, so they are the
 * website's only once the run is on its website part (a book carried on is
 * copied in first, and its counts then are of that). */
function runCounts(job, run) {
  const onWeb = run && run.at === run.parts - 1 && Number.isFinite(run.total) && run.total > 0;
  return { came: onWeb ? run.done || 0 : 0, of: onWeb ? run.total : job.links?.length || 0 };
}
/** How far a queued book is, over the whole book: what it had before this run, and this run's share. */
export function jobDone(job, run) {
  const { came, of } = runCounts(job, run);
  const had = run?.had || 0;
  return had + of > 0 ? Math.min(1, Math.max(0, (had + came) / (had + of))) : 0;
}
function markUnfinished() {
  // Each book, with how many chapters are still to come for it.
  const left = new Map();
  const add = (id, count) => { if (id != null) left.set(id, (left.get(id) || 0) + (count || 0)); };
  for (const each of webLeftovers) add(each.bookId, each.links?.length);
  for (const job of webQueue) {
    // Short chapters fetched again add nothing to the book: it is not unfinished for them.
    if (job.status === 'done' || job.kind === 'refetch' || job.kind === 'check') continue;
    const run = queueJobs.get(job.id)?.run;
    // Under way: what its own count says is still to come; else every link it holds.
    const { came, of } = runCounts(job, run);
    add(job.bookId, run ? Math.max(0, of - came) : job.links?.length);
  }
  library.setUnfinished(left);
  /* Downloading now: each one's mark filled as far as the book has come --
   * the chapters it had before this run counted, so a book resumed after a
   * pause goes on from where it was rather than from nothing. */
  for (const job of webQueue) {
    const run = queueJobs.get(job.id)?.run;
    if (job.status !== 'running' || !run) continue;
    const mark = [...document.querySelectorAll('.tile[data-job]')]
      .find((node) => node.dataset.job === String(job.id))?.querySelector('.tile-unfinished');
    if (!mark) continue;
    const done = jobDone(job, run);
    mark.style.setProperty('--done', done.toFixed(3));
    mark.setAttribute('aria-label', `Not finished downloading: ${Math.round(done * 100)}%`);
  }
  // A novel just begun downloading: its book now on the shelf, drawn there.
  const making = [...webQueue].filter((job) => job.status === 'running' && queueJobs.get(job.id)?.run?.done > 0).map((job) => job.id).sort().join(',');
  const key = [...left.keys()].sort().join(',') + `|${making}`;
  if (key !== unfinishedKey) {
    unfinishedKey = key;
    shelfChanged();
    return;
  }
  // The same books: each mark's tray filled to where it is now, in place.
  for (const [id, count] of left) {
    const mark = document.querySelector(`.tile[data-book="${id}"] .tile-unfinished`);
    if (!mark) continue;
    const done = library.unfinishedDone(mark.dataset.have, count);
    mark.style.setProperty('--done', done.toFixed(3));
    mark.setAttribute('aria-label', `Not finished downloading: ${Math.round(done * 100)}%`);
  }
}

/* ── where a website's download stopped ───────────────────────────────
 *
 * Paused, or stopped at a page the site would not give: remembered by the
 * address of the book's contents page, apart from Build's list and its
 * leftovers -- so clearing either loses nothing, and listing the same book
 * again offers to resume from that chapter or start from the beginning.
 * A build that downloads to the end forgets it.
 */
let webStops = [];
store.settings().then((settings) => {
  webStops = Array.isArray(settings.webStops) ? settings.webStops : [];
}).catch(() => {});
const saveStops = () => store.saveSettings({ webStops }).catch(() => {});

/** A contents page's address, as one book is known by: no fragment, no
 *  page number, no trailing slash. */
function stopKey(address) {
  try {
    const url = new URL(String(address || '').trim());
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^(page|p|pg|paged|pageno)$/i.test(key)) url.searchParams.delete(key);
    return url.href.replace(/\/+$/, '');
  } catch {
    return String(address || '').trim().replace(/\/+$/, '');
  }
}

const stopFor = (address) => webStops.find((stop) => stop.key === stopKey(address)) || null;

/**
 * After a build: each website in it either went to the end, and where it
 * once stopped is forgotten, or stopped again, and that is remembered --
 * with the book it stopped short of, to carry on.
 */
function rememberStops(sources, failed, book) {
  const keys = new Set(sources.map(stopKey).filter(Boolean));
  webStops = webStops.filter((stop) => !keys.has(stop.key));
  for (const failure of failed || []) {
    const links = failure.web?.links;
    const source = failure.web?.sources?.[0];
    if (!links?.length || !source) continue;
    webStops.push({
      key: stopKey(source), url: links[0].url, text: links[0].text || '', left: links.length,
      reason: failure.web.reason || failure.reason || '', at: Date.now(),
      bookId: book?.id ?? null, bookTitle: book?.title || '',
    });
  }
  webStops = webStops.slice(-50);
  saveStops();
}
const LEFTOVER_SUFFIX = /\s+— (the rest|from .*)$/;

/**
 * Builds the app was closed or killed in the middle of: each a book of the
 * chapters that had come (they were kept as they came), and what was left --
 * the website from the chapter after, and any not begun -- kept in Build to
 * carry it on, with where it stopped remembered for the website screen.
 */
async function rescueCutBuilds() {
  const unfinished = (await store.all('books')).filter((book) => book.importing && book.building);
  const saved = [];
  for (const book of unfinished) {
    try {
      const kept = await build.rescueCutBuild(book);
      if (kept) saved.push(kept);
    } catch (error) {
      console.warn('A cut-off build could not be kept', error);
    }
  }
  if (!saved.length) return saved;
  // Read fresh: this runs before anything else has loaded them.
  const settings = await store.settings();
  webLeftovers = Array.isArray(settings.webLeftovers) ? settings.webLeftovers : [];
  markUnfinished();
  webStops = Array.isArray(settings.webStops) ? settings.webStops : [];
  /* A queued book cut off: back to its job -- the book so far, and the rest
   * still to come -- not to Build's leftovers. */
  const jobs = Array.isArray(settings.webQueue) ? settings.webQueue : [];
  for (const entry of saved) {
    const job = entry.book.queueJob && jobs.find((each) => each.id === entry.book.queueJob);
    if (!job) continue;
    const links = entry.rest.flatMap((part) => part.links || []).map(keptLink);
    // A book it was carrying on is superseded by this one.
    if (job.bookId != null && job.bookId !== entry.book.id) {
      await library.binBooks([job.bookId]).catch(() => {});
      job.earlier = [...new Set([...(job.earlier || []), job.bookId])];
    }
    Object.assign(job, { bookId: entry.book.id, done: entry.book.chapters, links, status: links.length ? 'queued' : 'done' });
    entry.queued = true;
    await coverOnJobBook(job).catch(() => {});
  }
  if (jobs.length) await store.saveSettings({ webQueue: jobs });
  for (const entry of saved) {
    if (entry.queued) continue;
    const { book, rest } = entry;
    const reason = 'cut off when the app closed';
    const failed = rest.map((part) => ({ name: part.name, reason, web: { ...part, reason } }));
    // The leftovers that build was carrying on are settled by it.
    const left = keepLeftovers(failed, rest.map((part) => part.leftover).filter(Boolean), book);
    rememberStops(rest.map((part) => part.sources?.[0]).filter(Boolean), failed, book);
    entry.left = left;
  }
  return saved;
}

/** Take a build's failures in; returns the newest kept, or null. */
function keepLeftovers(failed, retried = [], book = null) {
  webLeftovers = webLeftovers.filter((left) => !retried.includes(left.id));
  let newest = null;
  for (const failure of failed || []) {
    if (!failure.web?.links?.length) continue;
    /* Named for the book and where it picks up -- "The Lantern — from
     * Chapter 38" -- not for how many times it has been tried, so two of
     * them on the shelf can be told apart and put in order. */
    const base = String(failure.web.name || 'From the web').replace(LEFTOVER_SUFFIX, '');
    const from = String(failure.web.links[0]?.text || '').trim();
    newest = {
      id: `left-${Date.now()}-${webLeftovers.length}`,
      name: from ? `${base} — from ${from.length > 48 ? `${from.slice(0, 47)}…` : from}` : `${base} — the rest`,
      links: failure.web.links,
      sources: failure.web.sources || [],
      pictures: failure.web.pictures !== false,
      author: failure.web.author || '',
      gap: failure.web.gap,
      jitter: failure.web.jitter,
      reason: failure.web.reason || failure.reason || '',
      at: Date.now(),
      // The book it stopped short of, to carry on rather than start another.
      bookId: book?.id ?? null,
      bookTitle: book?.title || '',
    };
    webLeftovers.push(newest);
  }
  saveLeftovers();
  return newest;
}

/* A book that stopped, into the queue at its head: carried on there as one
 * book (the queue's own builds carry on from the book so far), or begun as
 * one if there is none. Settled as a leftover once queued. */
function leftoverToQueue(left, { ownBook = false } = {}) {
  const name = String(left.bookTitle || left.name || 'From the web').replace(LEFTOVER_SUFFIX, '').replace(/ — from .*$/, '');
  const onto = !ownBook && left.bookId != null;
  webQueue.unshift({
    id: `q-${Date.now()}`, name, author: left.author || '', sources: left.sources || [], cover: '',
    links: left.links.map(keptLink), total: left.links.length, done: 0,
    status: 'queued', stops: 0, ...(onto ? { bookId: left.bookId } : {}),
  });
  webLeftovers = webLeftovers.filter((each) => each.id !== left.id);
  saveLeftovers();
  saveQueue();
  buildIndex = true;
  renderWorkshop();
  toast(`“${name}” is first in the queue — ${left.links.length} chapter${left.links.length === 1 ? '' : 's'} to come${onto ? ', carrying the book on' : ''}${queueState.running ? '' : '. Start queue to download'}.`, 5000);
  if (queueState.running) pumpQueue();
}

function paintLeftovers(parts) {
  const host = el('build-leftovers');
  if (!host) return;
  host.replaceChildren();
  for (const left of webLeftovers) {
    // Already in the list, being tried again.
    if (parts.some((part) => part.leftover === left.id)) continue;
    const count = left.links.length;
    const crowded = web.tooMany(left.reason);
    const book = escapeText(left.name.replace(LEFTOVER_SUFFIX, ''));
    const first = escapeText(left.links[0]?.text || 'a page');
    const box = document.createElement('div');
    box.className = 'build-leftover';
    const paused = left.reason === web.PAUSED_REASON;
    box.innerHTML = (paused
      ? `<p><b>“${book}” paused at ${first}</b>. `
        + `${count === 1 ? 'That chapter is' : `It and the ${count - 1} after it are`} kept: carry the book on with them, or download them as another book.`
      : `<p><b>“${book}” stopped at ${first}</b>`
        + (left.reason ? ` — ${escapeText(left.reason)}` : '') + '. '
        + `${count === 1 ? 'That chapter is' : `It and the ${count - 1} after it are`} kept, to download as another book that carries on where that one stops.`)
      + `<small>${crowded
        ? 'The site turned a request away. Trying again usually works straight away.'
        : 'If that page is not the book, look them over and untick it first.'}`
      + '</small></p>'
      + '<div class="web-row"><button class="btn ghost" data-forget>Forget</button>'
      + '<button class="btn ghost" data-look>Look over</button>'
      + (left.bookId != null
        ? '<button class="btn ghost" data-retry>Queue as another book</button><button class="btn primary" data-carry>Queue to carry on</button>'
        : '<button class="btn primary" data-retry>Queue as another book</button>')
      + '</div>';
    // Stopped at a site's browser check: shown, passed, and carried on.
    if (web.wantsCheck(left.reason) && web.canOpenSite() && left.links[0]?.url) {
      const pass = document.createElement('button');
      pass.className = 'btn ghost';
      pass.textContent = 'Open the site';
      pass.onclick = async () => {
        try { await web.openSite(left.links[0].url); } catch (error) { toast(error.message, 6000); return; }
        if (left.bookId != null) await carryOnLeftover(left);
        else leftoverAsBook(left);
      };
      box.querySelector('.web-row').prepend(pass);
    }
    const carry = box.querySelector('[data-carry]');
    if (carry) {
      carry.onclick = () => carryOnLeftover(left);
    }
    box.querySelector('[data-look]').onclick = () => {
      showLeftoverInWeb(left);
      show('web');
    };
    box.querySelector('[data-forget]').onclick = () => {
      webLeftovers = webLeftovers.filter((each) => each.id !== left.id);
      saveLeftovers();
      renderWorkshop();
    };
    box.querySelector('[data-retry]').onclick = () => leftoverAsBook(left);
    host.appendChild(box);
  }
}

/** Left over pages, downloaded as a book of their own: through the queue, as every download is. */
function leftoverAsBook(left) {
  leftoverToQueue(left, { ownBook: true });
  return true;
}

/**
 * The book left over pages stopped short of, and the rest after it: one
 * book again, carried on in the queue (runJob builds onto it). With the
 * book gone, the rest is a book of its own.
 */
async function carryOnLeftover(left) {
  const book = left.bookId != null ? await store.get('books', left.bookId) : null;
  if (!book || book.binnedAt) {
    toast(`“${left.bookTitle || 'That book'}” is no longer on the shelf — the rest is queued as another book`, 6000);
    return leftoverAsBook(left);
  }
  leftoverToQueue(left);
  return true;
}

/** The website screen, holding what was left over: its address, and the
 *  pages, ticked, ready to look over or add again. */
function showLeftoverInWeb(left) {
  clearWeb();
  webState.leftover = left.id;
  setWebAddress(left.sources.join('\n'));
  // At the pace it was downloading at.
  if (Number.isFinite(left.gap)) el('web-delay').value = String(left.gap);
  if (Number.isFinite(left.jitter)) el('web-jitter').value = String(left.jitter);
  paintWebRange();
  webState.links = left.links.map((link) => ({
    url: link.url, text: link.text, ...(link.placeholder != null ? { placeholder: link.placeholder } : {}), chrome: false, kind: null, likely: true, picked: true,
  }));
  webState.sources = left.sources;
  webState.title = left.name;
  webState.author = left.author;
  webNote(`Stopped last time at ${left.links[0]?.text || 'the first of these'}`
    + (left.reason ? ` — ${left.reason}` : '') + `. It and what comes after it are here, to queue as another book.`);
  drawWebList();
}

function wireWorkshop() {
  el('build-add').onclick = () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.multiple = true;
    /* Anything at all.
     *
     * Android builds the picker from the MIME types in this list and drops
     * extensions it cannot map to one. A wildcard like image/* then narrows
     * the whole picker to images, which is why zips could not be chosen once
     * pictures were added -- and .mht has no agreed type at all, so most file
     * managers report it as something unrecognisable either way.
     *
     * The workshop takes whatever it is given and works out what each file is
     * by looking inside it, so there is nothing for a filter to usefully do
     * except get in the way.
     */
    picker.accept = '*/*';
    picker.onchange = async () => {
      let files = [...(picker.files || [])];
      if (!files.length) return;
      // Syosetu's PDFs, rebuilt first where that is on.
      if (syosetuOn) files = await rebuildSyosetu(files);

      const finish = progress.start('Reading the files');
      try {
        await build.add(files, (message, fraction) => finish.say(message, fraction || 0));
      } finally {
        finish();
      }
      renderWorkshop();
    };
    picker.click();
  };

  el('build-syosetu').onclick = () => { syosetuOn = !syosetuOn; paintSyosetu(); };
  paintSyosetu();
  el('build-title').oninput = () => {
    buildTitleTouched = el('build-title').value.trim().length > 0;
    el('build-eyebrow').textContent = el('build-title').value || 'Join files into one';
  };

  el('build-clear').onclick = () => {
    build.clear();
    buildFolder = null;
    clearWeb();
    buildTitleTouched = false;
    el('build-title').value = '';
    el('build-author').value = '';
    buildCover = null;
    buildCoverFrom = 'first';
    renderWorkshop();
  };
  wireBuildCover();
  wireBuildNotify();
  wireBuildOvernight();

  // Pressed again while it runs: that is Pause & keep.
  el('build-go').onclick = () => (buildRun ? pauseBuild() : runBuild());
  el('build-queue-go').onclick = () => (queueState.running ? pauseQueue() : startQueue());
  el('build-queue-lock').onclick = () => {
    queueState.locked = !queueState.locked;
    saveQueue();
    toast(queueState.locked ? 'Queue locked — nothing in it can be removed or moved.' : 'Queue unlocked.');
  };
  /* The build itself: from the Build button, or Overnight's next try. (The
   * queue builds its books on its own: see runJob.) */
  runBuild = async () => {
    // A try of its own: whatever overnight was waiting to do is this.
    clearTimeout(night.timer);
    night.timer = null;
    night.run = null;
    paintOvernight();
    // Carrying on a book this night made: the shorter one goes to the Bin after.
    const superseded = build.contents().filter((part) => part.bookId && part.seamless && night.made.has(part.bookId))
      .map((part) => part.bookId);
    const finish = progress.start('Building');
    // Downloading: Pause & keep from the popup as well as from Build.
    if (build.contents().some((part) => part.web)) finish.controls({ pause: () => pauseBuild() });
    // Leftovers being tried again in this build: settled by it either way.
    const retried = build.contents().map((part) => part.leftover).filter(Boolean);
    /* The screen kept on while a website is downloading. With it off the
     * phone soon pauses the app, and a download of a few hundred chapters
     * then stalls until someone looks at it again. */
    const online = build.contents().some((part) => part.web);
    // The websites in it, by contents page: where each stops is remembered.
    const webSources = build.contents().filter((part) => part.web).map((part) => part.web.sources?.[0]).filter(Boolean);
    if (online) { try { window.GrimoireNative?.keepScreenOn?.(true); } catch { /* not in a browser */ } }
    /* "Pause & keep": stop downloading after the chapters under way and make
     * the book of what has come. The rest is kept in Build, to carry the
     * book on with later. */
    // What each website's delay says a chapter should take, for an estimate from the start.
    const delays = build.contents().map((part) => (part.web
      ? { gap: Math.max(0, Number(part.web.gap) || 0), jitter: Math.max(0, Number(part.web.jitter) || 0), chapters: part.web.links?.length || 0 }
      : null));
    // A book carried on: the chapters it already has, counted in the bar and the count -- not from nothing.
    const had = build.contents().filter((part) => part.seamless).reduce((sum, part) => sum + (part.chapterCount || 0), 0);
    buildRun = { online, pausing: false, status: 'Starting…', finish, startedAt: Date.now(), at: -1, delays, samples: [], had };
    buildRun.ticker = setInterval(paintTimes, 1000);
    paintBuildFoot();
    try { window.GrimoireNative?.buildRunning?.(true); } catch { /* not in the app */ }
    try {
      const { book, failed, missing = [] } = await build.build({
        shouldPause: () => !!buildRun?.pausing,
        title: el('build-title').value.trim() || undefined,
        author: el('build-author').value.trim() || undefined,
        // Into the folder picked with its website, else the one the shelf is open at, as an import would be.
        folder: (buildFolder ?? activeFolder) || null,
        cover: buildCover,
        onProgress: (message, fraction, at, total, now, counts) => {
          /* The bar goes by chapters downloaded, where there are websites in
           * the build -- they are where the hours go -- not by parts: a book
           * from the shelf and a website of 450 chapters are not halves. */
          const web = buildRun?.delays || [];
          const chapters = web.reduce((sum, part) => sum + (part?.chapters || 0), 0);
          let bar = fraction;
          if (chapters && Number.isInteger(at)) {
            const before = web.slice(0, at).reduce((sum, part) => sum + (part?.chapters || 0), 0);
            const had = buildRun?.had || 0;
            bar = Math.min(1, (had + before + (web[at] ? counts?.done ?? 0 : 0)) / (had + chapters));
          }
          finish.say(message, bar);
          // What it is doing this moment, on its own line under the bar.
          if (now !== undefined) finish.activity(now);
          // The pages of this part so far, for how long it has been and is to be.
          if (buildRun) {
            const nowMs = Date.now();
            if (buildRun.at !== at) {
              Object.assign(buildRun, { at, partStart: nowMs, partFrom: counts?.done || 0, lastCame: nowMs, samples: [], shown: null, done: undefined, total: undefined });
            }
            buildRun.parts = total;
            if (counts) {
              // What each chapter took, from the one before it: what the estimate goes by.
              const came = counts.done - (buildRun.done ?? counts.done);
              if (came > 0) {
                const each = (nowMs - buildRun.lastCame) / came;
                for (let i = 0; i < came; i += 1) buildRun.samples.push(each);
                buildRun.samples.splice(0, Math.max(0, buildRun.samples.length - RECENT_CHAPTERS));
                buildRun.lastCame = nowMs;
              }
              Object.assign(buildRun, { done: counts.done, total: counts.total });
              if (counts.stats) buildRun.stats = counts.stats;
            }
            // A wait the site asked for, or a pause before one more try: its end, while it lasts.
            if (now !== undefined) buildRun.waitingUntil = now?.kind === 'wait' && now.why ? now.until : 0;
            paintTimes();
          }
          // Beside the button, briefly: "120 of 669 · ~5 h left", or how far in.
          if (buildRun && !buildRun.pausing && !counts) {
            buildRun.status = /(\d+ of \d+)/.exec(message || '')?.[1]
              || (Number.isFinite(fraction) ? `${Math.round(fraction * 100)}%` : 'Building…');
            paintBuildFoot();
          }
        },
      });
      await build.settleMisplaced(book.id).catch(() => 0);
      noteShort(book).catch(() => {});
      /* Into the book itself, as a cover chosen in Details is: its cover page
       * shows it, and anything written out of it carries it. */
      if (buildCover) {
        try {
          await covers.placeCover(book.id, buildCover);
        } catch (error) {
          toast(`The cover is set, but could not be put into the book: ${error.message}`, 6000);
        }
      }
      build.clear();
      buildFolder = null;
      buildTitleTouched = false;
      el('build-title').value = '';
      el('build-author').value = '';
      buildCover = null;
      buildCoverFrom = 'first';
      /* Pages a website would not give are kept, not dropped with the
       * list: a site that said "too many requests" will usually give them an
       * hour later, as a book of their own. The website screen holds them too,
       * address and all; otherwise it starts empty for the next one. */
      const kept = keepLeftovers(failed, retried, book);
      rememberStops(webSources, failed, book);
      if (kept) showLeftoverInWeb(kept);
      else clearWeb();
      renderWorkshop();
      await refreshShelf();
      // Said with the parts that failed, not instead of them: a book short
      // three volumes should not look like a complete one.
      const filed = book.folder ? ` · in “${book.folder}”` : '';
      const later = kept ? ' — the rest is kept in Build to download as another book' : '';
      const paused = failed.length > 0 && failed.every((each) => each.paused);
      const left = failed.reduce((sum, each) => sum + (each.web?.links?.length || 0), 0);
      whenNotReading(() => toast(paused
        ? `Paused — built “${book.title}” with ${book.chapters} chapters${filed}. The other ${left} are kept in Build: “Carry on” adds them to the end.`
        : failed.length
        ? `Built “${book.title}” — ${book.chapters} chapters${filed} · skipped ${failed[0].name}${failed.length > 1 ? ` and ${failed.length - 1} more` : ''}: ${failed[0].reason}${later}`
        : `Built “${book.title}” — ${book.chapters} chapters${filed}${missing.length ? ` · ${missingSaid('', missing)}` : ''}`, 8000, { kind: 'done' }));
      /* Straight into the book that was just made, not out to the shelf to
       * go looking for it. */
      /* Only if Build is still what is on screen. Gone off to read, or to
       * the shelf, while it worked, you are not taken out of that. */
      if (overnight && superseded.length) {
        await library.binBooks(superseded).catch(() => {});
        // Remembered against the book that carries them on, with the ones they carried on in turn.
        night.earlier.set(book.id, superseded.flatMap((id) => [id, ...(night.earlier.get(id) || [])]));
        await refreshShelf();
      }
      /* Whole at last: the shorter versions of it this night made along the
       * way, in the Bin, deleted for good (as the queue's are). Only those:
       * anything else in the Bin was put there by hand. */
      if (overnight && !failed.length && night.earlier.has(book.id)) {
        const chain = new Set(night.earlier.get(book.id));
        night.earlier.delete(book.id);
        const earlier = (await library.binnedBooks()).filter((each) => chain.has(each.id));
        if (earlier.length) await library.destroyBooks(earlier.map((each) => each.id)).catch(() => 0);
      }
      const again = overnightAfter({ book, failed, kept, paused });
      // A notification's title is a few words -- the popup shows one line of
      // it -- and the book and the numbers lead what is under it.
      if (!again) notifyBuild(paused
        ? { title: 'Build paused', text: `“${book.title}”: ${book.chapters} chapters kept, ${left} left in Build to carry it on.` }
        : failed.length
        ? { title: 'Build stopped short', text: `“${book.title}”: ${book.chapters} chapters. Stopped: ${failed[0].reason}` }
        : { title: 'Build done', text: `“${book.title}”: ${book.chapters} chapters${filed}, on the shelf.` });
      const made = await store.get('books', book.id);
      // Overnight, Build stays up between tries, saying when the next is.
      if (made && current === 'workshop' && !again) await openBook(made);
    } catch (error) {
      finish.fail();
      whenNotReading(() => toast(error.message || 'That could not be built', 6000, { kind: error.paused ? 'done' : 'failed' }));
      // Overnight, nothing built is tried again as it stands, from Build's list.
      const again = overnight && online && !error.paused && !web.blocked(error) && build.contents().length > 0
        && scheduleOvernight(() => { if (!buildRun) el('build-go').click(); }, error.message || 'nothing came', `nothing:${webSources[0] || ''}`);
      if (!again) notifyBuild({ title: error.paused ? 'Build paused' : 'Build stopped', text: error.message || 'That could not be built' });
    } finally {
      finish();
      clearInterval(buildRun?.ticker);
      buildRun = null;
      try { window.GrimoireNative?.buildRunning?.(false); } catch { /* not in the app */ }
      renderWorkshop();
      // Let go again, unless a book is open to read or overnight is waiting.
      if (online && current !== 'reader' && !night.timer && !queueState.running && !queueJobs.size) {
        try { window.GrimoireNative?.keepScreenOn?.(false); } catch { /* not in a browser */ }
      }
      // The site Build was downloading from is free again: a queued book of it may start.
      if (queueState.running) pumpQueue();
    }
  };
}

function wireReader() {
  reader.init({ onChange: paintReader, onPasteChapter: (index) => openPasteChapter(index) });

  // Shared by the tap and swipe handlers below.
  const host = el('page-host');
  /* Taps, in both modes.
   *
   * The invisible zone overlay used to take these, which meant it also took
   * long presses -- so a press on a word landed on the overlay and Android's
   * Copy, Translate and Web search never came up. The layer is inert now and
   * the touch is read here instead: a tap is a finger that neither moved nor
   * lingered, and anything else is left alone for the system to make a
   * selection out of.
   */
  let tapX = 0, tapY = 0, tapAt = 0, moved = false;

  /* A touch on one of the controls floating over the page is that control's.
   *
   * They sit inside the page, so every tap on them also arrived here as a tap
   * on the page -- and the page buttons live on the right edge, which is the
   * forward tap zone. Next turned two pages, Previous turned one back and one
   * forward and so did nothing, and in scroll mode each press showed or hid
   * the bars instead of moving the text. */
  // Not the scrub rail: it only takes a drag, and a drag is never a tap. A
  // tap on it is a tap on the page's right edge, which is what it looks like.
  const onControl = (e) => !!e.target?.closest?.('#chapter-pad, #edge-hint, .paste-chapter');

  host.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || onControl(e)) { moved = true; return; }
    moveGuides(e.touches[0].clientY);
    tapX = e.touches[0].clientX;
    tapY = e.touches[0].clientY;
    tapAt = Date.now();
    moved = false;
  }, { passive: true });

  host.addEventListener('touchmove', (e) => {
    if (Math.abs(e.touches[0].clientX - tapX) > 8
      || Math.abs(e.touches[0].clientY - tapY) > 8) moved = true;
  }, { passive: true });

  host.addEventListener('touchend', async (e) => {
    // A press long enough to be a selection is not a page turn. 400ms is
    // comfortably under Android's own long-press threshold, so the two never
    // both fire.
    if (moved || Date.now() - tapAt > 400) return;
    // Nor is a tap that dismisses a selection the reader already has.
    if (!window.getSelection?.().isCollapsed) return;

    const settings = await store.settings();
    const box = host.getBoundingClientRect();
    if (box.width <= 0) return;

    const zone = sideZone(settings.tapZone);
    const fraction = (e.changedTouches[0].clientX - box.left) / box.width;
    const middle = fraction > zone && fraction < 1 - zone;

    /* In scroll mode every tap toggles the chrome.
     *
     * A side tap used to jump a screenful, which fights the thing scroll mode
     * is for: the text is already moving under your thumb, and a stray tap
     * snapping it a screen on -- then the scroll settling and recomputing the
     * position from where it landed -- is two mechanisms driving the same
     * axis. Paged mode has no such conflict, because a tap is the only way
     * the text moves there.
     */
    if (middle || reader.state.mode === 'scroll') {
      reader.cycleChrome();
      paintReader();
      return;
    }

    // Paged mode moves by a page, and never into another chapter.
    if (!settings.turnBySideTap) return;
    const direction = fraction <= zone ? -1 : 1;
    if (!reader.turn(direction)) await atChapterEdge(direction);
  }, { passive: true });

  // Swipe, independently toggleable from side taps in settings.
  let startX = 0, startY = 0, startAt = 0, startOnControl = false;
  host.addEventListener('touchstart', (e) => {
    startX = e.touches[0].clientX; startY = e.touches[0].clientY; startAt = Date.now();
    startOnControl = onControl(e);
  }, { passive: true });
  host.addEventListener('touchend', async (e) => {
    // Not a swipe of the page: a drag of the pad's grip or along the rail.
    if (startOnControl) return;
    // Scroll mode already has a gesture for moving through the text, and
    // hijacking horizontal swipes on top of it fights the scroller.
    if (reader.state.mode === 'scroll') return;
    // Dragging out a selection is a long horizontal movement over the text,
    // which is exactly the shape of a swipe. Turning the page out from under
    // it would make selecting anything impossible.
    if (!window.getSelection?.().isCollapsed) return;
    const settings = await store.settings();
    if (!settings.turnBySwipe) return;
    const dx = e.changedTouches[0].clientX - startX;
    const dy = e.changedTouches[0].clientY - startY;
    if (Date.now() - startAt > 600) return;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
    if (!reader.turn(dx < 0 ? 1 : -1)) await atChapterEdge(dx < 0 ? 1 : -1);
  }, { passive: true });

  el('chapter-prev').onclick = async () => {
    // Doing nothing at the first chapter is correct and indistinguishable
    // from being broken, which is how it was reported.
    if (!await reader.prevChapter()) toast('Already at the first chapter');
    paintReader();
  };
  el('chapter-next').onclick = async () => {
    if (!await reader.nextChapter()) toast('Already at the last chapter');
    paintReader();
  };

  wireCopy();
  wireOcr();

  el('translate-chapter').onclick = async () => {
    const button = el('translate-chapter');
    button.disabled = true;
    try {
      const result = await reader.toggleTranslation();
      toast(result.shown
        ? `Translated${result.characters ? ` · ${result.characters.toLocaleString()} characters` : ''}`
        : 'Showing the original');
      button.setAttribute('aria-pressed', String(result.shown));
      paintReader();
    } catch (error) {
      toast(error.message, 5000);
    } finally {
      button.disabled = false;
    }
  };

  el('bookmark-btn').onclick = async () => {
    const state = reader.state;
    if (!state.book) return;
    const marks = await store.byIndex('marks', 'bookId', state.book.id);
    const existing = marks.find((m) => m.kind === 'bookmark'
      && m.chapterIndex === state.chapterIndex
      && Math.abs(m.anchor - state.anchor) < 400);
    if (existing) {
      await store.deleteMark(existing.id);
      toast('Bookmark removed');
    } else {
      const chapter = state.chapters.find((c) => c.index === state.chapterIndex);
      await store.addMark({
        bookId: state.book.id,
        kind: 'bookmark',
        chapterIndex: state.chapterIndex,
        anchor: state.anchor,
        page: state.page,
        excerpt: `${chapter?.title || 'Chapter'} · p. ${state.page + 1}`,
      });
      toast('Bookmarked');
    }
    refreshBookmarkState();
  };

  /* The bar at the foot is over the page (app.css): its height, kept as it
   * changes -- 0 when put away -- for what has to rise above it. */
  const foot = el('reader-bottom');
  const keepFoot = () => foot.parentElement?.style.setProperty('--reader-foot', `${foot.offsetHeight || 0}px`);
  if (typeof ResizeObserver === 'function') new ResizeObserver(keepFoot).observe(foot);
  keepFoot();

  // Scrub rail: drag to move through the chapter, bubble tracks the thumb.
  const rail = el('scrub-rail');
  const bubble = el('scrub-bubble');
  const scrub = (clientY) => {
    const box = rail.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, railFrom?.handle
      // Scrolling, the handle is moved by how far the finger has gone since it took hold: never to the finger.
      ? railFrom.fraction + (clientY - railFrom.y) / Math.max(1, box.height * (1 - Math.min(0.94, reader.viewportRatio())))
      : (clientY - box.top) / box.height));
    bubble.hidden = false;
    bubble.style.top = `${fraction * 100}%`;
    // A page number is meaningless in scroll mode, so say percent instead.
    bubble.textContent = reader.state.mode === 'scroll'
      ? `${Math.round(fraction * 100)}%`
      : `p. ${Math.round(fraction * (reader.state.pageCount - 1)) + 1}`;
    rail.classList.add('dragging');
    reader.setScrubbing(true);
    reader.scrubTo(fraction);
  };
  /* Only a drag along it moves the book.
   *
   * The rail sits on the right edge, over the end of every line, and it used
   * to jump the moment a finger touched it: a long press on a word near the
   * margin -- the way a passage is highlighted -- landed on the rail and threw
   * the reader several pages on, and a tap on the far edge jumped instead of
   * turning one page. Now a touch that stays where it landed is left alone,
   * to be the tap or the long press it was, and the rail takes over only once
   * the finger slides along it.
   *
   * Scrolling, only the handle is taken hold of (app.css: the rest of the
   * rail lets the touch through to the text). The rail runs down the edge a
   * right thumb reads by, and a swipe to read on that began on it went to
   * wherever the finger was -- which, with five chapters in the window, was
   * chapters on. And the handle only when held: pressed and kept still until
   * it shows it is held (it widens, and the bubble says where in the book).
   * Any swipe before that is reading, and moves the text by as far as the
   * finger goes, as a swipe anywhere else does. It was taken by a finger that
   * had rested on it 180ms before moving -- and a thumb put down to read and
   * then swiped rests about that long: measured, a swipe up 250px from it
   * threw the text back 10,000px (the handle drags the other way to reading,
   * a chapter or two at a stroke). Held now only after HOLD_MS still. */
  const DRAG = 10;
  const HOLD_MS = 450;
  let railFrom = null;
  let railOn = false;
  rail.addEventListener('touchstart', (e) => {
    const scrolling = reader.state.mode === 'scroll';
    clearTimeout(railFrom?.hold);
    railFrom = {
      x: e.touches[0].clientX, y: e.touches[0].clientY, at: Date.now(), last: e.touches[0].clientY,
      handle: scrolling, fraction: scrolling ? reader.scrollFraction() : 0, swiping: false, moved: false, hold: 0,
    };
    railOn = false;
    if (scrolling) {
      const from = railFrom;
      // Held: kept still that long. Shown at once, before anything moves.
      from.hold = setTimeout(() => {
        if (railFrom !== from || from.moved || from.swiping) return;
        railOn = true;
        scrub(from.y);
      }, HOLD_MS);
    }
  }, { passive: true });
  rail.addEventListener('touchmove', (e) => {
    const touch = e.touches[0];
    if (!railOn) {
      if (!railFrom) return;
      if (railFrom.swiping) {
        reader.scrollTextBy(railFrom.last - touch.clientY);
        railFrom.last = touch.clientY;
        if (e.cancelable) e.preventDefault();
        return;
      }
      const dy = Math.abs(touch.clientY - railFrom.y);
      const dx = Math.abs(touch.clientX - railFrom.x);
      if (Math.max(dx, dy) >= DRAG) { railFrom.moved = true; clearTimeout(railFrom.hold); }
      if (dy < DRAG || dy < dx) return;     // not a drag along the rail, yet
      if (railFrom.handle) {
        // Moved before it was held: reading, the whole of this touch.
        railFrom.swiping = true;
        reader.scrollTextBy(railFrom.last - touch.clientY);
        railFrom.last = touch.clientY;
        if (e.cancelable) e.preventDefault();
        return;
      }
      railOn = true;
    }
    scrub(touch.clientY);
    e.preventDefault();
  });
  const railDone = () => {
    clearTimeout(railFrom?.hold);
    railFrom = null;
    if (!railOn) return;
    railOn = false;
    bubble.hidden = true;
    rail.classList.remove('dragging');
    reader.setScrubbing(false);
  };
  rail.addEventListener('touchend', railDone);
  rail.addEventListener('touchcancel', railDone);

  wireProgressBar();
}

/* ── the progress bar ─────────────────────────────────────────────────────
 *
 * It shows how far through the book you are, so dragging it goes anywhere in
 * the book. It used to move only within the chapter open -- the bar said 40%
 * of the book, a drag to the middle said 50% of this chapter, and the line
 * jumped back to somewhere else on release -- and it was a 4px line, which a
 * thumb rarely found at all.
 *
 * While the finger is down nothing moves but the bar: a bubble says which
 * chapter and page it is over, and the book goes there when the finger
 * lifts. Loading chapter after chapter under a moving finger would be slow
 * for nothing.
 */
let barDragging = false;

function wireProgressBar() {
  const hit = el('progress-hit');
  const track = el('progress-track');
  const bubble = el('progress-bubble');
  let at = null;

  const fractionAt = (clientX) => {
    const box = track.getBoundingClientRect();
    return box.width ? Math.max(0, Math.min(1, (clientX - box.left) / box.width)) : 0;
  };
  const preview = (fraction) => {
    barDragging = true;
    hit.classList.add('dragging');
    el('progress-fill').style.width = `${fraction * 100}%`;
    el('progress-knob').style.left = `${fraction * 100}%`;
    const place = reader.bookPlace(fraction);
    bubble.textContent = place
      ? `${place.name} · p. ${place.page} of ${place.total}`
      : `${Math.round(fraction * 100)}%`;
    el('progress-pct').textContent = `${Math.round(fraction * 100)}%`;
    bubble.hidden = false;
    // Kept on screen at either end of the bar.
    const box = track.getBoundingClientRect();
    const half = bubble.offsetWidth / 2;
    const x = Math.max(half + 8, Math.min(window.innerWidth - half - 8, box.left + fraction * box.width));
    bubble.style.left = `${x - box.left}px`;
  };
  const finish = async (go) => {
    hit.classList.remove('dragging');
    bubble.hidden = true;
    const fraction = at;
    at = null;
    try {
      if (go && fraction !== null) await reader.goToBookFraction(fraction);
    } finally {
      barDragging = false;
      paintReader();
    }
  };

  hit.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    // The bar's, not the page's: no scrolling, no tap on what is behind it.
    e.preventDefault();
    barFrom = { x: e.touches[0].clientX, y: e.touches[0].clientY, along: false };
    at = fractionAt(e.touches[0].clientX);
    preview(at);
  }, { passive: false });
  /* A finger that goes up or down the screen from the bar, not along it, was
   * scrolling the text: the bar sits where a thumb reads by, and the place
   * under where it started was gone to on the lift -- chapters on. Let go of,
   * not gone to. A tap, and a drag along, are as they were.
   *
   * And a thumb does not flick straight: a left thumb's arcs up and to the
   * right. Taken as a drag along the bar once it had gone 10px sideways, it
   * went on the lift to where it ended -- measured in Chromium, chapter 1 to
   * chapter 17. So the bar is only dragged by a finger that goes clearly
   * along it (twice as far sideways as up or down), and one that heads well
   * off it -- up or down further than along -- is let go of even then. */
  let barFrom = null;
  hit.addEventListener('touchmove', (e) => {
    if (at === null) return;
    e.preventDefault();
    const touch = e.touches[0];
    if (barFrom) {
      const dx = Math.abs(touch.clientX - barFrom.x);
      const dy = Math.abs(touch.clientY - barFrom.y);
      const reading = barFrom.along ? dy > 60 && dy > dx : dy >= 12 && dy * 2 > dx;
      if (reading) { barFrom = null; finish(false); return; }
      if (!barFrom.along && dx >= 14 && dx >= dy * 2) barFrom.along = true;
    }
    // Not yet clearly along it: the bar shows where the finger is, but goes nowhere unless it is.
    at = fractionAt(touch.clientX);
    preview(at);
  }, { passive: false });
  hit.addEventListener('touchend', () => { barFrom = null; if (at !== null) finish(true); });
  // Interrupted -- a call, the system taking the gesture -- is not a choice.
  hit.addEventListener('touchcancel', () => { if (at !== null) finish(false); });
  // A mouse, or a tap the browser delivered as a click.
  hit.addEventListener('click', (e) => {
    if (barDragging) return;
    at = fractionAt(e.clientX);
    preview(at);
    finish(true);
  });
}

/* ── the copy button ──────────────────────────────────────────────────────
 *
 * Split in two: the wide part copies, the narrow part beside it says how much
 * -- the page on screen, half the chapter, or all of it. Remembered, so it is
 * chosen once rather than on every press.
 */
const COPY_LABELS = { page: 'Copy page', half: 'Copy half', chapter: 'Copy chapter' };
let copyAmount = 'chapter';

function paintCopyAmount() {
  el('copy-chapter').textContent = COPY_LABELS[copyAmount];
  for (const option of el('copy-menu').querySelectorAll('[data-amount]')) {
    option.setAttribute('aria-checked', String(option.dataset.amount === copyAmount));
  }
}

/* The circles on the copy-amount icon move as you read.
 *
 * Every time your place changes -- a page turned, a chapter changed, a jump
 * along the progress bar -- each slides to somewhere new along its line. Kept
 * clear of the ends, and always a visible distance from where it was, so the
 * change is a change and not a twitch. */
let copyIconAt = '';

function moveCopyIconKnobs() {
  for (const knob of el('copy-amount').querySelectorAll('.knob')) {
    const was = Number(knob.dataset.x) || 12;
    let x = was;
    for (let tries = 0; tries < 8 && Math.abs(x - was) < 3; tries++) x = 6 + Math.random() * 12;
    knob.dataset.x = x.toFixed(1);
    knob.style.transform = `translateX(${x.toFixed(1)}px)`;
  }
}

function closeCopyMenu() {
  if (el('copy-menu').hidden) return false;
  el('copy-menu').hidden = true;
  el('copy-amount').setAttribute('aria-expanded', 'false');
  return true;
}

function wireCopy() {
  store.settings().then((settings) => {
    copyAmount = COPY_LABELS[settings.copyAmount] ? settings.copyAmount : 'chapter';
    paintCopyAmount();
  });

  el('copy-chapter').onclick = async () => {
    closeCopyMenu();
    // The toast is the one piece of chrome allowed in NONE, and it confirms
    // with a word count so the copy is verifiable at a glance.
    const count = (result) => `${result.words.toLocaleString()} word${result.words === 1 ? '' : 's'}`;
    if (copyAmount === 'page') {
      const result = await reader.copyPage();
      toast(result.ok ? `Page copied · ${count(result)}`
        : result.empty ? 'Nothing to copy on this page' : 'Could not copy');
    } else if (copyAmount === 'half') {
      const result = await reader.copyHalf();
      toast(result.ok ? `${result.half ? 'Second' : 'First'} half of the chapter copied · ${count(result)}`
        : result.empty ? 'Nothing to copy in this chapter' : 'Could not copy');
    } else {
      const result = await reader.copyChapter();
      toast(result.ok ? `Chapter copied · ${count(result)}`
        : result.empty ? 'Nothing to copy in this chapter' : 'Could not copy');
    }
  };

  el('copy-amount').onclick = (e) => {
    e.stopPropagation();
    if (closeCopyMenu()) return;
    paintCopyAmount();
    el('copy-menu').hidden = false;
    el('copy-amount').setAttribute('aria-expanded', 'true');
  };
  for (const option of el('copy-menu').querySelectorAll('[data-amount]')) {
    option.onclick = async (e) => {
      e.stopPropagation();
      copyAmount = option.dataset.amount;
      paintCopyAmount();
      closeCopyMenu();
      await store.saveSettings({ copyAmount });
    };
  }
  // A tap anywhere else puts the menu away.
  document.addEventListener('pointerdown', (e) => {
    if (el('copy-menu').hidden) return;
    if (e.target.closest?.('#copy-menu, #copy-amount')) return;
    closeCopyMenu();
  }, true);
}

/* ── text out of pictures ─────────────────────────────────────────────────
 *
 * The button beside Copy reads the pictures on screen (ocr.js, and ML Kit
 * underneath). Every picture on screen at once, in the order they stand; or
 * one, picked; or one bubble of it, boxed with a drag. What is read lands in
 * an editable box, to be put right where it misread and copied. Lettering the
 * phone cannot read -- drawn, stretched, run down the page -- goes to Google
 * Lens from the same sheet.
 */

const ocrState = {
  token: 0,
  book: null,
  hrefs: [],
  at: -1,             // which picture: -1 for every one on screen
  box: null,          // { x, y, w, h } as fractions of the picture shown
  choice: '',         // a script asked for, or '' for the likeliest
  direction: '',      // 'rtl' or 'ltr' as set for the book, or '' to go by the page
  reads: [],          // this run's readings, kept so a new direction needs no new reading
  cache: new Map(),
  urls: null,
  translate: false,   // translated once asked, until the sheet is closed
  asRead: false,      // the text exactly as the recogniser read it, uncorrected
  report: '',         // the last accuracy check, as text to copy
  lastCheck: null,    // ...and as shown: { summary, totals }
};

/* The icon's page is a comic page, and its panels are drawn anew as you read. */
function drawOcrPanels() {
  const group = el('ocr-btn')?.querySelector('.ocr-panels');
  if (!group) return;
  const x0 = 8.2;
  const y0 = 6.2;
  const width = 7.6;
  const height = 11.6;
  const gap = 0.9;
  const rows = 2 + Math.floor(Math.random() * 2);
  const weights = Array.from({ length: rows }, () => 0.6 + Math.random());
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const free = height - gap * (rows - 1);
  const rects = [];
  let y = y0;
  for (const weight of weights) {
    const tall = (free * weight) / total;
    if (Math.random() < 0.55) {
      const cut = (width - gap) * (0.3 + Math.random() * 0.4);
      rects.push([x0, y, cut, tall], [x0 + cut + gap, y, width - gap - cut, tall]);
    } else {
      rects.push([x0, y, width, tall]);
    }
    y += tall + gap;
  }
  group.innerHTML = rects.map(([x, top, w, h]) =>
    `<rect x="${x.toFixed(2)}" y="${top.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" rx=".5"/>`).join('');
}

function ocrStatus(message, problem = false) {
  const status = el('ocr-status');
  status.textContent = message;
  status.classList.toggle('problem', problem);
}

function closeOcr() {
  if (el('ocr-sheet').hidden) return false;
  ocrState.token++;
  el('ocr-sheet').hidden = true;
  el('ocr-btn').removeAttribute('aria-busy');
  el('ocr-img').removeAttribute('src');
  ocrState.urls?.release();
  ocrState.urls = null;
  return true;
}

async function openOcr() {
  const state = reader.state;
  const book = state.book;
  if (!book) return;
  const hrefs = reader.picturesInView({ inOrder: true }).filter((href) => state.images.get(href));
  if (!hrefs.length) return toast('No picture on this page', 3000);
  if (!ocr.available()) return toast('Reading text from pictures needs the app', 4000);
  if (ocrState.book !== book.id) { ocrState.choice = ''; ocrState.cache.clear(); }
  ocrState.book = book.id;
  const saved = await store.settings();
  ocrState.direction = saved.ocrDirections?.[book.id] || '';
  // Asked for each time: a translation is a call against the quota, made
  // only when the button is pressed (or the overlays are on).
  ocrState.translate = false;
  el('ocr-overlay').setAttribute('aria-pressed', String(overlay.on && overlay.book === book.id));
  el('ocr-translation').hidden = true;
  el('ocr-translation').value = '';
  ocrState.reads = [];
  ocrState.hrefs = hrefs;
  ocrState.at = hrefs.length === 1 ? 0 : -1;
  ocrState.box = null;
  ocrState.urls?.release();
  ocrState.urls = blobs.pool();
  el('ocr-text').value = '';
  el('ocr-lens').hidden = !ocr.lensAvailable();
  el('ocr-asread').setAttribute('aria-pressed', String(ocrState.asRead));
  showAccuracy(false);
  paintOcrPictures();
  paintOcrScripts();
  el('ocr-sheet').hidden = false;
  runOcr();
}

function paintOcrPictures() {
  const list = el('ocr-pictures');
  const { hrefs } = ocrState;
  list.hidden = hrefs.length < 2;
  list.innerHTML = '';
  if (hrefs.length > 1) {
    const chip = (label, at) => {
      const button = document.createElement('button');
      button.className = 'chip';
      button.textContent = label;
      button.setAttribute('aria-pressed', String(ocrState.at === at));
      button.onclick = () => {
        if (ocrState.at === at) return;
        ocrState.at = at;
        ocrState.box = null;
        paintOcrPictures();
        runOcr();
      };
      list.appendChild(button);
    };
    chip(`All ${hrefs.length}`, -1);
    hrefs.forEach((href, i) => chip(`Picture ${i + 1}`, i));
  }
  // One picture to box a bubble on; for all of them at once, none.
  const stage = el('ocr-stage');
  stage.hidden = ocrState.at < 0;
  el('ocr-box').hidden = true;
  el('ocr-marks').innerHTML = '';
  // The check scores one whole picture against its key.
  el('ocr-check').hidden = ocrState.at < 0;
  if (ocrState.at < 0) showAccuracy(false);
  if (ocrState.at >= 0) {
    el('ocr-img').src = ocrState.urls.url(reader.state.images.get(hrefs[ocrState.at])) || '';
  } else {
    el('ocr-img').removeAttribute('src');
  }
}

function paintOcrScripts(found = '') {
  const list = el('ocr-scripts');
  list.innerHTML = '';
  const chip = (label, script) => {
    const button = document.createElement('button');
    button.className = 'chip';
    button.textContent = label;
    button.setAttribute('aria-pressed', String(ocrState.choice === script));
    button.onclick = () => {
      if (ocrState.choice === script) return;
      ocrState.choice = script;
      paintOcrScripts();
      runOcr();
    };
    list.appendChild(button);
  };
  const named = ocr.SCRIPTS.find(([script]) => script === found);
  chip(!ocrState.choice && named ? `Auto · ${named[1]}` : 'Auto', '');
  for (const [script, label] of ocr.SCRIPTS) chip(label, script);
  // Which way the panels run. Tapping turns it round and keeps it for the
  // book; the text is put in the new order at once, without reading again.
  const way = ocrDirection();
  const turn = document.createElement('button');
  turn.className = 'chip ocr-direction';
  turn.id = 'ocr-direction';
  turn.textContent = way === 'rtl' ? '← Right to left' : 'Left to right →';
  turn.title = 'Which way the panels and bubbles are read';
  turn.onclick = async () => {
    ocrState.direction = ocrDirection() === 'rtl' ? 'ltr' : 'rtl';
    paintOcrText();
    const book = ocrState.book;
    const saved = (await store.settings()).ocrDirections || {};
    await store.saveSettings({ ocrDirections: { ...saved, [book]: ocrState.direction } });
  };
  list.appendChild(turn);
}

/** The way the panels run: as set for the book, else as the page suggests. */
function ocrDirection() {
  if (ocrState.direction) return ocrState.direction;
  const lang = reader.state.book?.lang || '';
  const ways = ocrState.reads.map((read) => ocr.directionOf(read.blocks, read.script, lang));
  if (ways.length) return ways.filter((way) => way === 'rtl').length > ways.length / 2 ? 'rtl' : 'ltr';
  return ocr.directionOf([], '', lang);
}

/** The readings, as text, in the order the panels run. */
function paintOcrText() {
  const direction = ocrDirection();
  const found = new Map();
  const texts = [];
  const corrected = !ocrState.asRead;
  for (const read of ocrState.reads) {
    const text = ocr.readingText(read.blocks, read.script, { direction, corrected }) || read.raw || read.text || '';
    if (!text) continue;
    texts.push(text);
    found.set(read.script, (found.get(read.script) || 0) + text.length);
  }
  const text = texts.join('\n\n');
  el('ocr-text').value = text;
  paintOcrMarks();
  el('ocr-copy').disabled = !text;
  paintOcrScripts([...found.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '');
  if (ocrState.translate) showOcrTranslation();
  return text;
}

/** Where the recogniser was unsure, outlined on the picture shown. */
function paintOcrMarks() {
  const marks = el('ocr-marks');
  marks.innerHTML = '';
  const read = ocrState.reads[0];
  if (ocrState.at < 0 || ocrState.box || !read?.width || !read?.height) return;
  for (const block of ocr.orderedBlocks(read.blocks, read.script)) {
    if (!block.unsure) continue;
    const mark = document.createElement('div');
    mark.className = 'ocr-unsure';
    mark.style.left = `${(block.x / read.width) * 100}%`;
    mark.style.top = `${(block.y / read.height) * 100}%`;
    mark.style.width = `${(block.w / read.width) * 100}%`;
    mark.style.height = `${(block.h / read.height) * 100}%`;
    marks.appendChild(mark);
  }
}

/** What to be wary of in the readings, in a few words for the status line. */
function ocrWarnings(reads) {
  const counts = { unsure: 0, corrected: 0, duplicates: 0 };
  const failed = new Set();
  for (const read of reads) {
    for (const warning of ocr.checkReading(read)) {
      if (warning.kind === 'failed') failed.add(warning.script);
      else if (warning.kind in counts) counts[warning.kind] += warning.count || 0;
    }
  }
  const out = [];
  if (counts.unsure) out.push(`${counts.unsure} unsure`);
  if (counts.corrected) out.push(`${counts.corrected} corrected`);
  if (counts.duplicates) out.push(`${counts.duplicates} repeat${counts.duplicates === 1 ? '' : 's'} dropped`);
  if (failed.size) {
    const names = [...failed].map((script) => ocr.SCRIPTS.find(([s]) => s === script)?.[1] || script);
    out.push(`${names.join(', ')} could not be read`);
  }
  return out;
}

/** The readings translated, bubble by bubble, under the text. */
async function showOcrTranslation() {
  const box = el('ocr-translation');
  const token = ocrState.token;
  const book = reader.state.book;
  if (!book || !ocrState.reads.length) { box.hidden = true; return; }
  if (!translate.status().configured) {
    box.hidden = false;
    box.classList.add('problem');
    box.value = 'Choose a translator in Settings → Translation first.';
    return;
  }
  box.hidden = false;
  box.classList.remove('problem');
  box.value = 'Translating…';
  try {
    const direction = ocrDirection();
    const parts = [];
    for (const read of ocrState.reads) {
      const blocks = await translateRead(book.id, read, direction);
      parts.push(blocks.map((block) => block.translation).filter(Boolean).join('\n\n'));
    }
    if (token !== ocrState.token) return;
    box.value = parts.filter(Boolean).join('\n\n') || 'Nothing to translate.';
  } catch (error) {
    if (token !== ocrState.token) return;
    box.classList.add('problem');
    box.value = error.message || 'The translation failed.';
  }
}

/** The picture (or the boxed part of it) to read. */
async function ocrBlobOf(href, box) {
  const blob = reader.state.images.get(href);
  if (!blob || !box) return blob;
  return ocr.cropOf(blob, box);
}

async function runOcr() {
  const token = ++ocrState.token;
  const book = reader.state.book;
  if (!book) return;
  const scripts = ocrState.choice ? [ocrState.choice] : ocr.scriptsFor(book.lang);
  const targets = ocrState.at < 0 ? ocrState.hrefs : [ocrState.hrefs[ocrState.at]];
  const box = ocrState.at < 0 ? null : ocrState.box;
  const boxKey = box ? [box.x, box.y, box.w, box.h].map((n) => n.toFixed(3)).join(',') : 'all';
  el('ocr-copy').disabled = true;
  el('ocr-btn').setAttribute('aria-busy', 'true');
  const reads = [];
  try {
    for (let i = 0; i < targets.length; i++) {
      const href = targets[i];
      const key = `${book.id}|${href}|${boxKey}|${scripts.join(',')}`;
      let read = box ? ocrState.cache.get(key) : pictureReads.get(readKey(book.id, href, scripts));
      if (!read) {
        ocrStatus(targets.length > 1 ? `Reading picture ${i + 1} of ${targets.length}…`
          : box ? 'Reading the boxed part…' : 'Reading the picture…');
        if (box) {
          const blob = await ocrBlobOf(href, box);
          if (token !== ocrState.token) return;
          if (!blob) continue;
          read = await ocr.readPicture(blob, scripts);
          if (token !== ocrState.token) return;
          ocrState.cache.set(key, read);
        } else {
          // Whole pictures are shared with the overlays, and kept.
          read = await readWhole(book.id, href, scripts);
          if (token !== ocrState.token) return;
          if (!read) continue;
        }
      }
      // Which picture it is, for showing it to a model that can see.
      reads.push({ ...read, href });
    }
  } catch (error) {
    if (token !== ocrState.token) return;
    el('ocr-btn').removeAttribute('aria-busy');
    ocrStatus(error.message || 'The text could not be read', true);
    return;
  }
  if (token !== ocrState.token) return;
  el('ocr-btn').removeAttribute('aria-busy');
  ocrState.reads = reads;
  const text = paintOcrText();
  // The next pages, read while this one is: tapping on is then instant.
  warmAhead();
  if (!text) {
    ocrStatus(ocr.lensAvailable()
      ? 'No text found. Box one bubble, try another script, or try Google Lens.'
      : 'No text found. Box one bubble, or try another script.');
  } else {
    const characters = text.replace(/\s/g, '').length;
    const wary = ocrWarnings(reads);
    ocrStatus(`${characters.toLocaleString()} character${characters === 1 ? '' : 's'}`
      + (box ? ' · from the box' : targets.length > 1 ? ` · ${targets.length} pictures` : '')
      + (wary.length ? ` · ${wary.join(' · ')}` : ''));
  }
}

/* ── the accuracy check ────────────────────────────────────────────────
 *
 * A picture's text as it really is -- the answer key, typed or put right
 * by the reader -- and the picture read against it in four ways: by the
 * recogniser alone; as the app read before the latest steps were added;
 * and now, both as read and corrected. Each is scored in characters and
 * words wrong, bubbles left out, read twice or out of order, and time.
 * Nothing is claimed without a key: the numbers are only as good as it.
 */

const keyOf = (bookId, href) => `${bookId}:ocrkey:${href}`;

async function savedKey(bookId, href) {
  try {
    return (await store.get('translations', keyOf(bookId, href)))?.value || '';
  } catch {
    return '';
  }
}

async function saveKey(bookId, href, text) {
  const value = String(text || '').trim();
  if (!value) return store.del('translations', keyOf(bookId, href)).catch(() => {});
  return store.put('translations', {
    key: keyOf(bookId, href), bookId, field: `ocrkey:${href}`, lang: 'key', value, at: Date.now(),
  });
}

/** The ways a picture is read for the check, each with how its text is
 *  made: the steps the recogniser takes, and whether corrections apply. */
const CHECKS = [
  { label: 'Recogniser alone', steps: ocr.NO_STEPS, corrected: false },
  { label: 'Before this update', steps: ocr.EARLIER_STEPS, corrected: true },
  { label: 'Now, as read', steps: ocr.ALL_STEPS, corrected: false, same: 'now' },
  { label: 'Now, corrected', steps: ocr.ALL_STEPS, corrected: true, same: 'now' },
];

async function showAccuracy(open) {
  const panel = el('ocr-accuracy');
  panel.hidden = !open;
  el('ocr-check').setAttribute('aria-expanded', String(open));
  if (!open) return;
  const book = reader.state.book;
  const href = ocrState.hrefs[ocrState.at];
  if (!book || !href) return;
  // A key already typed for the picture; else the reading, to be put right.
  el('ocr-key').value = (await savedKey(book.id, href)) || el('ocr-text').value;
  const result = el('ocr-key-result');
  result.hidden = !ocrState.lastCheck;
  result.classList.remove('problem');
  if (ocrState.lastCheck) paintAccuracy(result, ocrState.lastCheck.summary, ocrState.lastCheck.totals);
}

/** One picture read every way, and scored against its key. */
async function checkPicture(book, href, key, scripts, direction, token) {
  const blob = reader.state.images.get(href);
  if (!blob) throw new Error('That picture has not loaded yet.');
  const rows = [];
  const once = new Map();
  for (const check of CHECKS) {
    let read = check.same ? once.get(check.same) : null;
    if (!read) {
      read = await ocr.readPicture(blob, scripts, { steps: check.steps });
      if (token !== ocrState.token) return null;
      if (check.same) once.set(check.same, read);
    }
    const text = ocr.readingText(read.blocks, read.script, { direction, corrected: check.corrected });
    rows.push({ label: check.label, score: { ...ocrEval.score(key, text), ms: read.ms || 0 } });
  }
  return rows;
}

async function runAccuracy(all) {
  const book = reader.state.book;
  if (!book) return;
  const token = ++ocrState.token;
  const result = el('ocr-key-result');
  result.hidden = false;
  result.classList.remove('problem');
  result.textContent = 'Getting ready…';
  el('ocr-key-copy').disabled = true;
  const scripts = ocrState.choice ? [ocrState.choice] : ocr.scriptsFor(book.lang);
  const direction = ocrDirection();
  const href = ocrState.hrefs[ocrState.at];
  if (href) await saveKey(book.id, href, el('ocr-key').value);
  // The pictures to check: this one, or every one of the book with a key.
  let jobs;
  if (all) {
    const rows = await store.byIndex('translations', 'bookId', book.id).catch(() => []);
    jobs = rows.filter((row) => row.lang === 'key' && row.value)
      .map((row) => ({ href: row.field.slice('ocrkey:'.length), key: row.value }))
      .filter((job) => reader.state.images.get(job.href));
  } else {
    const key = el('ocr-key').value.trim();
    jobs = key && href ? [{ href, key }] : [];
  }
  if (!jobs.length) {
    result.classList.add('problem');
    result.textContent = all
      ? 'No picture of this book that is loaded has an answer key yet.'
      : 'Type or put right the answer key first.';
    return;
  }
  el('ocr-key-run').disabled = true;
  el('ocr-key-all').disabled = true;
  el('ocr-key-copy').disabled = true;
  const per = CHECKS.map(() => []);
  try {
    for (let i = 0; i < jobs.length; i++) {
      result.textContent = `Reading picture ${i + 1} of ${jobs.length}, ${CHECKS.length - 1} ways…`;
      const rows = await checkPicture(book, jobs[i].href, jobs[i].key, scripts, direction, token);
      if (!rows) return;
      rows.forEach((row, k) => per[k].push(row.score));
    }
  } catch (error) {
    if (token !== ocrState.token) return;
    result.classList.add('problem');
    result.textContent = error.message || 'The check could not be run.';
    return;
  } finally {
    el('ocr-key-run').disabled = false;
    el('ocr-key-all').disabled = false;
  }
  const totals = CHECKS.map((check, k) => ({ label: check.label, score: ocrEval.total(per[k]) }));
  const now = totals[totals.length - 1].score;
  const summary = `${jobs.length} picture${jobs.length === 1 ? '' : 's'} · ${now.characters} characters`
    + ` in ${now.units} bubbles · ${direction === 'rtl' ? 'right to left' : 'left to right'}`;
  paintAccuracy(result, summary, totals);
  ocrState.lastCheck = { summary, totals };
  ocrState.report = [
    `Accuracy check · ${jobs.length} picture${jobs.length === 1 ? '' : 's'} · ${now.characters} characters`
      + ` in ${now.units} bubbles · read as ${scripts.join(', ')} · ${direction === 'rtl' ? 'right to left' : 'left to right'}`,
    '',
    ocrEval.report(totals),
    '',
    'CER: characters wrong per character of the key. WER: the same in words (— where the text has no spaces).',
    'Omitted: bubbles not found. Duplicated: found twice. Out of order: found, not where read. Extra: text not in the key.',
    'Before this update: without the quarter search, the second reading of columns, or straightening.',
    'Lower is better throughout. Only as good as the answer key.',
  ].join('\n');
  el('ocr-key-copy').disabled = false;
}

/** The scores as a small table, with what each column means. */
function paintAccuracy(result, summary, totals) {
  result.innerHTML = '';
  const head = document.createElement('p');
  head.textContent = summary;
  const table = document.createElement('table');
  const columns = [
    ['Reading', (s, label) => label],
    ['CER', (s) => ocrEval.percent(s.cer)],
    ['WER', (s) => ocrEval.percent(s.wer)],
    ['Missed', (s) => `${s.omitted}/${s.units}`],
    ['Twice', (s) => String(s.duplicated)],
    ['Order', (s) => String(s.outOfOrder)],
    ['Extra', (s) => String(s.extra)],
    ['Time', (s) => (s.ms ? `${(s.ms / 1000).toFixed(1)}s` : '—')],
  ];
  const row = (cells, tag) => {
    const tr = document.createElement('tr');
    for (const cell of cells) {
      const td = document.createElement(tag);
      td.textContent = cell;
      tr.appendChild(td);
    }
    return tr;
  };
  const thead = document.createElement('thead');
  thead.appendChild(row(columns.map(([name]) => name), 'th'));
  const tbody = document.createElement('tbody');
  for (const { label, score } of totals) tbody.appendChild(row(columns.map(([, cell]) => cell(score, label)), 'td'));
  table.append(thead, tbody);
  const notes = document.createElement('p');
  notes.className = 'ocr-key-notes';
  notes.textContent = 'CER: characters wrong per character of the key; WER: words wrong (— where words have no spaces). '
    + 'Missed: bubbles not found. Twice: found twice. Order: found, but out of reading order. Extra: text not in the key. '
    + 'Lower is better. Before this update: without the quarter search, the second reading of columns, or straightening. '
    + 'Only as good as the answer key.';
  result.append(head, table, notes);
}

/* ── translations over the pictures ────────────────────────────────────
 *
 * Each picture on screen read and translated, bubble by bubble, and each
 * translation laid over the bubble it came from. The next two pictures are
 * read and translated before they are reached, one at a time, so turning
 * the page finds them done. Readings are kept with the book, and the
 * translator keeps its own cache, so nothing is read or paid for twice.
 */

/* Readings of whole pictures: shared by the sheet and the overlays. */
const pictureReads = new Map();
const readKey = (bookId, href, scripts) => {
  const size = reader.state.images.get(href)?.size || 0;
  // The size changes when a picture is blacked out: read again then.
  // The version: readings made before the reading changed are made again.
  return `${bookId}:ocrpic2:${href}:${size}:${scripts.join(',')}`;
};

async function readWhole(bookId, href, scripts) {
  const key = readKey(bookId, href, scripts);
  if (pictureReads.has(key)) return pictureReads.get(key);
  try {
    const kept = await store.get('translations', key);
    if (kept?.value) {
      const read = JSON.parse(kept.value);
      pictureReads.set(key, read);
      return read;
    }
  } catch { /* read it afresh */ }
  const blob = reader.state.images.get(href);
  if (!blob) return null;
  const read = await ocr.readPicture(blob, scripts);
  pictureReads.set(key, read);
  store.put('translations', {
    key, bookId, field: `ocrpic:${href}`, lang: 'ocr', value: JSON.stringify(read), at: Date.now(),
  }).catch(() => {});
  return read;
}

function textHash(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
  return `${(h >>> 0).toString(36)}${text.length}`;
}

/** A reading's bubbles in order, each with its translation. The others on
 *  the page go along as context, for names and tone. */
async function translateRead(bookId, read, direction, href = read.href) {
  // Muddle is not sent: translated, it is nonsense over the picture.
  const blocks = ocr.orderedBlocks(read.blocks, read.script, { direction })
    .filter((block) => ocr.readable(block.joined, read.script));
  if (!blocks.length) return [];
  const settings = await store.settings();
  const items = blocks.map((block) => ({ field: `ocr:${textHash(block.joined)}`, text: block.joined }));
  // An AI model that can see is shown the page itself: who is speaking, to
  // whom, with what face. Only what it has not translated already is sent.
  let image = null;
  if (href && translate.status().engine === 'llm' && settings.aiSeesPage !== false) {
    image = await pagePicture(href).catch(() => null);
  }
  // The whole page at once, so that each bubble is translated knowing the
  // others; each part comes back to its own bubble.
  const { results } = await translate.translatePage(bookId, items, settings.translateTarget,
    ocr.languageOf(read.script), { image });
  return blocks.map((block, i) => ({ ...block, translation: results.get(items[i].field) || '' }));
}

/* The page, made small enough to send: a model reads a page at about this
 * size, and a full-size scan would cost several times as much to send for
 * nothing. Kept while the book is open, so a page is shrunk once. */
const PAGE_SIDE = 1568;
const pagePictures = new Map();

async function pagePicture(href) {
  // By book as well: two comics both have a "p1.jpg".
  const key = `${reader.state.book?.id}:${href}`;
  if (pagePictures.has(key)) return pagePictures.get(key);
  const blob = reader.state.images.get(href);
  if (!blob) return null;
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, PAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', 0.82);
    const picture = { type: 'image/jpeg', data: url.slice(url.indexOf(',') + 1) };
    if (pagePictures.size > 6) pagePictures.delete(pagePictures.keys().next().value);
    pagePictures.set(key, picture);
    return picture;
  } finally {
    bitmap.close?.();
  }
}

const overlay = {
  on: false,
  book: null,
  queue: [],          // hrefs to read (and translate) next
  busy: false,
  done: new Map(),    // href -> { read, blocks }
  failed: false,
  watcher: null,
};

async function setOverlay(bookId, on) {
  const saved = (await store.settings()).ocrOverlay || {};
  await store.saveSettings({ ocrOverlay: { ...saved, [bookId]: on } });
  overlay.on = on;
  overlay.book = bookId;
  overlay.failed = false;
  // Off is off: nothing more is asked of the translator. (A request already
  // on its way is let finish, and cached; nothing new is sent.)
  if (!on) overlay.queue = [];
  el('ocr-btn').setAttribute('aria-pressed', String(on));
  if (on) refreshOverlay();
  else clearOverlays();
}

/* A new place in the book: the overlays for what is on screen, and the
 * pictures ahead put in the queue. A new book: its own setting. */
async function syncOverlay() {
  const book = reader.state.book;
  if (!book) return;
  if (overlay.book !== book.id) {
    overlay.book = book.id;
    overlay.queue = [];
    overlay.done.clear();
    overlay.failed = false;
    overlay.on = !!(await store.settings()).ocrOverlay?.[book.id];
    el('ocr-btn').setAttribute('aria-pressed', String(overlay.on));
  }
  if (overlay.on) refreshOverlay();
}

function refreshOverlay() {
  if (!overlay.on || !ocr.available()) return;
  const here = reader.picturesInView({ inOrder: true });
  for (const href of here) if (overlay.done.has(href)) drawOverlay(href);
  // On screen first, then the two ahead.
  const wanted = [...here, ...reader.picturesAhead(2)].filter((href) => !overlay.done.has(href));
  overlay.queue = [...new Set([...wanted, ...overlay.queue.filter((href) => !wanted.includes(href))])].slice(0, 6);
  pumpOverlay();
}

/* Without the overlays: the next pictures read anyway (reading is free and
 * offline), so that the sheet opens on them at once. */
function warmAhead() {
  const book = reader.state.book;
  if (!book || overlay.on) return;
  const scripts = ocrState.choice ? [ocrState.choice] : ocr.scriptsFor(book.lang);
  const ahead = reader.picturesAhead(2);
  (async () => {
    for (const href of ahead) {
      try { await readWhole(book.id, href, scripts); } catch { return; }
    }
  })();
}

async function pumpOverlay() {
  if (overlay.busy) return;
  overlay.busy = true;
  try {
    while (overlay.on && overlay.queue.length && !overlay.failed) {
      const book = reader.state.book;
      if (!book || book.id !== overlay.book) break;
      const href = overlay.queue.shift();
      if (overlay.done.has(href)) continue;
      const scripts = ocrState.book === book.id && ocrState.choice ? [ocrState.choice] : ocr.scriptsFor(book.lang);
      try {
        const read = await readWhole(book.id, href, scripts);
        if (!read) continue;
        const direction = await directionFor(book, read);
        const blocks = await translateRead(book.id, read, direction, href);
        const areas = await bubbleAreas(href, read, blocks);
        overlay.done.set(href, { read, blocks, areas });
        if (overlay.on && overlay.book === book.id) drawOverlay(href);
      } catch (error) {
        // Said once, and the queue stopped: a missing key or a spent quota
        // fails the same way for every picture after.
        overlay.failed = true;
        toast(error.message || 'The pictures could not be translated', 6000, { kind: 'failed' });
      }
    }
  } finally {
    overlay.busy = false;
  }
}

async function directionFor(book, read) {
  const set = (await store.settings()).ocrDirections?.[book.id];
  return set || ocr.directionOf(read.blocks, read.script, book.lang || '');
}

function clearOverlays() {
  for (const layer of document.querySelectorAll('.pic-translation')) layer.remove();
  for (const box of document.querySelectorAll('.pic.translated')) box.classList.remove('translated');
}

/* The picture as drawn: its box less any letterboxing from object-fit. */
function drawnRect(img) {
  const w = img.clientWidth;
  const h = img.clientHeight;
  const nw = img.naturalWidth || w;
  const nh = img.naturalHeight || h;
  let rect = { left: img.offsetLeft, top: img.offsetTop, width: w, height: h };
  const fit = getComputedStyle(img).objectFit;
  if ((fit === 'contain' || fit === 'scale-down' || fit === 'cover') && nw && nh && w && h) {
    const scale = fit === 'cover' ? Math.max(w / nw, h / nh) : Math.min(w / nw, h / nh);
    const cw = nw * scale;
    const ch = nh * scale;
    rect = { left: img.offsetLeft + (w - cw) / 2, top: img.offsetTop + (h - ch) / 2, width: cw, height: ch };
  }
  return rect;
}

/* Where each translation goes: over the whole bubble its text is in, as
 * found in the picture; or, where there is no bubble to find, over the
 * text with a margin. Two that would overlap keep to their own text. */
async function bubbleAreas(href, read, blocks) {
  const plain = blocks.map((block) => ({ x: block.x, y: block.y, w: block.w, h: block.h, round: false }));
  const blob = reader.state.images.get(href);
  if (!blob || !read.width || !read.height || typeof createImageBitmap !== 'function') return plain;
  let lum;
  try {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = read.width;
    canvas.height = read.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, read.width, read.height);
    bitmap.close?.();
    const data = ctx.getImageData(0, 0, read.width, read.height).data;
    lum = new Uint8Array(read.width * read.height);
    for (let i = 0; i < lum.length; i++) {
      lum[i] = (data[i * 4] * 299 + data[i * 4 + 1] * 587 + data[i * 4 + 2] * 114) / 1000;
    }
  } catch {
    return plain;
  }
  const areas = blocks.map((block) => ocr.bubbleArea(lum, read.width, read.height, block));
  const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (let i = 0; i < areas.length; i++) {
    for (let j = i + 1; j < areas.length; j++) {
      if (!overlaps(areas[i], areas[j])) continue;
      areas[i] = plain[i];
      areas[j] = plain[j];
    }
  }
  return areas;
}

function drawOverlay(href) {
  const entry = overlay.done.get(href);
  if (!entry) return;
  const { read, blocks } = entry;
  if (!read.width || !read.height) return;
  for (const img of reader.pictureElements(href)) {
    const holder = img.parentElement;
    if (!holder?.classList.contains('pic')) continue;
    holder.querySelector(':scope > .pic-translation')?.remove();
    // An ornament or an icon in the text has no bubbles to speak of.
    if (img.classList.contains('small') || holder.classList.contains('small')) continue;
    const shown = blocks.filter((block) => block.translation);
    if (!shown.length) continue;
    holder.classList.add('translated');
    const layer = document.createElement('div');
    layer.className = 'pic-translation';
    layer.setAttribute('aria-hidden', 'true');
    const areas = blocks.map((block, i) => (block.translation ? entry.areas?.[i] || block : null));
    blocks.forEach((block, i) => {
      if (!block.translation) return;
      const area = areas[i];
      const room = roomFor(areas, i, read.width, read.height);
      const box = document.createElement('div');
      box.className = 'bubble-tr';
      // Placed by its middle, so a box that has to grow for its text grows
      // evenly both ways.
      box.style.left = `${((area.x + area.w / 2) / read.width) * 100}%`;
      box.style.top = `${((area.y + area.h / 2) / read.height) * 100}%`;
      box.style.width = `${(area.w / read.width) * 100}%`;
      box.style.height = `${(area.h / read.height) * 100}%`;
      // Kept, for a box that grows to fit to grow from.
      box.style.setProperty('--w', box.style.width);
      box.style.setProperty('--h', box.style.height);
      // As far as it may grow: halfway to the next translation each way.
      box.dataset.maxw = String(room.maxW / read.width);
      box.dataset.maxh = String(room.maxH / read.height);
      // Set in ordinary lines however narrow the place: a bubble of columns
      // has its translation run down it a word or two to a line.
      const text = document.createElement('div');
      text.className = 'tr-text';
      const line = document.createElement('span');
      line.className = 'tr-line';
      line.textContent = block.translation;
      text.appendChild(line);
      box.appendChild(text);
      layer.appendChild(box);
    });
    holder.appendChild(layer);
    placeLayer(img, layer);
    watchPicture(img);
  }
}

/* How far one translation may grow, centred where it is: halfway to the
 * next translation along each side (so two neighbours can never grow into
 * each other), and no further than the picture's edge. */
function roomFor(areas, i, width, height) {
  const a = areas[i];
  let left = 0, right = width, top = 0, bottom = height;
  areas.forEach((b, j) => {
    if (!b || j === i) return;
    const besideY = Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y);
    const besideX = Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x);
    if (besideY) {
      if (b.x >= a.x + a.w) right = Math.min(right, (a.x + a.w + b.x) / 2);
      else if (b.x + b.w <= a.x) left = Math.max(left, (b.x + b.w + a.x) / 2);
    }
    if (besideX) {
      if (b.y >= a.y + a.h) bottom = Math.min(bottom, (a.y + a.h + b.y) / 2);
      else if (b.y + b.h <= a.y) top = Math.max(top, (b.y + b.h + a.y) / 2);
    }
  });
  const cx = a.x + a.w / 2;
  const cy = a.y + a.h / 2;
  return {
    maxW: Math.max(a.w, 2 * Math.min(cx - left, right - cx)),
    maxH: Math.max(a.h, 2 * Math.min(cy - top, bottom - cy)),
  };
}

function placeLayer(img, layer) {
  const rect = drawnRect(img);
  if (!rect.width || !rect.height) return;
  layer.style.left = `${rect.left}px`;
  layer.style.top = `${rect.top}px`;
  layer.style.width = `${rect.width}px`;
  layer.style.height = `${rect.height}px`;
  for (const box of layer.children) fitText(box, rect);
  separate(layer);
}

/* Last of all, the words as drawn: any two that still touch -- neighbours
 * on a slant, each grown its own way -- are made smaller until they do not. */
function separate(layer) {
  const boxes = [...layer.children];
  const touch = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
  for (let round = 0; round < 8; round++) {
    const rects = boxes.map((box) => box.firstElementChild.getBoundingClientRect());
    const crowded = new Set();
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        if (touch(rects[i], rects[j])) { crowded.add(boxes[i]); crowded.add(boxes[j]); }
      }
    }
    if (!crowded.size) return;
    let shrunk = false;
    for (const box of crowded) {
      const size = parseFloat(box.style.fontSize) || 10;
      if (size <= 6) continue;
      box.style.fontSize = `${Math.max(6, size * 0.88)}px`;
      shrunk = true;
    }
    if (!shrunk) return;
  }
}

/* The largest type that fits the place, with no word broken across lines;
 * no larger than a comfortable size. If it will not fit at a small but
 * readable size, the place grows -- wider for a word wider than a narrow
 * bubble of columns, then taller -- but only into the room it has (see
 * roomFor), never over the next translation. */
function fitText(box, picture) {
  box.style.width = box.style.getPropertyValue('--w') || box.style.width;
  box.style.height = box.style.getPropertyValue('--h') || box.style.height;
  box.style.overflow = '';
  const fits = () => box.scrollHeight <= box.clientHeight + 1 && box.scrollWidth <= box.clientWidth + 1;
  let low = 8;
  let high = Math.max(9, Math.min(24, box.clientHeight * 0.5));
  box.style.fontSize = `${high}px`;
  if (fits()) return;
  for (let i = 0; i < 7; i++) {
    const mid = (low + high) / 2;
    box.style.fontSize = `${mid}px`;
    if (fits()) low = mid;
    else high = mid;
  }
  box.style.fontSize = `${low}px`;
  if (fits()) return;
  const maxW = (Number(box.dataset.maxw) || 0) * picture.width;
  const maxH = (Number(box.dataset.maxh) || 0) * picture.height;
  if (box.scrollWidth > box.clientWidth + 1 && maxW > box.clientWidth) {
    box.style.width = `${Math.min(box.scrollWidth + 2, maxW)}px`;
  }
  if (box.scrollHeight > box.clientHeight + 1 && maxH > box.clientHeight) {
    box.style.height = `${Math.min(box.scrollHeight + 2, maxH)}px`;
  }
  if (fits()) return;
  // No more room: smaller still, and what will not fit even so is shown
  // rather than cut off.
  box.style.fontSize = '7px';
  if (!fits()) box.style.overflow = 'visible';
}

/* Laid out again whenever the picture's size changes: a new page size, a
 * new fitting, the bars coming and going. */
function watchPicture(img) {
  if (typeof ResizeObserver !== 'function') return;
  if (!overlay.watcher) {
    overlay.watcher = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const layer = entry.target.parentElement?.querySelector(':scope > .pic-translation');
        if (layer) placeLayer(entry.target, layer);
      }
    });
  }
  overlay.watcher.observe(img);
}

/* A box dragged across the picture: one bubble, read on its own. A tap
 * without a drag takes the box away and reads the whole picture again. */
function wireOcrBox() {
  const stage = el('ocr-stage');
  const box = el('ocr-box');
  let start = null;
  const at = (e) => {
    const r = el('ocr-img').getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
      y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
      r,
    };
  };
  const paint = (a, b) => {
    const { r } = a;
    const s = stage.getBoundingClientRect();
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    box.style.left = `${r.left - s.left + x * r.width}px`;
    box.style.top = `${r.top - s.top + y * r.height}px`;
    box.style.width = `${Math.abs(a.x - b.x) * r.width}px`;
    box.style.height = `${Math.abs(a.y - b.y) * r.height}px`;
    box.hidden = false;
  };
  stage.addEventListener('pointerdown', (e) => {
    if (ocrState.at < 0) return;
    start = at(e);
    stage.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!start) return;
    paint(start, at(e));
  });
  const finish = (e) => {
    if (!start) return;
    const end = at(e);
    const a = start;
    start = null;
    const w = Math.abs(a.x - end.x);
    const h = Math.abs(a.y - end.y);
    if (w < 0.04 || h < 0.02) {
      box.hidden = true;
      if (ocrState.box) { ocrState.box = null; runOcr(); }
      return;
    }
    ocrState.box = { x: Math.min(a.x, end.x), y: Math.min(a.y, end.y), w, h };
    paint(a, end);
    runOcr();
  };
  stage.addEventListener('pointerup', finish);
  stage.addEventListener('pointercancel', () => { start = null; });
}

function wireOcr() {
  drawOcrPanels();
  el('ocr-btn').onclick = () => { closeCopyMenu(); openOcr(); };
  el('ocr-close').onclick = closeOcr;
  el('ocr-sheet').onclick = (e) => { if (e.target === el('ocr-sheet')) closeOcr(); };
  wireOcrBox();
  el('ocr-copy').onclick = async () => {
    const text = el('ocr-text').value;
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else throw new Error('no clipboard');
    } catch {
      const area = el('ocr-text');
      area.select();
      document.execCommand('copy');
      area.setSelectionRange(0, 0);
    }
    const characters = text.replace(/\s/g, '').length;
    toast(`Text copied · ${characters.toLocaleString()} character${characters === 1 ? '' : 's'}`);
  };
  // Once, for what is in the sheet: the same text read again (another
  // script, another picture) is translated again while the sheet is open.
  el('ocr-translate').onclick = () => {
    ocrState.translate = true;
    showOcrTranslation();
  };
  el('ocr-asread').onclick = () => {
    ocrState.asRead = !ocrState.asRead;
    el('ocr-asread').setAttribute('aria-pressed', String(ocrState.asRead));
    paintOcrText();
  };
  el('ocr-check').onclick = () => showAccuracy(el('ocr-accuracy').hidden);
  el('ocr-key').addEventListener('change', () => {
    const book = reader.state.book;
    const href = ocrState.hrefs[ocrState.at];
    if (book && href) saveKey(book.id, href, el('ocr-key').value).catch(() => {});
  });
  el('ocr-key-run').onclick = () => runAccuracy(false);
  el('ocr-key-all').onclick = () => runAccuracy(true);
  el('ocr-key-copy').onclick = async () => {
    if (!ocrState.report) return;
    try {
      await navigator.clipboard.writeText(ocrState.report);
      toast('Report copied');
    } catch {
      toast('The report could not be copied', 3000);
    }
  };
  el('ocr-overlay').onclick = async () => {
    const book = reader.state.book;
    if (!book) return;
    const on = !(overlay.on && overlay.book === book.id);
    if (on && !translate.status().configured) {
      return toast('Choose a translator in Settings → Translation first', 5000);
    }
    await setOverlay(book.id, on);
    el('ocr-overlay').setAttribute('aria-pressed', String(on));
    // On: the sheet steps aside so the pictures can be seen.
    if (on) closeOcr();
  };
  el('ocr-lens').onclick = async () => {
    const href = ocrState.hrefs[Math.max(0, ocrState.at)];
    try {
      const blob = await ocrBlobOf(href, ocrState.at < 0 ? null : ocrState.box);
      if (!blob) return toast('That picture has not loaded yet');
      await ocr.toLens(blob);
    } catch (error) {
      toast(error.message || 'Google Lens could not be opened', 5000, { kind: 'failed' });
    }
  };
}

/* ── from the web ─────────────────────────────────────────────────────────
 *
 * A contents page in, every link on it listed, the clutter taken out by the
 * reader, and the rest into Build as a part -- downloaded when the book is
 * built, beside whatever else is in the list (web.js does the fetching). Like
 * a batch link downloader, run from the app and owing nobody a subscription.
 * Reached from Build only.
 */

const webState = {
  links: [],          // { url, text, chrome, kind, likely, picked, got }
  title: '',
  author: '',
  cover: '',          // the site's picture of the book, from its link preview
  coverData: '',      // a picture of the reader's own, chosen here, as a data URL
  folder: null,       // where the book is filed: picked here, else the folder the shelf is open at
  sources: [],
  reversed: false,
  pictures: true,
  titleTouched: false,
  // The author as typed here, kept over what the site gives -- as the title is.
  authorTouched: false,
};

/* What the screen says before anything has been asked of it. */
let webIntro = null;

function webNote(message, problem = false) {
  const note = el('web-note');
  if (webIntro === null) webIntro = note.textContent;
  note.textContent = message;
  note.classList.toggle('problem', problem);
  note.hidden = !message;
}

function renderWeb() {
  paintMore();
  el('web-picked').hidden = !webState.links.length;
  el('web-foot').hidden = !webState.links.length;
  el('web-reverse').setAttribute('aria-pressed', String(webState.reversed));
  el('web-pictures').setAttribute('aria-pressed', String(webState.pictures));
  el('web-pictures').textContent = webState.pictures ? 'Pictures: on' : 'Pictures: off';
  if (!webState.titleTouched) el('web-title').value = webState.title;
  if (!webState.authorTouched && document.activeElement !== el('web-author')) el('web-author').value = webState.author || '';
  el('web-eyebrow').textContent = (el('web-title').value || '').trim() || 'Chapters from a website, into the queue';
  if (webState.links.length) {
    paintWebCover();
    paintWebFolder();
  }
  paintWebCount();
}

/* The site's cover, fetched once to be shown -- never while that site is being
 * downloaded from (a picture asked for beside its chapters is one request more
 * than the delay allows); then it waits to be fetched when the book is built. */
const webCovers = new Map();   // the site's cover address -> { url, blob } once fetched
async function paintWebCover() {
  const own = webState.coverData;
  el('web-cover-site').setAttribute('aria-pressed', String(!own));
  el('web-cover-pick').setAttribute('aria-pressed', String(!!own));
  const address = webState.cover;
  const held = address ? webCovers.get(address) : undefined;   // 'fetching', { url, blob }, or null: none to be had
  if (!own && address && held === undefined) {
    let busy = true;
    try { busy = sitesInUse().has(siteKey(new URL(address).hostname)); } catch { /* not to be fetched */ }
    if (!busy) {
      webCovers.set(address, 'fetching');
      paintWebCover();
      const blob = await web.fetchCover(address).catch(() => null);
      webCovers.set(address, blob ? { url: URL.createObjectURL(blob), blob } : null);
      if (webState.cover === address) paintWebCover();
      return;
    }
  }
  const url = own || held?.url || '';
  const box = el('web-cover');
  box.classList.toggle('empty', !url);
  box.innerHTML = url ? `<img src="${url}" alt="">` : `<span>${held === 'fetching' ? 'Fetching…' : 'No cover yet'}</span>`;
  el('web-cover-note').textContent = own ? 'Your own picture. It goes into the book as its cover.'
    : url ? 'The site\'s picture of the book.'
      : !address ? 'The site gave no picture of the book.'
        : held === null ? 'The site\'s picture could not be fetched — choose one of your own, or it is tried again when built.'
          : 'The site\'s picture, fetched when it is built.';
}

/* Its folder, picked here beside the delays, as a book's is in its details:
 * drawn afresh for each list found, starting at the folder the shelf is open
 * at (or the queued book's own). Queued, it goes with the book; added to
 * Build, the book Build makes is filed there. */
let webFolderDrawn = '';
async function paintWebFolder() {
  const box = el('web-folder');
  if (!box) return;
  if (webState.folder == null) webState.folder = activeFolder || '';
  const key = `${webState.sources.join('\n')}|${webState.editing || ''}|${webState.links.length}`;
  if (webFolderDrawn === key && box.childElementCount) return;
  webFolderDrawn = key;
  box.replaceChildren();
  const picked = await folderPicker(box, webState.folder);
  const keep = () => setTimeout(() => {
    if (picked.value === undefined) return;
    webState.folder = String(picked.value || '').trim().replace(/^\/+|\/+$/g, '');
  }, 0);
  box.addEventListener('click', keep);
  box.addEventListener('input', keep);
}

/** A picture, as a data URL: kept with a queued book, it survives the app closing. */
const dataUrlOf = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/** Chapters missing from the numbers of those ticked, and any ticked twice: said above the list. */
function paintWebGaps() {
  const box = el('web-gaps');
  if (!box) return;
  const ticked = webState.links.filter((link) => link.picked);
  const { missing, count, twice, from, to } = web.numberGaps(ticked);
  const shown = (list) => (list.length > 12 ? `${list.slice(0, 12).join(', ')} and ${list.length - 12} more` : list.join(', '));
  const picking = Array.isArray(webState.pickListed);
  const lines = [];
  if (count) {
    lines.push(`${count} chapter${count === 1 ? '' : 's'} missing between ${from} and ${to}: ${shown(missing)}. `
      + (picking
        ? 'Passed over in the drag, or not in the site\'s list — pick again to take them.'
        : 'Not on the site, or not found yet — Search for more, or Find links again, may bring them.')
      // Said where the book will get them (a fresh book; see placeholdersFor).
      + (webState.updating != null || webState.carryOn != null || webState.leftover
        ? '' : ' Built as it is, each gets a placeholder chapter, labelled as one, in its place.'));
  }
  if (twice.length) lines.push(`Ticked twice: ${shown(twice.map(String))} — the same chapter number on two links.`);
  /* Picked in the site: what its page listed and the pick left out -- a drag
   * that stopped short of the end, or began past the start. Said, not
   * ticked: a pick of only some chapters is often what was meant. */
  if (picking && webState.pickListed.length) {
    const numbers = (texts) => {
      const set = new Set();
      for (const text of texts) {
        const { kind, number } = web.chapterKind(text);
        if (kind === 'main' && Number.isInteger(number) && number >= 0) set.add(number);
      }
      return set;
    };
    const have = numbers(ticked.map((link) => link.text));
    /* Only the run of numbers the book's chapters are in. A page also links
     * other things with numbers in them -- another novel's latest chapter in
     * a sidebar, a count ("1990 views") -- and one stray 1990 by a list of
     * 1-463 was said as a chapter not picked, the list as "1-1990". Split
     * where the numbers jump by more than CHAPTER_JUMP, and keep the run
     * holding the most of the chapters picked. */
    const CHAPTER_JUMP = 50;
    const sorted = [...numbers(webState.pickListed)].sort((a, b) => a - b);
    const runs = [];
    for (const n of sorted) {
      const last = runs.at(-1);
      if (last && n - last.at(-1) <= CHAPTER_JUMP) last.push(n);
      else runs.push([n]);
    }
    const weight = (run) => run.filter((n) => have.has(n)).length * 1e6 + run.length;
    const main = runs.reduce((best, run) => (!best || weight(run) > weight(best) ? run : best), null) || [];
    const listed = new Set(main);
    const left = main.filter((n) => !have.has(n));
    if (left.length && listed.size >= 5) {
      const ranges = [];
      for (let i = 0; i < left.length;) {
        let j = i;
        while (j + 1 < left.length && left[j + 1] === left[j] + 1) j += 1;
        ranges.push(i === j ? String(left[i]) : `${left[i]}–${left[j]}`);
        i = j + 1;
      }
      const all = [...listed].sort((a, b) => a - b);
      lines.push(`The site's page lists ${all[0]}–${all.at(-1)}; ${left.length} of them not picked: ${shown(ranges)}.`);
    }
  }
  box.hidden = !lines.length;
  box.textContent = lines.length ? `⚠ ${lines.join(' ')}` : '';
}

function paintWebCount() {
  paintWebGaps();
  const picked = webState.links.filter((link) => link.picked).length;
  el('web-count').textContent = webState.links.length
    ? `${picked} of ${webState.links.length}`
    : '';
  /* Every download from a website goes through the queue -- a book of its own,
   * new chapters for one, or the rest of one that stopped: paced, retried and
   * held for its site there, one place to see it. (Build is for files and
   * books already on the shelf.) */
  const queue = el('web-queue');
  if (queue) {
    queue.disabled = picked === 0;
    queue.textContent = `Queue${picked ? ` ${picked}` : ''}`;
  }
}

/** Where a link goes, said briefly: the path, not the whole address. */
function webWhere(url) {
  try {
    const u = new URL(url);
    return decodeURIComponent(`${u.host}${u.pathname}${u.search}`).replace(/\/$/, '');
  } catch {
    return url;
  }
}

function webTag(link) {
  if (link.got === true) return 'in book';
  if (link.got === false) return 'failed';
  if (link.kind === 'picture') return 'picture';
  if (link.kind === 'file') return 'file';
  if (link.chrome) return 'menu';
  if (link.likely) return 'chapter';
  return '';
}

function webRow(link, at) {
  const row = document.createElement('li');
  row.className = 'web-link';
  row.dataset.at = String(at);
  row.setAttribute('role', 'checkbox');
  const tag = webTag(link);
  row.innerHTML = '<span class="web-tick"></span>'
    + `<span class="web-what"><b>${escapeText(link.text || '(no name)')}</b>`
    + `<small>${escapeText(webWhere(link.url))}</small></span>`
    + (tag ? `<span class="web-tag">${tag}</span>` : '');
  paintWebRow(row, link);
  return row;
}

function paintWebRow(row, link) {
  row.setAttribute('aria-checked', String(!!link.picked));
  row.classList.toggle('likely', !!link.likely);
  row.classList.toggle('got', link.got === true);
  row.classList.toggle('lost', link.got === false);
  const tag = row.querySelector('.web-tag');
  const said = webTag(link);
  if (tag) tag.textContent = said;
  else if (said) row.insertAdjacentHTML('beforeend', `<span class="web-tag">${said}</span>`);
}

function drawWebList() {
  const list = el('web-list');
  const rows = document.createDocumentFragment();
  webState.links.forEach((link, at) => rows.appendChild(webRow(link, at)));
  list.replaceChildren(rows);
  filterWebList();
  renderWeb();
}

function repaintWebRows() {
  for (const row of el('web-list').children) {
    paintWebRow(row, webState.links[Number(row.dataset.at)]);
  }
  paintWebCount();
}

/** The filter narrows what is shown, and what Tick and Untick act on. */
function filterWebList() {
  const words = (el('web-filter').value || '').toLowerCase().split(/\s+/).filter(Boolean);
  for (const row of el('web-list').children) {
    const link = webState.links[Number(row.dataset.at)];
    const haystack = `${link.text} ${link.url}`.toLowerCase();
    row.hidden = words.length > 0 && !words.every((word) => haystack.includes(word));
  }
}

const shownWebLinks = () => [...el('web-list').children]
  .filter((row) => !row.hidden)
  .map((row) => webState.links[Number(row.dataset.at)]);

/* One search of a site's list at a time. A second -- Search for more, or
 * Open the site's search again, pressed while one ran -- ran beside the
 * first: twice the requests to the site, and two counts written over each
 * other ("page 18", then "page 13"). Each search has a number; a newer one
 * stops the older at its next page, and only the newest may say anything
 * or change the list. The buttons are held while one runs. */
let webSearch = 0;
function holdSearch(on) {
  for (const id of ['web-find', 'web-more', 'web-open']) {
    const button = el(id);
    if (button) button.disabled = on;
  }
}

async function findWebLinks() {
  const addresses = web.addressesIn(el('web-address').value);
  if (!addresses.length) {
    webNote('Paste a web address first — the page that lists the chapters.', true);
    return;
  }
  if (!web.available()) {
    webNote('Downloading needs the Android app. This copy of the reader cannot reach websites.', true);
    return;
  }
  // The site's own delays in the fields, and kept for it as used.
  applySiteDelays();
  keepDelays();

  const button = el('web-find');
  const quick = webState.quickCheck;
  webState.quickCheck = false;
  const known = quick && webState.updating != null
    ? new Set((await store.byIndex('chapters', 'bookId', webState.updating)).map((chapter) => chapter.from).filter(Boolean))
    : null;
  let readPart = null;   // { read, of } when the list was read only so far
  let pickListed = null; // picked in the site: every chapter its page listed
  let sourcesNote = '';  // the same book from more than one site: what came from where
  const mine = ++webSearch;
  const current = () => mine === webSearch;
  holdSearch(true);
  try {
    let links;
    let title = '';
    let author = '';
    let cover = '';
    let newestFirstList = false;
    let wordpress = false;
    if (el('web-direct').checked) {
      // Given the chapters themselves: nothing to look for.
      links = addresses.map((url) => ({ url, text: '', chrome: false, kind: null }));
    } else if (el('web-pick')?.checked && web.canPickSite()) {
      /* Picked by hand: the site shown, the chapters selected there by a
       * long-press and a drag (or a tap on the first and the last), on as
       * many of the list's pages as it has: what is marked on one is kept
       * when Next is pressed, and all of it is given at Use selected. */
      button.textContent = 'Picking…';
      const picked = await web.pickSite(addresses[0]);
      if (!current()) return;
      if (!picked.links.length) {
        webNote('Nothing was picked. In the site, long-press a chapter and drag over the rest — or tap the first chapter, then the last — then Use selected.', true);
        return;
      }
      links = picked.links.map((link) => ({ url: link.url, text: link.text, chrome: false, kind: null }));
      pickListed = picked.listed || [];
      // The book's name as Find reads it off a page; else the page's title, less the site's name after it ("Book - Site").
      title = picked.book || picked.title.split(/\s+[|\-–—·]\s+/)[0] || picked.title;
      author = picked.author || '';
      // The site's picture of the book, from the page picked on: "The site's cover" is it.
      cover = picked.cover || '';
    } else {
      button.textContent = 'Finding…';
      const found = await web.findLinks(addresses, {
        // The pages of a long list are asked for at the same pace as chapters.
        listGap: webListDelay(), listJitter: webListJitter(),
        shouldStop: () => !current(),
        known: known?.size ? known : null,
        onProgress: (fraction, address, page, pages, note) => {
          if (note && current()) { webNote(note); return; }
          if (address && current()) {
            webNote(page > 1 ? `Reading page ${page}${pages ? ` of ${pages}` : ''} of the list…` : `Reading ${webWhere(address)}…`);
          }
        },
      });
      if (!current()) return;   // a newer search has it
      lastFindFailed = !found.links.length;
      if (!found.links.length) {
        webState.sources = addresses;
        webState.searches = 0;
        paintMore();
        webNote(found.failed.length
          ? (web.wantsCheck(found.failed[0].reason)
            ? `${new URL(addresses[0]).host} put up a browser check the downloader could not pass. Tap Open the site, let the check pass there (tap it if it asks), then Done — the list is read again.`
            : `That page could not be downloaded: ${found.failed[0].reason}. Search for more tries again, waiting longer.`)
          : 'No links were found on that page. If the site was still loading, Search for more looks again and waits longer. Otherwise try the site\'s plain contents page, or paste the chapter addresses themselves and tick "These are the chapters".', true);
        return;
      }
      links = found.links;
      /* The same book from more than one site: one list, the first site's,
       * with what it lacks filled in from the others, and their copies kept
       * to fall back on. */
      const sites = [...new Set(addresses.map(siteOfAddress).filter(Boolean))];
      if (sites.length > 1) {
        const merged = web.mergeSources(links, sites, siteOfAddress);
        links = merged.links;
        sourcesNote = merged.filled || merged.backed
          ? ` From ${merged.sites.length} sites: ${merged.from[merged.sites[0]]} chapters from ${merged.sites[0]}`
            + `${merged.filled ? `, ${merged.filled} it lacks filled in from ${merged.sites.slice(1).filter((site) => merged.from[site]).join(', ')}` : ''}`
            + `${merged.backed ? `; ${merged.backed} with another site to fall back on if one does not come` : ''}.`
          : '';
      }
      title = found.title;
      author = found.author;
      cover = found.cover;
      newestFirstList = found.newestFirstList;
      wordpress = found.wordpress;
      if (found.failed.length) {
        toast(`${found.failed.length} of those pages could not be read: ${found.failed[0].reason}`, 6000);
      }
      if (found.stoppedEarly) readPart = { read: found.pagesRead, of: found.pagesTotal };
    }

    const likely = web.likelyChapters(links, addresses[0]);
    webState.links = links.map((link) => ({ ...link, likely: likely.has(link.url), picked: true, got: undefined }));
    webState.pickListed = pickListed;
    webState.sources = addresses;
    webState.searches = 0;
    webState.title = title;
    webState.author = author;
    webState.cover = cover;
    webState.titleTouched = false;
    webState.authorTouched = false;
    webState.manualOrder = false;
    // A contents page that lists the newest chapter first is turned round,
    // and says so: a book read from its last chapter is no book.
    // Only the chapters are put in order: the menus stay where the page had
    // them, at the top and the bottom, out of the way.
    const order = web.inReadingOrder(webState.links, (link) => link.likely, newestFirstList);
    webState.links = order.links;
    webState.reversed = order.how === 'reversed';

    const chapters = webState.links.filter((link) => link.likely).length;
    webNote(el('web-direct').checked
      ? `${webState.links.length} page${webState.links.length === 1 ? '' : 's'} to download, in the order given.`
      : `${webState.links.length} links found${chapters ? `, ${chapters} of them look like chapters` : ''}. `
        + 'Everything is ticked: untick what is not the book, or tap Just the chapters.'
        + (wordpress && newestFirstList ? ' A WordPress list of posts: every page of it was read.' : '')
        + (order.how === 'reversed' ? ' The site listed them newest first, so the order has been turned round.' : '')
        + (order.how === 'sorted' ? ' The site listed them out of order, so they have been put in chapter order.' : '')
        + sourcesNote
        + (!el('web-direct').checked && chapters < 3 ? ' No chapters yet? The site may still have been loading — tap Search for more.' : ''));
    el('web-filter').value = '';
    const update = await markWhatTheBookHas(webState.links);
    if (update) {
      // Read only as far as it took: said, with how to read the rest.
      const part = readPart
        ? ` Only ${readPart.read}${readPart.of > readPart.read ? ` of ${readPart.of}` : ''} page${readPart.read === 1 ? '' : 's'} of the list ${readPart.read === 1 ? 'was' : 'were'} read, as far as the chapters it already has. Tap Find links to read every page.`
        : '';
      webNote((update.fresh
        ? `${update.fresh} chapter${update.fresh === 1 ? '' : 's'} not in “${library.displayTitle(update.book)}” yet, ticked to add to its end. The ${update.had} it has are marked “in book”.`
        : readPart
          ? `No new chapters for “${library.displayTitle(update.book)}”.`
          : `“${library.displayTitle(update.book)}” has every chapter listed (${update.had}). If it should have more, Search for more.`) + part);
    }
    drawWebList();
    paintResume();
  } catch (error) {
    if (!current()) return;
    lastFindFailed = true;
    webNote(error.message || 'Those links could not be found.', true);
  } finally {
    if (current()) {
      holdSearch(false);
      button.textContent = 'Find links';
      paintMore();
    }
  }
}

/* ── Check for new chapters ─────────────────────────────────────────────
 *
 * As WebToEpub's library does: a book remembers the website it came from
 * (and each chapter the link it came from), so listing that website again
 * can tell what the book already has from what it has not -- chapters a
 * pause, a crash or a site's lost requests left out, and chapters
 * published since. What it has is shown "in book" and unticked; the rest
 * is ticked, and added builds onto the end of the book.
 */
/* ── chapters that came out short ─────────────────────────────────────
 *
 * After a download, the book's website chapters much shorter than its
 * typical one are said; from the book's actions they are fetched again, at
 * their site's own delay, each put back in its own place -- only where what
 * comes is longer than what the book has. */
async function shortOf(bookId) {
  const chapters = await store.byIndex('chapters', 'bookId', bookId);
  // How each ends, from its text: one stopped mid-sentence is no uneven split.
  const text = (html) => String(html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&[a-z]+;|&#\d+;/gi, '.');
  // And one that is only the site's "Verifying access…" -- or bookkor's list of episodes with
  // no chapter (web.listOnly; 6 to 26 in a row, too many for the chapters around to show it): short, whatever is around it.
  return web.shortChapters(chapters.map((chapter) => ({ ...chapter, cut: web.endsCut(text(chapter.html)),
    waiting: !!web.waitScreen(chapter.html) || web.listOnly(chapter.from, text(chapter.html)) })));
}

async function noteShort(book) {
  if (!book?.id) return;
  const short = await shortOf(book.id).catch(() => []);
  if (!short.length) return;
  const name = library.displayTitle(book);
  const waits = short.filter((chapter) => chapter.waiting).length;
  const said = waits === short.length
    ? `“${name}”: ${short.length} chapter${short.length === 1 ? ' is' : 's are'} only a page of the site's (“please wait”, or its list of episodes), not the chapter. `
      + 'Hold its cover and choose Fetch short chapters again.'
    : `“${name}”: ${short.length} chapter${short.length === 1 ? '' : 's'} came out much shorter than the rest — maybe cut off. `
    + 'Hold its cover and choose Fetch short chapters again.';
  whenNotReading(() => toast(said, 9000));
}

/** Short chapters, to be fetched again: into the queue, first in line, as every download is. */
function refetchShort(book, short) {
  const links = short.map((chapter) => ({ url: chapter.from, text: chapter.title }));
  const name = library.displayTitle(book);
  webQueue.unshift({
    id: `q-${Date.now()}`, kind: 'refetch', name, author: book.author || '', sources: book.webSources || [], cover: '',
    links, total: links.length, done: 0, status: 'queued', stops: 0, bookId: book.id,
  });
  saveQueue();
  renderWorkshop();
  toast(`${links.length} short chapter${links.length === 1 ? '' : 's'} of “${name}” first in the queue${queueState.running ? '' : ' — Start queue on Build to fetch them'}.`, 6000);
  if (queueState.running) pumpQueue();
}

/**
 * A queued fetch of a book's short chapters: each fetched again at its site's
 * own delay and put back in its own place -- only where what comes is longer
 * than what the book has. Nothing is added to the book or made anew.
 */
async function runRefetch(job, under) {
  const book = await store.get('books', job.bookId);
  if (!book || book.binnedAt || !jobOwns(job, book)) return { rest: [], reason: '', paused: false, said: `“${job.name}” is no longer on the shelf — nothing fetched.` };
  const { gap, jitter } = delaysFor(siteOfJob(job));
  const was = new Map((await shortOf(book.id)).map((chapter) => [chapter.from, chapter]));
  let got;
  try {
    got = await web.readPages(job.links, {
      title: book.title, pictures: false, gap, jitter, shouldStop: () => under.pausing,
      onProgress: (fraction, done, total) => {
        under.finish.say(null, fraction, `${done} of ${total}`);
        job.progress = `${done} of ${total}`;
      },
    });
  } catch (error) {
    // None came: all of them kept, to try again as the queue does.
    if (!error.rest) throw error;
    const reason = error.failed?.[0]?.reason || error.message;
    return { rest: error.rest, reason, paused: reason === web.PAUSED_REASON };
  }
  let mended = 0;
  for (const chapter of got.chapters || []) {
    const short = was.get(chapter.from) || was.get(chapter.url);
    if (!short || !((chapter.words || 0) > short.words)) continue;
    const kept = await store.get('chapters', [book.id, short.index]);
    if (!kept) continue;
    await store.put('chapters', { ...kept, html: chapter.html, words: chapter.words, source: undefined });
    mended += 1;
  }
  if (mended) {
    const all = await store.byIndex('chapters', 'bookId', book.id);
    const fresh = await store.get('books', book.id);
    if (fresh) await store.put('books', { ...fresh, words: all.reduce((sum, chapter) => sum + (chapter.words || 0), 0) });
  }
  const rest = got.rest || [];
  const reason = got.failed?.[0]?.reason || '';
  const still = (await shortOf(book.id).catch(() => [])).length;
  job.done = (job.done || 0) + mended;
  return {
    rest, reason, paused: reason === web.PAUSED_REASON,
    said: rest.length ? '' : mended
      ? `“${job.name}”: ${mended} of ${job.links.length} short chapter${job.links.length === 1 ? '' : 's'} came back longer${still ? ` · ${still} still short — they may simply be short` : ''}`
      : `“${job.name}”: none came back longer — those chapters may simply be short, or the site cut them off again`,
  };
}

async function checkNewChapters(book) {
  clearWeb();
  webState.updating = book.id;
  el('web-direct').checked = false;
  el('web-title').value = library.displayTitle(book);
  webState.titleTouched = true;
  webState.author = book.author || '';
  el('web-author').value = webState.author;
  webState.authorTouched = true;
  await show('web');
  if (!book.webSources?.length) {
    webNote(`Paste the address of “${library.displayTitle(book)}”'s contents page and tap Find links: what it has will be unticked, the rest ticked to add to its end.`);
    return;
  }
  setWebAddress(book.webSources.join('\n'));
  // Only as much of the list as it takes to reach what the book has (see
  // findLinks' known); Find links again reads every page.
  webState.quickCheck = true;
  await findWebLinks();
}

/** On a list found for a book being updated: what it has, and what not. */
async function markWhatTheBookHas(links) {
  const book = webState.updating != null ? await store.get('books', webState.updating) : null;
  if (!book) return null;
  const chapters = await store.byIndex('chapters', 'bookId', book.id);
  const fromLinks = new Set(chapters.map((chapter) => chapter.from).filter(Boolean));
  // Books built before chapters kept their links: by name, which for a web
  // chapter is its link's text.
  const names = new Set(chapters.map((chapter) => tidyName(chapter.title)).filter(Boolean));
  let had = 0;
  for (const link of links) {
    if (fromLinks.has(link.url) || (link.text && names.has(tidyName(link.text)))) {
      link.got = true;
      link.picked = false;
      had += 1;
    } else {
      link.got = undefined;
      link.picked = !!link.likely;
    }
  }
  webState.carryOn = book.id;
  return { book, had, fresh: links.filter((link) => link.picked).length };
}
const tidyName = (text) => String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();

/* ── Open the site ─────────────────────────────────────────────────────
 *
 * A site that puts up a check ("Just a moment…", "잠시만 기다리십시오") the
 * unseen browser cannot pass -- it is not shown, and some checks want to
 * be seen or ticked. Shown here, over the app, the check passes as it does
 * in the phone's browser, and what it leaves lets the downloader in after.
 */
let lastFindFailed = false;

async function openSiteToPass() {
  const address = web.addressesIn(el('web-address').value)[0];
  if (!address) return;
  try {
    await web.openSite(address);
  } catch (error) {
    toast(error.message || 'The site could not be shown', 6000);
    return;
  }
  // Back from it: what failed before is asked again.
  if (lastFindFailed || !webState.links.some((link) => link.likely)) {
    toast('Searching again…');
    await findWebLinks();
  } else {
    toast('Done — Search for more or Find links to read the list again');
  }
}

/* ── Search for more ───────────────────────────────────────────────────
 *
 * A site that builds its contents page in script can be read before its
 * list has arrived: the menus, and no chapters. Instead of one fixed wait,
 * the page can be read again, waiting longer each time it is asked (up to
 * the longest the renderer allows), and whatever turns up is added to the
 * list -- what was ticked or unticked stays as it was.
 */
function paintMore() {
  const open = el('web-open');
  if (open) open.hidden = !web.canOpenSite() || !web.addressesIn(el('web-address').value).length;
  const forget = el('web-forget');
  if (forget) forget.hidden = !open || open.hidden;
  const button = el('web-more');
  if (!button) return;
  button.hidden = !webState.sources.length || el('web-direct').checked || !web.available();
  button.textContent = (webState.searches || 0) >= 3 ? 'Search again' : 'Search for more';
}

async function searchMore() {
  const addresses = webState.sources;
  if (!addresses.length || !web.available()) return;
  const level = Math.min(3, (webState.searches || 0) + 1);
  webState.searches = level;
  const button = el('web-more');
  const mine = ++webSearch;
  const current = () => mine === webSearch;
  holdSearch(true);
  button.textContent = 'Searching…';
  const before = new Map(webState.links.map((link) => [link.url, link]));
  try {
    const found = await web.findLinks(addresses, {
      patience: level, listGap: webListDelay(), listJitter: webListJitter(),
      shouldStop: () => !current(),
      onProgress: (fraction, address, page, pages) => {
        if (address && current()) {
          webNote(page > 1
            ? `Searching again, waiting longer — page ${page}${pages ? ` of ${pages}` : ''} of the list…`
            : `Searching ${webWhere(address)} again, waiting longer…`);
        }
      },
    });
    if (!current()) return;   // a newer search has it
    // What this look found, as it found it, and anything the last look had
    // that this one did not.
    const merged = found.links.map((link) => (before.has(link.url)
      ? { ...link, picked: before.get(link.url).picked }
      : { ...link, picked: true }));
    const now = new Set(merged.map((link) => link.url));
    for (const link of webState.links) if (!now.has(link.url)) merged.push(link);
    const likely = web.likelyChapters(merged, addresses[0]);
    let links = merged.map((link) => ({ ...link, likely: likely.has(link.url), got: undefined }));
    if (!webState.manualOrder) {
      const order = web.inReadingOrder(links, (link) => link.likely, found.newestFirstList);
      links = order.links;
      webState.reversed = order.how === 'reversed';
    }
    webState.links = links;
    if (webState.updating != null) await markWhatTheBookHas(webState.links);
    if (!webState.title && found.title) webState.title = found.title;
    if (!webState.author && !webState.authorTouched && found.author) webState.author = found.author;
    if (!webState.cover && found.cover) webState.cover = found.cover;
    const added = links.filter((link) => !before.has(link.url)).length;
    const chapters = links.filter((link) => link.likely).length;
    webNote(added
      ? `Searched again, waiting longer: ${added} more link${added === 1 ? '' : 's'}`
        + `${chapters ? ` — ${chapters} of them all look like chapters` : ''}.`
      : level < 3
      ? 'Nothing more turned up. Search for more again to wait longer still.'
      : 'Nothing more turned up, even waiting as long as it can. The site may need its plain contents page, or the chapter addresses pasted in.');
    if (found.failed.length) toast(`${found.failed.length} of those pages could not be read: ${found.failed[0].reason}`, 6000);
    drawWebList();
    paintResume();
  } catch (error) {
    if (current()) webNote(error.message || 'That page could not be searched again.', true);
  } finally {
    if (current()) {
      holdSearch(false);
      paintMore();
    }
  }
}

/**
 * Where this book stopped last time, if it did: resume from there -- the
 * chapters before it unticked, and the book it stopped short of carried on
 * -- or start from the beginning.
 */
function paintResume() {
  const box = el('web-resume');
  if (!box) return;
  // A book being updated already knows what it has: no resume to offer.
  if (webState.updating != null) { box.hidden = true; return; }
  webState.carryOn = null;
  const stop = !el('web-direct').checked && webState.sources.length ? stopFor(webState.sources[0]) : null;
  let at = stop ? webState.links.findIndex((link) => link.url === stop.url) : -1;
  if (stop && at < 0 && stop.text) at = webState.links.findIndex((link) => link.text === stop.text);
  if (!stop || at <= 0) { box.hidden = true; box.replaceChildren(); return; }

  const paused = stop.reason === web.PAUSED_REASON;
  const name = escapeText(stop.text || 'a page');
  const short = escapeText((stop.text || 'there').length > 32 ? `${stop.text.slice(0, 31)}…` : stop.text || 'there');
  const when = new Date(stop.at).toLocaleDateString();
  const ask = () => {
    box.innerHTML = `<p><b>Last time this ${paused ? 'was paused' : 'stopped'} at ${name}</b> · ${escapeText(when)}`
      + (!paused && stop.reason ? ` — ${escapeText(stop.reason)}` : '') + '.'
      + `<small>${stop.bookId != null
        ? `Resume adds the chapters from there to the end of “${escapeText(stop.bookTitle || 'that book')}”, as one book, if it is still on the shelf.`
        : 'Resume ticks the chapters from there on.'}</small></p>`
      + '<div class="web-row"><button class="btn ghost" data-begin>Start from the beginning</button>'
      + `<button class="btn primary" data-resume>Resume from ${short}</button></div>`;
    box.querySelector('[data-begin]').onclick = () => {
      webState.links.forEach((link) => { link.picked = true; });
      webState.carryOn = null;
      webState.leftover = null;
      repaintWebRows();
      box.hidden = true;
      toast('Starting from the beginning — every chapter is ticked');
    };
    box.querySelector('[data-resume]').onclick = () => {
      webState.links.forEach((link, n) => { if (n < at) link.picked = false; });
      webState.carryOn = stop.bookId;
      // The same pages kept in Build as left over: this settles them.
      webState.leftover = webLeftovers.find((left) => left.links[0]?.url === stop.url)?.id || null;
      repaintWebRows();
      box.innerHTML = `<p><b>Resuming from ${name}</b> — the chapters before it are unticked.</p>`
        + '<div class="web-row"><button class="btn ghost" data-undo>Start from the beginning instead</button></div>';
      box.querySelector('[data-undo]').onclick = () => {
        webState.links.forEach((link) => { link.picked = true; });
        webState.carryOn = null;
        webState.leftover = null;
        repaintWebRows();
        ask();
      };
      el('web-list').children[at]?.scrollIntoView?.({ block: 'center' });
    };
  };
  ask();
  box.hidden = false;
}

/** The pause between pages, in milliseconds, as set on the website screen. */
/** How much each pause may vary, either way, in milliseconds. */
function webJitter() {
  const value = Math.round(Number(el('web-jitter')?.value));
  return Number.isFinite(value) ? Math.max(0, Math.min(60000, value)) : 0;
}

/** "300–700 ms", beside the variation, so what it does is plain. */
function paintWebRange() {
  const range = el('web-range');
  if (!range) return;
  const delay = webDelay();
  const jitter = webJitter();
  range.textContent = jitter ? `· ${Math.max(0, delay - jitter)}–${delay + jitter} ms` : '';
  // The wait before reading, added to the delay: "· 200 ms with the delay".
  const total = el('web-read-total');
  const wait = webReadWait();
  if (total) total.textContent = wait ? `· ${wait + delay} ms with the delay` : '';
}

/* The wait before reading (see index.html, web.js download): each chapter's
 * page left this long before it is read. Kept for each site with its delays. */
function webReadWait() {
  const value = Math.round(Number(el('web-read-wait')?.value));
  return Number.isFinite(value) ? Math.max(0, Math.min(web.READ_WAIT_MAX, value)) : 0;
}
web.setReadWait((host) => delaysFor(siteKey(host)).readWait || 0);

/* The list's own pace (see index.html): reading the pages of a contents list,
 * which a reader flips through in seconds, not a chapter's full delay. */
const LIST_DELAY = 4000;
const LIST_JITTER = 2000;
function webListDelay() {
  const value = Math.round(Number(el('web-list-delay')?.value));
  return Number.isFinite(value) ? Math.max(0, Math.min(60000, value)) : LIST_DELAY;
}
function webListJitter() {
  const value = Math.round(Number(el('web-list-jitter')?.value));
  return Number.isFinite(value) ? Math.max(0, Math.min(60000, value)) : LIST_JITTER;
}
function paintWebListRange() {
  const range = el('web-list-range');
  if (!range) return;
  const delay = webListDelay();
  const jitter = webListJitter();
  range.textContent = jitter ? `· ${Math.max(0, delay - jitter)}–${delay + jitter} ms` : '';
}

/* ── each site's delays, remembered ──────────────────────────────────
 *
 * The four delays (between chapters, between list pages, and how much each
 * varies) are kept for each site, under its name (siteKey: marumaru109 and
 * marumaru110 are one site), as they were last set or used for it. Its
 * address pasted, they come back; a site not seen before starts from the
 * usual ones -- what was last set with no site in the box. The queue reads
 * each book's site's own. */
let siteDelays = {};                       // site -> { gap, jitter, listGap, listJitter, readWait, at }
let delayDefaults = { gap: 250, jitter: 0, listGap: 4000, listJitter: 2000, readWait: 0 };
let delaysShownFor = '';                   // the site the fields now hold, '' for the usual

const SITE_DELAYS_KEPT = 300;


/** A chapter's link as kept (in the queue, a leftover): with its other sites' copies, if it has any. */
const keptLink = ({ url, text, alts, placeholder }) => ({ url, text, ...(alts?.length ? { alts } : {}), ...(placeholder != null ? { placeholder } : {}) });
/* A fresh book's chapters, with a placeholder in the place of each missing one (web.js,
 * withPlaceholders). Not a book carried on or brought up to date: there the numbers
 * left out are the chapters it already has. */
const placeholdersFor = (chosen) => (webState.updating != null || webState.carryOn != null || webState.leftover
  ? chosen : web.withPlaceholders(chosen));

function siteOfAddress(address) {
  try { return siteKey(new URL(address).hostname); } catch { return ''; }
}

/** The site whose address is in the box (its first), or '' for none. */
function webSiteNow() {
  const first = web.addressesIn(el('web-address')?.value || '')[0] || webState.sources?.[0] || '';
  return first ? siteOfAddress(first) : '';
}

/** A site's delays: its own, or the usual ones. */
function delaysFor(site) {
  const kept = site ? siteDelays[site] : null;
  return { ...delayDefaults, ...(kept || {}) };
}

function setDelayFields(delays) {
  el('web-delay').value = String(delays.gap);
  el('web-jitter').value = String(delays.jitter);
  el('web-list-delay').value = String(delays.listGap);
  el('web-list-jitter').value = String(delays.listJitter);
  el('web-read-wait').value = String(delays.readWait || 0);
  paintWebRange();
  paintWebListRange();
}

function delayFields() {
  return { gap: webDelay(), jitter: webJitter(), listGap: webListDelay(), listJitter: webListJitter(), readWait: webReadWait() };
}

/* Sites read in the browser, by the reader's say: kept by site (mirrors one),
 * and asked by web.js for every chapter of theirs. */
let browserSites = {};
web.setReadInBrowser((host) => !!browserSites[siteKey(host)]);
/* Sites read as picture books (manga, webtoons), by the reader's say: each
 * episode its pictures alone (web.js readPicturePage). Remembered for the site. */
let pictureBookSites = {};
web.setPictureBook((host) => !!pictureBookSites[siteKey(host)]);

/* Sites read by OCR, by the reader's say: 'auto' (a chapter whose words come out
 * garbled -- scrambled into a font of the site's own -- read from the page as it
 * shows) or 'always' (every chapter so). Kept by site, as its delays are; every
 * chapter of such a site is read in the browser, which is slower. */
let ocrSites = {};
const OCR_MODES = [null, 'auto', 'always'];
web.setOcrMode((host) => ocrSites[siteKey(host)] || null);
// Two screens read at once by OCR: on unless turned off on this device (DEVICE_SETTINGS).
let ocrTwo = true;
web.setOcrTwo(() => ocrTwo);
/* Sites whose scrambled text is kept as it comes, by the reader's say ("Download
 * anyway", on a book stopped for it): its scrambled characters show as gaps. Read
 * by OCR instead, once that is turned on for the site. */
let scrambledSites = {};
web.setKeepScrambled((host) => !!scrambledSites[siteKey(host)] && !ocrSites[siteKey(host)]);
function paintOcr() {
  const button = el('web-ocr');
  if (!button) return;
  const site = delaysShownFor;
  const mode = site ? ocrSites[site] || null : null;
  button.disabled = !site;
  button.textContent = `OCR: ${mode || 'off'}`;
  button.setAttribute('aria-pressed', String(!!mode));
  // Two screens at once: offered where OCR is on for the site.
  const two = el('web-ocr-two-row');
  if (two) {
    two.hidden = !mode;
    el('web-ocr-two').checked = ocrTwo;
  }
  button.setAttribute('aria-label', site ? `OCR for ${site}: ${mode || 'off'}. Tap for ${OCR_MODES[(OCR_MODES.indexOf(mode) + 1) % OCR_MODES.length] || 'off'}.` : 'OCR: paste a site\u2019s address first');
}

function paintSiteDelays() {
  paintOcr();
  const row = el('web-in-browser-row');
  if (row) {
    row.hidden = !delaysShownFor;
    el('web-in-browser').checked = !!browserSites[delaysShownFor];
    el('web-picture-book-row').hidden = !delaysShownFor;
    el('web-picture-book').checked = !!pictureBookSites[delaysShownFor];
  }
  const note = el('web-site-delays');
  if (!note) return;
  const site = delaysShownFor;
  note.hidden = !site;
  if (site) {
    note.textContent = siteDelays[site]
      ? `Delays remembered for ${site} — changed here, they change for it.`
      : `${site} is new: the usual delays — kept for it once used or changed.`;
  }
}

/** The address in the box changed: its site's delays into the fields, if it is another site. */
function applySiteDelays() {
  const site = webSiteNow();
  if (site === delaysShownFor) return;
  delaysShownFor = site;
  setDelayFields(delaysFor(site));
  paintSiteDelays();
}

/** The delays in the fields, kept: for the site in the box, or as the usual ones. */
function keepDelays({ site = delaysShownFor } = {}) {
  const now = delayFields();
  if (!site) {
    delayDefaults = now;
    store.saveSettings({ webDelay: now.gap, webJitter: now.jitter, webListDelay: now.listGap, webListJitter: now.listJitter, webReadWait: now.readWait }).catch(() => {});
    return;
  }
  siteDelays[site] = { ...now, at: Date.now() };
  const sites = Object.keys(siteDelays);
  if (sites.length > SITE_DELAYS_KEPT) {
    sites.sort((a, b) => (siteDelays[a].at || 0) - (siteDelays[b].at || 0));
    for (const old of sites.slice(0, sites.length - SITE_DELAYS_KEPT)) delete siteDelays[old];
  }
  store.saveSettings({ siteDelays }).catch(() => {});
  paintSiteDelays();
}

/* ── Sites: every site downloaded from, and what is set for it ───────────
 *
 * One place for what is otherwise set a site at a time on the Website screen,
 * with its address in the box: each site's delays, how its pages are read, how
 * many of its books the queue takes at once, and whether its downloads may move
 * to mobile data when the Wi-Fi loses the internet. Listed: every site with
 * anything kept for it, every site of a book in the queue, and every site of a
 * web book on the shelf -- most recently used first. All of it is settings
 * (siteDelays, siteOptions, browserSites, pictureBookSites, ocrSites,
 * scrambledSites), so a backup carries it and a restore puts it back.
 *
 * A first card, "New sites", holds the usual delays, the queue's books at once
 * from one site, and mobile data for a site that has not been set. */
const SITE_FIELDS = [
  ['gap', 'Delay between chapters', 50],
  ['jitter', 'Give or take', 50],
  ['listGap', 'Between list pages', 250],
  ['listJitter', 'Give or take (list)', 250],
  ['readWait', 'Wait before reading', 100],
];
const clampMs = (value, fallback) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.max(0, Math.min(60000, n)) : fallback;
};
const option = (text, value) => { const each = document.createElement('option'); each.textContent = text; each.value = value; return each; };
const msShort = (ms) => (ms >= 1000 ? `${Math.round(ms / 100) / 10} s` : `${ms} ms`);

/** Every site known, with when it was last used, its books on the shelf, and an address of it. */
async function knownSites() {
  const sites = new Map();
  const note = (site, { at = 0, book = false, address = '' } = {}) => {
    if (!site || site === '*') return;
    const known = sites.get(site) || { site, at: 0, books: 0, address: '' };
    known.at = Math.max(known.at, at || 0);
    if (book) known.books += 1;
    if (address && !known.address) known.address = address;
    sites.set(site, known);
  };
  for (const [site, kept] of Object.entries(siteDelays)) note(site, { at: kept?.at });
  for (const [site, kept] of Object.entries(siteOptions)) note(site, { at: kept?.at });
  for (const [site, kept] of Object.entries(siteCosts)) note(site, { at: kept?.at });
  for (const map of [browserSites, pictureBookSites, ocrSites, scrambledSites]) for (const site of Object.keys(map)) note(site);
  for (const job of webQueue) note(siteOfJob(job), { address: job.sources?.[0] || job.links?.[0]?.url || '' });
  const books = await store.all('books').catch(() => []);
  for (const book of books) {
    if (book.binnedAt || book.transient || !book.webSources?.length) continue;
    note(siteOfAddress(book.webSources[0]), { book: true, at: book.addedAt || 0, address: book.webSources[0] });
  }
  return [...sites.values()].sort((a, b) => (b.at - a.at) || a.site.localeCompare(b.site));
}

/** What is kept for a site, gone: it starts again from the usual. Its books stay. */
function resetSite(site) {
  delete siteDelays[site];
  delete siteOptions[site];
  delete browserSites[site];
  delete pictureBookSites[site];
  delete ocrSites[site];
  delete scrambledSites[site];
  store.saveSettings({ siteDelays, siteOptions, browserSites, pictureBookSites, ocrSites, scrambledSites }).catch(() => {});
}

/** A site's delays changed in Sites: kept, and into the Website screen's fields if it is the site there. */
function setSiteDelay(site, key, value) {
  if (!site) {
    delayDefaults = { ...delayDefaults, [key]: value };
    store.saveSettings({ webDelay: delayDefaults.gap, webJitter: delayDefaults.jitter, webListDelay: delayDefaults.listGap,
      webListJitter: delayDefaults.listJitter, webReadWait: delayDefaults.readWait }).catch(() => {});
  } else {
    siteDelays[site] = { ...delaysFor(site), [key]: value, at: siteDelays[site]?.at || Date.now() };
    store.saveSettings({ siteDelays }).catch(() => {});
  }
  if (delaysShownFor === site) { setDelayFields(delaysFor(site)); paintSiteDelays(); }
}

function siteCard(known, { usual = false } = {}) {
  const site = usual ? '' : known.site;
  const card = document.createElement('details');
  card.className = `site-card${usual ? ' usual' : ''}`;
  card.dataset.site = usual ? '*' : site;
  const summary = document.createElement('summary');
  const delays = delaysFor(site);
  const facts = [];
  if (!usual) {
    if (known.books) facts.push(`${known.books} book${known.books === 1 ? '' : 's'} on the shelf`);
    if (known.at) facts.push(`last used ${new Date(known.at).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}`);
  }
  facts.push(`${msShort(delays.gap)}${delays.jitter ? ` ± ${msShort(delays.jitter)}` : ''} a chapter`);
  const at = usual ? queueState.perSite : perSiteFor(site);
  facts.push(at === 1 ? 'one book at a time' : `${at} books at once`);
  if (usual ? optionsOf('*').mobileData === true : mobileDataFor(site)) facts.push('mobile data if Wi-Fi drops');
  if (!usual && !siteDelays[site]) facts.push('the usual delays');
  summary.innerHTML = `<b>${escapeText(usual ? 'New sites' : site)}</b><small>${escapeText(usual ? 'What a site not set here starts with' : '')}${usual ? '<br>' : ''}${escapeText(facts.join(' · '))}</small>`;
  card.appendChild(summary);
  const body = document.createElement('div');
  body.className = 'site-body';
  card.appendChild(body);

  // Its delays: as on the Website screen, kept the moment they change.
  for (const [key, label, step] of SITE_FIELDS) {
    const row = document.createElement('label');
    row.className = 'web-rate';
    row.innerHTML = `<span>${escapeText(label)}</span><input type="number" inputmode="numeric" min="0" max="60000" step="${step}"><span>ms</span>`;
    const input = row.querySelector('input');
    input.dataset.field = key;
    input.value = String(delays[key] || 0);
    input.setAttribute('aria-label', `${label} for ${usual ? 'new sites' : site}`);
    input.addEventListener('change', () => {
      const value = clampMs(input.value, delays[key] || 0);
      input.value = String(value);
      setSiteDelay(site, key, value);
    });
    body.appendChild(row);
  }

  // Books at once: the queue's "Per site", or the site's own.
  const atOnce = document.createElement('label');
  atOnce.className = 'web-rate';
  atOnce.innerHTML = '<span>Books at once from this site</span><select></select>';
  const pick = atOnce.querySelector('select');
  pick.dataset.field = 'perSite';
  pick.setAttribute('aria-label', `Books at once from ${usual ? 'one site' : site}`);
  if (!usual) pick.appendChild(option(`As the queue (${queueState.perSite})`, ''));
  for (let n = 1; n <= QUEUE_PER_SITE_MAX; n += 1) pick.appendChild(option(String(n), String(n)));
  pick.value = usual ? String(queueState.perSite) : String(optionsOf(site).perSite || '');
  pick.addEventListener('change', () => {
    const n = Number(pick.value) || null;
    if (usual) {
      if (!n) return;
      queueState.perSite = n;
      saveQueue();
    } else {
      setSiteOption(site, 'perSite', n || undefined);
    }
    stepBackOver();
    pumpQueue();
    paintQueue();
    const now = usual ? queueState.perSite : perSiteFor(site);
    if (now > 1) {
      toast(`Up to ${now} books from ${usual ? 'one site' : site} at once — each at the site's delay, so it is asked ${now} times as often. `
        + 'A site read in the browser (OCR, or "Read in the browser") still opens one page at a time, so its books take turns: no faster.', 8000);
    }
    renderSites({ open: card.dataset.site });
  });
  body.appendChild(atOnce);

  const check = (field, label, hint, on, set) => {
    const row = document.createElement('label');
    row.className = 'web-check';
    row.innerHTML = `<input type="checkbox"><span>${escapeText(label)}<small class="muted">${escapeText(hint)}</small></span>`;
    const box = row.querySelector('input');
    box.dataset.field = field;
    box.checked = on;
    box.addEventListener('change', () => { set(box.checked); renderSites({ open: card.dataset.site }); });
    body.appendChild(row);
  };
  check('mobileData', 'Use mobile data if Wi-Fi drops',
    'Only when Android finds the Wi-Fi has no internet, and only if mobile data is on: the download carries on over it at the same delay, and goes back to Wi-Fi once it has had the internet a minute. Uses your data allowance.',
    usual ? optionsOf('*').mobileData === true : mobileDataFor(site),
    (on) => setSiteOption(usual ? '*' : site, 'mobileData', usual ? (on || undefined) : on));
  if (!usual) {
    check('inBrowser', "Read this site's chapters in the browser",
      'For a site whose text comes out of order or jumbled. Slower.', !!browserSites[site], (on) => {
        if (on) browserSites[site] = true; else delete browserSites[site];
        store.saveSettings({ browserSites }).catch(() => {});
        if (delaysShownFor === site) paintSiteDelays();
      });
    check('pictureBook', 'Picture book: manga, webtoons',
      'Each episode taken as its pictures alone, in order. Slower.', !!pictureBookSites[site], (on) => {
        if (on) pictureBookSites[site] = true; else delete pictureBookSites[site];
        store.saveSettings({ pictureBookSites }).catch(() => {});
        if (delaysShownFor === site) paintSiteDelays();
      });
    const ocr = document.createElement('label');
    ocr.className = 'web-rate';
    ocr.innerHTML = '<span>OCR</span><select></select>';
    const mode = ocr.querySelector('select');
    mode.dataset.field = 'ocr';
    mode.setAttribute('aria-label', `OCR for ${site}`);
    for (const [value, name] of [['', 'Off'], ['auto', 'Auto (garbled text only)'], ['always', 'Always']]) mode.appendChild(option(name, value));
    mode.value = ocrSites[site] || '';
    mode.addEventListener('change', () => {
      if (mode.value) { ocrSites[site] = mode.value; delete scrambledSites[site]; } else delete ocrSites[site];
      store.saveSettings({ ocrSites, scrambledSites }).catch(() => {});
      if (delaysShownFor === site) paintSiteDelays();
      renderSites({ open: card.dataset.site });
    });
    body.appendChild(ocr);
    if (scrambledSites[site] || !ocrSites[site]) {
      check('keepScrambled', 'Keep scrambled text as it comes',
        'For a site that scrambles its text into a font of its own: kept with gaps rather than stopping. Off once OCR is on.', !!scrambledSites[site], (on) => {
          if (on) scrambledSites[site] = true; else delete scrambledSites[site];
          store.saveSettings({ scrambledSites }).catch(() => {});
        });
    }
    const actions = document.createElement('div');
    actions.className = 'site-actions';
    if (known.address) {
      const forget = document.createElement('button');
      forget.className = 'btn ghost';
      forget.textContent = 'Forget its cookies';
      forget.onclick = () => {
        if (webQueue.some((job) => job.status === 'running' && siteOfJob(job) === site)) {
          toast(`A book from ${site} is downloading. Pause it first, then forget the site.`, 5000);
          return;
        }
        if (!web.forgetSite(known.address)) return;
        toast(`Forgot what the app's browser kept of ${site}: its cookies and its pages' storage. Your library is not touched.`, 6000);
      };
      actions.appendChild(forget);
    }
    const reset = document.createElement('button');
    reset.className = 'btn ghost';
    reset.textContent = 'Back to the usual';
    reset.dataset.action = 'reset';
    reset.onclick = () => {
      resetSite(site);
      if (delaysShownFor === site) { setDelayFields(delaysFor(site)); paintSiteDelays(); }
      stepBackOver();
      pumpQueue();
      toast(`${site}: back to the usual settings. Its books are not touched.`, 4000);
      renderSites({ open: card.dataset.site });
    };
    actions.appendChild(reset);
    body.appendChild(actions);
  }
  return card;
}

/** The Sites screen, drawn afresh; the card that was open stays open. */
async function renderSites({ open = null } = {}) {
  const box = el('sites-body');
  if (!box) return;
  const wasOpen = open ?? box.querySelector('details[open]')?.dataset.site ?? null;
  const filterWas = box.querySelector('.sites-filter')?.value || '';
  const sites = await knownSites();
  box.replaceChildren();
  el('sites-eyebrow').textContent = sites.length
    ? `${sites.length} site${sites.length === 1 ? '' : 's'} · each one's delays and settings`
    : 'No site downloaded from yet';
  if (sites.length > 6) {
    const filter = document.createElement('input');
    filter.type = 'search';
    filter.className = 'query sites-filter';
    filter.placeholder = 'Find a site…';
    filter.value = filterWas;
    filter.addEventListener('input', () => {
      const want = filter.value.trim().toLowerCase();
      for (const card of box.querySelectorAll('.site-card:not(.usual)')) card.hidden = !!want && !card.dataset.site.includes(want);
    });
    box.appendChild(filter);
  }
  box.appendChild(siteCard({ site: '*' }, { usual: true }));
  for (const known of sites) box.appendChild(siteCard(known));
  if (!sites.length) {
    const none = document.createElement('p');
    none.className = 'muted web-note';
    none.textContent = 'A site appears here once a book has been downloaded from it, or its delays have been set on the Website screen.';
    box.appendChild(none);
  }
  if (wasOpen) {
    const card = [...box.querySelectorAll('details')].find((each) => each.dataset.site === wasOpen);
    if (card) card.open = true;
  }
  const filter = box.querySelector('.sites-filter');
  if (filter?.value) filter.dispatchEvent(new window.Event('input'));
}

/** The address box given a value by the app (not typed): its site's delays come with it. */
function setWebAddress(text) {
  el('web-address').value = text;
  applySiteDelays();
}

function webDelay() {
  const value = Math.round(Number(el('web-delay')?.value));
  return Number.isFinite(value) ? Math.max(0, Math.min(60000, value)) : 250;
}

/**
 * The link cleared for a fresh start: a search still running stopped, every
 * try the app made at it let go (web.forgetAddress), and the screen emptied
 * as Clear does -- the address with it.
 */
function resetWebLink() {
  const addresses = web.addressesIn(el('web-address').value);
  webSearch += 1;   // a search under way: its answers are no longer wanted
  holdSearch(false);
  el('web-find').textContent = 'Find links';
  web.forgetAddress(addresses);
  clearWeb();
  paintMore();
  const host = (() => { try { return new URL(addresses[0]).host; } catch { return ''; } })();
  toast(host ? `Cleared. ${host} is read afresh when the link is given again.` : 'Cleared.', 4000, { topic: 'other' });
  el('web-address').focus();
}

/*
 * A queued book's chapters, opened on the Website screen to change and left
 * without Queue: everything begun for it let go -- its chapters, its title
 * and address, a Find links still reading its site. Kept, the next book
 * added from Build's index opened on the last one's chapters, with its list
 * still being read. The queued book itself is as it was.
 */
function dropWebEdit() {
  if (!webState.editing) return false;
  const addresses = web.addressesIn(el('web-address').value);
  webSearch += 1;   // a search under way for it: its answers are no longer wanted
  holdSearch(false);
  el('web-find').textContent = 'Find links';
  web.forgetAddress(addresses);
  clearWeb();
  paintMore();
  return true;
}

function clearWeb() {
  webState.editing = null;
  Object.assign(webState, {
    links: [], title: '', author: '', cover: '', coverData: '', folder: null, sources: [], reversed: false, titleTouched: false, authorTouched: false, leftover: null, pickListed: null,
    manualOrder: false, carryOn: null, searches: 0, updating: null,
  });
  const resume = el('web-resume');
  if (resume) { resume.hidden = true; resume.replaceChildren(); }
  el('web-list').replaceChildren();
  setWebAddress('');
  el('web-filter').value = '';
  el('web-title').value = '';
  el('web-author').value = '';
  webNote(webIntro || '');
  renderWeb();
}

function wireWeb() {
  el('web-find').onclick = findWebLinks;
  el('web-reset').onclick = resetWebLink;
  el('web-more').onclick = searchMore;
  el('web-open').onclick = openSiteToPass;
  el('web-sites').onclick = () => show('sites');
  el('web-forget').onclick = () => {
    const address = web.addressesIn(el('web-address').value)[0];
    if (!address) return;
    // Not under a download of the site's own: what it is using would go from under it.
    const site = siteOfAddress(address);
    if (webQueue.some((job) => job.status === 'running' && siteOfJob(job) === site)) {
      toast(`A book from ${new URL(address).host} is downloading. Pause it first, then forget the site.`, 5000);
      return;
    }
    if (!web.forgetSite(address)) return;
    toast(`Forgot what the app's browser kept of ${new URL(address).host}: its cookies and its pages' storage. `
      + 'A check it puts up will need passing again, and a sign-in signing in again. Your library is not touched.', 7000);
  };
  el('web-address').addEventListener('input', paintMore);
  el('web-address').addEventListener('input', applySiteDelays);
  el('web-picture-book').addEventListener('change', () => {
    const site = delaysShownFor;
    if (!site) return;
    if (el('web-picture-book').checked) pictureBookSites[site] = true;
    else delete pictureBookSites[site];
    store.saveSettings({ pictureBookSites }).catch(() => {});
    // Its pictures are the book: downloaded, whatever Pictures says for other sites.
    toast(el('web-picture-book').checked
      ? `${site}: a picture book — each episode its pictures alone, scrolled through in the browser.`
      : `${site}: chapters read as text again.`, 5000);
  });
  el('web-in-browser').addEventListener('change', () => {
    const site = delaysShownFor;
    if (!site) return;
    if (el('web-in-browser').checked) browserSites[site] = true;
    else delete browserSites[site];
    store.saveSettings({ browserSites }).catch(() => {});
    toast(el('web-in-browser').checked ? `${site}: chapters read in the browser, from now on.` : `${site}: chapters read as sent again.`);
  });
  el('web-ocr').onclick = () => {
    const site = delaysShownFor;
    if (!site) return;
    const mode = OCR_MODES[(OCR_MODES.indexOf(ocrSites[site] || null) + 1) % OCR_MODES.length];
    if (mode) ocrSites[site] = mode;
    else delete ocrSites[site];
    // Read by OCR now: its scrambled text no longer kept as it comes.
    if (mode && scrambledSites[site]) delete scrambledSites[site];
    store.saveSettings({ ocrSites, scrambledSites }).catch(() => {});
    paintOcr();
    toast(mode === 'always' ? `${site}: every chapter read by OCR, from the page as it shows — slower, text only.`
      : mode === 'auto' ? `${site}: a chapter whose text comes out garbled is read by OCR instead. Its chapters are read in the browser.`
        : `${site}: chapters read as sent again, no OCR.`, 5000);
  };
  el('web-ocr-two').addEventListener('change', () => {
    ocrTwo = el('web-ocr-two').checked;
    store.saveSettings({ ocrTwo }).catch(() => {});
    toast(ocrTwo ? 'OCR reads two screens at once on this device: faster, working the phone harder.'
      : 'OCR reads a screen at a time on this device: slower, easier on it.', 4000);
  });
  el('web-queue').onclick = queueWeb;
  // Pick in the browser: only where the app can show a site; remembered.
  if (web.canPickSite()) el('web-pick-row').hidden = false;
  el('web-pick').addEventListener('change', () => {
    store.saveSettings({ webPick: el('web-pick').checked });
    if (el('web-pick').checked && el('web-direct').checked) el('web-direct').checked = false;
  });
  // Remembered: a site that wants a slower pace wants it every time.
  store.settings().then((settings) => {
    if (Number.isFinite(settings.webDelay)) el('web-delay').value = String(settings.webDelay);
    if (Number.isFinite(settings.webJitter)) el('web-jitter').value = String(settings.webJitter);
    if (Number.isFinite(settings.webReadWait)) el('web-read-wait').value = String(settings.webReadWait);
    if (settings.siteDelays && typeof settings.siteDelays === 'object') siteDelays = { ...settings.siteDelays, ...siteDelays };
    if (settings.siteOptions && typeof settings.siteOptions === 'object') siteOptions = { ...settings.siteOptions, ...siteOptions };
    if (settings.browserSites && typeof settings.browserSites === 'object') browserSites = { ...settings.browserSites, ...browserSites };
    if (settings.pictureBookSites && typeof settings.pictureBookSites === 'object') pictureBookSites = { ...settings.pictureBookSites, ...pictureBookSites };
    if (settings.scrambledSites && typeof settings.scrambledSites === 'object') scrambledSites = { ...settings.scrambledSites, ...scrambledSites };
    if (settings.ocrSites && typeof settings.ocrSites === 'object') {
      ocrSites = Object.fromEntries(Object.entries({ ...settings.ocrSites, ...ocrSites }).filter(([, mode]) => OCR_MODES.includes(mode) && mode));
    }
    if (typeof settings.webPictures === 'boolean') webState.pictures = settings.webPictures;
    ocrTwo = settings.ocrTwo !== false;
    paintOcr();
    if (el('web-pick')) el('web-pick').checked = settings.webPick === true;
    loadQueue(settings);
    /* Each saved book number its book's, or let go of -- once the queue is
     * read, never before: saved before, it would be saved empty. A download
     * starting meanwhile checks its own (runJob, jobOwns). */
    checkSavedBooks().catch((error) => console.warn('saved books', error));
    if (Number.isFinite(settings.webListDelay)) el('web-list-delay').value = String(settings.webListDelay);
    if (Number.isFinite(settings.webListJitter)) el('web-list-jitter').value = String(settings.webListJitter);
    // What the fields hold now, with no site, are the usual delays.
    delayDefaults = delayFields();
    delaysShownFor = '';
    applySiteDelays();
    paintWebRange();
    paintWebListRange();
    renderWeb();
  }).catch(() => {});
  el('web-delay').addEventListener('change', () => {
    const value = webDelay();
    el('web-delay').value = String(value);
    keepDelays();
    paintWebRange();
  });
  el('web-delay').addEventListener('input', paintWebRange);
  el('web-jitter').addEventListener('change', () => {
    const value = webJitter();
    el('web-jitter').value = String(value);
    keepDelays();
    paintWebRange();
  });
  el('web-jitter').addEventListener('input', paintWebRange);
  el('web-read-wait').addEventListener('change', () => {
    el('web-read-wait').value = String(webReadWait());
    keepDelays();
    paintWebRange();
  });
  el('web-read-wait').addEventListener('input', paintWebRange);
  el('web-list-delay').addEventListener('change', () => {
    const value = webListDelay();
    el('web-list-delay').value = String(value);
    keepDelays();
    paintWebListRange();
  });
  el('web-list-delay').addEventListener('input', paintWebListRange);
  el('web-list-jitter').addEventListener('change', () => {
    const value = webListJitter();
    el('web-list-jitter').value = String(value);
    keepDelays();
    paintWebListRange();
  });
  el('web-list-jitter').addEventListener('input', paintWebListRange);
  el('web-clear').onclick = clearWeb;
  el('web-paste').onclick = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) { setWebAddress(text.trim()); return; }
    } catch {
      // Not allowed here: the box takes a paste the ordinary way.
    }
    el('web-address').focus();
    toast('Hold in the box and choose Paste');
  };
  el('web-address').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); findWebLinks(); }
  });
  el('web-title').addEventListener('input', () => {
    webState.titleTouched = true;
    renderWeb();
  });
  // What is typed is the author: queued with the book, into Build, into its metadata.
  el('web-author').addEventListener('input', () => {
    webState.authorTouched = true;
    webState.author = el('web-author').value.trim();
  });
  el('web-filter').addEventListener('input', filterWebList);
  el('web-cover-site').onclick = () => {
    webState.coverData = '';
    paintWebCover();
  };
  el('web-cover-pick').onclick = () => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = blobs.COVER_ACCEPT;
    picker.onchange = async () => {
      const file = picker.files?.[0];
      if (!file) return;
      try {
        webState.coverData = await dataUrlOf(await blobs.normaliseCover(file));
        paintWebCover();
      } catch (error) {
        toast(error.message, 6000);
      }
    };
    picker.click();
  };

  el('web-likely').onclick = () => {
    for (const link of webState.links) link.picked = link.likely;
    repaintWebRows();
  };
  el('web-all').onclick = () => { for (const link of shownWebLinks()) link.picked = true; repaintWebRows(); };
  el('web-none').onclick = () => { for (const link of shownWebLinks()) link.picked = false; repaintWebRows(); };
  el('web-menus').onclick = () => {
    for (const link of webState.links) if (link.chrome || link.kind === 'asset') link.picked = false;
    repaintWebRows();
  };
  el('web-reverse').onclick = () => {
    webState.links.reverse();
    webState.reversed = !webState.reversed;
    webState.manualOrder = true;
    drawWebList();
  };
  /* Remembered, for every site: on many sites every picture on a chapter
   * page is an advert, and downloading them is the larger part of the
   * book -- hundreds of megabytes of them, for a book of text. */
  el('web-pictures').onclick = () => {
    webState.pictures = !webState.pictures;
    store.saveSettings({ webPictures: webState.pictures }).catch(() => {});
    renderWeb();
    toast(webState.pictures
      ? 'Pictures on — the pictures on each page are downloaded too'
      : 'Pictures off — text only, from every site, until you turn them on again');
  };

  /* A tap ticks one; a hold and a drag ticks a run.
   *
   * Hold a link until it changes, then drag up or down: every link the
   * finger passes over is set the way the first one went, and dragging back
   * puts them as they were. A contents page of five hundred chapters with
   * the menus above and "other novels" below is two drags, not five hundred
   * taps. Near the top or bottom of the screen the list scrolls on by
   * itself. */
  const list = el('web-list');
  const scroller = el('web-body');
  const rowAt = (target) => target?.closest?.('.web-link');
  let holdTimer = null;
  let heldAt = 0;
  let startX = 0;
  let startY = 0;
  let paint = null;   // { value, rows, from, was: Map(at -> picked), x, y }
  let creep = null;

  const paintTo = (row) => {
    const to = paint.rows.indexOf(row);
    if (to < 0) return;
    const [low, high] = paint.from < to ? [paint.from, to] : [to, paint.from];
    paint.rows.forEach((each, pos) => {
      const at = Number(each.dataset.at);
      const want = pos >= low && pos <= high ? paint.value : paint.was.get(at);
      if (webState.links[at].picked !== want) {
        webState.links[at].picked = want;
        paintWebRow(each, webState.links[at]);
      }
    });
    paintWebCount();
  };
  const rowUnder = () => {
    const hit = document.elementFromPoint(paint.x, paint.y);
    return rowAt(hit) && list.contains(rowAt(hit)) ? rowAt(hit) : null;
  };
  const stopCreep = () => { if (creep) cancelAnimationFrame(creep); creep = null; };
  const creepOn = () => {
    creep = null;
    if (!paint) return;
    const box = scroller.getBoundingClientRect();
    const edge = 72;
    let by = 0;
    if (paint.y < box.top + edge) by = -Math.ceil((box.top + edge - paint.y) / 6);
    else if (paint.y > box.bottom - edge) by = Math.ceil((paint.y - (box.bottom - edge)) / 6);
    if (by) {
      scroller.scrollTop += by;
      const row = rowUnder();
      if (row) paintTo(row);
      creep = requestAnimationFrame(creepOn);
    }
  };
  const endPaint = () => {
    stopCreep();
    if (!paint) return;
    list.classList.remove('painting');
    paint = null;
    heldAt = Date.now();
  };

  list.addEventListener('touchstart', (e) => {
    const row = rowAt(e.target);
    if (!row || e.touches.length !== 1) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTimer = null;
      const rows = [...list.children].filter((each) => !each.hidden);
      const at = Number(row.dataset.at);
      paint = {
        value: !webState.links[at].picked,
        rows,
        from: rows.indexOf(row),
        was: new Map(rows.map((each) => [Number(each.dataset.at), !!webState.links[Number(each.dataset.at)].picked])),
        x: startX,
        y: startY,
      };
      list.classList.add('painting');
      paintTo(row);
    }, 380);
  }, { passive: true });

  // Not passive: once a drag is ticking links, it must not also scroll.
  list.addEventListener('touchmove', (e) => {
    const touch = e.touches[0];
    if (holdTimer && (Math.abs(touch.clientX - startX) > 10 || Math.abs(touch.clientY - startY) > 10)) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (!paint) return;
    if (e.cancelable) e.preventDefault();
    paint.x = touch.clientX;
    paint.y = touch.clientY;
    const row = rowUnder();
    if (row) paintTo(row);
    if (!creep) creep = requestAnimationFrame(creepOn);
  }, { passive: false });

  const lift = (e) => {
    clearTimeout(holdTimer);
    holdTimer = null;
    const painted = !!paint;
    endPaint();
    // The lift that ends a drag is not also a tap on the row under it.
    if (painted && e.cancelable) e.preventDefault();
  };
  list.addEventListener('touchend', lift);
  list.addEventListener('touchcancel', lift);
  // The system's own long press -- a menu, a text selection -- is this one's.
  list.addEventListener('contextmenu', (e) => { if (rowAt(e.target)) e.preventDefault(); });

  list.addEventListener('click', (e) => {
    const row = rowAt(e.target);
    if (!row) return;
    // The lift that ended a drag is already swallowed; this is only for a
    // browser that sends the click anyway.
    if (Date.now() - heldAt < 300) return;
    const link = webState.links[Number(row.dataset.at)];
    link.picked = !link.picked;
    paintWebRow(row, link);
    paintWebCount();
  });

  // Reached from Build, and only from there: what is chosen becomes a part.
  el('build-web').onclick = () => { dropWebEdit(); webState.intent = null; show('web'); paintWebCount(); };
  // The book minimised, to the index of every novel; and back into it from its card.
  el('build-minimise').onclick = () => {
    if (editingJob) editingJob = null;
    else buildIndex = true;
    renderWorkshop();
  };
  wireJobEdit();
  el('build-index-current').onclick = () => { buildIndex = false; renderWorkshop(); };
  // Another novel, to queue: the Website screen with Queue as its main button.
  el('build-index-add').onclick = () => { dropWebEdit(); webState.intent = 'queue'; show('web'); paintWebCount(); };
  el('build-from-shelf').onclick = () => { pickNext = true; show('library'); };
}

/* ── global wiring ────────────────────────────────────────────────────── */

/* The three tab screens sit in a row you can swipe between, in the order the
 * bar shows them. The reader is deliberately not in this set: a horizontal
 * swipe there already means turn the page. */
const TABS = ['library', 'folders', 'workshop', 'bin', 'sort', 'stats', 'settings'];

/** Whether a sideways drag starting here is the element's own: text being
 *  edited or scrolled through, or a row with more in it sideways. */
function swipesItself(target) {
  for (let node = target; node && node.nodeType === 1 && node.id !== 'screens'; node = node.parentElement) {
    if (node.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return true;
    if (node.scrollWidth > node.clientWidth + 1) {
      const overflow = getComputedStyle(node).overflowX;
      if (overflow === 'auto' || overflow === 'scroll') return true;
    }
  }
  return false;
}

function wireSwipeBetweenTabs() {
  let startX = 0, startY = 0, startAt = 0, tracking = false;

  document.getElementById('screens').addEventListener('touchstart', (e) => {
    // A touchstart with no touch list is not a swipe. It should not be
    // possible, and it threw here rather than being ignored -- one stray
    // event of the wrong shape and the whole gesture layer stops working for
    // the rest of the session.
    if (!TABS.includes(current) || e.touches?.length !== 1) { tracking = false; return; }
    // A drag that belongs to what it starts on: along a long title in a
    // text box (to see the rest of it), or along a row that scrolls
    // sideways of its own accord.
    if (swipesItself(e.target)) { tracking = false; return; }
    tracking = true;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    startAt = Date.now();
  }, { passive: true });

  document.getElementById('screens').addEventListener('touchend', (e) => {
    if (!tracking) return;
    tracking = false;
    const went = e.changedTouches?.[0];
    if (!went) return;
    const dx = went.clientX - startX;
    const dy = went.clientY - startY;

    // Strict on purpose, and stricter than it was: a shelf is a tall scrolling
    // grid, and a flick down with any lean to it was changing screens.
    //   - long: 110px, not 70
    //   - almost flat: under 45px of vertical drift in absolute terms, as well
    //     as a 3:1 ratio, so a fast diagonal cannot pass on ratio alone
    //   - quick: still under half a second
    if (Date.now() - startAt > 450) return;
    if (Math.abs(dx) < 110) return;
    if (Math.abs(dy) > 45 || Math.abs(dx) < Math.abs(dy) * 3) return;

    const index = TABS.indexOf(current);
    const next = TABS[index + (dx < 0 ? 1 : -1)];
    // The ends do not wrap. Wrapping from the last screen back to the first
    // makes it impossible to tell where you are by swiping.
    if (next) show(next, { replace: true });
  }, { passive: true });
}

/* Shelf, tapped twice: back to the top of it.
 *
 * A long shelf is a long way down, and the tab that leads to it is the
 * obvious thing to press to get back -- as it is in most apps. A second tap
 * soon after the first goes to the shelf and up to its first row. */
let shelfTapAt = 0;
function shelfTapped() {
  const now = Date.now();
  if (now - shelfTapAt > 400) { shelfTapAt = now; return; }
  shelfTapAt = 0;
  const scroller = el('shelf-scroll');
  if (!scroller) return;
  const reduce = matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
  else scroller.scrollTop = 0;
}

function wireChrome() {
  document.addEventListener('click', (event) => {
    /* A named screen, and only a named screen.
     *
     * An empty data-go used to reach here and navigate to nothing, which
     * switched the current screen off and left the app blank. The selector
     * excludes it and the guard below covers anything else that ever carries
     * the attribute without a value -- a blank page is the worst failure this
     * app has, and it should not be one typo away. */
    const go = event.target.closest('[data-go]:not([data-go=""])');
    if (go) {
      const name = go.dataset.go;
      if (name && screenNode(name)) {
        show(name, { replace: TABS.includes(name) });
        if (name === 'library' && go.closest('#tabbar')) shelfTapped();
      }
      return;
    }
    if (event.target.closest('[data-back]')) { back(); return; }
    if (event.target.closest('[data-import]')) { pickFiles(); }
  });

  el('file-input').addEventListener('change', async (event) => {
    const input = event.target;
    const files = [...input.files];
    /* Cleared after the import, not before it.
     *
     * Clearing the input is what lets the same file be picked twice in a row,
     * and it also drops the input's own hold on what was picked. The File
     * objects are supposed to outlive that, and in a WebView reading one
     * afterwards is exactly the kind of thing that comes back refused -- so
     * the hold is kept until there is nothing left to read. */
    try {
      await handleFiles(files);
    } finally {
      input.value = '';
    }
  });

  el('density-btn').onclick = async () => {
    const settings = await store.settings();
    const next = settings.columns >= 4 ? 2 : settings.columns + 1;
    await store.saveSettings({ columns: next });
    refreshShelf();
  };

  el('translate-pill').onclick = () => show('language');

  el('sort-apply').onclick = async () => { await screens.applySort(); back(); refreshShelf(); };
  el('sort-save').onclick = async () => {
    const name = await screens.saveAsView();
    if (name) toast(`Saved “${name}”`);
  };

  el('layout-reset').onclick = async () => {
    if (!reader.state.book) return;
    const layout = await store.resetLayout(reader.state.book.id);
    reader.applyLayout(layout);
    reader.repaginate();
    screens.openLayout(reader.state.book.id);
    toast('Back to the app default');
  };
  el('layout-default').onclick = async () => {
    if (!reader.state.book) return;
    // Set as the default for every book without its own override.
    const layout = await store.layoutFor(reader.state.book.id);
    await store.put('layout', { bookId: 0, value: layout });
    toast('Saved as the app default');
  };

  el('toc-rebuild').onclick = () => {
    // Re-derives page numbers, which is what changes after a layout override.
    reader.repaginate();
    screens.openToc(goToChapter);
    toast('Index rebuilt');
  };

  panels.onThemeChange(() => { if (reader.state.book) reader.repaginate(); });
}

/* ── the shell's two hooks ────────────────────────────────────────────── */

/**
 * A name the importer can work out a format from.
 *
 * Some providers hand over a name with no extension at all. The first bytes
 * say what the file is well enough to get it as far as the parser, which will
 * give a proper reason if it turns out to be something else. Only those bytes
 * are read, not the file.
 */
/* ── writing files out ────────────────────────────────────────────────────
 *
 * A file is sent to the native side a few megabytes at a time.
 *
 * Handing it over in one piece means holding the whole thing three times over
 * -- the bytes, the base64, and what Java decodes back out -- which is what
 * killed the app when files came the other way. A book can be hundreds of
 * megabytes, so it goes in pieces.
 */

const EXPORT_CHUNK = 3 * 1024 * 1024;

/** Bytes to base64, in pieces: String.fromCharCode on a whole chunk at once
 *  overflows the argument list. */
/**
 * A piece of a file written out, to the native side: as bytes through the
 * pipe (MythosPipe, where the WebView has it -- nothing turned to text, a
 * third less carried), else as base64 through appendExport. Each piece is
 * waited on until it is written, so nothing piles up in memory. Resolves
 * true once written; false if it could not be.
 */
const pipe = (() => {
  const waiting = [];
  let wired = false;
  let broken = false;
  const port = () => (broken ? null : window.MythosPipe || null);
  const wire = (p) => {
    if (wired) return;
    wired = true;
    p.addEventListener('message', (event) => { waiting.shift()?.(event.data === 'ok'); });
  };
  return {
    get open() { return !!port(); },
    async send(handle, piece) {
      const p = port();
      if (!p) return false;
      wire(p);
      // Its own buffer, exactly its bytes: posted, it is copied across, and the piece can be filled again.
      const bytes = piece.byteOffset === 0 && piece.byteLength === piece.buffer.byteLength ? piece.buffer : piece.slice().buffer;
      const written = new Promise((resolve) => {
        /* An answer that never comes: this file failed (not finished as base64,
         * which could put a piece in twice), and base64 for the files after. */
        const timer = setTimeout(() => { broken = true; resolve(false); }, 30000);
        waiting.push((ok) => { clearTimeout(timer); resolve(ok); });
      });
      p.postMessage(`to:${handle}`);
      p.postMessage(bytes);
      return written;
    },
  };
})();

/** A piece of the file (bytes), by the pipe if there is one, else as base64 text. */
async function sendPiece(bridge, handle, bytes) {
  if (pipe.open) return pipe.send(handle, bytes);
  return bridge.appendExport(handle, await blobBase64(new Blob([bytes])));
}

/**
 * A piece of a file as base64, for the bridge -- by FileReader, in the
 * browser's own code. Built in script (a character at a time, then btoa)
 * it was megabytes of strings made and thrown away for every piece sent:
 * a large part of what an export spent, and of the heat.
 */
function blobBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('That piece could not be read'));
    reader.readAsDataURL(blob);
  });
}

async function writeOut(blob, name, mimeType, { share = false, toPictures = false, onProgress } = {}) {
  const startedReading = inBook;
  const bridge = window.GrimoireNative;
  if (!bridge?.beginExport) {
    // In an ordinary browser there is no native side; fall back to the
    // download the browser already knows how to do.
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return true;
  }

  const handle = bridge.beginExport(name);
  if (!handle) throw new Error('There was nowhere to write the file');

  for (let at = 0; at < blob.size; at += EXPORT_CHUNK) {
    const piece = new Uint8Array(await blobs.readArrayBuffer(blob.slice(at, Math.min(at + EXPORT_CHUNK, blob.size))));
    if (!(await sendPiece(bridge, handle, piece))) {
      throw new Error('The file could not be written');
    }
    onProgress?.(Math.min(1, (at + EXPORT_CHUNK) / blob.size));
    // Yields, so the progress bar paints and the app answers taps.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  // Android's save screen, not over a page being read.
  await untilNotReading(startedReading);
  // Straight into the phone's pictures, where the gallery shows it. A shell
  // from before this existed asks where to put it instead.
  if (toPictures && bridge.saveToPictures) bridge.saveToPictures(handle, mimeType);
  else bridge.finishExport(handle, mimeType, share);
  return true;
}

/**
 * What to do with a picture that was held down.
 *
 * Saving into Pictures is the one most people want, so it comes first and
 * needs no more choosing; "Save as" is for putting it somewhere particular,
 * and Share hands the picture itself to another app.
 */
async function offerPicture(blob, { title = '', href = '' } = {}) {
  if (!blob) return toast('That picture has not loaded yet');
  const type = await pictureType(blob, href);
  const name = pictureName(title, href, type);
  const typed = blob.type === type ? blob : blob.slice(0, blob.size, type);

  const sheet = el('picture-sheet');
  const urls = blobs.pool();
  const url = urls.url(typed);
  el('picture-preview').innerHTML = url ? `<img src="${url}" alt="">` : '';
  const size = blob.size >= 1048576
    ? `${(blob.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(blob.size / 1024))} KB`;
  el('picture-name').textContent = `${name} · ${size}`;

  const list = el('picture-list');
  list.innerHTML = '';
  const native = !!window.GrimoireNative?.beginExport;
  const close = () => { sheet.hidden = true; el('picture-preview').innerHTML = ''; urls.release(); };
  const choice = (text, note, how) => {
    const button = document.createElement('button');
    button.innerHTML = `<span>${escapeText(text)}</span><span>${escapeText(note)}</span>`;
    button.onclick = async () => {
      close();
      try {
        await writeOut(typed, name, type, how);
        if (!native) toast(`Downloaded ${name}`, 4000);
      } catch (error) {
        toast(error.message || 'That picture could not be saved', 6000, { kind: 'failed' });
      }
    };
    list.appendChild(button);
  };

  if (native) {
    choice('Save to Pictures', 'Into Pictures/Mythos, where the gallery finds it', { toPictures: true });
    choice('Save as…', 'Choose the folder and name', {});
    choice('Share', 'Send the picture to another app', { share: true });
  } else {
    choice('Download', 'Save the picture', {});
  }
  el('picture-cancel').onclick = close;
  sheet.hidden = false;
}

/* Once: books built since placeholders were first put in (13 November 2026),
 * while a chapter could still be taken for the afterword and sent to the end
 * -- each such chapter put back in its placeholder's place. Websites' books
 * only, and in the background: the shelf is not kept waiting for it. Queued
 * books' lists are settled the same way as each starts (runJob). */
const PLACEHOLDERS_SINCE = Date.UTC(2026, 10, 12, 12);
async function settleMisplacedOnce(settings) {
  if (settings.misplacedSettled) return;
  let put = 0;
  for (const book of await store.all('books')) {
    if (!book.webSources?.length || (book.addedAt || 0) < PLACEHOLDERS_SINCE) continue;
    put += await build.settleMisplaced(book.id).catch(() => 0);
  }
  await store.saveSettings({ misplacedSettled: true });
  if (put) {
    whenNotReading(() => toast(`${put} chapter${put === 1 ? '' : 's'} sent to the end of a book put back in ${put === 1 ? 'its' : 'their'} place.`, 6000));
    shelfChanged();
  }
}

/* A file picker made for the moment -- most of them are: a cover, a font, files
 * for Build -- is put in the page and held there until what is chosen comes
 * back (or the choosing is given up), then taken out. Left loose, it could be
 * swept away while the system's file picker was open -- most of all with
 * downloads running, the app busy and short of memory -- and what was chosen
 * then had nowhere to go: Add files did nothing. Every picker, in one place. */
const heldPickers = new Set();
const InputType = globalThis.HTMLInputElement || globalThis.window?.HTMLInputElement;
const pressFile = InputType?.prototype.click;
if (InputType) InputType.prototype.click = function click() {
  if (this.type === 'file' && !this.isConnected) {
    this.hidden = true;
    document.body.appendChild(this);
    heldPickers.add(this);
    const done = () => setTimeout(() => { heldPickers.delete(this); this.remove(); }, 0);
    this.addEventListener('change', done, { once: true });
    this.addEventListener('cancel', done, { once: true });
  }
  return pressFile.call(this);
};

/* A back while typing is the keyboard's, not the screen's. The keyboard takes
 * a back to close itself before it reaches the page; one that slips past it --
 * Samsung's clipboard, as its items are deleted, hides the keyboard for a
 * moment -- reached the page and left the screen being typed in. So with a
 * field being typed in, a back while the keyboard shows, or within a moment
 * of its last showing, is let go: the typing, and the clipboard, stay as they
 * were. A back after the keyboard has been closed goes on as ever. */
const TYPING_BACK_MS = 1200;
/** A field words are typed into (not a checkbox, slider or button). */
function typingField(field) {
  return !!field && (field.isContentEditable || field.tagName === 'TEXTAREA'
    || (field.tagName === 'INPUT' && !/^(checkbox|radio|range|button|submit|reset|color|file|image)$/i.test(field.type || '')));
}
function backWhileTyping() {
  if (!typingField(document.activeElement)) return false;
  return !!window.GrimoireIme || Date.now() - (window.GrimoireImeAt || 0) < TYPING_BACK_MS;
}

window.Grimoire = {
  /** Called from Java once a file has been written where it was asked for. */
  exportSaved(name) { toast(`Saved ${name}`, 5000); },
  /** Called from Java once a picture is in the phone's Pictures folder. */
  pictureSaved(name) { toast(`Saved to Pictures/Mythos — ${name}`, 5000, { kind: 'done' }); },

  /* Something the shell needs to say, said once the page can say it.
   *
   * Used when the render process has died and the view has been rebuilt: the
   * app comes back on the shelf, and without a word about it that reads as
   * the app having thrown away whatever was being read. */
  notice(message) { toast(message, 8000); },
  exportFailed(reason) { toast(reason || 'That file could not be saved', 6000); },
  /** An automatic backup written (its name), or why not. */
  backupWritten(ok, message) { autoBackups.written(!!ok, message); },
  /** The folder for automatic backups, chosen: its name, or null if none was. */
  backupFolderChosen(name) { autoBackups.folderChosen(name); },
  /** An export of several zips: its folder chosen (or not), and each zip saved into it. */
  exportSetFolderChosen(name) { exportFolder.chosen(name); },
  exportPartSaved(reply, ok, why) { exportFolder.saved(reply, ok, why); },
  /** An export in parts, saved into the folder chosen: how many of them, and the first that would not go. */
  exportSetSaved(saved, of, failed) {
    toast(saved === of
      ? `Saved ${saved} zips into the folder`
      : `Saved ${saved} of ${of} zips — ${failed || 'one'} could not be written`, 7000, { kind: saved === of ? 'done' : 'failed' });
  },


  /** Called from Java to settle an async bridge call. Not a reader API. */
  settle: translate.settle,
  settleFile,
  /** Called from Java when a page asked for has been downloaded. */
  settleWeb: web.settleWeb,
  /** Called from Java with Android's answer to "may Grimoire notify?". */
  notifyAnswer: (allowed) => answerNotify(allowed),
  /** Called from Java when a picture has been read for its text. */
  settleOcr: ocr.settleOcr,

  /** Return true to swallow the back gesture. */
  onBack() {
    if (backWhileTyping()) return true;
    if (progress.close()) return true;
    if (frames.closeFrameEditor()) return true;
    // Above everything else, so it is the first thing back leaves.
    if (!el('redact').hidden) {
      if (!el('redact-leave').hidden) el('redact-leave').hidden = true;
      else if (!el('redact-text').hidden) finishText();
      else leaveRedact();
      return true;
    }
    if (!el('redact-pick').hidden) { closeRedactPick(); return true; }
    if (!el('remove-look').hidden) { closeRemoveLook(); return true; }
    if (!el('remove-confirm').hidden) { el('remove-confirm').hidden = true; return true; }
    if (!el('edit-sheet').hidden) { el('edit-cancel').click(); return true; }
    if (closeCopyMenu()) return true;
    // Picking for Build is a mode, and back leaves it -- to the build.
    if (buildPicks) { endPicking(); show('workshop'); return true; }
    if (closeGlossary()) return true;
    if (closeJsonEdits()) return true;
    if (closeCoverPick()) return true;
    if (tags.closeTagPicker()) return true;
    if (!el('ocr-sheet').hidden) { closeOcr(); return true; }
    if (!el('notices-sheet').hidden) { el('notices-sheet').hidden = true; return true; }
    if (!el('check-sheet').hidden) { el('check-sheet').hidden = true; return true; }
    if (!el('syosetu-sheet').hidden) { el('syosetu-skip').click(); return true; }
    if (!el('picture-sheet').hidden) { el('picture-sheet').hidden = true; return true; }
    if (!el('folder-actions').hidden) { el('folder-actions').hidden = true; return true; }
    if (!el('export-sheet').hidden) { el('export-sheet').hidden = true; return true; }
    if (!el('export-many-sheet').hidden) { el('export-many-sheet').hidden = true; return true; }
    if (!el('merge-sheet').hidden) { el('merge-sheet').hidden = true; return true; }
    if (!el('bundle-sheet').hidden) { el('bundle-sheet').hidden = true; return true; }
    if (!el('confirm-bar').hidden) { el('confirm-bar').hidden = true; resetConfirm(); return true; }
    // Selection is a mode, and back should leave a mode before leaving a
    // screen -- otherwise deselecting means backing out of the library.
    if (clearSelection()) return true;
    if (document.querySelector('.viewer')) {
      document.querySelector('.viewer').remove();
      return true;
    }
    return back();
  },

  /** A book tapped in a file manager or sent from a share sheet. */
  /**
   * A file handed over from elsewhere on the phone.
   *
   * Read, not collected. It is opened straight away and never appears on the
   * shelf; closing the reader forgets it. "Keep in library" is there for when
   * it turns out to be worth keeping, which is the right way round -- opening
   * something to look at it should not quietly add it to a library.
   */
  /** The staging step could not even copy the file. */
  handoffFailed(reason) {
    toast(reason || 'That file could not be read', 8000);
  },

  /**
   * A file handed over from elsewhere on the phone.
   *
   * It arrives as a URL rather than as its bytes. Passing it through the
   * JavaScript bridge as base64 meant holding the whole thing three times
   * over — the bytes, the string built from them, and the array decoded back
   * out of it — which is why anything of a normal size for this library was
   * refused, and why it killed the app before that.
   *
   * Read, not collected: it is opened straight away and never joins the
   * shelf. "Keep in library" is there for when it turns out to be worth
   * keeping, which is the right way round.
   */
  async openExternalBook(url, name) {
    toast('Opening…', 2000);

    let file;
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`the file could not be fetched (${response.status})`);
      const blob = await response.blob();
      file = new File([blob], await nameWithFormat(name || 'book', blob));
    } catch (error) {
      return toast(error.message || 'That file could not be read', 8000);
    }

    const results = await handleFiles([file], { transient: true });
    // The copy has served its purpose either way.
    window.GrimoireNative?.clearHandoff?.();

    // Already on the shelf: that copy is the one to open.
    if (!results?.added && results?.existing?.length) {
      const kept = await store.get('books', results.existing[0]);
      if (kept && !kept.inVault) return openBook(kept);
    }

    if (!results?.added) {
      // Never silent: this is the point at which the app had simply done
      // nothing, with no way to tell whether it had even received the file.
      const why = results?.failed?.[0]?.reason;
      return toast(why ? `${name}: ${why}` : `${name} could not be opened`, 8000);
    }

    const passing = (await store.all('books'))
      .filter((b) => b.transient)
      .sort((a, b) => b.addedAt - a.addedAt)[0];
    if (passing) openBook(passing);
  },
};

/* ── boot ─────────────────────────────────────────────────────────────── */

/* ── a library that opens empty ─────────────────────────────────────────
 *
 * After a crash mid-build the app once opened on an empty shelf in the
 * default look -- and four minutes later every book was back. An empty shelf
 * then is not an empty library: it is one that did not open. Shown as such,
 * nothing is written, no backup is made, and nobody imports or restores into
 * it thinking all is lost. The size it last had is kept outside the web
 * storage (GrimoireNative.libraryMark), the one place that survives it. */
async function libraryMissing() {
  let mark = -1;
  try { mark = Number(window.GrimoireNative?.libraryMark?.() ?? -1); } catch { mark = -1; }
  if (!(mark >= 5)) return false;
  // Storage that does not answer at all is not opened either: not waited on for ever.
  if (await booksAnswering() > 0) return false;
  showLibraryMissing(mark);
  return true;
}

/** The library's book count, or 0 if it cannot be had within a few seconds. */
async function booksAnswering(within = 10000) {
  try {
    return await Promise.race([store.countBooks(), new Promise((resolve) => setTimeout(() => resolve(0), within))]);
  } catch { return 0; }
}

const sizeSaid = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

let libraryHeld = false;   // shown as not opened: its size is not noted over
/* What the card says rests on what is on the phone: the library's own
 * files, read from outside the web storage. Gigabytes there, and the books
 * have not gone -- they have not opened, and it says so, and to wait: it
 * looks again by itself every little while and opens them when it can, and
 * Restart starts the whole app again (a reload kept the same storage that
 * would not open). It no longer says to restore and import after a few
 * tries -- which, done while the books were only out of reach, is how a
 * library came to be imported over again. Only with the files gone from the
 * phone is starting again offered as the way on. */
const LIBRARY_LOOK_MS = 20000;
const LIBRARY_LOOKS = 30;            // ten minutes
const LIBRARY_STILL_HERE = 50e6;     // the files of a library, not of an empty one
function showLibraryMissing(mark) {
  libraryHeld = true;
  let disk = -1;
  try { disk = Number(window.GrimoireNative?.libraryOnDisk?.() ?? -1); } catch { disk = -1; }
  const here = disk >= LIBRARY_STILL_HERE;
  const gone = disk >= 0 && !here;
  const box = document.createElement('div');
  box.className = 'library-missing';
  box.setAttribute('role', 'alertdialog');
  box.innerHTML = `<div class="library-missing-card">
    <h2>Your library did not open</h2>
    <p>Last time there were ${mark.toLocaleString()} books here.
    ${here ? `<b>Their files are still on the phone (${sizeSaid(disk)}):</b> they have not been lost. The app could not open them just now, which can happen after a crash, and clears by itself.`
    : gone ? `Their files are no longer on the phone (${sizeSaid(disk)} left), so this is not only the library failing to open.`
    : 'They are most likely still on the phone: the app could not reach them just now, which can happen after a crash.'}</p>
    ${gone ? '<p>Restore your newest backup (Settings, Your data), and import your files again.</p>'
    : `<p><b>Nothing has been changed. Do not import or restore anything while this shows</b> — wait, or restart the app.
    This looks again by itself and opens your books when it can.</p>`}
    <p class="muted library-missing-look"></p>
    <div class="web-row"><button class="btn ghost" data-empty>Start with no books</button>
    <button class="btn primary" data-retry>Restart the app</button></div></div>`;
  const look = box.querySelector('.library-missing-look');
  const restart = () => {
    try { if (typeof window.GrimoireNative?.restartApp === 'function') { window.GrimoireNative.restartApp(); return; } } catch { /* reload instead */ }
    location.reload();
  };
  box.querySelector('[data-retry]').onclick = restart;
  // With the files still here, starting with none asks twice.
  let asked = gone;
  box.querySelector('[data-empty]').onclick = (event) => {
    if (!asked) {
      asked = true;
      event.target.textContent = 'Sure? Tap again';
      look.textContent = `Starting with no books leaves ${mark.toLocaleString()} books' worth of files out of reach. Waiting or restarting is almost always what brings them back.`;
      return;
    }
    // Said to be so: the empty library is the real one from now on.
    try { window.GrimoireNative?.markLibrary?.(0); } catch { /* not in the app */ }
    location.reload();
  };
  // Looked at again by itself: back, and the app opens on them.
  let looks = 0;
  const lookAgain = async () => {
    if (!box.isConnected || gone) return;
    looks += 1;
    if (await booksAnswering(8000) > 0) { location.reload(); return; }
    if (looks >= LIBRARY_LOOKS) { look.textContent = 'Still not open after ten minutes: restart the app. If they still do not come, they may truly be gone.'; return; }
    look.textContent = `Looked again ${looks === 1 ? 'once' : `${looks} times`}: not open yet. Looking again in ${LIBRARY_LOOK_MS / 1000} s.`;
    setTimeout(lookAgain, LIBRARY_LOOK_MS);
  };
  if (!gone) setTimeout(lookAgain, LIBRARY_LOOK_MS);
  document.body.appendChild(box);
}

/** The library's size, noted outside the web storage, as it stands now. */
let markedAt = 0;
async function noteLibrarySize() {
  if (libraryHeld || typeof window.GrimoireNative?.markLibrary !== 'function' || Date.now() - markedAt < 5000) return;
  markedAt = Date.now();
  try { window.GrimoireNative.markLibrary(await store.countBooks()); } catch { /* next time */ }
}

async function boot() {
  // Kept, not tidied away by Android when the phone runs short of room (where the WebView grants it).
  try { navigator.storage?.persist?.().catch(() => {}); } catch { /* not offered */ }
  if (await libraryMissing()) return;
  const settings = await store.settings();
  theme.apply(settings);
  reader.setPictureFrame(settings.pictureFrame || null);
  activeFolder = settings.shelfFolder ?? null;
  /* A hidden folder left open is not what the app opens on next time:
   * hiding it would mean little if the shelf came back up showing it. */
  if (activeFolder && library.hiddenBy(activeFolder, library.hiddenFolderList(settings))) {
    activeFolder = null;
    await store.saveSettings({ shelfFolder: null });
  }
  // A build cut off by the app closing is a book of what had come, and the
  // rest is kept to carry it on; anything else a crash left half-written is
  // cleared before the shelf is drawn.
  const rescued = await rescueCutBuilds().catch(() => []);
  await library.sweepUnfinishedImports();
  // Versions of a download already carried on, in the Bin: let go (not waited on).
  purgeSuperseded().catch(() => 0);
  // Fonts of your own, loaded before any book is drawn in one (not waited on for long: a slow one is not the shelf's).
  await Promise.race([fonts.loadAll().catch(() => []), new Promise((resolve) => setTimeout(resolve, 1500))]);
  // Books left unread for days go On hold before the shelf shows them.
  const held = await library.holdQuietBooks().catch(() => 0);
  settleMisplacedOnce(settings).catch(() => {});
  // Locked only if a passphrase exists to unlock it with.
  await library.initVaultGate();
  reader.setChrome('full');

  wireChrome();
  wireReader();
  wireSwipeBetweenTabs();
  wireSelection();
  wireJsonEdits();
  wireAnnotations();
  wireDesk();
  wireWorkshop();
  wireWeb();
  wireDivide();
  wireRemove();
  wireRedact();
  wireGlossary();
  wireBin();
  wireChapterPad();
  paintChapterPad(settings);
  screens.onLongPressBook(openBookMenu);
  // Recent notices: the bell on the Library, and a notice held down.
  screens.setNoticeTopicsOff(settings.noticesOff);
  screens.onNotices(paintNoticesBell);
  screens.onToastHold(openNotices);
  el('notices-btn').onclick = openNotices;
  paintNoticesBell();
  refreshGuides();

  /* If the app died last time, say so.
   *
   * A crash takes the process with it, so from the outside the app simply
   * goes away and whatever launched it comes back -- indistinguishable from
   * it refusing to do anything. The reason is kept and reported here. */
  if (rescued.length) {
    const { book, left } = rescued[0];
    toast(`A build was cut off when the app closed. “${book.title}” is on the shelf with the ${book.chapters} chapter${book.chapters === 1 ? '' : 's'} that had come; the rest is in Build — Carry on picks up from there.`, 12000);
    // Overnight: carried on, as any build that stopped is.
    if (settings.buildOvernight === true && left) {
      overnight = true;
      night.made.add(book.id);
      scheduleOvernight(() => carryOnLeftover(left), 'the app was closed', left.links[0]?.url || '');
    }
  }
  /* Closed in the middle of something it had said (an export's book) -- by
   * Android, for memory, or by a crash -- said now, with where it was. */
  const cut = (() => { try { return window.GrimoireNative?.cutOff?.(); } catch { return null; } })();
  if (cut) toast(`The app was closed while ${cut}. Your library is untouched.`, 15000, { kind: 'failed' });
  // Why, as Android tells it (Android 11 on): low memory, a crash, not responding.
  const exit = (() => { try { return window.GrimoireNative?.lastExit?.(); } catch { return null; } })();
  if (exit) toast(`Last time, ${exit}.`, 15000, { kind: 'failed' });
  /* The reading log made right once (store.repairEvents): sessions counted
   * twice by restoring, and jumps counted as pages read. Said if it did. */
  if (!(await store.settings()).logRepaired) {
    const fixed = await store.repairEvents().catch(() => null);
    await store.saveSettings({ logRepaired: 1 });
    if (fixed && (fixed.doubled || fixed.capped)) {
      toast(`Reading stats put right: ${fixed.doubled} session${fixed.doubled === 1 ? '' : 's'} counted twice taken out, `
        + `and ${fixed.capped} that counted jumps through a book as pages read brought down to what their time allowed.`, 15000);
    }
  }
  // A whole book's translation the app was closed in the middle of: paused, said.
  for (const cut of await booktranslate.pauseInterrupted().catch(() => [])) {
    const name = (await store.get('books', cut.targetId).catch(() => null))?.title || 'a book';
    toast(`Translating “${name}” was cut off at ${cut.done} of ${cut.total} chapters — open Translate on it to carry on.`, 10000);
  }
  const unfinished = await exportRun().catch(() => null);
  if (unfinished?.zips) {
    // The book it was on when cut off, by name: tried once more on carrying on, left out if it does it again.
    const on = unfinished.trying != null && !unfinished.done.includes(unfinished.trying)
      ? await store.get('books', unfinished.trying).catch(() => null) : null;
    const again = on && (unfinished.crashes?.[on.id] || 0) >= 1;
    toast(`An export was cut off after zip ${unfinished.zips} (${unfinished.done.length} books saved)`
      + (on ? `, while writing “${library.displayTitle(on)}”` : '')
      + ` — export again to carry on from zip ${unfinished.zips + 1}.`
      + (on ? (again ? ' It has stopped an export there twice, so it will be left out and named at the end.'
        : ' That book is tried once more; if it stops the export again, it is left out and named.') : ''),
    15000, { kind: on ? 'failed' : undefined });
  }
  const crash = window.GrimoireNative?.lastCrash?.();
  if (crash) {
    await store.saveSettings({ lastCrash: crash });
    const line = crash.split('\n').find((l) => /Exception|Error/.test(l)) || 'an error';
    toast(`The app stopped unexpectedly last time: ${line.trim().slice(0, 90)}`, 10000);
  }

  // Anything handed to the app from elsewhere has been waiting for this.
  window.GrimoireNative?.ready?.();
  panels.onSettingsChange(() => panels.openSettings(refreshShelf));
  panels.onGuides(refreshGuides);
  panels.onWrite((blob, name, type, opts) => writeOut(blob, name, type, opts));
  autoBackups.start();
  /* What deleted books left behind, cleared once a week, a minute after
   * starting -- out of the way of opening the shelf (store.tidyStorage). */
  setTimeout(async () => {
    try {
      const now = await store.settings();
      if (Date.now() - (now.tidiedAt || 0) < 7 * 24 * 60 * 60 * 1000 || libraryHeld) return;
      await store.tidyStorage();
      await store.saveSettings({ tidiedAt: Date.now() });
    } catch { /* tried again next start */ }
  }, 60 * 1000);
  store.settings().then((kept) => { if (kept.autoExport) store.saveSettings({ autoExport: null }); }).catch(() => {});
  panels.onExportEverything(exportEverything);
  panels.onFolderMenu(openFolderActions);
  panels.onDoublesRemoved(() => shelfChanged());


  await refreshShelf();
  heldNote(held, settings.autoHoldDays ?? 5);


  // Re-flow when the window changes shape: rotation, keyboard, the insets
  // MainActivity pushes in. The anchor is preserved, so nobody loses a page.
  let resizeTimer = null;
  /* Android sends the insets again on many things that change nothing (the
   * focus coming back, the shade, a bar shown for a moment): the same window
   * and the same insets are not a change, and are let be. A real one is
   * re-flowed as resized -- the reader leaves the text where it is when only
   * the height changed. */
  let shape = '';
  const shapeNow = () => {
    const root = getComputedStyle(document.documentElement);
    return [window.innerWidth, window.innerHeight,
      ...['--safe-top', '--safe-right', '--safe-bottom', '--safe-left'].map((name) => root.getPropertyValue(name).trim())].join('|');
  };
  const reflow = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const now = shapeNow();
      if (now === shape) return;
      shape = now;
      if (reader.state.book) reader.repaginate({ resized: true });
    }, 120);
  };
  shape = shapeNow();
  window.addEventListener('resize', reflow);
  window.addEventListener('grimoire:insets', reflow);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', async () => {
    const now = await store.settings();
    if (now.themeMode === 'system') { theme.apply(now); reflow(); }
  });

  // The vault re-locks whenever the app leaves the foreground, and the
  // position is flushed so being killed costs at most one page.
  document.addEventListener('visibilitychange', () => {
    // Back after days away: what went quiet meanwhile goes On hold.
    if (document.visibilityState === 'visible') { putQuietOnHold(); return; }
    if (document.visibilityState !== 'hidden') return;
    reader.pauseSession();
    if (library.vaultUnlocked) { library.setVaultUnlocked(false); refreshShelf(); }
  });
  window.addEventListener('pagehide', () => { reader.endSession(); reader.releaseImages(); });
}

boot();
