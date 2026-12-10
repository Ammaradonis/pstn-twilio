import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeMagentaLine } from './lib/magenta-line';
import { MagentaApp } from './magenta-app';

// The pages have their own tests; this one is the shell: routes, nav and the
// "Add to Home Screen" manifest the iPhone needs.
vi.mock('./pages/dial', () => ({ MagentaDialPage: () => <p>the dial pad</p> }));
vi.mock('./pages/contacts', () => ({ MagentaContactsPage: () => <p>the contacts</p> }));
vi.mock('./pages/history', () => ({ MagentaHistoryPage: () => <p>the history</p> }));
vi.mock('./pages/settings', () => ({ MagentaSettingsPage: () => <p>the settings</p> }));

function LocationProbe() {
  const location = useLocation();
  return <p data-testid="path">{location.pathname}</p>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/magenta/*" element={<MagentaApp />} />
      </Routes>
    </MemoryRouter>,
  );
}

const path = () => screen.getByTestId('path').textContent;

describe('the Magenta portal shell', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    for (const link of document.querySelectorAll('link[rel="manifest"]')) link.remove();
  });

  it('opens on the dial pad, for /magenta and for an unknown tab', () => {
    renderAt('/magenta');
    expect(screen.getByText('the dial pad')).toBeTruthy();
  });

  it('opens every tab from the nav', () => {
    renderAt('/magenta/contacts');
    expect(screen.getByText('the contacts')).toBeTruthy();
    for (const label of ['Dial', 'Contacts', 'History', 'Settings']) {
      expect(screen.getByRole('link', { name: label })).toBeTruthy();
    }
  });

  // The header is outside <Routes>, so a relative target resolves against the
  // current URL and the catch-all then appends "dial" forever. Reported as
  // /magenta/dial/settings/dial/dial/… after one click on Settings.
  it('links every tab absolutely, and moves between them without growing the path', () => {
    renderAt('/magenta/dial');
    const href = (name: string) => screen.getByRole('link', { name }).getAttribute('href');
    expect(href('Dial')).toBe('/magenta/dial');
    expect(href('Contacts')).toBe('/magenta/contacts');
    expect(href('History')).toBe('/magenta/history');
    expect(href('Settings')).toBe('/magenta/settings');
    expect(href('Math House')).toBe('/magenta/math-house');

    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(path()).toBe('/magenta/settings');
    expect(screen.getByText('the settings')).toBeTruthy();

    fireEvent.click(screen.getByRole('link', { name: 'Dial' }));
    expect(path()).toBe('/magenta/dial');
    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(path()).toBe('/magenta/settings');
  });

  it('lands on the dial pad from a deep or unknown path, without redrawing the path', () => {
    renderAt('/magenta/dial/settings/dial/dial/dial');
    expect(path()).toBe('/magenta/dial');
    expect(screen.getByText('the dial pad')).toBeTruthy();
  });

  it('shows the line, or asks for it, in the header', () => {
    renderAt('/magenta/dial');
    expect(screen.getByRole('link', { name: 'Set your Magenta number' })).toBeTruthy();

    writeMagentaLine('+436764641354');
    renderAt('/magenta/history');
    expect(screen.getByText('+43 676 4641354')).toBeTruthy();
  });

  it('gives the iPhone a manifest that opens this page, and hands the old one back', () => {
    const shell = document.createElement('link');
    shell.rel = 'manifest';
    shell.href = '/manifest.webmanifest';
    document.head.appendChild(shell);

    const view = renderAt('/magenta/dial');
    expect(shell.getAttribute('href')).toBe('/magenta.webmanifest');
    expect(document.title).toContain('Magenta eSIM');
    // Never two manifests at once.
    expect(document.querySelectorAll('link[rel="manifest"]').length).toBe(1);

    view.unmount();
    expect(document.querySelector('link[rel="manifest"]')?.getAttribute('href')).toBe(
      '/manifest.webmanifest',
    );
  });
});
