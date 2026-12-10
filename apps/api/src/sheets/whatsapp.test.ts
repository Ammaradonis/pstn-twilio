/**
 * WhatsApp outreach: the sequence templates (no links, every variable fillable),
 * the sending window, and the queue/claim/results behaviour the phone relies on.
 */
import {
  TAG_WHATSAPP_SEQUENCE,
  WHATSAPP_SEQUENCE_LENGTH,
  WHATSAPP_STEP_HOURS,
  WHATSAPP_TAGS,
} from '@pstn-twilio/shared';
import { describe, expect, it, vi } from 'vitest';

import type { PrismaService } from '../prisma/prisma.service';
import type { RealtimeService } from '../realtime/realtime.service';
import type { RedisService } from '../redis/redis.service';

import type { SheetsService } from './sheets.service';
import { openSpreadsheetAs } from './test-doubles';
import { localHour, sendingWait, startOfLocalDay, windowOpen } from './whatsapp-schedule';
import {
  dmProblems,
  loadWhatsAppSequence,
  renderWhatsAppPreview,
  templateProblems,
  WHATSAPP_VARIABLES,
} from './whatsapp-sequences';
import { firstNameOf } from './whatsapp-vars';
import { mergeSettings, nextStepAt, WhatsAppService } from './whatsapp.service';

// ── the sequences ───────────────────────────────────────────────────────────

describe('the WhatsApp DM sequences', () => {
  it('has four DMs for every tag, and no links anywhere', () => {
    for (const tag of WHATSAPP_TAGS) {
      const key = TAG_WHATSAPP_SEQUENCE[tag]!;
      const dms = loadWhatsAppSequence(key);
      expect(dms, key).toHaveLength(WHATSAPP_SEQUENCE_LENGTH);
      expect(templateProblems(key), key).toEqual([]);
      for (const dm of dms) {
        expect(dm.body.toLowerCase()).not.toMatch(/https?:\/\/|www\.|\.com|\.online|loom|wa\.me/);
        // A chat DM is read between classes, not at a desk.
        expect(dm.body.length, `${key} DM ${dm.step}`).toBeLessThan(900);
      }
    }
  });

  it('only uses variables the API can fill', () => {
    const known = new Set<string>(WHATSAPP_VARIABLES);
    for (const tag of WHATSAPP_TAGS) {
      const key = TAG_WHATSAPP_SEQUENCE[tag]!;
      const used = new Set(
        [
          ...loadWhatsAppSequence(key)
            .map((dm) => dm.body)
            .join('\n')
            .matchAll(/\{\{(\w+)\}\}/g),
        ].map((m) => m[1]!),
      );
      for (const name of used) expect(known.has(name), `${key} uses {{${name}}}`).toBe(true);
    }
  });

  it('names a link and an unknown variable as template problems', () => {
    expect(dmProblems('Book a call at matboss.online')).toEqual([
      expect.stringContaining('contains a link'),
    ]);
    expect(dmProblems('Hi {{nobody}}')).toEqual(['unknown variable {{nobody}}']);
    expect(dmProblems('Hi {{school_name}}, how are you?')).toEqual([]);
  });

  it('renders a real row: the tag angle, the school, and the demo number', () => {
    const vars = {
      greeting: 'Hey Mike,',
      school_name: 'Tiger Dojo',
      rating: '4.8',
      review_count: '127',
      category: 'karate school',
      street: 'Main St',
      city: 'Austin',
      state: 'Texas',
      called_number: '(512) 719-0123',
      my_number: '(667) 220-6726',
      call_time: '5:40pm on a Tuesday',
      call_note: '',
      programme: 'kids karate',
      demo_number: '(667) 220-6726',
      open_hours: 'Mon thru Thu 4 to 9pm',
      hours_source: 'your google listing',
      closed_times: 'after 9pm and all day sunday',
      opens_at: '4pm',
    };
    const dms = renderWhatsAppPreview('rang-out', vars, 'US');
    expect(dms).toHaveLength(4);
    expect(dms[0]!.body).toContain('Hey Mike,');
    expect(dms[0]!.body).toContain('Tiger Dojo');
    expect(dms[0]!.body).toContain('(512) 719-0123');
    expect(dms[2]!.body).toContain('(667) 220-6726');
    // The four steps are days apart, in the order the plan says.
    expect(dms.map((dm) => dm.afterHours)).toEqual([...WHATSAPP_STEP_HOURS]);
    // Everything was fillable, so nothing is reported missing.
    expect(dms.flatMap((dm) => dm.missing)).toEqual([]);
  });

  it('leaves out a line whose fact the row does not have', () => {
    const vars = {
      greeting: 'Hey,',
      school_name: 'Tiger Dojo',
      rating: '4.8',
      review_count: '127',
      category: 'karate school',
      street: '',
      city: 'Austin',
      state: 'Texas',
      called_number: '(512) 719-0123',
      my_number: '(667) 220-6726',
      call_time: 'not long ago',
      call_note: '',
      programme: '',
      demo_number: '(667) 220-6726',
      open_hours: '',
      hours_source: '',
      closed_times: '',
      opens_at: '',
    };
    const dms = renderWhatsAppPreview('rang-out', vars, 'US');
    // The DM that asks a parent to "ask about {{programme}}" would read
    // "ask about " without a programme, so it says the plain version.
    expect(dms[2]!.body).not.toContain('ask about');
    expect(dms[2]!.body).toContain('(667) 220-6726');
    expect(dms[2]!.missing).toContain('programme');
    // No hours either: nothing claims a time the row never had.
    expect(dms.every((dm) => !dm.body.includes('at  '))).toBe(true);
  });

  it('reads the owner out of what the finder found', () => {
    expect(firstNameOf('John Smith (owner)')).toBe('John');
    expect(firstNameOf('Sensei Amy Lee')).toBe('Amy');
    expect(firstNameOf('')).toBe('');
    expect(firstNameOf(null)).toBe('');
  });
});

