import { createHash, createHmac } from 'node:crypto';
import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';

import type { SignedApiClient } from './api-client';
import { r2Configured, type AgentConfig } from './config';

/**
 * Durable recording spool → object storage → verified hand-off.
 *
 * The rule this file exists to enforce: **write to the spool, upload, verify, then
 * delete.** A recording is never unlinked before the API has confirmed that the
 * stored object's size matches what was uploaded, because the alternative is losing
 * a call recording to a transient storage error.
 *
 * Signature V4 is implemented here rather than pulled in as a dependency so the
 * agent has no install step on the media-server host.
 */

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

export interface RecordingUploaderDeps {
  api: SignedApiClient;
  config: AgentConfig;
  log: (message: string) => void;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface UploadOutcome {
  uploaded: number;
  verified: number;
  failed: number;
  skipped: number;
}

export class RecordingUploader {
  constructor(private readonly deps: RecordingUploaderDeps) {}

  async sweep(): Promise<UploadOutcome> {
    const outcome: UploadOutcome = { uploaded: 0, verified: 0, failed: 0, skipped: 0 };
    if (!r2Configured(this.deps.config)) {
      // Reported once per sweep rather than silently ignored: an operator who has
      // not configured R2 should see that recordings are accumulating.
      this.deps.log('R2 is not configured; recordings stay in the local spool.');
      return outcome;
    }

    let entries: string[];
    try {
      entries = await readdir(this.deps.config.spoolDir);
    } catch {
      return outcome;
    }

    for (const entry of entries) {
      if (!entry.endsWith('.wav')) {
        outcome.skipped += 1;
        continue;
      }
      const path = join(this.deps.config.spoolDir, entry);
      // One bad file must not stop the sweep.
      try {
        const result = await this.uploadOne(path, entry);
        if (result === 'verified') outcome.verified += 1;
        else if (result === 'uploaded') outcome.uploaded += 1;
        else outcome.failed += 1;
      } catch (error) {
        outcome.failed += 1;
        this.deps.log(
          `Recording ${entry} failed: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      }
    }
    return outcome;
  }

  private async uploadOne(path: string, name: string): Promise<'verified' | 'uploaded' | 'failed'> {
    const info = await stat(path);
    if (info.size === 0) return 'failed';

    const body = await readFile(path);
    const key = this.objectKey(name);

    const put = await this.putObject(key, body);
    if (!put.ok) {
      this.deps.log(`Upload failed for ${name}: ${put.error ?? 'unknown'}`);
      return 'failed';
    }

    // The provider recording id is the file name without its extension. The dialplan
    // names the file after the channel UUID, which is what the API correlates on.
    const providerRecordingId = name.replace(/\.wav$/, '');
    const confirmed = await this.deps.api.post<{ verified: boolean; reason?: string }>(
      '/api/softphone/bridge/recordings/confirm',
      {
        providerRecordingId,
        providerCallId: providerRecordingId.split('-')[0] ?? null,
        spoolPath: relative(this.deps.config.spoolDir, path),
        sizeBytes: body.length,
        channels: 2,
      },
    );

    if (!confirmed.ok || confirmed.data?.verified !== true) {
      this.deps.log(
        `Recording ${name} uploaded but NOT verified (${confirmed.data?.reason ?? confirmed.error ?? 'unknown'}); keeping the local file.`,
      );
      return 'uploaded';
    }

    // Verified: only now is it safe to remove the local copy.
    await unlink(path).catch(() => undefined);
    return 'verified';
  }

  /** Deterministic key so a retried upload overwrites rather than duplicates. */
  private objectKey(name: string): string {
    const now = (this.deps.now ?? (() => new Date()))();
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const safe = name.replace(/[^A-Za-z0-9_.-]/g, '');
    return `${this.deps.config.r2.prefix}/${now.getUTCFullYear()}/${month}/${safe}`;
  }

  private async putObject(key: string, body: Buffer): Promise<{ ok: boolean; error?: string }> {
    const { accountId, bucket, accessKeyId, secretAccessKey } = this.deps.config.r2;
    if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
      return { ok: false, error: 'R2 is not fully configured' };
    }

    const fetchImpl = this.deps.fetchImpl ?? fetch;
    const now = (this.deps.now ?? (() => new Date()))();
    const host = `${accountId}.r2.cloudflarestorage.com`;
    const path = `/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
    const payloadHash = sha256Hex(body);

    const headers = signV4({
      method: 'PUT',
      host,
      path,
      payloadHash,
      region: 'auto',
      service: 's3',
      accessKeyId,
      secretAccessKey,
      now,
      extraHeaders: { 'content-type': 'audio/wav' },
    });

    try {
      const response = await fetchImpl(`https://${host}${path}`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'audio/wav' },
        body: new Uint8Array(body),
      });
      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status}` };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'network error' };
    }
  }
}

// ---------------------------------------------------------------------------
// Signature V4 (PUT only, single chunk, no session token)
// ---------------------------------------------------------------------------

export interface V4Input {
  method: string;
  host: string;
  path: string;
  payloadHash: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
  extraHeaders?: Record<string, string>;
}

export function signV4(input: V4Input): Record<string, string> {
  const amzDate = input.now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);

  const headers: Record<string, string> = {
    host: input.host,
    'x-amz-content-sha256': input.payloadHash,
    'x-amz-date': amzDate,
    ...input.extraHeaders,
  };

  const sortedKeys = Object.keys(headers)
    .map((key) => key.toLowerCase())
    .sort();
  const canonicalHeaders = sortedKeys.map((key) => `${key}:${headers[key]!.trim()}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    input.method,
    input.path,
    '',
    canonicalHeaders,
    signedHeaders,
    input.payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const signingKey = deriveKey(input.secretAccessKey, dateStamp, input.region, input.service);
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function deriveKey(
  secret: string,
  dateStamp: string,
  region: string,
  service: string,
): Buffer {
  const kDate = createHmac('sha256', `AWS4${secret}`).update(dateStamp).digest();
  const kRegion = createHmac('sha256', kDate).update(region).digest();
  const kService = createHmac('sha256', kRegion).update(service).digest();
  return createHmac('sha256', kService).update('aws4_request').digest();
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export { EMPTY_SHA256 };
