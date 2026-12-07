import { describe, expect, it } from 'vitest';

import { getState, resetSoftphoneRuntimeForTests } from '../hooks/use-softphone-device';
import type { SoftphoneRuntimeState } from '../hooks/use-softphone-device';
import { BOOTSTRAP_READY } from '../test/fakes';

import { callBlockers, statusItems } from './dial-readiness';

function stateWith(patch: Partial<SoftphoneRuntimeState>): SoftphoneRuntimeState {
  resetSoftphoneRuntimeForTests();
  return { ...getState(), initialized: true, ...patch };
}

const READY: Partial<SoftphoneRuntimeState> = {
  bootstrap: BOOTSTRAP_READY,
  deviceStarted: true,
  socketState: 'connected',
  registrationState: 'registered',
  linkState: 'registered',
  micPermission: 'granted',
  sipUsername: 'sp_ABCDEFGHIJKLMNOP',
};

const ok = { hasCallerId: true, destinationAllowed: true, destinationEntered: true };

function item(state: SoftphoneRuntimeState, id: string) {
  return statusItems(state).find((entry) => entry.id === id)!;
}

describe('status items', () => {
  it('does not call a device registered because its socket is up', () => {
    const state = stateWith({
      ...READY,
      registrationState: 'registering',
      linkState: 'registering',
    });
    expect(item(state, 'socket')).toMatchObject({ value: 'Connected', tone: 'ok' });
    expect(item(state, 'registration')).toMatchObject({ value: 'Registering', tone: 'pending' });
  });

  it('shows every axis green only when each is genuinely up', () => {
    const state = stateWith(READY);
    expect(statusItems(state).map((entry) => [entry.id, entry.value])).toEqual([
      ['device', 'Connected'],
      ['registration', 'Registered'],
      ['socket', 'Connected'],
      ['microphone', 'Available'],
      ['output', 'Available'],
      ['call', 'Idle'],
    ]);
  });

  it('does not call the device connected while its WebSocket is down', () => {
    const state = stateWith({ ...READY, socketState: 'disconnected', registrationState: 'failed' });
    expect(item(state, 'device')).toMatchObject({ value: 'Disconnected', tone: 'pending' });
    const givenUp = stateWith({
      ...READY,
      socketState: 'disconnected',
      manualReconnectRequired: true,
    });
    expect(item(givenUp, 'device')).toMatchObject({ value: 'Disconnected', tone: 'bad' });
  });

  it('says Reconnecting while the stack recovers, Disconnected once it has given up', () => {
    const recovering = stateWith({ ...READY, socketState: 'disconnected' });
    expect(item(recovering, 'socket').value).toBe('Reconnecting');
    const givenUp = stateWith({
      ...READY,
      socketState: 'disconnected',
      manualReconnectRequired: true,
    });
    expect(item(givenUp, 'socket')).toMatchObject({ value: 'Disconnected', tone: 'bad' });
  });

  it('names the three microphone failures differently', () => {
    expect(item(stateWith({ micPermission: 'prompt' }), 'microphone').value).toBe(
      'Permission required',
    );
    expect(item(stateWith({ micPermission: 'denied' }), 'microphone').value).toBe('Blocked');
    expect(item(stateWith({ micPermission: 'unavailable' }), 'microphone').value).toBe(
      'Unavailable',
    );
  });

  it('labels the call states the operator sees', () => {
    expect(item(stateWith({ call: { ...getState().call, state: 'ringing' } }), 'call').value).toBe(
      'Ringing',
    );
    expect(
      item(stateWith({ call: { ...getState().call, state: 'answered' } }), 'call'),
    ).toMatchObject({
      value: 'Connected',
      tone: 'ok',
    });
    expect(item(stateWith({ call: { ...getState().call, state: 'held' } }), 'call').value).toBe(
      'On hold',
    );
  });
});

describe('call blockers', () => {
  it('has none when everything is ready', () => {
    expect(callBlockers(stateWith(READY), ok)).toEqual([]);
  });

  it('blocks an unregistered device even with a valid number', () => {
    const state = stateWith({
      ...READY,
      registrationState: 'registering',
      linkState: 'registering',
    });
    expect(callBlockers(state, ok)).toEqual([
      'This device is not registered with the call server.',
    ]);
  });

  it('puts the missing service first when bootstrap failed', () => {
    const state = stateWith({
      problem: {
        kind: 'not-deployed',
        status: 404,
        message:
          'The softphone service is not available on the server yet, so this device cannot connect.',
        detail: 'x',
      },
    });
    expect(callBlockers(state, ok)[0]).toMatch(/not available on the server yet/);
  });

  it('blocks a refused microphone, an offline browser and a call in progress', () => {
    expect(
      callBlockers(stateWith({ ...READY, micPermission: 'denied', micError: 'blocked' }), ok),
    ).toContain('blocked');
    expect(callBlockers(stateWith({ ...READY, online: false }), ok)).toContain(
      'This browser is offline.',
    );
    expect(
      callBlockers(stateWith({ ...READY, call: { ...getState().call, state: 'calling' } }), ok),
    ).toContain('A call is already in progress.');
  });

  it('asks for a number, then for a valid one', () => {
    expect(
      callBlockers(stateWith(READY), {
        hasCallerId: true,
        destinationAllowed: false,
        destinationEntered: false,
      }),
    ).toEqual(['Enter a number to call.']);
    expect(
      callBlockers(stateWith(READY), {
        hasCallerId: true,
        destinationAllowed: false,
        destinationEntered: true,
      }),
    ).toEqual(['Enter a valid US or Canada number.']);
  });

  it('needs an outbound number on the account', () => {
    expect(callBlockers(stateWith(READY), { ...ok, hasCallerId: false })).toEqual([
      'No outbound number is available on this account.',
    ]);
  });
});
