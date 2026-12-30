#!/usr/bin/env node
// IISM Gulmarg booker: watches every allowed batch's "Available Seats" and, the moment one
// shows a seat, books it with headless Chromium running the user's own autofill userscript.
// Pushes the result (with a screenshot) to ntfy.
//
//   node booker.mjs              run forever (the container's process)
//   node booker.mjs --check      one seat check, print it, exit (no booking, no push)
//   node booker.mjs --test-notify
//
// Detection is plain HTTP with a DUMMY mobile number. The form keeps all its state in the
// page (no cookies, no session), so after one course -> level walk the saved page can ask
// for every batch's seats at once, in parallel: a full check is one round trip.
// Booking uses the user's real number in a fresh browser tab per (course, batch) with
// seats, so the site's own JavaScript and validators run exactly as in a real browser.
// It stops for good after the first submit that the site accepts, or that gets no answer and so
// may have gone through (data/booked.json).

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

try {
  setDefaultAutoSelectFamilyAttemptTimeout(2000);
} catch {}

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.CONFIG_PATH || join(HERE, 'config.json');
const DATA = process.env.DATA_DIR || join(HERE, 'data');
const ENV_FILE = process.env.ENV_FILE || join(HERE, '.env');
try {
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
} catch {}
mkdirSync(join(DATA, 'shots'), { recursive: true });

const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
const NTFY = { server: (process.env.NTFY_SERVER || cfg.notify.server).replace(/\/$/, ''), topic: process.env.NTFY_TOPIC };
const MOBILE = process.env.IISM_MOBILE;
const FORM = cfg.site.formUrl;
const DUMMY_URL = `${FORM}?mobile=${cfg.site.dummyMobile}`;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const TARGETS = cfg.targets.map((t) => ({ ...t, courseRe: new RegExp(t.course, 'i'), levelRe: new RegExp(t.level, 'i') }));

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f, d) => {
  try {
    return JSON.parse(readFileSync(join(DATA, f), 'utf8'));
  } catch {
    return d;
  }
};
const writeJson = (f, v) => writeFileSync(join(DATA, f), JSON.stringify(v, null, 2));

// --- ntfy -----------------------------------------------------------------------
// Everything goes in the query string (UTF-8 safe); a screenshot goes as the body.
async function push({ title, message, priority = 'high', tags = 'skier', click, file, filename }) {
  if (!NTFY.topic) return log('PUSH (no NTFY_TOPIC):', title, '|', message);
  const q = new URLSearchParams({ title, priority, tags });
  if (click) q.set('click', click);
  if (file) q.set('message', message.slice(0, 3500)), q.set('filename', filename || 'page.png');
  const res = await fetch(`${NTFY.server}/${NTFY.topic}?${q}`, { method: file ? 'PUT' : 'POST', body: file || message.slice(0, 3800) });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
}
const pushSafe = (p) => push(p).catch((e) => log('push failed:', e.message));

// --- detection: HTTP with the dummy number -----------------------------------------------
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
const norm = (s) => decode(String(s)).replace(/\s+/g, ' ').trim();
function options(html, name) {
  const m = new RegExp(`<select name="${name}"[\\s\\S]*?</select>`).exec(html);
  if (!m) return [];
  return [...m[0].matchAll(/<option[^>]*value="([^"]*)"[^>]*>([^<]*)/g)].filter(([, v]) => v && v !== '0').map(([, value, text]) => ({ value, text: norm(text) }));
}
function fields(html) {
  const f = {};
  for (const tag of html.match(/<input\b[^>]*>/g) || []) {
    if (!/type="hidden"/.test(tag)) continue;
    const name = /name="([^"]+)"/.exec(tag)?.[1];
    if (name) f[name] = decode(/value="([^"]*)"/.exec(tag)?.[1] ?? '');
  }
  for (const [, name, body] of html.matchAll(/<select name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    f[name] = /<option selected="selected" value="([^"]*)"/.exec(body)?.[1] ?? '0';
  }
  return f;
}
const seatsOf = (html) => Number(/name="txtAvailableSeat"[^>]*value="([^"]*)"/.exec(html)?.[1] ?? NaN);

