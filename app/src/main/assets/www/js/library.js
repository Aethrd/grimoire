/* Library: import, shelf, sort and group. */

import { TRADITIONAL, SIMPLIFIED } from './hanzi.js';
import * as store from './store.js';
import { urlCache } from './blobs.js';
import {
  parse, parsePictures, formatOf, expandArchive, asEpubName, chapterHtml, countWords,
  withRescue, nameWithFormat, bytesOf, SUPPORTED, UNSUPPORTED_REASON,
} from './parse.js';
import { planBooks } from './group.js';
import { isRar, rarToZip, zipNameFor } from './rar.js';
import * as translate from './translate.js';
import * as mix from './mix.js';
import { gradientSvg } from './theme.js';
import { writingOfBook } from './opening.js';

const el = (id) => document.getElementById(id);

export const SORT_KEYS = {
  bundle: 'Editions',
  folder: 'Folder',
  author: 'Author',
  added: 'Date added',
  lastRead: 'Last read',
  series: 'Series order',
  title: 'Title',
  progress: 'Progress',
  format: 'Format',
  words: 'Word count',
};

export const GROUP_LEVELS = {
  folder: 'Folder', series: 'Series', status: 'Status', format: 'Format',
  author: 'Author', tag: 'Tag', language: 'Language',
};

export const MAX_GROUP_DEPTH = 3;

/* ── sorting ──────────────────────────────────────────────────────────── */

function valueOf(book, key) {
  switch (key) {
    // How many editions are gathered here. Descending puts bundles first,
    // which is the useful direction; a lone book counts as one.
    case 'bundle': return book.bundle ? book.bundle.length : 1;
    case 'folder': return book.folder?.toLowerCase() || null;
    case 'author': return book.author?.toLowerCase() ?? null;
    case 'added': return book.addedAt ?? null;
    case 'lastRead': return book.lastReadAt ?? null;
    case 'series': return book.seriesIndex ?? null;
    case 'title': return book.title?.toLowerCase() ?? null;
    case 'progress': return book.percent ?? null;
    case 'format': return book.format ?? null;
    case 'words': return book.words ?? null;
    default: return null;
  }
}

/**
 * Stable multi-key sort: keys applied in order, direction per key, and nulls
 * always last regardless of direction. That last rule is why this cannot be a
 * simple comparator chain with a reverse — flipping a descending key would
 * float every null to the top, which is exactly where a missing value should
 * never be.
 */
export function sortBooks(books, keys) {
  const withIndex = books.map((b, i) => ({ b, i }));
  withIndex.sort((x, y) => {
    for (const [key, dir] of keys) {
      const a = valueOf(x.b, key);
      const c = valueOf(y.b, key);
      if (a == null && c == null) continue;
      if (a == null) return 1;
      if (c == null) return -1;
      if (a === c) continue;
      const cmp = a < c ? -1 : 1;
      return dir === 'desc' ? -cmp : cmp;
    }
    return x.i - y.i;   // ties keep insertion order, so the shelf never shuffles
  });
  return withIndex.map((w) => w.b);
}

function groupLabel(book, level) {
  switch (level) {
    // Folders come from the directory structure inside an imported archive,
    // or are set by hand. Nested paths stay whole rather than being split
    // across grouping levels: "Fiction/Le Guin" is one folder, and the user
    // can add Author as a second level if they want it broken down.
    case 'folder': return book.folder || 'Unfiled';
    case 'series': return book.series || 'Standalone';
    case 'status': return STATUS_LABELS[statusOf(book)];
    case 'format': return book.format || 'Unknown';
    case 'author': return book.author || 'Unknown author';
    case 'tag': return (book.tags && book.tags[0]) || 'Untagged';
    case 'language': return book.lang || 'Undeclared';
    default: return 'All';
  }
}

/**
 * Levels whose groups have a natural order that is not alphabetical.
 *
 * Status is the one that matters: sorted by name it reads Finished, Reading,
 * Unread -- the books you have already finished at the top and the one you
 * are in the middle of buried beneath them. What you want first is what you
 * are reading, then what you have not started, and the finished ones last.
 */
/**
 * The reading states, in the order they belong on a shelf.
 *
 * `null` is not a state: it means no one has said, and the state is worked out
 * from whether the book has been opened and whether it was finished. Setting
 * one of these holds until the book is next read, and then the reading says
 * again; choosing Automatic hands it back at once.
 */
export const STATUSES = [
  ['reading', 'Reading'],
  ['unread', 'Unread'],
  ['onHold', 'On hold'],
  ['dropped', 'Dropped'],
  ['finished', 'Finished'],
];

export const STATUS_LABELS = Object.fromEntries(STATUSES);

/* ── bundles ──────────────────────────────────────────────────────────────
 *
 * Several editions of one book kept together: a translation and its original,
 * a revised text beside the one you started, a paperback scan next to an
 * EPUB. One tile on the shelf, several things to open.
 *
 * A bundle is just a shared id on the members, and it is the id of whichever
 * book leads it -- so there is no separate record to go stale, and deleting
 * the lot leaves nothing behind. The leader supplies the cover and title.
 */

export const isBundled = (book) => !!book.bundleId;
export const leadsBundle = (book) => book.bundleId === book.id;

/* ── one book, however many editions ──────────────────────────────────────
 *
 * A bundle is a translation and its raw, or two scans of one volume: one
 * book, kept as several files. Counted as several, a library of forty novels
 * each kept in Korean and English said eighty, and finishing one counted
 * twice. These say which book an edition is, by the same rule the shelf uses
 * to draw one tile for the lot -- so every count agrees with what is shown. */

/* ── the language a book is in ──────────────────────────────────────────
 * Files say it every which way: "ko", "kr", "ko-KR", "kor", "Korean",
 * "한국어"; "zh", "cn", "zh-Hans", "zh_TW", "Chinese"; "ja", "jp", "ja-JP".
 * Counted as given, a library of four languages said fourteen. Each folded
 * to one code; and where a file's word goes against what its title is
 * written in -- "en" on a Hangul title, as scraped EPUBs have it -- the
 * writing, as the opening scene reads it (writingOfBook). */
const LANGUAGE_NAMES = {
  ko: 'ko kr kor korean 한국어 한국말 한글 조선어 조선말',
  ja: 'ja jp jpn japanese nihongo 日本語 にほんご',
  zh: 'zh cn chi zho chinese mandarin cantonese yue cmn tw hk 中文 汉语 漢語 华语 華語 国语 國語 普通话 简体中文 繁體中文 繁体中文',
  en: 'en eng english',
  fr: 'fr fre fra french français francais', de: 'de ger deu german deutsch', es: 'es spa spanish español espanol castellano',
  it: 'it ita italian italiano', pt: 'pt por portuguese português portugues', ru: 'ru rus russian русский',
  vi: 'vi vie vietnamese tiếng việt tieng viet', th: 'th tha thai ไทย', id: 'id ind indonesian bahasa indonesia',
  ms: 'ms msa may malay', tr: 'tr tur turkish türkçe', pl: 'pl pol polish polski', nl: 'nl dut nld dutch nederlands',
  ar: 'ar ara arabic العربية', uk: 'uk ukr ukrainian українська', tl: 'tl fil filipino tagalog',
};
const LANGUAGE_AS = new Map(Object.entries(LANGUAGE_NAMES).flatMap(([code, names]) => names.split(' ').map((name) => [name, code])));
LANGUAGE_AS.set('tiếng việt', 'vi').set('tieng viet', 'vi').set('bahasa indonesia', 'id');
const WRITING_LANGUAGE = { hangul: 'ko', kana: 'ja', han: 'zh' };

/** A language however it is given, as one code ("ko-KR", "Korean", "kr" → "ko"); null when it says none. */
export function languageCode(lang) {
  const said = String(lang ?? '').normalize('NFC').trim().toLowerCase();
  if (!said || ['und', 'mul', 'zxx', 'unknown', 'none', 'n/a'].includes(said)) return null;
  if (LANGUAGE_AS.has(said)) return LANGUAGE_AS.get(said);
  // "ko-KR", "zh_TW", "en-US", "Korean (South Korea)": the first part that says.
  for (const part of said.split(/[\s\-_/,;:().|]+/)) if (LANGUAGE_AS.has(part)) return LANGUAGE_AS.get(part);
  // A code not in the list: its first part, when it looks like one ("sv-SE" → "sv").
  const first = said.split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(first) ? first : null;
}

/** The language a book is in: what its file says, unless its title is plainly written in another (Hangul, kana, Han). */
export function languageOfBook(book) {
  const said = languageCode(book?.lang);
  const writing = writingOfBook(book);
  // The writing the title is mostly in, of those that tell a language.
  let seen = null;
  if (writing) {
    if ('kana' in writing) seen = 'ja';
    else {
      let most = 0;
      for (const [bucket, share] of Object.entries(writing)) {
        if (WRITING_LANGUAGE[bucket] && share > most) { most = share; seen = WRITING_LANGUAGE[bucket]; }
      }
    }
  }
  if (!seen) return said || (writing && 'latin' in writing && !('accented' in writing) ? 'en' : null);
  if (!said) return seen;
  // Han in a book that says Japanese or Korean: that language. Otherwise the writing outweighs the word.
  if (seen === 'zh' && (said === 'ja' || said === 'ko')) return said;
  return seen;
}

/** Which book this is an edition of: its bundle, where the bundle holds, or itself. */
export function workOf(book, byId) {
  const leader = book?.bundleId != null ? byId.get(book.bundleId) : null;
  return leader && leader.bundleId === book.bundleId ? `bundle:${book.bundleId}` : `book:${book?.id}`;
}

/**
 * How many books these are, a bundle counting once.
 *
 * @param among  the books a bundle is looked up in -- the whole shelf, when
 *               counting a part of it such as the finished ones, since a
 *               bundle's leader need not be among those.
 */
export function countWorks(books, among = books) {
  const byId = new Map(among.map((b) => [b.id, b]));
  return new Set(books.map((book) => workOf(book, byId))).size;
}

/** Whether a book is on the shelf: not in the bin, not half-imported, not only passing through. */
export const onShelf = (book) => !book.binnedAt && !book.importing && !book.transient;
/** A novel being downloaded from a website now: on the shelf as it comes, not yet a book to open or change. */
export const isDownloading = (book) => !!(book?.importing && book.building?.webParts?.length);

/**
 * Reduce a list to one entry per bundle.
 *
 * The leader stands for the group, with its members attached. A member whose
 * leader is missing -- deleted on its own, say -- stands for itself rather
 * than vanishing.
 */
/**
 * Whether what is selected is one set of editions and nothing else -- so the
 * Editions button takes it apart rather than joining it to anything.
 *
 * It was "every book selected is in a set": so a set with a book added that
 * was itself an edition of another -- or still marked as one of a set whose
 * leader had gone (deleted, binned, removed as a double) -- was taken apart,
 * every edition, when it was meant to grow.
 */
export function oneBundleOnly(selected) {
  const keys = new Set(selected.map((b) => b.bundleId ?? null));
  return selected.length > 0 && keys.size === 1 && !keys.has(null);
}

/**
 * Books joined as editions of one: what is selected, and every edition of any
 * set among it -- not only those selected. A set already there goes on
 * leading (with more than one, the one with most editions; the first
 * selected if as many), so books added to it join it.
 *
 * Only the books selected were joined before. A set's tile selects its leader
 * alone, so that held while nothing else was in a set; but add a book that was
 * itself an edition of another, or an edition shown on its own (grouping by
 * language parts a set), and the editions not selected were left pointing at
 * a book that no longer led -- the set broken. Any so broken already are
 * mended the same way: what still points at a book among those joined comes
 * along.
 * @returns {{ leader, books }} the leader, and every book that joins
 */
export function editionsJoined(selected, books) {
  const byId = new Map(books.map((b) => [b.id, b]));
  const leads = (id) => byId.get(id)?.bundleId === id;
  const joining = new Map(selected.map((b) => [b.id, b]));
  // Every set touched, whole; and whatever points at a book joining (a set it
  // once led). Not a set whose leader is gone: its editions stand on their
  // own on the shelf, and only those selected come.
  const keys = new Set([
    ...selected.map((b) => b.bundleId).filter((id) => id != null && leads(id)),
    ...selected.map((b) => b.id),
  ]);
  for (const book of books) if (keys.has(book.bundleId)) joining.set(book.id, book);
  let leader = null;
  let most = -1;
  let first = Infinity;
  for (const key of new Set(selected.map((b) => b.bundleId).filter((id) => id != null))) {
    if (!leads(key)) continue;
    const size = books.filter((b) => b.bundleId === key).length;
    const at = selected.findIndex((b) => b.bundleId === key);
    if (size > most || (size === most && at < first)) { leader = byId.get(key); most = size; first = at; }
  }
  return { leader: leader || selected[0], books: [...joining.values()] };
}

export function collapseBundles(books, levels = []) {
  const byId = new Map(books.map((b) => [b.id, b]));
  const members = new Map();
  const out = [];

  for (const book of books) {
    // A leader that has been unbundled on its own no longer leads: its former
    // members stand for themselves rather than re-forming a group around a
    // book that is not in one, which would list the leader twice.
    const leader = byId.get(book.bundleId);
    if (!book.bundleId || !leader || leader.bundleId !== book.bundleId) {
      out.push(book);
      continue;
    }
    if (!members.has(book.bundleId)) members.set(book.bundleId, []);
    members.get(book.bundleId).push(book);
  }

  for (const [id, group] of members) {
    const leader = byId.get(id);

    /* A bundle collapses only while its members belong in the same place.
       Group by language and an English edition and its raw belong under two
       headings, not one -- so the bundle comes apart for as long as that
       grouping is on, rather than filing both under whichever one leads. */
    // Status is the bundle's, not each edition's (see readAsOne): it never
    // pulls one apart.
    const splits = levels.some((level) => {
      if (level === 'status') return false;
      const first = groupLabel(leader, level);
      return group.some((member) => groupLabel(member, level) !== first);
    });
    if (splits) {
      const reading = readAsOne([leader, ...group.filter((b) => b.id !== id)]);
      out.push(...[leader, ...group.filter((b) => b.id !== id)].map((b) => ({ ...b, ...reading })));
      continue;
    }
    // Ordered so the leader is first, then by title: the sheet reads the same
    // way every time.
    const rest = group.filter((b) => b.id !== id)
      .sort((a, b) => (a.title || '').localeCompare(b.title || ''));
    out.push(Object.assign(Object.create(Object.getPrototypeOf(leader)), leader,
      readAsOne([leader, ...rest]), { bundle: [leader, ...rest] }));
  }

  return out;
}

/**
 * A bundle's reading, as one book's: the editions are one book, and reading
 * the translation is reading it, whichever edition leads the bundle. So the
 * bundle stands where the edition read last stands -- its status, how far
 * through, finished or not -- and was last read and opened when any of them
 * was. Nothing is written: each edition keeps its own record.
 */
