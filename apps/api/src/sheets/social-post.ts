/**
 * One of the school's own social media posts, told as a short story in one
 * email of every sequence (user's rule, 2026-12-10: "one unique social media
 * post MUST get mentioned with a date and a charming online story in at least
 * one email, no matter what the email sequence or tag is").
 *
 * The worker on the user's PC opens the school's profile in the real app on
 * the Galaxy A20e, reads its newest posts and has DeepSeek write the
 * paragraph (workers/email-finder/email_finder/posts.py). The API only
 * checks what comes back and decides where it goes: into the first email sent
 * after the post is known, once per sequence, whatever the template.
 *
 * Posts are kept per profile (social_posts), so a school called twice is
 * looked up once.
 */

import type { RowData } from './follow-up-vars';

export type SocialPlatform = 'instagram' | 'facebook' | 'web';

export interface SocialLookup {
  /** The profile URL as stored: https://www.instagram.com/<handle>/, a Facebook page, or the website. */
  key: string;
  platform: SocialPlatform;
  /** The school's website, when the row has one. */
  website?: string;
}

export interface SocialPostFacts {
  platform: 'instagram' | 'facebook';
  profileUrl: string;
  /** YYYY-MM-DD. */
  postedOn: string;
  /** "October 12", or "October 12, 2024" for an earlier year. */
  dateText: string;
  kind: string;
  caption: string;
  paragraph: string;
}

const NOT_HANDLES = new Set([
  'p',
  'reel',
  'reels',
  'explore',
  'stories',
  'accounts',
  'tv',
  'direct',
  'about',
]);
const NOT_PAGES = new Set([
  'sharer',
  'sharer.php',
  'share',
  'groups',
  'events',
  'watch',
  'login',
  'login.php',
  'pages',
  'people',
  'hashtag',
  'story.php',
  'permalink.php',
  'photo.php',
  'reel',
]);

