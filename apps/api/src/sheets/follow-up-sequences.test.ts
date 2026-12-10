import { TAG_EMAIL_TEMPLATE } from '@pstn-twilio/shared';
import { describe, expect, it, vi } from 'vitest';

import { FollowUpRenderer } from './follow-up-renderer.service';
import {
  DEMO_NUMBERS,
  loadSequence,
  renderSequenceEmail,
  SEQUENCE_VARIABLES,
  isJobSequence,
  sequenceDays,
  sequenceDueAt,
  sequenceLength,
  type SequenceVars,
} from './follow-up-sequences';
import {
  buildSequenceVars,
  cityFromAddress,
  parseStatusCell,
  regionFor,
  rowRecord,
  stateFor,
  streetFromAddress,
  websiteDisplay,
  type FollowUpContext,
} from './follow-up-vars';
import { GmailBudgetError, NoDeliverableRecipientError } from './gmail.service';
import { SheetsFollowUpService } from './sheets-follow-up.service';

const SHEETS = { usSheetId: 'us-sheet', ukSheetId: 'uk-sheet' };

const US_ROW = rowRecord(
  ['title', 'websiteurl', 'rating', 'reviewcount', 'category', 'address', 'phonenumber', 'target'],
  [
    'Guetho Texas BJJ',
    'http://amarillobjj.com/',
    '5',
    '100',
    'Martial arts school',
    '8910 SW 34th Ave Suite 500, Amarillo, TX 79124',
    '+1 (806) 803-9393',
    'Randall County, Texas, USA',
  ],
);
const US_CTX: FollowUpContext = {
  spreadsheetId: 'us-sheet',
  sheetTitle: 'Texas',
  destinationE164: '+18068039393',
  callerE164: '+18776524532',
  cellValue: 'Rang out, A kid picked up and put the phone down, from: 8776524532, time: 3:28pm',
  customNote: null,
  schoolName: 'Guetho Texas BJJ',
  callEndedAt: new Date('2026-10-03T20:28:00Z'), // Saturday 3:28pm in Amarillo
  timeZone: 'America/Chicago',
};

const UK_ROW = rowRecord(
  ['title', 'websiteurl', 'rating', 'reviewcount', 'category', 'address', 'phonenumber', 'target'],
  [
    'Neon Martial Arts & Fitness Centre',
    'https://www.neonmartialarts.com',
    '5',
    '57',
    'Martial arts school',
    'Testlands Wellbeing Hub, Green Ln, Southampton SO16 9FQ',
    '+447448999008',
    'Cumbria, England, UK',
  ],
);
const UK_CTX: FollowUpContext = {
  spreadsheetId: 'uk-sheet',
  sheetTitle: 'Sheet1',
  destinationE164: '+447448999008',
  callerE164: '+442045726501',
  cellValue:
    "Rang out, You don't even have a recorded voice message, from: 02045726501, time: 10:28am on a Monday",
  customNote: null,
  schoolName: null,
  callEndedAt: new Date('2026-10-05T09:28:00Z'),
  timeZone: 'Europe/London',
};

describe('sequence files', () => {
  it('has 6 emails per status, only known variables, and the demo line in every email', () => {
    for (const key of Object.values(TAG_EMAIL_TEMPLATE)) {
      const emails = loadSequence(key);
      expect(
        emails.map((e) => e.step),
        key,
      ).toEqual([1, 2, 3, 4, 5, 6]);
      for (const email of emails) {
        const used = [...`${email.subject}${email.body}`.matchAll(/\{\{(\w+)\}\}/g)].map(
          (m) => m[1],
        );
        for (const name of used) expect(SEQUENCE_VARIABLES, `${key} ${email.step}`).toContain(name);
        expect(email.body, `${key} ${email.step}`).toContain('(667) 220-6726');
        expect(email.subject).not.toMatch(/^Subject:/);
      }
    }
  });

  it("uses the school's opening hours in two emails of every sequence, never with a hyphen", () => {
    for (const key of Object.values(TAG_EMAIL_TEMPLATE)) {
      const lines = loadSequence(key)
        .flatMap((e) => e.body.split('\n').map((line) => ({ step: e.step, line })))
        .filter(({ line }) => /\{\{(open_hours|closed_times|opens_at)\}\}/.test(line));
      expect(new Set(lines.map((l) => l.step)).size, key).toBe(2);
      for (const { line } of lines) {
        expect(line.replace(/\{\{\w+\}\}/g, ''), key).not.toMatch(/-/);
        // Its own paragraph, so leaving it out leaves no gap.
        expect(
          loadSequence(key).some((e) => e.body.includes(`\n\n${line}\n\n`)),
          key,
        ).toBe(true);
      }
    }
  });

  it('keeps the copy exactly as written, typos included', () => {
    const [first, second] = loadSequence('rang-out');
    expect(first!.subject).toBe('it rang out at {{call_time}}');
    expect(first!.body.startsWith('Hey,\n\nI called {{school_name}} on {{called_number}}')).toBe(
      true,
    );
    expect(second!.body).toContain('She dosnt try the one that rang out a second time.');
  });
});