export function readAsOne(editions) {
  const touched = (b) => Math.max(b.lastReadAt || 0, b.lastOpenedAt || 0);
  let latest = editions[0];
  for (const b of editions) if (touched(b) > touched(latest)) latest = b;
  const most = (key) => editions.reduce((n, b) => Math.max(n, b[key] || 0), 0) || null;
  return {
    status: latest.status,
    finishedAt: latest.finishedAt ?? null,
    percent: latest.percent,
    heldAt: latest.heldAt,
    heldAutomatically: latest.heldAutomatically,
    lastReadAt: most('lastReadAt'),
    lastOpenedAt: most('lastOpenedAt'),
    readEdition: latest.id,
  };
}

/** The state a book is actually in: what was set, or what can be inferred. */
export function statusOf(book) {
  if (book.status && STATUS_LABELS[book.status]) return book.status;
  // Finished, unless it is being read again: read since it was finished,
  // and no longer at the end. (When it was finished is kept either way, for
  // the stats: a book read twice was still finished once.)
  if (book.finishedAt && !rereading(book)) return 'finished';
  if (book.lastReadAt) return 'reading';
  return 'unread';
}

/** A finished book read again since, and not at its end. */
const rereading = (book) => !!(book.lastReadAt && book.lastReadAt > book.finishedAt
  && typeof book.percent === 'number' && book.percent < 0.999);

/* ── put aside ────────────────────────────────────────────────────────────
 *
 * A book being read and then left goes On hold by itself once it has not
 * been read for a few days (five, unless changed in Behaviour), so Reading
 * holds what is actually being read. The book read last never does: it is
 * the one being read, however long ago that was. Like any status set, it
 * lasts until the book is next read (store.markRead), and then it is
 * Reading again.
 */

const DAY = 24 * 60 * 60 * 1000;
/** When a book was last read, or opened -- opening it is picking it up. */
// Last read: opening a book is not reading it, so a glance does not keep a book from going quiet, nor spare it.
const touchedAt = (book) => book.lastReadAt || 0;

/**
 * The books to put on hold: on the shelf, Reading, and not read for `days`
 * days -- except the book read last, and any edition bundled with it.
 */
export function goneQuiet(books, { days, now = Date.now(), since = 0 } = {}) {
  if (!(days > 0)) return [];
  const shelf = books.filter(onShelf);
  const byId = new Map(books.map((b) => [b.id, b]));
  let last = null;
  for (const book of shelf) if (touchedAt(book) && (!last || touchedAt(book) > touchedAt(last))) last = book;
  const spared = last ? workOf(last, byId) : null;
  // A bundle is one book: read any edition of it lately, and none is held.
  const workTouched = new Map();
  for (const book of shelf) {
    const work = workOf(book, byId);
    workTouched.set(work, Math.max(workTouched.get(work) || 0, touchedAt(book)));
  }
  return shelf.filter((book) => statusOf(book) === 'reading'
    && touchedAt(book) > 0
    /* Counted from a restore at the latest: the dates it put back are the
     * backup's, days old, and the shelf comes back as it was backed up --
     * not with every book being read put on hold at once. */
    && now - Math.max(workTouched.get(workOf(book, byId)), since || 0) >= days * DAY
    && workOf(book, byId) !== spared);
}

/** Put the books gone quiet on hold. @returns how many were */
export async function holdQuietBooks({ now = Date.now() } = {}) {
  const settings = await store.settings();
  const days = settings.autoHoldDays ?? 5;
  const quiet = goneQuiet(await store.all('books'), { days, now, since: settings.restoredAt || 0 });
  let held = 0;
  for (const book of quiet) {
    /* On hold set on the book as it is now, in one transaction -- and only
     * if it is still as it was found: not read since, not landing. Written
     * whole from the list read first, a page read meanwhile was put back. */
    const done = await store.update('books', book.id, (fresh) => (
      statusOf(fresh) === 'reading' && touchedAt(fresh) === touchedAt(book) && !fresh.importing && !fresh.transient
        // Said, so the shelf can tell put-aside from put-on-hold-by-hand.
        ? { ...fresh, status: 'onHold', heldAt: now, heldAutomatically: true }
        : null));
    if (done) held += 1;
  }
  return held;
}

/** Whether the state was set by hand rather than inferred -- which it stays
 *  only until the book is next read (see store.markRead). */
export const statusIsPinned = (book) => !!(book.status && STATUS_LABELS[book.status]);

const GROUP_ORDER = {
  status: STATUSES.map(([, label]) => label),
};

function groupRank(level, label) {
  const order = GROUP_ORDER[level];
  if (!order) return -1;
  const at = order.indexOf(label);
  // Anything unlisted sorts after the listed ones, then alphabetically.
  return at === -1 ? order.length : at;
}

export function groupBooks(books, levels) {
  if (!levels.length) return [{ label: 'All books', count: books.length, books, children: [] }];
  const [head, ...rest] = levels;
  const map = new Map();
  for (const book of books) {
    const key = groupLabel(book, head);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(book);
  }
  return [...map.entries()]
    .sort((a, b) => {
      const rank = groupRank(head, a[0]) - groupRank(head, b[0]);
      return rank || a[0].localeCompare(b[0]);
    })
    .map(([label, list]) => ({
      label,
      count: list.length,
      books: rest.length ? [] : list,
      children: rest.length ? groupBooks(list, rest) : [],
    }));
}

export function sortSummary(keys) {
  if (!keys.length) return 'Unsorted';
  return keys
    .map(([k, d]) => `${SORT_KEYS[k]}${d === 'desc' ? ' ↓' : ' ↑'}`)
    .join(' · ');
}

/* ── import ───────────────────────────────────────────────────────────── */

/**
 * One file at a time, awaited, so a fifty-file import never locks the UI
 * thread for the whole batch and each file reports its own outcome. A failure
 * is confined to its own tile: the rest of the batch still lands.
 */
/**
 * @param options.transient  Marks the book as passing through rather than
 *   collected: it is kept out of the shelf and removed when the reader is
 *   closed. Opening a file from elsewhere on the phone should not silently
 *   add it to someone's library.
 */
/** Whether the start of a file reads as text rather than as bytes. */
async function looksLikeText(file) {
  try {
    const head = new Uint8Array(await bytesOf(file.slice(0, 4096)));
    if (!head.length) return false;
    let odd = 0;
    for (const byte of head) {
      // Control characters other than tab, newline and carriage return are
      // what binary files are made of and text files almost never contain.
      if (byte === 0) return false;
      if (byte < 9 || (byte > 13 && byte < 32)) odd += 1;
    }
    return odd / head.length < 0.02;
  } catch {
    return false;
  }
}

/**
 * Where a book is filed when it arrives while the shelf is open at a folder:
 * in that folder, with any folder it had inside an archive kept beneath it --
 * a zip's "Volume 2" opened in "Manhwa" lands in "Manhwa/Volume 2".
 */
export function filedUnder(into, folder) {
  const outer = String(into || '').replace(/^\/+|\/+$/g, '');
  const inner = String(folder || '').replace(/^\/+|\/+$/g, '');
  if (!outer) return inner;
  return inner ? `${outer}/${inner}` : outer;
}

/** How deep archives inside archives are opened on import, counting the one
 *  picked: a zip in a zip in a zip, and no further. */
export const MAX_NESTING = 3;
/** And how many inner archives, all told, one import will open. */
const MAX_INNER_ARCHIVES = 200;

