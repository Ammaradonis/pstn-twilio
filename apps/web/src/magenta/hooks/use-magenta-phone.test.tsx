import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readCall, readCalls, appendCall } from '../lib/call-log';

import { useMagentaPhone, type UseMagentaPhone } from './use-magenta-phone';

/**
 * The eSIM "phone": dial hands the number to the phone app, coming back ends the call,
 * and the time away becomes the length estimate the sheet and the history use.
 */

const NEW = '+436649998877';

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
}

function showPage() {
  act(() => {
    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function hidePage() {
  act(() => {
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function mountHook(): { current: UseMagentaPhone } {
  const api = { current: null as unknown as UseMagentaPhone };
  function Harness() {
    api.current = useMagentaPhone();
    return null;
  }
  render(<Harness />);
  return api;
}

describe('useMagentaPhone', () => {
  let telLinks: string[];
  let clickSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    window.localStorage.clear();
    setVisibility('visible');
    telLinks = [];
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      const href = this.getAttribute('href') ?? '';
      if (href.startsWith('tel:')) telLinks.push(href);
    });
  });

  afterEach(() => {
    clickSpy.mockRestore();
    vi.useRealTimers();
    setVisibility('visible');
  });

  it('hands the number to the phone app and opens a call record', () => {
    vi.useFakeTimers();
    const api = mountHook();

    act(() => {
      expect(api.current.dial(NEW, '+436764641354')).toBe(true);
    });

    expect(telLinks).toEqual([`tel:${NEW}`]);
    expect(api.current.session?.destinationE164).toBe(NEW);
    expect(readCalls()).toHaveLength(1);
    expect(readCalls()[0]).toMatchObject({ destinationE164: NEW, endedAt: null });
  });

  it('ends the call when the page comes back, with the time away as the length', () => {
    vi.useFakeTimers();
    const api = mountHook();
    act(() => {
      api.current.dial(NEW, '+436764641354');
    });

    hidePage();
    act(() => {
      vi.advanceTimersByTime(45_000);
    });
    showPage();

    expect(api.current.session).toBeNull();
    const [call] = readCalls();
    expect(call).toMatchObject({ estimatedSeconds: 45, status: 'COMPLETED' });
    expect(call?.endedAt).not.toBeNull();
    expect(api.current.justEnded?.id).toBe(call?.id);
  });

  it('reads a call that came back at once as no answer', () => {
    vi.useFakeTimers();
    const api = mountHook();
    act(() => {
      api.current.dial(NEW, '+436764641354');
    });
    hidePage();
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    showPage();
    expect(readCalls()[0]?.status).toBe('NO_ANSWER');
  });

  it('ignores the visibility change of the "Call …?" dialog itself', () => {
    vi.useFakeTimers();
    const api = mountHook();
    act(() => {
      api.current.dial(NEW, '+436764641354');
    });

    // iOS can report a blink under a second while the confirmation is on screen.
    hidePage();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    showPage();

    expect(api.current.session).not.toBeNull();
    expect(readCalls()[0]?.endedAt).toBeNull();
  });

  it('ends the call on the button too, for a PC where the tab never left', () => {
    vi.useFakeTimers();
    const api = mountHook();
    act(() => {
      api.current.dial(NEW, '+436764641354');
    });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    act(() => {
      api.current.finish();
    });
    expect(api.current.session).toBeNull();
    expect(readCalls()[0]).toMatchObject({ estimatedSeconds: 20, status: 'COMPLETED' });
  });

  it('drops the record when the user says they never called', () => {
    vi.useFakeTimers();
    const api = mountHook();
    act(() => {
      api.current.dial(NEW, '+436764641354');
    });
    act(() => {
      api.current.cancel();
    });
    expect(api.current.session).toBeNull();
    expect(readCalls()).toEqual([]);
  });

  it('refuses a number a tel: link cannot carry', () => {
    vi.useFakeTimers();
    const api = mountHook();
    act(() => {
      expect(api.current.dial('0664 1234567', '+436764641354')).toBe(false);
    });
    expect(telLinks).toEqual([]);
    expect(api.current.error).toMatch(/complete number/);
    expect(readCalls()).toEqual([]);
  });

  it('closes the call a reload left open', () => {
    vi.useFakeTimers();
    const dialedAt = Date.now() - 90_000;
    appendCall({
      id: 'left-open',
      destinationE164: NEW,
      callerE164: '+436764641354',
      dialedAt: new Date(dialedAt).toISOString(),
      endedAt: null,
      estimatedSeconds: 0,
      status: 'INITIATED',
      statusSource: 'estimate',
      statuses: [],
    });
    window.localStorage.setItem(
      'magenta.session',
      JSON.stringify({
        id: 'left-open',
        destinationE164: NEW,
        callerE164: '+436764641354',
        dialedAt,
      }),
    );

    mountHook();

    const call = readCall('left-open');
    expect(call?.endedAt).not.toBeNull();
    expect(call?.estimatedSeconds).toBe(90);
    expect(window.localStorage.getItem('magenta.session')).toBeNull();
  });

  it('records the post-call statuses against the call they belong to', () => {
    vi.useFakeTimers();
    const api = mountHook();
    act(() => {
      api.current.dial(NEW, '+436764641354');
    });
    hidePage();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    showPage();

    const endedAt = readCalls()[0]!.endedAt!;
    act(() => {
      api.current.applyStatuses({ destinationE164: NEW, endedAt }, ['Line is busy']);
    });

    expect(readCalls()[0]).toMatchObject({
      status: 'BUSY',
      statusSource: 'statuses',
      statuses: ['Line is busy'],
    });
  });
});
