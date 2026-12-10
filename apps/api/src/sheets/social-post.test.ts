import { describe, expect, it, vi } from 'vitest';

import {
  captionQuote,
  cleanSocialPost,
  facebookProfile,
  fallbackParagraph,
  instagramProfile,
  paragraphOk,
  postDateText,
  socialLookupFor,
  withPostParagraph,
} from './social-post';
import { SocialPostsService } from './social-posts.service';

const NOW = new Date('2026-12-10T09:00:00.000Z');
const POST = {
  platform: 'instagram',
  profileUrl: 'https://www.instagram.com/calicombatsystems/',
  postedOn: '2026-09-14',
  kind: 'photo',
  caption:
    'Good evening, CCS Martial Arts fam! Tonight the kids class earned their yellow belts #proud',
  paragraph:
    'Saw your Instagram post from September 14 while I was scrolling through martial arts pages the other night. "Good evening, CCS Martial Arts fam" made me grin, because it sounds like a family dinner, not a gym. The yellow belts part sealed it.',
};

describe('where to look for a school post', () => {
  it('normalises Instagram and Facebook profiles', () => {
    expect(instagramProfile('https://instagram.com/Cali.Combat?igsh=abc')).toBe(
      'https://www.instagram.com/cali.combat/',
    );
    expect(instagramProfile('@sfkarate')).toBe('https://www.instagram.com/sfkarate/');
    expect(instagramProfile('https://www.instagram.com/p/C0abc/')).toBeNull();
    expect(facebookProfile('https://m.facebook.com/SevenStarMA/posts/123')).toBe(
      'https://www.facebook.com/sevenstarma',
    );
    expect(facebookProfile('https://www.facebook.com/profile.php?id=100064&sk=about')).toBe(
      'https://www.facebook.com/profile.php?id=100064',
    );
    expect(facebookProfile('https://www.facebook.com/sharer.php?u=x')).toBeNull();
  });

  it('prefers Instagram, then Facebook, then the website', () => {
    expect(
      socialLookupFor({ instagramurl: 'instagram.com/a.b', facebookurl: 'facebook.com/ab' }),
    ).toEqual({ key: 'https://www.instagram.com/a.b/', platform: 'instagram' });
    expect(socialLookupFor({ ig: '@a.b', websiteurl: 'http://dojo.com' })).toEqual({
      key: 'https://www.instagram.com/a.b/',
      platform: 'instagram',
      website: 'https://dojo.com/',
    });
    expect(socialLookupFor({ facebook: 'https://www.facebook.com/AB' })).toEqual({
      key: 'https://www.facebook.com/ab',
      platform: 'facebook',
    });
    expect(socialLookupFor({ websiteurl: 'https://www.dojo.com/classes?x=1' })).toEqual({
      key: 'https://dojo.com/',
      platform: 'web',
      website: 'https://dojo.com/',
    });
    expect(socialLookupFor({ title: 'No links' })).toBeNull();
  });
});

describe('the post in the email', () => {
  it('writes the date with the year only when it is not this year', () => {
    expect(postDateText('2026-09-14', NOW)).toBe('September 14');
    expect(postDateText('2024-03-02', NOW)).toBe('March 2, 2024');
    expect(postDateText('2026-13-01', NOW)).toBeNull();
  });

  it("keeps the worker's paragraph when it names the platform and the date", () => {
    const post = cleanSocialPost(POST, NOW)!;
    expect(post.dateText).toBe('September 14');
    expect(post.paragraph).toBe(POST.paragraph);
  });

  it('replaces a paragraph that drifts into the pitch, links or a wrong date', () => {
    for (const paragraph of [
      POST.paragraph.replace('September 14', 'October 3'),
      `${POST.paragraph} Our AI receptionist would love it.`,
      `${POST.paragraph} See www.example.com.`,
      'Too short.',
    ]) {
      const post = cleanSocialPost({ ...POST, paragraph }, NOW)!;
      expect(post.paragraph).not.toBe(paragraph);
      expect(post.paragraph).toContain('Instagram post from September 14');
      expect(paragraphOk(post.paragraph, post)).toBe(true);
    }
  });

  it('refuses a post without a real date or profile', () => {
    expect(cleanSocialPost({ ...POST, postedOn: 'October 12' }, NOW)).toBeNull();
    expect(cleanSocialPost({ ...POST, profileUrl: 'https://evil.test/' }, NOW)).toBeNull();
    expect(cleanSocialPost({ ...POST, platform: 'tiktok' }, NOW)).toBeNull();
  });

  it('quotes the start of the caption without hashtags', () => {
    expect(captionQuote(POST.caption)).toBe('Good evening, CCS Martial Arts fam');
    expect(captionQuote('#tbt')).toBe('');
  });

  it('still tells a story when there is no caption', () => {
    const text = fallbackParagraph({ ...cleanSocialPost(POST, NOW)!, caption: '' });
    expect(text).toContain('Instagram post from September 14');
    expect(text).not.toContain('""');
  });

  it('goes after the greeting and the opening paragraph, never after the sign-off', () => {
    const body = 'Hey,\n\nCalled you at 10am.\n\nHeres the thing.\n\nAmmar\n\nPS. a video';
    expect(withPostParagraph(body, 'POST')).toBe(
      'Hey,\n\nCalled you at 10am.\n\nPOST\n\nHeres the thing.\n\nAmmar\n\nPS. a video',
    );
    expect(withPostParagraph('Hi Kathy,\n\nAmmar', 'POST')).toBe('Hi Kathy,\n\nPOST\n\nAmmar');
    expect(withPostParagraph('Quick one.\n\nAmmar', 'POST')).toBe('Quick one.\n\nPOST\n\nAmmar');
  });
});

