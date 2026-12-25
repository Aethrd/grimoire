/**
 * A book run through a JSON file of edits: an editorial pass, or a list of
 * find → replace pairs. Planned first (nothing written), shown, then applied
 * -- each chapter changed keeping what it was, so its undo still works.
 *
 * Two shapes are read:
 *
 * 1. Chapter edits (an editorial pass, e.g. "crazy_lich_1_editorial.json"):
 *      { meta: {...}, chapters: [ { chapter: 535, file: "OEBPS/text/ch0536.xhtml",
 *        edits: [ { id, paragraph, find, replace, category?, reason? } ] } ] }
 *    -- or a flat { edits: [ { chapter, paragraph, find, replace, ... } ] }.
 *    'paragraph' is the 0-based block in the chapter (0 its heading); 'find'
 *    is exact text in it, there once; an empty 'replace' deletes it, and the
 *    block if that leaves it empty. An edit with action "replace_paragraph"
 *    has no 'find': its block must start with 'find_paragraph_starting', and
 *    its whole text becomes 'replace'.
 *
 * 2. Find → replace pairs, for every chapter, every time each occurs:
 *      { "Suhyeok": "Su-hyeok", ... }  or  [ { find, replace }, ... ]
 *      or  [ [find, replace], ... ]  or  { replacements | pairs: [...] }.
 *
 * Nothing is guessed: an edit whose text is not where it says is looked for
 * near there, then in the whole chapter -- taken only where it is there exactly
 * once -- and otherwise reported by its id, untouched.
 */

import * as store from './store.js';
import { chapterHtml, plainTextOf, countWords } from './parse.js';

const DOMP = new DOMParser();

/** Blocks a chapter's text is in: headings, paragraphs and the like holding no other block. */
const BLOCKS = 'h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,figcaption,dt,dd,td,th,div';

export class NotAnEditFile extends Error {}

const isString = (v) => typeof v === 'string';

/** What a JSON file of edits holds, or NotAnEditFile with why. */
export function readEditFile(text, name = 'edits.json') {
  let data;
  try {
    data = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new NotAnEditFile(`it is not JSON (${error.message})`);
  }
  const title = data?.meta?.book || null;
  // 1. Chapter edits.
  const grouped = Array.isArray(data?.chapters) ? data.chapters
    : Array.isArray(data?.edits) && data.edits.some((e) => e && e.chapter != null) ? groupFlat(data.edits) : null;
  if (grouped) {
    const chapters = [];
    for (const entry of grouped) {
      if (!entry || !Array.isArray(entry.edits)) continue;
      const edits = entry.edits.filter((e) => e && isString(e.replace)
        && (isString(e.find) && e.find.length > 0 || e.action === 'replace_paragraph' && isString(e.find_paragraph_starting)))
        .map((e, n) => ({ ...e, id: e.id != null ? String(e.id) : `${entry.chapter ?? '?'}-${n + 1}`, paragraph: Number.isInteger(e.paragraph) ? e.paragraph : null }));
      if (edits.length) chapters.push({ chapter: entry.chapter ?? null, file: isString(entry.file) ? entry.file : null, edits });
    }
    if (!chapters.length) throw new NotAnEditFile('it lists no edits with a "find" and a "replace"');
    return { kind: 'chapters', name, title, chapters, total: chapters.reduce((n, c) => n + c.edits.length, 0) };
  }
  // 2. Pairs.
  const list = Array.isArray(data) ? data
    : Array.isArray(data?.replacements) ? data.replacements
    : Array.isArray(data?.pairs) ? data.pairs
    : data && typeof data === 'object' && Object.values(data).length && Object.values(data).every(isString)
      ? Object.entries(data) : null;
  if (list) {
    const pairs = list.map((item) => (Array.isArray(item) ? { find: item[0], replace: item[1] }
      : item && typeof item === 'object' ? { find: item.find ?? item.from ?? item.old, replace: item.replace ?? item.to ?? item.new } : null))
      .filter((p) => p && isString(p.find) && p.find.length > 0 && isString(p.replace));
    if (pairs.length) return { kind: 'pairs', name, title, pairs, total: pairs.length };
  }
  throw new NotAnEditFile('it is neither a list of chapter edits nor of find → replace pairs');
}

function groupFlat(edits) {
  const by = new Map();
  for (const edit of edits) {
    if (!edit || edit.chapter == null) continue;
    const key = `${edit.chapter}|${edit.file || ''}`;
    if (!by.has(key)) by.set(key, { chapter: edit.chapter, file: edit.file || null, edits: [] });
    by.get(key).edits.push(edit);
  }
  return [...by.values()];
}

