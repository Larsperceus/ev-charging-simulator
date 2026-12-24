import { describe, expect, it } from 'vitest';
import { chargerMatchers, type ChargerMatchers } from '../public.js';
import { contains } from '../matchers.js';
import { registerCleanup, setup } from './helpers/mockCsms.js';

declare module 'vitest' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface Matchers<T> extends ChargerMatchers<T> {}
}

expect.extend(chargerMatchers);
registerCleanup();

const fast = { timeout: 50 };

describe('charger matchers', () => {
  it('wait until the status is reached', async () => {
    const t = await setup({ connectors: 2 });
    setTimeout(() => { void t.charger.localStart(2); }, 50);
    await expect(t.charger).toBeCharging({ connectorId: 2 });
    await expect(t.charger).toHaveStatus('Available');
    await expect(t.charger).toHaveStatus('Available', { connectorId: 0 });
    setTimeout(() => { void t.charger.stopConnector(2); }, 50);
    await expect(t.charger).not.toBeCharging({ connectorId: 2 });
    await expect(expect(t.charger).toBeCharging(fast)).rejects.toThrow(
      /Expected EVSE-T connector 1 to be Charging within 50 ms, but it is Available\.\nLast \d+ messages/);
    await expect(expect(t.charger).toBeCharging({ connectorId: 9 })).rejects.toThrow('no connector 9');
  });

  it('look for a message with at least these fields', async () => {
    const t = await setup();
    setTimeout(() => { void t.request('ChangeConfiguration', { key: 'HeartbeatInterval', value: '60' }); }, 50);
    await expect(t.charger).toHaveReceived('ChangeConfiguration', { key: 'HeartbeatInterval' });
    await expect(t.charger).toHaveSent('BootNotification', { chargePointModel: expect.any(String) });
    await expect(t.charger).not.toHaveReceived('Reset');
    await expect(t.charger).not.toHaveSent('ChangeConfiguration'); // that was received
    await expect(expect(t.charger).toHaveReceived('ChangeConfiguration', { value: '30' }, fast)).rejects.toThrow(
      'Expected EVSE-T to have received ChangeConfiguration with {"value":"30"} within 50 ms.\n'
      + 'ChangeConfiguration messages:\n  {"key":"HeartbeatInterval","value":"60"}');
    await expect(expect(t.charger).not.toHaveSent('BootNotification')).rejects.toThrow('not to have sent BootNotification');
    t.charger.clearMessages();
    await expect(t.charger).not.toHaveSent('BootNotification');
  });

  it('compare nested values', () => {
    const actual = { a: 1, list: [{ x: 1, y: 2 }, { x: 3 }], none: null };
    expect(contains(actual, { list: [{ x: 1 }, {}], none: null })).toBe(true);
    expect(contains(actual, { list: [{ x: 1 }] })).toBe(false);
    expect(contains(actual, { list: { 0: {} } })).toBe(false);
    expect(contains(actual, { b: undefined })).toBe(true);
    expect(contains(actual, { a: '1' })).toBe(false);
  });
});
