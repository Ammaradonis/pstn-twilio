'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { parseEnv, apiBase, statePaths, folderMembers, excludes, plan } = require('./run-job.cjs');

test('reads KEY=VALUE lines and nothing else', () => {
  const env = parseEnv('# note\nA=1\nexport B="two"\nC=\'three\'\nnot a line\nA=again\n');
  assert.deepEqual(env, { A: '1', B: 'two', C: 'three' });
});

test('talks to the same API as the email finder', () => {
  assert.equal(
    apiBase({ PUBLIC_BASE_URL: 'https://api.example.test/' }),
    'https://api.example.test',
  );
  assert.equal(
    apiBase({ EMAIL_FINDER_API_BASE: 'http://x', PUBLIC_BASE_URL: 'http://y' }),
    'http://x',
  );
  assert.equal(apiBase({}), 'https://api.bestsoftphone.site');
});

test('decides from the API answer', () => {
  const fb = { holding: false, fallback: true };
  assert.equal(plan({ run: true, runOn: 'pc' }, { holding: false, fallback: false }), 'start');
  assert.equal(plan({ run: true, runOn: 'pc' }, { holding: true, fallback: false }), 'keep');
  assert.equal(
    plan({ run: false, runOn: 'server' }, { holding: true, fallback: false }),
    'hand-over',
  );
  assert.equal(
    plan({ run: false, runOn: 'server' }, { holding: false, fallback: false }),
    'stand-by',
  );
  assert.equal(plan({ run: false, runOn: 'server' }, fb), 'fallback');
  assert.equal(plan({ run: false, runOn: 'pc' }, { holding: false, fallback: false }), 'wait');
});

const dirent = (name, dir) => ({ name, isFile: () => !dir, isDirectory: () => dir });

test('moves the top-level files and only the newest folders of the Maps progress', () => {
  const entry = {
    path: '.cache/maps-refresh',
    newestDirs: 2,
    exclude: ['refresh.lock', 'refresh.log'],
  };
  const list = () => [
    dirent('2026-W47', true),
    dirent('2026-W50', true),
    dirent('2026-W49', true),
    dirent('state.json', false),
    dirent('added-places.json', false),
    dirent('refresh.lock', false),
    dirent('refresh.log', false),
  ];
  assert.deepEqual(folderMembers(entry, list, '/repo'), [
    '.cache/maps-refresh/state.json',
    '.cache/maps-refresh/added-places.json',
    '.cache/maps-refresh/2026-W49',
    '.cache/maps-refresh/2026-W50',
  ]);
  assert.deepEqual(
    folderMembers(
      entry,
      () => {
        throw new Error('ENOENT');
      },
      '/repo',
    ),
    [],
  );
});

test('moves only the progress files that exist', () => {
  const job = { state: ['.cache/a.json', '.cache/b.json', { path: '.cache/d', newestDirs: 1 }] };
  const paths = statePaths(
    job,
    (p) => p === '.cache/a.json',
    () => ['.cache/d/x'],
  );
  assert.deepEqual(paths, ['.cache/a.json', '.cache/d/x']);
  assert.deepEqual(statePaths({ state: [] }), []);
});

test('excludes a name at every depth', () => {
  assert.deepEqual(excludes({ state: [{ path: 'x', exclude: ['scraper.log'] }] }), [
    'scraper.log',
    '*/scraper.log',
  ]);
});

test('every movable job in the dashboard catalog has a PC command', () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'jobs.json'), 'utf8'));
  for (const id of ['email-finder', 'maps-refresh', 'opening-hours', 'meta-ads']) {
    assert.ok(config.jobs[id]?.pc?.command?.length, id);
  }
  assert.equal(config.jobs['email-finder'].pcWhileOnServer.env.EMAIL_FINDER_ROLE, 'phone');
});
