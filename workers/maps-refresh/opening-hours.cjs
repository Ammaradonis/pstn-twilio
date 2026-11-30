'use strict';
/**
 * Keeps the U.S. Conquest `jsonOpeningHours` column current (format: hours-json.cjs).
 *
 *   node workers/maps-refresh/opening-hours.cjs run [--dry-run] [--tab=Texas] [--max-websites=N]
 *   node workers/maps-refresh/opening-hours.cjs columns [--dry-run]   only add the column
 *   node workers/maps-refresh/opening-hours.cjs status
 *
 * Every tab that lists schools (it has a `title` or `name` header) gets the column after its
 * last used column, so nothing moves: the 50 state tabs and the "Meta ads" tabs.
 * The API rebuilds a Meta ads tab from its state tab's columns, so a rebuilt tab
 * carries the column too.
 *
 * Per school, best source first:
 *   1. `openingTimes`, which the weekly Maps refresh (refresh.cjs) fills from the
 *      school's Google Business Profile: the hours Google Search shows. When Maps
 *      lists none, that refresh reads the website instead; such hours are marked
 *      "website" here (they match its website-hours.json).
 *   2. The school's own website, read here (plain HTTP, hours.cjs) for schools
 *      whose openingTimes is empty. Hours found are read again after
 *      WEBSITE_FOUND_DAYS, a site without hours after WEBSITE_MISS_DAYS.
 *   A Meta ads row takes the hours of the same place in its state tab.
 * Yelp answers automated requests with a bot wall (HTTP 403), and Google and
 * Bing only draw their business panels with JavaScript; neither is read here.
 * Google's panel is the Business Profile that the Maps refresh reads anyway.
 *
 * A cell changes only when the hours do, and is never blanked. Right before
 * writing, each row's title and placeUrl are read again; a row that moved is
 * left for the next run. The scheduled task (install-hours-task.ps1) runs this at
 * log-in and every 6 hours; a run that finds another one going exits.
 */

const fs = require('node:fs');
const path = require('node:path');

const hoursLib = require('./hours.cjs');
const hj = require('./hours-json.cjs');
const lib = require('./lib.cjs');
const { SheetsClient } = require('./sheets.cjs');

const REPO = path.resolve(__dirname, '..', '..');
const SHEET_ID = process.env.US_CONQUEST_SHEET_ID || '1hEen_n9M27n5bjyXpsnaHXpvG7S5eHHmPl6HG2LhRnM';
const CREDENTIALS = process.env.GOOGLE_SERVICE_ACCOUNT_FILE || path.join(REPO, 'gcp-creds.json');
const WORK_DIR = process.env.OPENING_HOURS_DIR || path.join(REPO, '.cache', 'opening-hours');
const MAPS_DIR = process.env.MAPS_REFRESH_DIR || path.join(REPO, '.cache', 'maps-refresh');
const HEADER = 'jsonOpeningHours';
const WEBSITE_FOUND_DAYS = 30;
const WEBSITE_MISS_DAYS = 14;
const WEBSITE_CONCURRENCY = Number(process.env.OPENING_HOURS_WEBSITE_CONCURRENCY || 6);
const DEFAULT_MAX_WEBSITES = Number(process.env.OPENING_HOURS_MAX_WEBSITES || 2000);
const DAY_MS = 24 * 60 * 60 * 1000;

