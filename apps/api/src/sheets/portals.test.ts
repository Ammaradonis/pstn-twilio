/**
 * Two Google accounts, one per portal.
 *
 * The bug this guards against: the app held ONE connection per user, so
 * connecting the second Google account overwrote the first one's refresh token
 * and every job pointing at the other account's workbook started failing with
 * Google's "The caller does not have permission". Now each portal keeps its own
 * client and token, every spreadsheet operation picks the account that can open
 * the file, and a file nobody can open says so in words the user can act on.
 */
import type { SheetsPortal } from '@pstn-twilio/shared';
import { describe, expect, it, vi } from 'vitest';

import { EmailFinderService } from './email-finder.service';
import { GmailService } from './gmail.service';
import type { SheetsConfig } from './sheets.config';
import {
  NO_ACCESS_MESSAGE,
  SheetsService,
  SheetsUnavailableError,
  isNoAccessError,
  portalOf,
} from './sheets.service';

const JOB_SHEET = 'job-workbook';

function config(jobSheetId = JOB_SHEET) {
  return {
    jobSheetId,
    conquestSheetId: 'us-conquest',
    client: (portal: SheetsPortal) => ({
      portal,
      label: portal === 'magenta' ? 'Job Portal' : 'Martial Arts',
      purpose: '',
      expectedEmail:
        portal === 'magenta' ? 'aalkheder94@gmail.com' : 'ammar.webalchemist@gmail.com',
      projectId: null,
      redirectUri: 'https://api.example/webhooks/google-sheets/oauth/callback',
    }),
    missing: () => [],
    isConfigured: () => true,
    tokenEncryptionKey: 'k',
    stateSigningSecret: 's',
  } as unknown as SheetsConfig;
}

/** A Prisma double whose connections are exactly `portals`. */
function prismaWith(portals: SheetsPortal[]) {
  return {
    googleSheetsConnection: {
      findUnique: async (args: { where: { userId_portal?: { portal: SheetsPortal } } }) => {
        const portal = args.where.userId_portal?.portal;
        if (!portal || !portals.includes(portal)) return null;
        return { id: `conn-${portal}`, portal, googleEmail: `${portal}@example.com` };
      },
      findMany: async () =>
        portals.map((portal) => ({
          id: `conn-${portal}`,
          portal,
          googleEmail: `${portal}@example.com`,
        })),
    },
  };
}

/** A SheetsService whose tokens are named after their portal. */
function service(portals: SheetsPortal[] = ['default', 'magenta'], jobSheetId = JOB_SHEET) {
  const svc = new SheetsService(prismaWith(portals) as never, config(jobSheetId), {} as never);
  vi.spyOn(svc, 'getAccessToken').mockImplementation(async (_userId, portal = 'default') => {
    if (!portals.includes(portal)) {
      throw new SheetsUnavailableError(`not connected: ${portal}`, 'not-connected');
    }
    return `token-${portal}`;
  });
  return svc;
}

const refusal = (message = 'The caller does not have permission') =>
  new SheetsUnavailableError(`Google API error (list tabs): ${message}`, 'no-access');

describe('which Google account works a spreadsheet', () => {
  it('sends the job-application workbook to the job portal, everything else to martial arts', () => {
    const svc = service();
    expect(svc.portalForSpreadsheet('u1', JOB_SHEET)).toBe('magenta');
    expect(svc.portalForSpreadsheet('u1', 'us-conquest')).toBe('default');
  });

  it('opens the job workbook with the job portal token', async () => {
    const svc = service();
    const probe = vi.fn(async (token: string) => `read with ${token}`);
    const open = await svc.openSpreadsheet('u1', JOB_SHEET, probe);
    expect(open.portal).toBe('magenta');
    expect(open.result).toBe('read with token-magenta');
    expect(open.connection.portal).toBe('magenta');
  });

  it('falls back to the other account when the first cannot open the file', async () => {
    const svc = service();
    const probe = vi.fn(async (token: string) => {
      if (token === 'token-default') throw refusal();
      return 'read';
    });
    const open = await svc.openSpreadsheet('u1', 'a-sheet-shared-with-the-job-account', probe);
    expect(open.portal).toBe('magenta');
    expect(probe).toHaveBeenCalledTimes(2);
    // Learned: the next call starts with the account that worked.
    expect(svc.portalForSpreadsheet('u1', 'a-sheet-shared-with-the-job-account')).toBe('magenta');
  });

  it('says the selected spreadsheet is out of reach when both accounts are refused', async () => {
    const svc = service();
    const probe = vi.fn(async () => {
      throw refusal();
    });
    await expect(svc.openSpreadsheet('u1', 'somebody-elses-sheet', probe)).rejects.toThrow(
      NO_ACCESS_MESSAGE,
    );
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('asks for the account that is not connected yet, not for another sheet', async () => {
    // Right after deploy only the job portal is connected. A martial-arts sheet
    // then fails under it, and the useful answer is "connect that account".
    const svc = service(['magenta']);
    await expect(
      svc.openSpreadsheet('u1', 'us-conquest', async () => {
        throw refusal();
      }),
    ).rejects.toThrow(/not connected for the Martial Arts account/);
  });

  it('names the connection to fix when no account is connected', async () => {
    const svc = service([]);
    await expect(svc.openSpreadsheet('u1', 'any-sheet', async () => 'never')).rejects.toThrow(
      /Google Sheets is not connected for the Martial Arts account \(ammar\.webalchemist@gmail\.com\)/,
    );
  });

  it('does not retry a real Google failure under the other account', async () => {
    const svc = service();
    const probe = vi.fn(async () => {
      throw new SheetsUnavailableError('Google API error (read sheet): quota exceeded');
    });
    await expect(svc.openSpreadsheet('u1', 'us-conquest', probe)).rejects.toThrow(/quota exceeded/);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('reports both connections, one line each', async () => {
    const svc = service(['magenta']);
    const status = await svc.status('u1');
    expect(status.portals.map((p) => [p.portal, p.label, p.connected, p.email])).toEqual([
      ['default', 'Martial Arts', false, null],
      ['magenta', 'Job Portal', true, 'magenta@example.com'],
    ]);
    // The flat fields still describe the martial-arts account, as before.
    expect(status.connected).toBe(false);
    expect(status.email).toBeNull();
  });
});

describe('Google refusals are translated for the user', () => {
  const respond = (status: number, body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status, json: async () => body }) as unknown as Response),
    );

  it('turns a 403 on a spreadsheet into the no-access reason', async () => {
    respond(403, {
      error: {
        code: 403,
        message: 'The caller does not have permission',
        status: 'PERMISSION_DENIED',
      },
    });
    const svc = service();
    const err = await svc
      .google('t', 'https://sheets.googleapis.com/v4/spreadsheets/x', 'read')
      .catch((e: unknown) => e);
    expect(isNoAccessError(err)).toBe(true);
  });

  it('turns a 404 into the no-access reason too: the file is not there for this account', async () => {
    respond(404, {
      error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
    });
    const svc = service();
    const err = await svc
      .google('t', 'https://sheets.googleapis.com/v4/spreadsheets/x', 'read')
      .catch((e: unknown) => e);
    expect(isNoAccessError(err)).toBe(true);
  });

  it('keeps a real failure as a failure', async () => {
    respond(500, { error: { code: 500, message: 'Backend error' } });
    const svc = service();
    const err = await svc
      .google('t', 'https://sheets.googleapis.com/v4/spreadsheets/x', 'read')
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/Backend error/);
    expect(isNoAccessError(err)).toBe(false);
  });

  it('asks for a reconnect when the grant itself is rejected', async () => {
    respond(401, {
      error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' },
    });
    const svc = service();
    await expect(
      svc.google('t', 'https://sheets.googleapis.com/v4/spreadsheets/x', 'read'),
    ).rejects.toThrow(/Reconnect in Settings/);
  });
});

