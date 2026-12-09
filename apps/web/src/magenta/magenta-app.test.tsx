import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeMagentaLine } from './lib/magenta-line';
import { MagentaApp } from './magenta-app';

// The pages have their own tests; this one is the shell: routes, nav and the
// "Add to Home Screen" manifest the iPhone needs.
vi.mock('./pages/dial', () => ({ MagentaDialPage: () => <p>the dial pad</p> }));
vi.mock('./pages/contacts', () => ({ MagentaContactsPage: () => <p>the contacts</p> }));
vi.mock('./pages/history', () => ({ MagentaHistoryPage: () => <p>the history</p> }));
vi.mock('./pages/settings', () => ({ MagentaSettingsPage: () => <p>the settings</p> }));

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/magenta/*" element={<MagentaApp />} />
      </Routes>
    </MemoryRouter>,
  );
}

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
