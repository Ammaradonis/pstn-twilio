/**
 * Parsers for the FreeSWITCH `api` replies the bridge reports.
 *
 * They live in their own module, with their own tests, because three of them were
 * subtly wrong in a way no other test could see: the reply bodies were never
 * received at all (see `replyTextFor` in `esl-client.ts`), so a regex that captured
 * the wrong group had no symptom. Now that bodies arrive, each pattern is pinned to
 * the exact text FreeSWITCH 1.11.4 prints:
 *
 *   version                 `FreeSWITCH Version 1.11.4-release+git~… (git …)`
 *   sofia status gateway    a table whose `State` line is `State<TAB>REGED` — and
 *                           which also contains `PingState<TAB>1/1/1`, so the match
 *                           MUST be anchored to the start of a line
 *   sofia status profile reg `Total items returned: 0`
 *   show channels count     `0 total.`
 */

/** `1.11.4-release+git~…` or null. */
export function parseVersion(reply: string): string | null {
  const match = /FreeSWITCH\s+Version\s+([\w.+~-]+)/i.exec(reply);
  if (match?.[1]) return match[1];
  // Older builds answer with a bare `1.11.4`. Keep the fallback narrow so the word
  // "FreeSWITCH" itself can never become the version.
  const bare = /^\s*(\d+\.\d+\.\d+[\w.+~-]*)\s*$/m.exec(reply);
  return bare?.[1] ?? null;
}

/**
 * The gateway's `State` (REGED, NOREG, FAILED…) or null.
 *
 * Anchored: without `^` this matches inside `PingState` and reports the ping triple
 * as the gateway state, which is how every gateway looked "up" in the first status
 * report the bridge ever sent.
 */
export function parseGatewayState(reply: string): string | null {
  const match = /^\s*State\s+(\S+)/m.exec(reply);
  return match?.[1] ?? null;
}

/** Registered endpoints for a profile, from `Total items returned: N`. */
export function parseRegistrationCount(reply: string): number | null {
  const total = /Total items returned:\s*(\d+)/i.exec(reply);
  if (total?.[1]) return Number(total[1]);
  return null;
}

/** Active channel count, from `N total.` */
export function parseChannelCount(reply: string): number | null {
  const match = /(\d+)\s+total/i.exec(reply);
  return match?.[1] ? Number(match[1]) : null;
}
