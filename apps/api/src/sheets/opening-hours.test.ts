import { describe, expect, it } from 'vitest';

import {
  hoursCells,
  hoursVars,
  parseHoursJson,
  parseHoursLine,
  weekFromRow,
} from './opening-hours';

// What workers/maps-refresh/hours-json.cjs writes for "Mon–Thu 4–9 PM; Fri 4–8 PM; Sat 9 AM–12 PM; Sun closed".
const JSON_CELL =
  '{"mon":["16:00-21:00"],"tue":["16:00-21:00"],"wed":["16:00-21:00"],"thu":["16:00-21:00"],' +
  '"fri":["16:00-20:00"],"sat":["09:00-12:00"],"sun":[],"source":"google","updated":"2026-11-30"}';

describe('reading hours', () => {
  it('reads the jsonOpeningHours cell the worker writes', () => {
    const week = parseHoursJson(JSON_CELL)!;
    expect(week.source).toBe('google');
    expect(week.days.mon).toEqual([[960, 1260]]);
    expect(week.days.sun).toEqual([]);
  });

  it('reads the openingTimes line the same way', () => {
    const week = parseHoursLine('Mon–Thu 4–9 PM; Fri 4–8 PM; Sat 9 AM–12 PM; Sun closed')!;
    expect(week.days).toEqual(parseHoursJson(JSON_CELL)!.days);
    expect(week.source).toBe('');
  });

  it('prefers the JSON column and falls back to the line', () => {
    expect(
      weekFromRow({ jsonopeninghours: JSON_CELL, openingtimes: 'Mon–Sun 6 AM–10 PM' })!.source,
    ).toBe('google');
    expect(weekFromRow({ openingtimes: 'Mon–Fri 5–9 PM' })!.days.fri).toEqual([[1020, 1260]]);
    expect(weekFromRow({ openingtimes: 'Mon 5–9 PM' })).toBeNull();
    expect(weekFromRow({ jsonopeninghours: 'not json' })).toBeNull();
    expect(weekFromRow({})).toBeNull();
  });

  it('keeps only non-empty hours cells for laying over a snapshot', () => {
    expect(hoursCells({ title: 'x', jsonopeninghours: JSON_CELL, openingtimes: ' ' })).toEqual({
      jsonopeninghours: JSON_CELL,
    });
    expect(hoursCells(undefined)).toEqual({});
  });
});

describe('hours variables', () => {
  it('writes the week the way the copy talks, without hyphens', () => {
    const vars = hoursVars(parseHoursJson(JSON_CELL));
    expect(vars).toEqual({
      open_hours: 'Mon thru Thu 4 to 9pm, Fri 4 to 8pm and Sat 9am to 12pm',
      hours_source: 'your google listing',
      closed_times: 'after 9pm and all day sunday',
      opens_at: '4pm',
    });
    for (const value of Object.values(vars)) expect(value).not.toMatch(/-/);
  });

  it('names the website as the source, weekends, split days and morning openings', () => {
    const vars = hoursVars({
      days: {
        mon: [
          [360, 540],
          [960, 1260],
        ],
        tue: [[360, 1260]],
        wed: [[360, 1260]],
        thu: [[360, 1260]],
        fri: [[360, 1200]],
        sat: [],
        sun: [],
      },
      source: 'website',
    });
    expect(vars.open_hours).toBe(
      'Mon 6 to 9am & 4 to 9pm, Tue thru Thu 6am to 9pm and Fri 6am to 8pm',
    );
    expect(vars.hours_source).toBe('your website');
    expect(vars.closed_times).toBe('after 9pm and all weekend');
    // Open from 6am: nobody is missing the lunchtime calls, so no {{opens_at}} line.
    expect(vars.opens_at).toBe('');
  });

  it('sums up a week with too many different days', () => {
    const vars = hoursVars(
      parseHoursLine('Mon 4–9 PM; Tue 5–8 PM; Wed 4–9 PM; Thu 5–8 PM; Fri 4–7 PM; Sat 9 AM–1 PM'),
    );
    expect(vars.open_hours).toBe('Mon thru Sat, mostly evenings');
    expect(vars.closed_times).toBe('after 9pm');
    expect(vars.hours_source).toBe('your listing');
  });

  it('has nothing to say about a school open around the clock, or one with no hours', () => {
    const always = hoursVars(parseHoursLine('Mon–Sun open 24 hours'));
    expect(always.open_hours).toBe('every day 24 hours');
    expect(always.closed_times).toBe('');
    expect(always.opens_at).toBe('');
    expect(hoursVars(null)).toEqual({
      open_hours: '',
      hours_source: '',
      closed_times: '',
      opens_at: '',
    });
  });

  it('writes late closes and noon openings plainly', () => {
    const vars = hoursVars(parseHoursLine('Mon–Fri 12–10 PM; Sat 6 PM–12 AM'));
    expect(vars.open_hours).toBe('Mon thru Fri 12 to 10pm and Sat 6pm to midnight');
    expect(vars.opens_at).toBe('12pm');
    expect(vars.closed_times).toBe('after 10pm');
  });
});