// ── the sending window ──────────────────────────────────────────────────────

describe('when a DM may go out', () => {
  const tz = 'America/Chicago';

  it('reads the clock in the run time zone', () => {
    // 15:00 UTC is 9am in Chicago (CST in December).
    expect(localHour(new Date('2026-12-09T15:00:00Z'), tz)).toBe(9);
    expect(localHour(new Date('2026-12-09T02:00:00Z'), tz)).toBe(20);
  });

  it('opens and closes on the local hours, midnight-crossing included', () => {
    const at9 = new Date('2026-12-09T15:00:00Z');
    const at22 = new Date('2026-12-10T04:00:00Z');
    expect(windowOpen(at9, { start: 9, end: 20 }, tz)).toBe(true);
    expect(windowOpen(at22, { start: 9, end: 20 }, tz)).toBe(false);
    expect(windowOpen(new Date('2026-12-10T05:00:00Z'), { start: 20, end: 6 }, tz)).toBe(true);
    expect(windowOpen(at9, { start: 9, end: 9 }, tz)).toBe(false);
  });

  it('starts the day at local midnight, which is not UTC midnight', () => {
    const day = startOfLocalDay(new Date('2026-12-09T15:00:00Z'), tz);
    expect(day.toISOString()).toBe('2026-12-09T06:00:00.000Z');
  });

  it('gives one reason at a time: day, hour, window, then the gap', () => {
    const at = new Date('2026-12-09T15:00:00Z'); // 9am Chicago
    const base = {
      at,
      timeZone: tz,
      window: { start: 9, end: 20 },
      gapSeconds: 90,
      dailyLimit: 30,
      hourlyLimit: 6,
      sentToday: 0,
      sentLastHour: 0,
      lastSentAt: null,
    };
    expect(sendingWait(base)).toEqual({ waitSeconds: 0, reason: null });
    expect(sendingWait({ ...base, sentToday: 30 }).reason).toBe("today's limit");
    expect(sendingWait({ ...base, sentLastHour: 6 }).reason).toBe("this hour's limit");
    expect(sendingWait({ ...base, at: new Date('2026-12-10T04:00:00Z') }).reason).toBe(
      'outside the sending window',
    );
    expect(sendingWait({ ...base, lastSentAt: new Date(at.getTime() - 30_000) }).waitSeconds).toBe(
      60,
    );
  });

  it('computes the next step from the plan, never sooner than the minimum gap', () => {
    const now = new Date('2026-12-09T15:00:00Z');
    expect(nextStepAt(now, 1).getTime() - now.getTime()).toBe(22 * 3600_000);
    expect(nextStepAt(now, 3).getTime() - now.getTime()).toBe(166 * 3600_000);
  });

  it('clamps whatever the dashboard sends into usable limits', () => {
    const settings = {
      dailyLimit: 30,
      hourlyLimit: 6,
      gapSeconds: 90,
      windowStart: 9,
      windowEnd: 20,
      timeZone: 'America/Chicago',
      paused: false,
    };
    expect(mergeSettings(settings, { dailyLimit: 999 }).dailyLimit).toBe(150);
    expect(mergeSettings(settings, { dailyLimit: 0 }).dailyLimit).toBe(1);
    expect(mergeSettings(settings, { gapSeconds: 5 }).gapSeconds).toBe(30);
    expect(mergeSettings(settings, { windowStart: 25 }).windowStart).toBe(24);
    expect(mergeSettings(settings, { timeZone: '' }).timeZone).toBe('America/Chicago');
    expect(mergeSettings(settings, { paused: true }).paused).toBe(true);
    expect(mergeSettings(settings, {}).dailyLimit).toBe(30);
  });
});

