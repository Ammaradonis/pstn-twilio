/**
 * The worker result contract, as the API enforces it.
 *
 * Enrichment rows succeed on social links alone, so they are the one case where
 * FOUND carries no email. The API used to reject those with
 * "results.0: FOUND requires email", which silently discarded every enrichment
 * result that had actually found something.
 */
import { describe, expect, it } from 'vitest';

import { finderResultsSchema } from './sheets.controller';

const base = {
  id: '11111111-1111-4111-8111-111111111111',
  leaseToken: '22222222-2222-4222-8222-222222222222',
  researchComplete: true,
};

const enrichment = { facebookUrl: 'https://www.facebook.com/dojo' };

describe('email finder worker results', () => {
  it('accepts every address the worker found for a school', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [
        {
          ...base,
          status: 'FOUND',
          email: 'info@dojo.com, owner@gmail.com,  INFO@dojo.com',
          mode: 'EMAIL',
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.results[0]!.email).toBe('info@dojo.com, owner@gmail.com');
  });

  it('keeps the addresses of a list and drops whatever else is in it', () => {
    // A rejected result is researched again and rejected again, round after
    // round, so one odd part no longer throws the good addresses away.
    for (const [email, kept] of [
      ['info@dojo.com, call us', 'info@dojo.com'],
      ['info@dojo.com; owner@gmail.com', 'info@dojo.com, owner@gmail.com'],
      ["info@dojo.com, o'brien@dojo.com", 'info@dojo.com'],
    ] as const) {
      const parsed = finderResultsSchema.safeParse({
        results: [{ ...base, status: 'FOUND', email, mode: 'EMAIL' }],
      });
      expect(parsed.success, email).toBe(true);
      if (parsed.success) expect(parsed.data.results[0]!.email, email).toBe(kept);
    }
  });

  it('rejects a list with no address in it', () => {
    for (const email of [',', 'call us', 'Bcc: x', '"Boss" <>']) {
      const parsed = finderResultsSchema.safeParse({
        results: [{ ...base, status: 'FOUND', email, mode: 'EMAIL' }],
      });
      expect(parsed.success, email).toBe(false);
    }
  });

  it('accepts a list longer than the column: the service keeps what fits', () => {
    const many = Array.from({ length: 120 }, (_, i) => `coach${i}@dojo-with-a-long-name.com`);
    const parsed = finderResultsSchema.safeParse({
      results: [{ ...base, status: 'FOUND', email: many.join(', '), mode: 'EMAIL' }],
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts a DEEPEN result', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [{ ...base, status: 'FOUND', email: 'coach@gmail.com', mode: 'DEEPEN' }],
    });
    expect(parsed.success).toBe(true);
    expect(
      finderResultsSchema.safeParse({
        results: [{ ...base, status: 'FOUND', email: null, mode: 'DEEPEN' }],
      }).success,
    ).toBe(false);
  });

  it('accepts an ENRICH result that found socials but no email', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [{ ...base, status: 'FOUND', email: null, enrichment, mode: 'ENRICH' }],
    });
    expect(parsed.success).toBe(true);
  });

  it('still rejects a FOUND address result with no email', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [{ ...base, status: 'FOUND', email: null, mode: 'EMAIL' }],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => i.message)).toContain('FOUND requires email');
    }
  });

  it('rejects an ENRICH FOUND that carries no social link', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [{ ...base, status: 'FOUND', email: null, mode: 'ENRICH' }],
    });
    expect(parsed.success).toBe(false);
  });

  it('defaults to the address rules when a worker sends no mode', () => {
    // An older worker, so nothing that used to pass starts failing.
    expect(
      finderResultsSchema.safeParse({
        results: [{ ...base, status: 'FOUND', email: 'owner@dojo.org' }],
      }).success,
    ).toBe(true);
    expect(
      finderResultsSchema.safeParse({ results: [{ ...base, status: 'FOUND', email: null }] })
        .success,
    ).toBe(false);
  });

  it('accepts a PROFILE result: facts, no email', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [
        {
          ...base,
          mode: 'PROFILE',
          status: 'FOUND',
          email: null,
          profile: {
            programs: ['kids karate'],
            instructors: ['Sensei John Smith'],
            days: ['Tuesday'],
            times: ['5–6pm'],
          },
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects a PROFILE FOUND that carries no facts', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [{ ...base, mode: 'PROFILE', status: 'FOUND', email: null }],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => i.message)).toContain(
        'A profile FOUND needs the facts it found',
      );
    }
  });

  it('accepts a Phone Hunter result: numbers, no email', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [
        {
          ...base,
          mode: 'PHONE',
          status: 'FOUND',
          email: null,
          phones: ['+15127190123', '(512) 719-0456'],
        },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.results[0]!.phones).toEqual(['+15127190123', '(512) 719-0456']);
    }
  });

  it('rejects a PHONE FOUND that carries no number', () => {
    const parsed = finderResultsSchema.safeParse({
      results: [{ ...base, mode: 'PHONE', status: 'FOUND', email: null, phones: [] }],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => i.message)).toContain(
        'A phone FOUND needs at least one number',
      );
    }
  });

  it('accepts a PHONE row that found nothing new', () => {
    expect(
      finderResultsSchema.safeParse({
        results: [{ ...base, mode: 'PHONE', status: 'NOT_FOUND', email: null }],
      }).success,
    ).toBe(true);
  });

  it('rounds a fractional retryAfter instead of rejecting the result', () => {
    // The worker's phone pause is time arithmetic; requiring an integer threw
    // away every deferred row ("results.0.retryAfter: Expected integer").
    const parsed = finderResultsSchema.safeParse({
      results: [
        { ...base, status: 'RETRY', researchComplete: false, retryAfter: 21819.450847148895 },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.results[0]?.retryAfter).toBe(21819);
  });

  it('still refuses a retryAfter outside the queue window', () => {
    for (const retryAfter of [0, 59.4, 86400.6, Number.POSITIVE_INFINITY]) {
      expect(
        finderResultsSchema.safeParse({
          results: [{ ...base, status: 'RETRY', researchComplete: false, retryAfter }],
        }).success,
      ).toBe(false);
    }
  });
});
