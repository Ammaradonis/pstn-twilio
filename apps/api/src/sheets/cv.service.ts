/**
 * The CV every job-application email attaches.
 *
 * The sheet holds the facts; Drive holds the document. The operator keeps one
 * Google Doc per business in the folder "CV", named "<title>.CV" so the name is
 * the personalisation. When a business has no Doc yet, the template
 * "{{title}}.CV" is copied to that name first — so the file exists, keeps the
 * template's layout, and can be edited by hand before or after the first send.
 *
 * The PDF is exported from the current revision every time (cached by
 * `modifiedTime`), so an edit made this morning is in the attachment sent this
 * afternoon. Nothing here writes into the document itself: the body is the
 * operator's, we only name the copy.
 */

import { Injectable, Logger } from '@nestjs/common';

import { SheetsService } from './sheets.service';

/**
 * The CV lives in the job portal's Drive, so every Drive call here uses that
 * community's Google account (aalkheder94@gmail.com) whatever page or job asked
 * for the PDF — the martial-arts account has no CV folder and no business
 * exporting one of its files into a job application.
 */
const CV_PORTAL = 'magenta' as const;

const DRIVE = 'https://www.googleapis.com/drive/v3/files';
/** The folder the CV documents live in. */
const CV_FOLDER = 'CV';
/** The Doc that is copied for a business that has no CV of its own yet. */
const CV_TEMPLATE = '{{title}}.CV';
/** Exported PDFs kept in memory: a run sends three emails to the same business. */
const CACHE_LIMIT = 40;

export interface CvPdf {
  /** The name the attachment carries, "<title>.pdf". */
  filename: string;
  pdf: Buffer;
  /** True when the Doc was copied from the template in this call. */
  created: boolean;
  /** False when the template was attached because it has no per-business copy. */
  personalised: boolean;
  docName: string;
}

interface DriveFile {
  id: string;
  name: string;
  modifiedTime?: string;
}