describe('Status cell', () => {
  it('splits tags, note, caller and time', () => {
    expect(parseStatusCell(UK_CTX.cellValue)).toEqual({
      tags: ['Rang out'],
      note: "You don't even have a recorded voice message",
      from: '02045726501',
      time: '10:28am',
      weekday: 'Monday',
    });
    expect(parseStatusCell('Stayed silent, from: 8776524532, time: 3:21pm')).toEqual({
      tags: ['Stayed silent'],
      note: null,
      from: '8776524532',
      time: '3:21pm',
      weekday: null,
    });
    const both = parseStatusCell(
      "Rang out but voicemail box hasn't been set up yet, Voicemail, tried twice, from: 02045726501, time: 9:05am",
    );
    expect(both.tags).toEqual(["Rang out but voicemail box hasn't been set up yet", 'Voicemail']);
    expect(both.note).toBe('tried twice');
  });
});

describe('addresses', () => {
  it('finds the street name, city and state in US addresses', () => {
    const a = '8910 SW 34th Ave Suite 500, Amarillo, TX 79124';
    expect(streetFromAddress(a, 'US')).toBe('SW 34th Ave');
    expect(cityFromAddress(a, 'US')).toBe('Amarillo');
    expect(stateFor({}, a, 'US', 'Texas')).toBe('Texas');
    expect(streetFromAddress('4354B Dacy Ln #3, Buda, TX 78610', 'US')).toBe('Dacy Ln');
    expect(streetFromAddress('1816 US-96, Lumberton, TX 77657', 'US')).toBe('US-96');
    // No state in the address: "target", then the tab name.
    expect(stateFor({ target: 'Orange County, Texas, USA' }, 'Somewhere', 'US', 'x')).toBe('Texas');
    expect(stateFor({}, 'Somewhere', 'US', 'Florida')).toBe('Florida');
  });

  it('finds the street and town in UK addresses, skipping buildings and units', () => {
    expect(streetFromAddress('Testlands Wellbeing Hub, Green Ln, Southampton SO16 9FQ', 'UK')).toBe(
      'Green Ln',
    );
    expect(streetFromAddress('Unit 7 Barfield Cl, Winchester SO23 9SQ', 'UK')).toBe('Barfield Cl');
    expect(streetFromAddress('Taro Leisure Centre, Petersfield GU31 4EX', 'UK')).toBeNull();
    expect(streetFromAddress('Unit E, The Factory, Dippenhall, Farnham GU10 5DW', 'UK')).toBeNull();
    expect(cityFromAddress('Derwent Block, Gargrave Rd, Skipton BD23 1US', 'UK')).toBe('Skipton');
    expect(cityFromAddress('Skill Centre, Limberline Spur, Hilsea, The PO3 5LF', 'UK')).toBe(
      'Hilsea',
    );
    // The UK has no states, and "target" is the search area: the town is used.
    expect(
      stateFor({ target: 'Cumbria, England, UK' }, '65 E Parade, Ilkley LS29 8JP', 'UK', 'Sheet1'),
    ).toBe('Ilkley');
  });

  it('shows websites the way people type them', () => {
    expect(websiteDisplay('https://www.teamhask.co.uk/?utm_source=gmb')).toBe('teamhask.co.uk');
    expect(websiteDisplay('http://amarillobjj.com/')).toBe('amarillobjj.com');
  });
});

