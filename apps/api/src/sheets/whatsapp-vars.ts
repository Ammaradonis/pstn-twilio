/**
 * The values a WhatsApp DM is personalised with, read from the row's own cells
 * and from what the finder already learned about the school.
 *
 * Nothing here is invented: a missing fact leaves an optional line out (see
 * whatsapp-sequences.ts). The two that are always present are the school's name
 * and the demo line the owner is invited to call.
 */

import { DEMO_NUMBERS, type Region } from './follow-up-sequences';
import {
  cityFromAddress,
  localNumber,
  parseStatusCell,
  rowRecord,
  stateFor,
  streetFromAddress,
  type RowData,
} from './follow-up-vars';
import { hoursVars, weekFromRow } from './opening-hours';
import type { SchoolProfile } from './school-profile';
import type { WhatsAppVars } from './whatsapp-sequences';

/** "John Smith (owner)" → "John": the owner's name, when the finder has one. */
export function firstNameOf(decisionMaker: string | null | undefined): string {
  const name = String(decisionMaker ?? '')
    .replace(/\(.*?\)/g, '')
    .trim();
  const first = name.split(/[\s,]+/)[0] ?? '';
  // "Sensei John" and "Coach Amy" arrive as roles; the name is the next word.
  const indexed = first.toLowerCase();
  if (['sensei', 'coach', 'sifu', 'professor', 'master', 'mr', 'mrs', 'ms'].includes(indexed)) {
    return name.split(/[\s,]+/)[1] ?? '';
  }
  return /^[A-Za-z][A-Za-z'-]{1,20}$/.test(first) ? first : '';
}

function sentence(note: string): string {
  const trimmed = note.trim();
  return /[.!?…"')]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export interface WhatsAppVarInput {
  /** The tab's header row and this row's cells, keyed by normalized header. */
  headers: string[];
  row: unknown[];
  sheetTitle: string;
  region: Region;
  /** The number this DM goes to (the thread's). */
  numberE164: string;
  /** The finder's decision maker for the row, if it found one. */
  decisionMaker?: string | null;
  /** What the profile pass learned, if it ran. */
  profile?: SchoolProfile | null;
}

export function whatsappVars(input: WhatsAppVarInput): WhatsAppVars {
  const row: RowData = rowRecord(input.headers, input.row);
  const address = row.address ?? row.fulladdress ?? row.streetaddress ?? '';
  const status = parseStatusCell(row.status ?? '');
  const city = (address && cityFromAddress(address, input.region)) || row.city || '';
  const state = stateFor(row, address, input.region, input.sheetTitle) || row.state || '';
  const school = (row.title ?? row.schoolname ?? row.name ?? '').trim();
  const category = (row.category ?? '').trim().toLowerCase() || 'martial arts school';
  const programme =
    input.profile?.programs[0] ?? input.profile?.styles[0] ?? input.profile?.audiences[0] ?? '';
  const first = firstNameOf(input.decisionMaker);
  const callTime = status.time
    ? `${status.time}${status.weekday ? ` on a ${status.weekday}` : ''}`
    : 'not long ago';
  return {
    greeting: first ? `Hey ${first},` : 'Hey,',
    school_name: school || 'your school',
    rating: (row.rating ?? '').trim(),
    review_count: (row.reviewcount ?? row.reviews ?? '').replace(/[^\d]/g, ''),
    category,
    street: (address && streetFromAddress(address, input.region)) || '',
    city: city || state,
    state: state || city,
    called_number: localNumber(input.numberE164, input.region),
    // The line the school can match in its own call log: whoever called, or the
    // demo line when the Status cell never said.
    my_number: status.from ? localNumber(status.from, input.region) : DEMO_NUMBERS[input.region],
    call_time: callTime,
    call_note: status.note ? sentence(status.note) : '',
    programme: programme.trim(),
    demo_number: DEMO_NUMBERS[input.region],
    ...hoursVars(weekFromRow(row)),
  };
}