export async function importFiles(files, { onProgress, onDone, transient = false, rescue = null, into = '', shouldStop = null } = {}) {
  /* Timed, in phases.
   *
   * Judging an import from a benchmark on a desktop was a mistake: jsdom
   * parses XML in JavaScript where a WebView uses Blink's native parser, so
   * the cost of parsing is far smaller on a phone than any measurement taken
   * here suggests. The only numbers worth trusting come off the device, so
   * the app takes them itself.
   */
  const started = Date.now();
  const spent = { read: 0, parse: 0, write: 0 };

  /* Books here that came from this app's own exports, by the file each one
   * first came from. Read once per import and refreshed as books arrive. */
  let fromExports = null;
  const exportedFrom = async () => {
    if (!fromExports) {
      fromExports = new Map();
      for (const book of await store.all('books')) {
        if (!book.sourceId) continue;
        if (!fromExports.has(book.sourceId)) fromExports.set(book.sourceId, []);
        fromExports.get(book.sourceId).push(book);
      }
    }
    return fromExports;
  };
  /* One line per book.
   *
   * Averages hide the thing worth knowing. A shelf that imports in four
   * minutes might be a hundred books at two seconds each or one book at three
   * minutes, and only one of those is worth optimising. Size, chapter count
   * and picture count are recorded beside the time so the outliers can be
   * recognised rather than guessed at.
   */
  const perBook = [];
  const results = { added: 0, failed: [], folders: new Set() };

  // Archives are flattened first, so the loop below never has to know whether
  // a book arrived on its own or came out of a zip. Each expanded book carries
  // the folder it was filed under inside the archive.
  const queue = [];
  const loose = [];
  const pictures = [];
  const IS_PICTURE = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;

  /* Archives inside archives are opened as well: each one found goes on the
   * end of this list, to be opened in its turn like a file that was picked,
   * its books filed under the folder it sat in. Three deep at most, counting
   * the archive picked, and so many in all -- a zip of zips of zips is
   * somebody's filing; a zip that goes on unpacking forever is an attack. */
  const work = [...files].map((file) => ({ file, depth: 1, folder: '', trail: '', label: file.name }));
  let inner = 0;
  /* Asked to stop: before the next file, never in the middle of one -- a
   * book half-written is worse than one not started. Counted, so it is said. */
  const stopNow = () => !!shouldStop?.();
  for (let w = 0; w < work.length; w++) {
    if (stopNow()) { results.stopped = work.length - w; break; }
    const job = work[w];
    let picked = job.file;
    if (!picked) {
      // An archive from inside another, unpacked only now its turn has come.
      try {
        onProgress?.(`Unpacking ${job.label}`, 0);
        picked = new File([await job.read()], job.name);
      } catch (error) {
        results.failed.push({ name: job.label, reason: error.message || 'Could not be unpacked' });
        continue;
      }
    }
    /* Named for what it is, where the name does not say.
     *
     * Only a file with no extension is looked at -- plenty of downloaders
     * name things by id -- so this costs nothing for the rest. */
    let original = picked;
    // Any extension at all is taken at its word -- ".sqlite" is not a book
    // that forgot its extension.
    if (!/\.[a-z0-9]{1,10}$/i.test(picked.name)) {
      const named = await nameWithFormat(picked.name, picked).catch(() => picked.name);
      if (named !== picked.name) original = new File([picked], named, { type: picked.type });
    }

    if (IS_PICTURE.test(original.name)) {
      pictures.push(original);
      continue;
    }
    /* An extension that is not a format is not the end of it.
     *
     * "Vol.3", "Season 1.2", a download named by id with a dot in it: each
     * ends in something that looks like an extension and is not one, and
     * the importer took it at its word and refused a perfectly good zip --
     * while Build, which reads the first bytes of everything, opened the
     * same file without complaint. Read the first bytes here too. */
    if (formatOf(original.name) === 'UNKNOWN') {
      const sniffed = await nameWithFormat(`${original.name}_`, original).catch(() => null);
      // Its fallback is "text", which is not an answer from the bytes: that
      // is left to the text check below, which can also say no.
      let found = sniffed && sniffed !== `${original.name}_` ? sniffed.split('.').pop() : null;
      if (found === 'txt') found = null;
      if (found) original = new File([original], `${original.name}.${found}`, { type: original.type });
      if (IS_PICTURE.test(original.name)) {
        pictures.push(original);
        continue;
      }
    }
    if (formatOf(original.name) === 'UNKNOWN') {
      /* Read as text if it is text, as September did with anything it did
       * not recognise -- a story saved as ".text" or ".log" is still a
       * story. Refused if it is not: a picture or a database went to the
       * text reader too, and came out as a book of mojibake. */
      if (await looksLikeText(original)) {
        // As it is: the parser reads anything it does not recognise as text.
        loose.push(original);
      } else {
        results.failed.push({ name: original.name, reason: 'not a kind of file this app can read as a book' });
      }
      continue;
    }
    /* RAR, unpacked into the ZIP it could have been (see rar.js), and from
     * there it is a .cbz or a .zip like any other. Read by its first bytes as
     * well as its name: a .cbr is as often a ZIP renamed, and a .cbz now and
     * then a RAR renamed, and either way the name is wrong about what to do. */
    const kind = formatOf(original.name);
    if (kind === 'RAR' || kind === 'CBR' || kind === 'CBZ' || kind === 'ZIP') {
      let rar;
      try { rar = await isRar(original); } catch { rar = kind === 'RAR' || kind === 'CBR'; }
      if (rar) {
        try {
          const source = original;
          onProgress?.(`Unpacking ${source.name}`, 0);
          original = await withRescue(source, (readable) => rarToZip(readable,
            (fraction, within) => onProgress?.(`Unpacking ${within || source.name}`, fraction)),
          job.depth > 1 ? null : rescue);
        } catch (error) {
          results.failed.push({ name: job.label, reason: error.message || 'Could not be unpacked' });
          continue;
        }
      } else if (kind === 'RAR' || kind === 'CBR') {
        original = new File([original], zipNameFor(original.name), { type: original.type });
      }
    }

    if (formatOf(original.name) !== 'ZIP') {
      loose.push(original);
      continue;
    }
    // Whichever copy could actually be read, so the comic below is parsed
    // from the same one the expander opened.
    let file = original;
    try {
      onProgress?.(`Opening ${file.name}`, 0);
      const archive = await withRescue(file, async (readable) => {
        const opened = await expandArchive(readable, (fraction, name) =>
          onProgress?.(`Unpacking ${name}`, fraction), { nested: true });
        file = readable;
        return opened;
      }, job.depth > 1 ? null : rescue);

      // An EPUB that arrived named ".zip": one book, read as the EPUB it is.
      if (archive.epub) {
        queue.push({ file, name: file.name, folder: job.folder, as: asEpubName(file.name) });
        if (job.folder) results.folders.add(job.folder);
        continue;
      }

      if (archive.comic) {
        /* A zip of images is a comic, not a container.
         *
         * It goes back in the queue as itself -- but handed to the parser
         * under a name the parser recognises. A comic arrives as often in a
         * .zip as in a .cbz, and the parser dispatches on the extension: a
         * zip of three hundred pages was identified correctly here, queued
         * under its own name, and then refused two loops later with
         * "Archives are expanded before parsing", which is the one thing
         * that had already happened. Renaming only the copy handed to the
         * parser keeps the book called what the file is called.
         */
        /* Several comics side by side in one zip are several books, each
         * parsed from its own part of the archive. One is one, as before. */
        const many = (archive.comics || []).length > 1;
        for (const comic of (many ? archive.comics : [null])) {
          queue.push({
            file,
            name: many ? comic.title : file.name,
            folder: job.folder,
            as: `${file.name.replace(/\.zip$/i, '')}.cbz`,
            prefix: comic?.prefix ?? null,
            fingerprint: many ? `${file.name}:${file.size}:${comic.prefix}` : undefined,
          });
        }
        if (job.folder) results.folders.add(job.folder);
        continue;
      }

      if (archive.recovered) {
        if (!results.recovered) results.recovered = [];
        results.recovered.push({ name: file.name, books: archive.books.length });
      }
      const packed = archive.archives || [];
      /* An archive from inside another, holding several things, is a folder
       * of its own, named for it -- "Volumes.zip" holding a zip per volume
       * files them under "Volumes". Holding one book, it is just that book. */
      const base = job.depth > 1 && archive.books.length + packed.length > 1
        ? filedUnder(job.folder, file.name.replace(/\.(zip|rar)$/i, ''))
        : job.folder;
      for (const book of archive.books) {
        const folder = filedUnder(base, book.folder);
        queue.push({
          // read() rather than a File: the entry is extracted when its turn
          // comes and released straight after, so a big archive never has more
          // than one book unpacked at a time.
          read: book.read,
          name: book.name,
          folder,
          // The entry's own size, so re-importing the same archive is a no-op
          // rather than a second copy of everything. Inside an inner archive,
          // its path too: two volumes' "chapter 1.epub" are two books.
          fingerprint: job.trail ? `${job.trail}/${book.path}:${book.size}` : `${book.name}:${book.size}`,
        });
        if (folder) results.folders.add(folder);
      }
      for (const packedArchive of packed) {
        const label = `${job.label} / ${packedArchive.path}`;
        if (job.depth >= MAX_NESTING) {
          results.failed.push({
            name: label,
            reason: `Archives are opened ${MAX_NESTING} deep at most. Unpack this one and import it on its own.`,
          });
          continue;
        }
        if (++inner > MAX_INNER_ARCHIVES) {
          results.failed.push({ name: label, reason: `More than ${MAX_INNER_ARCHIVES} archives inside archives; this one was left.` });
          continue;
        }
        work.push({
          read: packedArchive.read,
          name: packedArchive.name,
          label,
          depth: job.depth + 1,
          folder: filedUnder(base, packedArchive.folder),
          trail: `${job.trail || job.label}/${packedArchive.path}`,
        });
      }
    } catch (error) {
      results.failed.push({ name: job.depth > 1 ? job.label : file.name, reason: error.message || 'Could not be opened' });
    }
  }

  /* Loose files, each a book, as in September.
   *
   * Chapter files picked together are not joined here: that is Build's job,
   * where the parts are listed and the joining is asked for. Joining them on
   * import made the importer second-guess what it was given -- and it
   * guessed "Dune Part 1" and "Dune Part 2" were one book. */
  for (const file of loose) queue.push({ file, name: file.name, folder: '' });

  /* Pictures picked together are the pages of one comic. September read
   * each one as text, so a chapter folder of pages became a shelf of books
   * full of mojibake. */
  if (pictures.length) {
    queue.push({
      pictures: true,
      parts: pictures,
      name: `${pictures.length} page${pictures.length === 1 ? '' : 's'}`,
      folder: '',
      fingerprint: `pictures:${pictures.length}:${pictures.reduce((n, p) => n + (p.size || 0), 0)}:${pictures[0].name}`,
    });
  }


  /* Runs of chapter files, noticed but not acted on.
   *
   * Each one is imported as the book it is, as it always was. But a web novel
   * saved a page per chapter comes out as forty one-chapter books, and the
   * place that joins them is Build -- which is worth saying, once, rather than
   * leaving somebody to discover it. Names only: nothing is read for this. */
  results.chapterRuns = planBooks(queue
    .filter((entry) => !entry.pictures)
    .map((entry) => ({ name: entry.name, path: entry.folder ? `${entry.folder}/${entry.name}` : entry.name })))
    .filter((step) => step.kind === 'chapters' && step.items.length >= 3)
    .map((step) => ({ title: step.title, count: step.items.length }));

  for (let i = 0; i < queue.length; i++) {
    if (results.stopped) break;
    if (stopNow()) { results.stopped = queue.length - i; break; }
    const entry = queue[i];
    // Filed in the folder the shelf was open at, if it was open at one. Only
    // what is new: a book already on the shelf stays where it is.
    const folder = filedUnder(transient ? '' : into, entry.folder);
    const name = entry.name || entry.file?.name || 'book';
    onProgress?.(`Reading ${name}`, i / queue.length, i, queue.length);

    const format = entry.pictures ? 'PICTURES' : formatOf(name);
    /* A .cbr comic packed inside an archive: unpacked when its turn comes,
     * like the rest of what is in there, and read as the comic it is. */
    if (format === 'CBR' && !entry.unpacked) {
      try {
        const source = entry.file || new File([await entry.read()], name);
        entry.file = await isRar(source).catch(() => true)
          ? await rarToZip(source, (fraction) => onProgress?.(`Unpacking ${name}`, (i + fraction) / queue.length, i, queue.length))
          : new File([source], zipNameFor(name));
        entry.as = entry.file.name;
        entry.unpacked = true;
      } catch (error) {
        results.failed.push({ name, reason: error.message || 'Could not be unpacked' });
        continue;
      }
    }
    if (UNSUPPORTED_REASON[format]) {
      results.failed.push({ name, reason: UNSUPPORTED_REASON[format] });
      continue;
    }

    try {
      // A file the user picked twice is the same book, not a second copy.
      const fingerprint = entry.fingerprint || `${name}:${entry.file?.size}`;
      /* Only a copy you can actually see counts as already having it.
       *
       * Every copy with this fingerprint counted -- including one in the Bin.
       * Since deleting became binning, deleting a zip's books and importing
       * the zip again skipped every one of them as a duplicate and reported
       * "0 books added" with a tick: an import that did nothing and said it
       * had worked. September deleted for good, so it never met this.
       *
       * A copy in the Bin is replaced by the fresh import -- the file was
       * picked again, which is asking for it. A copy only passing through,
       * opened from a file manager, is not on the shelf either. A copy that
       * is on the shelf, or in the Vault, is skipped, and the result says so
       * rather than counting it as nothing. */
      /* The same book can arrive as a different file: one this app wrote out
       * and is now being given back. Those carry the identity of the file the
       * book first came from (see exportId in epub.js), so a copy is found by
       * that as well as by its own name and size -- either way round. */
      const copies = [
        ...await store.byIndex('books', 'fingerprint', fingerprint),
        ...(await exportedFrom()).get(fingerprint) || [],
      ];
      let kept = copies.find((book) => !book.binnedAt && !book.transient && !book.importing);
      /* A text file imported before text was read properly is replaced, not
       * kept: it came in as one enormous paragraph that froze the phone, and
       * picking the file again is the only way to get it read right. */
      if (kept && await outgrownText(kept)) {
        await destroyBooks([kept.id]);
        results.reread = (results.reread || 0) + 1;
        kept = null;
      }
      if (kept) {
        if (kept.inVault) results.inVault = (results.inVault || 0) + 1;
        else results.already = (results.already || 0) + 1;
        if (!results.existing) results.existing = [];
        results.existing.push(kept.id);
        continue;
      }
      const binned = copies.filter((book) => book.binnedAt);
      if (binned.length) {
        await destroyBooks(binned.map((book) => book.id));
        results.replaced = (results.replaced || 0) + binned.length;
      }

      // Extracted only now, and only this one.
      const readAt = performance.now();
      const raw = entry.pictures
        ? null
        : (entry.file || new File([await entry.read()], name));
      /* Re-wrapped, not re-read: a File built from a Blob references the same
       * bytes, so this costs a name and nothing else. */
      const named = (f) => (entry.as && entry.as !== f.name
        ? new File([f], entry.as, { type: f.type })
        : f);
      const file = raw ? named(raw) : null;
      spent.read += performance.now() - readAt;
      const bookAt = performance.now();

      /* The book row is created first so images can be written as they are
         extracted rather than piling up in memory. A heavily illustrated book
         is well over a hundred megabytes of blobs, and holding all of them
         until the parse finished is what killed the app partway through a
         shelf. `importing` marks it incomplete until the rest lands. */
      const bookId = await store.add('books', {
        title: name, fingerprint, folder, importing: true, transient,
        addedAt: Date.now(), lastReadAt: null, finishedAt: null,
        percent: 0, inVault: false, tags: [],
      });

      let parsed;
      try {
        const buffered = [];
        const flush = async () => {
          if (buffered.length) await store.putAll('images', buffered.splice(0));
        };

      const parseAt = performance.now();
        const progress = (p) =>
          onProgress?.(`Parsing ${name}`, (i + p) / queue.length, i, queue.length);
        const onImage = async (record) => {
          buffered.push({ bookId, ...record });
          // Written in batches: one transaction per image is as wasteful as
          // holding them all, just in the other direction.
          if (buffered.length >= 12) await flush();
        };
        parsed = entry.pictures
          ? await parsePictures(entry.parts, progress, { onImage })
          : await withRescue(raw,
            (readable) => parse(named(readable), progress, { onImage, prefix: entry.prefix ?? null }),
            rescue);
        await flush();
        spent.parse += performance.now() - parseAt;
      } catch (error) {
        // No half-imported book left on the shelf.
        await store.deleteBook(bookId).catch(() => {});
        throw error;
      }

      /* Written out by this app from a book that is already here: the same
       * book, not another one. Only knowable once the file has been read,
       * since it is the file's own identifier that says so. */
      if (parsed.sourceId) {
        const same = [
          ...(await store.byIndex('books', 'fingerprint', parsed.sourceId)),
          ...(await exportedFrom()).get(parsed.sourceId) || [],
        ].filter((book) => book.id !== bookId);
        /* The same book by its name or its length too, not by that identity
         * alone: books built side by side once shared one ("built:<time>"),
         * and a file written out of one was taken for the other -- said to be
         * on the shelf as a book it is not. */
        const like = (book) => sameTitle(book.title, parsed.title)
          || (book.chapterCount != null && book.chapterCount === parsed.chapters.length);
        const here = same.find((book) => !book.binnedAt && !book.transient && !book.importing && like(book));
        if (here) {
          await store.deleteBook(bookId);
          if (here.inVault) results.inVault = (results.inVault || 0) + 1;
          else results.already = (results.already || 0) + 1;
          if (!results.existing) results.existing = [];
          results.existing.push(here.id);
          continue;
        }
        const binned = same.filter((book) => book.binnedAt && like(book));
        if (binned.length) {
          await destroyBooks(binned.map((book) => book.id));
          results.replaced = (results.replaced || 0) + binned.length;
        }
      }

      await store.put('books', {
        id: bookId,
        sourceId: parsed.sourceId || null,
        title: parsed.title,
        author: parsed.author,
        series: parsed.series,
        seriesIndex: parsed.seriesIndex,
        lang: parsed.lang,
        format: parsed.format,
        coverBlob: parsed.coverBlob,
        // Recorded so a redraw can tell one cover from another without
        // reading the Blob back; see coverUrlFor.
        coverBytes: parsed.coverBlob?.size ?? null,
        words: parsed.words,
        chapterCount: parsed.chapters.length,
        imageCount: parsed.imageCount ?? parsed.images.length,
        tocSource: parsed.tocSource,
        fingerprint,
        folder,
        importing: false,
        transient,
        addedAt: Date.now(),
        lastReadAt: null,
        finishedAt: null,
        percent: 0,
        inVault: false,
        tags: [],
      });
      if (parsed.sourceId) fromExports = null;   // one more to know about

      // One transaction rather than one per chapter: a long book has hundreds
      // of them, and a transaction apiece is what made importing a shelf take
      // minutes.
      const writeAt = performance.now();
      await store.putAll('chapters', parsed.chapters.map((c) => ({ bookId, ...c })));
      const writeMs = performance.now() - writeAt;
      spent.write += writeMs;

      /* Bookkeeping, kept from failing the book it is about.
       *
       * By here the book is written and whole. A slip in recording how long
       * it took -- which is what this is -- used to land in the catch below,
       * report the book as failed, and leave it on the shelf anyway. */
      try {
        perBook.push({
          name,
          format: parsed.format || null,
          bytes: file ? file.size : entry.parts.reduce((n, part) => n + (part.size || 0), 0),
          chapters: parsed.chapters.length,
          images: parsed.imageCount || 0,
          words: parsed.words || 0,
          ms: Math.round(performance.now() - bookAt),
          writeMs: Math.round(writeMs),
        });
      } catch (error) {
        console.warn('Could not record the import of', name, error);
      }
      /* Anything a backup restored before this book was here -- its blur,
       * its folder, its place, its marks -- arrives with it now. */
      try {
        const fresh = await store.get('books', bookId);
        if (fresh && await store.restorePending(fresh)) results.restored = (results.restored || 0) + 1;
      } catch (error) {
        console.warn('Could not restore what a backup held for', name, error);
      }
      results.added += 1;
      // Named, so a result can say which book -- two imports finishing
      // together are otherwise two identical "1 book added" lines.
      if (!results.titles) results.titles = [];
      results.titles.push(parsed.title || name);
      // Read, but already ruined before it got here; see looksDamaged.
      if (parsed.damaged) {
        if (!results.damaged) results.damaged = [];
        results.damaged.push(parsed.title || name);
      }
    } catch (error) {
      results.failed.push({ name, reason: error.message || 'Could not be parsed' });
    }
  }

  results.elapsedMs = Date.now() - started;
  results.spent = spent;

  // Kept so one import can be compared with the next, which is the only way
  // to tell whether a change to the importer actually helped.
  if (results.added) {
    // Kept as a short history rather than only the latest, so a change to the
    // importer can be judged against what came before it.
    const settings = await store.settings();
    const history = [...(settings.importHistory || [])].slice(-9);
    history.push({
      at: Date.now(),
      books: results.added,
      ms: results.elapsedMs,
      spent: { ...spent },
      slowest: perBook.slice(0, 3),
    });

    await store.saveSettings({
      importHistory: history,
      lastImport: {
        at: Date.now(),
        books: results.added,
        ms: results.elapsedMs,
        spent,
        // Slowest first: the top of this list is where any further work
        // belongs, and the rest is context for judging it.
        perBook: perBook.sort((a, b) => b.ms - a.ms).slice(0, 40),
      },
    });
  }

  onDone?.(results);
  return results;
}

/* ── shelf rendering ──────────────────────────────────────────────────── */

