// Numbers that take no incoming calls, and numbers that take no incoming texts.
// A blocked call gets a busy signal and is not logged; a blocked text is
// dropped without being stored or shown. Calls and texts sent *from* these
// numbers are unaffected.
//
// Twilio still bills an incoming text when it arrives (toll-free $0.0083, local
// $0.0083 a segment): dropping it here keeps it out of the app, not off the bill.
//
// 877: no incoming calls or texts (since 2026-11-28).
// 667: no incoming texts (since 2026-11-30). Its calls still ring the app and
//      then the AI agent.
export const INBOUND_CALL_BLOCKED_NUMBERS: ReadonlySet<string> = new Set(['+18776524532']);
export const INBOUND_TEXT_BLOCKED_NUMBERS: ReadonlySet<string> = new Set([
  '+18776524532',
  '+16672206726',
]);

export function isInboundCallBlocked(to: string | null | undefined): boolean {
  return Boolean(to) && INBOUND_CALL_BLOCKED_NUMBERS.has(to!);
}

export function isInboundTextBlocked(to: string | null | undefined): boolean {
  return Boolean(to) && INBOUND_TEXT_BLOCKED_NUMBERS.has(to!);
}
