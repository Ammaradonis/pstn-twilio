import { Logger } from '@nestjs/common';

/**
 * Whether this deployment runs the background timers: the follow-up and Meta-ad
 * email sweeps, bounce scans, the SMS campaign, the AI-call queue, the recording
 * archiver and email-finder recovery.
 *
 * The same code also runs as the carrier-portal API (pstn-api.bestsoftphone.site)
 * against the same database. Those sweeps hold no lock between deployments, so a
 * second copy could send a text or an email twice; that deployment sets
 * BACKGROUND_JOBS_ENABLED=false. On by default.
 */
export function backgroundJobsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.BACKGROUND_JOBS_ENABLED ?? '').trim().toLowerCase();
  return !['false', '0', 'off', 'no'].includes(value);
}

const logger = new Logger('BackgroundJobs');

/** True (and says so once in the log) when `job` must not start on this deployment. */
export function backgroundJobsOff(job: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (backgroundJobsEnabled(env)) return false;
  logger.log(`${job} is off on this deployment (BACKGROUND_JOBS_ENABLED=false).`);
  return true;
}