const DENSITY_ICONS = {
  2: '<rect x="3" y="4" width="8" height="16"/><rect x="13" y="4" width="8" height="16"/>',
  3: '<rect x="2" y="5" width="5" height="14"/><rect x="9" y="5" width="5" height="14"/><rect x="16" y="5" width="5" height="14"/>',
  4: '<rect x="2" y="6" width="4" height="12"/><rect x="7" y="6" width="4" height="12"/><rect x="12" y="6" width="4" height="12"/><rect x="17" y="6" width="4" height="12"/>',
};

/**
 * A book as it looks on the shelf, for use outside the shelf.
 *
 * Search results were a list of names, and a name is not how anyone
 * recognises a book they own -- the cover is. This is the same tile, without
 * the selection and long-press machinery that only the shelf needs.
 */
export function bookTile(book, onOpen, onLongPress = null) {
  return tile(book, onOpen, onLongPress, null, false);
}

/* Shared by every tile, not kept on one: selecting redraws the shelf, so the
 * tap that ends a long press lands on the new tile drawn in the old one's
 * place, which would otherwise know nothing of the press. */
let heldAt = 0;
const justHeld = () => Date.now() - heldAt < 800;

/* Books being picked for Build from the shelf: each tile's place in the
 * build, as a number in its corner. Set by the shell while picking. */
let buildOrder = null;   // Map(book id -> { place, already })
export function setBuildOrder(order) { buildOrder = order || null; }

/* Books whose download was paused or stopped short, with the rest still to
 * come (a leftover, or a queued book carrying it on): marked on the cover. */
/* Each with how many chapters are still to come, for its mark to fill by. */
let unfinished = new Map();   // book id -> chapters still to come
export function setUnfinished(left) { unfinished = left instanceof Map ? left : new Map((left || []).map((id) => [id, 0])); }

/** How far a book is, by its chapters had and still to come: what its mark's tray fills to. */
export function unfinishedDone(have, left) {
  const total = (Number(have) || 0) + (Number(left) || 0);
  return total > 0 ? Math.min(1, Math.max(0, (Number(have) || 0) / total)) : 0;
}

/* The download mark, twice over: faint, and over it the same mark in the
 * theme's own colours, shown from the bottom up as far as the book has come. */
const MARK = '<path d="M12 3.6v11.2M7.4 10.4l4.6 4.6 4.6-4.6M4.4 14.6v4.9h15.2v-4.9"/>';
const unfinishedMark = (book) => {
  // A book being made now: as far as its record says it has got.
  const making = !unfinished.has(book.id) && book.building;
  const have = making ? book.building.at?.chapters || 0 : book.chapters || 0;
  /* Still to come: the website's chapters less those come so far in this
   * part -- not less every chapter the book has, which (a book carried on
   * after a pause already had some) left it at nothing to come too early. */
  const came = book.building?.at?.came;
  const left = making
    ? Math.max(0, (book.building.webParts || []).reduce((sum, part) => sum + (part.links?.length || 0), 0) - (Number.isFinite(came) ? came : have))
    : unfinished.get(book.id);
  const done = unfinishedDone(have, left);
  const id = `uf-${String(book.id).replace(/[^\w-]/g, '')}`;
  return `<span class="tile-unfinished" role="img" aria-label="Not finished downloading: ${Math.round(done * 100)}%" data-have="${have}" style="--done:${done.toFixed(3)}">`
    + `<svg class="mark-base" viewBox="0 0 24 24">${MARK}</svg>`
    + `<svg class="mark-fill" viewBox="0 0 24 24"><defs>${gradientSvg(id, 'mark')}</defs>`
    + `<g stroke="url(#${id})">${MARK}</g></svg></span>`;
};

function tile(book, onOpen, onLongPress, selection, selecting) {
  const coverUrl = shelfCoverUrl(book);
  const placed = buildOrder?.get(book.id);
  const node = document.createElement('button');
  node.className = selection?.has(book.id) ? 'tile selected' : 'tile';
  if (book.bundle) node.classList.add('bundled');
  node.dataset.book = String(book.id);
  // Downloading now: its queue job's, so the mark can be filled in place as chapters come (app.js, markUnfinished).
  if (isDownloading(book)) {
    node.dataset.downloading = '';
    if (book.queueJob != null) node.dataset.job = String(book.queueJob);
  }
  // A cover you would rather not have on screen. Nothing is changed in the
  // file; it is the tile that is blurred.
  if (book.coverBlur) node.dataset.blur = '';
  node.innerHTML = `
    <span class="tile-cover">
      ${coverUrl
        ? `<img src="${coverUrl}" alt="${escape(book.title)}" loading="lazy" decoding="async">`
        : `<span class="tile-title">${escape(displayTitle(book))}</span>`}
      ${unfinished.has(book.id) || (book.importing && book.building) ? unfinishedMark(book) : ''}
      <span class="tile-badge">${escape(book.format || '?')}</span>
      ${placed ? `<span class="tile-order${placed.already ? ' already' : ''}">${placed.place}</span>` : ''}
      <span class="tile-bar"><span style="width:${Math.round((book.percent || 0) * 100)}%"></span></span>
      ${selecting ? '<span class="tile-check"><svg viewBox="0 0 24 24" fill="none"><path d="M5 12l5 5L19 7"/></svg></span>' : ''}
      ${book.bundle
        ? `<span class="tile-bundle" title="${book.bundle.length} editions"><img src="img/bundle.png" alt="Editions: ">${book.bundle.length}</span>`
        : ''}
    </span>
    <span class="tile-name${isTranslatedTitle(book) ? ' translated-text' : ''}">${escape(displayTitle(book))}</span>
    <span class="tile-meta">${escape(cleanAuthor(book.author))}</span>`;

  /* The tap that ends a long press is part of the long press.
   *
   * Android decides for itself what counts as a long press, and its delay
   * can be set longer than this one's half second -- in which case lifting
   * the finger after the book was selected also arrives as a tap, and the tap
   * deselected it again: selection mode on, nothing selected, and every
   * action greyed out. So the one tap that follows a long press is let go. */
  node.addEventListener('click', () => {
    if (justHeld()) { heldAt = 0; return; }
    onOpen(book);
  });

  if (!onLongPress) return node;

  // Long press starts selection. Later taps, while selecting, toggle rather
  // than open -- which is also what makes a second tap deselect.
  let timer = null;
  node.addEventListener('touchstart', () => {
    heldAt = 0;
    timer = setTimeout(() => {
      timer = null;
      heldAt = Date.now();
      onLongPress(book, node);
    }, 500);
  }, { passive: true });
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  /* Lifting the finger after a long press is not a tap. The press may have
   * opened a menu under the finger, and the tap the browser would make of it
   * lands on that menu's backdrop and shuts it again before it is seen. */
  node.addEventListener('touchend', (e) => {
    cancel();
    if (justHeld() && e.cancelable) e.preventDefault();
  });
  node.addEventListener('touchmove', cancel, { passive: true });

  return node;
}

/** Scraped EPUBs routinely carry a literal "<unknown>" as the author. */
function cleanAuthor(author) {
  const value = (author || '').trim();
  if (!value || /^<?unknown>?$/i.test(value) || value === '---') return '—';
  return value;
}

const escape = (s) => String(s ?? '').replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let lastHandlers = {};

/* URLs for the covers currently on screen. Released and re-minted on every
   render: holding them forever would leak one per cover per refresh. */
/* Cover URLs, kept between renders.
 *
 * They used to be released and re-minted on every render, so each refresh
 * meant the browser decoding a hundred and forty images again -- and until
 * they landed, every tile was a placeholder rectangle. That is the bright
 * flash: not a transition, just the shelf briefly having no covers on it.
 *
 * The signature comes off the book record rather than the Blob: a stored Blob
 * comes back from IndexedDB as a new object every time, so identity is no
 * use, and not every platform hands back one that still reports its size.
 */
const covers = urlCache();
const coverUrlFor = (book) =>
  covers.url(book.id, book.coverBlob, book.coverBytes ?? book.coverBlob?.size);

/* The shelf's covers small. A tile a few hundred pixels wide was given the
 * whole cover -- often over a thousand across -- and a shelf of six hundred
 * books held six hundred of them decoded. Each book gets a copy 360 across,
 * made once in the quiet and kept with it (coverThumb, for the cover it was
 * made from: coverThumbOf); a cover changed is a copy made again. A cover
 * already small is its own ('self'). The cover itself is unchanged: the
 * book's page, the reader and every export use it, never the copy. */
export const THUMB_WIDTH = 360;
const THUMB_SMALL_BYTES = 60 * 1024;
const coverSign = (book) => book.coverBytes ?? book.coverBlob?.size ?? null;
export const thumbFits = (book) => book.coverThumb != null && coverSign(book) != null && book.coverThumbOf === coverSign(book);
const thumbs = urlCache();
export function shelfCoverUrl(book) {
  if (thumbFits(book) && book.coverThumb !== 'self') return thumbs.url(book.id, book.coverThumb, `t${book.coverThumbOf}`);
  if (book.coverBlob && !thumbFits(book) && !inMotion(book)) queueThumb(book);
  return coverUrlFor(book);
}
/* A book still being imported or downloaded is written to as it goes: its
 * copy waits until it has landed (the shelf asks again then). */
const inMotion = (book) => !!(book.importing || book.transient);

const thumbQueue = new Map();
let thumbing = false;
function queueThumb(book) {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return;
  thumbQueue.set(book.id, coverSign(book));
  if (!thumbing) { thumbing = true; setTimeout(nextThumb, 1500); }
}
/** One cover made small, from its blob: a Blob, 'self' (small already), or null. */
export async function makeThumb(blob) {
  if (!blob || typeof createImageBitmap !== 'function') return null;
  if (blob.size <= THUMB_SMALL_BYTES) return 'self';
  // Decoded straight to the small size: the full cover is never held decoded.
  const bitmap = await createImageBitmap(blob, { resizeWidth: THUMB_WIDTH, resizeQuality: 'high' });
  const canvas = document.createElement('canvas');
  try {
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    const as = (type) => new Promise((resolve) => canvas.toBlob(resolve, type, 0.85));
    const small = (await as('image/webp')) || (await as('image/jpeg'));
    return small && small.size < blob.size ? small : 'self';
  } finally {
    bitmap.close?.();
    canvas.width = 0;
    canvas.height = 0;
  }
}

/* Covers made small wait while many books are written out (app.js
 * exportMany): an export is the app's largest use of memory, and the two
 * together are where it runs short. Taken up again after. */
let thumbsHeld = false;
export function holdThumbs(on) {
  thumbsHeld = !!on;
  if (!thumbsHeld && thumbQueue.size && !thumbing) { thumbing = true; setTimeout(nextThumb, 1500); }
}
async function nextThumb() {
  const next = thumbQueue.entries().next();
  if (next.done || document.hidden || thumbsHeld) { thumbing = false; return; }
  const [id, sign] = next.value;
  thumbQueue.delete(id);
  try {
    const book = await store.get('books', id);
    if (book?.coverBlob && !inMotion(book) && coverSign(book) === sign && !thumbFits(book)) {
      const thumb = await makeThumb(book.coverBlob);
      // Written onto the book as it is by then, in one go: whatever else was
      // written to it while the copy was made stays written.
      const kept = thumb && await store.update('books', id, (fresh) =>
        (inMotion(fresh) || coverSign(fresh) !== sign ? null
          : { ...fresh, coverThumb: thumb, coverThumbOf: sign }));
      if (kept) {
        // On the shelf now: shown small at once.
        const img = document.querySelector(`.tile[data-book="${id}"] .tile-cover img`);
        if (img && thumb !== 'self') img.src = thumbs.url(id, thumb, `t${sign}`);
      }
    }
  } catch { /* a cover that will not decode keeps showing whole */ }
  setTimeout(nextThumb, 120);
}

/* Translated titles, keyed by book id. Held here rather than written into the
   DOM after the fact: the shelf tile has no title element when a book has
   cover art, so patching it silently did nothing. */
const titles = new Map();
export const displayTitle = (book) => titles.get(book.id) || book.title;
/** Whether the title on screen is a machine translation rather than the
 *  book's own. Used to mark it, so the two are never mistaken. */
export const isTranslatedTitle = (book) => titles.has(book.id);

const EMPTY_NOTE = 'EPUB, MOBI, AZW3, PDF, CBZ, CBR, TXT, HTML, Markdown and FB2. Drop in a .zip or .rar and it is unpacked (archives inside it too, three deep), with the folders inside kept as folders here.';

/** The books the shelf drew last, bundles opened out: what "select all"
 *  selects, so it never reaches a book that is not on screen. */
export let shownOnShelf = new Set();

