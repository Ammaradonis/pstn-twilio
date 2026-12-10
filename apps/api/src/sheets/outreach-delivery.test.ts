/**
 * How outreach email reaches a school with several addresses: one message (the
 * best address in To, the rest in Bcc), never to an address that bounced, and
 * never past the day's Gmail recipient budget.
 */
import type { MetaAdOutreach } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseBounce, EmailSuppressionService } from './email-suppression.service';
import {
  CONSUMER_DAILY_RECIPIENTS,
  GmailBudgetError,
  GmailService,
  isConsumerGmail,
  NoDeliverableRecipientError,
  WORKSPACE_DAILY_RECIPIENTS,
} from './gmail.service';
import { MetaAdOutreachService } from './meta-ad-outreach.service';
import { appendAddresses, fitAddressList, withoutAddresses } from './sheets.util';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('address lists', () => {
  it('keeps whole addresses only when a list is longer than the column', () => {
    const addresses = ['aaaa@x.com', 'bbbb@x.com', 'cccc@x.com'];
    // "aaaa@x.com, bbbb@x.com" is 22 characters.
    expect(fitAddressList(addresses, 22)).toEqual({
      kept: ['aaaa@x.com', 'bbbb@x.com'],
      dropped: ['cccc@x.com'],
    });
    expect(fitAddressList(addresses, 21).kept).toEqual(['aaaa@x.com']);
    expect(fitAddressList([], 10)).toEqual({ kept: [], dropped: [] });
  });

  it('never skips ahead to a shorter address after one did not fit', () => {
    // Best first: a later address never jumps a better one that was cut.
    expect(fitAddressList(['a@x.com', 'very-long-address@x.com', 'b@x.com'], 12)).toEqual({
      kept: ['a@x.com'],
      dropped: ['very-long-address@x.com', 'b@x.com'],
    });
  });

  it('appends new addresses after what the cell holds, notes included', () => {
    expect(appendAddresses('info@dojo.com (front desk)', ['coach@gmail.com'])).toBe(
      'info@dojo.com (front desk), coach@gmail.com',
    );
    expect(appendAddresses('Info@Dojo.com', ['info@dojo.com', 'kids@dojo.com'])).toBe(
      'Info@Dojo.com, kids@dojo.com',
    );
    // Nothing new: the cell is returned exactly as it was.
    expect(appendAddresses('info@dojo.com | owner', ['INFO@dojo.com'])).toBe(
      'info@dojo.com | owner',
    );
    expect(appendAddresses('info@dojo.com, ', ['a@b.com'])).toBe('info@dojo.com, a@b.com');
    expect(appendAddresses('', ['a@b.com', 'c@d.com'])).toBe('a@b.com, c@d.com');
  });

  it('drops addresses case-insensitively', () => {
    expect(withoutAddresses(['A@x.com', 'b@x.com'], ['a@X.com'])).toEqual(['b@x.com']);
    expect(withoutAddresses(['a@x.com'], null)).toEqual(['a@x.com']);
  });
});

// ── GmailService ────────────────────────────────────────────────────────────