describe('sequence variables', () => {
  it('maps a U.S. Conquest row and its Status cell', () => {
    expect(buildSequenceVars(US_ROW, US_CTX, 'US')).toEqual({
      school_name: 'Guetho Texas BJJ',
      website: 'amarillobjj.com',
      rating: '5',
      review_count: '100',
      category: 'martial arts school',
      street: 'SW 34th Ave',
      city: 'Amarillo',
      state: 'Texas',
      called_number: '(806) 803-9393',
      my_number: '(877) 652-4532',
      call_time: '3:28pm on Saturday',
      call_note: 'A kid picked up and put the phone down.',
      // The German job-application lines, composed from the same row.
      category_line: 'ihr seid ein martial arts school in amarillo',
      review_line: expect.stringContaining('sterne'),
      street_line: 'die SW 34th Ave kenne ich gut',
      open_hours: '',
      hours_source: '',
      closed_times: '',
      opens_at: '',
    });
  });

  it('maps a The Official UK row with UK numbers written locally', () => {
    const vars = buildSequenceVars(UK_ROW, UK_CTX, 'UK');
    expect(vars).toMatchObject({
      website: 'neonmartialarts.com',
      street: 'Green Ln',
      city: 'Southampton',
      state: 'Southampton',
      called_number: '07448999008',
      my_number: '02045726501',
      call_time: '10:28am on Monday',
      call_note: "You don't even have a recorded voice message.",
      open_hours: '',
      hours_source: '',
      closed_times: '',
      opens_at: '',
    });
  });

  it('picks the region from the spreadsheet, else from the lead number', () => {
    expect(regionFor({ spreadsheetId: 'uk-sheet', destinationE164: '+1555' }, SHEETS)).toBe('UK');
    expect(regionFor({ spreadsheetId: 'us-sheet', destinationE164: '+44 20' }, SHEETS)).toBe('US');
    expect(regionFor({ spreadsheetId: 'other', destinationE164: '+447448999008' }, SHEETS)).toBe(
      'UK',
    );
    expect(regionFor({ spreadsheetId: 'other', destinationE164: '+18068039393' }, SHEETS)).toBe(
      'US',
    );
  });
});