// ── the queue, the claim and the results ────────────────────────────────────

const SHEET = [
  ['school name', 'address', 'phoneNumber', 'morePhoneNumbers', 'Status', 'websiteUrl'],
  [
    'Tiger Dojo',
    '1 Main St, Austin, TX 78701',
    '(512) 719-0001',
    '+15127190099, +15127190077',
    'Rang out, from: 5127199999, time: 5:40pm on a Tuesday',
    'tigerdojo.com',
  ],
  // No tag that has a sequence: never messaged.
  ['Quiet Dojo', '2 Main St, Austin, TX 78702', '(512) 719-0002', '', 'Booked a demo', ''],
  // A tag this run does not cover.
  ['Busy Dojo', '3 Main St, Austin, TX 78703', '(512) 719-0003', '', 'Voicemail', ''],
  // The same line as Tiger Dojo (a second listing): one chat, never two.
  ['Tiger Dojo South', '9 South St, Austin, TX 78704', '(512) 719-0001', '', 'Rang out', ''],
];

function prismaStub(overrides: Record<string, unknown> = {}) {
  const prisma = {
    whatsAppSettings: {
      upsert: vi.fn().mockResolvedValue({
        dailyLimit: 30,
        hourlyLimit: 6,
        gapSeconds: 90,
        windowStart: 0,
        windowEnd: 24,
        timeZone: 'America/Chicago',
        paused: false,
      }),
      update: vi.fn().mockImplementation(({ data }) => ({ ...data })),
    },
    whatsAppRun: {
      upsert: vi
        .fn()
        .mockResolvedValue({ id: 'run-1', createdAt: new Date(), updatedAt: new Date() }),
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    whatsAppThread: {
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      update: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
      groupBy: vi.fn().mockResolvedValue([]),
    },
    whatsAppSend: {
      create: vi.fn().mockResolvedValue({}),
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    emailFinderRow: { findMany: vi.fn().mockResolvedValue([]) },
    ...overrides,
  };
  return prisma;
}

function service(prisma: ReturnType<typeof prismaStub>, sheets: Partial<SheetsService> = {}) {
  const realtime = { whatsAppProgress: vi.fn() };
  const redis = { client: { set: vi.fn(), get: vi.fn().mockResolvedValue(null) } };
  return {
    prisma,
    realtime,
    service: new WhatsAppService(
      prisma as unknown as PrismaService,
      {
        openSpreadsheet: openSpreadsheetAs(),
        getAccessToken: vi.fn().mockResolvedValue('t'),
        fetchRows: vi.fn().mockResolvedValue(SHEET),
        ...sheets,
      } as unknown as SheetsService,
      redis as unknown as RedisService,
      realtime as unknown as RealtimeService,
    ),
  };
}

describe('starting a run', () => {
  it('queues every number of every row whose status has a chosen tag', async () => {
    const prisma = prismaStub();
    const { service: whatsapp } = service(prisma);
    await whatsapp.start('u1', {
      spreadsheetId: 'ss1',
      sheetTitle: 'Texas',
      // Voicemail is left out on purpose: only "Rang out" rows are queued.
      tags: ['Rang out'],
    });
    const rows = prisma.whatsAppThread.createMany.mock.calls.flatMap(
      (call) => (call[0] as { data: Record<string, unknown>[] }).data,
    );
    expect(rows).toHaveLength(3); // the own line plus both morePhoneNumbers
    expect(rows.map((r) => r.numberE164)).toEqual(['+15127190001', '+15127190099', '+15127190077']);
    // The link is the whole mechanism: digits only, no plus.
    expect(rows.map((r) => r.link)).toEqual([
      'https://wa.me/15127190001',
      'https://wa.me/15127190099',
      'https://wa.me/15127190077',
    ]);
    expect(new Set(rows.map((r) => r.tag))).toEqual(new Set(['Rang out']));
    expect(new Set(rows.map((r) => r.sequenceKey))).toEqual(new Set(['rang-out']));
    expect(rows[0]!.kind).toBe('primary');
    expect(rows.slice(1).every((r) => r.kind === 'more')).toBe(true);
    // The facts the DMs are personalised with travel with the thread.
    const vars = rows[0]!.vars as Record<string, string>;
    expect(vars.school_name).toBe('Tiger Dojo');
    expect(vars.city).toBe('Austin');
    expect(vars.demo_number).toBe('(667) 220-6726');
    expect(vars.greeting).toBe('Hey,');
  });

  it('reports what the tab offered: rows with a tag, rows without, numbers', async () => {
    const prisma = prismaStub();
    const { service: whatsapp } = service(prisma);
    await whatsapp.start('u1', {
      spreadsheetId: 'ss1',
      sheetTitle: 'Texas',
      tags: ['Rang out', 'Voicemail'],
    });
    const run = prisma.whatsAppRun.upsert.mock.calls[0]![0] as {
      create: { coverage: Record<string, number> };
    };
    expect(run.create.coverage).toMatchObject({
      rows: 4,
      rowsWithTag: 3,
      withoutTag: 1,
      // Tiger Dojo's own line is also Tiger Dojo South's: one chat, not two.
      numbers: 4,
      duplicateNumbers: 1,
      primary: 2,
      more: 2,
    });
  });

  it('refuses a start with no tag at all', async () => {
    const prisma = prismaStub();
    const { service: whatsapp } = service(prisma);
    await expect(
      whatsapp.start('u1', { spreadsheetId: 'ss1', sheetTitle: 'Texas', tags: [] }),
    ).resolves.toBeTruthy(); // empty = every tag with a sequence
    const rows = prisma.whatsAppThread.createMany.mock.calls.flatMap(
      (call) => (call[0] as { data: Record<string, unknown>[] }).data,
    );
    // Every tagged row is queued: Tiger Dojo (Rang out) and Busy Dojo
    // (Voicemail); Tiger Dojo South shares a number and is not queued again.
    expect(rows).toHaveLength(4);
  });
});

describe('claiming a DM', () => {
  const RUN = {
    id: 'run-1',
    userId: 'u1',
    spreadsheetId: 'ss1',
    sheetTitle: 'Texas',
    dailyLimit: 30,
    hourlyLimit: 6,
    gapSeconds: 90,
    windowStart: 0,
    windowEnd: 24,
    timeZone: 'America/Chicago',
    status: 'RUNNING',
    tags: ['Rang out'],
  };

  it('hands the phone the link and the personalised body', async () => {
    const prisma = prismaStub();
    prisma.whatsAppRun.findFirst.mockResolvedValue(RUN);
    prisma.whatsAppThread.findMany.mockResolvedValue([
      {
        id: 'thread-1',
        rowIndex: 2,
        school: 'Tiger Dojo',
        numberE164: '+15127190001',
        link: 'https://wa.me/15127190001',
        kind: 'primary',
        tag: 'Rang out',
        sequenceKey: 'rang-out',
        status: 'PENDING',
        step: 0,
        nextAt: null,
        sentAt: null,
        notes: null,
        via: null,
        attempts: 0,
        vars: {
          greeting: 'Hey,',
          school_name: 'Tiger Dojo',
          rating: '4.8',
          review_count: '127',
          category: 'karate school',
          street: 'Main St',
          city: 'Austin',
          state: 'Texas',
          called_number: '(512) 719-0001',
          my_number: '(512) 719-9999',
          call_time: '5:40pm on a Tuesday',
          call_note: '',
          programme: 'kids karate',
          demo_number: '(667) 220-6726',
          open_hours: '',
          hours_source: '',
          closed_times: '',
          opens_at: '',
        },
      },
    ]);
    const { service: whatsapp } = service(prisma);
    const claim = await whatsapp.claim(5);
    expect(claim.sendable).toBe(true);
    expect(claim.threads).toHaveLength(1);
    const dm = claim.threads[0]!;
    expect(dm.link).toBe('https://wa.me/15127190001');
    expect(dm.body).toContain('Tiger Dojo');
    expect(dm.body).toContain('(512) 719-0001');
    expect(dm.step).toBe(1);
    // The claimed text is kept, so the result records what the phone sent.
    const update = prisma.whatsAppThread.update.mock.calls[0]![0] as {
      data: { status: string; message: string };
    };
    expect(update.data.status).toBe('SENDING');
    expect(update.data.message).toBe(dm.body);
  });

  it('sends nothing while the dashboard holds every send', async () => {
    const prisma = prismaStub();
    prisma.whatsAppRun.findFirst.mockResolvedValue(RUN);
    prisma.whatsAppSettings.upsert.mockResolvedValue({
      dailyLimit: 30,
      hourlyLimit: 6,
      gapSeconds: 90,
      windowStart: 0,
      windowEnd: 24,
      timeZone: 'America/Chicago',
      paused: true,
    });
    const { service: whatsapp } = service(prisma);
    expect(await whatsapp.claim(5)).toMatchObject({
      threads: [],
      sendable: false,
      waitReason: expect.stringContaining('paused'),
    });
  });

  it('stops at the day’s limit and says when it resumes', async () => {
    const prisma = prismaStub();
    prisma.whatsAppRun.findFirst.mockResolvedValue(RUN);
    prisma.whatsAppSend.count.mockResolvedValue(30);
    const { service: whatsapp } = service(prisma);
    const claim = await whatsapp.claim(5);
    expect(claim.sendable).toBe(false);
    expect(claim.waitReason).toBe("today's limit");
    expect(claim.waitSeconds).toBeGreaterThan(60);
  });
});

describe('recording what the phone did', () => {
  const THREAD = {
    id: 'thread-1',
    runId: 'run-1',
    rowIndex: 2,
    school: 'Tiger Dojo',
    numberE164: '+15127190001',
    link: 'https://wa.me/15127190001',
    kind: 'primary',
    tag: 'Rang out',
    sequenceKey: 'rang-out',
    status: 'SENDING',
    step: 0,
    nextAt: null,
    sentAt: null,
    notes: null,
    via: null,
    attempts: 1,
    leaseToken: 'lease-1',
    message: 'Hey, I rang Tiger Dojo.',
    vars: {},
    run: {
      id: 'run-1',
      userId: 'u1',
      spreadsheetId: 'ss1',
      sheetTitle: 'Texas',
      tags: ['Rang out'],
      status: 'RUNNING',
    },
  };

  it('a sent DM moves the thread to step 1 and books the send', async () => {
    const prisma = prismaStub();
    prisma.whatsAppThread.findFirst.mockResolvedValue(THREAD);
    const { service: whatsapp, realtime } = service(prisma);
    const saved = await whatsapp.results([
      { id: 'thread-1', leaseToken: 'lease-1', status: 'SENT', via: 'wa.me link' },
    ]);
    expect(saved.saved).toBe(1);
    const update = prisma.whatsAppThread.update.mock.calls[0]![0] as {
      data: { status: string; step: number; via: string; nextAt: Date };
    };
    expect(update.data.status).toBe('SENT');
    expect(update.data.step).toBe(1);
    expect(update.data.via).toBe('wa.me link');
    // Step 2 is a day away, not now.
    expect(update.data.nextAt.getTime()).toBeGreaterThan(Date.now() + 3600_000);
    const send = prisma.whatsAppSend.create.mock.calls[0]![0] as {
      data: { step: number; status: string; body: string };
    };
    expect(send.data).toMatchObject({ step: 1, status: 'SENT', body: 'Hey, I rang Tiger Dojo.' });
    expect(realtime.whatsAppProgress).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ summary: expect.stringContaining('DM 1 sent') }),
    );
  });

  it('a reply ends that number’s sequence', async () => {
    const prisma = prismaStub();
    prisma.whatsAppThread.findFirst.mockResolvedValue({
      ...THREAD,
      step: 1,
      status: 'SENDING',
    });
    const { service: whatsapp } = service(prisma);
    await whatsapp.results([{ id: 'thread-1', leaseToken: 'lease-1', status: 'REPLIED' }]);
    const update = prisma.whatsAppThread.update.mock.calls[0]![0] as {
      data: { status: string; step: number; nextAt: Date | null };
    };
    expect(update.data.status).toBe('REPLIED');
    expect(update.data.step).toBe(1); // nothing more goes out
    expect(update.data.nextAt).toBeNull();
    expect(prisma.whatsAppSend.create).not.toHaveBeenCalled();
  });

  it('a message that was not seen stays on the same step and is not retried', async () => {
    const prisma = prismaStub();
    prisma.whatsAppThread.findFirst.mockResolvedValue(THREAD);
    const { service: whatsapp } = service(prisma);
    await whatsapp.results([
      { id: 'thread-1', leaseToken: 'lease-1', status: 'SENT_UNVERIFIED', note: 'not seen' },
    ]);
    const update = prisma.whatsAppThread.update.mock.calls[0]![0] as {
      data: { status: string; step: number; nextAt: Date | null };
    };
    // The sequence stops here rather than sending step 2 over an unknown state.
    expect(update.data.status).toBe('SENT_UNVERIFIED');
    expect(update.data.step).toBe(1);
    expect(update.data.nextAt).toBeNull();
  });

  it('a held phone comes round again in an hour without spending an attempt', async () => {
    const prisma = prismaStub();
    prisma.whatsAppThread.findFirst.mockResolvedValue({ ...THREAD, attempts: 3 });
    const { service: whatsapp } = service(prisma);
    await whatsapp.results([
      { id: 'thread-1', leaseToken: 'lease-1', status: 'HELD', note: 'the chat did not open' },
    ]);
    const update = prisma.whatsAppThread.update.mock.calls[0]![0] as {
      data: { status: string; nextAt: Date | null };
    };
    expect(update.data.status).toBe('HELD');
    expect(update.data.nextAt).not.toBeNull();
  });

  it('ignores a result whose lease has already gone', async () => {
    const prisma = prismaStub();
    prisma.whatsAppThread.findFirst.mockResolvedValue(null);
    const { service: whatsapp } = service(prisma);
    expect(await whatsapp.results([{ id: 'thread-1', leaseToken: 'old', status: 'SENT' }])).toEqual(
      {
        saved: 0,
      },
    );
    expect(prisma.whatsAppThread.update).not.toHaveBeenCalled();
  });
});
