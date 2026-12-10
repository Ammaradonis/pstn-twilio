#!/usr/bin/env node
/**
 * Prints, on stdout, the settings the server's jobs need, taken from the repo's
 * .env and env.txt (the same files the PC jobs read). deploy.sh pipes this straight
 * into secrets/jobs.env on the server (mode 600); never run it into a terminal.
 *
 * Only keys the jobs read are sent. Nothing that signs in to Google, Facebook or
 * Instagram, and nothing about the phone, leaves the PC: on the server the jobs
 * run signed out.
 */
'use strict';

const path = require('node:path');
const { loadEnv } = require('../../workers/jobs/run-job.cjs');

const ALLOW = [
  /^EMAIL_FINDER_/,
  /^BEAVE_API_KEY\d*$/,
  /^BRAVE_API_KEY\d*$/,
  /^DEEPSEEK_/,
  /^GOOGLE_CLOUD_PROJECT$/,
  /^GOOGLE_CSE_ID$/,
  /^GOOGLE_SEARCH_(CX|ENGINE_ID|API_KEY)$/,
  /^MAPS_REFRESH_/,
  /^OPENING_HOURS_/,
  /^META_ADS_/,
  /^US_CONQUEST_SHEET_ID$/,
  /^PUBLIC_BASE_URL$/,
  /^VERTEX_AI_/,
];

const DENY = [
  /COOKIE/,
  /^EMAIL_FINDER_(ADB|GALAXY|CHROME_PROFILE_PATH|BROWSER_CDP_URL|ROLE|SUPERVISED)/,
  /^MAPS_REFRESH_DIR$/,
  /^OPENING_HOURS_DIR$/,
];

function serverEnv(env) {
  const lines = [];
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (!value || !ALLOW.some((re) => re.test(key)) || DENY.some((re) => re.test(key))) continue;
    if (/[\r\n]/.test(value)) continue;
    lines.push(`${key}=${value}`);
  }
  return lines.join('\n') + '\n';
}

if (require.main === module) {
  // Only the files: this process's own environment is the PC's, not the jobs'.
  process.stdout.write(serverEnv(loadEnv(path.resolve(__dirname, '..', '..'), {})));
}

module.exports = { serverEnv };
