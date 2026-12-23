import { describe, expect, it, vi } from 'vitest';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

describe('station status (connector 0)', () => {
  it('is reported on boot and restored after a reset', async () => {
    const t = await setup({ connectors: 2 });
    expect(t.statuses()).toEqual(['0:Available', '1:Available', '2:Available']);
    t.forget();

    await t.request('Reset', { type: 'Soft' });
    await vi.waitFor(() => expect(t.statuses()).toEqual([
      '0:Unavailable', '1:Unavailable', '2:Unavailable',
      '0:Available', '1:Available', '2:Available',
    ]), 3000);
  });

  it('follows ChangeAvailability for the whole station, also across a reset', async () => {
    const t = await setup({ connectors: 2 });
    t.forget();
    expect(await t.request('ChangeAvailability', { connectorId: 0, type: 'Inoperative' })).toEqual({ status: 'Accepted' });
    await vi.waitFor(() => expect(t.statuses()).toContain('0:Unavailable'));
    expect(t.charger.getState()).toBe('Unavailable');

    await t.request('Reset', { type: 'Soft' });
    await vi.waitFor(() => expect(t.of('BootNotification')).toHaveLength(1), 3000);
    await vi.waitFor(() => expect(t.statuses().slice(-3)).toEqual(['0:Unavailable', '1:Unavailable', '2:Unavailable']));

    await t.request('ChangeAvailability', { connectorId: 0, type: 'Operative' });
    await vi.waitFor(() => expect(t.statuses().slice(-3).sort()).toEqual(['0:Available', '1:Available', '2:Available']));
  });

  it('becomes unavailable only after the last transaction ended', async () => {
    const t = await setup();
    await t.charger.localStart();
    t.forget();
    expect(await t.request('ChangeAvailability', { connectorId: 0, type: 'Inoperative' })).toEqual({ status: 'Scheduled' });
    expect(t.statuses()).toEqual([]);
    await t.charger.stopConnector();
    expect(t.statuses()).toEqual(['1:Finishing', '1:Unavailable', '0:Unavailable']);
  });

  it('can be faulted: sessions stop and nothing can start until it is cleared', async () => {
    const t = await setup({ connectors: 3 });
    await t.request('ChangeAvailability', { connectorId: 3, type: 'Inoperative' });
    await t.charger.localStart(1);
    t.forget();
    await t.charger.simulate.fault('GroundFailure', { connectorId: 0 });

    expect(t.of('StatusNotification')[0]).toMatchObject({ connectorId: 0, status: 'Faulted', errorCode: 'GroundFailure' });
    expect(t.of('StopTransaction')).toHaveLength(1);
    expect(t.charger.getState()).toBe('Faulted');
    expect(await t.charger.localStart(2)).toEqual({ ok: false, reason: 'connector_unavailable' });

    t.forget();
    await t.charger.simulate.clearFault(0);
    expect(t.statuses()).toEqual(['0:Available', '1:Available', '2:Available', '3:Unavailable']);
    expect((await t.charger.localStart(2)).ok).toBe(true);
  });

  it('getState is not decided by whichever connector changed last', async () => {
    const t = await setup({ connectors: 2 });
    await t.charger.localStart(1);
    await t.charger.simulate.fault('ReaderFailure', { connectorId: 2 });
    expect(t.charger.getState()).toBe('Charging');
  });
});

describe('TriggerMessage', () => {
  const trigger = (t: Awaited<ReturnType<typeof setup>>, requestedMessage: string, connectorId?: number) =>
    t.request('TriggerMessage', { requestedMessage, ...(connectorId === undefined ? {} : { connectorId }) });

  it('reports the station and all connectors without a connectorId', async () => {
    const t = await setup({ connectors: 2 });
    t.forget();
    expect(await trigger(t, 'StatusNotification')).toEqual({ status: 'Accepted' });
    await vi.waitFor(() => expect(t.statuses()).toEqual(['0:Available', '1:Available', '2:Available']));

    t.forget();
    await trigger(t, 'StatusNotification', 2);
    await vi.waitFor(() => expect(t.statuses()).toEqual(['2:Available']));
    expect(await trigger(t, 'StatusNotification', 9)).toEqual({ status: 'Rejected' });
  });

  it('sends meter values without a transaction', async () => {
    const t = await setup({ connectors: 2, meter: { startWh: 1500, auto: false } });
    await t.charger.localStart(2);
    t.forget();
    await trigger(t, 'MeterValues');
    await vi.waitFor(() => expect(t.of('MeterValues')).toHaveLength(2));
    const [idle, charging] = t.of('MeterValues');
    expect(idle).not.toHaveProperty('transactionId');
    expect(idle.meterValue[0].sampledValue[0]).toMatchObject({ value: '1.500', context: 'Trigger' });
    expect(charging.transactionId).toBe(100);
  });

  it('reports Idle when no firmware update or upload is running', async () => {
    const t = await setup();
    await trigger(t, 'FirmwareStatusNotification');
    await trigger(t, 'DiagnosticsStatusNotification');
    await vi.waitFor(() => expect(t.of('DiagnosticsStatusNotification')).toEqual([{ status: 'Idle' }]));
    expect(t.of('FirmwareStatusNotification')).toEqual([{ status: 'Idle' }]);
  });

  it('answers NotImplemented for unknown messages', async () => {
    const t = await setup();
    expect(await trigger(t, 'Nonsense')).toEqual({ status: 'NotImplemented' });
  });
});
