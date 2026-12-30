#!/usr/bin/env node
// JIM & WS Pahalgam watcher -> ntfy push when Basic / Intermediate Skiing can be applied for,
// when next season's batches change, and when the site announces something.
// Usage:
//   node tracker.mjs [--once]        run one check, write next-run, exit (the default)
//   node tracker.mjs --test-notify   send a test ntfy push and exit
//   node tracker.mjs --dump          print what the parser sees and exit (no push, no state)
// In Docker, ../run-loop.sh runs the check and sleeps until the time in next-run.
// Needs pdftotext (poppler-utils) on the PATH.
//
// Three things are watched, strongest signal first:
//   1. REGISTER  — the sign-up form's course dropdown. It lists only the courses taking
//                  registrations, so "BASIC SKIING COURSE" appearing means: apply now.
//   2. PROGRAMME — the season's course programme PDF: batch dates, fees, Available / Full.
//                  It says "Available" long before registration opens, so it is not (1).
//   3. NEWS      — new visible lines on the home and skiing pages, each pushed once ever.
// Only what you can act on is pushed: a course closing or a batch filling up is logged.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

// Node's happy-eyeballs connect gives each address family only 250ms by default, too tight
// from behind Docker NAT: pushes died as a bare "fetch failed" with the network fine.
try {
  setDefaultAutoSelectFamilyAttemptTimeout(2000);
} catch {}

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.CONFIG_PATH || join(HERE, 'config.json');
const STATE_PATH = process.env.STATE_PATH || join(HERE, 'state.json');
const NEXT_RUN_PATH = join(dirname(STATE_PATH), 'next-run');
// Exit code of a check that failed without crashing (a crash exits 1). run-loop.sh pings the
// healthchecks.io dead-man's switch only after exit 0, so a tracker that keeps failing is reported.
const CHECK_FAILED = 3;
const ENV_FILE = process.env.ENV_FILE || join(HERE, '.env');
try {
  if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
} catch (e) {
  console.error('warning: could not load', ENV_FILE, '-', e.message);
}
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadConfig({ needTopic = true } = {}) {
  const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  cfg.notify.topic = process.env.NTFY_TOPIC;
  if (process.env.NTFY_SERVER) cfg.notify.server = process.env.NTFY_SERVER;
  if (needTopic && !cfg.notify.topic) throw new Error(`Missing required secret: NTFY_TOPIC. Set it in ${ENV_FILE} or export it in the environment.`);
  cfg.courseRe = new RegExp(cfg.coursePattern, 'i');
  cfg.ignoreRe = new RegExp(cfg.ignorePattern, 'i');
  return cfg;
}

// register: every course in the dropdown. programme: { season, batches }, the wanted rows.
// seen: page name -> every line ever seen there. null / missing = never read yet.
const EMPTY_STATE = { register: null, programme: null, seen: {}, failures: {} };
function loadState() {
  if (!existsSync(STATE_PATH)) return structuredClone(EMPTY_STATE);
  try {
    return { ...structuredClone(EMPTY_STATE), ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) };
  } catch {
    return structuredClone(EMPTY_STATE);
  }
}
const saveState = (s) => writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));