/**
 * Which of the book's chapters each entry is for: its file inside the EPUB the
 * book came from (a chapter remembers it as 'base'), else the number in that
 * file's name (Grimoire's own export: ch0536 is the 536th, index 535), else
 * its chapter number as an index.
 */
export function chapterFor(entry, metas) {
  const byIndex = new Map(metas.map((m) => [m.index, m]));
  if (entry.file) {
    const file = entry.file.replace(/^\/+/, '');
    const tail = file.split('/').slice(-2).join('/');
    const exact = metas.find((m) => m.base && (m.base === file || m.base.endsWith(`/${tail}`) || m.base === tail));
    if (exact) return exact.index;
    const numbered = /(\d+)\.x?html?$/i.exec(file);
    if (numbered && byIndex.has(Number(numbered[1]) - 1)) return Number(numbered[1]) - 1;
  }
  const n = Number(entry.chapter);
  if (Number.isInteger(n) && byIndex.has(n)) return n;
  return null;
}

/** The leaf blocks of a chapter, in order: the paragraphs an edit counts. */
function blocksOf(root) {
  return [...root.querySelectorAll(BLOCKS)].filter((block) => !block.querySelector(BLOCKS));
}

const SPACE = /[\s\u00a0\u2009\u200a\u202f]+/g;

/** A block's text and where each of its text nodes starts in it. */
function textOf(block) {
  const nodes = [];
  let text = '';
  const walker = block.ownerDocument.createTreeWalker(block, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push({ node, start: text.length });
    text += node.data;
  }
  return { text, nodes };
}

/** Every place 'find' is in 'text': exactly, or else with its spaces taken as any spaces. */
function placesOf(text, find) {
  const exact = [];
  for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + Math.max(1, find.length))) exact.push([at, at + find.length]);
  if (exact.length) return exact;
  const pattern = find.trim().split(SPACE).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\u00a0\\u2009\\u200a\\u202f]+');
  if (!pattern) return [];
  return [...text.matchAll(new RegExp(pattern, 'g'))].map((m) => [m.index, m.index + m[0].length]);
}

/** Text start..end of a block replaced by 'replacement', across whatever markup it spans. */
function replaceIn(block, start, end, replacement) {
  const { nodes } = textOf(block);
  const at = (offset, isEnd) => {
    for (let i = 0; i < nodes.length; i++) {
      const { node, start: s } = nodes[i];
      const e = s + node.data.length;
      if (isEnd ? offset > s && offset <= e : offset >= s && offset < e) return [node, offset - s];
    }
    const last = nodes[nodes.length - 1];
    return [last.node, last.node.data.length];
  };
  const range = block.ownerDocument.createRange();
  const [sNode, sOff] = at(start, false);
  const [eNode, eOff] = end > start ? at(end, true) : [sNode, sOff];
  range.setStart(sNode, sOff);
  range.setEnd(eNode, eOff);
  range.deleteContents();
  if (replacement) range.insertNode(block.ownerDocument.createTextNode(replacement));
  block.normalize();
}