describe('email leaves from the account that owns the push', () => {
  it('sends a job application from the job portal account', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({ ok: true, status: 200, json: async () => ({ id: 'm1' }) }) as unknown as Response,
      ),
    );
    const sheets = {
      getAccessToken: vi.fn(async () => 'job-token'),
      hasScope: vi.fn(async () => true),
    };
    const gmail = new GmailService(sheets as never);
    await gmail.send('u1', 'firma@example.at', 'Bewerbung', 'Text', {
      source: 'follow-up',
      refId: 'log1',
      step: 1,
      portal: 'magenta',
    });
    expect(sheets.getAccessToken).toHaveBeenCalledWith('u1', 'magenta');
  });

  it('defaults to the martial-arts account', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          ({ ok: true, status: 200, json: async () => ({ id: 'm2' }) }) as unknown as Response,
      ),
    );
    const sheets = { getAccessToken: vi.fn(async () => 't'), hasScope: vi.fn(async () => true) };
    await new GmailService(sheets as never).send('u1', 'a@b.co', 's', 'b');
    expect(sheets.getAccessToken).toHaveBeenCalledWith('u1', 'default');
  });
});

describe('the stored portal column is free text', () => {
  it('reads anything unknown as the martial-arts account', () => {
    expect(portalOf('magenta')).toBe('magenta');
    expect(portalOf('default')).toBe('default');
    expect(portalOf('something-else')).toBe('default');
    expect(portalOf(null)).toBe('default');
  });
});

describe('a finder job stops when its spreadsheet stops opening', () => {
  /** One finished row waiting to be written back, and a write that fails. */
  function finder(failure: Error) {
    const prisma = {
      emailFinderJob: {
        findUnique: async () => ({
          id: 'job',
          userId: 'u1',
          spreadsheetId: 'ss',
          sheetTitle: 'Texas',
          status: 'RUNNING',
          mode: 'EMAIL',
        }),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      emailFinderRow: {
        findMany: async () => [
          {
            id: 'r1',
            fingerprint: 'f',
            enrichment: null,
            email: 'owner@dojo.test',
            emailType: 'business',
            sourceUrl: 'https://dojo.test',
            decisionMaker: null,
            contactFormUrl: null,
            phones: null,
          },
        ],
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: async () => 0,
      },
    };
    const sheets = {
      openSpreadsheet: vi.fn(async () => {
        throw failure;
      }),
    };
    const svc = new EmailFinderService(prisma as never, sheets as never, {} as never, {} as never);
    return { svc, prisma };
  }

  it('cancels the job and keeps its rows unwritten instead of retrying forever', async () => {
    const { svc, prisma } = finder(new SheetsUnavailableError(NO_ACCESS_MESSAGE, 'no-access'));
    await svc.flush('job');

    expect(prisma.emailFinderJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ spreadsheetId: 'ss' }),
        data: expect.objectContaining({
          status: 'CANCELLED',
          note: expect.stringContaining('cannot access'),
        }),
      }),
    );
    // Nothing claims those rows as written: the research is still there to resume.
    expect(prisma.emailFinderRow.updateMany).not.toHaveBeenCalled();
  });

  it('still retries a real failure (this is not the no-access case)', async () => {
    const { svc, prisma } = finder(new Error('Google API error (read sheet): quota exceeded'));
    await expect(svc.flush('job')).rejects.toThrow(/quota exceeded/);
    expect(prisma.emailFinderJob.updateMany).not.toHaveBeenCalled();
  });
});
