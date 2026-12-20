package com.grimoire.ereader;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;
import com.google.mlkit.vision.text.japanese.JapaneseTextRecognizerOptions;
import com.google.mlkit.vision.text.korean.KoreanTextRecognizerOptions;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;
import java.net.CookiePolicy;
import java.net.HttpCookie;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Collections;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Pages fetched from the web, for the bulk downloader.
 *
 * A page cannot do this itself: every site it would ask is another origin,
 * and almost none of them send the headers that would let a page read what
 * they answer. So the request is made here, natively, and only ever because
 * the reader asked for one particular address -- nothing is fetched on its
 * own, and nothing but http and https is fetched at all.
 *
 * What comes back is written to a file and served to the page over the app's
 * own origin, the same way a file handed over from another app is, rather
 * than sent across the bridge as text: a long chapter with its pictures is
 * megabytes, and a string that size crossing the bridge is held three times
 * over.
 *
 * Cookies a site sets are kept in memory for as long as the app is open, so a
 * site that hands out a session on its contents page still recognises the
 * chapters asked for after it. They are never written anywhere, and the
 * reader's own WebView keeps none.
 */
public class WebBridge {

    private static final String TAG = "GrimoireWeb";
    private static final String ORIGIN = "https://appassets.androidplatform.net";
    private static final int CONNECT_MS = 15000;
    private static final int READ_MS = 30000;
    private static final int MAX_REDIRECTS = 8;
    /** A chapter is kilobytes and a picture a few megabytes. Anything past
     *  this is not a page of a book. */
    private static final long MAX_BYTES = 40L * 1024 * 1024;

    private final Activity activity;
    private final WebView webView;
    /** A few at a time -- books from different sites side by side. Each site is
     *  still asked no faster than its delay allows (web.js, pacer): this is only
     *  how many requests, to all sites together, may be on their way at once. */
    private final ExecutorService io = Executors.newFixedThreadPool(10);
    private final java.net.CookieManager cookies = new java.net.CookieManager(null, CookiePolicy.ACCEPT_ALL);
    /** A few pages rendered at once -- each in a browser of its own -- but never
     *  two of one site: those share the site's cookies, and a site that keeps
     *  "the chapter being read" with them handed each the other's chapter (5화
     *  came back as 6화, and 6화 as 5화). Books from different sites downloaded
     *  side by side no longer wait on one another's pages. */
    private static final int RENDER_BROWSERS = 4;
    private final ExecutorService renderer = Executors.newFixedThreadPool(RENDER_BROWSERS);
    /** Chapters read by OCR: one picture at a time, off the main thread (see readStory). */
    private final ExecutorService ocrReader = Executors.newSingleThreadExecutor();
    /* A second reader, for a chapter read two screens at once ("d", the reader's
     * setting): each lane its own thread and its own recognisers, as one recogniser
     * reads one picture at a time. */
    private final ExecutorService ocrReader2 = Executors.newSingleThreadExecutor();
    private final Map<String, TextRecognizer> recognisers = new HashMap<>();
    /* OCR a page at a time, across every book downloading: the page reading holds the
     * turn, the others wait for it on their own pages, asking the site nothing. The two
     * OCR threads are the whole app's, so pages read side by side only queued their
     * screens there -- each holding pictures and a browser meanwhile, and a screen kept
     * waiting long enough was given up on as unreadable. One at a time, a page has both
     * threads (with "two screens at once") and is done sooner, and the next starts then.
     * Main thread only. */
    private Rendering ocrTurn;
    private final java.util.ArrayDeque<Rendering> ocrTurns = new java.util.ArrayDeque<>();
    /** A page waits its turn to be read by OCR for at most this long; then it is given up on. */
    static final long OCR_TURN_MAX_MS = 10 * 60000;

    private void nextOcrTurn() {
        ocrTurn = null;
        for (Rendering next; (next = ocrTurns.poll()) != null; ) {
            if (next.view == null || next.done.getCount() == 0) continue;
            next.ocrTurnCame();
            return;
        }
    }

    /** How many pages are being read by OCR now (each page while its OCR runs): ML Kit reads them on one thread. */
    private final java.util.concurrent.atomic.AtomicInteger ocrReading = new java.util.concurrent.atomic.AtomicInteger();
    private final java.util.Set<String> renderingSites = new java.util.HashSet<>();
    /** Counted up by each Pause (stopAll): a page asked for before it, still waiting its
     *  turn, is never opened -- its answer is no longer wanted, and opening it kept the
     *  first page after the pause waiting behind it. */
    private final java.util.concurrent.atomic.AtomicInteger stops = new java.util.concurrent.atomic.AtomicInteger();
    private final Handler main = new Handler(Looper.getMainLooper());
    /** How long a page may take to settle, and how long it must stay still
     *  to count as settled -- each longer at every level of patience the page
     *  asks for (a chapter that came back empty is asked for more patiently). */
    private static final long RENDER_MAX_MS = 40000;
    private static final long RENDER_MAX_STEP_MS = 10000;
    /** How long a page that says to wait -- a check at work, "잠시만 기다려",
     *  a spinner -- is waited on, on the same page, before it is given up:
     *  never reloaded meanwhile. */
    private static final long RENDER_WAIT_MS = 180000;
    /** How long a site's own access check ("Verifying access…") is waited on, before it is
     *  taken for one that wants a person: handed to the reader (ACCESS_CHECK). */
    private static final long ACCESS_WAIT_MS = 45000;
    static final String ACCESS_CHECK = "the site\u2019s own access check (\u201cVerifying access\u2026\u201d) did not let the "
            + "download through (a browser check) \u2014 tap Open the site, read a chapter there so the check passes, then Done";
    private static final long RENDER_QUIET_MS = 2500;
    private static final long RENDER_QUIET_STEP_MS = 2000;
    /** How often the open page is looked at. Looking is on the phone, in the page already
     *  there -- it asks the site for nothing -- so it can be often. */
    private static final long RENDER_POLL_MS = 100;
    /** How long a chapter's story must stop growing to be taken, and longer on a try
     *  asked for patiently (its last try came back short). */
    private static final long STORY_STILL_MS = 500;
    /** Characters of story below which a text-only chapter is taken to have none yet. */
    private static final int STORY_SOME = 200;
    /** How long a text-only chapter with no story yet is watched, on the same page, before
     *  it is let go -- and only then asked for again: a reload is a request, and a delay.
     *  Watched while the page is still doing something; let go sooner once it has gone
     *  wholly still (STORY_GIVE_UP_MS), when nothing more is coming of it. */
    private static final long STORY_WAIT_MS = 90000;
    private static final long STORY_GIVE_UP_MS = 20000;
    private static final long STORY_STILL_PATIENT_MS = 2000;
    /** Once a chapter's story is there and still, the page is stayed on a few seconds more,
     *  as a reader would -- 3 s, give or take 1 -- and taken only if its story has not
     *  grown meanwhile. The time is taken off the delay before the next page (web.js,
     *  pacer), so a chapter takes no longer, and pages are no closer together. */
    private static final long CONFIRM_MS = 3000;
    private static final long CONFIRM_JITTER_MS = 1000;
    /** How much a story must grow by to count as more of it coming: a hundredth, and at least this. */
    private static final int STORY_SLACK = 40;

    static int storySlack(int story) {
        return Math.max(STORY_SLACK, Math.max(0, story) / 100);
    }

    /** The longest a story is stayed on to confirm it, however it keeps changing. */
    private static final long CONFIRM_MAX_MS = 12000;
    /** How long a page whose content is plainly there -- a list with its
     *  chapters, a chapter with its story -- must stay still. The full quiet
     *  spell is for a page where that cannot be seen. */
    private static final long READY_QUIET_MS = 900;
    private static final long READY_LIST_QUIET_MS = 1200;
    /** A chapter's story, in one block of text, long enough to be the chapter. */
    private static final int READY_STORY = 1500;
    /** The longest wait before reading a page the reader may set (web.js READ_WAIT_MAX). */
    private static final long READ_WAIT_MAX_MS = 60000;
    /** A short chapter: this much, over at least this many lines. */
    private static final int SHORT_STORY = 400;
    private static final int SHORT_STORY_LINES = 8;
    /** A page still waiting on a request this many quiet spells on has one
     *  that never ends (a live feed, an advert): it is taken as it stands. */
    private static final int RENDER_STUCK_SPELLS = 4;
    private final String userAgent;
    /** Mobile data for a download whose Wi-Fi has lost the internet (see NetworkFallback). */
    private final NetworkFallback network;

    WebBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
        this.network = new NetworkFallback(activity.getApplicationContext());
        String agent;
        try {
            // The phone's own browser engine, as itself: a site serves this
            // the same page it would serve the browser.
            agent = WebSettings.getDefaultUserAgent(activity);
        } catch (Exception e) {
            agent = "Mozilla/5.0 (Linux; Android) AppleWebKit/537.36 (KHTML, like Gecko) Mobile";
        }
        this.userAgent = agent;
        // Whatever an earlier run left behind is of no use now.
        File[] old = dir().listFiles();
        if (old != null) for (File file : old) //noinspection ResultOfMethodCallIgnored
            file.delete();
        /* The sites' cookies are kept from one launch to the next, as a phone's
         * browser keeps them: a check the reader passed is passed still, until
         * the site says it has run out, and the site sees the reader it saw
         * before rather than someone new each time the app is opened. Cleared
         * for a site with forgetSite. */
    }


    private File dir() {
        File dir = new File(MainActivity.handoffDir(activity), "web");
        if (!dir.exists() && !dir.mkdirs()) Log.w(TAG, "Could not make the download directory");
        return dir;
    }

    /**
     * Fetch one address. Answers through window.Grimoire.settleWeb with the
     * address it ended up at, the status, the type, and where the page can
     * read what came back.
     */
    @JavascriptInterface
    public void fetch(final String id, final String address) {
        fetchFrom(id, address, null);
    }

    /** As fetch, saying the page it is asked from (a picture book's pictures, see download). */
    @JavascriptInterface
    public void fetchFrom(final String id, final String address, final String referer) {
        io.execute(() -> {
            String safeId = id == null ? "x" : id.replaceAll("[^A-Za-z0-9_-]", "_");
            File target = new File(dir(), safeId);
            try {
                JSONObject result = download(address, target, referer);
                result.put("path", ORIGIN + "/handoff/web/" + Uri.encode(safeId));
                settle(id, true, result.toString());
            } catch (Exception e) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
                Log.w(TAG, "Could not fetch " + address, e);
                settle(id, false, describe(e));
            }
        });
    }

    /**
     * Mobile data, asked for after a page could not reach its site. Answers through
     * settleWeb, always "ok", with {"ok":true,"on":"mobile"} when the app has moved
     * to mobile data, or {"ok":false,"why":...}: "wifi_ok" (Wi-Fi has the internet:
     * the trouble is the site's), "no_mobile" (mobile data off, no SIM, no signal),
     * "on_mobile" / "not_wifi" (nothing for the app to change), "busy". Up to about
     * 20 seconds: Android looks at Wi-Fi again, then is given time to offer mobile data.
     */
    @JavascriptInterface
    public void useMobileData(final String id) {
        io.execute(() -> network.useMobileData((json) -> settle(id, true, json)));
    }

    /** Back on Wi-Fi if the app is on mobile data and Wi-Fi has had the internet for a minute. */
    @JavascriptInterface
    public boolean wifiBack() {
        return network.wifiBack();
    }

    /** Back to the phone's own network: the download that asked for mobile data is over. */
    @JavascriptInterface
    public void releaseNetwork() {
        network.release();
    }

    /** "mobile" (moved there by the app), "mobile_default", "wifi", "other" or "none". */
    @JavascriptInterface
    public String networkState() {
        return network.state();
    }

    /**
     * As fetch, with a form posted, as a site's own page posts it when its script asks
     * for part of the page -- Novelpia's list of chapters (web.js, novelpiaList). The
     * page it is asked from is said, as the browser says it. Only the first request is
     * posted: a redirect after it is followed by asking, as the browser does.
     */
    @JavascriptInterface
    public void fetchForm(final String id, final String address, final String form, final String referer) {
        io.execute(() -> {
            String safeId = id == null ? "x" : id.replaceAll("[^A-Za-z0-9_-]", "_");
            File target = new File(dir(), safeId);
            try {
                JSONObject result = download(address, target, referer, form == null ? "" : form);
                result.put("path", ORIGIN + "/handoff/web/" + Uri.encode(safeId));
                settle(id, true, result.toString());
            } catch (Exception e) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
                Log.w(TAG, "Could not fetch " + address, e);
                settle(id, false, describe(e));
            }
        });
    }

    /**
     * Open one address in an unseen browser, let its scripts build the page,
     * and answer as fetch does, with the page as it then stands.
     *
     * For sites that send an empty frame and build every page in script, and
     * for those that let only a browser past their bot check: to either, a
     * plain request gets nothing to read. The page is loaded in a WebView of
     * its own, never the reader's, with scripts on and nothing of the app
     * reachable from it. It counts as ready once its text and links have
     * stopped changing for a moment (a contents page scrolled to the end on
     * the way, for a list that loads more as it is scrolled), or at the latest after
     * RENDER_MAX_MS, and the browser is thrown away after each page.
     *
     * Cookies: the reader keeps none, but a bot check is passed by a cookie,
     * so while the app is open the renderer's are kept, and handed to plain
     * fetches of the same site too. They are cleared when the app next opens.
     */
    @JavascriptInterface
    public void render(final String id, final String address, final String patience, final String list) {
        renderWith(id, address, patience, list, null);
    }

    /** As render, and once the page is there, its own controls pressed by `step`: a
     *  script run on the page again and again until it answers "done" (then the page
     *  is watched afresh and taken as ever) or "fail:<why>". For a reader whose
     *  chapters have no addresses -- ArchiveDB's, its contents opened and a row tapped
     *  (web.js, archiveDbStep). `list` "s": a contents page, never scrolled. Never
     *  for a page still behind a check. */
    @JavascriptInterface
    public void renderStep(final String id, final String address, final String patience, final String list, final String step) {
        renderWith(id, address, patience, list, step == null || step.trim().isEmpty() ? null : step);
    }

    private void renderWith(final String id, final String address, final String patience, final String list, final String step) {
        // Scrolled to the end only for a contents page, for a list that loads
        // more as it is scrolled. Never a chapter: a reader that puts the
        // next chapter under this one when the end is reached would go on
        // adding chapters for as long as it was scrolled (a hundred, once).
        final boolean scroll = list != null && (list.equals("1") || list.startsWith("1:"));
        /* "1:gap:jitter": a contents page whose "show more" is pressed, as a reader
         * would, gap ± jitter apart, for as long as it brings more (see poll). */
        long gap = -1;
        long jitter = 0;
        if (scroll && list.startsWith("1:")) {
            String[] bits = list.split(":");
            try {
                gap = Math.max(0, Long.parseLong(bits[1]));
                if (bits.length > 2) jitter = Math.max(0, Long.parseLong(bits[2]));
            } catch (NumberFormatException ignored) {
                gap = -1;
            }
        }
        final long pressGap = gap;
        final long pressJitter = jitter;
        // "t": a chapter wanted for its text alone -- one with none is no chapter.
        final boolean textOnly = "t".equals(list);
        // "p": a picture book's episode -- its pictures loaded, walked through, and taken (see PB_WALK).
        final boolean pictureBook = "p".equals(list);
        // "2", or "0o": a level, and "o" when the site has been found to need
        // nothing kept out (its pages come only with everything let in).
        String asked = String.valueOf(patience).trim();
        /* "@1500" at its end: the reader's wait before reading, for this site -- the page
         * left that long before it is looked at at all. A chapter's only; its own time,
         * on top of the delay between pages (web.js, download). */
        long waitAsked = 0;
        int waitAt = asked.indexOf('@');
        if (waitAt >= 0) {
            try {
                waitAsked = Math.max(0, Math.min(READ_WAIT_MAX_MS, Long.parseLong(asked.substring(waitAt + 1).trim())));
            } catch (NumberFormatException ignored) {
                // Unreadable: no wait.
            }
            asked = asked.substring(0, waitAt);
        }
        final long readWait = scroll ? 0 : waitAsked;
        // "d" after the OCR letter: two screens read at once (the reader's setting).
        final boolean ocrTwo = asked.endsWith("d");
        if (ocrTwo) asked = asked.substring(0, asked.length() - 1);
        // "x": the chapter's words read by OCR, from the page as it shows (see readStory);
        // "a": so only where the words as sent come out garbled (see GARBLED).
        final boolean ocr = (asked.endsWith("x") || asked.endsWith("a")) && !scroll;
        final boolean ocrAuto = asked.endsWith("a");
        if (asked.endsWith("x") || asked.endsWith("a")) asked = asked.substring(0, asked.length() - 1);
        boolean open = asked.endsWith("o");
        if (open) asked = asked.substring(0, asked.length() - 1);
        int level = 0;
        try {
            level = Math.max(0, Math.min(3, Integer.parseInt(asked)));
        } catch (NumberFormatException ignored) {
            // Not a number: the usual patience.
        }
        final long quietMs = RENDER_QUIET_MS + level * RENDER_QUIET_STEP_MS;
        // Other sites' adverts and trackers kept out, unless the page is asked
        // for with everything let in ("o"): the waiting and the letting in are
        // asked for apart (see web.js, askAgain).
        final boolean ownSiteOnly = !open;
        final long maxMs = RENDER_MAX_MS + level * RENDER_MAX_STEP_MS;
        /* Pictures, fonts and video left out only where other sites' adverts are kept
         * out anyway. A site found to need everything let in may be one that holds its
         * chapter back until its adverts have shown: leaving out their pictures did that
         * to every chapter, each then coming only at the third try. */
        final boolean skipHeavy = ownSiteOnly && !pictureBook;
        final int askedAt = stops.get();
        final long requestedAt = System.currentTimeMillis();
        renderer.execute(() -> {
            String safeId = id == null ? "x" : id.replaceAll("[^A-Za-z0-9_-]", "_");
            File target = new File(dir(), safeId);
            try {
                URL url = new URL(address);
                String scheme = url.getProtocol().toLowerCase(Locale.ROOT);
                if (!scheme.equals("http") && !scheme.equals("https")) {
                    throw new IOException("only web addresses can be downloaded");
                }
                // Pictures, fonts and video are never what the reader takes from a page --
                // the pictures it keeps are fetched on their own, from their addresses --
                // so they are not loaded. At the most patient try, everything is.
                Rendering job = new Rendering(address, quietMs, maxMs, scroll, ownSiteOnly, skipHeavy, textOnly);
                job.pressGap = pressGap;
                job.pressJitter = pressJitter;
                job.ocr = ocr;
                job.pictureBook = pictureBook;
                job.ocrAuto = ocrAuto;
                job.ocrTwo = ocrTwo;
                job.readWait = readWait;
                job.step = step;
                // One page of a site at a time: another of its pages waits its turn here.
                String siteKey = job.site == null ? address : job.site;
                /* Never longer than the app waits for this page (web.js, fetchNative): given up
                 * there, it is not left here holding one of the few threads every site's pages
                 * share -- a few such, and nothing from any site was read until the app was
                 * closed and opened again. */
                final long turnBy = System.currentTimeMillis() + (pressGap >= 0 ? PRESS_MAX_MS : RENDER_WAIT_MS) + (ocr ? OCR_MAX_MS : 0) + (pictureBook ? PB_MAX_MS : 0) + readWait;
                synchronized (renderingSites) {
                    while (renderingSites.contains(siteKey) && stops.get() == askedAt && !clearedSince(address, requestedAt)) {
                        long left = turnBy - System.currentTimeMillis();
                        if (left <= 0) throw new IOException("the site's other page took too long");
                        renderingSites.wait(Math.min(left, 5000));
                    }
                    // Paused while it waited: not opened.
                    if (stops.get() != askedAt) throw new IOException("paused");
                    // Its address cleared on the page while it waited: not opened either -- no request the reader no longer wants.
                    if (clearedSince(address, requestedAt)) throw new IOException("cleared");
                    renderingSites.add(siteKey);
                }
                try {
                    main.post(job::start);
                    /* Given as long again as it waited for its turn to be read by OCR (another
                     * book's page reading meanwhile) -- for up to OCR_TURN_MAX_MS of waiting. */
                    final long given = (pressGap >= 0 ? PRESS_MAX_MS : RENDER_WAIT_MS) + 20000 + (ocr ? OCR_MAX_MS : 0) + (pictureBook ? PB_MAX_MS : 0) + readWait;
                    final long began = System.currentTimeMillis();
                    while (true) {
                        long queued = job.ocrQueuedAt;
                        long waited = Math.min(OCR_TURN_MAX_MS, job.ocrTurnWaited + (queued > 0 ? System.currentTimeMillis() - queued : 0));
                        long left = began + given + waited - System.currentTimeMillis();
                        if (queued > 0 && System.currentTimeMillis() - queued > OCR_TURN_MAX_MS) {
                            main.post(job::finish);
                            throw new IOException("other books' pages were being read by OCR for too long — it will be tried again");
                        }
                        if (left <= 0) {
                            main.post(job::finish);
                            throw new IOException("the site took too long to answer");
                        }
                        if (job.done.await(Math.min(left, 5000), TimeUnit.MILLISECONDS)) break;
                    }
                } finally {
                    synchronized (renderingSites) {
                        renderingSites.remove(siteKey);
                        renderingSites.notifyAll();
                    }
                }
                if (job.error != null) throw new IOException(job.error);
                // Decoded here, not on the main thread: a page can run to
                // megabytes, and the app would stop answering meanwhile.
                Object text = new JSONTokener(job.raw == null ? "null" : job.raw).nextValue();
                if (!(text instanceof String) || ((String) text).isEmpty()) {
                    throw new IOException("the page came back empty");
                }
                // Its scripts, styles, frames and icons out before the reader
                // parses it: it needs the words and the links, and a page of
                // adverts is mostly the rest -- parsed on the app's own thread.
                String lean;
                try {
                    lean = LEAN.matcher((String) text).replaceAll("");
                } catch (Throwable tooMuch) {
                    lean = (String) text;   // the whole page, then: slower, not lost
                }
                byte[] bytes = lean.getBytes(StandardCharsets.UTF_8);
                try (OutputStream out = new FileOutputStream(target)) {
                    out.write(bytes);
                }
                keepRenderedCookies(job.finalUrl);
                JSONObject result = new JSONObject();
                result.put("url", job.finalUrl);
                result.put("status", 200);
                result.put("type", "text/html; charset=utf-8");
                result.put("bytes", bytes.length);
                result.put("rendered", true);
                result.put("dwell", job.dwell);
                if (ocr) result.put("ocr", job.ocrLines);
                // Where a chapter's reading by OCR went (ms), for the reader to see.
                JSONObject ocrTimes = ocr ? job.ocrTimes() : null;
                if (ocrTimes != null) result.put("ocrTime", ocrTimes);
                result.put("path", ORIGIN + "/handoff/web/" + Uri.encode(safeId));
                settle(id, true, result.toString());
            } catch (Exception e) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
                Log.w(TAG, "Could not render " + address, e);
                settle(id, false, describe(e));
            }
        });
    }

    /* ── the site, shown ───────────────────────────────────────────────────
     *
     * A site behind a check -- Cloudflare's "Just a moment", "잠시만
     * 기다리십시오" -- that the unseen browser cannot pass: it is not shown,
     * and some checks want to be seen, or a box ticked. So the site is shown
     * instead, over the app, in a browser of the same kind with the same
     * cookies: the check is passed there, by itself or by a tap, and what it
     * leaves (its cookie) lets the unseen browser in after. Done, at the
     * foot, closes it. Also what to open to see a site as the downloader does.
     */
    private View shown;
    private String shownId;
    private WebView shownView;

    @JavascriptInterface
    public void showSite(final String id, final String address) {
        openShown(id, address, false);
    }

    /** The site shown to pick chapters from by hand: long-press one and drag over the
     *  rest (or tap the first and then the last), then Use selected -- the links in
     *  the selection, in the page's order, are what is answered. */
    @JavascriptInterface
    public void pickFromSite(final String id, final String address) {
        openShown(id, address, true);
    }

    /** Whether the shown site is for picking links (see pickFromSite). */
    private boolean shownPicking;

    /* Into a page shown for picking: links marked by the finger.
     *
     *   hold a link, then drag: every link from it to the one under the finger
     *   is marked; near the top or bottom the page scrolls on. The hold is
     *   noticed by the app, before the page (see openShown's touch listener),
     *   which tells the page here: holdAt, dragTo, release -- Android's own
     *   long-press (a selection, a link's menu) or the page starting to scroll
     *   otherwise took the touch away, and the hold did nothing;
     *   or tap one chapter, then another: both and everything between marked.
     *
     * A chapter tapped is marked, not followed. What only opens out the list --
     * "더보기", "펼치기", "Show more", a link that goes nowhere but the page's own
     * script -- is let through: some lists are opened out before they can be
     * picked from. The page's guards against selecting and copying (and its
     * long-press menu) are set aside. Added before the page's own scripts run. */
    private static final String PICKABLE = "(function(){if(window.__gPick)return;"
            + "var p=window.__gPick={start:null,from:null,at:0,mode:'pick'};"
            + "var css='*{-webkit-user-select:text!important;user-select:text!important}'"
            + "+'.__gPicked{background:rgba(216,167,177,.38)!important;outline:1px solid #d8a7b1!important}'"
            + "+'.__gPickStart{outline:3px solid #d8a7b1!important;outline-offset:2px}'"
            + "+'html,body,*{scroll-behavior:auto!important}'+'#__gPickCover{position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483646;background:transparent;touch-action:pan-y;-webkit-touch-callout:none!important;-webkit-user-select:none!important;user-select:none!important}'"
            + "+'#__gPickCount{position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;padding:5px 12px;border-radius:999px;background:#2a2430;color:#f1ecf4;font:600 13px/1.3 sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.4);pointer-events:none}';"
            + "var addStyle=function(){if(document.getElementById('__gPickStyle'))return;var st=document.createElement('style');st.id='__gPickStyle';st.textContent=css;(document.head||document.documentElement).appendChild(st);};"
            + "if(document.documentElement)addStyle();"
            + "document.addEventListener('DOMContentLoaded',addStyle);"
            + "['selectstart','copy'].forEach(function(t){window.addEventListener(t,function(e){e.stopImmediatePropagation();},true);});"
            + "window.addEventListener('contextmenu',function(e){e.preventDefault();e.stopImmediatePropagation();},true);"
            /* Novelpia (novelpia.com, not its global site): a chapter on its list is a row with no
             * link in it -- <tr data-episode-no="..."> opened by the page's script -- so nothing on
             * the list could be held or tapped to pick. There a row is taken as the link to its
             * chapter, /viewer/<its number>, named by its title (<b>), without "무료"/"유료" before it.
             * Every other site as before. */
            + "var NP=/(^|\\.)novelpia\\.com$/i.test(location.hostname)&&!/^global\\./i.test(location.hostname);"
            + "var NP_ROW='tr[data-episode-no]';"
            /* ArchiveDB (archivedb.novelpia.workers.dev): its Contents rows (role="option") load a
             * chapter into the same page, the address never changing. A row is taken as the
             * reader's address with its place in the list after it, #grimoire-row=<n> -- what
             * web.js reads it by (archiveDbStep). Every other site as before. */
            + "var AD=/^archivedb\\.novelpia\\.workers\\.dev$/i.test(location.hostname);"
            + "var AD_ROW='[role=\"listbox\"] [role=\"option\"]';"
            + "var SEL='a[href],[data-href],[data-url],[data-link]'+(NP?','+NP_ROW:'')+(AD?','+AD_ROW:'');"
            + "var hrefOf=function(e){var h=e.getAttribute('href');if(h!=null)return h;if(NP&&e.matches&&e.matches(NP_ROW))return '/viewer/'+encodeURIComponent(e.getAttribute('data-episode-no')||'');"
            + "if(AD&&e.matches&&e.matches(AD_ROW)){var at=Array.prototype.indexOf.call(document.querySelectorAll(AD_ROW),e);return at<0?'':location.origin+location.pathname+'#grimoire-row='+(at+1);}"
            + "return e.getAttribute('data-href')||e.getAttribute('data-url')||e.getAttribute('data-link')||'';};"
            /* What a finger on e picks: the link it is in -- on Novelpia, the chapter's row, even
             * where something in the row is a link of its own. */
            + "p.sel=SEL;p.hrefOf=hrefOf;"
            + "var pickOf=function(e){if(!e||!e.closest)return null;var a=e.closest(SEL);if(NP){var r=e.closest(NP_ROW);if(r&&(!a||a===r||r.contains(a)))return r;}if(AD){var q=e.closest(AD_ROW);if(q)return q;}return a;};"
            + "var all=function(){return Array.prototype.slice.call(document.querySelectorAll(SEL)).filter(chapterish);};"
            + "var MORE=/^\\s*([+▼▽∨⌄]|(이전|다음)?\\s*(회차|목록)?\\s*(더\\s*보기|펼치기|펼쳐보기|전체\\s*보기|모두\\s*보기)|전체|show\\s*(more|all)|load\\s*more|view\\s*all|see\\s*all|more|expand|all\\s*chapters)\\s*[▼▽+…]*\\s*$/i;"
            + "var chapterish=function(a){var h=hrefOf(a);if(!h||/^\\s*(#|javascript:)/i.test(h))return false;try{var u=new URL(h,location.href);if(!/^https?:$/.test(u.protocol))return false;if(u.origin+u.pathname+u.search===location.origin+location.pathname+location.search&&!/^#grimoire-row=\\d+$/.test(u.hash))return false;}catch(x){return false;}var t=(a.textContent||'').replace(/\\s+/g,' ');return !MORE.test(t)&&!pager(t,h);};"
            /* A list's own page links -- Next, Prev, a page's number, "398 to 447" -- are not
             * chapters: a tap on one goes to that page (what is marked is kept), never marks it. */
            + "var PAGER=/^\\s*(next|prev(ious)?|older|newer|first|last|[\u00ab\u00bb\u2039\u203a<>]+|\ub2e4\uc74c|\uc774\uc804|\ucc98\uc74c|\ub9c8\uc9c0\ub9c9|\u4e0b\u4e00?\u9875|\u4e0a\u4e00?\u9875|\u9996\u9875|\u5c3e\u9875|\u6b21\u3078|\u524d\u3078)(\\s*(page|\ud398\uc774\uc9c0|[\u00bb\u203a>]))?\\s*$/i;"
            + "var pager=function(t,h){if(PAGER.test(t))return true;return /^\\s*\\d+(\\s*(to|~|-|\u2013)\\s*\\d+)?\\s*$/i.test(t)&&/[?&](page|p|pg)=\\d+|\\/page\\/\\d+/i.test(h);};"
            + "var count=function(){var n=document.querySelectorAll('.__gPicked').length,k=restored?keep():kget(),o=others(k),b=document.getElementById('__gPickCount');if(!n&&!o){if(b)b.remove();return;}if(!b){b=document.createElement('div');b.id='__gPickCount';(document.body||document.documentElement).appendChild(b);}b.textContent=(n+o)+' picked'+(o?' \u00b7 '+o+' on other pages':'');};"
            /* Picked across the pages of a list: what is marked on a page is kept (this
             * window's session, so a new picking starts clean) when Next or a page number
             * is pressed, marked again on coming back, and counted with the rest. Before,
             * a list of nine pages could only be had one page at a time. */
            + "var KP='__gPickKept';var kget=function(){try{return JSON.parse(sessionStorage.getItem(KP)||'null')||{pages:{},order:[],listed:{}};}catch(x){return{pages:{},order:[],listed:{}};}};"
            + "var kset=function(v){try{sessionStorage.setItem(KP,JSON.stringify(v));}catch(x){}};"
            + "var pageKey=function(){return location.origin+location.pathname+location.search;};"
            + "var absOf=function(a){try{return new URL(hrefOf(a),location.href).href;}catch(x){return '';}};"
            + "var keep=function(){var k=kget(),key=pageKey(),mine=[],seen={},shown={};k.listed=k.listed||{};all().forEach(function(a){shown[absOf(a)]=1;});Array.prototype.forEach.call(document.querySelectorAll('.__gPicked'),function(a){var u=absOf(a);if(!u||seen[u])return;seen[u]=1;mine.push({url:u,text:p.nameOf?p.nameOf(a).slice(0,200):''});});"
            // One kept but not (yet) on the page -- a list still drawing itself -- stays kept; one shown and not marked was let go.
            + "(k.pages[key]||[]).forEach(function(m){if(!seen[m.url]&&!shown[m.url]){seen[m.url]=1;mine.push(m);}});"
            + "if(mine.length){k.pages[key]=mine;if(k.order.indexOf(key)<0)k.order.push(key);try{k.listed[key]=p.listed();}catch(x){}}else{delete k.pages[key];delete k.listed[key];k.order=k.order.filter(function(x){return x!==key;});}kset(k);return k;};"
            + "var others=function(k){var key=pageKey(),n=0;k.order.forEach(function(x){if(x!==key&&k.pages[x])n+=k.pages[x].length;});return n;};"
            + "var restored=false;var restore=function(){if(restored)return;var k=kget(),mine=k.pages[pageKey()],l=all();if(mine&&mine.length&&!l.length)return;restored=true;"
            + "if(mine&&mine.length){var want={};mine.forEach(function(m){want[m.url]=1;});l.forEach(function(a){if(want[absOf(a)])a.classList.add('__gPicked');});}count();};"
            + "var cache=null;var mark=function(x,y){var l=cache||all(),i=l.indexOf(x),j=l.indexOf(y);if((i<0||j<0)&&cache){cache=all();l=cache;i=l.indexOf(x);j=l.indexOf(y);}if(i<0||j<0)return;if(i>j){var t=i;i=j;j=t;}l.forEach(function(a,k){var on=k>=i&&k<=j;if(a.classList.contains('__gPicked')!==on)a.classList.toggle('__gPicked',on);});count();};"
            + "var cover=null;"
            + "var under=function(x,y){if(cover)cover.style.pointerEvents='none';var e=document.elementFromPoint(x,y);if(cover)cover.style.pointerEvents='';return e;};"
            + "var linkAt=function(x,y,exact){var w=window.innerWidth,xs=exact?[x]:[x,w*.25,w*.5,w*.75],found=null;if(cover)cover.style.pointerEvents='none';try{for(var i=0;i<xs.length&&!found;i++){var e=document.elementFromPoint(xs[i],y),a=pickOf(e);if(a&&chapterish(a))found=a;}}finally{if(cover)cover.style.pointerEvents='';}return found;};"
            + "var itemOf=function(e){if(!e||!e.closest)return null;var it=e.closest('li,button,[role=\"button\"],[role=\"listitem\"],[role=\"option\"],[onclick],[tabindex]');if(!it&&getComputedStyle(e).cursor==='pointer')it=e;return it&&!it.closest(SEL)&&/\\S/.test(it.textContent||'')?it:null;};"
            + "var addressless=function(x,y){return !!itemOf(under(x,y));};"
            + "var LK='__gPickLearn';var lget=function(){try{return JSON.parse(sessionStorage.getItem(LK)||'null')||{taps:[]};}catch(x){return{taps:[]};}};var lset=function(v){try{sessionStorage.setItem(LK,JSON.stringify(v));}catch(x){}};var say=function(m){var d=document.getElementById('__gPickSay');if(!d){d=document.createElement('div');d.id='__gPickSay';d.style.cssText='position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;padding:10px 12px;border-radius:10px;background:#2a2430;color:#f1ecf4;font:14px/1.4 sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.4)';(document.body||document.documentElement).appendChild(d);}d.textContent=m;clearTimeout(say.t);say.t=setTimeout(function(){d.remove();},7000);};var placeOf=function(it){var par=it.parentElement;if(!par)return null;var sib=Array.prototype.filter.call(par.children,function(c){return c.tagName===it.tagName;});return{i:sib.indexOf(it),texts:sib.map(function(c){return(c.textContent||'').replace(/\\s+/g,' ').trim().slice(0,120);})};};var learn=function(){var l=lget();if(l.taps.length<2)return l;var a=l.taps[0],b=l.taps[1];l.made=null;var A=a.url.split(/(\\d+)/),B=b.url.split(/(\\d+)/),at=-1;if(A.length===B.length){for(var k=0;k<A.length;k++){if(A[k]===B[k])continue;if(k%2===1&&at<0){at=k;continue;}at=-2;break;}}var num=function(t){var m=/^\\s*(\\d+)/.exec(t||'');return m?Number(m[1]):null;};var na=num(a.texts[a.i]),nb=num(b.texts[b.i]),by=na!=null&&nb!=null&&na!==nb;var ia=by?na:a.i,ib=by?nb:b.i;if(at<0||ia===ib){l.why=a.url===b.url?'same':'pattern';return l;}var step=(Number(B[at])-Number(A[at]))/(ib-ia);if(step!==Math.round(step)||!step){l.why='pattern';return l;}var named=function(k){if(!by)return a.texts[k]||b.texts[k]||String(k+1);var all=a.texts.concat(b.texts);for(var j=0;j<all.length;j++)if(num(all[j])===k)return all[j];return String(k);};var lo=Math.min(ia,ib),hi=Math.max(ia,ib),out=[];for(var i=lo;i<=hi&&out.length<5000;i++){var C=A.slice();C[at]=String(Number(A[at])+(i-ia)*step);out.push({url:C.join(''),text:named(i)});}l.made=out;l.why='';return l;};var noted=function(url){var l=lget(),w=l.wait;if(!w)return;l.wait=null;if(url===w.from){lset(l);say('That chapter was the one open already. Open another from the list first, then tap the one you wanted.');return;}l.taps=(l.taps.length>=2?[]:l.taps).concat([{i:w.i,texts:w.texts,url:url}]);lset(l);if(l.taps.length===1){say('First: '+(w.texts[w.i]||'')+'. Now open the list again and tap the last chapter you want.');return;}l=learn();lset(l);if(l.made)say(l.made.length+' chapters, '+l.made[0].text+' to '+l.made[l.made.length-1].text+'. Use selected to take them.');else say(l.why==='same'?'The address stays the same from chapter to chapter: this reader gives its chapters no addresses to take.':'Their addresses do not count along with the list, so the ones between cannot be worked out. Tap the first again to start over.');};var watchFrom=function(from){var t0=Date.now(),iv=setInterval(function(){if(location.href!==from){clearInterval(iv);setTimeout(function(){noted(location.href);},300);}else if(Date.now()-t0>6000){clearInterval(iv);noted(from);}},150);};(function(){var l=lget();if(l.wait&&Date.now()-l.wait.at<15000){if(location.href!==l.wait.from)setTimeout(function(){noted(location.href);},300);else watchFrom(l.wait.from);}})();"
            + "var scrollerOf=function(e){for(var n=e&&e.parentElement;n&&n!==document.body&&n!==document.documentElement;n=n.parentElement){var s=getComputedStyle(n);if(/(auto|scroll)/.test(s.overflowY)&&n.scrollHeight>n.clientHeight+4)return n;}return null;};"
            + "var box=null;"
            + "var rootScroller=function(){var s=document.scrollingElement||document.documentElement,b=document.body;if(s&&s.scrollHeight>s.clientHeight+4)return s;if(b&&b.scrollHeight>b.clientHeight+4&&/(auto|scroll)/.test(getComputedStyle(b).overflowY))return b;return s;};"
            /* Moved at once, every time: a site that scrolls smoothly (scroll-behavior) turned each
             * step into an animation the next one cut short -- dragging crept. And a page whose body,
             * not the page, is what scrolls is scrolled there, not left still. */
            + "var scrollIn=function(b,dy){var t=b||rootScroller();if(!t)return;t.scrollTop=t.scrollTop+dy;};"
            + "var edges=function(){if(box){var r=box.getBoundingClientRect();return{top:Math.max(0,r.top),bottom:Math.min(window.innerHeight,r.bottom)};}return{top:0,bottom:window.innerHeight};};"
            + "var drag=false,quiet=false,moved=false,fx=0,fy=0,roll=null,lastTo=null;var stopRoll=function(){if(roll){cancelAnimationFrame(roll);roll=null;}};"
            + "var follow=function(){var a=linkAt(fx,fy);if(!a||!p.from)return;if(quiet&&!moved&&a===p.from)return;if(a===lastTo)return;lastTo=a;moved=true;mark(p.from,a);};"
            + "var tap=function(a){if(!p.start){p.start=a;a.classList.add('__gPickStart');return;}var x=p.start;p.start=null;x.classList.remove('__gPickStart');mark(x,a);};"
            + "var begin=function(a,x,y,q){drag=true;quiet=!!q;moved=false;p.from=a;box=scrollerOf(a);cache=all();lastTo=quiet?null:a;"
            + "if(!quiet){p.start=null;Array.prototype.forEach.call(document.querySelectorAll('.__gPickStart'),function(b){b.classList.remove('__gPickStart');});mark(a,a);}"
            + "fx=x;fy=y;stopRoll();var lastT=0,zoneAt=0;"
            /* Held near an edge, the list runs on: by time, not by frame (a slow frame on a
             * heavy page no longer slows it), faster the deeper into the edge, and faster
             * again the longer it is held there -- a hand's breadth at a time was too slow
             * to cross a long list. */
            + "var tick=function(now){if(!drag){roll=null;return;}var g=edges(),edge=Math.min(180,(g.bottom-g.top)/3.5),d=0;"
            + "if(fy>g.bottom-edge)d=Math.min(1.2,(fy-(g.bottom-edge))/edge);else if(fy<g.top+edge)d=-Math.min(1.2,(g.top+edge-fy)/edge);"
            + "var dt=lastT?Math.min(50,now-lastT):16;lastT=now;"
            + "if(d){if(!zoneAt)zoneAt=now;var sp=(0.5+4.5*Math.pow(Math.abs(d),1.5))*(1+Math.min(2,(now-zoneAt)/1200));scrollIn(box,Math.round((d>0?1:-1)*sp*dt));follow();}else zoneAt=0;"
            + "roll=requestAnimationFrame(tick);};roll=requestAnimationFrame(tick);};"
            + "var end=function(){if(drag){drag=false;stopRoll();cache=null;lastTo=null;p.at=Date.now();}};"
            + "var toPage=function(x,y){var v=window.visualViewport,d=window.devicePixelRatio||1,s=v?v.scale:1;return{x:x/(d*s)+(v?v.offsetLeft:0),y:y/(d*s)+(v?v.offsetTop:0)};};"
            + "p.holdAt=function(x,y,q){var c=toPage(x,y),a=linkAt(c.x,c.y);if(!a)return addressless(c.x,c.y)?'none':false;begin(a,c.x,c.y,q);return true;};"
            + "p.dragTo=function(x,y){if(!drag)return;var c=toPage(x,y);fx=c.x;fy=c.y;follow();};"
            + "p.release=function(){var was=drag&&quiet&&!moved,a=p.from;end();if(was&&a)tap(a);};"
            + "p.cancelHold=function(){drag=false;stopRoll();cache=null;};"
            + "p.nameOf=function(a){if(AD&&a.matches&&a.matches(AD_ROW)){for(var ci=0;ci<a.children.length;ci++){var ch=a.children[ci],cs=(ch.getAttribute('aria-label')||'')+' '+(ch.getAttribute('title')||''),ct=(ch.textContent||'').replace(/\\s+/g,' ').trim();if(!/illustration/i.test(cs)&&ct&&!/^\\d+$/.test(ct))return ct;}}"
            + "if(NP&&a.matches&&a.matches(NP_ROW)){var b=a.querySelector('b');if(b&&/\\S/.test(b.textContent||''))return b.textContent.replace(/\\s+/g,' ').trim().replace(/^(무료|유료|대여|소장)\\s*/,'');}var out='',last=null,w=document.createTreeWalker(a,4);for(var n=w.nextNode();n;n=w.nextNode()){var t=n.nodeValue||'';if(!t.trim()||(n.parentElement&&n.parentElement.closest('script,style')))continue;if(last&&n.parentElement!==last&&/[\\p{L}\\p{N}]$/u.test(out)&&/^[\\p{L}\\p{N}]/u.test(t))out+=' ';out+=t;last=n.parentElement;}return out.replace(/\\s+/g,' ').trim();};"
            + "p.listed=function(){return all().slice(0,5000).map(function(a){return p.nameOf(a).slice(0,140);});};"
            + "var HOLD=380,SLOP=10;"
            + "var sx=0,sy=0,ly=0,lt=0,v=0,swiping=false,held=null,sbox=null,glide=0,down=false;"
            + "var stopGlide=function(){if(glide){cancelAnimationFrame(glide);glide=0;}};"
            + "var onDown=function(e){if(e.touches.length!==1){clearTimeout(held);return;}stopGlide();var t=e.touches[0];"
            + "sx=t.clientX;sy=t.clientY;ly=sy;lt=Date.now();v=0;swiping=false;down=true;sbox=scrollerOf(under(sx,sy));clearTimeout(held);"
            /* The page itself scrolled by the browser, at its own speed and with its own fling:
             * scrolling it a touch at a time from here was slow, and its flings died in a hand's
             * breadth. Only a box scrolling inside the page is scrolled from here. */
            + "if(sbox)e.preventDefault();"
            + "held=setTimeout(function(){if(!down||swiping)return;var a=linkAt(sx,sy);"
            + "if(a){begin(a,sx,sy,false);try{navigator.vibrate&&navigator.vibrate(15);}catch(x){}}"
            + "else if(addressless(sx,sy))say('These chapters have no addresses in the page. Tap the first one you want, then (from the list again) the last: their addresses are learnt from where the reader goes.');},HOLD);};"
            + "var onMove=function(e){var t=e.touches[0];if(!t)return;"
            + "if(drag){if(e.cancelable)e.preventDefault();fx=t.clientX;fy=t.clientY;follow();return;}"
            + "if(!swiping&&(Math.abs(t.clientY-sy)>SLOP||Math.abs(t.clientX-sx)>SLOP)){swiping=true;clearTimeout(held);}"
            + "if(!sbox)return;if(e.cancelable)e.preventDefault();"
            + "if(!swiping)return;var now=Date.now(),dy=ly-t.clientY;scrollIn(sbox,dy);"
            + "if(now>lt)v=0.6*(dy/(now-lt))+0.4*v;ly=t.clientY;lt=now;};"
            + "var onUp=function(){down=false;clearTimeout(held);"
            + "if(drag){end();return;}"
            + "if(swiping){if(sbox&&Date.now()-lt<100&&Math.abs(v)>0.1){var b=sbox,last=Date.now();var step=function(){var now=Date.now(),dt=now-last;scrollIn(b,v*dt);last=now;v*=Math.pow(0.9975,dt);glide=Math.abs(v)>0.02?requestAnimationFrame(step):0;};glide=requestAnimationFrame(step);}return;}"
            + "var el=under(sx,sy),a=pickOf(el);"
            + "if(a&&chapterish(a)){tap(a);return;}"
            + "if(el){var it=el.closest('a,button,input,select,label,summary,[role=\"button\"],[onclick],li')||el;if(it.focus)try{it.focus();}catch(x){}it.click();}};"
            + "var onCancel=function(){down=false;clearTimeout(held);if(drag)end();};"
            + "var place=function(){if(p.mode!=='pick'||cover||!document.body)return;cover=document.createElement('div');cover.id='__gPickCover';"
            + "cover.addEventListener('touchstart',onDown,{passive:false});cover.addEventListener('touchmove',onMove,{passive:false});"
            + "cover.addEventListener('touchend',onUp);cover.addEventListener('touchcancel',onCancel);cover.addEventListener('contextmenu',function(e){e.preventDefault();});document.body.appendChild(cover);};"
            + "p.setMode=function(m){p.mode=m==='browse'?'browse':'pick';if(p.mode==='pick'){place();if(cover&&!cover.isConnected&&document.body)document.body.appendChild(cover);}else if(cover){cover.remove();cover=null;}};"
            + "if(document.body)place();else document.addEventListener('DOMContentLoaded',place);"
            + "if(document.readyState!=='loading')setTimeout(restore,0);else document.addEventListener('DOMContentLoaded',function(){setTimeout(restore,0);});"
            + "setInterval(function(){if(!restored)restore();if(p.mode==='pick'&&document.body&&!down){if(!cover)place();else if(!cover.isConnected)document.body.appendChild(cover);}},1000);"
            + "window.addEventListener('click',function(e){var a=pickOf(e.target);"
            + "if(!a){var it=itemOf(e.target),pl=it&&placeOf(it);if(pl&&pl.texts.length>2){var l=lget();l.wait={i:pl.i,texts:pl.texts,from:location.href,at:Date.now()};lset(l);watchFrom(location.href);}return;}"
            + "if(p.mode!=='pick'||!chapterish(a))return;e.preventDefault();e.stopImmediatePropagation();if(Date.now()-p.at<400)return;tap(a);},true);})();";

    /** The picking script, said to come from the app's own hold (see holdToPick). */
    private static final String PICKING_STARTS = PICKABLE;

    /** The picker's mode: picking (true) -- the page's own script has every touch:
     *  hold and drag, tap, swipe to scroll -- or browsing the site as it is. */
    private boolean pickMode = true;

    /** The page's own long-press (a selection, a link's menu) is not had while picking. */
    private void holdToPick(final WebView view) {
        view.setOnLongClickListener((v) -> pickMode);
    }

    /** Said to the page, as it loads and when the mode changes. */
    private static String modeScript(boolean pick) {
        return "window.__gPick&&__gPick.setMode('" + (pick ? "pick" : "browse") + "')";
    }

    /** The links marked (or, failing that, in the page's selection), in the page's
     *  order, as [{url, text}]. */
    private static final String PICKED = "(function(){try{var out=[],seen={},s=window.getSelection();"
            // Picked on more than one page: every page's, as kept (see __gPickKept).
            + "try{var k=JSON.parse(sessionStorage.getItem('__gPickKept')||'null');if(k&&k.order&&k.order.length){k.order.forEach(function(key){(k.pages[key]||[]).forEach(function(m){if(!seen[m.url]){seen[m.url]=1;out.push(m);}});});if(out.length)return JSON.stringify(out);}}catch(x){}"
            // What the picker takes for a link, as it takes it (Novelpia's rows too), where it is there.
            + "var g=window.__gPick,as=document.querySelectorAll(g&&g.sel||'a[href],[data-href],[data-url],[data-link]'),marked=document.querySelectorAll('.__gPicked').length>0;"
            + "if(!marked){try{var l=JSON.parse(sessionStorage.getItem('__gPickLearn')||'null');if(l&&l.made&&l.made.length)return JSON.stringify(l.made);}catch(x){}}"
            + "for(var i=0;i<as.length;i++){var a=as[i],u='';"
            + "try{u=new URL(g&&g.hrefOf?g.hrefOf(a):(a.getAttribute('href')!=null?a.getAttribute('href'):(a.getAttribute('data-href')||a.getAttribute('data-url')||a.getAttribute('data-link')||'')),location.href).href;}catch(x){continue;}"
            + "if(!/^https?:/i.test(u)||seen[u])continue;var hit=false;"
            + "if(marked)hit=a.classList.contains('__gPicked');"
            + "else if(s)for(var r=0;r<s.rangeCount&&!hit;r++)hit=s.getRangeAt(r).intersectsNode(a);"
            + "if(hit){seen[u]=1;out.push({url:u,text:window.__gPick&&__gPick.nameOf?__gPick.nameOf(a):(a.textContent||'').replace(/\\s+/g,' ').trim()});}}"
            + "return JSON.stringify(out);}catch(e){return '[]';}})()";

    /** The names of every chapter the shown page lists (see __gPick.listed). */
    private static final String LISTED = "(function(){try{var here=window.__gPick&&__gPick.listed?__gPick.listed():[],out=[],seen={};"
            // With every page picked on, not this one alone.
            + "try{var k=JSON.parse(sessionStorage.getItem('__gPickKept')||'null');if(k&&k.listed)Object.keys(k.listed).forEach(function(key){(k.listed[key]||[]).forEach(function(n){if(!seen[n]){seen[n]=1;out.push(n);}});});}catch(x){}"
            + "here.forEach(function(n){if(!seen[n]){seen[n]=1;out.push(n);}});return JSON.stringify(out);}catch(e){return '[]';}})()";

    /** The picture the shown page gives a link preview -- the site's cover, as a list
     *  found by the app takes it (web.js, pageCover): '' if it gives none. */
    private static final String COVER = "(function(){try{var m=document.querySelector('meta[property=\"og:image\"],meta[name=\"og:image\"],meta[name=\"twitter:image\"],meta[property=\"twitter:image\"]'),"
            + "src=m&&m.getAttribute('content');if(!src){var l=document.querySelector('link[rel=\"image_src\"]');src=l&&l.getAttribute('href');}"
            + "if(!src)return '';var u=new URL(src.trim(),location.href);return /^https?:$/.test(u.protocol)?u.href:'';}catch(e){return '';}})()";

    @SuppressLint("SetJavaScriptEnabled")
    private void openShown(final String id, final String address, final boolean pick) {
        main.post(() -> {
            try {
                Uri uri = Uri.parse(address);
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                if (!scheme.equals("http") && !scheme.equals("https")) {
                    settle(id, false, "only web addresses can be opened");
                    return;
                }
                finishShown();
                final WebView view = new WebView(activity);
                WebSettings settings = view.getSettings();
                settings.setJavaScriptEnabled(true);
                settings.setDomStorageEnabled(true);
                settings.setUserAgentString(userAgent);
                settings.setAllowFileAccess(false);
                settings.setAllowContentAccess(false);
                settings.setSupportMultipleWindows(false);
                CookieManager manager = CookieManager.getInstance();
                manager.setAcceptCookie(true);
                manager.setAcceptThirdPartyCookies(view, true);
                /* Until the site first shows: a loading animation over it, not the black of
                 * a page that has drawn nothing yet (which looked like the browser had died). */
                final float dp = activity.getResources().getDisplayMetrics().density;
                final android.widget.LinearLayout loading = new android.widget.LinearLayout(activity);
                loading.setOrientation(android.widget.LinearLayout.VERTICAL);
                loading.setGravity(android.view.Gravity.CENTER);
                loading.setBackgroundColor(0xFF15131A);
                android.widget.ProgressBar spinner = new android.widget.ProgressBar(activity);
                spinner.setIndeterminate(true);
                spinner.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(0xFFD8A7B1));
                loading.addView(spinner, new android.widget.LinearLayout.LayoutParams(Math.round(44 * dp), Math.round(44 * dp)));
                android.widget.TextView loadingNote = new android.widget.TextView(activity);
                String host = uri.getHost() == null ? "the site" : uri.getHost();
                loadingNote.setText("Opening " + host + "\u2026");
                loadingNote.setTextColor(0xFFB9B2C0);
                loadingNote.setTextSize(13);
                loadingNote.setGravity(android.view.Gravity.CENTER);
                loadingNote.setPadding(0, Math.round(14 * dp), 0, 0);
                loading.addView(loadingNote, new android.widget.LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
                final Runnable shownNow = () -> loading.setVisibility(View.GONE);
                view.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                        String s = request.getUrl().getScheme();
                        return s == null || !(s.equalsIgnoreCase("http") || s.equalsIgnoreCase("https"));
                    }

                    @Override
                    public void onPageCommitVisible(WebView v, String url) {
                        shownNow.run();
                        if (pick) {
                            v.evaluateJavascript(PICKING_STARTS, null);
                            v.evaluateJavascript(modeScript(pickMode), null);
                        }
                    }

                    @Override
                    public void onPageFinished(WebView v, String url) {
                        shownNow.run();
                        if (pick) {
                            v.evaluateJavascript(PICKING_STARTS, null);
                            v.evaluateJavascript(modeScript(pickMode), null);
                        }
                    }

                    @Override
                    public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
                        closeShown();
                        settle(id, false, "Android stopped the page's browser to free memory");
                        return true;
                    }
                });

                android.widget.LinearLayout column = new android.widget.LinearLayout(activity);
                column.setOrientation(android.widget.LinearLayout.VERTICAL);
                column.setBackgroundColor(0xFF15131A);
                column.setFitsSystemWindows(true);
                column.setClickable(true);   // nothing under it is touched meanwhile
                // The page, with the loading animation over it until it first shows.
                FrameLayout stage = new FrameLayout(activity);
                stage.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                stage.addView(loading, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                column.addView(stage, new android.widget.LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

                android.widget.LinearLayout bar = new android.widget.LinearLayout(activity);
                bar.setOrientation(android.widget.LinearLayout.HORIZONTAL);
                bar.setGravity(android.view.Gravity.CENTER_VERTICAL);
                int pad = Math.round(12 * activity.getResources().getDisplayMetrics().density);
                bar.setPadding(pad, pad / 2, pad, pad / 2);
                android.widget.TextView note = new android.widget.TextView(activity);
                note.setText(pick
                        ? "Hold a chapter, then drag over the rest - or tap the first, then the last. Swipe to scroll. Browse to use the site as it is."
                        : "Let the site's check pass (tap it if it asks), then Done.");
                note.setTextColor(0xFFE6E1EA);
                note.setTextSize(13);
                bar.addView(note, new android.widget.LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                // Picking: the note on a line of its own, the buttons under it, so neither is squeezed.
                android.widget.LinearLayout buttons = bar;
                if (pick) {
                    bar.setOrientation(android.widget.LinearLayout.VERTICAL);
                    bar.setGravity(android.view.Gravity.NO_GRAVITY);
                    note.setLayoutParams(new android.widget.LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
                    buttons = new android.widget.LinearLayout(activity);
                    buttons.setOrientation(android.widget.LinearLayout.HORIZONTAL);
                    buttons.setGravity(android.view.Gravity.END | android.view.Gravity.CENTER_VERTICAL);
                    bar.addView(buttons, new android.widget.LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
                }
                pickMode = true;
                if (pick) {
                    // Picking, or browsing the site as it is (to sign in, find the list, open it out).
                    final android.widget.Button mode = new android.widget.Button(activity);
                    mode.setText("Browse");
                    mode.setAllCaps(false);
                    mode.setOnClickListener((b) -> {
                        pickMode = !pickMode;
                        mode.setText(pickMode ? "Browse" : "Pick");
                        view.evaluateJavascript(modeScript(pickMode), null);
                    });
                    buttons.addView(mode);
                }
                android.widget.Button done = new android.widget.Button(activity);
                done.setText(pick ? "Use selected" : "Done");
                done.setAllCaps(false);
                done.setOnClickListener((b) -> finishShown());
                buttons.addView(done);
                column.addView(bar, new android.widget.LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

                if (pick) {
                    // Before the page's own scripts, so a tap never gets past it; and
                    // again once it shows, where that cannot be done.
                    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                        WebViewCompat.addDocumentStartJavaScript(view, PICKING_STARTS, Collections.singleton("*"));
                    }
                    holdToPick(view);
                }

                ViewGroup root = activity.findViewById(android.R.id.content);
                if (root == null) {
                    settle(id, false, "the site could not be shown");
                    return;
                }
                root.addView(column, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                shown = column;
                shownId = id;
                shownView = view;
                shownPicking = pick;
                view.loadUrl(address);
            } catch (Exception e) {
                settle(id, false, describe(e));
            }
        });
    }

    /** Done (or back): what the site left kept, the site closed, the page told. Picking,
     *  the links selected are read off the page first, and told too. */
    private void finishShown() {
        WebView view = shownView;
        if (shownPicking && view != null) {
            shownPicking = false;
            final String title = view.getTitle();
            view.evaluateJavascript(PICKED, (picked) ->
                    view.evaluateJavascript(LISTED, (listed) ->
                            view.evaluateJavascript(COVER, (cover) ->
                                    view.evaluateJavascript(SHOWN_PAGE, (page) -> finishShown(picked, title, listed, cover, page)))));
            return;
        }
        finishShown(null, null, null, null, null);
    }

    /** The page picked on, as it stands: for the book's name, author and cover to be
     *  read off it as Find reads them (web.js, pageTitle / pageAuthor / pageCover). */
    private static final String SHOWN_PAGE = "(function(){try{var h=document.documentElement.outerHTML;return h.length>3000000?h.slice(0,3000000):h;}catch(e){return '';}})()";

    private void finishShown(String picked, String title, String listed, String cover, String page) {
        String id = shownId;
        WebView view = shownView;
        String at = view != null && view.getUrl() != null ? view.getUrl() : null;
        if (at != null) keepRenderedCookies(at);
        // Kept now, not whenever the browser next saves: the app may be closed first.
        try { CookieManager.getInstance().flush(); } catch (Exception ignored) { /* kept later */ }
        closeShown();
        if (id == null) return;
        JSONObject result = new JSONObject();
        try {
            result.put("url", at);
            if (picked != null) {
                // evaluateJavascript answers with the string JSON-quoted: unquoted, then read.
                String list = picked;
                if (list.startsWith("\"")) list = new org.json.JSONTokener(list).nextValue().toString();
                result.put("links", new org.json.JSONArray(list));
                result.put("title", title == null ? "" : title);
                if (listed != null) {
                    String names = listed.startsWith("\"") ? new org.json.JSONTokener(listed).nextValue().toString() : listed;
                    try { result.put("listed", new org.json.JSONArray(names)); } catch (JSONException ignored) { /* none */ }
                }
                // The page itself, for its book's name, author and cover (web.js reads them off it).
                if (page != null) {
                    try {
                        Object h = new org.json.JSONTokener(page).nextValue();
                        if (h instanceof String && !((String) h).isEmpty()) result.put("page", h);
                    } catch (JSONException ignored) { /* none */ }
                }
                // The site's cover, as the page gives it: "The site's cover" has a picture to be.
                if (cover != null) {
                    try {
                        Object c = new org.json.JSONTokener(cover).nextValue();
                        if (c instanceof String && !((String) c).isEmpty()) result.put("cover", c);
                    } catch (JSONException ignored) { /* none */ }
                }
            }
        } catch (JSONException ignored) { /* none picked */ }
        settle(id, true, result.toString());
    }

    /** The shown site, closed: its browser destroyed with it. */
    private void closeShown() {
        View gone = shown;
        shown = null;
        shownId = null;
        shownView = null;
        shownPicking = false;
        if (gone == null) return;
        try {
            ViewGroup parent = (ViewGroup) gone.getParent();
            if (parent != null) parent.removeView(gone);
            if (gone instanceof ViewGroup) {
                ViewGroup group = (ViewGroup) gone;
                for (int i = 0; i < group.getChildCount(); i++) {
                    if (group.getChildAt(i) instanceof WebView) ((WebView) group.getChildAt(i)).destroy();
                }
            }
        } catch (Exception ignored) {
            // Gone either way.
        }
    }

    /** Whether the shown site is up (the back gesture closes it first). */
    boolean closeShownIfOpen() {
        if (shown == null) return false;
        // Back, while picking, is leaving without: nothing picked is answered.
        shownPicking = false;
        finishShown();
        return true;
    }

    /** Pause & keep: the page the renderer is on is left now, not waited out.
     *  (Its answer, and any plain fetch's still on its way, are ignored.) */
    @JavascriptInterface
    public void stopAll() {
        stops.incrementAndGet();
        // Pages waiting their turn see it now, and go.
        synchronized (renderingSites) {
            renderingSites.notifyAll();
        }
        main.post(() -> {
            for (Browser each : browsers) {
                Rendering job = each.current;
                if (job != null) job.fail("paused");
            }
        });
    }

    /** An address cleared on the page, to be typed again: a page of it the renderer is on, left now.
     *  (Its answer is ignored; nothing else the renderer is doing is touched.) */
    @JavascriptInterface
    public void stopAddress(final String address) {
        if (address == null) return;
        final String wanted = stemOf(address);
        // A page of it still waiting its turn is not opened at all (see render).
        synchronized (renderingSites) {
            cleared.put(wanted, System.currentTimeMillis());
            renderingSites.notifyAll();
        }
        main.post(() -> {
            for (Browser each : browsers) {
                Rendering job = each.current;
                if (job != null && wanted.equals(stemOf(job.address))) job.fail("cleared");
            }
        });
    }

    /**
     * One page given up: a book in the queue paused (web.js stopPages). Only that
     * address, query and all -- a site whose chapters differ only in "?no=5" has one
     * stem for all of them, and another book of it must not be stopped with it.
     */
    @JavascriptInterface
    public void stopPage(final String address) {
        if (address == null) return;
        synchronized (renderingSites) {
            clearedPages.put(address, System.currentTimeMillis());
            renderingSites.notifyAll();
        }
        main.post(() -> {
            for (Browser each : browsers) {
                Rendering job = each.current;
                if (job != null && address.equals(job.address)) job.fail("cleared");
            }
        });
    }

    /** Addresses cleared on the page, and when: a page of one asked for before then is not opened. */
    private final Map<String, Long> cleared = new HashMap<>();
    private final Map<String, Long> clearedPages = new HashMap<>();

    private boolean clearedSince(String address, long requestedAt) {
        synchronized (renderingSites) {
            Long at = cleared.get(stemOf(address));
            Long page = clearedPages.get(address);
            return (at != null && at >= requestedAt) || (page != null && page >= requestedAt);
        }
    }

    private static String stemOf(String address) {
        try {
            Uri uri = Uri.parse(address);
            String path = uri.getPath() == null ? "" : uri.getPath().replaceAll("/+$", "");
            return (uri.getHost() == null ? "" : uri.getHost()) + path;
        } catch (Exception e) {
            return address;
        }
    }

    /** The app's own pages' host: its library lives in their storage, never forgotten here. */
    private static final String APP_HOST = "appassets.androidplatform.net";

    /** All the app's browser holds of a site forgotten -- its cookies (the browser's and
     *  the plain fetches'), and its pages' own storage (local storage, databases, caches)
     *  for each of its addresses: for a site stuck on a check, or one the reader would
     *  rather forgot them (the cache of downloaded files is every site's, and kept). Only the site's
     *  own: never the app's own pages, whose storage is the library. */
    @JavascriptInterface
    public void forgetSite(final String address) {
        main.post(() -> {
            try {
                URI uri = new URI(address);
                String host = uri.getHost();
                if (host == null) return;
                String scheme0 = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                if (!scheme0.equals("https") && !scheme0.equals("http")) return;
                CookieManager manager = CookieManager.getInstance();
                String site = siteOf(host);
                if (site == null || APP_HOST.endsWith(site) || site.endsWith("androidplatform.net")) return;
                for (String place : new String[]{host, site}) {
                    String header = manager.getCookie("https://" + place);
                    if (header == null) continue;
                    for (String part : header.split(";\\s*")) {
                        int eq = part.indexOf('=');
                        if (eq <= 0) continue;
                        String name = part.substring(0, eq).trim();
                        for (String scheme : new String[]{"https://", "http://"}) {
                            manager.setCookie(scheme + place, name + "=; Max-Age=0; Path=/");
                            manager.setCookie(scheme + place, name + "=; Max-Age=0; Path=/; Domain=." + site);
                        }
                    }
                }
                manager.flush();
                // And the plain fetches' copies, kept by the address they came with.
                java.net.CookieStore store = cookies.getCookieStore();
                for (URI kept : store.getURIs().toArray(new URI[0])) {
                    String keptHost = kept.getHost();
                    if (keptHost == null || !(keptHost.equals(site) || keptHost.endsWith("." + site))) continue;
                    for (HttpCookie cookie : store.get(kept).toArray(new HttpCookie[0])) store.remove(kept, cookie);
                }
                // Its pages' own storage, each of its addresses (023., 024., www.): never another site's, nor the app's.
                final android.webkit.WebStorage storage = android.webkit.WebStorage.getInstance();
                storage.getOrigins((origins) -> {
                    if (origins == null) return;
                    for (Object key : origins.keySet()) {
                        try {
                            String origin = String.valueOf(key);
                            String keptHost = new URI(origin).getHost();
                            if (keptHost == null) continue;
                            keptHost = keptHost.toLowerCase(Locale.ROOT);
                            if (keptHost.equals(APP_HOST) || !(keptHost.equals(site) || keptHost.endsWith("." + site))) continue;
                            storage.deleteOrigin(origin);
                        } catch (Exception ignored) {
                            // Not an address: nothing of the site's.
                        }
                    }
                });

            } catch (Exception ignored) {
                // Nothing to forget, or nothing that would be.
            }
        });
    }

    /** What the renderer's browser was given, kept for plain fetches too. */
    private void keepRenderedCookies(String address) {
        try {
            String header = CookieManager.getInstance().getCookie(address);
            if (header == null || header.isEmpty()) return;
            URI uri = new URI(address);
            for (String part : header.split(";\\s*")) {
                int eq = part.indexOf('=');
                if (eq <= 0) continue;
                HttpCookie cookie = new HttpCookie(part.substring(0, eq).trim(), part.substring(eq + 1).trim());
                cookie.setPath("/");
                cookie.setVersion(0);
                cookies.getCookieStore().add(uri, cookie);
            }
        } catch (Exception ignored) {
            // A cookie that will not carry over only means the next fetch renders too.
        }
    }

    /* ── the unseen browser ───────────────────────────────────────────────
     *
     * A few (one for each page rendered at once), each used for page after
     * page, not one made and thrown away for each:
     * six hundred WebViews made and destroyed in a row leave the renderer
     * a little more behind each time, and a second long build in the same
     * sitting ran out of room. Between pages it is emptied (a blank page,
     * its history cleared) so the last site's scripts stop; every
     * BROWSER_USES pages it is replaced, and BROWSER_IDLE_MS after the last
     * page it is closed, so a finished build gives its memory back. All of
     * it on the main thread.
     */
    private static final int BROWSER_USES = 25;
    private static final long BROWSER_IDLE_MS = 20000;
    /** The unseen browsers: as many as pages rendered at once (RENDER_BROWSERS). Main thread only. */
    private final List<Browser> browsers = new java.util.ArrayList<>();

    /** One unseen browser, and the page it is reading now: its events go to that page, others' nowhere. */
    private final class Browser {
        WebView view;
        int uses;
        boolean tracked;
        volatile Rendering current;
        final Runnable close = this::drop;

        void drop() {
            WebView gone = view;
            view = null;
            uses = 0;
            if (gone == null) return;
            try {
                gone.stopLoading();
                ViewGroup parent = (ViewGroup) gone.getParent();
                if (parent != null) parent.removeView(gone);
                gone.removeAllViews();
                gone.destroy();
            } catch (Exception ignored) {
                // Gone either way.
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private WebView browserFor(Rendering job) {
        // A browser not reading a page -- one already made, if there is one.
        Browser free = null;
        for (Browser each : browsers) {
            if (each.current != null) continue;
            if (free == null || (free.view == null && each.view != null)) free = each;
        }
        if (free == null) {
            free = new Browser();
            browsers.add(free);
        }
        final Browser b = free;
        main.removeCallbacks(b.close);
        if (b.view != null && b.uses >= BROWSER_USES) b.drop();
        if (b.view == null) {
            WebView view = new WebView(activity);
            WebSettings settings = view.getSettings();
            settings.setJavaScriptEnabled(true);
            settings.setDomStorageEnabled(true);
            settings.setUserAgentString(userAgent);
            settings.setLoadsImagesAutomatically(false); // pictures are fetched later, as files
            settings.setAllowFileAccess(false);
            settings.setAllowContentAccess(false);
            settings.setJavaScriptCanOpenWindowsAutomatically(false);
            settings.setSupportMultipleWindows(false);
            settings.setMediaPlaybackRequiresUserGesture(true);
            CookieManager manager = CookieManager.getInstance();
            manager.setAcceptCookie(true);
            manager.setAcceptThirdPartyCookies(view, true);
            view.setWebViewClient(new BrowserClient(b));
            // Laid out at the screen's size, as the page would be, but under
            // the reader and fully transparent: never seen or touched.
            view.setAlpha(0f);
            view.setFocusable(false);
            view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            ViewGroup root = activity.findViewById(android.R.id.content);
            if (root != null) {
                root.addView(view, 0, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            }
            // Counting the page's own requests from before its first script
            // runs: a chapter fetched after the page opens is only there once
            // its request has come back. Once, for every page it will load.
            b.tracked = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT);
            if (b.tracked) {
                WebViewCompat.addDocumentStartJavaScript(view, TRACKER, Collections.singleton("*"));
            }
            b.view = view;
        }
        b.uses += 1;
        b.current = job;
        job.browser = b;
        return b.view;
    }

    /** Done with a page: its browser emptied for the next, or closed if none comes. */
    private void browserDone(Rendering job) {
        Browser b = job.browser;
        if (b == null) return;
        if (b.current == job) b.current = null;
        WebView view = b.view;
        if (view != null) {
            try {
                view.stopLoading();
                view.loadUrl("about:blank");
                view.clearHistory();
            } catch (Exception ignored) {
                b.drop();
            }
        }
        main.removeCallbacks(b.close);
        main.postDelayed(b.close, BROWSER_IDLE_MS);
    }

    /** A browser's events, passed to the page it is reading; the blank page between is no one's. */
    private final class BrowserClient extends WebViewClient {
        private final Browser b;

        BrowserClient(Browser b) {
            this.b = b;
        }

        private Rendering reading(String url) {
            if (url != null && url.startsWith("about:")) return null;
            return b.current;
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
            /* Clicking a contents page's rows to see where they lead (probe.js):
             * where the page would go is handed to the probe, and not gone to. */
            Rendering job = b.current;
            if (job != null && job.probing && request.isForMainFrame()) {
                v.evaluateJavascript("window.__gProbe&&window.__gProbe.nav==null&&(window.__gProbe.nav="
                        + JSONObject.quote(request.getUrl().toString()) + ")", null);
                return true;
            }
            // Redirects within the web are followed; anything that would leave
            // it (an app link, a store) is not.
            String s = request.getUrl().getScheme();
            if ("about".equalsIgnoreCase(s)) return false;
            return s == null || !(s.equalsIgnoreCase("http") || s.equalsIgnoreCase("https"));
        }

        /* Every web page in the app shares one renderer. If Android reclaims
         * it, each view is told, and one that does not answer takes the whole
         * app down: the browser is let go (a new one is made for the next
         * page), the page it was reading is tried again, and the reader's own
         * view rebuilds itself. */
        @Override
        public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail detail) {
            if (v == b.view) {
                b.view = null;
                b.uses = 0;
            }
            try {
                ViewGroup parent = (ViewGroup) v.getParent();
                if (parent != null) parent.removeView(v);
                v.destroy();
            } catch (Exception ignored) {
                // Gone either way.
            }
            Rendering job = b.current;
            if (job != null) job.fail("Android stopped the page's browser to free memory");
            return true;
        }

        /* Another site's adverts, trackers and frames: kept out, so the page
         * costs the phone a fraction of what it would. Its own site, the
         * common script libraries and Cloudflare's check still load. */
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
            Rendering job = b.current;
            if (job == null) {
                // Between pages: nothing of the last one may go on loading.
                String s = request.getUrl().getScheme();
                return "about".equalsIgnoreCase(s) ? null
                        : new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
            }
            /* While a contents page's rows are clicked (probe.js): every request the page
             * makes is answered here, with nothing. The site is asked for nothing at all;
             * a main-frame load that got past shouldOverrideUrlLoading (a form's POST)
             * marks the page lost, and the copy taken before the clicking is used. */
            if (job.probing) {
                if (request.isForMainFrame()) job.probeLost = true;
                return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
            }
            if (request.isForMainFrame()) return null;
            String host = request.getUrl().getHost();
            if (host == null || ALLOWED_ELSEWHERE.contains(host.toLowerCase(Locale.ROOT))) return null;
            /* Read by OCR: the page's own fonts and its styles, wherever they come from --
             * a site that scrambles its text into a font of its own (Fanqie: from its
             * CDN, named in a stylesheet also there) reads right only in that font. Its
             * scripts, trackers and pictures still kept out as ever. */
            if (job.ocr && (isFont(request) || isStyle(request))) return null;
            /* A picture book: its pictures, wherever they are kept (a picture server of
             * another name, most often). Its adverts' scripts still kept out as ever. */
            if (job.pictureBook && isPicture(request)) return null;
            if (job.lean && isHeavy(request)) {
                return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
            }
            if (!job.ownSiteOnly) return null;
            String own = job.site;
            if (own != null && own.equals(siteOf(host))) return null;
            return new WebResourceResponse("text/plain", "utf-8", new ByteArrayInputStream(new byte[0]));
        }

        @Override
        public void onPageStarted(WebView v, String url, Bitmap favicon) {
            Rendering job = reading(url);
            if (job == null) return;
            if (job.probing) { job.probeLost = true; return; }
            job.finalUrl = url;
            String moved = siteOf(Uri.parse(url).getHost());
            if (moved != null) job.site = moved;
            // Without the document-start hook (an old WebView), as early as can
            // be: later requests are still counted.
            if (!b.tracked) v.evaluateJavascript(TRACKER, null);
            job.begin();
        }

        /** The page is on show: its first paint, adverts or no adverts. */
        @Override
        public void onPageCommitVisible(WebView v, String url) {
            Rendering job = reading(url);
            if (job == null) return;
            if (job.probing || job.probeLost) return;
            job.visible = true;
            job.begin();
        }

        @Override
        public void onPageFinished(WebView v, String url) {
            Rendering job = reading(url);
            if (job == null) return;
            if (job.probing || job.probeLost) return;
            job.finalUrl = url;
            job.pageFinished();
        }

        @Override
        public void onReceivedHttpError(WebView v, WebResourceRequest request, WebResourceResponse response) {
            Rendering job = b.current;
            if (job != null && request.isForMainFrame()) {
                job.mainStatus = response.getStatusCode();
                Map<String, String> headers = response.getResponseHeaders();
                if (headers != null) {
                    for (Map.Entry<String, String> header : headers.entrySet()) {
                        if ("retry-after".equalsIgnoreCase(header.getKey())) job.retryAfter = header.getValue();
                    }
                }
            }
        }

        @Override
        public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError err) {
            Rendering job = reading(request.getUrl().toString());
            if (job != null && request.isForMainFrame()) {
                job.fail("the page could not be opened: " + err.getDescription());
            }
        }
    }

    /** One page in the unseen browser. Everything but the waiting runs on the main thread. */
    private final class Rendering {
        final String address;
        final long quietMs;
        final long maxMs;
        final boolean scroll;
        final boolean ownSiteOnly;
        /** Pictures, fonts and video not loaded (see render). */
        final boolean lean;
        /** A chapter wanted for its text alone (see STORY_WAIT_MS). */
        final boolean textOnly;
        /** Its words read by OCR from the page as shown (see readStory); and how many lines were. */
        boolean ocr;
        /** A picture book's episode: walked through for its pictures before it is taken (see walkPictures). */
        boolean pictureBook;
        private long walkBegan;
        /** Only if the story's words as sent come out garbled. */
        boolean ocrAuto;
        /** Two screens read at once, each by a reader of its own (see ocrCapture). */
        boolean ocrTwo;
        volatile int ocrLines;
        /** The page has finished loading (or been given long enough to). */
        private boolean finished;
        /** The page is on show (see onPageCommitVisible). */
        boolean visible;
        private int lastStory = -1;
        /* Pressing a list's "show more": how far apart (-1: never), how many times
         * so far, when next, the list's length at the last press, and how many
         * presses in a row brought nothing. */
        long pressGap = -1;
        long pressJitter;
        private int presses;
        private long nextPress;
        private int linksAtPress = -1;
        private int flat;
        private boolean pressedOut;
        private long storySince;
        /** Times scrolled to the story's end again, as more of it came (twice at most). */
        private int endScrolls;
        /** Staying on to confirm the story (see CONFIRM_MS): since when, for how long, at what length. */
        private long confirmBegan;
        private long confirmAt;
        private long confirmFor;
        private int confirmStory = -1;
        /** How long the page was stayed on to confirm it: credited against the next delay. */
        volatile long dwell;
        /** The site the page is on, for telling its own requests from others'. */
        volatile String site;
        final CountDownLatch done = new CountDownLatch(1);
        /** The page as evaluateJavascript gave it: a JSON string, decoded off the main thread. */
        volatile String raw;
        /* A contents page's rows being clicked to see where they lead (probe.js): every
         * request answered with nothing, every navigation turned back. The page as it
         * stood before is kept, should the clicking lose it. */
        volatile boolean probing;
        volatile boolean probeLost;
        private String beforeProbe;
        private long probeBegan;
        volatile String error;
        volatile String finalUrl;
        volatile int mainStatus;
        /** What a site that said "too many requests" asked to be given (Retry-After). */
        volatile String retryAfter;
        private WebView view;
        /** The browser it is read in (see browserFor). */
        Browser browser;
        private boolean loaded;
        private String lastShape = "";
        private String lastStill = "";
        /** What it was opened for is plainly on the page: then it is kept. */
        private boolean there;
        /** The page's own access check ("Verifying access…") on show, when last looked at. */
        private boolean checkingAccess;
        private long stillSince;
        private long startedAt;
        /** The reader's wait before reading this page, in ms (0: none). */
        long readWait;
        /** Not taken before this (the reader's wait run out); watched all the while. */
        private long notBefore;
        /* The page's own controls to press once it is there (see renderStep): the script,
         * whether it has said "done", and since when it has been run. */
        String step;
        private boolean stepDone;
        private long stepBegan;

        Rendering(String address, long quietMs, long maxMs, boolean scroll, boolean ownSiteOnly, boolean lean,
                  boolean textOnly) {
            this.address = address;
            this.textOnly = textOnly;
            this.lean = lean;
            this.quietMs = quietMs;
            this.maxMs = maxMs;
            this.scroll = scroll;
            this.ownSiteOnly = ownSiteOnly;
            this.site = siteOf(Uri.parse(address).getHost());
            this.finalUrl = address;
        }

        void start() {
            try {
                startedAt = System.currentTimeMillis();
                view = browserFor(this);
                // The reader's view turns cookies off whenever it is set up;
                // a check passed is a cookie, so they are on for every page.
                CookieManager.getInstance().setAcceptCookie(true);
                view.loadUrl(address);
                main.postDelayed(() -> {
                    finished = true;
                    // Never seen to start: looked at now -- after the reader's wait, if one is set.
                    if (!loaded && view != null) begin();
                }, maxMs / 2);
            } catch (Exception e) {
                fail(describe(e));
            }
        }

        void pageFinished() {
            finished = true;
            begin();
        }

        /* Looked at from the moment the page begins to come, not only once it has
         * finished loading: "finished" waits on every picture and advert frame, and
         * the chapter is on show -- what a reader waits for -- well before. */
        void begin() {
            if (!loaded && view != null) {
                loaded = true;
                /* The reader's wait before reading: the page never taken before it is
                 * out -- but watched all the while, from the first, as with no wait.
                 * Left unlooked at for the wait, a page that shows its chapter at once
                 * and changes in its first second (readhive) was first seen changed,
                 * its story never found, and given up at the forty-second limit. Every
                 * limit counted from the wait's end, so it takes nothing off the time
                 * the page is given. Not counted in the time stayed on it to confirm
                 * (dwell), so not taken off the delay after it. */
                notBefore = System.currentTimeMillis() + readWait;
                startedAt += readWait;
                main.postDelayed(this::poll, RENDER_POLL_MS);
            }
        }

        /** Still changing? Scroll on, and look again shortly. */
        private void poll() {
            if (view == null) return;
            view.evaluateJavascript(pictureBook ? PB_SHAPE : scroll ? SCROLL + SHAPE : SHAPE, (value) -> {
                if (view == null) return;
                String reply = value == null ? "" : value;
                /* A picture book's episode: how many pictures are on it, ahead of the shape
                 * ("12#" then the shape as ever). */
                int pics = -1;
                if (pictureBook) {
                    String r = reply.startsWith("\"") ? reply.substring(1) : reply;
                    int hash = r.indexOf('#');
                    if (hash > 0) {
                        try {
                            pics = Integer.parseInt(r.substring(0, hash));
                        } catch (Exception ignored) {
                            // Unreadable: as though none were there yet.
                        }
                        reply = "\"" + r.substring(hash + 1);
                    }
                }
                // "pending|text|links|checking|resources|chapters|title": all
                // but the pending count make the page's shape.
                String[] parts = reply.replace("\"", "").split("\\|", 10);
                int textLength = 0;
                int chapterLinks = 0;
                // Every link on the page: what a list's "show more" adds to (the
                // chapter count above stops at nine -- enough to know a list).
                int allLinks = 0;
                boolean loading = false;
                // "Verifying access…" on show: the site has not yet decided to show the chapter.
                boolean accessCheck = false;
                // storyseedling: only its author's note on show, no story yet -- the chapter still to come.
                boolean notesOnly = false;
                int storyLength = 0;
                int storyLines = 0;
                try {
                    storyLength = Integer.parseInt(parts[7]);
                    storyLines = Integer.parseInt(parts[8]);
                } catch (Exception ignored) {
                    // Unreadable: as though no story were there yet.
                }
                try {
                    textLength = Integer.parseInt(parts[1]);
                    chapterLinks = Integer.parseInt(parts[5]);
                    allLinks = Integer.parseInt(parts[2]);
                    loading = "1".equals(parts[6]) || "2".equals(parts[6]);
                    accessCheck = "2".equals(parts[6]);
                    notesOnly = "3".equals(parts[6]);
                } catch (Exception ignored) {
                    // Unreadable: as though nothing were there yet.
                }
                int bar = reply.indexOf('|');
                int pending = 0;
                try {
                    pending = Integer.parseInt(reply.substring(1, Math.max(1, bar)));
                } catch (Exception ignored) {
                    // Unreadable: as though nothing were pending.
                }
                String shape = bar < 0 ? reply : reply.substring(bar + 1);
                long now = System.currentTimeMillis();
                // "Too many requests": said at once -- nothing on the page is coming, and
                // the download slows down for it (see web.js).
                if (mainStatus == 429) {
                    fail(tooMany(retryAfter));
                    return;
                }
                // Blocked outright: said at once, never waited out or retried.
                if (shape.contains("|blocked|")) {
                    fail(BLOCKED);
                    return;
                }
                boolean waiting = shape.contains("|checking|"); // a bot check still at work
                /* Still: the page's shape unchanged -- or a picture book's, its count of
                 * pictures. Its pictures loading change the shape (what has loaded is part
                 * of it) and its adverts never stop, so an episode all there was held to
                 * the long fallback, every one. */
                String stillAs = pictureBook && pics > 0 ? pics + (waiting ? "|checking|" : "") : shape;
                if (!stillAs.equals(lastStill) || waiting) {
                    lastStill = stillAs;
                    stillSince = now;
                }
                lastShape = shape;
                long still = now - stillSince;
                boolean blank = shape.startsWith("0|");
                /* What it was opened for, there to see: a list showing its
                 * chapters, a chapter its story. Then it is taken once it has
                 * been still a moment, not after the whole quiet spell --
                 * twenty-three pages of a list were five minutes of waiting. */
                // A chapter asked for again (patiently) gets the whole spell:
                // its text being there did not mean its story was, last time.
                boolean patient = quietMs > RENDER_QUIET_MS;
                // A chapter's story: long, or shorter over many lines.
                boolean storyThere = !pictureBook && !accessCheck && (storyLength >= READY_STORY
                        || (storyLength >= SHORT_STORY && storyLines >= SHORT_STORY_LINES));
                boolean ready = scroll ? chapterLinks >= 3 : !patient && storyThere;
                // Plainly there, whatever else the page seems to be doing.
                there = scroll ? chapterLinks >= 3 : storyThere;
                // A picture book's episode: there once its pictures are, whatever its words.
                if (pictureBook) {
                    there = pics > 0 && !accessCheck;
                    ready = there;
                }
                /* A chapter with no story on it yet is given longer to be still: a
                 * site that puts the chapter up a few seconds after the page opens
                 * shows nothing changing meanwhile, and taken then, it was all a
                 * retry -- a whole delay -- to come back for. */
                long need = ready ? Math.min(quietMs, scroll ? READY_LIST_QUIET_MS : READY_QUIET_MS)
                        : (!scroll && !there ? quietMs * 2 : quietMs);
                // Settled: nothing more on its way and nothing changing -- or
                // nothing changing for so long that what is still on its way
                // is not the page.
                // A chapter whose page still shows "loading" is not ready, however
                // still it is (a site that waits before putting the chapter up).
                /* Says to wait -- a check at work, a chapter's "loading" -- while
                 * what it was opened for is not there yet: then it is waited on,
                 * on the same page, not taken, timed out or reloaded, for up to
                 * RENDER_WAIT_MS. Once the chapter is there, a spinner left
                 * going elsewhere on the page (comments, adverts) holds nothing:
                 * that held every chapter for the whole three minutes. */
                /* A chapter wanted for its text, with none yet: watched on the same page
                 * for up to STORY_WAIT_MS, however still it is, rather than taken empty and
                 * loaded again -- which asks the site again, after the whole delay. Not a
                 * page that answered with an error: that has nothing coming. A chapter
                 * with pictures wanted may be all pictures, and is not held so. */
                // Gone wholly still -- nothing changing, nothing of its own on the way: given up.
                boolean deadStill = still >= STORY_GIVE_UP_MS && pending == 0;
                boolean noStoryYet = textOnly && !scroll && storyLength < STORY_SOME && mainStatus < 400
                        && now - startedAt < STORY_WAIT_MS && !deadStill;
                /* storyseedling's note alone on show (only ever said there): held the same way,
                 * pictures wanted or not -- never longer, and then taken as it is. */
                boolean noteOnlyYet = notesOnly && !scroll && mainStatus < 400 && now - startedAt < STORY_WAIT_MS && !deadStill;
                boolean holding = !there && (waiting || (!scroll && loading) || noStoryYet || noteOnlyYet);
                checkingAccess = accessCheck && !there;
                boolean busy = pending > 0 || holding;
                /* A chapter is taken once its story is there and has stopped growing --
                 * whatever the adverts and the rest of the page go on doing, and before
                 * the page has "finished": that waited on every advert, and the page's
                 * shape, which every advert loaded changes, kept a chapter that was all
                 * there waiting out the stuck fallback (sixteen seconds for five). */
                /* Grown: by more than a little over its length when it last grew. A few
                 * characters coming and going -- an advert's line or a counter in the
                 * story's box -- is not the chapter coming: counted so, it kept the
                 * story from ever being still, and the chapter waited out the forty-
                 * second limit. Growth a little at a time adds up, and counts. */
                if (lastStory < 0 || storyLength > lastStory + storySlack(lastStory)) {
                    lastStory = storyLength;
                    storySince = now;
                }
                // With nothing more of its own on the way -- or so long still that what is
                // (a feed kept open) is not more of the chapter.
                long storyStill = now - storySince;
                boolean storyDone = !scroll && !waiting && storyThere
                        && storyStill >= (patient ? STORY_STILL_PATIENT_MS : STORY_STILL_MS)
                        && (pending == 0 || storyStill >= quietMs);
                /* Otherwise once it is quiet -- given a spell longer while it has not
                 * "finished", since a page still coming can sit still a moment on a slow
                 * script. Never waiting on "finished" itself: on a site whose adverts
                 * never stop, that came only at the twenty-second fallback, and the
                 * chapter was taken then, mid-change, short. */
                long settle = finished ? need : need + quietMs;
                if (storyDone && confirmBegan == 0) {
                    confirmBegan = now;
                    confirmAt = now;
                    confirmFor = CONFIRM_MS + Math.round((Math.random() * 2 - 1) * CONFIRM_JITTER_MS);
                    confirmStory = storyLength;
                    endScrolls = 0;
                    /* Scrolled to its end while it is confirmed: a reader that puts up
                     * the rest of a chapter only as it is scrolled to does so now, and
                     * the story growing is watched out as before. Nothing is asked of
                     * a site that does not. */
                    // Never for a picture book: its episodes run on into the next at the end.
                    if (!pictureBook) view.evaluateJavascript(STORY_END, null);
                }
                boolean settled;
                if (confirmBegan > 0) {
                    // Confirming: taken once it has stayed as it was the whole time; if
                    // it grew, it was not done -- watched again, as long, from now.
                    if (storyLength > confirmStory + storySlack(confirmStory)) {
                        confirmStory = storyLength;
                        confirmAt = now;
                        // More came: to the new end, for any more after it -- twice at most.
                        if (endScrolls < 2 && !pictureBook) {
                            endScrolls++;
                            view.evaluateJavascript(STORY_END, null);
                        }
                    }
                    /* Taken once it stayed as it was the whole stay -- or, a page that
                     * never stops changing (adverts swapped in the story's box), once the
                     * stay has gone on CONFIRM_MAX_MS: not held to the long fallback. */
                    settled = now - confirmAt >= confirmFor || now - confirmBegan >= CONFIRM_MAX_MS;
                    // Stayed to confirm, from the story -- and never any of the wait.
                    if (settled) dwell = Math.max(0, now - Math.max(confirmBegan, notBefore));
                } else {
                    settled = (finished || visible) && !blank && !holding
                            && ((!busy && still >= settle) || still >= quietMs * RENDER_STUCK_SPELLS);
                }
                /* A site's own "Verifying access…" that has not let this browser through in
                 * ACCESS_WAIT_MS will not: given up then, and handed to the reader to pass,
                 * not waited out for minutes -- nor ever got round. */
                long limit = checkingAccess && !waiting ? ACCESS_WAIT_MS
                        : holding ? RENDER_WAIT_MS : presses > 0 ? PRESS_MAX_MS : maxMs;
                /* A list settled: its "show more" pressed, if it has one, and the list
                 * watched again -- until there is none, presses stop bringing more,
                 * or enough have been pressed. Spaced as the reader's list pages are. */
                if (settled && scroll && pressGap >= 0 && !pressedOut && now - startedAt < limit) {
                    if (now < nextPress) {
                        main.postDelayed(this::poll, RENDER_POLL_MS);
                        return;
                    }
                    // Judged once a press, when the next is due: two in a row that
                    // brought nothing, and the list is as long as it goes.
                    if (linksAtPress >= 0) flat = allLinks > linksAtPress ? 0 : flat + 1;
                    if (flat >= 2 || presses >= PRESS_MAX) {
                        pressedOut = true;
                        take();
                        return;
                    }
                    final int before = allLinks;
                    view.evaluateJavascript(SHOW_MORE, (pressed) -> {
                        if (view == null || done.getCount() == 0) return;
                        if ("\"pressed\"".equals(pressed)) {
                            presses++;
                            linksAtPress = before;
                            long spacing = Math.max(1000, pressGap + Math.round((Math.random() * 2 - 1) * pressJitter));
                            nextPress = System.currentTimeMillis() + spacing;
                            main.postDelayed(this::poll, RENDER_POLL_MS);
                        } else {
                            pressedOut = true;
                            take();
                        }
                    });
                    return;
                }
                // The reader's wait not yet out: watched on, not taken.
                if (now < notBefore) {
                    main.postDelayed(this::poll, RENDER_POLL_MS);
                    return;
                }
                if (settled || now - startedAt >= limit) {
                    take();
                } else {
                    main.postDelayed(this::poll, RENDER_POLL_MS);
                }
            });
        }

        private void take() {
            if (mainStatus == 404) {
                fail("that page does not exist (404)");
                return;
            }
            /* Its controls to press (renderStep): pressed now the page is there, then the page
             * watched afresh for what they bring. Never on a page still behind a check: that is
             * said as ever, for the reader to pass. */
            if (step != null && !stepDone && !checkingAccess && !lastShape.contains("|checking|")) {
                runStep();
                return;
            }
            // A picture book's episode: walked through for its pictures first. Never a page still behind a check.
            if (pictureBook && walkBegan == 0 && !checkingAccess && !lastShape.contains("|checking|")) {
                walkPictures();
                return;
            }
            // Read by OCR first, where asked and the story is there: its words then put into the page.
            /* Never a page that is not the chapter: one still behind a check, blocked, or
             * empty is said so as ever, not read into something that looks like one. */
            if (ocr && there && !checkingAccess) {
                if (!ocrAuto) { readStory(this::copyPage); return; }
                view.evaluateJavascript(GARBLED, (value) -> {
                    if (view == null) return;
                    if ("\"1\"".equals(value) || "1".equals(value)) readStory(this::copyPage);
                    else copyPage();
                });
                return;
            }
            if (scroll && step == null && !probed && probeScript() != null && !checkingAccess && !lastShape.contains("|checking|")) {
                probed = true;
                probe();
                return;
            }
            copyPage();
        }

        /* ── the page's own controls, pressed (renderStep) ─────────────────
         *
         * The step is run every STEP_POLL_MS until it says "done" or "fail:…", for
         * up to STEP_MAX_MS. What it brings is fetched by the page itself, as a tap
         * of a reader's does -- this asks the site for nothing on its own. Done, the
         * page is watched again from the start: its story, its stillness, the stay
         * to confirm it, every limit counted from now. */
        private void runStep() {
            if (view == null || done.getCount() == 0) return;
            if (stepBegan == 0) stepBegan = System.currentTimeMillis();
            view.evaluateJavascript(step, (value) -> {
                if (view == null || done.getCount() == 0) return;
                String said = value == null ? "" : value.replace("\"", "");
                if (said.startsWith("done")) {
                    stepDone = true;
                    long now = System.currentTimeMillis();
                    lastStory = -1;
                    storySince = now;
                    confirmBegan = 0;
                    confirmAt = 0;
                    confirmFor = 0;
                    confirmStory = -1;
                    endScrolls = 0;
                    dwell = 0;
                    there = false;
                    lastStill = "";
                    stillSince = now;
                    startedAt = now;
                    main.postDelayed(this::poll, RENDER_POLL_MS);
                    return;
                }
                if (said.startsWith("fail:")) {
                    fail(said.substring(5).trim().isEmpty() ? "the page did not do what was asked of it" : said.substring(5).trim());
                    return;
                }
                if (System.currentTimeMillis() - stepBegan > STEP_MAX_MS) {
                    fail("the reader did not show the chapter when its row was tapped");
                    return;
                }
                main.postDelayed(this::runStep, STEP_POLL_MS);
            });
        }

        /* ── a contents page's rows that are no links ─────────────────────
         *
         * Rows a script makes clickable, with no address in the page: each
         * clicked once with the network shut (see probing), where it would go
         * noted on it (data-grimoire-href), and the page then copied as ever --
         * web.js lists those as links. The page as it stood is copied first,
         * and used if the clicking loses it. Never more than PROBE_MAX_MS. */
        private boolean probed;

        private void probe() {
            if (view == null) return;
            view.evaluateJavascript(FLATTEN + "'<!DOCTYPE html>'+document.documentElement.outerHTML", (value) -> {
                if (view == null || done.getCount() == 0) return;
                beforeProbe = value;
                probing = true;
                probeBegan = System.currentTimeMillis();
                view.evaluateJavascript(probeScript(), (ignored) -> main.postDelayed(this::watchProbe, PROBE_POLL_MS));
            });
        }

        private void watchProbe() {
            if (view == null || done.getCount() == 0) return;
            if (probeLost) {
                probing = false;
                Log.i(TAG, "Clicking a contents page's rows left it; its copy from before is used");
                raw = beforeProbe;
                finish();
                return;
            }
            view.evaluateJavascript(PROBE_STATE, (state) -> {
                if (view == null || done.getCount() == 0) return;
                boolean over = System.currentTimeMillis() - probeBegan > PROBE_MAX_MS;
                if (!probeLost && !over && state != null && state.contains("running")) {
                    main.postDelayed(this::watchProbe, PROBE_POLL_MS);
                    return;
                }
                if (probeLost) { watchProbe(); return; }
                view.evaluateJavascript(PROBE_STOP, (stopped) -> {
                    probing = false;
                    if (probeLost) { raw = beforeProbe; finish(); return; }
                    copyPage();
                });
            });
        }

        /* The episode read as a reader reads it: scrolled through, each picture waited
         * on (PB_WALK), for up to PB_MAX_MS -- then taken as it stands, stamped. The
         * time spent is time on the page: credited against the next delay, as the
         * stay to confirm a chapter is. */
        private void walkPictures() {
            if (view == null) return;
            walkBegan = System.currentTimeMillis();
            view.evaluateJavascript(PB_WALK, (ignored) -> main.postDelayed(this::watchWalk, PB_POLL_MS));
        }

        private void watchWalk() {
            if (view == null || done.getCount() == 0) return;
            view.evaluateJavascript(PB_STATE, (state) -> {
                if (view == null || done.getCount() == 0) return;
                long spent = System.currentTimeMillis() - walkBegan;
                if (state != null && state.contains("walking") && spent < PB_MAX_MS) {
                    main.postDelayed(this::watchWalk, PB_POLL_MS);
                    return;
                }
                dwell += spent;
                view.evaluateJavascript(PB_STAMP, (stamped) -> take());
            });
        }

        private void copyPage() {
            if (view == null) return;
            view.evaluateJavascript(FLATTEN + "'<!DOCTYPE html>'+document.documentElement.outerHTML", (value) -> {
                if (lastShape.contains("|checking|") && !there) {
                    error = "the site wants its browser check passed (a bot check) — tap Open the site, let the check pass there, then Done";
                } else if (checkingAccess) {
                    error = ACCESS_CHECK;
                } else {
                    raw = value;
                }
                finish();
            });
        }

        void fail(String why) {
            if (error == null && raw == null) error = why;
            finish();
        }

        /* ── read by OCR ──────────────────────────────────────────────────
         *
         * For a site whose text comes out garbled as sent -- scrambled into a
         * font of its own, put in by its styles, shuffled by its script -- the
         * words are read as a person reads them: from the page as it shows.
         * The story is scrolled through a screen at a time, as a reader would;
         * each screen's part of it drawn into a picture and read on the phone
         * (ML Kit, its models in the app: nothing sent anywhere), the next taken
         * while it is. Screens overlap by a few lines: a line cut by the foot of
         * one is whole on the next, and no line is read in halves or twice. The lines are made into paragraphs
         * by how they sit -- a wider gap, an indent, a line that stops short --
         * and put into the page in the story's place, so the chapter is read
         * from them as from any page. Slower: hence asked for, site by site.
         */
        private final List<float[]> ocrBoxes = new ArrayList<>();   // top, bottom, left, right (story px)
        private final List<String> ocrTexts = new ArrayList<>();
        private int ocrScreens;
        private long ocrBegan;
        private String ocrScript = "latin";
        /** The story's width on screen (CSS px): how far a full line reaches. */
        private float ocrWidth;
        /* Where a chapter's reading went (ms), for the reader to see: waiting on the
         * page's fonts, drawing screens, reading them, and all of it. */
        private long ocrFontsMs, ocrDrawMs, ocrTotalMs;
        private volatile long ocrReadMs;
        /* Screens taken and not yet put in: at most two -- one being read, the next
         * taken meanwhile -- or three, read two at once (two being read, one taken).
         * Main thread only. */
        private int ocrInFlight;
        /* Screens read, waiting to be put in in their order (one read on the other lane
         * may finish first); the next to be put in. Main thread only. */
        private final Map<Integer, Object[]> ocrRead = new HashMap<>();
        private int ocrMerged;
        /* Reading's time as the clock went (two screens read together counted once):
         * lanes reading now, and since when. */
        private final Object ocrBusyLock = new Object();
        private int ocrBusy;
        private long ocrBusySince;
        /** No more screens to take: the story's end, its limit, or the page gone. */
        private boolean ocrStopped;
        /** The next screen, waiting for the one being read to be done. */
        private Runnable ocrNext;
        private Runnable ocrThen;
        /* The story (CSS px) as far as every line on it has been taken: a line above it,
         * on the next screen (they overlap), was read on the one before. Main thread
         * only, a screen at a time, in order (ocrMerge). */
        private float ocrCovered;
        /* bookkor: where the chapter ends, read off the page -- the site's list of every
         * episode ("다음 회차 더 보기", then a line for each) sits in the same box as the
         * chapter, and was read on to the time limit (three minutes) and kept on the end
         * of it. The story y of that line once seen (NaN: not yet); nothing from it on is
         * kept, and no screen past it taken. bookkor only (ocrEndsAt). */
        private float ocrEndAt = Float.NaN;

        /** The site's line that says the chapter has ended, by site: null where none is known. */
        private java.util.regex.Pattern ocrEndLine() {
            Uri page = Uri.parse(address);
            String host = page.getHost() == null ? "" : page.getHost().toLowerCase(java.util.Locale.ROOT);
            return BOOKKOR_HOST.matcher(host).find() ? BOOKKOR_END : null;
        }

        private boolean ocrCounted;
        /* Waiting for its turn to be read by OCR (see ocrTurn): since when, what then, and
         * how long it has waited -- credited against the next delay, and added to the time
         * the page is given, as the time spent reading is. */
        volatile long ocrQueuedAt;
        volatile long ocrTurnWaited;
        private Runnable ocrWhenTurn;

        private void readStory(Runnable then) {
            if (ocrTurn != null && ocrTurn != this) {
                if (ocrQueuedAt == 0) {
                    ocrQueuedAt = System.currentTimeMillis();
                    ocrWhenTurn = () -> readStory(then);
                    ocrTurns.add(this);
                }
                return;
            }
            ocrTurn = this;
            if (!ocrCounted) { ocrCounted = true; ocrReading.incrementAndGet(); }
            ocrBegan = System.currentTimeMillis();
            ocrThen = then;
            fontsThen(0, () -> {
                ocrFontsMs = System.currentTimeMillis() - ocrBegan;
                view.evaluateJavascript(OCR_PREPARE, (value) -> {
                    if (view == null) return;
                    ocrScreen(0f);
                });
            });
        }

        /** Its turn to be read by OCR: the time waited kept, then read. */
        void ocrTurnCame() {
            long waited = ocrQueuedAt > 0 ? System.currentTimeMillis() - ocrQueuedAt : 0;
            ocrTurnWaited += waited;
            dwell += waited;
            ocrQueuedAt = 0;
            Runnable go = ocrWhenTurn;
            ocrWhenTurn = null;
            if (go != null && view != null) go.run();
            else nextOcrTurn();
        }

        /* The page's fonts loaded before a screen is read -- a scrambled text drawn in a
         * stand-in font before its own arrives reads as the scramble. Asked a few times
         * a second, for at most OCR_FONTS_MS; then on regardless. */
        private void fontsThen(final long waited, final Runnable then) {
            if (view == null) return;
            view.evaluateJavascript(FONTS_READY, (value) -> {
                if (view == null) return;
                boolean ready = "\"1\"".equals(value) || "1".equals(value);
                if (ready || waited >= OCR_FONTS_MS) then.run();
                else main.postDelayed(() -> fontsThen(waited + 250, then), 250);
            });
        }

        /* A screen of the story taken: scrolled to, drawn, and handed to be read -- the
         * next scrolled to and drawn while it is, so the two overlap (one waiting at most).
         * Screens overlap by a few lines: a line cut by a screen's foot is whole on the
         * next, and a line read on both is kept once (by where it is in the story). */
        private void ocrScreen(final float offset) {
            if (view == null) return;
            if (ocrStopped) { if (ocrInFlight == 0) ocrDone(); return; }
            view.evaluateJavascript(STORY_AT.replace("__O__", String.valueOf(offset)), (value) -> {
                if (view == null) return;
                JSONObject at;
                try {
                    Object parsed = new JSONTokener(value == null ? "null" : value).nextValue();
                    at = new JSONObject(parsed instanceof String ? (String) parsed : "{}");
                } catch (Exception e) {
                    at = new JSONObject();
                }
                if (at.optInt("ok") != 1) { ocrStop(); return; }
                final JSONObject where = at;
                if (ocrScreens == 0) {
                    ocrScript = where.optString("script", "latin");
                    ocrWidth = (float) where.optDouble("width", 0);
                }
                // A moment for the screen to be drawn where it was scrolled to.
                main.postDelayed(() -> ocrCapture(offset, where), OCR_SETTLE_MS);
            });
        }

        private void ocrCapture(final float offset, final JSONObject at) {
            if (view == null) return;
            // The chapter's end seen meanwhile (bookkor): no more screens.
            if (ocrStopped) { if (ocrInFlight == 0) ocrDone(); return; }
            final int w = view.getWidth(), h = view.getHeight();
            if (w <= 0 || h <= 0) { ocrStop(); return; }
            final float dpr = (float) at.optDouble("dpr", 1);
            final float top = (float) at.optDouble("top", 0);
            final float bottom = (float) at.optDouble("bottom", 0);
            final boolean end = at.optInt("end") == 1;
            int x0 = clamp(Math.round((float) at.optDouble("left", 0) * dpr), 0, w - 1);
            int x1 = clamp(Math.round(((float) at.optDouble("left", 0) + (float) at.optDouble("width", 0)) * dpr), x0 + 1, w);
            int y0 = clamp(Math.round(Math.max(0, top) * dpr), 0, h - 1);
            int y1 = clamp(Math.round(Math.min(bottom, (float) at.optDouble("vh", h / dpr)) * dpr), y0 + 1, h);
            if (y1 - y0 < 8 || x1 - x0 < 8) { ocrStop(); return; }
            final Bitmap part;
            long drawBegan = System.currentTimeMillis();
            try {
                // Only the story's strip drawn: a picture the size of what is read, not the screen.
                part = Bitmap.createBitmap(x1 - x0, y1 - y0, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(part);
                canvas.drawColor(android.graphics.Color.WHITE);
                canvas.translate(-x0, -y0);
                view.draw(canvas);
            } catch (Throwable e) {
                Log.w(TAG, "Could not draw the page to read it", e);
                ocrStop();
                return;
            }
            ocrDrawMs += System.currentTimeMillis() - drawBegan;
            ocrScreens++;
            final int partH = y1 - y0;
            final float shown = partH / dpr;
            // Where in the story the picture's top row is (CSS px): the offset asked for,
            // or further on where the page could not be scrolled that far (its foot).
            final float base = offset + (Math.max(0, top) - top);
            /* Screens overlap by a few of the story's lines (never most of the screen); a line
             * in the foot's band -- half that -- is left for the next screen, where it is whole:
             * one cut by the foot, or one the recogniser passed over there, is never lost. */
            final float lineH = (float) Math.max(16, at.optDouble("line", 24));
            final float overlap = Math.min(shown * 0.4f, Math.max(96f, lineH * 4));
            final float band = Math.min(overlap / 2, lineH * 2);
            ocrInFlight++;
            /* Read on a lane of its own -- the screens in turn on two, read two at once --
             * and put in on the main thread in their order (ocrMerge). */
            final int index = ocrScreens - 1;
            final int lane = ocrTwo ? index % 2 : 0;
            final String script = ocrScript;
            (lane == 1 ? ocrReader2 : ocrReader).execute(() -> {
                synchronized (ocrBusyLock) { if (ocrBusy++ == 0) ocrBusySince = System.currentTimeMillis(); }
                Text text = null;
                com.google.android.gms.tasks.Task<Text> reading = null;
                try {
                    reading = recogniser(script, lane).process(InputImage.fromBitmap(part, 0));
                    /* Every book being read by OCR shares ML Kit's thread: with three at once a
                     * screen waits behind the others' before it is read at all. Given as long for
                     * each of them as one alone is given, a screen is not cut off as unreadable
                     * (and its lines lost) only for having waited its turn. */
                    text = Tasks.await(reading, OCR_SCREEN_MS * Math.max(1, Math.min(4, ocrReading.get())), TimeUnit.MILLISECONDS);
                } catch (Throwable e) {
                    /* Anything at all -- out of memory with two readers, say -- costs this
                     * screen, never the chapter: its answer is still put in (as none), or the
                     * page would wait on it to the end of its time, and the site's next with it. */
                    Log.w(TAG, "Could not read a screen of the page", e);
                } finally {
                    /* The picture let go only once ML Kit is done with it. Given up on after
                     * OCR_SCREEN_MS, a screen is still being read on ML Kit's own thread --
                     * several books read by OCR at once queue there -- and a picture recycled
                     * under it was native code reading freed memory: the app crashed (in
                     * native code), three OCR books at a time on a Galaxy S23. */
                    if (reading == null || reading.isComplete()) part.recycle();
                    else reading.addOnCompleteListener(Runnable::run, (ignored) -> part.recycle());
                    synchronized (ocrBusyLock) { if (--ocrBusy == 0) ocrReadMs += System.currentTimeMillis() - ocrBusySince; }
                }
                final Object[] read = {text, base, partH, dpr, end, band, shown};
                main.post(() -> ocrScreenRead(index, read));
            });
            boolean over = System.currentTimeMillis() - ocrBegan > OCR_MAX_MS || ocrScreens >= OCR_MAX_SCREENS;
            if (end || over) { ocrStop(); return; }
            // On by a screen, less the overlap.
            final float go = Math.max(base + shown - overlap, offset + shown * 0.5f);
            Runnable next = () -> ocrScreen(go);
            if (ocrInFlight >= ocrAtOnce()) ocrNext = next;
            else next.run();
        }

        /** Screens taken and not yet put in, at most: one more than are read at once. */
        private int ocrAtOnce() {
            return ocrTwo ? 3 : 2;
        }

        /** A screen read: put in, with any read before it in turn; the next taken, if it
         *  was waiting; done, once the last is in. */
        private void ocrScreenRead(int index, Object[] read) {
            ocrRead.put(index, read);
            while (ocrRead.containsKey(ocrMerged)) {
                Object[] r = ocrRead.remove(ocrMerged);
                ocrMerged++;
                ocrInFlight--;
                try {
                    ocrMerge(r);
                } catch (RuntimeException e) {
                    Log.w(TAG, "Could not put in a screen of the page", e);
                }
            }
            if (view == null) return;
            if (ocrNext != null) {
                if (ocrInFlight < ocrAtOnce()) {
                    Runnable next = ocrNext;
                    ocrNext = null;
                    next.run();
                }
            } else if (ocrStopped && ocrInFlight == 0) {
                ocrDone();
            }
        }

        /** A screen's lines put in: those in its foot's band left for the next, and
         *  those the screen before read already passed over. */
        private void ocrMerge(Object[] r) {
            Text text = (Text) r[0];
            if (text == null) return;   // not read: the next screen's overlap holds what it can
            final float base = (Float) r[1];
            final int partH = (Integer) r[2];
            final float dpr = (Float) r[3];
            final boolean end = (Boolean) r[4];
            final float band = (Float) r[5];
            final float shown = (Float) r[6];
            float cut = Float.MAX_VALUE;
            List<float[]> boxes = new ArrayList<>();
            List<String> texts = new ArrayList<>();
            // The site's line that ends the chapter (bookkor), if it is on this screen: where it is.
            java.util.regex.Pattern endLine = ocrEndLine();
            if (endLine != null) {
                /* Or, its "more" line misread ("다음 회자 더 보기"), the list itself: three or more
                 * of its lines ("72화 드래곤 키우는…") on one screen -- the chapter ends at the first. */
                float firstListed = Float.NaN;
                int listed = 0;
                for (Text.TextBlock block : text.getTextBlocks()) {
                    for (Text.Line line : block.getLines()) {
                        Rect box = line.getBoundingBox();
                        if (box == null) continue;
                        String bare = line.getText().replaceAll("\\s+", "");
                        float at = base + box.top / dpr;
                        if (BOOKKOR_LISTED.matcher(line.getText().trim()).find()) {
                            listed++;
                            if (Float.isNaN(firstListed) || at < firstListed) firstListed = at;
                        }
                        if (!endLine.matcher(bare).find()) continue;
                        if (Float.isNaN(ocrEndAt) || at < ocrEndAt) ocrEndAt = at;
                    }
                }
                if (listed >= 3 && (Float.isNaN(ocrEndAt) || firstListed < ocrEndAt)) ocrEndAt = firstListed;
            }
            for (Text.TextBlock block : text.getTextBlocks()) {
                for (Text.Line line : block.getLines()) {
                    Rect box = line.getBoundingBox();
                    if (box == null || line.getText().trim().isEmpty()) continue;
                    // From the chapter's end on (bookkor's list of episodes): not the chapter.
                    if (!Float.isNaN(ocrEndAt) && base + box.top / dpr >= ocrEndAt - 1) continue;
                    // In the foot's band of a screen the story goes on past: whole on the next.
                    if (!end && box.bottom >= partH - band * dpr) {
                        cut = Math.min(cut, box.top);
                        continue;
                    }
                    float lineTop = base + box.top / dpr;
                    // Above where the screen before was read to: read there already.
                    if (lineTop < ocrCovered - box.height() / dpr * 0.5f) continue;
                    boxes.add(new float[]{lineTop, base + box.bottom / dpr, box.left / dpr, box.right / dpr});
                    texts.add(line.getText());
                }
            }
            synchronized (ocrBoxes) {
                ocrBoxes.addAll(boxes);
                ocrTexts.addAll(texts);
            }
            ocrCovered = Math.max(ocrCovered, base + (end ? shown : Math.min(cut / dpr, shown - band)));
            // The chapter's end seen: no screen past it taken (those already taken are read, and kept up to it).
            if (!Float.isNaN(ocrEndAt) && !ocrStopped) ocrStop();
        }

        /** No more screens: done once those taken are read. */
        private void ocrStop() {
            ocrStopped = true;
            ocrNext = null;
            if (ocrInFlight == 0) ocrDone();
        }

        /** The lines read, made into paragraphs and put in the story's place; then on. */
        private void ocrDone() {
            if (view == null || ocrThen == null) return;
            final Runnable then = ocrThen;
            ocrThen = null;
            ocrTotalMs = System.currentTimeMillis() - ocrBegan;
            dwell += ocrTotalMs;
            List<String> paragraphs;
            synchronized (ocrBoxes) {
                paragraphs = paragraphsOf(ocrBoxes, ocrTexts, ocrScript, ocrWidth);
                ocrLines = ocrTexts.size();
            }
            Log.i(TAG, "OCR: " + ocrScreens + " screens in " + ocrTotalMs + " ms (fonts " + ocrFontsMs
                    + ", drawing " + ocrDrawMs + ", reading " + ocrReadMs + ")");
            /* Kept only if it read about as much as the page holds: far less is the reading
             * gone wrong (a screen drawn blank, a font it could not make out), and then the
             * words as sent stay -- garbled, perhaps, but not a chapter quietly cut short. */
            int read = 0;
            for (String p : paragraphs) read += p.replaceAll("\\s+", "").length();
            /* bookkor's page with no chapter, its list of episodes alone: next to nothing read
             * above the list's line. The page's own kept, so it is known for what it is
             * (web.js, listOnly) and waited out -- not a chapter of the book's name. */
            boolean bare = !Float.isNaN(ocrEndAt) && read < OCR_BARE_CHAPTER;
            if (paragraphs.isEmpty() || bare || (lastStory > 0 && read < lastStory * OCR_MIN_SHARE)) {
                Log.w(TAG, "OCR read " + read + " characters of a story of " + lastStory + ": the page's own kept");
                ocrLines = 0;
                then.run();
                return;
            }
            JSONArray list = new JSONArray(paragraphs);
            view.evaluateJavascript(STORY_PUT.replace("__P__", list.toString()), (value) -> then.run());
        }

        /** Where the reading went, for the reader: null if it was not read by OCR. */
        JSONObject ocrTimes() {
            if (ocrScreens == 0) return null;
            JSONObject t = new JSONObject();
            try {
                t.put("ms", ocrTotalMs);
                t.put("fonts", ocrFontsMs);
                t.put("draw", ocrDrawMs);
                t.put("read", ocrReadMs);
                t.put("screens", ocrScreens);
            } catch (JSONException ignored) {
                return null;
            }
            return t;
        }
        void finish() {
            if (done.getCount() == 0) return;
            if (ocrCounted) { ocrCounted = false; ocrReading.decrementAndGet(); }
            // Its turn at OCR, or its place in line for one, given up.
            main.post(() -> {
                ocrTurns.remove(this);
                if (ocrTurn == this) nextOcrTurn();
            });
            if (view != null) {
                view = null;
                browserDone(this);
            }
            done.countDown();
        }
    }

    /** Counts the page's own fetch and XMLHttpRequest calls still on their way, in
     *  window.__grimoirePending. Only the site's own: an advert's or a tracker's call that
     *  never ends (a long poll, a beacon kept open) once said "still loading" for good, so a
     *  chapter with all its text there waited out the stuck fallback instead of being done. */
    private static final String TRACKER = "(function(){if(window.__grimoirePending!==undefined)return;"
            + "window.__grimoirePending=0;"
            + "var site=function(h){var p=String(h||'').toLowerCase().split('.');"
            + "var n=(p.length>2&&p[p.length-1].length==2&&p[p.length-2].length<=3)?3:2;return p.slice(-n).join('.');};"
            + "var own=function(u){try{var h=new URL(String(u&&u.url||u),location.href).hostname;"
            + "return site(h)==site(location.hostname);}catch(e){return true;}};"
            + "var f=window.fetch;if(f){window.fetch=function(r){if(!own(r))return f.apply(this,arguments);"
            + "window.__grimoirePending++;var p;"
            + "try{p=f.apply(this,arguments);}catch(e){window.__grimoirePending--;throw e;}"
            + "var d=function(){window.__grimoirePending--;};p.then(d,d);return p;};}"
            + "var X=window.XMLHttpRequest;if(X&&X.prototype){var o=X.prototype.open,s=X.prototype.send;"
            + "X.prototype.open=function(m,u){this.__grimoireOwn=own(u);return o.apply(this,arguments);};"
            + "X.prototype.send=function(){if(this.__grimoireOwn===false)return s.apply(this,arguments);"
            + "window.__grimoirePending++;var done=false;"
            + "var d=function(){if(!done){done=true;window.__grimoirePending--;}};"
            + "this.addEventListener('loadend',d);try{return s.apply(this,arguments);}catch(e){d();throw e;}};}"
            + "})();";

    /** What is still on its way, then the page's shape -- text length, link count, a bot check at
     *  work, resources loaded, title -- which changes while it is still being built. */
    /** What a page parsed by the reader can do without. */
    private static final Pattern LEAN = Pattern.compile(
            "<(script|style|iframe|svg|template|noscript)\\b[^>]*>.*?</\\1\\s*>",
            Pattern.CASE_INSENSITIVE | Pattern.DOTALL);

    /** Hosts a page from anywhere may need: script libraries and a bot check. */
    private static final java.util.Set<String> ALLOWED_ELSEWHERE = new java.util.HashSet<>(java.util.Arrays.asList(
            "challenges.cloudflare.com", "cdnjs.cloudflare.com", "cdn.jsdelivr.net", "unpkg.com",
            "ajax.googleapis.com", "code.jquery.com", "cdn.tailwindcss.com"));

    private static final Pattern HEAVY = Pattern.compile(
            "\\.(jpe?g|png|gif|webp|avif|bmp|ico|svg|woff2?|ttf|otf|eot|mp4|webm|m4v|mov|mp3|m4a|ogg|wav)$",
            Pattern.CASE_INSENSITIVE);

    /* ── read by OCR: its parts ─────────────────────────────────────── */

    /** A screen scrolled to is drawn after this long; a screen read within this long; a chapter within. */
    private static final long OCR_SETTLE_MS = 260;
    /* bookkor: its pages end the chapter with "다음 회차 더 보기" (more episodes), the list of
     * every episode under it, in the chapter's own box (read with spaces taken out). */
    private static final java.util.regex.Pattern BOOKKOR_HOST = java.util.regex.Pattern.compile("(^|\\.)bookkor\\.com$");
    private static final java.util.regex.Pattern BOOKKOR_END = java.util.regex.Pattern.compile("^다음회차더보기");
    /** A line of bookkor's list of episodes: "72화 드래곤 키우는 2회차 헌터", or "33화" alone. */
    private static final java.util.regex.Pattern BOOKKOR_LISTED = java.util.regex.Pattern.compile("^\\d{1,4}\\s*화(\\s|$)");
    /** Fewer characters than this above bookkor's list: no chapter on the page. */
    private static final int OCR_BARE_CHAPTER = 200;
    private static final long OCR_SCREEN_MS = 20000;
    private static final long OCR_MAX_MS = 180000;
    private static final int OCR_MAX_SCREENS = 120;
    /** How long the page's fonts are waited for before its screens are read. */
    private static final long OCR_FONTS_MS = 8000;
    private static final String FONTS_READY = "(function(){try{return document.fonts&&document.fonts.status!=='loaded'?'0':'1';}catch(x){return '1';}})()";
    /** Less than this share of the story's length read, and the reading is not used. */
    private static final float OCR_MIN_SHARE = 0.35f;

    /* Whether the story's words as sent are garbled: a site that scrambles its text
     * into a font of its own sends characters from the private-use ranges (or ones it
     * could not encode), which no text holds otherwise. A few in a long chapter (an
     * icon font's glyph) are not it. */
    private static final String GARBLED = "(function(){try{var e=window.__gStory;if(!e)return '0';"
            + "var t=e.textContent||'',n=0,bad=0;for(var i=0;i<t.length&&i<20000;i++){var c=t.charCodeAt(i);"
            + "if(c<=32)continue;n++;if((c>=0xE000&&c<=0xF8FF)||c===0xFFFD||(c>=0xDB80&&c<=0xDBFF))bad++;}"
            + "return (bad>=5&&bad>n*0.01)?'1':'0';}catch(x){return '0';}})()";

    static int clamp(int v, int lo, int hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    /** The recogniser for a script, made once (its model is in the app). */
    private TextRecognizer recogniser(String script) {
        return recogniser(script, 0);
    }

    /** The recogniser for a script on a lane of the page's reading: each lane its own,
     *  as one reads a picture at a time (lane 0 is the one used everywhere else). */
    private TextRecognizer recogniser(String script, int lane) {
        final String key = lane == 0 ? script : script + "#" + lane;
        synchronized (recognisers) {
            TextRecognizer made = recognisers.get(key);
            if (made != null) return made;
            switch (script) {
                case "korean": made = TextRecognition.getClient(new KoreanTextRecognizerOptions.Builder().build()); break;
                case "japanese": made = TextRecognition.getClient(new JapaneseTextRecognizerOptions.Builder().build()); break;
                case "chinese": made = TextRecognition.getClient(new ChineseTextRecognizerOptions.Builder().build()); break;
                default: made = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
            }
            recognisers.put(key, made);
            return made;
        }
    }

    /**
     * Lines read, as paragraphs. In reading order (top to bottom, then left to right on
     * one row). A new paragraph where the gap above a line is of the wider kind -- the
     * page's own gaps fall in two kinds, between a paragraph's lines and between its
     * paragraphs, and the cut is put between them (one kind only: gaps say nothing);
     * where a line is indented; or where the line before stopped short -- well short in
     * a script that wraps by word (its lines end raggedly anyway), a few characters short
     * in one that wraps anywhere -- short of the story's own width, not of the longest
     * line (a page of one-line paragraphs has every line short). Joined with a space in
     * a script that spaces its words; with none in Chinese or Japanese. A hyphen at a
     * line's end is the text's own (a page does not break words by itself): kept.
     */
    static List<String> paragraphsOf(List<float[]> boxes, List<String> texts, String script, float storyWidth) {
        List<Integer> order = new ArrayList<>();
        for (int i = 0; i < boxes.size(); i++) order.add(i);
        order.sort((a, b) -> {
            float[] p = boxes.get(a), q = boxes.get(b);
            float rowP = (p[0] + p[1]) / 2, rowQ = (q[0] + q[1]) / 2;
            float h = Math.max(4, Math.min(p[1] - p[0], q[1] - q[0]) / 2);
            if (Math.abs(rowP - rowQ) > h) return Float.compare(rowP, rowQ);
            return Float.compare(p[2], q[2]);
        });
        List<String> out = new ArrayList<>();
        if (order.isEmpty()) return out;
        float[] heights = new float[order.size()];
        float left = Float.MAX_VALUE, right = 0;
        List<Float> gaps = new ArrayList<>();
        float[] last = null;
        for (int i = 0; i < order.size(); i++) {
            float[] b = boxes.get(order.get(i));
            heights[i] = b[1] - b[0];
            left = Math.min(left, b[2]);
            right = Math.max(right, b[3]);
            if (last != null && b[0] > last[1] - 1) gaps.add(Math.max(0, b[0] - last[1]));
            last = b;
        }
        float[] sorted = heights.clone();
        java.util.Arrays.sort(sorted);
        float lineH = Math.max(6, sorted[sorted.length / 2]);
        // The cut between the two kinds of gap: at the widest step up between gaps in order.
        float cutGap = Float.MAX_VALUE;
        if (gaps.size() >= 3) {
            java.util.Collections.sort(gaps);
            float bestRatio = 0;
            for (int i = 0; i + 1 < gaps.size(); i++) {
                float lo = gaps.get(i), hi = gaps.get(i + 1);
                float ratio = hi / Math.max(1f, lo);
                if (hi - lo > lineH * 0.25f && ratio > bestRatio) { bestRatio = ratio; cutGap = (lo + hi) / 2; }
            }
            if (bestRatio < 1.5f) cutGap = Float.MAX_VALUE;
        }
        boolean spaced = !("chinese".equals(script) || "japanese".equals(script));
        float edge = Math.max(right, storyWidth > 0 ? storyWidth : right);
        float width = Math.max(1, edge - left);
        StringBuilder para = new StringBuilder();
        float[] prev = null;
        for (int i = 0; i < order.size(); i++) {
            float[] b = boxes.get(order.get(i));
            String line = texts.get(order.get(i)).trim();
            if (line.isEmpty()) continue;
            boolean shortBefore = prev != null && (spaced ? prev[3] < left + width * 0.7f : prev[3] < edge - lineH * 2.2f);
            boolean fresh = prev == null
                    || b[0] - prev[1] > cutGap
                    || b[2] - left > lineH * 1.2f
                    || shortBefore;
            if (fresh && para.length() > 0) {
                out.add(para.toString());
                para.setLength(0);
            }
            if (para.length() == 0) para.append(line);
            else if (!spaced) para.append(line);
            else if (para.charAt(para.length() - 1) == '-') para.append(line);
            else para.append(' ').append(line);
            prev = b;
        }
        if (para.length() > 0) out.add(para.toString());
        return out;
    }

    /* Before reading: the bars a site pins over its page -- a header, a footer, a
     * "next chapter" bar -- hidden, or they would sit over the story's lines. Not
     * the story's own boxes. */
    private static final String OCR_PREPARE = "(function(){try{var e=window.__gStory;var A=document.querySelectorAll('body *');"
            + "for(var i=0;i<A.length&&i<20000;i++){var a=A[i];if(e&&(a.contains(e)||e.contains(a)))continue;"
            + "var p=getComputedStyle(a).position;if(p==='fixed'||p==='sticky')a.style.setProperty('visibility','hidden','important');}"
            + "}catch(x){}return 1;})()";

    /* The story's point `o` (CSS px into it) brought to the top of the screen -- the
     * page scrolled, and any box it scrolls in, at once: never glided there, though the
     * site's styles ask for smooth scrolling (measured mid-glide, the screen drawn was
     * not where its lines were placed) -- and where it then is: its top, left,
     * width and foot on screen, the screen's height, its line height, the pixel ratio, whether its foot
     * is on screen (the end), and the script it is mostly in (for the recogniser). */
    private static final String STORY_AT = "(function(o){try{var e=window.__gStory;if(!e||!e.isConnected)return JSON.stringify({ok:0});"
            + "var r=e.getBoundingClientRect(),d=r.top+o;"
            + "var J=function(x){x.style.setProperty('scroll-behavior','auto','important');};J(document.documentElement);if(document.body)J(document.body);"
            + "for(var a=e.parentElement;a&&Math.abs(d)>0.5;a=a.parentElement){var st=getComputedStyle(a).overflowY;"
            + "if((st==='auto'||st==='scroll')&&a.scrollHeight>a.clientHeight){J(a);var b=a.scrollTop;a.scrollTop=b+d;d-=a.scrollTop-b;}}"
            + "if(Math.abs(d)>0.5)window.scrollBy({top:d,left:0,behavior:'instant'});r=e.getBoundingClientRect();"
            + "var t=(e.textContent||'').slice(0,4000),k=0,j=0,h=0,l=0;"
            + "for(var i=0;i<t.length;i++){var c=t.charCodeAt(i);if(c>=0xAC00&&c<=0xD7AF)k++;else if(c>=0x3040&&c<=0x30FF)j++;"
            + "else if(c>=0x4E00&&c<=0x9FFF)h++;else if((c|32)>=97&&(c|32)<=122)l++;}"
            + "var n=k+j+h+l||1,g=(document.documentElement.lang||'').slice(0,2).toLowerCase();"
            + "var sc=k/n>0.1||g==='ko'?'korean':j/n>0.02||g==='ja'?'japanese':h/n>0.2||g==='zh'?'chinese':'latin';"
            + "var cs=getComputedStyle(e),lh=parseFloat(cs.lineHeight)||parseFloat(cs.fontSize)*1.5||24;"
            + "return JSON.stringify({ok:1,top:r.top+o,left:r.left,width:r.width,bottom:r.bottom,vh:innerHeight,line:lh,"
            + "dpr:window.devicePixelRatio||1,end:r.bottom<=innerHeight+1?1:0,script:sc});"
            + "}catch(x){return JSON.stringify({ok:0});}})(__O__)";

    /* The paragraphs read put in the story's place, marked as read by OCR; the story's
     * own markup (scrambled) gone. */
    private static final String STORY_PUT = "(function(P){try{var e=window.__gStory;if(!e||!e.isConnected)return 0;"
            + "while(e.firstChild)e.removeChild(e.firstChild);"
            + "for(var i=0;i<P.length;i++){var p=document.createElement('p');p.textContent=P[i];e.appendChild(p);}"
            + "e.setAttribute('data-grimoire-ocr',String(P.length));return 1;}catch(x){return 0;}})(__P__)";

    private static final Pattern FONT = Pattern.compile("\\.(woff2?|ttf|otf|eot)$", Pattern.CASE_INSENSITIVE);

    private static final Pattern STYLE = Pattern.compile("\\.css$", Pattern.CASE_INSENSITIVE);

    /** A stylesheet: by its address, or by what it asks to be sent. */
    static boolean isStyle(WebResourceRequest request) {
        String path = request.getUrl().getPath();
        if (path != null && STYLE.matcher(path).find()) return true;
        String accept = request.getRequestHeaders() == null ? null : request.getRequestHeaders().get("Accept");
        return accept != null && accept.toLowerCase(Locale.ROOT).startsWith("text/css");
    }

    /** A font: by its address, or by what it asks to be sent. */
    static boolean isFont(WebResourceRequest request) {
        String path = request.getUrl().getPath();
        if (path != null && FONT.matcher(path).find()) return true;
        String accept = request.getRequestHeaders() == null ? null : request.getRequestHeaders().get("Accept");
        return accept != null && accept.toLowerCase(Locale.ROOT).startsWith("font/");
    }

    /** A picture, a font or a video: by its address, or by what it asks to be sent. */
    /** A picture, by its address or by what the browser asks to be sent. */
    static boolean isPicture(WebResourceRequest request) {
        String path = request.getUrl().getPath();
        if (path != null && PICTURE_PATH.matcher(path).find()) return true;
        String accept = request.getRequestHeaders() == null ? null : request.getRequestHeaders().get("Accept");
        return accept != null && accept.toLowerCase(Locale.ROOT).startsWith("image/");
    }

    private static final java.util.regex.Pattern PICTURE_PATH =
            java.util.regex.Pattern.compile("\\.(?:jpe?g|png|gif|webp|avif|bmp)$", java.util.regex.Pattern.CASE_INSENSITIVE);

    static boolean isHeavy(WebResourceRequest request) {
        String path = request.getUrl().getPath();
        if (path != null && HEAVY.matcher(path).find()) return true;
        String accept = request.getRequestHeaders() == null ? null : request.getRequestHeaders().get("Accept");
        if (accept == null) return false;
        String a = accept.toLowerCase(Locale.ROOT);
        return a.startsWith("image/") || a.startsWith("video/") || a.startsWith("audio/") || a.startsWith("font/");
    }

    /** The site a host belongs to: example.com for www.example.com, and
     *  example.co.kr for img.example.co.kr. */
    static String siteOf(String host) {
        if (host == null || host.isEmpty()) return null;
        String[] labels = host.toLowerCase(Locale.ROOT).split("\\.");
        int n = labels.length;
        if (n <= 2) return host.toLowerCase(Locale.ROOT);
        boolean twoPart = labels[n - 1].length() == 2
                && java.util.Arrays.asList("co", "com", "net", "org", "or", "ne", "go", "ac", "gov", "edu")
                        .contains(labels[n - 2]);
        int keep = twoPart ? 3 : 2;
        StringBuilder out = new StringBuilder();
        for (int i = n - keep; i < n; i++) {
            if (out.length() > 0) out.append('.');
            out.append(labels[i]);
        }
        return out.toString();
    }

    /** What a site that has blocked the connection is said to have done. */
    static final String BLOCKED = "the site has blocked this connection (Cloudflare: \u201cSorry, you have been blocked\u201d) "
            + "\u2014 asking again now only makes it last longer; wait some hours, and go slower";

    private static final String SCROLL = "try{if(document.body)window.scrollTo(0,document.body.scrollHeight);}catch(e){}";

    /** How many times a list's "show more" is pressed, at most; and for how long. */
    private static final int PRESS_MAX = 300;
    private static final long PRESS_MAX_MS = 15 * 60000;

    /* A list's "show more" (더보기, 이전 회차 더 보기, 펼치기, Show more, Load more…),
     * pressed: one that is on show and opens out this page -- a button, or a link
     * to nowhere but the page's script -- never a link to another page (those are
     * the list's pages, read on their own). Answers "pressed" or "none". */
    private static final String SHOW_MORE = "(function(){try{"
            + "var MORE=/^\\s*[+▼▽∨⌄]?\\s*((이전|다음)\\s*)?((회차|목록|화|에피소드)\\s*)?(더\\s*보기|펼치기|펼쳐\\s*보기|전체\\s*보기|모두\\s*보기|불러오기|더\\s*불러오기)"
            + "|^\\s*(show|load|view|see|read)\\s+(more|all|older)\\b|^\\s*more(\\s+(chapters|episodes))?\\s*[▼▽+…]*\\s*$|^\\s*older\\s+(chapters|episodes)|^\\s*expand\\b/i;"
            + "var CH=/\\d+\\s*(화|회|장)|chapter\\s*\\d|episode\\s*\\d|第/i,u=location.origin+location.pathname.replace(/\\/+$/,'')+'/';"
            /* In the page's own order: the chapter links met so far counted, so the one
             * pressed is the one that follows the most of them -- the list's own, not a
             * "more" in the menu above it. One with no chapters before it is not pressed. */
            + "var c=document.querySelectorAll('a,button,[role=\"button\"],[onclick],input[type=\"button\"],[class*=\"more\" i],[id*=\"more\" i]'),k=0,best=null,bk=0;"
            + "for(var i=0;i<c.length;i++){var e=c[i];"
            + "if(e.tagName==='A'&&e.href&&((e.href.indexOf(u)===0)||CH.test(e.textContent||''))){k++;}"
            + "if(e.disabled||e.querySelectorAll('a,button').length>2)continue;"
            + "var t=(e.value||e.textContent||'').replace(/\\s+/g,' ').trim();if(!t||t.length>30||!MORE.test(t))continue;"
            + "var a=e.closest('a[href]');if(a){var h=a.getAttribute('href')||'';if(h&&!/^\\s*(#|javascript:)/i.test(h)){"
            + "var v=new URL(a.href,location.href);if(v.origin+v.pathname+v.search!==location.origin+location.pathname+location.search)continue;}}"
            + "var r=e.getBoundingClientRect(),st=getComputedStyle(e);if(!r.width||!r.height||st.visibility==='hidden'||st.display==='none')continue;"
            + "if(k>bk){best=e;bk=k;}}"
            + "if(!best)return 'none';"
            + "try{best.scrollIntoView({block:'center'});}catch(x){}best.click();return 'pressed';"
            + "}catch(e){return 'none';}})()";
    /* The page's open shadow sections, put into it where they are shown, before
     * it is copied: a reader built of web components draws its chapter in one,
     * and the page's own HTML holds only the empty host. Each host's own
     * children go where its slots were (by name, the rest to the unnamed one).
     * Closed ones are not reachable, and are left. */
    /** To the end of a chapter: the page, and the box its story scrolls in, if it has its own. */
    /* Picture book: the episode walked through as a reader scrolls it -- each picture of
     * it that has not yet said where it comes from brought into view in turn, until it
     * does (a site that puts its pictures' addresses in only as they near the screen does
     * so now). A picture already saying so is passed over, and none is waited on to finish
     * loading: they are fetched afterwards, and only their addresses are needed -- waiting
     * on every one was most of a minute an episode. Then the end of the episode looked at,
     * for more of it put in late, and each stamped with where it came from and its size,
     * if known, in order (data-g-pb, data-g-src, data-g-w, data-g-h).
     * The episode is the box holding most of the page's pictures; only its pictures are
     * walked, never past its last -- a reader that puts the next episode under this one
     * at the end (endless scrolling) adds that elsewhere, or moves the address on, and
     * either way it is not taken. A logo or an icon is too small to count. */
    static final String PB_WALK = "(function(){try{"
            + "if(window.__gPB)return;"
            + "var P=window.__gPB={state:'walking',taken:0,started:Date.now()};"
            + "var start=location.href;"
            + "try{document.documentElement.style.setProperty('scroll-behavior','auto','important');}catch(x){}"
            + "var LAZY=['data-src','data-original','data-lazy-src','data-url','data-echo','data-lazy','data-original-src','data-img','data-srcset'];"
            + "var lazy=function(i){for(var k=0;k<LAZY.length;k++){var v=i.getAttribute(LAZY[k]);if(v&&!/^data:/.test(v))return v.split(',')[0].trim().split(/\\s+/)[0];}return '';};"
            + "var wide=function(i){var r=i.getBoundingClientRect();return r.width>=150||i.naturalWidth>=200||(lazy(i)&&r.width>=60);};"
            + "var visible=function(i){var s=getComputedStyle(i);return s.display!=='none'&&s.visibility!=='hidden';};"
            + "var pics=function(root){return [].slice.call((root||document).querySelectorAll('img')).filter(function(i){return visible(i)&&wide(i);});};"
            + "var all=pics();"
            + "if(!all.length){P.state='none';return;}"
            + "var counts=new Map();"
            + "all.forEach(function(i){for(var e=i.parentElement;e&&e!==document.body&&e!==document.documentElement;e=e.parentElement)counts.set(e,(counts.get(e)||0)+1);});"
            + "var box=null,least=1e9;"
            + "counts.forEach(function(c,e){if(c>=Math.max(1,Math.ceil(all.length*0.8))&&(c<least||(c===least&&box&&box.contains(e)))){least=c;box=e;}});"
            + "if(!box)box=document.body;"
            + "var known=pics(box);"
            + "var loaded=function(i){return i.complete&&i.naturalWidth>=40&&!/^data:/.test(i.currentSrc||i.src||'');};"
            + "/* A stand-in shared by the pictures not yet shown, or named as one: not a picture's address. */"
            + "var STAND=/(?:^|[\\/_.-])(?:loading|loader|lazy|blank|placeholder|spacer|transparent|pixel|grey|gray)[^\\/]*\\.(?:gif|png|svg|webp)(?:[?#]|$)/i;"
            + "var shared={};"
            + "var tally=function(){shared={};known.forEach(function(i){var s=i.getAttribute('src')||'';if(s)shared[s]=(shared[s]||0)+1;});};"
            + "/* Where a picture comes from, once the page has said: its loader's own attribute, or an address"
            + "   of its own. Only that is needed -- the pictures are fetched afterwards -- so a picture is not"
            + "   waited on to finish loading here. */"
            + "var urlOf=function(i){var z=lazy(i);if(z)return z;var s=i.currentSrc||i.getAttribute('src')||'';var a=i.getAttribute('src')||'';"
            + " if(!s||/^data:/.test(s)||STAND.test(s)||(a&&shared[a]>1))return '';return s;};"
            + "var at=0,since=0,forced=false,probes=0,probing=0;"
            + "var stamp=function(upTo){var l=upTo==null?known:known.slice(0,upTo);for(var k=0;k<l.length;k++){var i=l[k];i.setAttribute('data-g-pb',String(k));i.setAttribute('data-g-src',urlOf(i)||lazy(i)||i.getAttribute('src')||'');i.setAttribute('data-g-w',String(loaded(i)?i.naturalWidth:0));i.setAttribute('data-g-h',String(loaded(i)?i.naturalHeight:0));}P.taken=l.length;};"
            + "P.stamp=stamp;"
            + "var rescan=function(){var now=pics(box);if(now.length>known.length&&(!known.length||now.indexOf(known[known.length-1])>=0)){known=now;tally();return true;}return false;};"
            + "tally();"
            + "var step=function(){"
            + " try{"
            + "  if(P.state!=='walking')return;"
            + "  if(location.href!==start){stamp(Math.min(at,known.length));P.state='done';P.why='moved on';return;}"
            + "  if(Date.now()-P.started>220000||known.length>800){stamp();P.state='done';P.why='long';return;}"
            + "  /* Looking at the end of the episode: anything more of it put in meanwhile is walked too. */"
            + "  if(probing){if(Date.now()-probing<700+Math.random()*400){setTimeout(step,150);return;}probing=0;"
            + "   if(rescan()){setTimeout(step,120);return;}stamp();P.state='done';return;}"
            + "  if(!since){"
            + "   rescan();"
            + "   /* Pictures already showing where they come from are passed over: only one that has not is"
            + "      scrolled to, as a reader's scrolling would bring it in. */"
            + "   while(at<known.length&&urlOf(known[at]))at++;"
            + "   P.at=at;P.n=known.length;"
            + "   if(at>=known.length){"
            + "    if(probes++>=4){stamp();P.state='done';return;}"
            + "    known[known.length-1].scrollIntoView({block:'end',inline:'nearest'});probing=Date.now();setTimeout(step,150);return;}"
            + "   since=Date.now();forced=false;known[at].scrollIntoView({block:'center',inline:'nearest'});"
            + "  }"
            + "  var i=known[at];"
            + "  if(urlOf(i)||Date.now()-since>5000){at++;since=0;setTimeout(step,150+Math.random()*150);return;}"
            + "  if(!forced&&Date.now()-since>2500){var u=lazy(i);if(u&&(i.getAttribute('src')||'')!==u){i.setAttribute('src',u);}forced=true;}"
            + "  setTimeout(step,100);"
            + " }catch(e){try{stamp();}catch(x){}P.state='done';P.why=String(e);}"
            + "};"
            + "setTimeout(step,50);"
            + "}catch(e){window.__gPB={state:'none',why:String(e)};}})();";
    /** A picture book's page: its pictures counted ("12#"), then its shape as ever. */
    static final String PB_SHAPE = "(function(){var n=0;try{var I=document.images;"
            + "for(var i=0;i<I.length&&i<400&&n<99;i++){var m=I[i];if(m.naturalWidth>=200||m.getBoundingClientRect().width>=150)n++;}}catch(e){}"
            + "return n+'#'+" + WebBridge.SHAPE + ";})()";
    /** How long a picture book's episode is walked through at most, and how often it is looked at. */
    static final long PB_MAX_MS = 240_000;
    static final long PB_POLL_MS = 250;
    static final String PB_STATE = "(function(){try{return window.__gPB?String(__gPB.state):'none';}catch(e){return 'none';}})()";
    static final String PB_STAMP = "(function(){try{if(window.__gPB&&__gPB.state==='walking'&&__gPB.stamp){__gPB.stamp();__gPB.state='done';}}catch(e){}})()";

    static final String STORY_END = "(function(){try{var se=document.scrollingElement||document.documentElement;"
            + "window.scrollTo(0,se.scrollHeight);"
            + "var all=document.querySelectorAll('div,main,article,section');"
            + "for(var i=0;i<all.length&&i<4000;i++){var e=all[i];if(e.scrollHeight>e.clientHeight+200&&e.clientHeight>200){"
            + "var o=getComputedStyle(e).overflowY;if(o==='auto'||o==='scroll')e.scrollTop=e.scrollHeight;}}}catch(x){}})();";

    /** The probe of a contents page's clickable rows (assets www/js/probe.js), read once. */
    private static volatile String probeSource;
    /** How often a page's own controls are pressed or looked at again (renderStep), and for how long at most. */
    private static final long STEP_POLL_MS = 300;
    private static final long STEP_MAX_MS = 45000;
    private static final long PROBE_POLL_MS = 150;
    private static final long PROBE_MAX_MS = 35000;
    private static final String PROBE_STATE = "(function(){return window.__gProbe?window.__gProbe.state:'none';})()";
    private static final String PROBE_STOP = "(function(){if(window.__gProbe)window.__gProbe.stop=true;return 1;})()";

    private String probeScript() {
        if (probeSource != null) return probeSource.isEmpty() ? null : probeSource;
        try (InputStream in = activity.getAssets().open("www/js/probe.js")) {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
            probeSource = out.toString("UTF-8");
        } catch (IOException e) {
            Log.w(TAG, "No probe of clickable rows in this build", e);
            probeSource = "";
        }
        return probeSource.isEmpty() ? null : probeSource;
    }

    static final String FLATTEN = "(function(){try{var put=function(root){var all=root.querySelectorAll('*');"
            + "for(var i=0;i<all.length&&i<20000;i++){var e=all[i],r=e.shadowRoot;if(!r)continue;put(r);"
            + "var c=document.createElement('div');c.setAttribute('data-shadow','');c.innerHTML=r.innerHTML;"
            + "var light=Array.prototype.slice.call(e.childNodes),slots=c.querySelectorAll('slot');"
            + "for(var j=0;j<slots.length;j++){var sl=slots[j],nm=sl.getAttribute('name')||'';"
            + "var mine=light.filter(function(n){var a=n.nodeType===1?n.getAttribute('slot')||'':'';return a===nm;});"
            + "if(!mine.length){var f=document.createDocumentFragment();while(sl.firstChild)f.appendChild(sl.firstChild);sl.replaceWith(f);continue;}"
            + "mine.forEach(function(n){light.splice(light.indexOf(n),1);});sl.replaceWith.apply(sl,mine);}"
            + "e.replaceChildren(c);}};put(document);}catch(x){}})();";

    private static final String SHAPE = "(function(){try{var b=document.body;"
            + "var t=document.title||'';"
            + "var r=(window.performance&&performance.getEntriesByType)?performance.getEntriesByType('resource').length:0;"
            /* Looked at often, so worked out again only when the page has changed since (a
             * MutationObserver says so), or a second has passed: otherwise what it was last
             * time. Looking is in the phone, at the page already there: it asks the site
             * for nothing, however often. */
            + "if(window.MutationObserver&&!window.__gObs){try{window.__gObs=new MutationObserver(function(){window.__gDirty=1;});"
            + "window.__gObs.observe(document.documentElement,{childList:true,subtree:true,characterData:true,attributes:true});}catch(e){}}"
            + "var now=Date.now(),C=window.__gS;"
            + "if(C&&window.__gObs&&!window.__gDirty&&now-window.__gAt<1000)"
            + "return (window.__grimoirePending||0)+'|'+C[0]+'|'+C[1]+'|'+C[2]+'|'+r+'|'+C[3]+'|'+C[4]+'|'+C[5]+'|'+C[6]+'|'+t;"
            + "window.__gDirty=0;window.__gAt=now;"
            // Links that look like chapters: under this page's address, or
            // named as one ("14화", "Chapter 3", "第三章").
            + "var u=location.origin+location.pathname.replace(/\\/+$/,'')+'/',k=0,L=document.links;"
            + "for(var i=0;i<L.length&&k<9;i++){var h=L[i].href||'',x=L[i].textContent||'';"
            + "if(h.indexOf(u)===0||/\\d+\\s*(화|회|장)|chapter\\s*\\d|第/i.test(x))k++;}"
            // The text a reader would read: the page's scripts and styles are not it.
            + "var n=b?b.textContent.length:0,S=b?b.querySelectorAll('script,style'):[];"
            + "for(var j=0;j<S.length;j++)n-=S[j].textContent.length;"
            /* A bot check at work: a page that is nothing but the check -- its
             * title or Cloudflare's own markup says so, and there is next to
             * nothing else on it. Never by words in the page (a hidden "please
             * wait" made every page of a site look like a check), nor by a
             * check widget tucked into a whole page's sign-in form. */
            + "var sign=/just a moment|checking your browser|잠시만 기다|請稍候|请稍候|attention required/i.test(t)"
            + "||!!window._cf_chl_opt||!!document.querySelector('#challenge-form,#challenge-running,#cf-challenge-running,"
            + ".cf-browser-verification,#cf-please-wait,#turnstile-wrapper');"
            + "var c=sign&&n<1500&&L.length<10;"
            // Blocked outright -- Cloudflare's "Sorry, you have been blocked":
            // not a check, and nothing to wait for.
            + "var blk=n<6000&&/you have been blocked|you are unable to access|access denied|error 1020/i.test(b?b.textContent.slice(0,3000):'');"
            // A loading message or spinner on show -- a site that waits a
            // moment before it puts the chapter up shows one meanwhile.
            // Shown only: a hidden one is a site at rest.
            // Only what says so: a spinner or progress bar, or a short "wait"
            // message -- not a picture's lazy-loading placeholder.
            + "var w=0,B=document.querySelectorAll('[aria-busy=\"true\"],[role=\"progressbar\"],[class*=\"loading\"],[class*=\"spinner\"],[class*=\"loader\"],[id*=\"loading\"],[id*=\"loader\"]');"
            + "for(var q=0;q<B.length&&q<40;q++){var e=B[q];if(e.tagName==='IMG'||e.querySelector('img'))continue;"
            + "var tx=(e.textContent||'').trim(),cl=String(e.className&&e.className.baseVal!==undefined?e.className.baseVal:e.className);"
            + "var sp=/spinner|progress/i.test(cl+' '+(e.getAttribute('role')||''))||e.getAttribute('aria-busy')==='true';"
            + "var say=tx.length>0&&tx.length<120&&/잠시만|기다려|로딩|불러오는|loading|please wait/i.test(tx);"
            + "if(!sp&&!say)continue;var st=getComputedStyle(e);"
            + "if(st.display!=='none'&&st.visibility!=='hidden'&&st.opacity!=='0'&&e.getClientRects().length){w=1;break;}}"
            /* The story itself: the most text in one block -- its lines, as <p>s or <br>s or
             * <div>s, counted together -- leaving out links, menus and list items. The whole
             * page's text is no measure: on a site whose menus and comment box come to a few
             * thousand characters, the page was "there" before its chapter had arrived. */
            /* And its lines, so a short chapter -- a few hundred characters over many lines --
             * is known as one too. A comment section is no story, however long. */
            + "var s=0,sl=0;try{var M=new Map(),N=new Map(),X=new Map(),W=document.createTreeWalker(b,4),nd,cnt=0,"
            + "IN=/^(P|SPAN|B|I|EM|STRONG|FONT|U|S|SMALL|BIG|SUB|SUP|MARK|RUBY|RT|BR|CENTER)$/,"
            + "NO=/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|A|BUTTON|SELECT|OPTION|LI|NAV|HEADER|FOOTER|ASIDE|TEXTAREA|LABEL)$/,"
            + "CM=/comment|reply|\uB313\uAE00|disqus|cmt/i,"
            + "SS=/(^|\\.)storyseedling\\.com$/i.test(location.hostname),nb=0,"
            + "NT=/^[^A-Za-z0-9]{0,4}(?:author|translator|editor|tl)(?:['\u2019]?s)?\\s*(?:thoughts?|notes?|words?)\\b/i,"
            + "ex=function(e){if(X.has(e))return X.get(e);var r=false,a=e;"
            + "for(var d=0;a&&a!==b&&d<6;d++,a=a.parentElement){var cn=a.className;"
            + "if(CM.test(String(a.id||'')+' '+String(cn&&cn.baseVal!==undefined?cn.baseVal:cn||''))){r=true;break;}"
            /* A list of choices (role="listbox") is no story either: ArchiveDB's contents,
             * five hundred rows of "12화", came to more than a short chapter. */
            + "if(a.getAttribute&&a.getAttribute('role')==='listbox'){r=true;break;}"
            /* storyseedling only: its "Author's Thoughts" box, short, is up at once and the
             * chapter some seconds after (17 s, filmed) -- the box was taken for the chapter.
             * Not counted as story there; no other site's measure changes. */
            + "if(SS){var at=a.textContent||'';if(at.length<1200&&NT.test(at.trim().slice(0,60))){r=true;nb=1;break;}}}"
            + "X.set(e,r);return r;},"
            + "add=function(e,l){var v=(M.get(e)||0)+l,c=(N.get(e)||0)+1;M.set(e,v);N.set(e,c);if(v>s){s=v;sl=c;window.__gStory=e;}};"
            /* A line on its own saying the chapter is on its way -- "Verifying access…",
             * "Loading chapter…" -- shown where the story will be: waited out, as a
             * spinner is, not taken for a page that is there. */
            + "var WAIT=/^(loading( the)?( chapter| content| story)?|preparing( the)?( chapter| content)?|fetching( the)?( chapter| content)?|불러오는 ?중|로딩 ?중|加载中|載入中|正在加载)\\s*(…|\\.{2,})?$/i;"
            /* An access check's line -- "Verifying access…" -- is the site deciding
             * whether to show the chapter at all: whatever else on the page looks like
             * a story (a settings panel, the author's note) is not it yet. */
            + "var ACC=/^(verifying( your)? access|checking( your)? access|verifying|authenticating|decrypting( the)?( chapter| content)?|unlocking( the)? chapter)\\s*(…|\\.{2,})?$/i;"
            /* And inside the page's open shadow sections, where a reader built of web
             * components draws its chapter: shown on screen, but out of the page's own
             * tree -- walked too, or a chapter there never counts as come. */
            /* Only when the page's own tree holds no story yet (on a page of adverts,
             * looking through every element ten times a second is a cost), and only
             * every second or so. */
            + "var R=[b].concat(window.__gRoots||[]),wt=0,wa=0;"
            + "for(var ri=0;ri<R.length&&ri<50;ri++){"
            + "W=document.createTreeWalker(R[ri],4);"
            + "while((nd=W.nextNode())&&cnt<30000){cnt++;var l=nd.nodeValue.trim().length;if(!l)continue;"
            + "if(l<40&&(!wt||!wa)){var wv=nd.nodeValue.trim(),wk=ACC.test(wv)?2:WAIT.test(wv)?1:0;"
            + "if(wk&&(wk===2?!wa:!wt)){var wp=nd.parentElement;if(wp&&wp.getClientRects().length){var ws=getComputedStyle(wp);if(ws.visibility!=='hidden'&&ws.opacity!=='0'){if(wk===2)wa=1;else wt=1;}}}}"
            + "var p=nd.parentElement,no=false;while(p&&p!==b){if(NO.test(p.tagName)){no=true;break;}"
            + "if(!IN.test(p.tagName))break;p=p.parentElement;}if(no||!p||ex(p))continue;"
            + "add(p,l);var g=p.parentElement;if(g&&p!==b&&p.tagName==='DIV')add(g,l);}"
            // The shadow sections found are kept, and walked every time; looked for again each second or so.
            + "if(ri===0&&s<400&&(!window.__gSR||Date.now()-window.__gSR>900)){window.__gSR=Date.now();var F=[b];"
            + "for(var r0=0;r0<F.length&&r0<50;r0++){var H=F[r0].querySelectorAll('*');for(var hi=0;hi<H.length&&hi<8000;hi++){if(H[hi].shadowRoot)F.push(H[hi].shadowRoot);}}"
            + "window.__gRoots=F.slice(1);R=F;}"
            + "}}catch(e){}"
            /* A "Loading…" line holds only while the story is not there yet: one in an
             * advert or a comment box beside a chapter that has come holds nothing.
             * An access check's line (2) holds while no full chapter is there: what
             * looks like a short one beside it is not counted as the chapter. */
            + "if(wa&&s<1500)w=2;else if(wt&&s<1500)w=1;"
            // storyseedling: its note on show and next to no story yet (3) -- the chapter still to come.
            + "if(!w&&nb&&s<400)w=3;"
            + "window.__gS=[n,L.length,(blk?'blocked':c?'checking':''),k,w,s,sl];"
            + "return (window.__grimoirePending||0)+'|'+n+'|'+L.length+'|'+(blk?'blocked':c?'checking':'')+'|'+r+'|'+k+'|'+w+'|'+s+'|'+sl+'|'+t;"
            + "}catch(e){return '0|0|0||0|0|0|0|0|';}})()";

    /** The page has read what was fetched; the file can go. */
    @JavascriptInterface
    public void release(String id) {
        if (id == null) return;
        //noinspection ResultOfMethodCallIgnored
        new File(dir(), id.replaceAll("[^A-Za-z0-9_-]", "_")).delete();
    }

    private JSONObject download(String address, File target) throws IOException, JSONException {
        return download(address, target, null);
    }

    /** As above, saying which page it was asked from (a picture's page): as the browser would. */
    private JSONObject download(String address, File target, String referer) throws IOException, JSONException {
        return download(address, target, referer, null);
    }

    /** As above, and with a form posted (null: none) -- see fetchForm. */
    private JSONObject download(String address, File target, String referer, String form) throws IOException, JSONException {
        URL url = new URL(address);
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            String scheme = url.getProtocol().toLowerCase(Locale.ROOT);
            if (!scheme.equals("http") && !scheme.equals("https")) {
                throw new IOException("only web addresses can be downloaded");
            }
            HttpURLConnection connection = (HttpURLConnection) url.openConnection();
            try {
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(CONNECT_MS);
                connection.setReadTimeout(READ_MS);
                connection.setRequestProperty("User-Agent", userAgent);
                connection.setRequestProperty("Accept",
                        "text/html,application/xhtml+xml,application/xml;q=0.9,image/*,*/*;q=0.8");
                connection.setRequestProperty("Accept-Language",
                        Locale.getDefault().toLanguageTag() + ",en;q=0.8");
                // Fresh every time, as a refresh is: a refusal or an error
                // page kept by a cache along the way would only be served
                // again when the page is asked for again.
                connection.setUseCaches(false);
                connection.setRequestProperty("Cache-Control", "no-cache");
                connection.setRequestProperty("Pragma", "no-cache");
                /* A picture of a picture book, from the page it is on: the browser
                 * says so of every picture it loads, and a site's picture server
                 * that will not hand its pictures to anyone else checks. */
                if (referer != null && !referer.isEmpty()) connection.setRequestProperty("Referer", referer);
                addCookies(connection, url);
                if (form != null) {
                    // As the page's own script posts it: a form, from the page, wanting part of a page back.
                    byte[] body = form.getBytes(StandardCharsets.UTF_8);
                    connection.setRequestMethod("POST");
                    connection.setDoOutput(true);
                    connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
                    connection.setRequestProperty("X-Requested-With", "XMLHttpRequest");
                    connection.setRequestProperty("Accept", "*/*");
                    connection.setRequestProperty("Origin", url.getProtocol() + "://" + url.getHost());
                    connection.setFixedLengthStreamingMode(body.length);
                    try (OutputStream out = connection.getOutputStream()) {
                        out.write(body);
                    }
                    // A redirect after it is asked for, not posted again.
                    form = null;
                }

                int status = connection.getResponseCode();
                keepCookies(connection, url);

                // Followed by hand: Android's own following stops at a change
                // between http and https, which is most redirects there are.
                if (status >= 300 && status < 400) {
                    String location = connection.getHeaderField("Location");
                    if (location == null) throw new IOException("the site redirected to nowhere");
                    url = new URL(url, location);
                    continue;
                }
                if (status >= 400) throw new IOException(refusal(status, connection));

                long length = connection.getContentLengthLong();
                if (length > MAX_BYTES) throw new IOException("that file is too large to be a page");
                long total = 0;
                try (InputStream in = connection.getInputStream();
                     OutputStream out = new FileOutputStream(target)) {
                    byte[] buffer = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buffer)) != -1) {
                        total += n;
                        if (total > MAX_BYTES) throw new IOException("that file is too large to be a page");
                        out.write(buffer, 0, n);
                    }
                }

                JSONObject result = new JSONObject();
                result.put("url", url.toString());
                result.put("status", status);
                String type = connection.getContentType();
                result.put("type", type == null ? "" : type);
                result.put("bytes", total);
                return result;
            } finally {
                connection.disconnect();
            }
        }
        throw new IOException("the site redirected too many times");
    }

    /** Whether the page sent with a refusal is Cloudflare's "you have been blocked". */
    private static boolean blockedPage(HttpURLConnection connection) {
        try (InputStream in = connection.getErrorStream()) {
            if (in == null) return false;
            byte[] head = new byte[8192];
            int got = 0;
            for (int n; got < head.length && (n = in.read(head, got, head.length - got)) > 0; ) got += n;
            String text = new String(head, 0, got, StandardCharsets.UTF_8).toLowerCase(Locale.ROOT);
            return text.contains("you have been blocked") || text.contains("error 1020")
                    || text.contains("you are unable to access");
        } catch (Exception e) {
            return false;
        }
    }

    /** Why a site said no, in words that say what to do about it. */
    private static String refusal(int status, HttpURLConnection connection) {
        String server = String.valueOf(connection.getHeaderField("Server")).toLowerCase(Locale.ROOT);
        boolean guarded = connection.getHeaderField("cf-mitigated") != null
                || (server.contains("cloudflare") && (status == 403 || status == 503));
        if (guarded) {
            // Blocked outright, or a check: the page it sent says which.
            if (blockedPage(connection)) return BLOCKED;
            return "the site only lets a browser in (it is behind a bot check), so it refused the download";
        }
        if (status == 404) return "that page does not exist (404)";
        if (status == 401 || status == 403) return "the site refused (" + status + ") -- it may need you to be signed in";
        if (status == 429) return tooMany(connection.getHeaderField("Retry-After"));
        return "the site answered " + status;
    }

    /** "Too many requests", with the wait the site asked for when it said one in seconds. */
    static String tooMany(String retryAfter) {
        long seconds = -1;
        try {
            if (retryAfter != null) seconds = Long.parseLong(retryAfter.trim());
        } catch (NumberFormatException ignored) {
            // A date, or nothing usable: the download's own wait stands.
        }
        return "the site turned the request away (429, too many requests"
                + (seconds > 0 ? "; it asks for a wait of " + seconds + " s" : "") + ")";
    }

    private void addCookies(HttpURLConnection connection, URL url) {
        try {
            Map<String, List<String>> headers = cookies.get(url.toURI(), new java.util.HashMap<>());
            List<String> sent = headers.get("Cookie");
            if (sent != null && !sent.isEmpty()) {
                connection.setRequestProperty("Cookie", android.text.TextUtils.join("; ", sent));
            }
        } catch (Exception ignored) {
            // A cookie that will not go is a page that may still come.
        }
    }

    private void keepCookies(HttpURLConnection connection, URL url) {
        try {
            URI uri = url.toURI();
            Map<String, List<String>> headers = connection.getHeaderFields();
            for (Map.Entry<String, List<String>> header : headers.entrySet()) {
                if (header.getKey() == null || !header.getKey().equalsIgnoreCase("Set-Cookie")) continue;
                for (String value : header.getValue()) {
                    for (HttpCookie cookie : HttpCookie.parse(value)) cookies.getCookieStore().add(uri, cookie);
                }
            }
        } catch (Exception ignored) {
            // Kept where it can be; a site that sets a strange one still answers.
        }
    }

    private void settle(String id, boolean ok, String payload) {
        // Quoted, so it crosses as text and is parsed once on the other side.
        final String js = "window.Grimoire && window.Grimoire.settleWeb && window.Grimoire.settleWeb("
                + JSONObject.quote(id) + "," + ok + "," + JSONObject.quote(payload) + ")";
        activity.runOnUiThread(() -> {
            if (webView != null) webView.evaluateJavascript(js, null);
        });
    }

    private static String describe(Exception e) {
        if (e instanceof java.net.UnknownHostException) return "that address could not be found -- is the phone online?";
        if (e instanceof java.net.SocketTimeoutException) return "the site took too long to answer";
        if (e instanceof javax.net.ssl.SSLException) return "the site's secure connection could not be checked";
        if (e instanceof java.net.MalformedURLException) return "that is not a web address";
        String message = e.getMessage();
        return message == null ? e.getClass().getSimpleName() : message;
    }
}