const snippet = (text, at, len, room = 40) => {
  const from = Math.max(0, at - room);
  const to = Math.min(text.length, at + len + room);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(SPACE, ' ')}${to < text.length ? '…' : ''}`;
};

const emptied = (block) => !block.textContent.replace(SPACE, '') && !block.querySelector('img, svg, image, hr, br + br');

/**
 * One chapter's edits made in its html. Returns the new html (or null if none
 * applied), a new title if its heading was edited, and what was done and not.
 */
export function editChapter(html, title, edits) {
  const doc = DOMP.parseFromString(`<!doctype html><html><body><div id="g-root">${html}</div></body></html>`, 'text/html');
  const root = doc.getElementById('g-root');
  const blocks = blocksOf(root);   // numbered once: nothing renumbers until every edit is done
  const done = [];
  const failed = [];
  let newTitle = title;
  const touched = new Set();
  for (const edit of edits) {
    if (edit.action === 'replace_paragraph') {
      const starts = (block) => block.textContent.replace(SPACE, ' ').trim().startsWith(edit.find_paragraph_starting.replace(SPACE, ' ').trim());
      let block = blocks[edit.paragraph];
      if (!block || !starts(block)) {
        const found = blocks.filter(starts);
        block = found.length === 1 ? found[0] : null;
      }
      if (!block) { failed.push({ id: edit.id, category: edit.category, why: 'its paragraph was not found', find: edit.find_paragraph_starting }); continue; }
      const before = block.textContent;
      block.textContent = edit.replace;
      touched.add(block);
      done.push({ id: edit.id, category: edit.category, before: snippet(before, 0, 0, 90), after: snippet(edit.replace, 0, 0, 90), paragraph: blocks.indexOf(block) });
      continue;
    }
    // Where it says, then nearby, then anywhere in the chapter -- taken only where it is there once.
    const near = [0, -1, 1, -2, 2, -3, 3].map((d) => blocks[(edit.paragraph ?? -99) + d]).filter(Boolean);
    let target = null;
    let place = null;
    let twice = false;
    // Where it says first; if not there, nearby -- only if there just once in all of nearby.
    const here = near[0] && near[0] === blocks[edit.paragraph] ? placesOf(textOf(near[0]).text, edit.find) : [];
    if (here.length === 1) { target = near[0]; [place] = here; }
    else if (here.length > 1) twice = true;
    else {
      const around = near.slice(1).map((block) => [block, placesOf(textOf(block).text, edit.find)]).filter(([, found]) => found.length);
      if (around.length === 1 && around[0][1].length === 1) [[target, [place]]] = around;
    }
    if (!target) {
      const all = blocks.map((block) => [block, placesOf(textOf(block).text, edit.find)]).filter(([, found]) => found.length);
      const count = all.reduce((n, [, found]) => n + found.length, 0);
      if (count === 1) [[target, [place]]] = all;
      else {
        failed.push({ id: edit.id, category: edit.category, find: edit.find,
          why: count > 1 || twice ? `its text is in the chapter ${count} times, so which one is meant is not clear` : 'its text is not in the chapter (already changed, or the book differs)' });
        continue;
      }
    }
    const { text } = textOf(target);
    const before = snippet(text, place[0], place[1] - place[0]);
    const heading = /^H[1-6]$/.test(target.tagName);
    const oldHeading = heading ? target.textContent : null;
    replaceIn(target, place[0], place[1], edit.replace);
    touched.add(target);
    const nowText = textOf(target).text;
    done.push({ id: edit.id, category: edit.category, before, after: snippet(nowText, place[0], edit.replace.length), paragraph: blocks.indexOf(target) });
    // The chapter's heading edited: its title said so too.
    if (heading && blocks.indexOf(target) === 0) {
      if (newTitle && newTitle.includes(edit.find)) newTitle = newTitle.replace(edit.find, edit.replace);
      else if (newTitle && oldHeading && newTitle.trim() === oldHeading.trim()) newTitle = target.textContent.trim();
    }
  }
  // Emptied by a deletion: the block goes too, now that the numbering no longer matters.
  for (const block of touched) if (emptied(block)) block.remove();
  return { html: done.length ? root.innerHTML : null, title: newTitle, done, failed };
}

/** Find → replace pairs made in a chapter's html: every time each occurs, in its text only. */
export function pairChapter(html, title, pairs) {
  const doc = DOMP.parseFromString(`<!doctype html><html><body><div id="g-root">${html}</div></body></html>`, 'text/html');
  const root = doc.getElementById('g-root');
  const counts = new Array(pairs.length).fill(0);
  const examples = [];
  pairs.forEach((pair, i) => {
    for (const block of blocksOf(root)) {
      let { text } = textOf(block);
      // From the last, so the earlier places stay where they were.
      const found = [];
      for (let at = text.indexOf(pair.find); at >= 0; at = text.indexOf(pair.find, at + pair.find.length)) found.push(at);
      for (let k = found.length - 1; k >= 0; k--) {
        if (examples.length < 3) examples.push({ pair: i, before: snippet(text, found[k], pair.find.length) });
        replaceIn(block, found[k], found[k] + pair.find.length, pair.replace);
      }
      counts[i] += found.length;
      if (found.length && examples.length && examples[examples.length - 1].after == null) {
        ({ text } = textOf(block));
        examples[examples.length - 1].after = snippet(text, Math.max(0, found[0]), pair.replace.length);
      }
    }
  });
  let newTitle = title;
  for (const pair of pairs) if (newTitle) newTitle = newTitle.split(pair.find).join(pair.replace);
  const total = counts.reduce((a, b) => a + b, 0);
  return { html: total ? root.innerHTML : null, title: newTitle, counts, total, examples };
}

/* ── a whole book ───────────────────────────────────────────────────────── */


const wordsOf = (html, lang) => countWords(plainTextOf(html), lang);

/**
 * What a file would do to a book, with nothing written: per chapter its new
 * html and title, what applied and what did not. 'only' limits chapter edits
 * to those categories (null for all).
 */
export async function planBook(book, file, { only = null, onProgress } = {}) {
  const metas = [];
  for (let after = -Infinity; ;) {
    const batch = await store.chapterBatch(book.id, after, 200);
    if (!batch.length) break;
    after = batch[batch.length - 1].index;
    for (const c of batch) metas.push({ index: c.index, base: c.base || null, title: c.title });
  }
  const plan = { file: file.name, kind: file.kind, chapters: [], done: 0, failed: [], unmatched: [], pairs: file.pairs || null, counts: null };
  const wanted = new Map();   // index → edits
  const named = new Map();    // index → the chapter number the file calls it
  if (file.kind === 'chapters') {
    for (const entry of file.chapters) {
      const edits = only ? entry.edits.filter((e) => only.has(e.category || 'other')) : entry.edits;
      if (!edits.length) continue;
      const index = chapterFor(entry, metas);
      if (index == null) {
        plan.unmatched.push({ chapter: entry.chapter, file: entry.file, edits: edits.length });
        plan.failed.push(...edits.map((e) => ({ id: e.id, category: e.category, chapter: entry.chapter, why: 'its chapter is not in this book' })));
        continue;
      }
      wanted.set(index, [...(wanted.get(index) || []), ...edits]);
      named.set(index, entry.chapter);
    }
  } else plan.counts = new Array(file.pairs.length).fill(0);
  const indexes = file.kind === 'chapters' ? [...wanted.keys()].sort((a, b) => a - b) : metas.map((m) => m.index);
  let n = 0;
  for (const index of indexes) {
    const stored = await store.get('chapters', [book.id, index]);
    n += 1;
    onProgress?.(n / indexes.length);
    if (!stored) continue;
    const html = chapterHtml(stored);
    if (file.kind === 'chapters') {
      const result = editChapter(html, stored.title, wanted.get(index));
      plan.done += result.done.length;
      const chapter = named.get(index) ?? index;
      plan.failed.push(...result.failed.map((f) => ({ ...f, chapter })));
      if (result.html != null) plan.chapters.push({ index, chapter, title: stored.title, newTitle: result.title, html: result.html, done: result.done, failed: result.failed });
    } else {
      const result = pairChapter(html, stored.title, file.pairs);
      result.counts.forEach((c, i) => { plan.counts[i] += c; });
      plan.done += result.total;
      if (result.html != null || result.title !== stored.title) {
        plan.chapters.push({ index, title: stored.title, newTitle: result.title, html: result.html ?? html, done: result.examples, total: result.total });
      }
    }
    // A breath now and then: a long book is planned without the app freezing.
    if (n % 20 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  return plan;
}

/**
 * A plan written into the book. Each chapter keeps what it was before its first
 * edit ('unedited', as a hand edit does -- "Undo chapter's edits" still works),
 * and what it was before this run ('beforeRun'), so the whole run can be undone
 * at once while it is the last. Returns the run.
 */
export async function applyPlan(book, plan, { onProgress } = {}) {
  const run = { id: `run-${Date.now().toString(36)}`, file: plan.file, at: Date.now(), chapters: [], edits: plan.done };
  let words = 0;
  let n = 0;
  for (const change of plan.chapters) {
    const stored = await store.get('chapters', [book.id, change.index]);
    n += 1;
    onProgress?.(n / plan.chapters.length);
    if (!stored) continue;
    const was = chapterHtml(stored);
    const newWords = wordsOf(change.html, book.lang);
    words += newWords - (stored.words || 0);
    await store.put('chapters', {
      ...stored,
      html: change.html,
      source: undefined,
      words: newWords,
      title: change.newTitle || stored.title,
      unedited: stored.unedited ?? was,
      uneditedTitle: stored.uneditedTitle ?? stored.title,
      beforeRun: { run: run.id, html: was, words: stored.words || 0, title: stored.title, unedited: stored.unedited ?? null },
      editedAt: run.at,
    });
    run.chapters.push(change.index);
  }
  const held = await store.get('books', book.id);
  if (held) await store.put('books', { ...held, words: Math.max(0, (held.words || 0) + words), editedAt: run.at, lastEditRun: run });
  return run;
}

/** The book's last run undone: each chapter it changed as it was before it, if not changed since. */
export async function undoRun(book) {
  const held = await store.get('books', book.id);
  const run = held?.lastEditRun;
  if (!run) return { restored: 0, kept: 0 };
  let restored = 0;
  let kept = 0;
  let words = 0;
  for (const index of run.chapters) {
    const stored = await store.get('chapters', [book.id, index]);
    if (!stored?.beforeRun || stored.beforeRun.run !== run.id || stored.editedAt !== run.at) { kept += 1; continue; }
    const { beforeRun, ...rest } = stored;
    words += beforeRun.words - (stored.words || 0);
    const back = { ...rest, html: beforeRun.html, words: beforeRun.words, title: beforeRun.title, editedAt: Date.now() };
    if (beforeRun.unedited == null) { delete back.unedited; delete back.uneditedTitle; delete back.editedAt; }
    await store.put('chapters', back);
    restored += 1;
  }
  const { lastEditRun, ...rest } = held;
  await store.put('books', { ...rest, words: Math.max(0, (held.words || 0) + words) });
  return { restored, kept };
}
