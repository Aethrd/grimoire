/* What language a book is in, read from its text -- not from what its file
 * or its tags say.
 *
 * Files are often wrong ("en" on a scraped Korean novel), and tags say what
 * the uploader thought. The words are what the book is. But the words are
 * rarely one language only: a Korean web novel has English status windows
 * ("[Status]", "HP 120/120") and its title page; an English translation keeps
 * Korean names and terms, sometimes the original in brackets, and a
 * translator's note. So:
 *
 *  - Words are counted, not letters. A Hangul word is two or three
 *    syllables; an English one five letters; Chinese has no spaces and is
 *    counted at a word for every 1.5 characters. Counting letters, a page of
 *    English with a few Korean names read as English by five to one, and a
 *    page of Chinese as Chinese by ten to one: neither fair.
 *  - The chapters read are from the middle of the book, a few spread across
 *    it, never only the first: front matter, a contents page and a
 *    translator's preface are the wrong language more often than any
 *    chapter.
 *  - A book is the language most of its words are in. Only when none has
 *    more than 55% is it "mixed" (a parallel text, a bilingual reader): a
 *    little of another language in it never moves it.
 *  - Japanese is told from Chinese by kana; Korean with Hanja in it stays
 *    Korean (Hangul outnumbers its Han); Latin-script languages are told
 *    apart by their commonest words; Ukrainian from Russian by і ї є ґ.
 */

import * as store from './store.js';

/* ── the text ─────────────────────────────────────────────────────────── */