// --- fetching and parsing (each parser throws if the page isn't shaped as expected) ---------
async function get(cfg, url) {
  let res, body;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(cfg.site.timeoutMs) });
    body = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? `${url} timed out` : `${url}: ${e.message}`);
  }
  if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}`);
  return body;
}
const getHtml = async (cfg, url) => (await get(cfg, url)).toString('utf8').replace(/<!--[\s\S]*?-->/g, ' ');

function decodeEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', rsquo: '’', lsquo: '‘', ndash: '–', mdash: '—', hellip: '…' };
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] ?? m);
}
const text = (html) => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Visible lines of a page, and where each linked one goes.
function parsePage(html, pageUrl) {
  if (!/Jawahar Institute/i.test(html) || !/<\/html>/i.test(html)) throw new Error('not a complete JIM page');
  const body = html.replace(/<(script|style|head|noscript)\b[\s\S]*?<\/\1>/gi, ' ');
  const lines = body
    .replace(/\s+/g, ' ')
    .replace(/<\/?(p|li|tr|td|th|div|h[1-6]|ul|ol|table|section|br|a|marquee|option|button)\b[^>]*>/gi, '\n')
    .split('\n')
    .map(text)
    .filter((l) => norm(l).length > 2);
  const links = new Map();
  for (const [, href, inner] of body.matchAll(/<a\b[^>]*href="([^"#][^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = decodeEntities(href);
    if (text(inner) && URL.canParse(url, pageUrl)) links.set(norm(text(inner)), new URL(url, pageUrl).href);
  }
  return { lines: [...new Set(lines)], links };
}

function parseRegister(html) {
  const sel = /<select\b[^>]*name="course"[^>]*>([\s\S]*?)<\/select>/i.exec(html)?.[1];
  if (sel === undefined) throw new Error('register page: no course dropdown (page layout changed?)');
  // An empty dropdown is a real answer: no course is taking registrations.
  return [...sel.matchAll(/<option\b[^>]*value="([^"]+)"/gi)].map((m) => decodeEntities(m[1]).trim());
}

// One batch per PDF row: serial, course, duration, from, to, seats, venue, fee (J&K), fee
// (others), age, status. "-do-" repeats the cell above.
const COLUMNS = ['serial', 'course', 'duration', 'from', 'to', 'seats', 'venue', 'feeJk', 'fee', 'age', 'status'];
// Matched by each cell's shape: pdftotext can leave just one space between two columns.
const ROW = new RegExp(
  ['^\\s*(\\d+)', '(.+?)', '(\\d+ days)', '(\\d{1,2}\\s*[a-z]+)', '(\\d{1,2}\\s*[a-z]+\\s+\\d{4})', '(\\d+)', '(.+?)', '(-do-|[\\d,]+/-)', '(-do-|[\\d,]+/-)', '(-do-|\\d+-\\d+ years)', '(.+)$'].join('\\s+'),
  'i'
);
function parseProgramme(cfg, pdfText) {
  const batches = [];
  let above = {};
  for (const line of pdfText.split('\n')) {
    if (!/^\s*\d+\s.*\b\d+ days\b/i.test(line)) continue;
    const cells = ROW.exec(line.trimEnd())?.slice(1).map((c) => c.replace(/\s+/g, ' '));
    const row = cells ? Object.fromEntries(COLUMNS.map((c, i) => [c, /^-do-$/i.test(cells[i]) ? above[c] : cells[i]])) : {};
    above = row; // an unreadable row leaves nothing for the next one's "-do-" to repeat
    const readable = COLUMNS.every((c) => row[c]);
    if (!cfg.courseRe.test(row.course ?? line)) {
      if (!row.course && /^\s*\d+\s+-do-/i.test(line)) throw new Error(`programme: cannot tell the course of "${line.trim().replace(/\s+/g, ' ')}"`);
      continue;
    }
    if (!readable) throw new Error(`programme: cannot read row "${line.trim().replace(/\s+/g, ' ')}"`);
    batches.push(row);
  }
  if (!batches.length) throw new Error('programme: no wanted course in the PDF (layout changed?)');
  return batches;
}
const pdfToText = (pdf) => execFileSync('pdftotext', ['-layout', '-', '-'], { input: pdf, maxBuffer: 20e6, timeout: 60_000 }).toString('utf8');

const batchKey = (b) => `${b.serial}|${norm(b.course)}`;
const isOpen = (b) => !/full|complete|closed|cancel|booked|\bnil\b|not available/i.test(b.status);
const describe = (b) => `• ${b.course} no. ${b.serial}: ${b.from} to ${b.to}, ${b.venue}, ${b.seats} seats, ₹${b.fee.replace('/-', '')}, ${b.status}`;

// Each part fails on its own, and a failed part is left out: "unknown", never "empty".
async function scrape(cfg) {
  const r = { failed: {}, pages: {} };
  const part = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      r.failed[name] = e.message;
    }
  };
  for (const p of cfg.site.pages) await part(p.name, async () => (r.pages[p.name] = parsePage(await getHtml(cfg, p.url), p.url)));
  await part('register', async () => (r.register = parseRegister(await getHtml(cfg, cfg.site.registerUrl))));
  await part('programme', async () => {
    if (!r.pages.home) throw new Error('no home page to find the programme link on');
    const link = [...r.pages.home.links].find(([label, href]) => label.includes(norm(cfg.season)) && /\.pdf$/i.test(href));
    if (!link) throw new Error(`no ${cfg.season} programme PDF linked on the home page`);
    const url = link[1];
    r.programme = { season: cfg.season, url, batches: parseProgramme(cfg, pdfToText(await get(cfg, url))) };
  });
  return r;
}

// --- ntfy -----------------------------------------------------------------------
async function notify(cfg, { title, message, priority, tags, click, actions }) {
  // HTTP headers are latin-1, and a title can carry a scraped course name.
  const headers = { Title: title.replace(/[–—]/g, '-').replace(/[^\x20-\xFF]/g, ''), Priority: priority, Tags: tags };
  if (click) headers.Click = click;
  if (actions) headers.Actions = actions;
  const res = await fetch(`${cfg.notify.server.replace(/\/$/, '')}/${cfg.notify.topic}`, { method: 'POST', headers, body: message.slice(0, 3500) });
  if (!res.ok) throw new Error(`ntfy push failed: HTTP ${res.status} ${await res.text()}`);
  log(`ntfy push sent: ${title}`);
}

// --- what is new ------------------------------------------------------------------
// The push sections for this check, strongest first. A part with no earlier state is the
// baseline and pushes nothing.
function findNews(cfg, state, r) {
  const news = [];
  const add = (level, title, body) => news.push({ level, title, body });
  const programme = r.programme ?? (state.programme?.season === cfg.season ? state.programme : null);

  if (r.register && state.register) {
    const opened = r.register.filter((c) => cfg.courseRe.test(c) && !state.register.includes(c));
    if (opened.length) {
      const batches = (programme?.batches ?? []).filter((b) => isOpen(b) && opened.some((c) => norm(c).includes(norm(b.course)) || norm(b.course).includes(norm(c).replace(/ course$/, ''))));
      add(3, `JIM: ${opened.join(' + ')} registration is OPEN`,
        `🎿 Now on the register form: ${opened.join(', ')}.\nOpen the form with the autofill script on, type the captcha, press Register, then log in to apply and pay.` +
          (batches.length ? `\n\n${cfg.season} batches:\n${batches.map(describe).join('\n')}` : '') +
          `\n\nThe form doesn't name the season: check it is ${cfg.season} before you pay.`);
    }
    for (const c of state.register.filter((c) => !r.register.includes(c))) log(`register: ${c} no longer listed`);
    for (const c of r.register.filter((c) => !state.register.includes(c) && !opened.includes(c))) log(`register: ${c} listed (not a wanted course)`);
  }

  if (r.programme && state.programme?.season === cfg.season) {
    const before = new Map(state.programme.batches.map((b) => [batchKey(b), b]));
    const now = new Set(r.programme.batches.map(batchKey));
    const lines = [];
    let reopened = false;
    for (const b of r.programme.batches) {
      const old = before.get(batchKey(b));
      const changed = old && COLUMNS.filter((c) => old[c] !== b[c]);
      if (old && !changed.length) continue;
      if (!isOpen(b)) {
        log(`programme: ${describe(b)}`);
        continue;
      }
      if (old && !isOpen(old)) reopened = true;
      lines.push(describe(b) + (old ? `\n   was: ${changed.map((c) => `${c} ${old[c]}`).join(', ')}` : ' (new)'));
    }
    for (const [k, b] of before) if (!now.has(k)) log(`programme: gone: ${describe(b)}`);
    if (lines.length) add(2, reopened ? `JIM: ${cfg.season} skiing seats open again` : `JIM: ${cfg.season} skiing batches changed`, `📅 Course programme ${cfg.season}:\n${lines.join('\n')}`);
  }

  for (const [name, page] of Object.entries(r.pages)) {
    if (!state.seen[name]) continue;
    const seen = new Set(Object.values(state.seen).flat());
    const fresh = page.lines.filter((l) => !seen.has(norm(l)) && !cfg.ignoreRe.test(l) && !news.some((n) => n.body.includes(l)));
    if (!fresh.length) continue;
    const important = fresh.some((l) => /\bski|snow|regist|admission|apply|course prog|vacan|seats?\b/i.test(l));
    const withLink = (l) => l.slice(0, 300) + (page.links.has(norm(l)) ? `\n   ${page.links.get(norm(l))}` : '');
    add(important ? 2 : 1, important ? 'JIM: new announcement' : 'JIM: site updated', `📢 New on the ${name} page:\n${fresh.slice(0, 15).map((l) => `• ${withLink(l)}`).join('\n')}${fresh.length > 15 ? `\n…and ${fresh.length - 15} more` : ''}`);
  }
  return news.sort((a, b) => b.level - a.level);
}