async function http(body) {
  const ac = new AbortController();
  const killer = setTimeout(() => ac.abort(), cfg.watch.timeoutSeconds * 1000);
  try {
    const res = await fetch(DUMMY_URL, {
      method: body ? 'POST' : 'GET',
      headers: { 'User-Agent': UA, ...(body && { 'Content-Type': 'application/x-www-form-urlencoded' }) },
      body: body && new URLSearchParams(body).toString(),
      signal: ac.signal,
    });
    const html = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (!html.includes('ddlCourse')) throw new Error(/viewstate/i.test(html) ? 'viewstate rejected' : 'not the form page');
    return html;
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'timed out' : e.message);
  } finally {
    clearTimeout(killer);
  }
}
const postback = (page, target, value, extra) => http({ ...fields(page), ...extra, __EVENTTARGET: target, __EVENTARGUMENT: '', [target]: value });

// The course -> level walk, once per target, saved for the parallel batch checks.
let saved = null;
const staticAlerts = new Set(); // alert('...') texts that are part of the blank form's own code (e.g. the 1 MB check)
const alertsIn = (html) => [...html.matchAll(/alert\((['"])(.*?)\1\)/g)].map((m) => m[2]); // [{ti, course, level, page, batches}] — targets not listed are left out
let savedAt = 0;
async function build() {
  const base = await http(null);
  for (const t of alertsIn(base)) staticAlerts.add(t);
  const state = options(base, 'ddlState').find((o) => o.text.toUpperCase() === cfg.state.toUpperCase());
  const extra = state ? { ddlState: state.value } : {};
  const out = [];
  const afterCourse = {};
  for (const [ti, t] of TARGETS.entries()) {
    const course = options(base, 'ddlCourse').find((o) => t.courseRe.test(o.text));
    if (!course) continue;
    afterCourse[course.value] ??= await postback(base, 'ddlCourse', course.value, extra);
    const level = options(afterCourse[course.value], 'ddlCourseLevel').find((o) => t.levelRe.test(o.text));
    if (!level) continue;
    const page = await postback(afterCourse[course.value], 'ddlCourseLevel', level.value, { ...extra, ddlCourse: course.value });
    out.push({ ti, course, level, page, extra, batches: options(page, 'ddlScheduleCourse') });
  }
  saved = out;
  savedAt = Date.now();
  return out;
}

// Every batch of every listed target, all at once. Returns [{ti, batch, seats}].
async function check() {
  if (!saved || Date.now() - savedAt > cfg.watch.rebuildMinutes * 60_000) await build();
  const jobs = saved.flatMap((s) => s.batches.map((b) => ({ s, b })));
  const res = await Promise.allSettled(
    jobs.map(({ s, b }) =>
      postback(s.page, 'ddlScheduleCourse', b.value, { ...s.extra, ddlCourse: s.course.value, ddlCourseLevel: s.level.value }).then(seatsOf)
    )
  );
  const failed = res.filter((r) => r.status === 'rejected');
  if (failed.length) saved = null; // a stale page or a hiccup: walk again next time
  if (failed.length === res.length && res.length) throw new Error(failed[0].reason.message);
  return jobs.map(({ s, b }, i) => ({ ti: s.ti, target: TARGETS[s.ti].name, course: s.course.text, batch: b, seats: res[i].status === 'fulfilled' ? res[i].value : null }));
}

// --- booking: headless Chromium + the user's userscript --------------------------
const SCRIPT_PATH = join(DATA, 'autofill.user.js');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function scriptFor(ti, batchText) {
  const src = readFileSync(SCRIPT_PATH, 'utf8');
  const m = /^const PROFILE = (\{.*\});$/m.exec(src);
  if (!m) throw new Error(`${SCRIPT_PATH}: no "const PROFILE = {...};" line`);
  const p = JSON.parse(m[1]);
  const t = TARGETS[ti];
  // This tab goes for exactly this course/level/batch, and keeps submitting it through
  // the site's errors until it is accepted (or the booker closes the tab).
  p.targets = [{ course: t.course, level: t.level }];
  p.course = { ...p.course, schedules: [`^${escapeRe(norm(batchText))}$`], anyBatch: false, state: cfg.state };
  Object.assign(p, { keepTrying: true, autoSubmit: true, waitForOpening: true });
  return src.slice(0, m.index) + `const PROFILE = ${JSON.stringify(p)};` + src.slice(m.index + m[0].length);
}

let browser = null;
// One Submit in flight across ALL tabs: the next tab may submit only after the previous answer
// was loaded and judged, and a success cancels every waiting Submit. Without this, two tabs
// can submit in the same second and both get accepted (two applications).
let submitChain = Promise.resolve();
let lastSubmitAt = 0;
function withSubmitLock(fn) {
  const run = submitChain.then(fn, fn);
  submitChain = run.catch(() => {});
  return run;
}
let browserIdleSince = Date.now();
const attempts = new Map(); // `${ti}|${batch.value}` -> attempt
let booked = readJson('booked.json', null);

async function getBrowser() {
  if (browser?.isConnected()) return browser;
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
  log('browser started');
  return browser;
}

// The site's answer to a Submit: moved on (redirect / any page that isn't the form or an error)
// = accepted; the form again = rejected (with its message); an error page = the site refused it,
// keep trying. A gateway that gave up on the server = no answer: it may have gone through.
// Does the site's message mean the application went in? Words that also turn up in refusals
// ("Seats are already full, thank you") count only when the message does not say the seats are gone.
const NEGATED = /\bunsuccess\w*|\b(not|never)\s+((yet|been|be)\s+)*(success\w*|submitted|registered|confirmed)(\s+success\w*)?/gi;
const STRONG = /success|submitted|registered|confirmed|\bapplication (no\b(?! longer)|number|id\b)|\breference (no\b|number)/i;
const WEAK = /thank|payment|pay now|already/i;
const NO_SEATS = /\b(seats?|batch|course|schedule|quota)\s+((is|are|was|were|has|have|been|now|all|already|currently)\s+)*(full|filled|closed|over|sold out|unavailable|not available)\b|\balready\s+(been\s+)?(full|filled|closed|over|taken|sold|reserved|allotted)\b|\bseats?\s+((is|are|has|have|been)\s+)*already\s+(been\s+)?booked\b|\b(no|0|zero)\s+(more\s+)?seats?\b/i;
const saysAccepted = (said) => {
  const t = said.replace(NEGATED, ' ');
  return STRONG.test(t) || (WEAK.test(t) && !NO_SEATS.test(t));
};
const NO_GATEWAY_ANSWER = /Bad Gateway|Gateway Time-?out/i;
// route.fetch errors from before the request left this machine: nothing was submitted.
const NEVER_SENT = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|connect ETIMEDOUT|before secure TLS connection/i;
function verdict(status, location, html) {
  if (status >= 300 && status < 400) {
    return /admission_form\.aspx/i.test(location) ? { outcome: 'rejected', why: `redirected back to the form` } : { outcome: 'accepted', why: `the site moved on to ${location}` };
  }
  const said = [
    ...alertsIn(html).filter((t) => !staticAlerts.has(t)),
    /<span id="lblMsg"[^>]*>([\s\S]*?)<\/span>/.exec(html)?.[1],
    /<span id="lblCheckError"[^>]*>([\s\S]*?)<\/span>/.exec(html)?.[1],
  ].map((x) => norm(String(x || '').replace(/<[^>]+>/g, ' '))).filter(Boolean).join(' · ');
  // The form itself carries a hidden __VIEWSTATE, so check "is it the form" before "is it an error page".
  if (status < 400 && html.includes('txtName')) return saysAccepted(said) ? { outcome: 'accepted', why: `the site said "${said}"` } : { outcome: 'rejected', why: said ? `rejected: "${said}"` : 'the form came back with no message' };
  const visible = norm(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).slice(0, 3000);
  if (status === 502 || status === 504 || NO_GATEWAY_ANSWER.test(visible)) return { outcome: 'unanswered', why: `the site's gateway gave up waiting (HTTP ${status})` };
  if (status >= 400 || ERROR_PAGE.test(visible)) return { outcome: 'rejected', why: `site error (HTTP ${status}): ${visible.slice(0, 100)}` };
  return { outcome: 'accepted', why: `the site answered with another page (${norm(/<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] || 'no title')})` };
}

const ERROR_PAGE = /HTTP Error 5\d\d|Service Unavailable|Server Error in|Runtime Error|viewstate|Bad Gateway|Gateway Time-?out|Server Too Busy|Internal Server Error|Request Timeout/i;

async function startAttempt(hit) {
  const key = `${hit.ti}|${hit.batch.value}`;
  if (attempts.has(key) || booked || attempts.size >= cfg.book.maxParallel || !MOBILE) return;
  const a = { key, hit, started: Date.now(), zeroStreak: 0, submits: 0, submitting: 0, closed: false };
  attempts.set(key, a);
  log(`BOOKING ${hit.target} | ${hit.batch.text} (${hit.seats} seats)`);
  try {
    const b = await getBrowser();
    a.ctx = await b.newContext({ viewport: { width: 1280, height: 1000 } });
    a.page = await a.ctx.newPage();
    a.page.on('dialog', (d) => d.dismiss().catch(() => {}));
    await a.page.addInitScript(scriptFor(hit.ti, hit.batch.text));
    await a.page.route(/admission_form\.aspx/i, (route) => {
      const req = route.request();
      if (process.env.DEBUG) log(`route ${a.key} ${req.method()} ${(req.postData() || '').length}b submit=${/name="btnSubmit"|(^|&)btnSubmit=/.test(req.postData() || '')}`);
      if (req.method() !== 'POST' || !/name="btnSubmit"|(^|&)btnSubmit=/.test(req.postData() || '')) return route.continue().catch(() => {});
      a.submitting++; // from here on, waiting for the lock included, only the raw answer counts
      return withSubmitLock(async () => {
        if (booked || a.closed || a.closing) {
          if (a.closing) closeAttempt(a, 'the seat is gone');
          return route.abort().catch(() => {});
        }
        // pace: at least minSubmitGapSeconds between any two submits, across all tabs
        const gap = cfg.book.minSubmitGapSeconds * 1000 - (Date.now() - lastSubmitAt);
        if (gap > 0) await sleep(gap);
        if (booked || a.closed || a.closing) return route.abort().catch(() => {});
        lastSubmitAt = Date.now();
        a.sent = true;
        // Send the Submit ourselves (no redirect following) and judge the raw answer before any
        // other tab may submit; then hand the answer to the page as if nothing happened.
        let resp, body;
        try {
          resp = await route.fetch({ maxRedirects: 0, timeout: cfg.book.answerSeconds * 1000 });
          body = await resp.body();
        } catch (e) {
          const why = e.message.split('\n')[0];
          log(`${a.key}: submit request failed: ${why}`);
          await route.abort().catch(() => {});
          if (!NEVER_SENT.test(e.message)) await finish(a, `the site did not answer the Submit (${why})`, FORM, '', true);
          return;
        }
        const v = verdict(resp.status(), resp.headers().location || '', body.toString('utf8'));
        log(`${a.key}: submit answered ${resp.status()}: ${v.why}`);
        await route.fulfill({ response: resp, body }).catch(() => {});
        if (v.outcome === 'rejected') return;
        await a.page.waitForLoadState('load', { timeout: 30_000 }).catch(() => {});
        await sleep(2000);
        const text = await a.page.evaluate(() => document.body?.innerText || '').catch(() => '');
        await finish(a, v.why, a.page.url(), text, v.outcome === 'unanswered');
      }).finally(() => { a.submitting--; });
    });
    a.page.goto(`${FORM}?mobile=${MOBILE}`, { timeout: 120_000 }).catch(() => {});
    a.timer = setInterval(() => watchAttempt(a).catch((e) => log(`attempt ${key}:`, e.message)), 1000);
  } catch (e) {
    log(`could not start attempt ${key}:`, e.message);
    await closeAttempt(a, 'start failed');
  }
}

async function closeAttempt(a, why) {
  if (a.closed) return;
  a.closed = true;
  clearInterval(a.timer);
  attempts.delete(a.key);
  log(`closed ${a.hit.target} | ${a.hit.batch.text}: ${why} (${a.submits} submits)`);
  await a.ctx?.close().catch(() => {});
  if (!attempts.size) browserIdleSince = Date.now();
}

async function watchAttempt(a) {
  if (a.closed || a.busy || a.submitting) return;
  a.busy = true;
  try {
    await judge(a);
  } finally {
    a.busy = false;
  }
}

async function judge(a) {
  if (a.closed) return;
  {
    const url = a.page.url();
    if (url.startsWith('chrome-error://')) {
      // Chrome's own network-error page: no userscript runs there, so reload from here.
      log(`${a.key}: network error page, reloading the form`);
      await a.page.goto(`${FORM}?mobile=${MOBILE}`, { timeout: 120_000 }).catch(() => {});
      return;
    }
    const st = await a.page
      .evaluate(() => {
        const g = (k) => sessionStorage.getItem(`iism-autofill:${k}`);
        return { done: g('done'), last: g('lastResult'), tried: g('tried'), title: document.title, text: (document.body?.innerText || '').slice(0, 3000), onForm: !!document.getElementById('txtName') };
      })
      .catch(() => null); // mid-navigation
    if (!st || a.submitting || booked) return;
    const tried = Object.values(JSON.parse(st.tried || '{}')).reduce((x, y) => x + y, 0);
    if (tried > a.submits) {
      a.submits = tried;
      log(`${a.key}: submit #${tried}${st.last ? ` (last answer: ${JSON.parse(st.last)})` : ''}`);
    }
    const done = st.done && JSON.parse(st.done);
    // Neither the form nor an error page. After a Submit the site moved on (a payment gateway can
    // come faster than this 1 s poll); before any Submit it is no booking (a "closed" page).
    const elsewhere = !st.onForm && /^http/.test(url) && !ERROR_PAGE.test(`${st.title} ${st.text}`) && !/admission_form\.aspx$/i.test(new URL(url).pathname);
    if (elsewhere && a.sent) return finish(a, `the site moved on to ${url}`, url, st.text);
    if (elsewhere) {
      log(`${a.key}: sent to ${url} before any submit, loading the form again`);
      await sleep(5000);
      await a.page.goto(`${FORM}?mobile=${MOBILE}`, { timeout: 120_000 }).catch(() => {});
      return;
    }
    if (done) {
      // The userscript only guesses from the page. Every Submit's raw answer was judged above and
      // none was accepted, so its "done" is wrong: put it back to work.
      log(`${a.key}: the userscript stopped (${done}), but no submit was accepted: starting it again`);
      await a.page.evaluate(() => ['done', 'awaiting'].forEach((k) => sessionStorage.removeItem(`iism-autofill:${k}`))).catch(() => {});
      await a.page.goto(`${FORM}?mobile=${MOBILE}`, { timeout: 120_000 }).catch(() => {});
      return;
    }
    if (Date.now() - a.started > cfg.book.attemptMinutes * 60_000) return closeAttempt(a, `no success in ${cfg.book.attemptMinutes} min`);
  }
}

const REARM = 'docker compose exec iism-booker rm data/booked.json && docker compose restart iism-booker';

// unsure: the Submit got no answer, so it may or may not have gone through. Stops all the same,
// because another Submit could make a second application; the user checks and re-arms.
async function finish(a, why, url, text, unsure = false) {
  if (booked) return;
  booked = { at: new Date().toISOString(), target: a.hit.target, batch: a.hit.batch.text, why, url, unsure };
  writeJson('booked.json', booked);
  const shot = join(DATA, 'shots', `submitted-${Date.now()}.png`);
  let png = null;
  try {
    png = await a.page.screenshot({ path: shot, fullPage: true });
    writeFileSync(shot.replace(/\.png$/, '.html'), await a.page.content());
  } catch (e) {
    log('screenshot failed:', e.message);
  }
  log(`${unsure ? 'NO ANSWER' : 'SUBMITTED?'} ${why} | ${url}`);
  const message =
    `${a.hit.target}: ${a.hit.batch.text}\n${why}\n\nPage: ${url}\n\n${String(text || '').replace(/\s+\n/g, '\n').slice(0, 1200)}\n\n` +
    (unsure
      ? 'It may or may not have gone through. Check your SMS/email now: a payment link means it did, so pay. The booker has stopped so it cannot apply twice.'
      : 'Check your SMS/email for the payment link and pay now. The booker has stopped.') +
    ` To start it again, in trackers/ on the server:\n${REARM}`;
  const p = unsure
    ? { title: 'IISM: a Submit got NO ANSWER, check SMS/email', message, priority: 'urgent', tags: 'skier,rotating_light,question', click: url }
    : { title: 'IISM: application SUBMITTED, pay now', message, priority: 'urgent', tags: 'skier,rotating_light,white_check_mark', click: url };
  await push(png ? { ...p, file: png, filename: 'iism-submitted.png' } : p).catch(() => pushSafe(p));
  // Every other tab stops at once: one application is the goal, two would be a mess.
  for (const other of [...attempts.values()]) if (other !== a) await closeAttempt(other, 'another tab got through');
  clearInterval(a.timer);
  a.closed = true;
  attempts.delete(a.key);
  // the accepted tab stays open (its session may be needed for payment) until the process restarts
}

// --- main loop ------------------------------------------------------------------
const stats = { checks: 0, ok: 0, day: null, lastSeats: null, failingSince: null, failAlerted: false };
let lastPing = 0;
let lastUnarmed = '';
const stopped = () => (booked.unsure ? 'a Submit got no answer' : 'already booked');
const hitsKey = (hits) => hits.map((h) => `${h.ti}|${h.batch.value}`).join(',');

async function healthPing() {
  const { HC_PING_KEY: key, HC_SLUG: slug } = process.env;
  if (!key || !slug || Date.now() - lastPing < 60_000) return;
  lastPing = Date.now();
  fetch(`${process.env.HC_PING_URL || 'https://hc-ping.com'}/${key}/${slug}`).catch(() => {});
}

async function daily(results) {
  const now = new Date();
  const today = now.toLocaleDateString('en-CA');
  if (now.getHours() < cfg.notify.dailyHour || stats.day === today) return;
  stats.day = today;
  const checks = `${stats.ok}/${stats.checks}`;
  stats.checks = stats.ok = 0;
  const open = (results || []).filter((r) => r.seats > 0);
  if (!open.length) return; // no seats: nothing to tell
  await pushSafe({
    title: '🏔️ IISM booker check-in',
    message:
      `${booked ? `${booked.unsure ? 'STOPPED after a Submit with no answer' : 'BOOKED'}: ${booked.target} ${booked.batch} (${booked.at}). Not booking any more.` : 'Armed: books the first seat that shows.'}\n` +
      `Checks since yesterday: ${checks} OK, every ${cfg.watch.everySeconds}s.\n` +
      `Watching: ${(saved || []).map((s) => `${TARGETS[s.ti].name} (${s.batches.length})`).join(', ') || '(nothing listed)'}\n` +
      `Seats now: ${open.map((r) => `${r.target} ${r.batch.text} = ${r.seats}`).join('; ')}`,
    priority: 'min',
    tags: 'mountain_snow',
  });
}

async function loop() {
  if (!MOBILE) log('WARNING: IISM_MOBILE is not set: watching only, no booking');
  if (!existsSync(SCRIPT_PATH)) log(`WARNING: ${SCRIPT_PATH} is missing: watching only, no booking`);
  log(`watching every ${cfg.watch.everySeconds}s: ${TARGETS.map((t) => t.name).join(', ')}${booked ? ` (${stopped()} ${booked.at}: not booking)` : ''}`);
  let prev = '';
  let lastSummary = Date.now();
  for (;;) {
    let results = null;
    stats.checks++;
    try {
      results = await check();
      stats.ok++;
      stats.failingSince = null;
      stats.failAlerted = false;
      healthPing();
      const now = results.map((r) => `${r.target} ${r.batch.text}=${r.seats}`).join('; ');
      if (now !== prev) log(`seats: ${results.filter((r) => r.seats).map((r) => `${r.target} ${r.batch.text}=${r.seats}`).join('; ') || `all 0 (${results.length} batches)`}`);
      prev = now;
      const hits = results.filter((r) => r.seats > 0).sort((x, y) => x.ti - y.ti);
      for (const a of attempts.values()) {
        const r = results.find((x) => x.ti === a.hit.ti && x.batch.value === a.hit.batch.value);
        a.zeroStreak = r && r.seats === 0 ? a.zeroStreak + 1 : 0;
        if (a.zeroStreak >= cfg.book.closeAfterZeroChecks) {
          // mid-submit: let that answer land, the lock closes the tab before its next submit
          if (a.submitting) a.closing = true;
          else await closeAttempt(a, 'the seat is gone');
        }
      }
      if (!booked && existsSync(SCRIPT_PATH) && MOBILE) {
        if (hits.length && !attempts.size)
          pushSafe({ title: '🎿 IISM seat open: booking now', message: hits.map((h) => `${h.target}: ${h.batch.text} = ${h.seats} seats`).join('\n'), priority: 'high' });
        for (const h of hits) await startAttempt(h);
      } else if (hits.length && !booked && hitsKey(hits) !== lastUnarmed) {
        lastUnarmed = hitsKey(hits);
        pushSafe({ title: '🎿 IISM seat open (booker not armed)', message: hits.map((h) => `${h.target}: ${h.batch.text} = ${h.seats}`).join('\n'), priority: 'urgent' });
      }
    } catch (e) {
      log('check failed:', e.message);
      stats.failingSince ??= Date.now();
      if (!stats.failAlerted && Date.now() - stats.failingSince > cfg.notify.failureAlertMinutes * 60_000) {
        stats.failAlerted = true;
        pushSafe({ title: '⚠️ IISM booker: checks failing', message: `Failing for ${cfg.notify.failureAlertMinutes}+ min. Last error: ${e.message}`, priority: 'default', tags: 'warning' });
      }
    }
    await daily(results);
    if (Date.now() - lastSummary > 30 * 60_000) {
      lastSummary = Date.now();
      log(`alive: ${stats.ok}/${stats.checks} checks OK today, ${attempts.size} booking tabs open`);
    }
    if (browser && !attempts.size && Date.now() - browserIdleSince > 10 * 60_000 && !booked) {
      await browser.close().catch(() => {});
      browser = null;
      log('browser closed (idle)');
    }
    const wait = (stats.failingSince ? cfg.watch.backoffSeconds : cfg.watch.everySeconds) * 1000;
    await sleep(wait + Math.round((Math.random() * 2 - 1) * cfg.watch.jitterSeconds * 1000));
  }
}

const args = process.argv.slice(2);
if (args.includes('--check')) {
  const r = await check();
  for (const x of r) console.log(`${x.target.padEnd(22)} ${x.batch.text.padEnd(42)} ${x.seats}`);
  process.exit(0);
} else if (args.includes('--test-notify')) {
  await push({ title: '✅ IISM booker test', message: 'ntfy works. The booker pushes here when it books.', priority: 'default' });
} else {
  process.on('SIGTERM', async () => {
    await browser?.close().catch(() => {});
    process.exit(0);
  });
  pushSafe({ title: 'IISM booker started', message: `Watching ${TARGETS.map((t) => t.name).join(', ')} every ${cfg.watch.everySeconds}s.${booked ? ` Not booking: ${stopped()} ${booked.at}.` : ''}`, priority: 'low', tags: 'skier' });
  await loop();
}