describe('rendering', () => {
  const usVars = buildSequenceVars(US_ROW, US_CTX, 'US');
  const ukVars = buildSequenceVars(UK_ROW, UK_CTX, 'UK');

  it('fills email 1 for U.S. Conquest with the US demo line', () => {
    const email = renderSequenceEmail(loadSequence('rang-out')[0]!, usVars, 'US')!;
    expect(email.subject).toBe('it rang out at 3:28pm on Saturday');
    expect(email.body).toContain(
      'I called Guetho Texas BJJ on (806) 803-9393 at 3:28pm on Saturday and it just rang and rang.',
    );
    expect(email.body).toContain(
      'I called from (877) 652-4532 if you want to check your log.\n\nA kid picked up',
    );
    expect(email.body).toContain('Call the demo at (667) 220-6726');
    expect(email.body).not.toMatch(/\{\{/);
  });

  it('ends the first email of every sequence with the Loom video, and only the first', () => {
    const loom = 'https://www.loom.com/share/a3614b444000454daebb01634bc47711';
    for (const key of Object.values(TAG_EMAIL_TEMPLATE)) {
      const [first, ...rest] = loadSequence(key);
      for (const [vars, region] of [
        [usVars, 'US'],
        [ukVars, 'UK'],
      ] as const) {
        const body = renderSequenceEmail(first!, vars, region)!.body;
        expect(body, `${key} ${region}`).toMatch(
          /\n\nAmmar\n\nPS\. I recorded a personal video for martial arts school owners .+\n/,
        );
        // On its own line, so mail apps turn it into a link.
        expect(body.endsWith(`\n${loom}`), `${key} ${region}`).toBe(true);
      }
      for (const email of rest)
        expect(email.body, `${key} ${email.step}`).not.toContain('loom.com');
    }
  });

  it('uses exactly 02045726501 for The Official UK, in subjects too', () => {
    for (const key of Object.values(TAG_EMAIL_TEMPLATE)) {
      for (const template of loadSequence(key)) {
        const email = renderSequenceEmail(template, ukVars, 'UK')!;
        expect(email.body, `${key} ${template.step}`).toContain(DEMO_NUMBERS.UK);
        expect(`${email.subject}\n${email.body}`).not.toContain('(667) 220-6726');
        expect(`${email.subject}\n${email.body}`).not.toMatch(/\{\{/);
      }
    }
  });

  it('says when the school is open and closed, and leaves those lines out when it is unknown', () => {
    const hours = {
      open_hours: 'Mon thru Thu 4 to 9pm and Sat 9am to 12pm',
      hours_source: 'your google listing',
      closed_times: 'after 9pm and all day sunday',
      opens_at: '4pm',
    };
    for (const key of Object.values(TAG_EMAIL_TEMPLATE)) {
      const withHours = loadSequence(key).map(
        (t) => renderSequenceEmail(t, { ...usVars, ...hours }, 'US')!,
      );
      const text = withHours.map((e) => e.body).join('\n');
      expect(text, key).toMatch(
        /Mon thru Thu 4 to 9pm and Sat 9am to 12pm|after 9pm and all day sunday|4pm/,
      );
      expect(text, key).not.toMatch(/\{\{/);
      const without = loadSequence(key).map((t) => renderSequenceEmail(t, usVars, 'US')!);
      for (const email of without) {
        expect(email.body, key).not.toMatch(
          /Saw on your (google listing|website|listing)|when your closed|when the school is closed|before you open at|try once more/i,
        );
        expect(email.body, key).not.toMatch(/\n{3,}/);
      }
    }
    const rangOut = renderSequenceEmail(
      loadSequence('rang-out')[2]!,
      { ...usVars, ...hours },
      'US',
    )!;
    expect(rangOut.body).toContain(
      'And after 9pm and all day sunday, when the school is closed, that phone rings for nobody.',
    );
  });

  it('drops the empty note line and never repeats a UK town', () => {
    const email = renderSequenceEmail(
      loadSequence('has-ai')[5]!,
      { ...ukVars, call_note: '' },
      'UK',
    )!;
    expect(email.body).toContain('parents in Southampton ask your AI');
    expect(email.body).not.toContain('Southampton, Southampton');
    const first = renderSequenceEmail(
      loadSequence('voicemail')[0]!,
      { ...ukVars, call_note: '' },
      'UK',
    )!;
    expect(first.body).not.toMatch(/\n\n\n/);
  });

  it('says "in <town>" when the lead has no street', () => {
    const vars: SequenceVars = { ...ukVars, street: '' };
    const email = renderSequenceEmail(loadSequence('rang-out')[4]!, vars, 'UK')!;
    expect(email.body).toContain('A school in Southampton with your reviews');
    const busy = renderSequenceEmail(
      loadSequence('line-busy')[4]!,
      { ...usVars, street: '' },
      'US',
    )!;
    expect(busy.body).toContain('For a school in Texas thats alot of parents');
  });

  it('skips an email whose data is missing instead of leaving a blank', () => {
    const vars: SequenceVars = { ...usVars, rating: '' };
    expect(renderSequenceEmail(loadSequence('rang-out')[2]!, vars, 'US')).toBeNull();
    expect(renderSequenceEmail(loadSequence('rang-out')[0]!, vars, 'US')).not.toBeNull();
  });

  it('schedules emails on days 2, 4, 7, 10, 14 and 21 after the call', () => {
    const call = new Date('2026-10-01T15:00:00Z');
    const day = (n: number) => new Date(call.getTime() + n * 86400_000).toISOString();
    expect(sequenceDueAt(call, 2, call).toISOString()).toBe(day(4));
    expect(sequenceDueAt(call, 6, call).toISOString()).toBe(day(21));
    // Running late: never closer than 20 hours to the previous email.
    const late = new Date(day(10)); // email 3 went out on the day email 4 was due
    expect(sequenceDueAt(call, 4, late).toISOString()).toBe(
      new Date(late.getTime() + 20 * 3600_000).toISOString(),
    );
  });
});

function pushLog(overrides: Record<string, unknown> = {}) {
  return {
    id: 'log1',
    connectionId: 'c1',
    spreadsheetId: 'us-sheet',
    sheetTitle: 'Texas',
    rowIndex: 5,
    destinationE164: US_CTX.destinationE164,
    callerE164: US_CTX.callerE164,
    tags: ['Rang out'],
    customNote: null,
    cellValue: US_CTX.cellValue,
    timeZone: US_CTX.timeZone,
    schoolName: 'Guetho Texas BJJ',
    emailStatus: 'PENDING',
    emailTo: 'owner@school.test',
    emailTemplate: 'rang-out',
    sequenceStep: 1,
    rowData: US_ROW,
    emailDueAt: new Date(),
    emailAttempts: 0,
    emailError: null,
    emailSentAt: null,
    contactFormUrl: null,
    formLeaseToken: null,
    callEndedAt: US_CTX.callEndedAt,
    createdAt: new Date(),
    updatedAt: new Date(),
    connection: { userId: 'u1' },
    ...overrides,
  };
}

function renderer(
  sheetsRow: unknown = null,
  currentRows: unknown[] = [],
  postState: unknown = { kind: 'none' },
) {
  const prisma = { sheetsPushLog: { update: vi.fn().mockResolvedValue({}) } };
  const posts = { stateFor: vi.fn().mockResolvedValue(postState) };
  const sheets = {
    readLeadRow: vi.fn().mockResolvedValue(sheetsRow),
    currentRows: vi.fn().mockResolvedValue(currentRows),
  };
  const cfg = { conquestSheetId: 'us-sheet', ukSheetId: 'uk-sheet' };
  return {
    renderer: new FollowUpRenderer(prisma as never, sheets as never, cfg as never, posts as never),
    posts,
    prisma,
    sheets,
  };
}

describe('FollowUpRenderer', () => {
  it('renders the next email from the row snapshot', async () => {
    const { renderer: r, sheets } = renderer();
    const email = await r.render(pushLog({ sequenceStep: 2 }) as never, 'u1');
    expect(email).toMatchObject({
      step: 2,
      region: 'US',
      subject: 'the mom who never calls twice',
    });
    expect(email!.body).toContain('She googles martial arts school in Amarillo');
    expect(sheets.readLeadRow).not.toHaveBeenCalled();
  });

  it("tells the school's post in the first email after it is found, once", async () => {
    const paragraph =
      'Saw your Instagram post from October 12 about the kids belt test while I was scrolling through martial arts pages the other night. It made me smile.';
    const found = { kind: 'found', post: { paragraph } };
    const { renderer: r, posts } = renderer(null, [], found);
    const email = await r.render(pushLog({ sequenceStep: 2 }) as never, 'u1');
    expect(email).toMatchObject({ step: 2, mentionsPost: true, postWaitUntil: null });
    const paragraphs = email!.body.split('\n\n');
    expect(paragraphs.slice(0, 2)).toEqual([
      'Hi again,',
      'Still thinking about that call ringing out.',
    ]);
    expect(paragraphs[2]).toBe(paragraph);
    expect(posts.stateFor).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Guetho Texas BJJ' }),
      'Guetho Texas BJJ',
      expect.any(Date),
      expect.any(Date),
    );

    const told = renderer(null, [], found);
    const later = await told.renderer.render(
      pushLog({ sequenceStep: 3, socialPostStep: 2 }) as never,
      'u1',
    );
    expect(later!.mentionsPost).toBe(false);
    expect(later!.body).not.toContain(paragraph);
    expect(told.posts.stateFor).not.toHaveBeenCalled();
  });

  it('waits at most fifteen minutes for a queued post, then sends without it', async () => {
    // The phone's queue is hours deep, so a post is very rarely ready in time.
    const until = new Date(Date.now() + 20 * 60 * 60_000); // the post's own 24h deadline
    const { renderer: r } = renderer(null, [], { kind: 'waiting', until });
    const email = await r.render(pushLog({ sequenceStep: 2 }) as never, 'u1');
    expect(email).toMatchObject({ mentionsPost: false });
    const hold = email!.postWaitUntil!;
    expect(hold.getTime()).toBeGreaterThan(Date.now());
    expect(hold.getTime()).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 1_000);
  });

  it('does not hold an email whose push is older than the cap', async () => {
    // Every later email of a sequence is hours or days old: it goes on schedule.
    const until = new Date(Date.now() + 20 * 60 * 60_000);
    const { renderer: r } = renderer(null, [], { kind: 'waiting', until });
    const old = pushLog({ sequenceStep: 2, createdAt: new Date(Date.now() - 60 * 60_000) });
    const email = await r.render(old as never, 'u1');
    expect(email).toMatchObject({ mentionsPost: false, postWaitUntil: null });
  });

  it('never holds a job application for the phone', async () => {
    // An application has to leave while the vacancy is open; the post can go in
    // email 2 or 3 whenever the phone reaches that profile.
    const until = new Date(Date.now() + 20 * 60 * 60_000);
    const { renderer: r } = renderer(null, [], { kind: 'waiting', until });
    const application = pushLog({
      emailTemplate: 'spoke-with-someone-jobs',
      sequenceStep: 1,
      schoolName: 'Restaurant Safran Wien Indische Küche',
    });
    const email = await r.render(application as never, 'u1');
    expect(email).toMatchObject({ step: 1, mentionsPost: false, postWaitUntil: null });
  });

  it('sends without a post when reading it fails', async () => {
    const { renderer: r, posts } = renderer();
    posts.stateFor.mockRejectedValueOnce(new Error('db down'));
    const email = await r.render(pushLog({ sequenceStep: 2 }) as never, 'u1');
    expect(email).toMatchObject({ step: 2, mentionsPost: false, postWaitUntil: null });
  });

  it('takes the opening hours from the sheet as it is now, not the snapshot', async () => {
    const hours =
      '{"mon":["16:00-21:00"],"tue":["16:00-21:00"],"wed":["16:00-21:00"],"thu":["16:00-21:00"],' +
      '"fri":["16:00-21:00"],"sat":[],"sun":[],"source":"google","updated":"2026-11-30"}';
    const { renderer: r, sheets } = renderer(null, [
      { title: 'Someone else', phonenumber: '(806) 555-0100', jsonopeninghours: '' },
      { title: 'Guetho Texas BJJ', phonenumber: '+1 (806) 803-9393', jsonopeninghours: hours },
    ]);
    const email = await r.render(pushLog({ sequenceStep: 2 }) as never, 'u1');
    expect(sheets.currentRows).toHaveBeenCalledWith('u1', 'us-sheet', 'Texas');
    expect(email!.body).toContain(
      'Saw on your google listing your open Mon thru Fri 4 to 9pm. Thats exactly when everyones on the mat',
    );
  });

  it('sends without hours when the sheet cannot be read', async () => {
    const { renderer: r, sheets } = renderer();
    sheets.currentRows.mockRejectedValue(new Error('quota'));
    const email = await r.render(pushLog({ sequenceStep: 2 }) as never, 'u1');
    expect(email!.body).not.toContain('Saw on');
    expect(email!.body).not.toMatch(/\n{3,}/);
  });

  it('reads the row once for pushes made before snapshots, and keeps it', async () => {
    const { renderer: r, sheets, prisma } = renderer(UK_ROW);
    const email = await r.render(
      pushLog({
        rowData: null,
        spreadsheetId: 'uk-sheet',
        destinationE164: UK_CTX.destinationE164,
        cellValue: UK_CTX.cellValue,
        timeZone: UK_CTX.timeZone,
        callEndedAt: UK_CTX.callEndedAt,
      }) as never,
      'u1',
    );
    expect(sheets.readLeadRow).toHaveBeenCalledWith(
      'u1',
      'uk-sheet',
      'Texas',
      UK_CTX.destinationE164,
    );
    expect(prisma.sheetsPushLog.update).toHaveBeenCalledWith({
      where: { id: 'log1' },
      data: { rowData: UK_ROW },
    });
    expect(email!.body).toContain('02045726501');
  });

  it('skips emails the lead has no data for', async () => {
    const { renderer: r } = renderer();
    const email = await r.render(
      pushLog({ sequenceStep: 3, rowData: { ...US_ROW, rating: '' } }) as never,
      'u1',
    );
    // Email 3 needs the rating; email 4 doesn't.
    expect(email?.step).toBe(4);
  });
});

describe('SheetsFollowUpService sequence sweep', () => {
  function sweepService(log: ReturnType<typeof pushLog>) {
    const prisma = {
      sheetsPushLog: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findMany: vi
          .fn()
          .mockResolvedValueOnce([]) // research
          .mockResolvedValueOnce([log]),
        update: vi.fn().mockResolvedValue({}),
      },
      emailFinderRow: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const gmail = {
      send: vi.fn().mockResolvedValue('msg-1'),
      hasReplyFrom: vi.fn().mockResolvedValue(null),
    };
    const { renderer: r } = renderer();
    // The account a follow-up leaves from follows its workbook; these pushes are
    // the martial-arts ones, so the stub answers "default".
    const sheets = { portalForSpreadsheet: () => 'default' };
    return {
      service: new SheetsFollowUpService(prisma as never, gmail as never, r, sheets as never),
      prisma,
      gmail,
    };
  }

  it('sends email 1 and schedules email 2 for day 4', async () => {
    const log = pushLog();
    const { service, prisma, gmail } = sweepService(log);
    await service.sweep(new Date());
    expect(gmail.send).toHaveBeenCalledWith(
      'u1',
      'owner@school.test',
      'it rang out at 3:28pm on Saturday',
      expect.stringContaining('(667) 220-6726'),
      // Tagged for the send log, which is the Gmail recipient budget, and for
      // the account the message leaves from.
      { source: 'follow-up', refId: 'log1', step: 1, portal: 'default' },
    );
    const update = prisma.sheetsPushLog.update.mock.calls.at(-1)![0];
    expect(update.data).toMatchObject({
      emailStatus: 'PENDING',
      sequenceStep: 2,
      emailAttempts: 0,
    });
    expect(update.data.emailDueAt.getTime()).toBeGreaterThan(
      US_CTX.callEndedAt.getTime() + 4 * 86400_000 - 1,
    );
  });

  it('stops the sequence once the lead has replied', async () => {
    const log = pushLog({ sequenceStep: 3, emailSentAt: new Date() });
    const { service, prisma, gmail } = sweepService(log);
    gmail.hasReplyFrom.mockResolvedValue(true);
    await service.sweep(new Date());
    expect(gmail.hasReplyFrom).toHaveBeenCalledWith(
      'u1',
      'owner@school.test',
      US_CTX.callEndedAt,
      'default',
    );
    expect(gmail.send).not.toHaveBeenCalled();
    expect(prisma.sheetsPushLog.update.mock.calls.at(-1)![0].data).toEqual({
      emailStatus: 'REPLIED',
      emailError: null,
    });
  });

  it('keeps going when replies cannot be checked', async () => {
    const log = pushLog({ sequenceStep: 2, emailSentAt: new Date() });
    const { service, gmail } = sweepService(log);
    gmail.hasReplyFrom.mockRejectedValue(new Error('Gmail search failed: 500'));
    await service.sweep(new Date());
    expect(gmail.send).toHaveBeenCalledTimes(1);
  });

  it('sends one email to every address the lead has', async () => {
    const log = pushLog({ emailTo: 'info@school.test, owner@gmail.com' });
    const { service, gmail } = sweepService(log);
    await service.sweep(new Date());
    expect(gmail.send).toHaveBeenCalledTimes(1);
    expect(gmail.send.mock.calls[0]![1]).toBe('info@school.test, owner@gmail.com');
  });

  it('adds addresses the email finder found for the lead since the push', async () => {
    const log = pushLog({ sequenceStep: 2, emailSentAt: new Date() });
    const { service, prisma, gmail } = sweepService(log);
    prisma.emailFinderRow.findMany.mockResolvedValue([
      {
        input: { phone: US_CTX.destinationE164, title: 'Guetho Texas BJJ' },
        status: 'FOUND',
        email: 'owner@school.test, coach@gmail.com',
      },
      // Another school in the tab: not this lead.
      {
        input: { phone: '+15125550000', title: 'Other Dojo' },
        status: 'FOUND',
        email: 'x@other.test',
      },
      // Not found yet: nothing to add.
      {
        input: { phone: US_CTX.destinationE164, title: 'Guetho Texas BJJ' },
        status: 'PENDING',
        email: 'stale@school.test',
      },
    ]);
    gmail.hasReplyFrom.mockResolvedValue(false);
    await service.sweep(new Date());
    expect(prisma.sheetsPushLog.update).toHaveBeenCalledWith({
      where: { id: 'log1' },
      data: { emailTo: 'owner@school.test, coach@gmail.com' },
    });
    expect(gmail.hasReplyFrom).toHaveBeenCalledWith(
      'u1',
      'owner@school.test, coach@gmail.com',
      US_CTX.callEndedAt,
      'default',
    );
    expect(gmail.send.mock.calls[0]![1]).toBe('owner@school.test, coach@gmail.com');
  });

  it('waits for the recipient budget without using up an attempt', async () => {
    const log = pushLog({ sequenceStep: 2, emailSentAt: new Date(), emailAttempts: 1 });
    const { service, prisma, gmail } = sweepService(log);
    const retryAt = new Date(Date.now() + 6 * 3600_000);
    gmail.send.mockRejectedValue(new GmailBudgetError('budget used up', retryAt));
    await service.sweep(new Date());
    expect(prisma.sheetsPushLog.update.mock.calls.at(-1)![0].data).toEqual({
      emailStatus: 'PENDING',
      emailDueAt: retryAt,
      emailAttempts: 1,
      emailError: 'budget used up',
    });
  });

  it('stops as BOUNCED once every address of the lead bounced', async () => {
    const log = pushLog({ sequenceStep: 3, emailSentAt: new Date() });
    const { service, prisma, gmail } = sweepService(log);
    gmail.send.mockRejectedValue(new NoDeliverableRecipientError(['owner@school.test']));
    await service.sweep(new Date());
    expect(prisma.sheetsPushLog.update.mock.calls.at(-1)![0].data).toEqual({
      emailStatus: 'BOUNCED',
      emailError: 'Every address bounced before: owner@school.test',
    });
  });

  it('reads the finder rows of a tab once per sweep, however many emails go out', async () => {
    const a = pushLog({ id: 'a', sequenceStep: 2, emailSentAt: new Date() });
    const b = pushLog({ id: 'b', sequenceStep: 2, emailSentAt: new Date() });
    const { service, prisma } = sweepService(a);
    prisma.sheetsPushLog.findMany = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([a, b]);
    await service.sweep(new Date());
    expect(prisma.emailFinderRow.findMany).toHaveBeenCalledTimes(1);
  });

  it('finishes the sequence after email 6', async () => {
    const log = pushLog({ sequenceStep: 6, emailSentAt: new Date() });
    const { service, prisma, gmail } = sweepService(log);
    await service.sweep(new Date());
    expect(gmail.send).toHaveBeenCalledWith(
      'u1',
      'owner@school.test',
      'closing the loop on Guetho Texas BJJ',
      expect.any(String),
      { source: 'follow-up', refId: 'log1', step: 6, portal: 'default' },
    );
    expect(prisma.sheetsPushLog.update.mock.calls.at(-1)![0].data).toMatchObject({
      emailStatus: 'SENT',
      sequenceStep: 6,
    });
  });
});

describe('the job-application sequences', () => {
  it('are three emails, on the day and then +3 and +7', () => {
    for (const key of ['rang-out-jobs', 'spoke-with-someone-jobs']) {
      expect(isJobSequence(key)).toBe(true);
      expect(sequenceLength(key)).toBe(3);
      expect(sequenceDays(key)).toEqual([0, 3, 7]);
      expect(loadSequence(key).map((e) => e.step)).toEqual([1, 2, 3]);
    }
    // The martial-arts sequences keep six emails and their own days.
    expect(sequenceLength('rang-out')).toBe(6);
    expect(sequenceDays('rang-out')).toEqual([2, 4, 7, 10, 14, 21]);
    expect(isJobSequence('rang-out')).toBe(false);
  });

  it('starts the same day rather than after 48 hours', () => {
    const call = new Date('2026-12-10T09:00:00Z');
    const now = new Date('2026-12-10T09:05:00Z');
    // Step 1 is due at once; the 20-hour floor still stops step 2 following instantly.
    expect(sequenceDueAt(call, 1, now, 'rang-out-jobs').getTime()).toBeGreaterThan(
      call.getTime() + 19 * 60 * 60 * 1000,
    );
    expect(sequenceDueAt(call, 1, now, 'rang-out').getTime()).toBeGreaterThan(
      call.getTime() + 47 * 60 * 60 * 1000,
    );
  });

  it('send German copy with no punctuation and no old template lines', () => {
    for (const key of ['rang-out-jobs', 'spoke-with-someone-jobs']) {
      const body = loadSequence(key)
        .map((e) => e.body)
        .join('\n');
      expect(body).not.toContain('Verführung');
      expect(body).not.toContain('Feuer im Herzen');
      expect(body).toContain('0676 4641354');
      // Little to no punctuation: no sentence-ending full stop anywhere.
      expect(body.split('\n').filter((l) => l.trim().endsWith('.'))).toEqual([]);
    }
  });
});