// --- one cycle ------------------------------------------------------------------
async function runOnce(cfg) {
  const state = loadState();
  let r = await scrape(cfg);
  if (Object.keys(r.failed).length) {
    log(`retrying, failed: ${JSON.stringify(r.failed)}`);
    await sleep(5000);
    r = await scrape(cfg);
  }
  await trackFailures(cfg, state, r.failed);
  if (Object.keys(r.failed).length) {
    log(`partial check, failed: ${JSON.stringify(r.failed)}`);
    process.exitCode = CHECK_FAILED;
  }
  const open = r.programme?.batches.filter(isOpen).length;
  log(`register=${r.register?.length ?? 'FAILED'} courses (wanted: ${r.register?.filter((c) => cfg.courseRe.test(c)).join(', ') || 'none'}) programme=${r.programme ? `${open}/${r.programme.batches.length} batches open` : 'FAILED'} lines=${Object.values(r.pages).reduce((n, p) => n + p.lines.length, 0)}`);

  const news = findNews(cfg, state, r);
  if (news.length) {
    try {
      await notify(cfg, {
        title: news[0].title,
        message: news.map((n) => n.body).join('\n\n'),
        priority: ['low', 'default', 'high', 'urgent'][news[0].level],
        tags: news[0].level === 3 ? 'skier,rotating_light' : 'mountain_snow',
        click: news[0].level === 3 ? cfg.site.registerUrl : cfg.site.homeUrl,
        actions: `view, Register, ${cfg.site.registerUrl}; view, Log in, ${cfg.site.loginUrl}${r.programme ? `; view, Programme, ${r.programme.url}` : ''}`,
      });
    } catch (e) {
      // Don't advance the baseline, or the news is swallowed. Re-fires next cycle.
      log('alert push failed, keeping old baseline so it re-fires:', e.message);
      process.exitCode = CHECK_FAILED;
      saveState(state);
      return;
    }
  }

  if (r.register) state.register = r.register;
  if (r.programme) state.programme = r.programme;
  for (const [name, page] of Object.entries(r.pages)) state.seen[name] = [...new Set([...(state.seen[name] ?? []), ...page.lines.map(norm)])];
  state.checkedAt = new Date().toISOString();
  saveState(state);
}

