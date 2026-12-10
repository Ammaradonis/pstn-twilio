// Numbers that take no incoming texts.
//
// Incoming *calls* are no longer decided here: each number's
// `inboundCallsEnabled` column is the setting, toggled from Settings, so any
// Twilio number can be switched on or off without a deploy. A call to a number
// with it off gets a busy signal and is not logged.
//
// A blocked text is dropped without being stored or shown. Texts sent *from*
// these numbers are unaffected.
//
// Twilio still bills an incoming text when it arrives (toll-free $0.0083, local
// $0.0083 a segment): dropping it here keeps it out of the app, not off the bill.
//
// 877: no incoming texts (since 2026-11-28).
// 667: no incoming texts (since 2026-11-30). Its calls ring the app and then the
//      AI agent, and are switched from Settings like any other number.
export const INBOUND_TEXT_BLOCKED_NUMBERS: ReadonlySet<string> = new Set([
  '+18776524532',
  '+16672206726',
]);

export function isInboundTextBlocked(to: string | null | undefined): boolean {
  return Boolean(to) && INBOUND_TEXT_BLOCKED_NUMBERS.has(to!);
}