export async function renderShelf(handlers) {
  lastHandlers = handlers;
  const { onOpen, onLongPress, selection, selecting, folder } = handlers;
  const settings = await store.settings();
  const all = await store.all('books');

  // Vault contents stay out of the shelf until the vault is unlocked. The
  // same filter is applied in search, the reel and the stats totals.
  // A hard kill during import leaves a row with no chapters behind it. It is
  // not a book yet, so it does not belong on the shelf.
  /* A novel downloading now is on the shelf from its first chapter -- its
   * cover, in its folder, washed grey with the mark filling as it comes --
   * not only once it is paused or done. (Queued and not yet begun, it has no
   * book.) The book it carries on, while it does, is not shown beside it:
   * the same novel twice. Anything else still being read in is not a book yet. */
  const carriedOn = new Set(all.filter(isDownloading)
    .flatMap((b) => (b.builtFrom || []).map((part) => part.bookId).filter((id) => id != null)));
  let visible = all.filter((b) =>
    (!b.importing || isDownloading(b)) && !carriedOn.has(b.id)
    && !b.transient && !b.binnedAt && (!b.inVault || vaultUnlocked));
  indexBookNames(visible);

  // The main shelf leaves out hidden folders. Opened from Folders, a folder
  // shows what is in it, hidden or not -- that is the way in.
  const hidden = hiddenFolderList(settings);
  const kept = folder == null ? visible.filter((b) => offShelf(b, hidden)).length : 0;
  if (kept) visible = visible.filter((b) => !offShelf(b, hidden));

  // Filtered to one folder, and to anything nested under it.
  if (folder != null) {
    visible = visible.filter((b) => folder === ''
      ? !b.folder
      : b.folder === folder || (b.folder || '').startsWith(`${folder}/`));
  }

  // Collapsed first, then sorted: a bundle is one entry on the shelf, so it
  // sorts like one -- including on how many editions it holds.
  const sorted = sortBooks(
    collapseBundles(visible, settings.sort.group), settings.sort.keys);
  // Which tile shows each book: its own, or its bundle's.
  tileOf = new Map();
  for (const book of sorted) {
    tileOf.set(book.id, book.id);
    for (const member of book.bundle || []) tileOf.set(member.id, book.id);
  }
  const groups = groupBooks(sorted, settings.sort.group);

  const shelf = el('shelf');
  const empty = el('library-empty');
  shelf.innerHTML = '';
  shelf.style.setProperty('--cols', settings.columns);
  shelf.className = `shelf cols-${settings.columns}`;

  empty.hidden = visible.length > 0;
  // Not "no books yet" when there are books, only none on the shelf.
  el('library-empty-title').textContent = kept ? 'Nothing on the shelf' : 'No books yet';
  el('library-empty-note').textContent = kept
    ? `${kept} book${kept === 1 ? ' is' : 's are'} in folders hidden from the shelf. They are under Folders.`
    : EMPTY_NOTE;
  el('library-empty').querySelector('[data-import]').hidden = !!kept;
  shownOnShelf = new Set(visible.map((b) => b.id));

  const flat = [];
  const collect = (nodes, depth) => {
    for (const group of nodes) {
      if (group.books.length) flat.push(group);
      if (group.children.length) collect(group.children, depth + 1);
    }
  };
  collect(groups, 0);

  if (settings.sort.group.length) {
    for (const group of flat) {
      const head = document.createElement('div');
      head.className = 'list-head';
      head.style.gridColumn = '1 / -1';
      head.innerHTML = `<span>${escape(group.label)}</span><span>${group.count}</span>`;
      shelf.appendChild(head);
      for (const book of group.books) shelf.appendChild(tile(book, onOpen, onLongPress, selection, selecting));
    }
  } else {
    for (const book of sorted) shelf.appendChild(tile(book, onOpen, onLongPress, selection, selecting));
  }

  const shelves = new Set(sorted.map((b) => b.series).filter(Boolean)).size;
  const reading = sorted.filter((b) => statusOf(b) === 'reading').length;
  // A bundle of editions is one title, as on the tiles above (see countWorks).
  const titles = countWorks(visible);
  el('library-counts').textContent = titles
    ? `${titles} title${titles === 1 ? '' : 's'} · ${shelves} series · ${reading} reading`
    : 'No books yet';

  el('sort-summary').textContent = sortSummary(settings.sort.keys);
  el('group-title').textContent = folder != null
    ? (folder || 'Unfiled')
    : settings.sort.group.length
    ? settings.sort.group.map((g) => GROUP_LEVELS[g]).join(' → ')
    : 'All books';
  el('group-count').textContent = `${visible.length} shown`;
  el('density-icon').innerHTML = DENSITY_ICONS[settings.columns];

  // Only after the render, so a cover still on screen is never revoked.
  covers.forget(new Set(visible.map((b) => b.id)));

  await renderContinueCard(sorted, onOpen);
  await renderViewChips(folder);
  applyTitleTranslations(sorted, settings);
}

/* ── a book named in a notice ─────────────────────────────────────────────
 * Notices name a book in quotes -- “My Wife is the Demonic Cult Leader” is
 * done. A name in quotes that is a book's here becomes a way to it on the
 * shelf (app.js goToBookOnShelf). Only books that are on it, or in a folder
 * of it: not one in the Bin, nor one in the Vault while it is locked -- a
 * notice is no way into the Vault. A name shared by several books is the one
 * read, or else added, last. */
let namedBooks = new Map();
let tileOf = new Map();
const nameKey = (text) => String(text || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

function indexBookNames(books) {
  const named = new Map();
  const lately = (book) => Math.max(book.lastReadAt || 0, book.addedAt || 0);
  for (const book of books) {
    for (const name of new Set([book.title, displayTitle(book)].map(nameKey))) {
      if (!name) continue;
      const had = named.get(name);
      if (!had || lately(book) > lately(had)) named.set(name, book);
    }
  }
  namedBooks = new Map([...named].map(([name, book]) => [name, { id: book.id, inVault: !!book.inVault }]));
}

/** The books afresh, for a notice painted before the shelf was ever drawn. */
export async function refreshBookNames() {
  const all = await store.all('books');
  indexBookNames(all.filter((b) => (!b.importing || isDownloading(b)) && !b.transient && !b.binnedAt && (!b.inVault || vaultUnlocked)));
}

/**
 * A notice's words in pieces: plain, and a book's name (with its id) where a
 * name in quotes is a book's. The quotes stay plain; only the name is the way.
 */
export function bookNamesIn(text) {
  const words = String(text ?? '');
  const parts = [];
  let from = 0;
  for (const match of words.matchAll(/“([^“”]{1,300})”/g)) {
    const named = namedBooks.get(nameKey(match[1]));
    // The Vault locked since the names were taken: its books are no names here.
    if (!named || (named.inVault && !vaultUnlocked)) continue;
    const id = named.id;
    const start = match.index + 1;
    if (start > from) parts.push({ text: words.slice(from, start) });
    parts.push({ text: match[1], book: id });
    from = start + match[1].length;
  }
  if (from < words.length || !parts.length) parts.push({ text: words.slice(from) });
  return parts;
}

/** The folder the shelf must show for a book to be on it: as it is, the main shelf, or the hidden folder it is in. */
export function folderShowing(book, folder, settings) {
  const where = book.folder || '';
  if (folder != null && (folder === '' ? !where : where === folder || where.startsWith(`${folder}/`))) return folder;
  return offShelf(book, hiddenFolderList(settings)) ? where : null;
}

/**
 * The book's tile on the shelf as drawn, brought to the middle of the
 * screen -- most of the way at once, the last of it glided, so a book six
 * hundred down is there in a moment and still seen arriving -- and lit
 * briefly. False when it is not on the shelf as drawn.
 */
export function revealBook(id) {
  const shown = tileOf.get(id) ?? id;
  // A book's number, in quotes: nothing in it to escape.
  if (!/^\d+$/.test(String(shown))) return false;
  const tile = document.querySelector(`#shelf .tile[data-book="${shown}"]`);
  if (!tile) return false;
  let scroller = tile.parentElement;
  while (scroller && scroller !== document.body) {
    const style = getComputedStyle(scroller);
    if (/(auto|scroll)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight) break;
    scroller = scroller.parentElement;
  }
  if (!scroller || scroller === document.body) scroller = document.scrollingElement || document.documentElement;
  const view = scroller === document.scrollingElement ? window.innerHeight : scroller.clientHeight;
  const top = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
  const box = tile.getBoundingClientRect();
  const goal = Math.max(0, Math.min(scroller.scrollHeight - view,
    scroller.scrollTop + (box.top - top) - (view - box.height) / 2));
  const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const far = goal - scroller.scrollTop;
  if (!calm && Math.abs(far) > view) scroller.scrollTop = goal - Math.sign(far) * view * 0.8;
  if (calm || typeof scroller.scrollTo !== 'function') scroller.scrollTop = goal;
  else scroller.scrollTo({ top: goal, behavior: 'smooth' });
  tile.classList.remove('found');
  void tile.offsetWidth;
  tile.classList.add('found');
  setTimeout(() => tile.classList.remove('found'), 1800);
  return true;
}

/** Saved views are filter, sort and group snapshots kept as chips above the
 *  control strip. Tapping one applies it; holding one deletes it. */
async function renderViewChips(folder) {
  const host = el('view-chips');
  const views = await store.all('views');
  host.innerHTML = '';
  host.hidden = views.length === 0 && folder == null;

  /* A filter that survives a relaunch needs a way out that is visible from
     the shelf. Without one, "why can I only see nine books" is answered two
     screens away. */
  if (folder != null) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.setAttribute('aria-pressed', 'true');
    chip.style.textTransform = 'none';
    chip.textContent = `${folder || 'Unfiled'}  ✕`;
    chip.onclick = () => lastHandlers.onClearFolder?.();
    host.appendChild(chip);
  }

  for (const view of views) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.textContent = view.name;
    chip.onclick = async () => {
      await store.saveSettings({ sort: view.rules });
      renderShelf(lastHandlers);
    };

    let timer = null;
    chip.addEventListener('touchstart', () => {
      timer = setTimeout(async () => {
        timer = null;
        await store.del('views', view.id);
        renderViewChips();
      }, 550);
    }, { passive: true });
    const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
    chip.addEventListener('touchend', cancel);
    chip.addEventListener('touchmove', cancel, { passive: true });

    host.appendChild(chip);
  }
}

async function renderContinueCard(books, onOpen) {
  const card = el('continue-card');

  // Anything opened and not finished, most recent first. The old rule also
  // demanded progress above zero, which meant the book you opened a minute
  // ago was not the one offered until you had turned a page -- so "last
  // opened" and "continue reading" disagreed.
  // Anything opened and not put aside. A book marked finished, dropped or on
  // hold is not what you want offered next, whatever its dates say.
  /* Read, not merely opened. It followed the last book opened, page turned
   * or not -- so a book opened by accident, or to look at its cover, took
   * the card from the one being read. Only reading counts now: a page
   * turned, or scrolled past (markRead). */
  const openedAt = (b) => b.lastReadAt || 0;
  const candidates = books
    .filter((b) => openedAt(b) && !['finished', 'dropped', 'onHold'].includes(statusOf(b)))
    .sort((a, b) => openedAt(b) - openedAt(a));

  // Hidden entirely when nothing is in progress. It is never shown empty.
  if (!candidates.length) { card.hidden = true; return; }

  const book = candidates[0];
  // A bundle carries on in the edition read last, wherever that was.
  const edition = book.bundle?.find((member) => member.id === book.readEdition) || book;
  const position = await store.get('positions', edition.id);
  const coverUrl = coverUrlFor(book);

  card.hidden = false;
  el('continue-title').textContent = displayTitle(book);
  el('continue-title').classList.toggle('translated-text', isTranslatedTitle(book));
  /* The cover as a picture rather than a background, so a blurred one can
   * be blurred here too. It was the one place a blurred book still showed
   * its cover -- at the top of the shelf, above every tile that hid it. */
  const cover = el('continue-cover');
  cover.style.backgroundImage = '';
  cover.innerHTML = coverUrl ? `<img src="${coverUrl}" alt="">` : '';
  card.toggleAttribute('data-blur', !!book.coverBlur);
  el('continue-meta').textContent = position ? continueMeta(position, edition) : 'Not started';
  // The book's own progress as before (a series', for a series); the place's, only where that is not known.
  el('continue-bar').style.width = `${Math.round((known(book.percent) ? Math.min(1, book.percent) : progressOf(position, edition)) * 100)}%`;
  card.onclick = () => onOpen(edition);
}

/* How far through, as the Continue card says it. Only what is known: a place
 * saved while the reader could measure nothing (left, or the app put away)
 * held NaN for its total and its percentage -- "p. 317 of NaN · NaN%" -- or,
 * now, leaves them out. The chapter and the place in it were always right. */
const known = (value) => Number.isFinite(value) && value >= 0;
export function progressOf(position, book) {
  const fraction = known(position?.percent) ? position.percent : known(book?.percent) ? book.percent : 0;
  return Math.min(1, Math.max(0, fraction));
}
export function continueMeta(position, book) {
  const parts = [`Ch. ${(position.chapterIndex ?? 0) + 1}`];
  if (known(position.pageInBook) && position.pageInBook >= 1) {
    parts.push(known(position.totalPages) && position.totalPages >= position.pageInBook
      ? `p. ${position.pageInBook} of ${position.totalPages}`
      : `p. ${position.pageInBook}`);
  }
  if (known(position.percent) || known(book?.percent)) parts.push(`${Math.round(progressOf(position, book) * 100)}%`);
  return parts.join(' · ');
}

/**
 * Translated titles land after the shelf has drawn, not before it. A cached
 * one arrives in the same frame; an uncached one costs a round trip, and
 * blocking the shelf on that would mean staring at nothing.
 */
async function applyTitleTranslations(books, settings) {
  if (!settings.translateTitles) {
    if (!titles.size) return;
    titles.clear();
    return renderShelf(lastHandlers);
  }

  // Switched on but not usable. This returned silently before, which is
  // indistinguishable from translation being broken -- and it is the most
  // likely state to be in, because the engine needs setting up first.
  const state = translate.status();
  if (!state.configured) {
    lastHandlers.onNotice?.(state.unavailable
      ? 'Translation is unavailable in this build.'
      : 'Translation is on but no engine is set up — Settings, then Translate.');
    return;
  }
  const lang = settings.translateTarget;
  let changed = false;

  for (const book of books) {
    if (titles.has(book.id)) continue;
    try {
      // The language the title is written in, from its characters when the
      // book does not say -- or says wrong, as a scraped EPUB's "en" on a
      // Korean title does.
      const { results } = await translate.translateBatch(
        book.id, [{ field: 'title', text: book.title }], lang,
        translate.sourceFor(book, book.title));
      const value = results.get('title');
      if (value && value !== book.title) { titles.set(book.id, value); changed = true; }
    } catch (error) {
      // One title whose language cannot be told is that title left as it
      // is, not the end of the rest.
      if (/Could not tell what language|does not cover/i.test(error.message || '')) continue;
      // Swallowing this was the whole reason translation looked like it did
      // nothing: no key, no quota or -- most often -- no language pack, and
      // not a word about it. Reported once, then the loop stops rather than
      // failing forty more times.
      lastHandlers.onNotice?.(error.message);
      break;
    }
  }

  // One re-render at the end rather than forty DOM pokes, and it puts the
  // translated title in the continue card too.
  if (changed) await renderShelf(lastHandlers);
}

/* Folders kept off the main shelf.
 *
 * Blurring covers hides what is on them, but a shelf with a row of blurred
 * covers on it says plainly that something is being hidden. A hidden folder's
 * books are simply not on the shelf -- nor in the shelf's search, its "carry
 * on reading" card or its counts -- and are opened from Folders instead.
 *
 * Hiding a folder hides what is nested in it, as filing goes: "Private" takes
 * "Private/Old" with it.
 */
export const hiddenFolderList = (settings) =>
  Array.isArray(settings?.hiddenFolders) ? settings.hiddenFolders : [];

/** The hidden folder this folder is kept off the shelf by -- itself or one it
 *  sits in -- or null when it is on the shelf. */
export function hiddenBy(folder, hidden) {
  if (!folder) return null;
  for (const top of hidden) {
    if (folder === top || folder.startsWith(`${top}/`)) return top;
  }
  return null;
}

/** Whether this book stays off the main shelf. */
export const offShelf = (book, hidden) => hiddenBy(book.folder || '', hidden) !== null;

export async function setFolderHidden(folder, hide) {
  const hidden = hiddenFolderList(await store.settings()).filter((f) => f !== folder);
  if (hide) hidden.push(folder);
  await store.saveSettings({ hiddenFolders: hidden });
  return hidden;
}