// Silence is ambiguous (nothing new vs. broken): if a part keeps failing, say so once.
async function trackFailures(cfg, state, failed) {
  const now = Date.now();
  const prev = state.failures;
  state.failures = {};
  for (const [name, error] of Object.entries(failed)) {
    const f = prev[name] ?? { since: now, alerted: false };
    state.failures[name] = f;
    if (f.alerted || now - f.since < cfg.notify.failureAlertHours * 3_600_000) continue;
    try {
      await notify(cfg, {
        title: `JIM tracker: ${name} failing`,
        message: `Failing for ${Math.round((now - f.since) / 3_600_000)}h.\nLast error: ${error}\nCheck the site by hand meanwhile.`,
        priority: 'default',
        tags: 'warning',
        click: cfg.site.homeUrl,
      });
      f.alerted = true;
    } catch (e) {
      log('failure alert push failed:', e.message);
    }
  }
}

// --- entrypoints ------------------------------------------------------------------
async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--dump')) {
    const cfg = loadConfig({ needTopic: false });
    const r = await scrape(cfg);
    console.log(`=== register dropdown ===\n${r.register?.join('\n')}`);
    console.log(`\n=== programme ${cfg.season} (${r.programme?.url}) ===\n${r.programme?.batches.map(describe).join('\n')}`);
    for (const [name, p] of Object.entries(r.pages)) console.log(`\n=== ${name}: ${p.lines.length} lines ===\n${p.lines.map((l) => l.slice(0, 160)).join('\n')}`);
    if (Object.keys(r.failed).length) console.log('\nFAILED:', r.failed);
    return;
  }
  const cfg = loadConfig();
  if (args.includes('--test-notify')) {
    return notify(cfg, { title: 'JIM notifier test', message: `If you see this, ntfy works.\nWatching JIM Pahalgam for ${cfg.season} skiing.`, priority: 'default', tags: 'test_tube', click: cfg.site.homeUrl });
  }
  try {
    await runOnce(cfg);
  } finally {
    const jitter = (Math.random() * 2 - 1) * cfg.watch.jitterSeconds;
    writeFileSync(NEXT_RUN_PATH, String(Math.ceil(Date.now() / 1000 + cfg.watch.intervalMinutes * 60 + jitter)));
  }
}

main().catch((e) => {
  log('FATAL:', e.stack || e.message);
  process.exit(1);
});