const LOCK_FILE = path.join(WORK_DIR, 'run.lock');
const LOG_FILE = path.join(WORK_DIR, 'opening-hours.log');
const CACHE_FILE = path.join(WORK_DIR, 'website-hours.json');
const STATUS_FILE = path.join(WORK_DIR, 'status.json');

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.info(line);
  try {
    fs.mkdirSync(WORK_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, `${line}\n`);
  } catch {
    /* logging must never stop a run */
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

const norm = (h) =>
  String(h || '')
    .trim()
    .toLowerCase();
const cell = (row, i) =>
  i >= 0 && row && row[i] !== undefined && row[i] !== null ? String(row[i]).trim() : '';
const urlKey = (url) =>
  String(url || '')
    .trim()
    .toLowerCase()
    .replace(/\/+$/, '');

/** A school's identity across tabs: its Maps place URL, else name + phone. */
function placeKey(row, cols) {
  const place = cell(row, cols.place);
  if (place) return `place:${place}`;
  return `name:${cell(row, cols.title).toLowerCase()}|${lib.phoneDigits(cell(row, cols.phone))}`;
}

function columnsOf(headers) {
  const h = headers.map(norm);
  return {
    // ALASKA and ALABAMA call the school column "name"; every other tab "title".
    title: h.includes('title') ? h.indexOf('title') : h.indexOf('name'),
    website: h.indexOf('websiteurl'),
    place: h.indexOf('placeurl'),
    phone: h.findIndex((x) => x === 'phonenumber' || x === 'phone' || x === 'number'),
    hours: h.indexOf('openingtimes'),
    json: h.indexOf(HEADER.toLowerCase()),
  };
}

/** Where a tab's column goes: after the last column any row uses (-1 if it has one). */
function jsonColumnFor(tab) {
  if (tab.headers.map(norm).includes(HEADER.toLowerCase())) return -1;
  return Math.max(tab.headers.length, ...tab.rows.map((row) => (row || []).length));
}

/** The website answers the Maps refresh recorded (url -> { hours, at }), newest first. */
function mapsWebsiteAnswers() {
  const out = new Map();
  let weeks = [];
  try {
    weeks = fs
      .readdirSync(MAPS_DIR)
      .filter((d) => /^\d{4}-W\d{2}$/.test(d))
      .sort()
      .reverse();
  } catch {
    return out;
  }
  for (const week of weeks) {
    let states = [];
    try {
      states = fs.readdirSync(path.join(MAPS_DIR, week));
    } catch {
      continue;
    }
    for (const state of states) {
      const cache = readJson(path.join(MAPS_DIR, week, state, 'website-hours.json'), {});
      for (const entry of Object.values(cache)) {
        const key = urlKey(entry?.url);
        if (key && !out.has(key)) out.set(key, { hours: entry.hours || '', at: entry.at || '' });
      }
    }
  }
  return out;
}

/** True when this website answer is recent enough not to read the site again. */
function fresh(entry, now) {
  if (!entry?.at) return false;
  const age = now - Date.parse(entry.at);
  return age < (entry.hours ? WEBSITE_FOUND_DAYS : WEBSITE_MISS_DAYS) * DAY_MS;
}

function takeLock() {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const held = readJson(LOCK_FILE, null);
  if (held?.pid && held.pid !== process.pid) {
    try {
      process.kill(held.pid, 0);
      return false; // another run is alive
    } catch {
      /* stale lock */
    }
  }
  writeJson(LOCK_FILE, { pid: process.pid, at: new Date().toISOString() });
  return true;
}

function releaseLock() {
  try {
    if (readJson(LOCK_FILE, null)?.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch {
    /* already gone */
  }
}

/** Tabs that list schools, state tabs first (Meta ads rows copy their hours). */
async function schoolTabs(sheets, only) {
  const props = await sheets.tabProps();
  const titles = props.map((p) => p.title).filter((t) => !only || t === only);
  const isState = (t) => Boolean(lib.stateAbbrev(t));
  titles.sort((a, b) => Number(isState(b)) - Number(isState(a)));
  return { props: new Map(props.map((p) => [p.title, p])), titles };
}

async function ensureColumn(sheets, tab, grid, dryRun) {
  const col = jsonColumnFor(tab);
  if (col < 0) return false;
  if (!dryRun) {
    if (grid && col >= grid.columnCount)
      await sheets.appendColumns(grid.sheetId, col + 1 - grid.columnCount);
    await sheets.writeCells([
      { range: lib.a1(tab.title, `${lib.columnLetter(col)}1`), value: HEADER },
    ]);
  }
  while (tab.headers.length < col) tab.headers.push('');
  tab.headers[col] = HEADER;
  log(
    `${dryRun ? 'Would add' : 'Added'} ${HEADER} to "${tab.title}" at column ${lib.columnLetter(col)}`,
  );
  return true;
}

async function run({
  dryRun = false,
  only = '',
  maxWebsites = DEFAULT_MAX_WEBSITES,
  columnsOnly = false,
} = {}) {
  if (!dryRun && !takeLock()) {
    log('Another opening-hours run is going; exiting.');
    return null;
  }
  try {
    const sheets = new SheetsClient({ credentialsFile: CREDENTIALS, spreadsheetId: SHEET_ID });
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const cache = readJson(CACHE_FILE, {});
    const mapsAnswers = mapsWebsiteAnswers();
    const byPlace = new Map();
    const status = { startedAt: new Date(now).toISOString(), dryRun, tabs: {} };
    let websitesLeft = maxWebsites;
    const { props, titles } = await schoolTabs(sheets, only);

    for (const title of titles) {
      const [tab] = await sheets.readTabs([title]);
      if (columnsOf(tab.headers).title < 0) continue;
      await ensureColumn(sheets, tab, props.get(title), dryRun);
      if (columnsOnly) continue;
      const cols = columnsOf(tab.headers);
      const isMeta = !lib.stateAbbrev(title);

      // Sites to read: schools with no openingTimes and no fresh answer for their site.
      const due = [];
      const queued = new Set();
      for (const row of tab.rows) {
        if (!cell(row, cols.title) || cell(row, cols.hours)) continue;
        if (isMeta && byPlace.get(placeKey(row, cols))) continue;
        const url = cell(row, cols.website);
        const key = urlKey(url);
        if (!key || fresh(cache[key], now) || fresh(mapsAnswers.get(key), now)) continue;
        if (!queued.has(key)) {
          queued.add(key);
          due.push({ key, url });
        }
      }
      const reading = due.slice(0, Math.max(0, websitesLeft));
      websitesLeft -= reading.length;
      if (reading.length) {
        log(`"${title}": reading ${reading.length} school websites for opening hours`);
        let done = 0;
        await hoursLib.mapLimit(reading, WEBSITE_CONCURRENCY, async ({ key, url }) => {
          const found = await hoursLib.websiteHours(url).catch(() => ({ hours: '', source: '' }));
          cache[key] = {
            url,
            hours: found.hours,
            source: found.source,
            at: new Date().toISOString(),
          };
          done += 1;
          if (done % 50 === 0 && !dryRun) writeJson(CACHE_FILE, cache);
        });
        if (!dryRun) writeJson(CACHE_FILE, cache);
      }

      const writes = [];
      const counts = { rows: 0, filled: 0, google: 0, website: 0, written: 0 };
      tab.rows.forEach((row, i) => {
        if (!cell(row, cols.title)) return;
        counts.rows += 1;
        const key = placeKey(row, cols);
        const url = urlKey(cell(row, cols.website));
        let found = null;
        const line = cell(row, cols.hours);
        if (line) {
          const week = hj.parseLine(line);
          const viaSite = [cache[url], mapsAnswers.get(url)].some(
            (a) => a?.hours && a.hours === line,
          );
          if (hj.usable(week)) found = { week, source: viaSite ? 'website' : 'google' };
        }
        if (!found && isMeta) found = byPlace.get(key) || null;
        if (!found && url) {
          const answer = [cache[url], mapsAnswers.get(url)].find((a) => a?.hours);
          const week = answer ? hj.parseLine(answer.hours) : null;
          if (week && hj.usable(week)) found = { week, source: 'website' };
        }
        if (!isMeta && found && !byPlace.has(key)) byPlace.set(key, found);
        const current = cell(row, cols.json);
        const next = hj.nextCell(current, found, today);
        const final = next || current;
        if (hj.fromJson(final)) {
          counts.filled += 1;
          counts[hj.fromJson(final).source === 'website' ? 'website' : 'google'] += 1;
        }
        if (next) writes.push({ index: i, key, value: next });
      });

      if (writes.length && !dryRun) {
        // The sheet may have changed while websites were read: check each row is still that school.
        const letter = (i) => lib.columnLetter(i);
        const titlesNow = (await sheets.readColumn([title], letter(cols.title))).get(title) || [];
        const placesNow =
          cols.place >= 0
            ? (await sheets.readColumn([title], letter(cols.place))).get(title) || []
            : [];
        const phonesNow =
          cols.phone >= 0
            ? (await sheets.readColumn([title], letter(cols.phone))).get(title) || []
            : [];
        const cells = [];
        for (const w of writes) {
          const sheetRow = w.index + 2;
          const probe = [];
          probe[cols.title] = titlesNow[sheetRow - 1] || '';
          if (cols.place >= 0) probe[cols.place] = placesNow[sheetRow - 1] || '';
          if (cols.phone >= 0) probe[cols.phone] = phonesNow[sheetRow - 1] || '';
          if (placeKey(probe, cols) !== w.key) continue;
          cells.push({ range: lib.a1(title, `${letter(cols.json)}${sheetRow}`), value: w.value });
        }
        await sheets.writeCells(cells);
        counts.written = cells.length;
        if (cells.length < writes.length) {
          log(
            `"${title}": ${writes.length - cells.length} rows moved during the run; left for next time`,
          );
        }
      } else {
        counts.written = dryRun ? writes.length : 0;
      }
      status.tabs[title] = counts;
      log(
        `"${title}": ${counts.filled}/${counts.rows} schools have hours ` +
          `(${counts.google} Google, ${counts.website} website); ${counts.written} cells ${dryRun ? 'would be ' : ''}written`,
      );
    }

    const totals = Object.values(status.tabs).reduce(
      (t, c) => ({
        rows: t.rows + c.rows,
        filled: t.filled + c.filled,
        written: t.written + c.written,
      }),
      { rows: 0, filled: 0, written: 0 },
    );
    Object.assign(status, totals, {
      finishedAt: new Date().toISOString(),
      websitesLeftToRead: Math.max(0, -websitesLeft),
    });
    if (!dryRun && !only && !columnsOnly) writeJson(STATUS_FILE, status);
    if (!columnsOnly) {
      log(
        `Done: ${totals.filled} of ${totals.rows} schools have opening hours; ${totals.written} cells ${dryRun ? 'would be ' : ''}written.`,
      );
    }
    return status;
  } finally {
    if (!dryRun) releaseLock();
  }
}

function printStatus() {
  const s = readJson(STATUS_FILE, null);
  if (!s) {
    console.info('No finished run yet.');
    return;
  }
  console.info(
    `Last run ${s.startedAt} .. ${s.finishedAt}: ${s.filled} of ${s.rows} schools have hours.`,
  );
  for (const [title, c] of Object.entries(s.tabs)) {
    console.info(`  ${title}: ${c.filled}/${c.rows} (${c.google} Google, ${c.website} website)`);
  }
}

if (require.main === module) {
  // A school website can break a socket after its request has settled; Node's fetch then
  // raises the error outside any promise. Log it and carry on instead of losing the pass.
  let stray = 0;
  process.on('uncaughtException', (err) => {
    stray += 1;
    log(`Stray error ${stray} (run continues): ${err?.stack || err}`);
    if (stray > 20) {
      log('Too many stray errors; stopping. The next run carries on from the cache.');
      releaseLock();
      process.exit(1);
    }
  });
  const [command = 'run', ...rest] = process.argv.slice(2);
  const flag = (name) =>
    rest
      .find((a) => a.startsWith(`--${name}=`))
      ?.split('=')
      .slice(1)
      .join('=');
  const options = {
    dryRun: rest.includes('--dry-run'),
    only: flag('tab') || '',
    maxWebsites:
      flag('max-websites') !== undefined ? Number(flag('max-websites')) : DEFAULT_MAX_WEBSITES,
  };
  const job =
    command === 'status'
      ? Promise.resolve(printStatus())
      : command === 'columns'
        ? run({ ...options, columnsOnly: true })
        : command === 'run'
          ? run(options)
          : Promise.reject(new Error(`Unknown command "${command}" (run | columns | status)`));
  job.catch((err) => {
    log(`Failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { run, columnsOf, jsonColumnFor, placeKey, fresh, HEADER };