/** Every folder currently in use, with how many books are in each. */
export async function folderCounts() {
  const books = await store.all('books');
  const counts = new Map();
  for (const book of books) {
    if (book.inVault && !vaultUnlocked) continue;
    if (book.binnedAt) continue;     // in the bin is not in a folder
    const folder = book.folder || '';
    counts.set(folder, (counts.get(folder) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

/* The vault gate, read by every list that must not leak a vault title before
   it is unlocked.
 *
 * It starts unlocked when no passphrase has been set, because a vault with no
 * lock on it is not a vault -- and the alternative was books vanishing with no
 * way to get them back: hidden from the shelf, and only listable from a screen
 * that first demands a passphrase which does not exist. */
export let vaultUnlocked = true;
export function setVaultUnlocked(value) { vaultUnlocked = value; }

/** Called at boot: locked only if there is something to unlock. */
/**
 * Clear out anything a crash left behind: a half-written import, or a book
 * that was only ever passing through and never got tidied up.
 */
export async function sweepUnfinishedImports() {
  const stale = (await store.all('books')).filter((b) => b.importing || b.transient);
  let gone = 0;
  for (const book of stale) {
    /* Still marked as landing, yet plainly landed -- or read: not half
     * written, but a finished book a stale copy put the mark back on (read,
     * then written whole over the book as it finished). Kept, and the mark
     * taken off; never deleted for it. A half-written one has none of this:
     * no count of its chapters (an import's or a download's, written as it
     * finishes; a build's or a join's), never opened, never read. */
    if (!book.transient && landed(book)) {
      await store.update('books', book.id, (fresh) => {
        if (!fresh.importing || fresh.transient) return null;
        delete fresh.importing;
        return fresh;
      });
      continue;
    }
    await store.deleteBook(book.id).catch(() => {});
    gone += 1;
  }
  return gone;
}

/** A book with what only a finished, or read, book has: never cleared as half written. */
export const landed = (book) => book.chapterCount != null || (book.chapters ?? 0) > 0
  || !!book.lastReadAt || !!book.lastOpenedAt || (book.percent ?? 0) > 0 || !!book.finishedAt;

export async function initVaultGate() {
  const settings = await store.settings();
  vaultUnlocked = !settings.vaultPassphrase;
  return vaultUnlocked;
}


/* ── merging ──────────────────────────────────────────────────────────────
 *
 * Several volumes read as one book.
 *
 * A serial arrives as a folder of files -- volume 1, volume 2, volume 10 --
 * and reading it means opening each in turn, losing your place at every
 * boundary and seeing progress reset to nothing twelve times over. Bundling
 * groups them on the shelf; this makes them a single book with one spine, one
 * position and one percentage.
 *
 * The volumes are left alone. Merging copies, so a merge that turns out badly
 * costs a delete rather than a re-import.
 */

/** 'Volume 2' before 'Volume 10', which plain text sorting gets backwards. */
export const naturalOrder = (a, b) => String(a || '').localeCompare(String(b || ''),
  undefined, { numeric: true, sensitivity: 'base' });

/* ── the bin ──────────────────────────────────────────────────────────────
 *
 * Deleting used to be final, and a book deleted by accident meant finding the
 * file again -- which for something downloaded a year ago often means not
 * getting it back at all. A mistap on a grid of covers is not a decision, and
 * it was being treated as one.
 *
 * So delete means "out of the way" and the bin is where "gone" happens. The
 * book keeps everything while it sits there: its chapters, its pictures, its
 * place, its marks. Nothing is actually freed until it is deleted from the
 * bin, which is the whole point of the second step -- the first one has to be
 * reversible to be worth having, and reversible means nothing was thrown away.
 */

export const isBinned = (book) => !!book?.binnedAt;

/** Two titles the same, give or take case, spacing and width. */
export const sameTitle = (a, b) => {
  const plain = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  return !!plain(a) && plain(a) === plain(b);
};

/**
 * Whether a book from a text file was imported by the old reading of text:
 * a chapter or a paragraph far bigger than one is now allowed to be (see
 * boundedChapters and splitLongParagraph in parse.js).
 */
async function outgrownText(book) {
  if (book.format !== 'TXT' && book.format !== 'MD') return false;
  const chapters = await store.byIndex('chapters', 'bookId', book.id);
  return chapters.some((chapter) => {
    const html = chapter.html || '';
    return html.length > 80 * 1024 || /<p>[^<]{6000}/.test(html);
  });
}

/* ── books kept twice ─────────────────────────────────────────────────────
 *
 * A library imported over itself held most books twice -- the book and its
 * copy, alike but for the file each came from: twice the room, a restore
 * unable to tell which was meant, every count doubled. Two books are the same
 * book here only if they are word for word: one title, as many words, as many
 * chapters (and both in the vault, or neither). Two downloads of a novel with
 * a chapter more in one, or a translation beside its original, are not.
 *
 * Of each such set one is kept, and the rest go to the Bin -- after what they
 * held is carried onto it: read further on, its place and its reading; its
 * bookmarks, its sessions in the log, its tags, a cover chosen for it.
 *
 * Bundles are decided as bundles. A bundle of editions kept twice (an English
 * book and its Korean raw, and copies of both together in a bundle of their
 * own) keeps one bundle whole: every set between the two keeps its book from
 * the same one -- read last, then the larger -- never one edition from each,
 * which would leave two halves. An edition only in the bundle going is moved
 * into the bundle kept, not binned with it. A book and its own copy in one
 * bundle: the copy goes, and if it led the bundle, the book kept leads it. */
const doubleKey = (book) => {
  if (!(book.words > 0) || !(book.chapterCount > 0)) return null;
  const title = String(book.title || '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  return title ? `${title}|${book.words}|${book.chapterCount}|${book.inVault ? 1 : 0}` : null;
};

/** Sets of books that are the same book, the one to keep first. */
export function findDoubles(books) {
  const live = books.filter((b) => onShelf(b) && !isDownloading(b));
  const byId = new Map(live.map((b) => [b.id, b]));
  const bundleOf = (book) => {
    const leader = book.bundleId != null ? byId.get(book.bundleId) : null;
    return leader && leader.bundleId === leader.id ? leader.id : null;
  };
  // A bundle's standing: read last (any edition), then how many editions, then the older.
  const bundles = new Map();
  for (const book of live) {
    const id = bundleOf(book);
    if (id == null) continue;
    const at = bundles.get(id) || { read: 0, size: 0 };
    at.read = Math.max(at.read, book.lastReadAt || 0);
    at.size += 1;
    bundles.set(id, at);
  }
  const rank = (book) => {
    const id = bundleOf(book);
    const bundle = id != null ? bundles.get(id) : null;
    return [bundle ? 1 : 0, bundle?.read || 0, bundle?.size || 0, -(id ?? 0),
      bundle && book.id === id ? 1 : 0, book.lastReadAt || 0, book.percent || 0, -book.id];
  };
  const before = (a, b) => {
    const x = rank(a); const y = rank(b);
    for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return y[i] - x[i];
    return 0;
  };
  const sets = new Map();
  for (const book of live) {
    const key = doubleKey(book);
    if (!key) continue;
    if (!sets.has(key)) sets.set(key, []);
    sets.get(key).push(book);
  }
  return [...sets.values()].filter((set) => set.length > 1).map((set) => set.slice().sort(before));
}

const READING = ['status', 'percent', 'lastReadAt', 'lastOpenedAt', 'finishedAt', 'heldAt', 'heldAutomatically'];

/**
 * Keep one of each set and put the rest in the Bin, carrying onto the one
 * kept what they held. @returns how many went to the Bin
 */
export async function removeDoubles(sets) {
  const going = new Set(sets.flatMap((set) => set.slice(1).map((b) => b.id)));
  if (!going.size) return 0;
  const events = await store.all('events');
  const fresh = async (id) => store.get('books', id);
  for (const set of sets) {
    const kept = await fresh(set[0].id);
    if (!kept) continue;
    for (const copy of set.slice(1)) {
      const gone = await fresh(copy.id);
      if (!gone) continue;
      // Read further on in the copy: its reading and its place.
      if ((gone.lastReadAt || 0) > (kept.lastReadAt || 0)) {
        for (const field of READING) {
          if (gone[field] === undefined) delete kept[field];
          else kept[field] = gone[field];
        }
        const place = await store.get('positions', gone.id);
        if (place) await store.put('positions', { ...place, bookId: kept.id });
      }
      kept.tags = [...new Set([...(kept.tags || []), ...(gone.tags || [])])];
      if (!kept.tags.length) delete kept.tags;
      if (gone.coverCustom && !kept.coverCustom && gone.coverBlob) {
        kept.coverBlob = gone.coverBlob;
        kept.coverBytes = gone.coverBytes;
        kept.coverCustom = true;
      }
      // Bookmarks and highlights, each once.
      const have = new Set((await store.byIndex('marks', 'bookId', kept.id)).map((m) => `${m.kind}:${m.chapterIndex}:${m.anchor}`));
      for (const mark of await store.byIndex('marks', 'bookId', gone.id)) {
        const sign = `${mark.kind}:${mark.chapterIndex}:${mark.anchor}`;
        if (have.has(sign)) continue;
        have.add(sign);
        const { id, ...row } = mark;
        await store.add('marks', { ...row, bookId: kept.id });
      }
      // Its sessions in the log, the kept book's now.
      for (const event of events) {
        if (event.bookId !== gone.id) continue;
        event.bookId = kept.id;
        await store.put('events', event);
      }
      // A bundle it led: led by the book kept, or its editions not going moved into the kept one's.
      if (gone.bundleId === gone.id) {
        const editions = (await store.all('books')).filter((b) => b.bundleId === gone.id && b.id !== gone.id && !going.has(b.id));
        const sameBundle = kept.bundleId === gone.id;
        const into = sameBundle || kept.bundleId == null ? kept.id : kept.bundleId;
        if (sameBundle || kept.bundleId == null) kept.bundleId = kept.id;
        for (const edition of editions) {
          if (edition.id === kept.id) continue;
          edition.bundleId = into;
          await store.put('books', edition);
        }
      }
    }
    await store.put('books', kept);
  }
  const moved = await binBooks([...going]);
  // A bundle left with its leader alone is no bundle.
  const after = (await store.all('books')).filter(onShelf);
  for (const leader of after.filter((b) => b.bundleId === b.id)) {
    if (!after.some((b) => b.bundleId === leader.id && b.id !== leader.id)) {
      delete leader.bundleId;
      await store.put('books', leader);
    }
  }
  return moved;
}

/** Out of the way, with the time it happened kept so the bin can be ordered. */
export async function binBooks(ids) {
  let moved = 0;
  for (const id of ids) {
    const book = await store.get('books', id);
    if (!book || book.binnedAt) continue;
    book.binnedAt = Date.now();
    await store.put('books', book);
    moved += 1;
  }
  return moved;
}

export async function restoreBooks(ids) {
  let back = 0;
  for (const id of ids) {
    const book = await store.get('books', id);
    if (!book || !book.binnedAt) continue;
    delete book.binnedAt;
    await store.put('books', book);
    back += 1;
  }
  return back;
}

/** The irreversible one, and the only one that frees anything. */
export async function destroyBooks(ids) {
  let gone = 0;
  for (const id of ids) {
    await store.deleteBook(id).catch(() => {});
    gone += 1;
  }
  return gone;
}

/** Newest first: what you just deleted is what you are most likely after. */
export async function binnedBooks() {
  return (await store.all('books'))
    .filter((book) => book.binnedAt && !book.importing && !book.transient)
    .sort((a, b) => b.binnedAt - a.binnedAt);
}

/* ── the pictures a book is still using ───────────────────────────────────
 *
 * A page taken out of a book keeps its picture's row. That is what makes a
 * removal something that can be put back rather than a re-import: the markup
 * referring to it is gone, so nothing displays it, and the blob is still
 * there if it is wanted again. It is flagged, not deleted.
 *
 * A flag is only worth anything if everything that reads pictures by book
 * honours it, which is what this is for. Joining, splitting, every kind of
 * dividing, the reel and the export all mean the pictures the book still
 * shows -- not the ones it used to.
 */
export async function livePictures(bookId) {
  return (await store.byIndex('images', 'bookId', bookId)).filter((image) => !image.removed);
}

/**
 * Build one book from several.
 *
 * @param ids      the books to join, in the order given
 * @param options.title  what to call the result
 * @param options.markVolumes  put each volume's name above its first chapter
 */
export async function mergeBooks(ids, { title, markVolumes = true, onProgress } = {}) {
  const sources = [];
  for (const id of ids) {
    const book = await store.get('books', id);
    if (book) sources.push(book);
  }
  if (sources.length < 2) throw new Error('Pick two or more books to join.');

  const name = title || sources[0].title;
  const merged = {
    title: name,
    author: sources.find((b) => b.author)?.author || null,
    lang: sources[0].lang || null,
    format: sources[0].format || null,
    // Its own fingerprint, from what went into it: importing the volumes
    // again should not look like a duplicate of the merged book.
    fingerprint: `merged:${ids.join('+')}`,
    // Fingerprints as well as ids, so splitting can tell whether a volume is
    // still on the shelf after the ids have changed underneath it.
    mergedFrom: sources.map((b) => ({ id: b.id, title: b.title, fingerprint: b.fingerprint })),
    coverBlob: sources[0].coverBlob || null,
    coverBytes: sources[0].coverBytes ?? null,
    coverCustom: !!sources[0].coverCustom,
    folder: sources[0].folder || null,
    addedAt: Date.now(),
    words: 0,
    importing: true,
  };
  const bookId = await store.add('books', merged);

  let index = 0;
  let words = 0;

  for (let volume = 0; volume < sources.length; volume++) {
    const source = sources[volume];
    onProgress?.(`Joining ${source.title}`, (volume + 1) / sources.length, volume, sources.length);

    /* Every path gains a per-volume prefix.
     *
     * Two volumes of the same serial almost always name their pictures the
     * same way -- OEBPS/images/001.jpg in both -- so without this the second
     * volume's pictures quietly replace the first's. Prefixing the chapter's
     * base and the image's href by the same amount keeps them pointing at
     * each other, since one is resolved against the other.
     */
    const prefix = `v${volume}/`;

    const chapters = await store.byIndex('chapters', 'bookId', source.id);
    chapters.sort((a, b) => a.index - b.index);

    const rows = chapters.map((chapter, at) => ({
      bookId,
      index: index++,
      title: markVolumes && at === 0 && sources.length > 1
        ? `${source.title} — ${chapter.title}`
        : chapter.title,
      volume: source.title,
      fromToc: chapter.fromToc,
      words: chapter.words || 0,
      base: prefix + (chapter.base || ''),
      // Books imported before chapters kept their source hold finished markup
      // instead, and its picture references are already resolved.
      ...(chapter.source != null
        ? { source: chapter.source }
        : { html: reKeyImages(chapter.html || '', prefix) }),
    }));
    words += rows.reduce((n, r) => n + r.words, 0);
    await store.putAll('chapters', rows);

    const images = await livePictures(source.id);
    await store.putAll('images', images.map((image) => ({
      ...image,
      id: undefined,
      bookId,
      href: prefix + image.href,
    })));
  }

  const finished = await store.get('books', bookId);
  finished.words = words;
  finished.chapters = index;
  delete finished.importing;
  await store.put('books', finished);

  return finished;
}

/** Point already-resolved picture references at their prefixed copies. */
function reKeyImages(html, prefix) {
  return html.replace(/data-img="([^"]*)"/g, (_, href) => `data-img="${prefix}${href}"`);
}


/** Whether a book was made by joining others, and so can be taken apart. */
export const wasJoined = (book) =>
  (Array.isArray(book?.mergedFrom) && book.mergedFrom.length > 1)
  || (Array.isArray(book?.builtFrom) && book.builtFrom.length > 1);

/**
 * Take a joined book apart again.
 *
 * Two cases, and the difference matters. Usually the volumes are still on the
 * shelf, because joining copies rather than consumes -- then splitting is
 * simply removing the joined copy, and recreating them would leave two of
 * everything. Where they have since been deleted, they are rebuilt out of the
 * joined book: every chapter still carries the volume it came from and the
 * per-volume prefix on its paths, which is exactly what is needed to undo it.
 */
export async function splitBook(bookId) {
  const book = await store.get('books', bookId);
  if (!wasJoined(book)) throw new Error('That book was not made by joining others.');

  const shelf = await store.all('books');
  const present = new Set(shelf.map((b) => b.fingerprint));
  const missing = book.mergedFrom.filter((v) => !v.fingerprint || !present.has(v.fingerprint));

  const chapters = (await store.byIndex('chapters', 'bookId', bookId))
    .sort((a, b) => a.index - b.index);
  const images = await livePictures(bookId);

  const restored = [];
  for (let volume = 0; volume < book.mergedFrom.length; volume++) {
    const source = book.mergedFrom[volume];
    const stillThere = source.fingerprint && present.has(source.fingerprint);
    if (stillThere) continue;

    const prefix = `v${volume}/`;
    const mine = chapters.filter((c) => (c.base || '').startsWith(prefix));
    if (!mine.length) continue;

    const rebuilt = await store.add('books', {
      title: source.title,
      author: book.author || null,
      lang: book.lang || null,
      format: book.format || null,
      fingerprint: source.fingerprint || `split:${bookId}:${volume}`,
      folder: book.folder || null,
      addedAt: Date.now(),
      words: mine.reduce((n, c) => n + (c.words || 0), 0),
    });

    await store.putAll('chapters', mine.map((chapter, at) => ({
      bookId: rebuilt,
      index: at,
      // The volume marker put on the first chapter when joining belongs to
      // the joined book, not to the volume standing on its own again.
      title: at === 0 ? (chapter.title.split(' — ').pop() || chapter.title) : chapter.title,
      fromToc: chapter.fromToc,
      words: chapter.words || 0,
      base: (chapter.base || '').slice(prefix.length),
      ...(chapter.source != null
        ? { source: chapter.source }
        : { html: unKeyImages(chapter.html || '', prefix) }),
    })));

    await store.putAll('images', images
      .filter((image) => image.href.startsWith(prefix))
      .map((image) => ({ ...image, id: undefined, bookId: rebuilt, href: image.href.slice(prefix.length) })));

    restored.push(source.title);
  }

  await store.deleteBook(bookId);
  return { restored, kept: book.mergedFrom.length - missing.length };
}

/** Undo the per-volume prefix on already-resolved picture references. */
function unKeyImages(html, prefix) {
  return html.replace(/data-img="([^"]*)"/g, (whole, href) =>
    (href.startsWith(prefix) ? `data-img="${href.slice(prefix.length)}"` : whole));
}


/* ── dividing a book ──────────────────────────────────────────────────────
 *
 * The workshop joins files into one book; this is the other direction.
 *
 * A single file often holds what are really several things -- a bound set of
 * volumes, a year of serialised chapters, an omnibus -- and reading it means
 * one enormous spine with no sense of where you are. Dividing it gives each
 * part its own place, its own progress and its own percentage.
 *
 * The original is left alone, as joining leaves its parts alone: a division
 * that turns out badly costs a delete rather than a re-import.
 */

/**
 * A few words from each side of a proposed cut.
 *
 * The point of showing them is that a chapter list does not tell you what a
 * cut actually separates -- "Chapter 12" and "Chapter 13" look like a safe
 * place to divide until you see that one runs straight into the other.
 */
export function previewCut(chapters, at, words = 22) {
  const before = chapters[at - 1];
  const after = chapters[at];

  const tail = (chapter) => {
    if (!chapter) return null;
    const text = plainTextOf(chapter);
    if (!text) return chapter.title || null;
    return `…${text.split(/\s+/).slice(-words).join(' ')}`;
  };
  const head = (chapter) => {
    if (!chapter) return null;
    const text = plainTextOf(chapter);
    if (!text) return chapter.title || null;
    return `${text.split(/\s+/).slice(0, words).join(' ')}…`;
  };

  /* A chapter of pictures has no words to preview.
   *
   * Repeating its title tells you nothing about where the cut falls -- for a
   * comic that is the only thing worth knowing. The last page before the cut
   * and the first page after it are what a reader would actually look at.
   */
  return {
    endsWith: tail(before),
    beginsWith: head(after),
    endsAt: before?.title || null,
    beginsAt: after?.title || null,
    endsPicture: lastPicture(before),
    beginsPicture: firstPicture(after),
    pictures: countPictures(before) + countPictures(after),
  };
}

const PICTURE_REF = /data-img="([^"]*)"/g;