/** A Google Doc name Drive will accept, with the ".CV" the operator uses. */
export function cvDocName(title: string): string {
  const clean = title
    // Control characters are what makes Drive refuse a name; replacing them is
    // the point, so the range is deliberate.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    // Drive refuses a slash in a name, and a business called "A / B" is one name.
    .replace(/[/\\]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return `${clean || 'Bewerbung'}.CV`;
}

@Injectable()
export class CvService {
  private readonly logger = new Logger(CvService.name);
  private readonly folderIds = new Map<string, string>();
  private readonly cache = new Map<string, Buffer>();

  constructor(private readonly sheets: SheetsService) {}

  /**
   * The PDF of this business's CV, copying the template into place first when
   * the operator has not made one yet. A copy is never overwritten.
   */
  async pdfFor(userId: string, title: string): Promise<CvPdf> {
    const docName = cvDocName(title);
    const folderId = await this.cvFolder(userId);

    let doc = await this.findDoc(userId, docName, folderId);
    let created = false;
    if (!doc) {
      doc = await this.copyTemplate(userId, docName, folderId);
      created = true;
    }
    if (!doc) {
      // No per-business Doc and no template either: the one CV we do have is
      // still the right thing to attach, and the caller is told it is generic.
      const template = await this.findDoc(userId, CV_TEMPLATE, folderId);
      if (!template) {
        throw new Error(
          `No CV found: neither "${docName}" nor the template "${CV_TEMPLATE}" is in the Drive folder "${CV_FOLDER}".`,
        );
      }
      this.logger.warn(`Attaching the CV template for "${title}": no "${docName}" yet.`);
      return {
        filename: `${cvDocName(title).replace(/\.CV$/, '')}.pdf`,
        pdf: await this.exportPdf(userId, template),
        created: false,
        personalised: false,
        docName: template.name,
      };
    }

    return {
      filename: `${docName.replace(/\.CV$/, '')}.pdf`,
      pdf: await this.exportPdf(userId, doc),
      created,
      personalised: true,
      docName: doc.name,
    };
  }

  // ── Drive ─────────────────────────────────────────────────────────────────

  /** The id of the "CV" folder, looked up once per process. */
  private async cvFolder(userId: string): Promise<string> {
    const cached = this.folderIds.get(userId);
    if (cached) return cached;
    const query = [
      "mimeType='application/vnd.google-apps.folder'",
      `name='${escapeQuery(CV_FOLDER)}'`,
      'trashed=false',
    ].join(' and ');
    const found = await this.list(userId, query, 'files(id,name)');
    const folder = found[0];
    if (!folder) {
      throw new Error(
        `The Drive folder "${CV_FOLDER}" was not found. Create it and put the CV template "${CV_TEMPLATE}" inside it.`,
      );
    }
    this.folderIds.set(userId, folder.id);
    return folder.id;
  }

  /** The Doc with this exact name inside the CV folder, or null. */
  private async findDoc(userId: string, name: string, folderId: string): Promise<DriveFile | null> {
    const query = [
      "mimeType='application/vnd.google-apps.document'",
      `name='${escapeQuery(name)}'`,
      `'${folderId}' in parents`,
      'trashed=false',
    ].join(' and ');
    const found = await this.list(userId, query, 'files(id,name,modifiedTime)');
    // Newest wins if the operator has two with the same name.
    return (
      found.sort((a, b) => (b.modifiedTime ?? '').localeCompare(a.modifiedTime ?? ''))[0] ?? null
    );
  }

  /** files.copy: the template keeps its layout, the copy carries the name. */
  private async copyTemplate(
    userId: string,
    name: string,
    folderId: string,
  ): Promise<DriveFile | null> {
    const template = await this.findDoc(userId, CV_TEMPLATE, folderId);
    if (!template) return null;
    const token = await this.sheets.getAccessToken(userId, CV_PORTAL);
    const res = await fetch(
      `${DRIVE}/${encodeURIComponent(template.id)}/copy?fields=id,name,modifiedTime`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        // Explicit parent: the copy belongs beside the template, in "CV".
        body: JSON.stringify({ name, parents: [folderId] }),
      },
    );
    const body = (await res.json().catch(() => ({}))) as DriveFile & {
      error?: { message?: string };
    };
    if (!res.ok || !body.id) {
      throw new Error(`Copying the CV template failed: ${body.error?.message ?? res.status}`);
    }
    this.logger.log(`CV "${name}" created from the template.`);
    return { id: body.id, name: body.name ?? name, modifiedTime: body.modifiedTime };
  }

  /** Drive's export: the only way a Google Doc becomes a PDF. */
  private async exportPdf(userId: string, doc: DriveFile): Promise<Buffer> {
    const key = `${doc.id}:${doc.modifiedTime ?? ''}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const token = await this.sheets.getAccessToken(userId, CV_PORTAL);
    const res = await fetch(
      `${DRIVE}/${encodeURIComponent(doc.id)}/export?mimeType=application/pdf`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!res.ok) {
      const detail = res.status === 403 ? ' (reconnect Google: the Drive permission is new)' : '';
      throw new Error(`Exporting "${doc.name}" as PDF failed: HTTP ${res.status}${detail}`);
    }
    const pdf = Buffer.from(await res.arrayBuffer());
    if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new Error(`Exporting "${doc.name}" did not return a PDF.`);
    }
    if (this.cache.size >= CACHE_LIMIT) this.cache.clear();
    this.cache.set(key, pdf);
    return pdf;
  }

  private async list(userId: string, q: string, fields: string): Promise<DriveFile[]> {
    const token = await this.sheets.getAccessToken(userId, CV_PORTAL);
    const url = new URL(DRIVE);
    url.searchParams.set('q', q);
    url.searchParams.set('fields', fields);
    url.searchParams.set('pageSize', '20');
    url.searchParams.set('supportsAllDrives', 'true');
    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
    const body = (await res.json().catch(() => ({}))) as {
      files?: DriveFile[];
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(`Drive search failed: ${body.error?.message ?? res.status}`);
    }
    return body.files ?? [];
  }
}

/** A Drive query string: a single quote inside a name would end it. */
function escapeQuery(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}
