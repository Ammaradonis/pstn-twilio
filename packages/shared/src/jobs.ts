/**
 * The background jobs that run on the owner's PC, and where each one may run.
 *
 * The PC is the default home of every job. A job marked `serverCapable` can be
 * switched, on the Jobs dashboard, to the FreeSWITCH server (the Hetzner box),
 * which takes the memory load off the PC. Phone jobs stay on the PC: the Galaxy
 * A20e is plugged into it by USB.
 *
 * Exactly one host runs a job at a time. Each host's runner takes a short lease
 * from the API before it starts the job and renews it while the job runs; the
 * lease goes only to the host the switch names, and only once the other host has
 * let go of it (or its lease has run out).
 */

export const JOB_IDS = [
  'email-finder',
  'maps-refresh',
  'opening-hours',
  'meta-ads',
  'phone-jobs',
  'phone-google',
  'ig-dms',
  'ig-bio-links',
] as const;

/**
 * The jobs that drive the Galaxy A20e. Each one gets its own A20e switch on the
 * dashboard: off means the PC must not use the phone for that job, even though
 * the phone is plugged into the PC (which is why they are PC-only).
 */
export const PHONE_JOB_IDS = ['phone-jobs', 'phone-google', 'ig-dms', 'ig-bio-links'] as const;

export function isPhoneJob(id: string): boolean {
  return (PHONE_JOB_IDS as readonly string[]).includes(id);
}

export type JobId = (typeof JOB_IDS)[number];
export type JobHost = 'pc' | 'server';

export const JOB_HOSTS: readonly JobHost[] = ['pc', 'server'];

/** How long a lease lasts without a renewal. Runners renew every minute. */
export const JOB_LEASE_MS = 5 * 60_000;

export interface JobCatalogEntry {
  id: JobId;
  name: string;
  /** What the job does, in plain words. */
  does: string;
  /** When it runs. */
  schedule: string;
  serverCapable: boolean;
  /** What changes when it runs on the server. */
  serverNote?: string;
  /** Why it can only run on the PC. */
  pcOnlyReason?: string;
  /** The memory the server keeps free for it before starting it (MB). */
  serverMemoryMb?: number;
}

export const JOB_CATALOG: readonly JobCatalogEntry[] = [
  {
    id: 'email-finder',
    name: 'Email finder',
    does: 'Email hunting, Deepen, Phone Hunter (more phone numbers), socials (Business Profile, Facebook and Instagram pages) and the school facts behind the personalized Status summaries.',
    schedule: 'Always on; takes rows as the Dial page queues them',
    serverCapable: true,
    serverNote:
      'On the server it runs signed out: no Google, Facebook or Instagram login leaves the PC, so free Google search there mostly meets CAPTCHAs and pauses, and the Galaxy phone lookups are skipped. The phone parts (FB groups run, WhatsApp sender) keep running on the PC in a small phone-only process.',
    serverMemoryMb: 1800,
  },
  {
    id: 'maps-refresh',
    name: 'Maps refresh',
    does: 'Weekly Google Maps pass over the U.S. Conquest sheet: changed phone numbers (column G), websites, opening times and new schools.',
    schedule: 'Hourly check; a full pass takes days',
    serverCapable: true,
    serverNote: 'Same scraper, in a container on the server. Its progress moves with it.',
    serverMemoryMb: 1600,
  },
  {
    id: 'opening-hours',
    name: 'Opening hours',
    does: 'Fills the jsonOpeningHours column from Maps hours or the school website.',
    schedule: 'Every 6 hours, up to 2,000 websites a run',
    serverCapable: true,
    serverNote: 'Plain web requests; its website cache moves with it.',
    serverMemoryMb: 400,
  },
  {
    id: 'meta-ads',
    name: 'Meta ads',
    does: 'Searches the Meta Ad Library for schools that advertise, which starts the Meta-ad email sequence.',
    schedule: 'Hourly',
    serverCapable: true,
    serverNote:
      'On the server it searches signed out (the Facebook login stays on the PC), and it uploads the evidence that starts the Meta-ad emails but does not colour the matching rows blue. It keeps the school list it was handed (the PC refreshes that list weekly). Its search history moves with it.',
    serverMemoryMb: 1200,
  },
  {
    id: 'phone-jobs',
    name: 'Phone jobs (FB groups, WhatsApp)',
    does: 'The FB groups run and the WhatsApp sender, inside the email finder process on the PC.',
    schedule: 'When started from the Dial page or the WhatsApp panel',
    serverCapable: false,
    pcOnlyReason: 'They drive the Galaxy A20e, which is plugged into the PC by USB.',
  },
  {
    id: 'phone-google',
    name: 'Google searches (A20e)',
    does: "Free Google searches for the Phone Hunter and the email hunt, through the phone's home-screen widget (one Google account) and Chrome (another), alternating between them.",
    schedule: 'Always on, while the email finder researches',
    serverCapable: false,
    pcOnlyReason:
      'It searches through the Google and Chrome apps on the Galaxy A20e, plugged into the PC.',
  },
  {
    id: 'ig-dms',
    name: 'Instagram DMs',
    does: '@matboss_online DMs to the Texas leads, 50 a day.',
    schedule: 'Loop, 09:00–21:00 Central',
    serverCapable: false,
    pcOnlyReason: 'It drives the Instagram app on the Galaxy A20e, plugged into the PC by USB.',
  },
  {
    id: 'ig-bio-links',
    name: 'IG bio links',
    does: 'TRW bio-link scanner (started by hand with ig-bio-links.cmd).',
    schedule: 'By hand',
    serverCapable: false,
    pcOnlyReason: 'It uses the Instagram app and Chrome on the Galaxy A20e, plugged into the PC.',
  },
];