function picturesOf(chapter) {
  const markup = chapter?.html ?? chapter?.source ?? '';
  return [...String(markup).matchAll(PICTURE_REF)].map((m) => m[1]);
}

const firstPicture = (chapter) => picturesOf(chapter)[0] || null;
const lastPicture = (chapter) => picturesOf(chapter).slice(-1)[0] || null;

const countPictures = (chapter) =>
  ((chapter?.html || chapter?.source || '').match(/<img\b|<image\b/gi) || []).length;

function plainTextOf(chapter) {
  const markup = chapter.html ?? chapter.source ?? '';
  return String(markup)
    .replace(/<(script|style|head|title)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Divide a book at the given chapter indexes.
 *
 * @param cuts  indexes a part begins at; 0 is implied and ignored.
 */
export async function fragmentBook(bookId, cuts, { name, onProgress } = {}) {
  const book = await store.get('books', bookId);
  if (!book) throw new Error('That book is no longer in the library.');

  const chapters = (await store.byIndex('chapters', 'bookId', bookId))
    .sort((a, b) => a.index - b.index);
  if (chapters.length < 2) throw new Error('That book has only one chapter.');

  const points = [...new Set(cuts.map(Number).filter((n) => n > 0 && n < chapters.length))]
    .sort((a, b) => a - b);
  if (!points.length) throw new Error('Choose at least one place to divide it.');

  const images = await livePictures(bookId);
  const bounds = [0, ...points, chapters.length];
  const made = [];

  for (let part = 0; part < bounds.length - 1; part++) {
    const from = bounds[part];
    const to = bounds[part + 1];
    const mine = chapters.slice(from, to);
    onProgress?.(`Part ${part + 1}`, (part + 1) / (bounds.length - 1));

    const title = `${name || book.title} — ${part + 1}`;
    const partId = await store.add('books', {
      title,
      author: book.author || null,
      lang: book.lang || null,
      format: book.format || null,
      folder: book.folder || null,
      // Its own fingerprint, so re-importing the whole book later does not
      // look like a duplicate of one of its parts.
      fingerprint: `part:${bookId}:${part}`,
      dividedFrom: { id: bookId, title: book.title, part: part + 1, of: bounds.length - 1 },
      addedAt: Date.now() + part,
      words: mine.reduce((n, c) => n + (c.words || 0), 0),
      chapters: mine.length,
      coverBlob: part === 0 ? book.coverBlob || null : null,
      coverBytes: part === 0 ? book.coverBytes ?? null : null,
    });

    await store.putAll('chapters', mine.map((chapter, n) => ({
      ...chapter,
      id: undefined,
      bookId: partId,
      index: n,
    })));

    /* Pictures follow their chapters.
     *
     * They are numbered against the book they were in, so a picture from
     * chapter forty has to be renumbered against a part that starts there --
     * otherwise it claims to belong to a chapter the part does not have.
     */
    await store.putAll('images', images
      .filter((image) => image.chapterIndex >= from && image.chapterIndex < to)
      .map((image) => ({
        ...image,
        id: undefined,
        bookId: partId,
        chapterIndex: image.chapterIndex - from,
      })));

    made.push({ id: partId, title, chapters: mine.length });
  }

  return made;
}


/* ── dividing inside a chapter ────────────────────────────────────────────
 *
 * A book does not have to arrive in chapters. A comic volume is usually one
 * archive of three hundred pages, and a scraped novel is often one long
 * chapter -- and neither can be divided at a chapter boundary, because there
 * are none.
 *
 * So where there is a single chapter, the pieces it is made of become the
 * things to cut between: the pages of a comic, the paragraphs of prose. Both
 * are top-level blocks in the chapter's own markup, so one mechanism covers
 * them.
 */

/**
 * The blocks a chapter is made of.
 *
 * @returns [{ html, text, picture }] in order, where picture is the href of
 *   an illustration when the block is one.
 */
export function unitsOf(html) {
  const doc = DOMP.parseFromString(`<body>${html || ''}</body>`, 'text/html');
  const body = doc.body;
  const units = [];

  for (const node of [...body.children]) {
    const picture = node.tagName === 'IMG'
      ? node.getAttribute('data-img')
      : node.querySelector?.('img[data-img]')?.getAttribute('data-img') || null;

    units.push({
      html: node.outerHTML,
      text: (node.textContent || '').replace(/\s+/g, ' ').trim(),
      picture,
    });
  }
  return units;
}

const DOMP = new DOMParser();

/** What a cut inside a chapter separates. */
export function previewUnitCut(units, at, words = 22) {
  const before = units[at - 1];
  const after = units[at];
  const say = (unit, end) => {
    if (!unit) return null;
    if (!unit.text) return null;
    const parts = unit.text.split(/\s+/);
    return end
      ? `…${parts.slice(-words).join(' ')}`
      : `${parts.slice(0, words).join(' ')}…`;
  };
  return {
    endsWith: say(before, true),
    beginsWith: say(after, false),
    endsAt: before?.picture ? 'page' : null,
    beginsAt: after?.picture ? 'page' : null,
    endsPicture: before?.picture || null,
    beginsPicture: after?.picture || null,
  };
}

/**
 * Divide a book whose content is one chapter.
 *
 * Each part keeps the blocks between two cuts, and the pictures those blocks
 * refer to -- filtered rather than copied wholesale, or every part would
 * carry the whole volume's artwork.
 */
export async function fragmentChapter(bookId, cuts, { name, onProgress } = {}) {
  const book = await store.get('books', bookId);
  if (!book) throw new Error('That book is no longer in the library.');

  const chapters = (await store.byIndex('chapters', 'bookId', bookId))
    .sort((a, b) => a.index - b.index);
  if (chapters.length !== 1) throw new Error('That book already has chapters to divide at.');

  const chapter = chapters[0];
  const units = unitsOf(chapterHtml(chapter));
  if (units.length < 2) throw new Error('There is nothing in that chapter to divide.');

  const points = [...new Set(cuts.map(Number).filter((n) => n > 0 && n < units.length))]
    .sort((a, b) => a - b);
  if (!points.length) throw new Error('Choose at least one place to divide it.');

  const images = await livePictures(bookId);
  const byHref = new Map(images.map((image) => [image.href, image]));
  const bounds = [0, ...points, units.length];
  const made = [];

  for (let part = 0; part < bounds.length - 1; part++) {
    const mine = units.slice(bounds[part], bounds[part + 1]);
    onProgress?.(`Part ${part + 1}`, (part + 1) / (bounds.length - 1));

    const title = `${name || book.title} — ${part + 1}`;
    const words = countWords(mine.map((u) => u.text).join(' '), book.lang);

    const partId = await store.add('books', {
      title,
      author: book.author || null,
      lang: book.lang || null,
      format: book.format || null,
      folder: book.folder || null,
      fingerprint: `part:${bookId}:${part}`,
      dividedFrom: { id: bookId, title: book.title, part: part + 1, of: bounds.length - 1 },
      addedAt: Date.now() + part,
      words,
      chapters: 1,
      coverBlob: part === 0 ? book.coverBlob || null : null,
      coverBytes: part === 0 ? book.coverBytes ?? null : null,
    });

    await store.put('chapters', {
      bookId: partId,
      index: 0,
      title,
      fromToc: false,
      words,
      html: mine.map((u) => u.html).join('\n'),
    });

    // Only the pictures these blocks actually use.
    const used = mine.map((u) => u.picture).filter(Boolean);
    await store.putAll('images', used
      .map((href, order) => {
        const image = byHref.get(href);
        return image ? { ...image, id: undefined, bookId: partId, order, chapterIndex: 0 } : null;
      })
      .filter(Boolean));

    made.push({ id: partId, title, units: mine.length, pictures: used.length });
  }

  return made;
}


/**
 * Every page of a book, in order, with the chapter it came from.
 *
 * A comic can be divided two ways and both are wanted: at chapter boundaries,
 * which is how it was put together, and at any page, which is how volumes
 * actually fall. Flattening the pages gives the second without giving up the
 * first -- each page still knows its chapter, so the parts can be rebuilt
 * with their chapter structure intact.
 */
/**
 * The blocks of every chapter, read a few chapters at a time.
 *
 * Splitting a long novel into its paragraphs is a parse of every chapter --
 * the better part of a second on a computer and several on a phone -- and
 * done in one go nothing else can happen meanwhile: the screen freezes and
 * taps are lost. So the work is handed back to the app every forty
 * milliseconds or so, and it carries on from there.
 */
export async function readUnits(chapters) {
  const units = [];
  let since = performance.now();
  for (const chapter of chapters) {
    units.push(unitsOf(chapterHtml(chapter)));
    if (performance.now() - since > 40) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      since = performance.now();
    }
  }
  return units;
}

/** @param unitsByChapter  each chapter's blocks, where already read. */
export function pagesOf(chapters, unitsByChapter = null) {
  const pages = [];
  for (const [n, chapter] of chapters.entries()) {
    for (const unit of unitsByChapter?.[n] || unitsOf(chapterHtml(chapter))) {
      pages.push({
        ...unit,
        chapterIndex: chapter.index,
        chapterTitle: chapter.title,
      });
    }
  }
  return pages;
}

/**
 * Divide a book at page boundaries, wherever its chapters happen to fall.
 *
 * A part that spans whole chapters keeps them as chapters. A cut inside a
 * chapter splits that one and no other, so the chapter names either side stay
 * meaningful instead of collapsing into one undifferentiated run.
 */
export async function fragmentPages(bookId, cuts, { name, onProgress } = {}) {
  const book = await store.get('books', bookId);
  if (!book) throw new Error('That book is no longer in the library.');

  const chapters = (await store.byIndex('chapters', 'bookId', bookId))
    .sort((a, b) => a.index - b.index);
  const pages = pagesOf(chapters);
  if (pages.length < 2) throw new Error('There is nothing in that book to divide.');

  const points = [...new Set(cuts.map(Number).filter((n) => n > 0 && n < pages.length))]
    .sort((a, b) => a - b);
  if (!points.length) throw new Error('Choose at least one place to divide it.');

  const images = await livePictures(bookId);
  const byHref = new Map(images.map((image) => [image.href, image]));
  const bounds = [0, ...points, pages.length];
  const made = [];

  for (let part = 0; part < bounds.length - 1; part++) {
    const mine = pages.slice(bounds[part], bounds[part + 1]);
    onProgress?.(`Part ${part + 1}`, (part + 1) / (bounds.length - 1));

    // Consecutive pages from one chapter become one chapter again.
    const grouped = [];
    for (const page of mine) {
      const last = grouped[grouped.length - 1];
      if (last && last.from === page.chapterIndex) last.pages.push(page);
      else grouped.push({ from: page.chapterIndex, title: page.chapterTitle, pages: [page] });
    }

    const title = `${name || book.title} — ${part + 1}`;
    const words = mine.reduce((n, p) => n + countWords(p.text, book.lang), 0);

    const partId = await store.add('books', {
      title,
      author: book.author || null,
      lang: book.lang || null,
      format: book.format || null,
      folder: book.folder || null,
      fingerprint: `part:${bookId}:${part}`,
      dividedFrom: { id: bookId, title: book.title, part: part + 1, of: bounds.length - 1 },
      addedAt: Date.now() + part,
      words,
      chapters: grouped.length,
      coverBlob: part === 0 ? book.coverBlob || null : null,
      coverBytes: part === 0 ? book.coverBytes ?? null : null,
    });

    await store.putAll('chapters', grouped.map((group, index) => ({
      bookId: partId,
      index,
      title: group.title,
      fromToc: false,
      words: group.pages.reduce((n, p) => n + countWords(p.text, book.lang), 0),
      html: group.pages.map((p) => p.html).join('\n'),
    })));

    // Only the pictures these pages use, numbered against their new chapter.
    const carried = [];
    grouped.forEach((group, index) => {
      for (const page of group.pages) {
        const image = page.picture ? byHref.get(page.picture) : null;
        if (image) {
          carried.push({
            ...image, id: undefined, bookId: partId,
            chapterIndex: index, order: carried.length,
          });
        }
      }
    });
    await store.putAll('images', carried);

    made.push({ id: partId, title, chapters: grouped.length, pages: mine.length });
  }

  return made;
}


/* ── finding a book ───────────────────────────────────────────────────────
 *
 * The shelf search exists to pinpoint a book, not to find a sentence inside
 * one -- that is what the search inside a book is for. So it looks at
 * everything that identifies a book on a shelf, not only its title.
 *
 * Three things it was getting wrong. It ignored the series and the folder, so
 * a library organised into "Manhwa" could not be searched for manhwa. It
 * required the words in the order they were typed, so "almanac salt" found
 * nothing while "salt almanac" worked. And it returned matches in shelf
 * order, which buries the book whose title you typed under one that happens
 * to share an author.
 */

const FIELDS = [
  ['title', 6],
  ['shown', 6],      // the translated title, where there is one
  ['author', 4],
  ['series', 3],
  ['folder', 2],
  ['tags', 2],
];

/* ── what a search compares ───────────────────────────────────────────────
 *
 * Text as a search sees it: accents off (é is e), case off, every run of
 * spaces one space -- and for Korean, Japanese and Chinese, the same words
 * however a source happened to write them:
 *
 *  - Hangul kept whole. It was decomposed to its letters (NFKD) and left so:
 *    a match was found, but a syllable was then two or three characters, so
 *    the place found in a chapter was not its place in the text (the snippet
 *    and the jump landed off), and 소 matched inside 속. Decomposed Hangul in
 *    a file is composed, the same.
 *  - Japanese half-width katakana as full (ｶﾀｶﾅ is カタカナ), a voicing mark
 *    written apart joined to its kana (か + ゛ is が), full-width letters and
 *    digits as plain ones (ＡＢＣ１ is abc1) -- compatibility composition (NFKC).
 *  - Chinese Traditional as Simplified, character for character (發 is 发,
 *    國 is 国; hanzi.js, from OpenCC): a book in either finds the same words.
 *  - No space between two CJK characters: Korean is spaced as each source
 *    likes (천하제일인의 소꿉친구 / 천하제일인의소꿉친구), and Chinese and
 *    Japanese have none, but a title or a pasted line sometimes does.
 *  - What cannot be seen dropped: zero-width spaces and joiners, the
 *    byte-order mark, soft hyphens, direction marks, Hangul fillers. Text
 *    copied from a web page often carries one -- the same words twice that
 *    the phone's clipboard keeps as two -- and a search for it found nothing.
 */
const INVISIBLE = /[\p{Cf}\u115F\u1160\u3164\uFFA0]/gu;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3005\u3006\u30FC]/u;
const BETWEEN_CJK = /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3005\u3006\u30FC]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3005\u3006\u30FC])/gu;

