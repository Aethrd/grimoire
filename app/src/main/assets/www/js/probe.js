/* Where a contents page's chapters lead, when they are no links.
 *
 * Run by the hidden renderer (WebBridge, Rendering.probe) inside a contents
 * page that has settled -- never in the reader itself. Some sites list their
 * chapters as rows a script makes clickable (a button, a <div> with a click
 * handler, a router's navigate()), with no address anywhere in the page: a
 * reader taps one and is taken to it, but there is no <a href> to list.
 *
 * Here each such row is clicked, once, and where it would go is noted -- not
 * gone to. While this runs the renderer answers every request the page makes
 * with nothing and turns back every navigation (noting its address), so the
 * site is asked for nothing at all: watching costs nothing. What the page's
 * script does with the address is caught on its way out:
 *   history.pushState / replaceState  (a router: refused, so it stays put)
 *   window.open                       (refused)
 *   location.href = … / assign / a form (turned back by the renderer, which
 *                                        hands the address in: __gProbe.nav)
 *   a #hash route                     (put back as it was)
 * Each row that led somewhere is marked data-grimoire-href, and the page is
 * then read as ever: web.js linksOf lists those as it lists links.
 *
 * Only rows that read as a chapter ("14화", "Chapter 3", "第三章", a bare "12.")
 * are clicked, never a control that could change anything (log out, delete,
 * buy, unlock…), and none inside a real link (that link is listed already).
 * Gives up early on a page where the first rows clicked lead nowhere, and
 * stops when told to (__gProbe.stop) or after MAX_MS.
 */
(function () {
  if (window.__gProbe && window.__gProbe.state !== 'done') return;
  var P = window.__gProbe = { state: 'running', clicked: 0, found: 0, nav: null, stop: false };
  var MAX = 400;
  var MAX_MS = 30000;
  var WAIT_MS = 120;
  var GIVE_UP_AFTER = 8;          // clicks with nothing found, from the first
  var began = Date.now();

  var CHAPTER = /(?:제\s*)?\d+(?:\.\d+)?\s*(?:화|회|장)(?![가-힣])|(?:^|[^a-z])(?:chapters?|chap|ch|episodes?|ep)\.?\s*\d|第\s*\S{1,8}?[章话話回]|^\s*#?\d{1,5}\s*(?:[.:)\-–]|$)/i;
  var MARKS = /(?:제\s*)?\d+(?:\.\d+)?\s*(?:화|회)(?![가-힣])|(?:^|[^a-z])(?:chapters?|episodes?)\s*\d|第\s*\S{1,8}?[章话話回]/gi;
  var DANGER = /log\s*-?\s*out|sign\s*-?\s*out|delete|remove|unlock|buy|purchas(?:e|ing)|\bpay\b|payment|subscribe|report|block|logout|로그아웃|삭제|구매|결제|신고|차단|해제|購入|削除|ログアウト|登出|删除|购买|付款/i;
  var tidy = function (s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
  var realHref = function (a) {
    var h = tidy(a && a.getAttribute('href'));
    return !!h && h.charAt(0) !== '#' && !/^javascript:/i.test(h);
  };
  var inLink = function (el) { var a = el.closest && el.closest('a[href]'); return !!a && realHref(a); };
  var holdsLink = function (el) {
    var all = el.querySelectorAll('a[href]');
    for (var i = 0; i < all.length; i++) if (realHref(all[i])) return true;
    return false;
  };
  var clickable = function (el) {
    if (el.matches('[onclick],[role="link"],[role="button"],[role="menuitem"],[role="option"],button,[tabindex],[data-href],[data-url],[data-link]')) return true;
    try { return getComputedStyle(el).cursor === 'pointer'; } catch (e) { return false; }
  };
  var SKIP = /^(A|SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IMG|PICTURE|SVG|PATH|INPUT|SELECT|TEXTAREA|OPTION|HTML|BODY|HEAD|IFRAME|VIDEO|AUDIO|CANVAS|FORM|NAV|HEADER|FOOTER)$/;

  /* The rows: the outermost clickable element that reads as one chapter. A
   * clickable element holding several chapters (the list itself, a pointer
   * cursor passed down to all of it) is not one. */
  var rows = [];
  var last = null;
  var all = document.body ? document.body.getElementsByTagName('*') : [];
  for (var i = 0; i < all.length && rows.length < MAX; i++) {
    var el = all[i];
    if (last && last.contains(el)) continue;
    if (SKIP.test(el.tagName)) continue;
    if (el.closest('nav,header,footer,form,[aria-hidden="true"]')) continue;
    if (el.hasAttribute('data-grimoire-href') || inLink(el) || holdsLink(el)) continue;
    var text = tidy(el.textContent);
    if (!text || text.length > 160 || DANGER.test(text) || !CHAPTER.test(text)) continue;
    if ((text.match(MARKS) || []).length > 1) continue;
    if (!clickable(el)) continue;
    rows.push(el);
    last = el;
  }

  var push = history.pushState;
  var replace = history.replaceState;
  var open = window.open;
  var REFUSED = 'grimoire: noted, not gone to';
  var note = function (url) { if (url != null && P.nav == null) P.nav = String(url); };
  history.pushState = function (state, title, url) { note(url); throw new Error(REFUSED); };
  history.replaceState = function (state, title, url) { note(url); throw new Error(REFUSED); };
  window.open = function (url) { note(url); return null; };
  var swallow = function (event) {
    if (String(event && (event.reason && event.reason.message || event.message) || '').indexOf(REFUSED) >= 0) event.preventDefault();
  };
  window.addEventListener('error', swallow, true);
  window.addEventListener('unhandledrejection', swallow, true);
  var home = location.href;

  var done = function () {
    history.pushState = push;
    history.replaceState = replace;
    window.open = open;
    window.removeEventListener('error', swallow, true);
    window.removeEventListener('unhandledrejection', swallow, true);
    P.state = 'done';
  };

  var at = 0;
  var next = function () {
    if (P.stop || at >= rows.length || Date.now() - began > MAX_MS
        || (P.clicked >= GIVE_UP_AFTER && P.found === 0)) { done(); return; }
    var row = rows[at++];
    if (!row.isConnected) { next(); return; }
    P.nav = null;
    try {
      if (typeof row.click === 'function') row.click();
      else row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    } catch (e) { /* its handler refused, as asked */ }
    P.clicked++;
    setTimeout(function () {
      // A #hash route: the page's own address changed in place -- noted, and put back.
      if (P.nav == null && location.href !== home) {
        P.nav = location.href;
        try { replace.call(history, history.state, '', home); } catch (e) { /* left */ }
        if (location.href !== home) { try { location.hash = new URL(home).hash; } catch (e) { /* left */ } }
      }
      if (P.nav != null) {
        try {
          var url = new URL(P.nav, home);
          if ((url.protocol === 'http:' || url.protocol === 'https:') && url.href.split('#')[0] !== home.split('#')[0]) {
            row.setAttribute('data-grimoire-href', url.href);
            P.found++;
          }
        } catch (e) { /* not an address */ }
      }
      next();
    }, WAIT_MS);
  };
  if (!rows.length) done();
  else next();
})();
