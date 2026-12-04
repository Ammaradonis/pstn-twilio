/**
 * Which Twilio Voice edges a browser should register through.
 *
 * The edge is where the browser's audio enters Twilio's network. Everything
 * past it travels on Twilio's own backbone, so the nearest edge is what keeps a
 * long-distance call intact: a browser in Austria calling a callee in Texas is
 * Austria → Frankfurt → Twilio → Texas. Sent to Ashburn instead, the same call
 * crosses the Atlantic twice over the public internet, which is heard as lag
 * and as words cutting in and out.
 *
 * The list is ordered, and every fallback stays in the same region: the Voice
 * SDK steps down the list when an edge fails to register, and a fallback on the
 * far side of an ocean would cost more than it ever saves.
 */

export type TwilioVoiceEdge =
  | 'ashburn'
  | 'dublin'
  | 'frankfurt'
  | 'sao-paulo'
  | 'singapore'
  | 'sydney'
  | 'tokyo'
  | 'umatilla';

const EU_EDGES: TwilioVoiceEdge[] = ['frankfurt', 'dublin', 'ashburn'];
const US_EDGES: TwilioVoiceEdge[] = ['ashburn', 'umatilla', 'frankfurt'];
const SOUTH_AMERICA_EDGES: TwilioVoiceEdge[] = ['sao-paulo', 'ashburn'];
const ASIA_EDGES: TwilioVoiceEdge[] = ['singapore', 'tokyo'];
const OCEANIA_EDGES: TwilioVoiceEdge[] = ['sydney', 'singapore'];

/** Longest time-zone-shaped input the API accepts. */
const MAX_TIME_ZONE_LENGTH = 64;

// America/ covers two continents; these cities are the South American ones
// Twilio serves from São Paulo rather than from Ashburn.
const SOUTH_AMERICA_CITIES = new Set([
  'argentina',
  'araguaina',
  'asuncion',
  'bahia',
  'belem',
  'boa_vista',
  'bogota',
  'campo_grande',
  'caracas',
  'catamarca',
  'cayenne',
  'cordoba',
  'cuiaba',
  'eirunepe',
  'fortaleza',
  'guayaquil',
  'la_paz',
  'lima',
  'maceio',
  'manaus',
  'montevideo',
  'noronha',
  'porto_velho',
  'punta_arenas',
  'recife',
  'rio_branco',
  'santarem',
  'santiago',
  'sao_paulo',
  'ushuaia',
]);

/**
 * Edges ordered for a caller in this IANA time zone ("Europe/Vienna"). An
 * unknown or missing time zone gets the European order: Frankfurt is the middle
 * of Twilio's edges, so it is the least bad guess for a caller we cannot place.
 */
export function edgesForTimeZone(timeZone?: string | null): TwilioVoiceEdge[] {
  const region = timeZoneRegion(timeZone);
  switch (region) {
    case 'South America':
      return [...SOUTH_AMERICA_EDGES];
    case 'America':
      return [...US_EDGES];
    case 'Asia':
      return [...ASIA_EDGES];
    case 'Australia':
    case 'Pacific':
      return [...OCEANIA_EDGES];
    case 'Europe':
    case 'Africa':
    case 'Atlantic':
    case 'Indian':
    default:
      return [...EU_EDGES];
  }
}

/**
 * The area in front of the slash, in canonical casing ("europe/vienna" →
 * "Europe"), or '' when the value cannot be a time zone.
 */
export function timeZoneRegion(timeZone?: string | null): string {
  const value = typeof timeZone === 'string' ? timeZone.trim() : '';
  if (!value || value.length > MAX_TIME_ZONE_LENGTH) return '';
  const parts = value.split('/');
  if (parts.length > 2) return '';
  const area = parts[0];
  const city = parts[1];
  if (!area || (parts.length === 2 && !city)) return '';
  const canonical = titleCase(area);
  if (canonical === 'America' && city && SOUTH_AMERICA_CITIES.has(city.toLowerCase())) {
    return 'South America';
  }
  return canonical;
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}