function fakePrisma(rows: Record<string, unknown>[] = []) {
  const store = new Map(rows.map((r) => [r.lookupKey as string, { ...r }]));
  const byId = () => new Map([...store.values()].map((r) => [r.id as string, r]));
  return {
    store,
    socialPost: {
      findUnique: vi.fn(async ({ where }: { where: { lookupKey?: string; id?: string } }) =>
        where.lookupKey ? (store.get(where.lookupKey) ?? null) : (byId().get(where.id!) ?? null),
      ),
      createMany: vi.fn(async ({ data }: { data: Record<string, unknown>[] }) => {
        let count = 0;
        for (const d of data) {
          if (store.has(d.lookupKey as string)) continue;
          store.set(d.lookupKey as string, {
            id: `id-${store.size + 1}`,
            status: 'PENDING',
            queuedAt: NOW,
            attempts: 0,
            leaseUntil: null,
            checkedAt: null,
            ...d,
          });
          count++;
        }
        return { count };
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: object }) => {
        const row = byId().get(where.id)!;
        Object.assign(row, data);
        return row;
      }),
    },
  };
}

describe('SocialPostsService', () => {
  it('queues a new lead and holds its email for at most a day', async () => {
    const prisma = fakePrisma();
    const svc = new SocialPostsService(prisma as never);
    const state = await svc.stateFor({ instagram: '@calicombatsystems' }, 'Cali Combat', NOW, NOW);
    expect(state).toEqual({ kind: 'waiting', until: new Date('2026-12-11T09:00:00.000Z') });
    expect(prisma.store.get('https://www.instagram.com/calicombatsystems/')).toMatchObject({
      platform: 'instagram',
      status: 'PENDING',
      schoolTitle: 'Cali Combat',
    });
    const dayLater = new Date(NOW.getTime() + 24 * 3600_000 + 1);
    expect(await svc.stateFor({ instagram: '@calicombatsystems' }, null, null, dayLater)).toEqual({
      kind: 'none',
    });
  });

  it('hands out a found post and leaves leads without links alone', async () => {
    const prisma = fakePrisma([
      {
        id: 'p1',
        lookupKey: 'https://www.instagram.com/calicombatsystems/',
        platform: 'instagram',
        status: 'FOUND',
        post: POST,
        queuedAt: NOW,
        checkedAt: NOW,
        attempts: 1,
      },
    ]);
    const svc = new SocialPostsService(prisma as never);
    const state = await svc.stateFor({ instagram: '@calicombatsystems' }, null, null, NOW);
    expect(state.kind).toBe('found');
    expect(await svc.stateFor({ title: 'x' }, null, null, NOW)).toEqual({ kind: 'none' });
    expect(prisma.socialPost.createMany).not.toHaveBeenCalled();
  });

  it('stores what the phone found, gives up after six tries, and retries in between', async () => {
    const base = { platform: 'instagram', status: 'PENDING', queuedAt: NOW, checkedAt: null };
    const prisma = fakePrisma([
      { ...base, id: 'a', lookupKey: 'https://www.instagram.com/a/', attempts: 1 },
      { ...base, id: 'b', lookupKey: 'https://www.instagram.com/b/', attempts: 2 },
      { ...base, id: 'c', lookupKey: 'https://www.instagram.com/c/', attempts: 6 },
    ]);
    const svc = new SocialPostsService(prisma as never);
    await svc.results(
      [
        { id: 'a', outcome: 'found', post: POST },
        { id: 'b', outcome: 'retry', reason: 'the phone is busy', retryAfterS: 600 },
        { id: 'c', outcome: 'retry', reason: 'the phone is busy' },
      ],
      NOW,
    );
    const [a, b, c] = ['a', 'b', 'c'].map((k) =>
      prisma.store.get(`https://www.instagram.com/${k}/`),
    );
    expect(a).toMatchObject({ status: 'FOUND', checkedAt: NOW, leaseUntil: null });
    expect((a!.post as { dateText: string }).dateText).toBe('September 14');
    expect(b).toMatchObject({
      status: 'PENDING',
      leaseUntil: new Date(NOW.getTime() + 600_000),
    });
    expect(c).toMatchObject({ status: 'NONE', reason: 'the phone is busy' });
  });
});