function gmailWith(opts: {
  googleEmail?: string;
  sends?: { sentAt: Date; recipients: number }[];
  bounced?: string[];
  limit?: string;
}) {
  const prisma = {
    googleSheetsConnection: {
      findUnique: vi.fn().mockResolvedValue({ googleEmail: opts.googleEmail ?? 'me@gmail.com' }),
    },
    emailSendLog: {
      findMany: vi.fn().mockResolvedValue(opts.sends ?? []),
      create: vi.fn().mockResolvedValue({}),
    },
  };
  const sheets = { getAccessToken: vi.fn().mockResolvedValue('token') };
  const suppressions = {
    suppressed: vi.fn().mockResolvedValue(new Set(opts.bounced ?? [])),
  };
  const config = {
    get: vi.fn((key: string) => (key === 'GMAIL_DAILY_RECIPIENT_LIMIT' ? opts.limit : undefined)),
  };
  const fetch = vi
    .fn()
    .mockResolvedValue(new Response(JSON.stringify({ id: 'gmail-1' }), { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  const gmail = new GmailService(
    sheets as never,
    prisma as never,
    suppressions as never,
    config as never,
  );
  const sentRaw = () =>
    Buffer.from(
      (JSON.parse(String(fetch.mock.calls[0]![1].body)) as { raw: string }).raw,
      'base64url',
    ).toString();
  return { gmail, prisma, fetch, sentRaw };
}

describe('GmailService.send', () => {
  it('sends one message, best address in To, the rest in Bcc, and logs it', async () => {
    const { gmail, prisma, sentRaw } = gmailWith({});
    await expect(
      gmail.send('u1', 'info@dojo.com, owner@gmail.com, kids@dojo.com', 'Hi', 'Body', {
        source: 'follow-up',
        refId: 'log1',
        step: 2,
      }),
    ).resolves.toBe('gmail-1');
    expect(sentRaw()).toContain('To: info@dojo.com\r\nBcc: owner@gmail.com, kids@dojo.com\r\n');
    expect(prisma.emailSendLog.create).toHaveBeenCalledWith({
      data: {
        userId: 'u1',
        source: 'follow-up',
        refId: 'log1',
        step: 2,
        toAddress: 'info@dojo.com',
        bcc: 'owner@gmail.com, kids@dojo.com',
        recipients: 3,
        gmailMessageId: 'gmail-1',
      },
    });
  });

  it('leaves out an address that bounced before', async () => {
    const { gmail, sentRaw, prisma } = gmailWith({ bounced: ['dead@dojo.com'] });
    await gmail.send('u1', 'Dead@dojo.com, owner@gmail.com', 'Hi', 'Body');
    expect(sentRaw()).toContain('To: owner@gmail.com\r\nSubject:');
    expect(sentRaw()).not.toContain('dead@dojo.com');
    expect(prisma.emailSendLog.create.mock.calls[0]![0].data.recipients).toBe(1);
  });

  it('sends nothing when every address bounced', async () => {
    const { gmail, fetch } = gmailWith({ bounced: ['dead@dojo.com'] });
    await expect(gmail.send('u1', 'dead@dojo.com', 'Hi', 'Body')).rejects.toBeInstanceOf(
      NoDeliverableRecipientError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('still refuses a recipient list with anything else in it', async () => {
    const { gmail, fetch } = gmailWith({});
    await expect(gmail.send('u1', 'a@b.com\r\nBcc: x@y.z', 's', 'b')).rejects.toThrow(
      'Invalid recipient.',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('waits when the day would go over the recipient budget', async () => {
    const now = Date.now();
    const oldest = new Date(now - 23 * 3600_000);
    const { gmail, fetch } = gmailWith({
      sends: [
        { sentAt: oldest, recipients: 3 },
        { sentAt: new Date(now - 3600_000), recipients: CONSUMER_DAILY_RECIPIENTS - 6 },
      ],
    });
    // 447 of 450 used: 3 more fit, 4 more do not.
    const err = await gmail
      .send('u1', 'a@x.com, b@x.com, c@x.com, d@x.com', 's', 'b')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GmailBudgetError);
    // Free again once the oldest send is a day old.
    expect((err as GmailBudgetError).retryAt.getTime()).toBe(
      oldest.getTime() + 24 * 3600_000 + 60_000,
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(gmail.send('u1', 'a@x.com, b@x.com, c@x.com', 's', 'b')).resolves.toBe('gmail-1');
  });

  it('knows a Workspace account may send more, and takes a configured limit first', async () => {
    expect(isConsumerGmail('Me@GoogleMail.com')).toBe(true);
    expect(isConsumerGmail('ammar@matboss.online')).toBe(false);
    expect(await gmailWith({ googleEmail: 'a@matboss.online' }).gmail.dailyLimit('u1')).toBe(
      WORKSPACE_DAILY_RECIPIENTS,
    );
    expect(await gmailWith({ googleEmail: 'a@gmail.com' }).gmail.dailyLimit('u1')).toBe(
      CONSUMER_DAILY_RECIPIENTS,
    );
    expect(await gmailWith({ limit: '120' }).gmail.dailyLimit('u1')).toBe(120);
  });

  it("pauses after Google's own limit error instead of trying every email", async () => {
    const { gmail, fetch } = gmailWith({});
    fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message: 'User-rate limit exceeded.',
            errors: [{ reason: 'rateLimitExceeded' }],
          },
        }),
        { status: 429 },
      ),
    );
    await expect(gmail.send('u1', 'a@x.com', 's', 'b')).rejects.toBeInstanceOf(GmailBudgetError);
    await expect(gmail.send('u1', 'b@x.com', 's', 'b')).rejects.toBeInstanceOf(GmailBudgetError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports any other Gmail error as a failure', async () => {
    const { gmail, fetch } = gmailWith({});
    fetch.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Invalid To header' } }), { status: 400 }),
    );
    await expect(gmail.send('u1', 'a@x.com', 's', 'b')).rejects.toThrow(
      'Gmail send failed: Invalid To header',
    );
  });
});

// ── Bounces ─────────────────────────────────────────────────────────────────

const GMAIL_BOUNCE = [
  'Delivered-To: me@gmail.com',
  'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
  'To: me@gmail.com',
  'X-Failed-Recipients: dead@dojo.com',
  'Subject: Delivery Status Notification (Failure)',
  'Content-Type: multipart/report; boundary="000"; report-type=delivery-status',
  '',
  '--000',
  'Content-Type: text/plain; charset="UTF-8"',
  '',
  'Address not found',
  "Your message wasn't delivered to dead@dojo.com because the address couldn't be found.",
  '',
  '--000',
  'Content-Type: message/delivery-status',
  '',
  'Reporting-MTA: dns; googlemail.com',
  '',
  'Final-Recipient: rfc822; dead@dojo.com',
  'Action: failed',
  'Status: 5.1.1',
  'Diagnostic-Code: smtp; 550 5.1.1 The email account that you tried to reach does not exist.',
  '',
  '--000--',
].join('\r\n');

describe('parseBounce', () => {
  it("reads Gmail's own failure notice", () => {
    expect(parseBounce(GMAIL_BOUNCE)).toEqual([
      {
        address: 'dead@dojo.com',
        statusCode: '5.1.1',
        reason: '550 5.1.1 The email account that you tried to reach does not exist.',
      },
    ]);
  });

  it('ignores delays, full mailboxes and temporary failures', () => {
    expect(
      parseBounce(
        GMAIL_BOUNCE.replace('(Failure)', '(Delay)')
          .replace('Action: failed', 'Action: delayed')
          .replace('Status: 5.1.1', 'Status: 4.4.1'),
      ),
    ).toEqual([]);
    expect(parseBounce(GMAIL_BOUNCE.replace('Status: 5.1.1', 'Status: 5.2.2'))).toEqual([]);
    expect(
      parseBounce(
        GMAIL_BOUNCE.replace('Action: failed', 'Action: delayed').replace(
          'X-Failed-Recipients: dead@dojo.com\r\n',
          '',
        ),
      ),
    ).toEqual([]);
  });

  it('reads every failed recipient of a remote server notice', () => {
    const notice = [
      'From: postmaster@outlook.com',
      'Subject: Undeliverable: hello',
      '',
      'Reporting-MTA: dns;BN8PR.prod.outlook.com',
      '',
      'Final-Recipient: rfc822;Old@Dojo.com',
      'Action: failed',
      'Status: 5.1.10',
      '',
      'Final-Recipient: rfc822;<kids@dojo.com>',
      'Action: failed',
      'Status: 5.4.1',
    ].join('\n');
    expect(parseBounce(notice).map((b) => [b.address, b.statusCode])).toEqual([
      ['old@dojo.com', '5.1.10'],
      ['kids@dojo.com', '5.4.1'],
    ]);
  });

  it('falls back to X-Failed-Recipients when there is no delivery-status part', () => {
    const notice = [
      'From: Mail Delivery System <MAILER-DAEMON@mx.host>',
      'X-Failed-Recipients: a@x.com,',
      ' b@y.com',
      'Subject: Mail delivery failed: returning message to sender',
      '',
      'This message was created automatically by mail delivery software.',
      '  a@x.com',
      '    host mx.x.com: 550 5.1.1 <a@x.com>: Recipient address rejected',
    ].join('\n');
    expect(parseBounce(notice).map((b) => b.address)).toEqual(['a@x.com', 'b@y.com']);
    expect(parseBounce(notice)[0]!.statusCode).toBe('5.1.1');
  });

  it('finds nothing in an ordinary email', () => {
    expect(parseBounce('From: owner@dojo.com\r\nSubject: Re: hi\r\n\r\nSounds good!')).toEqual([]);
  });
});

describe('EmailSuppressionService', () => {
  it('records each hard bounce once and reads from where the last check ended', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          raw: Buffer.from(GMAIL_BOUNCE).toString('base64url'),
          internalDate: '1765300000000',
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetch);
    const prisma = {
      googleSheetsConnection: {
        findMany: vi.fn().mockResolvedValue([
          {
            userId: 'u1',
            portal: 'default',
            scopes: 'openid https://www.googleapis.com/auth/gmail.readonly',
          },
          {
            userId: 'u2',
            portal: 'default',
            scopes: 'openid https://www.googleapis.com/auth/gmail.send',
          },
        ]),
      },
      emailSuppression: {
        upsert: vi.fn().mockResolvedValue({ gmailMessageId: 'm1' }),
        findMany: vi.fn().mockResolvedValue([{ address: 'dead@dojo.com' }]),
      },
    };
    const sheets = { getAccessToken: vi.fn().mockResolvedValue('token') };
    const store = new Map<string, string>([['email-bounces:cursor:u1:default', '1765000000']]);
    const redis = {
      client: {
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => void store.set(k, v)),
      },
    };
    const service = new EmailSuppressionService(prisma as never, sheets as never, redis as never);
    const now = new Date('2026-12-09T12:00:00Z');
    await service.scan(now);

    // Only the connection that may read mail is checked, from the cursor less an hour.
    expect(sheets.getAccessToken).toHaveBeenCalledTimes(1);
    const listUrl = new URL(String(fetch.mock.calls[0]![0]));
    expect(listUrl.searchParams.get('q')).toBe(
      'from:(mailer-daemon OR postmaster) after:1764996400',
    );
    expect(prisma.emailSuppression.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_address: { userId: 'u1', address: 'dead@dojo.com' } },
        update: {},
      }),
    );
    expect(store.get('email-bounces:cursor:u1:default')).toBe(
      String(Math.floor(now.getTime() / 1000)),
    );
    expect(await service.suppressed('u1')).toEqual(new Set(['dead@dojo.com']));
  });
});

