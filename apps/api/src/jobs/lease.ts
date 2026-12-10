import { JOB_LEASE_MS, type JobHost } from '@pstn-twilio/shared';

/** A job's lease as stored in app_settings (`jobs.lease.<job>`). */
export interface StoredLease {
  host: JobHost | null;
  until: string | null;
  prev: JobHost | null;
}

export const NO_LEASE: StoredLease = { host: null, until: null, prev: null };

export interface LeaseDecision {
  granted: boolean;
  /** The lease to store (unchanged when not granted). */
  next: StoredLease;
  /** When the lease was just taken over: the host that had it last. */
  takenFrom: JobHost | null;
  reason: string;
}

const HOST_NAME: Record<JobHost, string> = { pc: 'the PC', server: 'the server' };

export function hostName(host: JobHost): string {
  return HOST_NAME[host];
}

function live(lease: StoredLease, now: Date): boolean {
  return Boolean(lease.host && lease.until && Date.parse(lease.until) > now.getTime());
}

/**
 * Whether `host` may run the job now. Only the host the switch names can get the
 * lease, and only once the other host has let go of it or stopped renewing it, so
 * the job never runs in two places at once.
 */
export function decideLease(
  stored: StoredLease | null,
  host: JobHost,
  runOn: JobHost,
  now: Date,
  leaseMs = JOB_LEASE_MS,
): LeaseDecision {
  const lease = stored ?? NO_LEASE;
  if (host !== runOn) {
    return {
      granted: false,
      next: lease,
      takenFrom: null,
      reason: `Switched to ${hostName(runOn)}.`,
    };
  }
  const until = new Date(now.getTime() + leaseMs).toISOString();
  if (lease.host === host && live(lease, now)) {
    return { granted: true, next: { ...lease, until }, takenFrom: null, reason: 'Renewed.' };
  }
  if (lease.host && lease.host !== host && live(lease, now)) {
    return {
      granted: false,
      next: lease,
      takenFrom: null,
      reason: `Waiting for ${hostName(lease.host)} to stop it (its lease runs to ${lease.until}).`,
    };
  }
  // Free, or its holder stopped renewing. The host it comes from is the last one
  // that ran the job: the current holder if it lapsed, else the one that released it.
  const last = lease.host ?? lease.prev;
  return {
    granted: true,
    next: { host, until, prev: last },
    takenFrom: last && last !== host ? last : null,
    reason: last && last !== host ? `Taken over from ${hostName(last)}.` : 'Started.',
  };
}

/** Let go of the lease, if `host` holds it. */
export function releaseLease(stored: StoredLease | null, host: JobHost): StoredLease | null {
  const lease = stored ?? NO_LEASE;
  if (lease.host !== host) return null;
  return { host: null, until: null, prev: host };
}

export function parseLease(value: unknown): StoredLease {
  if (!value || typeof value !== 'object') return NO_LEASE;
  const v = value as Record<string, unknown>;
  const host = (h: unknown): JobHost | null => (h === 'pc' || h === 'server' ? h : null);
  return {
    host: host(v.host),
    until: typeof v.until === 'string' ? v.until : null,
    prev: host(v.prev),
  };
}