/** "https://instagram.com/Some.School?igsh=x", "@some.school" → "https://www.instagram.com/some.school/". */
export function instagramProfile(value: string | undefined): string | null {
  const text = (value ?? '').trim();
  if (!text) return null;
  const fromUrl = /instagram\.com\/([A-Za-z0-9._]{1,30})(?:[/?#]|$)/i.exec(text)?.[1];
  const bare = /^@?([A-Za-z0-9._]{1,30})$/.exec(text)?.[1];
  const handle = (fromUrl ?? bare)?.toLowerCase();
  if (!handle || NOT_HANDLES.has(handle) || /^\.|\.$/.test(handle)) return null;
  return `https://www.instagram.com/${handle}/`;
}

/** A Facebook page or profile → "https://www.facebook.com/<page>" (profile.php keeps its id). */
export function facebookProfile(value: string | undefined): string | null {
  const text = (value ?? '').trim();
  if (!/facebook\.com\/|fb\.com\//i.test(text)) return null;
  const id = /profile\.php\?(?:[^#]*&)?id=(\d+)/i.exec(text)?.[1];
  if (id) return `https://www.facebook.com/profile.php?id=${id}`;
  const parts = text
    .replace(/^.*?(?:facebook|fb)\.com\//i, '')
    .split(/[?#]/)[0]!
    .split('/')
    .filter(Boolean);
  // facebook.com/pg/<page>/… and facebook.com/<page>/posts/… both name the page.
  const page = parts[0]?.toLowerCase() === 'pg' ? parts[1] : parts[0];
  if (!page || NOT_PAGES.has(page.toLowerCase()) || !/^[A-Za-z0-9.-]{2,80}$/.test(page)) {
    return null;
  }
  return `https://www.facebook.com/${page.toLowerCase()}`;
}

function websiteKey(value: string | undefined): string | null {
  const text = (value ?? '').trim();
  if (!text || /facebook\.com|instagram\.com/i.test(text)) return null;
  const host = text
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .split(/[/?#]/)[0]!
    .toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? `https://${host}/` : null;
}

/**
 * Where to look for the school's posts: its Instagram, else its Facebook page,
 * else its website (the worker finds the profiles the site links to).
 */
export function socialLookupFor(row: RowData): SocialLookup | null {
  const site = websiteKey(row.websiteurl ?? row.website ?? row.url);
  const website = site ? { website: site } : {};
  const instagram = instagramProfile(row.instagramurl ?? row.instagram ?? row.ig);
  if (instagram) return { key: instagram, platform: 'instagram', ...website };
  const facebook = facebookProfile(row.facebookurl ?? row.facebook ?? row.fb);
  if (facebook) return { key: facebook, platform: 'facebook', ...website };
  if (site) return { key: site, platform: 'web', website: site };
  return null;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** "2026-10-12" → "October 12" this year, "October 12, 2024" before it. */
export function postDateText(postedOn: string, now: Date): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(postedOn);
  if (!m) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const text = `${MONTHS[month - 1]} ${day}`;
  return year === now.getUTCFullYear() ? text : `${text}, ${year}`;
}

const URL_LIKE = /https?:\/\/|www\.|\.com\b/i;
// What the paragraph must not drift into: the pitch belongs to the template.
const OFF_TOPIC = /\b(ai|a\.i\.|agent|receptionist|demo|voicemail|answering)\b/i;

function oneLine(text: unknown, max: number): string {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/**
 * The post as the worker stored it, or null when it can't go into an email.
 * The date is recomputed from postedOn, so the paragraph and the date agree.
 */
export function cleanSocialPost(input: unknown, now: Date): SocialPostFacts | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;
  const platform = raw.platform === 'facebook' ? 'facebook' : 'instagram';
  if (raw.platform !== 'instagram' && raw.platform !== 'facebook') return null;
  const postedOn = oneLine(raw.postedOn, 10);
  const dateText = postDateText(postedOn, now);
  if (!dateText) return null;
  const profileUrl = oneLine(raw.profileUrl, 300);
  if (!/^https:\/\/www\.(instagram|facebook)\.com\//.test(profileUrl)) return null;
  const caption = oneLine(raw.caption, 600);
  const kind = oneLine(raw.kind, 20).toLowerCase() || 'post';
  const facts = { platform, profileUrl, postedOn, dateText, kind, caption } as const;
  const paragraph = oneLine(raw.paragraph, 700);
  return {
    ...facts,
    paragraph: paragraphOk(paragraph, facts) ? paragraph : fallbackParagraph(facts),
  };
}

/** The worker's paragraph names the post's platform and date and stays off the pitch. */
export function paragraphOk(
  paragraph: string,
  post: Pick<SocialPostFacts, 'platform' | 'dateText'>,
): boolean {
  const words = paragraph.split(/\s+/).filter(Boolean).length;
  const month = post.dateText.replace(/,.*$/, '');
  return (
    words >= 20 &&
    words <= 110 &&
    paragraph.toLowerCase().includes(post.platform) &&
    paragraph.includes(month) &&
    !URL_LIKE.test(paragraph) &&
    !OFF_TOPIC.test(paragraph) &&
    !/[—–]/.test(paragraph)
  );
}

const PLATFORM_NAME = { instagram: 'Instagram', facebook: 'Facebook' } as const;

/** Up to 14 words of the caption's first sentence, without hashtags or handles. */
export function captionQuote(caption: string): string {
  const first = caption
    .replace(/[#@][\w.]+/g, '')
    .replace(/[^\p{L}\p{N}\s.,!?'’&-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s/)[0]!
    .replace(/[.,!?\s]+$/, '');
  const words = first.split(' ').filter(Boolean);
  if (words.length < 3) return '';
  return words.slice(0, 14).join(' ') + (words.length > 14 ? '...' : '');
}

/** Used when the worker's paragraph is missing or fails the checks: still the post, its date and a story. */
export function fallbackParagraph(
  post: Pick<SocialPostFacts, 'platform' | 'dateText' | 'caption' | 'kind' | 'profileUrl'>,
): string {
  const where = `${PLATFORM_NAME[post.platform]} ${post.kind === 'reel' ? 'reel' : 'post'}`;
  const date = post.dateText;
  const quote = captionQuote(post.caption);
  const stories: [(q: string) => string, string][] = [
    [
      (q) =>
        `Saw your ${where} from ${date} while I was scrolling through martial arts pages the other night. "${q}" made me smile. Most school pages read like brochures, and yours read like people who actually like being on the mat together.`,
      `Saw your ${where} from ${date} while I was scrolling through martial arts pages the other night. It made me smile. Most school pages read like brochures, and yours read like people who actually like being on the mat together.`,
    ],
    [
      (q) =>
        `Funny thing. I was going through school pages online the other night and your ${where} from ${date} stopped my thumb. "${q}" is the kind of line a parent screenshots and sends to the other parents.`,
      `Funny thing. I was going through school pages online the other night and your ${where} from ${date} stopped my thumb. It is the kind of post a parent screenshots and sends to the other parents.`,
    ],
    [
      (q) =>
        `Small confession. I read way too many martial arts school pages, and your ${where} from ${date} was the one I still remembered the next morning. The line "${q}" stuck with me.`,
      `Small confession. I read way too many martial arts school pages, and your ${where} from ${date} was the one I still remembered the next morning. Something about it just stuck with me.`,
    ],
  ];
  const [withQuote, without] = stories[hash(post.profileUrl) % stories.length]!;
  return quote ? withQuote(quote) : without;
}

function hash(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

/**
 * The email with the post's paragraph after its opening: after the greeting
 * and the paragraph that follows it, or before the sign-off of a short email.
 */
export function withPostParagraph(body: string, paragraph: string): string {
  const parts = body.split(/\n[ \t]*\n/);
  const greeting = parts.length > 1 && parts[0]!.trim().length <= 40 && /,\s*$/.test(parts[0]!);
  let at = greeting ? 2 : 1;
  // Never after the sign-off or inside a PS.
  const signOff = parts.findIndex((p, i) => i > 0 && /^(ammar|ps\b|p\.s\.)/i.test(p.trim()));
  if (signOff > 0) at = Math.min(at, signOff);
  at = Math.min(at, parts.length);
  return [...parts.slice(0, at), paragraph, ...parts.slice(at)].join('\n\n');
}

/** How long an email waits for a post lookup still queued for the phone. */
export const POST_HOLD_MS = 24 * 60 * 60 * 1000;
/** How much later a held email is tried again. */
export const POST_HOLD_STEP_MS = 60 * 60 * 1000;

export type PostState =
  | { kind: 'found'; post: SocialPostFacts }
  | { kind: 'waiting'; until: Date }
  | { kind: 'none' };
