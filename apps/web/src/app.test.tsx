import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './app';
import { api, ApiError } from './lib/api-client';
import type * as ApiClientModule from './lib/api-client';
import { useAuthStore } from './lib/auth-store';
import { ToastProvider } from './lib/toast';

const apiMocks = vi.hoisted(() => ({
  authMe: vi.fn(),
  numbersList: vi.fn(),
}));

vi.mock('./lib/realtime', () => ({
  getSocket: () => ({
    on: vi.fn(),
    off: vi.fn(),
    connected: false,
  }),
  closeSocket: vi.fn(),
  refreshSocketAuth: vi.fn(),
}));

vi.mock('./voice/voice-app', () => ({
  VoiceApp: () => <p>Voice app</p>,
}));

vi.mock('./lib/api-client', async () => {
  const actual = await vi.importActual<typeof ApiClientModule>('./lib/api-client');
  return {
    ...actual,
    api: {
      ...actual.api,
      health: Object.assign(
        () => Promise.resolve({ status: 'ok', checks: {}, uptimeSeconds: 0, timestamp: '' }),
        {
          db: () => Promise.resolve({ status: 'ok', checks: {}, uptimeSeconds: 0, timestamp: '' }),
          redis: () =>
            Promise.resolve({ status: 'ok', checks: {}, uptimeSeconds: 0, timestamp: '' }),
          twilio: () =>
            Promise.resolve({ status: 'ok', checks: {}, uptimeSeconds: 0, timestamp: '' }),
        },
      ),
      auth: {
        ...actual.api.auth,
        me: apiMocks.authMe,
      },
      numbers: {
        ...actual.api.numbers,
        list: apiMocks.numbersList,
      },
      messages: {
        ...actual.api.messages,
        search: () => Promise.resolve([]),
      },
    },
  };
});

function renderWith(initialPath: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialPath]}>
          <App />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  apiMocks.authMe.mockReset();
  apiMocks.authMe.mockResolvedValue({
    id: 'u1',
    email: 'owner@example.com',
    role: 'OWNER' as const,
    createdAt: new Date().toISOString(),
    lastLoginAt: null,
  });
  apiMocks.numbersList.mockReset();
  apiMocks.numbersList.mockResolvedValue([]);
  useAuthStore.setState({
    user: null,
    token: null,
    status: 'unauthenticated',
    error: null,
  });
});

afterEach(() => {
  useAuthStore.setState({
    user: null,
    token: null,
    status: 'unauthenticated',
    error: null,
  });
});

describe('App routing', () => {
  it('renders the login page when no auth token is present and the user hits /dashboard', () => {
    renderWith('/dashboard');
    expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
  });

  it('renders the dashboard for an authenticated session', async () => {
    useAuthStore.setState({
      token: 'fake-token',
      user: {
        id: 'u1',
        email: 'owner@example.com',
        role: 'OWNER',
        createdAt: new Date().toISOString(),
        lastLoginAt: null,
      },
      status: 'authenticated',
    });
    renderWith('/dashboard');
    expect(await screen.findByRole('heading', { name: /dashboard/i })).toBeInTheDocument();
    expect(api.auth.me).toHaveBeenCalledTimes(1);
  });

  it('logs out stale restored sessions before protected number queries run', async () => {
    apiMocks.authMe.mockRejectedValueOnce(new ApiError(401, 'Unauthorized'));
    useAuthStore.setState({
      token: 'expired-token',
      user: {
        id: 'u1',
        email: 'owner@example.com',
        role: 'OWNER',
        createdAt: new Date().toISOString(),
        lastLoginAt: null,
      },
      status: 'authenticated',
    });

    renderWith('/dashboard');

    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    expect(api.auth.me).toHaveBeenCalledTimes(1);
    expect(api.numbers.list).not.toHaveBeenCalled();
    expect(useAuthStore.getState().token).toBeNull();
  });

  it('renders the not-found page for unknown routes', () => {
    renderWith('/this-does-not-exist');
    expect(screen.getByRole('heading', { name: /not found/i })).toBeInTheDocument();
  });
});

describe('App routing by experience', () => {
  const voiceUser = {
    id: 'u2',
    email: 'test@example.com',
    role: 'OPERATOR' as const,
    experience: 'voice' as const,
    createdAt: new Date().toISOString(),
    lastLoginAt: null,
  };

  it('sends voice app accounts to the voice app instead of the console', async () => {
    apiMocks.authMe.mockResolvedValue(voiceUser);
    useAuthStore.setState({ token: 'voice-token', user: voiceUser, status: 'authenticated' });
    renderWith('/dashboard');
    // The whole app mounts here; a machine running the rest of the suite at the
    // same time can take a few seconds to get through auth and the redirect.
    expect(await screen.findByText('Voice app', {}, { timeout: 15_000 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /dashboard/i })).not.toBeInTheDocument();
  }, 20_000);

  it('keeps the owner on the console, even when they open a voice app link', async () => {
    useAuthStore.setState({
      token: 'fake-token',
      user: {
        id: 'u1',
        email: 'owner@example.com',
        role: 'OWNER',
        createdAt: new Date().toISOString(),
        lastLoginAt: null,
      },
      status: 'authenticated',
    });
    renderWith('/voice/calls');
    // The whole app mounts here, so the session has to survive the boot: the
    // login page flashing up under load must not be mistaken for the answer.
    expect(
      await screen.findByRole('heading', { name: /dashboard/i }, { timeout: 15_000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Voice app')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /sign in/i })).not.toBeInTheDocument();
  }, 20_000);
});