export function jobCatalogEntry(id: string): JobCatalogEntry | undefined {
  return JOB_CATALOG.find((job) => job.id === id);
}

export function isJobId(id: string): id is JobId {
  return (JOB_IDS as readonly string[]).includes(id);
}

/** What a host's runner reports about a job. */
export type JobRunState = 'running' | 'standing-by' | 'waiting' | 'stopped' | 'error';

export interface JobHostStatusDto {
  host: JobHost;
  state: JobRunState;
  detail: string | null;
  /** When the runner last reported. */
  at: string;
}

export interface JobLeaseDto {
  host: JobHost | null;
  until: string | null;
  /** The host that held it last. */
  prev: JobHost | null;
}

export interface JobDto extends JobCatalogEntry {
  runOn: JobHost;
  placedAt: string | null;
  lease: JobLeaseDto;
  hosts: JobHostStatusDto[];
  /** A20e jobs only: may the PC use the phone for this job? Always true otherwise. */
  phoneOn: boolean;
}

/**
 * The dashboard's one "Reset daily quotas" switch. It is a request, not a
 * command: the API cannot reach a runner's counters, so each host applies it on
 * its next lease and says when it did.
 */
export interface JobQuotaResetDto {
  /** When the owner last asked (null: never). */
  requestedAt: string | null;
  /** The hosts that have applied the last request. */
  applied: { host: JobHost; at: string }[];
}

export interface JobsDto {
  jobs: JobDto[];
  /** Server memory as its runner last reported it, if it has. */
  server: { memAvailableMb: number; memTotalMb: number; at: string } | null;
  quotaReset: JobQuotaResetDto;
}

export interface SetJobPlacementDto {
  runOn: JobHost;
}

/** The A20e switch, for the jobs that drive the phone. */
export interface SetJobPhoneDto {
  on: boolean;
}

/** A runner's request to run (or keep running) a job. */
export interface JobLeaseRequestDto {
  host: JobHost;
  state: JobRunState;
  detail?: string | null;
  /** Server runner only: the box's memory, shown on the dashboard. */
  memAvailableMb?: number;
  memTotalMb?: number;
  /** When this host finished applying the dashboard's last quota reset. */
  quotaResetAppliedAt?: string | null;
}

export interface JobLeaseResultDto {
  run: boolean;
  runOn: JobHost;
  /** The host that held the lease before this one, when it was just taken. */
  takenFrom: JobHost | null;
  reason: string;
  /** The quota reset this host still has to apply, if any (same for every job). */
  quotaResetRequestedAt: string | null;
}

export interface JobReleaseRequestDto {
  host: JobHost;
  state: JobRunState;
  detail?: string | null;
}