/** Plain text out of a chapter's HTML: no tags, scripts, styles or ruby readings. */
export function textOfHtml(html) {
  return String(html || '')
    .replace(/<(script|style|rt|rp|svg|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, ' ')
    .replace(/https?:\/\/\S+|www\.\S+|\S+@\S+\.\S+/gi, ' ');
}

/* ── counting ─────────────────────────────────────────────────────────── */

const RUNS = [
  ['hangul', /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]+/gu],
  ['kana', /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]+/gu],
  ['han', /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/gu],
  ['thai', /[\u0E00-\u0E7F]+/gu],
  ['cyrillic', /[\u0400-\u04FF]+/gu],
  ['greek', /[\u0370-\u03FF]+/gu],
  ['arabic', /[\u0600-\u06FF\u0750-\u077F]+/gu],
  ['hebrew', /[\u0590-\u05FF]+/gu],
  ['devanagari', /[\u0900-\u097F]+/gu],
  // Latin letters, accented ones and Vietnamese's among them; a word of one letter only if it is "a" or "I" or the like.
  ['latin', /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]+(?:['’][A-Za-z\u00C0-\u024F]+)?/gu],
];

/* The commonest words of each Latin-script language: a page of any of them
 * is a fifth to a third these. Words more than one language shares count for
 * each -- "the" and "and" are what make English, not "a". */
const COMMON = {
  en: 'the and of to in is was that he it you his her she with for on as at be had not but they this have what we said from were there my me him',
  es: 'el la de que y en los se del las un por con no una su para es lo como más pero sus le ya está muy sí cuando',
  fr: 'le la les de et des un une est que il dans qui pas ne en du au pour sur se elle je vous mais avec avait était',
  de: 'der die und das ist nicht ich zu den ein eine sie er mit es von sich auf dem des für war auch wie aber',
  pt: 'o a de que e não do da em um uma para com os as no na se por mais ele ela mas foi você',
  it: 'il di che e la non un una per è in del della mi si lo con ma sono gli le ho anche',
  id: 'yang dan di itu dengan ini tidak aku dia ke untuk dari ada akan saya kamu bisa sudah juga',
  vi: 'và của là không có một người những được tôi anh cô này đã cho với cũng như đó',
  tr: 've bir bu da de için ile ne çok ama gibi ben sen o daha kadar',
  pl: 'i w nie się na że to z do jest jak ale co tak jego jej był',
  nl: 'de het een en van is dat niet ik je hij op te zijn met wat maar',
  tl: 'ang ng sa na at mga ay si ko ako hindi ka mo siya',
};
const COMMON_SETS = Object.fromEntries(Object.entries(COMMON).map(([code, words]) => [code, new Set(words.split(' '))]));

/**
 * Words in each writing, and for Latin, which language's common words they
 * were: { hangul, kana, han, …, latin, latinBy: { en, es, … } } -- counted in
 * words (Han and kana by 1.5 characters a word, Thai by four).
 */
export function countWords(text) {
  const counts = { latinBy: {}, ukrainian: 0 };
  const source = String(text || '');
  for (const [writing, pattern] of RUNS) {
    let words = 0;
    for (const match of source.matchAll(pattern)) {
      const run = match[0];
      if (writing === 'han' || writing === 'kana') words += Math.max(1, run.length / 1.5);
      else if (writing === 'thai') words += Math.max(1, run.length / 4);
      else if (writing === 'latin') {
        // A lone letter is a word only if it is one ("a", "I", "y", "o"); not an initial or a list's (b).
        if (run.length === 1 && !/^[aiAIyoeYOE]$/.test(run)) continue;
        words += 1;
        const word = run.toLowerCase();
        for (const [code, set] of Object.entries(COMMON_SETS)) if (set.has(word)) counts.latinBy[code] = (counts.latinBy[code] || 0) + 1;
      } else {
        words += 1;
        if (writing === 'cyrillic' && /[іїєґІЇЄҐ]/u.test(run)) counts.ukrainian += 1;
      }
    }
    counts[writing] = words;
  }
  return counts;
}

/** Counts added together (a book's chapters). */
export function addCounts(a, b) {
  const sum = { latinBy: { ...(a?.latinBy || {}) }, ukrainian: (a?.ukrainian || 0) + (b?.ukrainian || 0) };
  for (const [writing] of RUNS) sum[writing] = (a?.[writing] || 0) + (b?.[writing] || 0);
  for (const [code, n] of Object.entries(b?.latinBy || {})) sum.latinBy[code] = (sum.latinBy[code] || 0) + n;
  return sum;
}

/* The Latin words' language: the one whose common words are most of them --
 * only if they are enough of them to say (a few names and "HP" in a Korean
 * chapter say nothing, and are English, which is what they nearly always are). */
function latinLanguage(counts) {
  const latin = counts.latin || 0;
  let best = null;
  let most = 0;
  for (const [code, n] of Object.entries(counts.latinBy || {})) if (n > most) { most = n; best = code; }
  if (!latin) return null;
  if (latin < 40) return 'en';
  // English's "the", "and", "of" are a fifth of English; a few in a Spanish page are not.
  if (best && most / latin >= 0.06) return best;
  return 'latin';
}

const MIXED_BELOW = 0.55;
const ENOUGH_WORDS = 30;

/**
 * The language of some counted words: { code, share, shares } -- code an ISO
 * 639-1 code, or "mixed" (none above 55%), "latin" (Latin letters, language
 * not told), or null (too few words to say: a picture book, an empty file).
 */
export function languageOfCounts(counts) {
  const words = {};
  const add = (code, n) => { if (n > 0) words[code] = (words[code] || 0) + n; };
  const hangul = counts.hangul || 0;
  const kana = counts.kana || 0;
  const han = counts.han || 0;
  // Kana anywhere near a tenth of the CJK: Japanese, its kanji with it.
  if (kana && kana >= 0.08 * (kana + han)) { add('ja', kana + han); add('ko', hangul); }
  // Hanja in a Korean book: Korean, where Hangul outnumbers it.
  else if (hangul && hangul >= han) add('ko', hangul + han);
  else { add('zh', han + kana); add('ko', hangul); }
  add('th', counts.thai || 0);
  add((counts.ukrainian || 0) > 0.03 * (counts.cyrillic || 0) ? 'uk' : 'ru', counts.cyrillic || 0);
  add('el', counts.greek || 0);
  add('ar', counts.arabic || 0);
  add('he', counts.hebrew || 0);
  add('hi', counts.devanagari || 0);
  add(latinLanguage(counts) || 'en', counts.latin || 0);

  const total = Object.values(words).reduce((n, v) => n + v, 0);
  if (total < ENOUGH_WORDS) return { code: null, share: 0, shares: {} };
  const shares = Object.fromEntries(Object.entries(words).map(([code, n]) => [code, n / total]).sort((a, b) => b[1] - a[1]));
  const [code, share] = Object.entries(shares)[0];
  return { code: share < MIXED_BELOW ? 'mixed' : code, share, shares };
}

/** The language of a piece of text (see languageOfCounts). */
export const languageOfText = (text) => languageOfCounts(countWords(text));

/* ── a book ───────────────────────────────────────────────────────────── */

const SAMPLE_CHAPTERS = 6;
const SAMPLE_CHARS = 6000;

/**
 * Which chapters to read, of so many: spread across the book, the first and
 * last tenth left out where there is more than a handful -- front matter, a
 * contents page, a translator's note and an afterword are the wrong language
 * more often than any chapter. Ascending, no repeats.
 */
export function sampleIndexes(count, take = SAMPLE_CHAPTERS) {
  if (count <= 0) return [];
  if (count <= take) return [...Array(count).keys()];
  const from = count > 10 ? Math.floor(count * 0.1) : 0;
  const to = count > 10 ? Math.ceil(count * 0.9) - 1 : count - 1;
  const picks = new Set();
  for (let i = 0; i < take; i += 1) picks.add(Math.round(from + ((to - from) * (i + 0.5)) / take));
  return [...picks].sort((a, b) => a - b);
}

/* What a book was read as, kept on this phone (it costs a few chapters to
 * learn), with what it was read from: a book with more or fewer words (edited,
 * translated into, a part added) or another title is read again; any other
 * book, never -- the page shows it at once, however often it is opened.
 *
 * Told by the book's own record alone, the same when kept as when looked up.
 * It once held the number of chapters too, counted from the chapters when
 * kept but taken from a field books do not have when looked up: never the
 * same, so every book was read again every time the page was opened. */
/* v1 read only a chapter's html, which most books do not keep (an EPUB's chapter
 * is its source until shown): they were all "no text". Read again. */
const KEPT_KEY = 'grimoire.contentLanguage.v2';
let kept = null;
function keptAll() {
  if (kept) return kept;
  try { kept = JSON.parse(globalThis.localStorage?.getItem(KEPT_KEY) || '{}') || {}; } catch { kept = {}; }
  return kept;
}
let saveSoon = null;
function keep(id, value) {
  keptAll()[id] = value;
  clearTimeout(saveSoon);
  saveSoon = setTimeout(() => {
    try { globalThis.localStorage?.setItem(KEPT_KEY, JSON.stringify(kept)); } catch { /* full or absent: read again next time */ }
  }, 300);
}
const signatureOf = (book) => `${book.words || 0}:${book.title || ''}`;

/** What a book was last read as, if that still holds -- without reading anything. */
export function knownLanguage(book) {
  const was = book?.id != null ? keptAll()[book.id] : null;
  if (!was) return null;
  const sig = signatureOf(book);
  // Kept with a number of chapters in front (as it was): the rest is what counts.
  return was.sig === sig || was.sig?.replace(/^\d+:/, '') === sig ? was.result : null;
}

/**
 * A book's language, from a few of its chapters (sampleIndexes): read once,
 * kept on this phone until the book changes. A picture book: { code: null,
 * pictures: true }, its words being none.
 */
export async function bookLanguage(book) {
  const known = knownLanguage(book);
  if (known) return known;
  const chapters = await store.chapterCount(book.id);
  let counts = null;
  for (const index of sampleIndexes(chapters)) {
    let chapter = await store.get('chapters', [book.id, index]);
    // Numbered with gaps (a chapter taken out): the next one there is.
    if (!chapter) [chapter] = await store.chapterBatch(book.id, index, 1);
    if (!chapter) continue;
    /* Its html once shown; until then, as most books' chapters are, the file's own
     * XHTML (source) -- the same words in its markup, which textOfHtml strips. */
    const text = textOfHtml(chapter.html ?? chapter.source);
    // From the middle of a long chapter: its heading and a note at its top are not it.
    const middle = text.length > SAMPLE_CHARS ? text.slice(Math.floor((text.length - SAMPLE_CHARS) / 2), Math.floor((text.length + SAMPLE_CHARS) / 2)) : text;
    counts = addCounts(counts, countWords(middle));
  }
  const result = languageOfCounts(counts || {});
  if (!result.code && book.pictureBook) result.pictures = true;
  keep(book.id, { sig: signatureOf(book), result });
  return result;
}

/* ── names ────────────────────────────────────────────────────────────── */

const NAMES = { mixed: 'Mixed', latin: 'Latin script (other)' };
let display = null;
/** A language's name in English ("ko" → "Korean"). */
export function languageName(code) {
  if (!code) return 'No text';
  if (NAMES[code]) return NAMES[code];
  try {
    display ||= new Intl.DisplayNames(['en'], { type: 'language' });
    return display.of(code) || code;
  } catch {
    return code;
  }
}
