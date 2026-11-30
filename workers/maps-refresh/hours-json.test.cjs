'use strict';
// Run: node --test workers/maps-refresh/hours-json.test.cjs

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const hj = require('./hours-json.cjs');
const hours = require('./hours.cjs');

describe('parseLine', () => {
  it('reads an openingTimes line into minute ranges, closed days as []', () => {
    assert.deepEqual(hj.parseLine('Mon–Thu 4–9 PM; Fri 4–8 PM; Sat 9 AM–12 PM; Sun closed'), {
      mon: [[960, 1260]],
      tue: [[960, 1260]],
      wed: [[960, 1260]],
      thu: [[960, 1260]],
      fri: [[960, 1200]],
      sat: [[540, 720]],
      sun: [],
    });
  });

  it('reads split days, midnight closes and all-day opening', () => {
    const week = hj.parseLine('Mon 9:30–11 AM, 4–9 PM; Tue 6 PM–12 AM; Wed–Sun open 24 hours');
    assert.deepEqual(week.mon, [
      [570, 660],
      [960, 1260],
    ]);
    assert.deepEqual(week.tue, [[1080, 1440]]);
    assert.deepEqual(week.sun, [[0, 1440]]);
  });

  it('leaves holiday and unreadable days unknown rather than closed', () => {
    const week = hj.parseLine('Mon–Wed 4–9 PM; Thu–Fri holiday; Sat by appointment; Sun Closed');
    assert.deepEqual(Object.keys(week), ['mon', 'tue', 'wed', 'sun']);
    assert.deepEqual(week.sun, []);
  });

  it('reads whatever formatWeek writes', () => {
    const line = hours.formatWeek({
      Monday: '4–9 PM',
      Tuesday: '4–9 PM',
      Wednesday: '12–3 PM',
      Thursday: '9 AM–12 PM, 4–8 PM',
      Friday: 'closed',
      Saturday: 'open 24 hours',
    });
    const week = hj.parseLine(line);
    assert.deepEqual(week.wed, [[720, 900]]);
    assert.deepEqual(week.thu, [
      [540, 720],
      [960, 1200],
    ]);
    assert.deepEqual(week.fri, []);
    assert.deepEqual(week.sat, [[0, 1440]]);
    assert.equal(week.sun, undefined);
  });
});

describe('toJson / fromJson', () => {
  it('writes the documented format and reads it back', () => {
    const week = hj.parseLine('Mon–Fri 4–9 PM; Sat 9 AM–12 PM; Sun closed');
    const text = hj.toJson(week, { source: 'google', updated: '2026-11-30' });
    assert.equal(
      text,
      '{"mon":["16:00-21:00"],"tue":["16:00-21:00"],"wed":["16:00-21:00"],"thu":["16:00-21:00"],' +
        '"fri":["16:00-21:00"],"sat":["09:00-12:00"],"sun":[],"source":"google","updated":"2026-11-30"}',
    );
    assert.deepEqual(hj.fromJson(text), { week, source: 'google', updated: '2026-11-30' });
  });

  it('writes nothing for a fragment or an all-closed week', () => {
    assert.equal(
      hj.toJson(hj.parseLine('Mon 4–9 PM; Tue 4–9 PM'), { source: 'website', updated: 'x' }),
      '',
    );
    assert.equal(hj.toJson(hj.parseLine('Mon–Sun closed'), { source: 'google', updated: 'x' }), '');
  });

  it('rejects cells that are not ours', () => {
    assert.equal(hj.fromJson(''), null);
    assert.equal(hj.fromJson('Mon–Fri 4–9 PM'), null);
    assert.equal(hj.fromJson('{"mon":["4pm-9pm"]}'), null);
  });
});

describe('nextCell', () => {
  const found = { week: hj.parseLine('Mon–Fri 4–9 PM; Sun closed'), source: 'google' };

  it('fills an empty cell with today', () => {
    assert.match(hj.nextCell('', found, '2026-11-30'), /"updated":"2026-11-30"/);
  });

  it('leaves identical hours alone, so the date stays the day they were found', () => {
    const cell = hj.nextCell('', found, '2026-11-01');
    assert.equal(hj.nextCell(cell, found, '2026-11-30'), null);
  });

  it('rewrites changed hours with today, and a new source with the old date', () => {
    const cell = hj.nextCell('', found, '2026-11-01');
    const changed = { week: hj.parseLine('Mon–Fri 5–9 PM; Sun closed'), source: 'google' };
    assert.match(hj.nextCell(cell, changed, '2026-11-30'), /"updated":"2026-11-30"/);
    const moved = { ...found, source: 'website' };
    const rewritten = hj.nextCell(cell, moved, '2026-11-30');
    assert.match(rewritten, /"source":"website","updated":"2026-11-01"/);
  });

  it('never blanks a cell when nothing usable was found', () => {
    const cell = hj.nextCell('', found, '2026-11-01');
    assert.equal(hj.nextCell(cell, null, '2026-11-30'), null);
    assert.equal(hj.nextCell(cell, { week: {}, source: 'website' }, '2026-11-30'), null);
  });
});
