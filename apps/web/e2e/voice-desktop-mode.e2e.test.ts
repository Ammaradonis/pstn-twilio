/**
 * Safari's "Request Desktop Website" on an iPhone: the phone looks like a Mac
 * in the user agent. The voice app must still register the device as the
 * iPhone it is, and must send the user to "Add to Home Screen" (which is how
 * iOS gets notifications) instead of claiming notifications are impossible.
 *
 * The suite is hermetic: every API call is intercepted below.
 */
import { expect, test } from '@playwright/test';

// What Safari sends after the user asks for the desktop website.
const IPHONE_DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';

const IPHONE_SCREEN = { width: 393, height: 852 };

const voiceUser = {
  id: 'u1',
  email: 'owner@example.com',
  role: 'OWNER',
  experience: 'voice',
  createdAt: '2024-01-01T00:00:00.000Z',
  lastLoginAt: null,
};

const settings = {
  ringDevices: true,
  screenCalls: true,
  ringSeconds: 25,
  doNotDisturb: false,
  doNotDisturbUntil: null,
  voicemailEnabled: true,
  voicemailTranscribe: true,
  greetingMode: 'default',
  greetingText: null,
  recordedGreeting: null,
};

const bootstrap = {
  user: { id: 'u1', email: 'owner@example.com' },
  numbers: [{ id: 'n1', e164: '+16674145989', friendlyName: 'Main', voice: true, sms: true }],
  identity: 'user_u1_number_n1',
  settings,
  forwarding: [],
  blocked: [],
  unread: { missedCalls: 0, voicemail: 0, messages: 0 },
  pushPublicKey: null,
};

test.use({
  userAgent: IPHONE_DESKTOP_UA,
  viewport: IPHONE_SCREEN,
  screen: IPHONE_SCREEN,
  deviceScaleFactor: 3,
  hasTouch: true,
  isMobile: false,
});

function json(body: unknown, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

test('an iPhone asking for the desktop website keeps its identity and notification guidance', async ({
  page,
}) => {
  // An iPhone in desktop-website mode still reports touch points; a Mac does not.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, get: () => 5 });
    // Chromium has Web Push everywhere; Safari on iOS only has it inside a Home
    // Screen app, which is the state this test is about.
    Reflect.deleteProperty(window, 'PushManager');
    window.localStorage.setItem(
      'pstn-twilio.auth',
      JSON.stringify({ state: { token: 'fake-jwt', user: null }, version: 0 }),
    );
  });

  const checkIns: Array<{ name?: string; platform?: string }> = [];
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();

    if (method === 'PUT' && /\/api\/voice-app\/devices\/[^/]+$/.test(path)) {
      checkIns.push(JSON.parse(request.postData() ?? '{}'));
      return route.fulfill(json({}));
    }
    if (method !== 'GET' && method !== 'HEAD') {
      if (path === '/api/voice/token') {
        return route.fulfill(
          json({ token: 'fake-voice-jwt', identity: 'user_u1_number_n1', ttl: 3600 }),
        );
      }
      return route.fulfill(json({}));
    }
    if (path.startsWith('/api/health')) return route.fulfill(json({ status: 'ok', checks: {} }));
    if (path === '/api/auth/me') return route.fulfill(json(voiceUser));
    if (path === '/api/voice-app/bootstrap') return route.fulfill(json(bootstrap));
    if (path === '/api/voice-app/unread') return route.fulfill(json(bootstrap.unread));
    if (path === '/api/voice-app/settings') return route.fulfill(json(settings));
    if (path === '/api/voice-app/devices') return route.fulfill(json([]));
    if (path === '/api/voice/device-config') return route.fulfill(json({}));
    if (path === '/api/voice-app/calls')
      return route.fulfill(json({ items: [], total: 0, nextCursor: null }));
    // Contacts, forwarding and blocked numbers are lists.
    return route.fulfill(json([]));
  });
  await page.route(/\/socket\.io\/.*/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: '0{"sid":"fake","upgrades":[],"pingInterval":25000,"pingTimeout":20000}',
    }),
  );

  await page.goto('/voice/settings');

  // Safari keeps honouring width=device-width in desktop mode, so the page has
  // to ask for the 980 px desktop layout itself.
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
    'content',
    'width=980, viewport-fit=cover',
  );

  // The device the API is told about is the iPhone the user is holding, not an
  // iPad or a Mac that the desktop user agent imitates.
  await expect.poll(() => checkIns.length, { timeout: 15_000 }).toBeGreaterThan(0);
  expect(checkIns[0]).toEqual({ name: 'iPhone 18 Pro · Safari', platform: 'iPhone' });

  // Notifications exist on iOS, they just need the Home Screen app first, and
  // that install has to start from the mobile website.
  await expect(page.getByText(/Request Desktop Website/i).first()).toBeVisible();
  await expect(page.getByText(/This browser can't show notifications/i)).toHaveCount(0);
});