let simpler = null;   // Traditional character -> Simplified, built at the first search
function simplify(text) {
  if (!/[\u3400-\u9FFF\uF900-\uFAFF]/.test(text)) return text;
  if (!simpler) {
    simpler = new Map();
    for (let i = 0; i < TRADITIONAL.length; i += 1) simpler.set(TRADITIONAL[i], SIMPLIFIED[i]);
  }
  let out = '';
  for (const ch of text) out += simpler.get(ch) || ch;
  return out;
}

/** Everything but the spaces between CJK characters. */
const foldPart = (text) => simplify(String(text ?? '')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .normalize('NFKC')
  .replace(INVISIBLE, '')
  .replace(/\s+/g, ' ')
  .toLowerCase());

export const searchFold = (text) => foldPart(text).replace(BETWEEN_CJK, '');

/* One character -- or a letter with the marks and jamo written after it, which
 * fold into one -- at a time. */
const PIECE = /[\u1100-\u115F]+[\u1160-\u11A7]*[\u11A8-\u11FF]*\p{M}*|[\s\S][\p{M}\u3099\u309A]*/gu;

/** One piece, folded: the common cases at once, the rest the long way. */
function foldPiece(piece) {
  if (piece.length === 1) {
    const c = piece.charCodeAt(0);
    if (c >= 0xAC00 && c <= 0xD7A3) return piece;                          // Hangul syllable
    if (c >= 0x3041 && c <= 0x3096) return piece;                          // hiragana
    if (c >= 0x30A1 && c <= 0x30FA) return piece;                          // katakana
    if (c >= 0x4E00 && c <= 0x9FFF) return simplify(piece);                // CJK ideograph
    if (c < 0x80) return /\s/.test(piece) ? ' ' : piece.toLowerCase();
  }
  return foldPart(piece);
}

/**
 * A text folded for searching, with where each folded character came from:
 * `at[i]` is the place in the text of folded character i (`at[folded.length]`
 * the text's end). `at` is null when the two line up one for one -- most
 * Chinese and Japanese text, and English, so a book searched every keystroke
 * pays nothing for this; Korean, spaced, is mapped a character at a time.
 */
export function searchFoldMap(text) {
  const plain = String(text ?? '');
  const folded = searchFold(plain);
  if (folded.length === plain.length) return { folded, at: null };
  const at = [];
  const parts = [];        // joined once at the end: reading back a string built a piece at a time is slow
  let lastCjk = false;     // whether the last character kept was CJK
  let space = -1;          // where a space is waiting: kept, unless it falls between two CJK characters
  for (const match of plain.matchAll(PIECE)) {
    const part = foldPiece(match[0]);
    if (!part) continue;
    if (part === ' ') {
      if (space < 0 && parts.length) space = match.index;
      continue;
    }
    if (space >= 0) {
      if (!(lastCjk && CJK_CHAR.test(part[0]))) {
        parts.push(' ');
        at.push(space);
      }
      space = -1;
    }
    for (let k = 0; k < part.length; k += 1) at.push(match.index);
    parts.push(part);
    lastCjk = CJK_CHAR.test(part[part.length - 1]);
  }
  if (space >= 0) { parts.push(' '); at.push(space); }
  at.push(plain.length);
  return { folded: parts.join(''), at };
}

/** The words typed, each folded: split where they were spaced, before the spaces between CJK go. */
const wordsOf = (query) => String(query ?? '').split(/[\s\u3000]+/).map(searchFold).filter(Boolean);

/** Without its spaces: Korean is spaced as each source likes (천하제일인의 소꿉친구, 천하제일인의소꿉친구). */
const unspaced = (text) => text.replace(/ /g, '');

const fold = searchFold;

function fieldsOf(book) {
  return {
    title: fold(book.title),
    shown: fold(displayTitle(book)),
    author: fold(book.author),
    series: fold(book.series),
    folder: fold(book.folder),
    tags: fold(Array.isArray(book.tags) ? book.tags.join(' ') : book.tags),
  };
}

/**
 * Score a book against the words typed.
 *
 * Every word has to match something, or the result is noise: typing two words
 * should narrow, not widen. Where a word matches decides how well the book
 * scores, and a word starting a field counts for more than one buried in the
 * middle of it.
 */
function scoreBook(book, words, only) {
  const fields = fieldsOf(book);
  const wanted = only ? FIELDS.filter(([name]) => only.includes(name)) : FIELDS;

  /* Spaced otherwise than typed (Korean, most of all): the words run together, in a
   * field run together, are a match -- as good as the phrase typed whole. */
  const together = unspaced(words.join(''));
  const runTogether = () => {
    let best = 0;
    for (const [name, weight] of wanted) {
      const value = fields[name];
      if (!value || together.length < 2) continue;
      const at = unspaced(value).indexOf(together);
      if (at >= 0) best = Math.max(best, weight * (at === 0 ? 2 : 1) * words.length + (name === 'title' || name === 'shown' ? 8 : 0));
    }
    return best;
  };

  let score = 0;
  for (const word of words) {
    let best = 0;
    for (const [name, weight] of wanted) {
      const value = fields[name];
      if (!value) continue;
      const at = value.indexOf(word);
      if (at === -1) continue;
      // Starting the field, or starting a word in it, is a better match than
      // landing in the middle of one.
      const edge = at === 0 ? 2 : /\s|[-–—:,.]/.test(value[at - 1] || '') ? 1.5 : 1;
      best = Math.max(best, weight * edge);
    }
    if (!best) return runTogether();   // every word must match something -- or all of them, run together
    score += best;
  }

  // The whole phrase, as typed, in the title: the strongest signal there is.
  const phrase = words.join(' ');
  if (fields.title.includes(phrase) || fields.shown.includes(phrase)) score += 8;
  return score;
}

/**
 * Whether what was typed is most of a book's title, typed right: every word of it in
 * the title (its own or the one the shelf shows), and those words together making up
 * at least `share` of the title's letters and numbers -- case, accents, spaces and
 * stops aside. "a sweet girl wont be" is enough of "A Sweet Girl Won't Be Fooled By The
 * Villainess" (16 of its 37, over 40%); "sweet girl" is not. How a book in a folder hidden
 * from the shelf is still found: by someone who knows its name, not by a search anyone
 * could type.
 */
export const TITLE_SHARE = 0.4;
const bare = (text) => fold(text).replace(/[^\p{L}\p{N}]+/gu, '');
export function titleTyped(book, query, share = TITLE_SHARE) {
  const words = fold(query).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return false;
  return [book.title, displayTitle(book)].some((title) => {
    const whole = bare(title);
    if (!whole) return false;
    const covered = new Uint8Array(whole.length);
    for (const word of words) {
      let at = whole.indexOf(word);
      if (at < 0) return false;
      // The first place it is not yet counted, so a word typed twice is not counted once.
      while (at >= 0 && covered[at]) at = whole.indexOf(word, at + 1);
      if (at < 0) at = whole.indexOf(word);
      covered.fill(1, at, at + word.length);
    }
    return covered.reduce((n, c) => n + c, 0) >= whole.length * share;
  });
}

/** Which field a book matched on, so a result can say why it is there. */
export function matchedOn(book, query, only) {
  const words = wordsOf(query);
  const fields = fieldsOf(book);
  const wanted = only ? FIELDS.filter(([name]) => only.includes(name)) : FIELDS;

  for (const [name] of wanted) {
    if (name === 'title' || name === 'shown') continue;
    if (words.every((word) => fields[name] && fields[name].includes(word))) return name;
  }
  return null;
}

/**
 * Books matching what was typed, best first.
 *
 * @param only  field names to search, or null for all of them
 */
export function findBooks(books, query, only = null) {
  const words = wordsOf(query);
  if (!words.length) return [];

  return books
    .map((book) => ({ book, score: scoreBook(book, words, only) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score
      || String(displayTitle(a.book)).localeCompare(String(displayTitle(b.book))))
    .map((hit) => hit.book);
}


/**
 * Work out, once, how a book's colour should become grey.
 *
 * Remembered on the book, because the measurement costs a canvas pass and a
 * slow screen cannot afford one per page turn -- and a book is drawn by one
 * person in one palette, so the answer does not change from page to page.
 */
export async function greyMixFor(book) {
  if (book.greyMix) return book.greyMix;

  const images = await livePictures(book.id);
  const blobs = images.map((image) => image.blob).filter(Boolean);
  if (!blobs.length) return null;

  const chosen = await mix.measureBook(blobs);
  if (!chosen) return null;

  const stored = await store.get('books', book.id);
  if (stored) {
    stored.greyMix = chosen.name;
    await store.put('books', stored);
  }
  return chosen.name;
}


/**
 * Hide, or stop hiding, the covers of some books.
 *
 * A shelf is looked at in public. Some covers are fine on a train and some
 * are not, and the choice belongs to the reader rather than to whoever drew
 * the cover. Only the tile is blurred: the file is untouched, and the book
 * opens exactly as it did.
 *
 * @param on  true to blur, false to show, or undefined to flip each one
 */
export async function blurCovers(ids, on) {
  let changed = 0;
  for (const id of ids) {
    const book = await store.get('books', id);
    if (!book) continue;

    const wanted = on === undefined ? !book.coverBlur : !!on;
    if (!!book.coverBlur === wanted) continue;

    if (wanted) book.coverBlur = true;
    else delete book.coverBlur;
    await store.put('books', book);
    changed += 1;
  }
  return changed;
}

/** The books in a folder, or the unfiled ones when the folder is null. */
export async function booksInFolder(folder) {
  return (await store.all('books')).filter((book) => (book.folder || null) === (folder || null));
}
