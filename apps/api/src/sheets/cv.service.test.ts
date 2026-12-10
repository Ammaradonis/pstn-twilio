/**
 * The CV attachment: the per-business Doc is created from the template when it
 * does not exist yet, exported as a PDF, and attached to the email.
 */
import { describe, expect, it, vi } from 'vitest';

import { CvService, cvDocName } from './cv.service';
import { encodeMessage } from './gmail.service';
import type { SheetsService } from './sheets.service';

const TOKEN = 'token';
const sheets = { getAccessToken: vi.fn().mockResolvedValue(TOKEN) } as unknown as SheetsService;

interface Call {
  url: string;
  method: string;
  body?: unknown;
}

function driveStub(handlers: (call: Call) => unknown): { calls: Call[]; restore: () => void } {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const call: Call = { url, method: init?.method ?? 'GET', body: init?.body };
    calls.push(call);
    const answer = handlers(call);
    if (answer instanceof Response) return answer;
    if (typeof answer === 'string') return new Response(answer);
    const json = answer ?? {};
    return {
      ok: true,
      status: 200,
      json: async () => json,
      arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]).buffer,
    } as unknown as Response;
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

describe('the CV document name', () => {
  it('is the business title with the operator’s .CV suffix', () => {
    expect(cvDocName('Liesinger Bräu')).toBe('Liesinger Bräu.CV');
    expect(cvDocName('  Genuss  Treff   Rosenhügel ')).toBe('Genuss Treff Rosenhügel.CV');
    // Drive refuses a slash in a name; the business is still one name.
    expect(cvDocName('Café / Bar')).toBe('Café - Bar.CV');
  });
});

describe('CvService', () => {
  it('exports the business’s own CV without touching it', async () => {
    const stub = driveStub((call) => {
      if (call.url.includes('/export')) return '%PDF-1.4 fake';
      return { files: [{ id: 'cv-1', name: 'Amaraya.CV', modifiedTime: '2026-12-10T08:00:00Z' }] };
    });
    try {
      const cv = await new CvService(sheets).pdfFor('u1', 'Amaraya');
      expect(cv.personalised).toBe(true);
      expect(cv.created).toBe(false);
      expect(cv.filename).toBe('Amaraya.pdf');
      expect(cv.pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(stub.calls.some((c) => c.method === 'POST')).toBe(false);
    } finally {
      stub.restore();
    }
  });

  it('copies the template when the business has no CV yet', async () => {
    const stub = driveStub((call) => {
      if (call.url.includes('/export')) return '%PDF-1.4 fake';
      if (call.method === 'POST') {
        expect(JSON.parse(String(call.body))).toMatchObject({
          name: 'Amaraya.CV',
          parents: ['folder-cv'],
        });
        return { id: 'cv-new', name: 'Amaraya.CV', modifiedTime: '2026-12-11T09:00:00Z' };
      }
      // First the CV folder, then the business's Doc (absent), then the template.
      const q = decodeURIComponent(call.url);
      if (q.includes("name='Amaraya.CV'")) return { files: [] };
      if (q.includes("name='{{title}}.CV'")) {
        return {
          files: [{ id: 'tpl', name: '{{title}}.CV', modifiedTime: '2026-01-01T00:00:00Z' }],
        };
      }
      return { files: [{ id: 'folder-cv', name: 'CV' }] };
    });
    try {
      const cv = await new CvService(sheets).pdfFor('u1', 'Amaraya');
      expect(cv.created).toBe(true);
      expect(cv.personalised).toBe(true);
      expect(cv.filename).toBe('Amaraya.pdf');
    } finally {
      stub.restore();
    }
  });

  it('says what to do when neither the CV nor the folder exists', async () => {
    const stub = driveStub(() => ({ files: [] }));
    try {
      await expect(new CvService(sheets).pdfFor('u1', 'Amaraya')).rejects.toThrow(
        /Drive folder "CV" was not found/,
      );
    } finally {
      stub.restore();
    }
  });
});

describe('an email with the CV attached', () => {
  const pdf = Buffer.from('%PDF-1.4 cv bytes');
  const raw = encodeMessage(
    'office@amaraya.at, chef@amaraya.at',
    'Bewerbung als Küchenhilfe',
    'hallo\nich bin ammar',
    { filename: 'Amaraya.pdf', mimeType: 'application/pdf', content: pdf },
  );
  const message = Buffer.from(raw, 'base64url').toString('utf8');

  it('is multipart, with the text as one part and the PDF as the other', () => {
    expect(message).toContain('Content-Type: multipart/mixed; boundary="bestsoftphone-mixed-part"');
    expect(message).toContain('Content-Type: text/plain; charset=utf-8');
    expect(message).toContain('Content-Type: application/pdf; name="Amaraya.pdf"');
    expect(message).toContain('Content-Disposition: attachment; filename="Amaraya.pdf"');
    // Both bodies are base64 of what went in.
    expect(message).toContain(Buffer.from('hallo\nich bin ammar', 'utf8').toString('base64'));
    expect(message).toContain(pdf.toString('base64'));
    expect(message.trimEnd().endsWith('--bestsoftphone-mixed-part--')).toBe(true);
  });

  it('keeps the recipients where they were: first in To, the rest in Bcc', () => {
    expect(message).toContain('To: office@amaraya.at\r\n');
    expect(message).toContain('Bcc: chef@amaraya.at\r\n');
  });

  it('is still a single plain part when nothing is attached', () => {
    const plain = Buffer.from(encodeMessage('office@amaraya.at', 's', 'b'), 'base64url').toString(
      'utf8',
    );
    expect(plain).not.toContain('multipart');
    expect(plain).toContain('Content-Type: text/plain; charset=utf-8');
  });
});