// ── Meta-ad sequence ────────────────────────────────────────────────────────

describe('Meta-ad sequence recipients', () => {
  const outreach = (over: Partial<MetaAdOutreach> = {}): MetaAdOutreach =>
    ({
      id: 'o1',
      userId: 'u1',
      spreadsheetId: 'us-sheet',
      sheetId: 1,
      sheetTitle: 'Texas',
      schoolTitle: 'Seven Star Martial Arts',
      schoolKey: 'k',
      status: 'PENDING',
      emailTo: 'info@sevenstarma.com',
      rowData: { title: 'Seven Star Martial Arts', phonenumber: '+1 512-555-0100' },
      ad: {
        adId: '1',
        advertiserName: 'Seven Star Martial Arts',
        status: 'ACTIVE',
        startedAt: '2026-08-27',
        endedAt: null,
        observedAt: new Date().toISOString(),
        adText: 'Classes for ages 4 and up.',
        adCta: 'Sign Up',
        adLink: 'sevenstarma.com',
        adCount: 1,
        schoolFacebookUrl: 'https://facebook.com/sevenstar',
      },
      profile: null,
      timeZone: 'America/Chicago',
      step: 2,
      dueAt: new Date(),
      firstSentAt: new Date(Date.now() - 3 * 86400_000),
      lastSentAt: null,
      emailsSent: 1,
      attempts: 0,
      error: null,
      checkAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...over,
    }) as MetaAdOutreach;

  function service(o: MetaAdOutreach, send: ReturnType<typeof vi.fn>) {
    const prisma = {
      metaAdEvidence: { findMany: vi.fn().mockResolvedValue([]) },
      metaAdOutreach: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([o]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(0),
      },
      emailFinderRow: {
        findMany: vi.fn().mockResolvedValue([
          { input: { title: 'Seven Star Martial Arts' }, email: 'kathy@gmail.com' },
          { input: { title: 'Other Dojo' }, email: 'x@other.com' },
        ]),
      },
    };
    const sheets = {
      /** The martial-arts workbook: its own account sends its advertisers' email. */
      portalForSpreadsheet: vi.fn().mockReturnValue('default'),
      currentRows: vi.fn().mockResolvedValue([
        {
          title: 'Seven Star Martial Arts',
          phonenumber: '+1 512-555-0100',
          email: 'info@sevenstarma.com, desk@sevenstarma.com',
        },
      ]),
    };
    const gmail = { send, hasReplyFrom: vi.fn().mockResolvedValue(false) };
    const cfg = { conquestSheetId: 'us-sheet', ukSheetId: 'uk-sheet' };
    return {
      svc: new MetaAdOutreachService(
        prisma as never,
        sheets as never,
        gmail as never,
        {} as never,
        cfg as never,
        { stateFor: vi.fn().mockResolvedValue({ kind: 'none' }) } as never,
      ),
      prisma,
      gmail,
    };
  }

  it('adds addresses found since the first email before the next one goes', async () => {
    const send = vi.fn().mockResolvedValue('m1');
    const { svc, prisma } = service(outreach(), send);
    await svc.sweep(new Date());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toBe(
      'info@sevenstarma.com, desk@sevenstarma.com, kathy@gmail.com',
    );
    expect(send.mock.calls[0]![4]).toEqual({
      source: 'meta-ad',
      refId: 'o1',
      step: 2,
      // The workbook's own account sends, so the message leaves from it.
      portal: 'default',
    });
    expect(prisma.metaAdOutreach.update).toHaveBeenCalledWith({
      where: { id: 'o1' },
      data: { emailTo: 'info@sevenstarma.com, desk@sevenstarma.com, kathy@gmail.com' },
    });
  });

  it('waits for the recipient budget without using up an attempt', async () => {
    const retryAt = new Date(Date.now() + 5 * 3600_000);
    const send = vi.fn().mockRejectedValue(new GmailBudgetError('budget', retryAt));
    const { svc, prisma } = service(outreach({ attempts: 1 }), send);
    await svc.sweep(new Date());
    const last = prisma.metaAdOutreach.update.mock.calls.at(-1)![0];
    expect(last.data).toMatchObject({ status: 'PENDING', attempts: 1, error: 'budget' });
    expect(last.data.dueAt.getTime()).toBeGreaterThanOrEqual(retryAt.getTime());
  });

  it('stops as BOUNCED when every address bounced', async () => {
    const send = vi
      .fn()
      .mockRejectedValue(new NoDeliverableRecipientError(['info@sevenstarma.com']));
    const { svc, prisma } = service(outreach(), send);
    await svc.sweep(new Date());
    expect(prisma.metaAdOutreach.update.mock.calls.at(-1)![0].data).toMatchObject({
      status: 'BOUNCED',
      dueAt: null,
    });
  });
});
