import { describe, expect, it, vi } from 'vitest';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

type Context = Awaited<ReturnType<typeof setup>>;
const configure = async (t: Context, key: string, value: string) =>
  expect(await t.request('ChangeConfiguration', { key, value })).toEqual({ status: 'Accepted' });
const remoteStart = (t: Context, idTag = 'A') => t.request('RemoteStartTransaction', { connectorId: 1, idTag });
const meterContexts = (t: Context) => t.of('MeterValues').map(m => m.meterValue[0].sampledValue[0].context);

describe('requirePlugIn and ConnectionTimeOut', () => {
  it('starts the transaction once the car is plugged in', async () => {
    const t = await setup({ requirePlugIn: true });
    t.forget();
    expect(await remoteStart(t)).toEqual({ status: 'Accepted' });
    await t.charger.waitForStatus('Preparing');
    expect(await remoteStart(t)).toEqual({ status: 'Rejected' });
    expect(t.of('StartTransaction')).toEqual([]);
    await t.charger.plugIn();
    await t.charger.waitForStatus('Charging');
    await vi.waitFor(() => expect(t.statuses()).toEqual(['1:Preparing', '1:Charging']));
  });

  it('gives up without a transaction when nobody plugs in', async () => {
    const t = await setup({ requirePlugIn: true });
    await configure(t, 'ConnectionTimeOut', '0.05');
    t.forget();
    expect(await remoteStart(t)).toEqual({ status: 'Accepted' });
    await vi.waitFor(() => expect(t.statuses()).toEqual(['1:Preparing', '1:Available']));
    expect(await t.charger.localStart()).toEqual({ ok: false, reason: 'connection_timeout' });
    expect(t.of('StartTransaction')).toEqual([]);

    await t.charger.plugIn();
    expect((await t.charger.localStart()).ok).toBe(true);
  });

  it('returns to Reserved when the holder of the reservation does not plug in', async () => {
    const t = await setup({ requirePlugIn: true });
    await configure(t, 'ConnectionTimeOut', '0.05');
    await t.request('ReserveNow', { connectorId: 1, idTag: 'A', reservationId: 5, expiryDate: new Date(Date.now() + 60_000).toISOString() });
    await remoteStart(t);
    await vi.waitFor(() => expect(t.statuses().slice(-2)).toEqual(['1:Preparing', '1:Reserved']));
  });

  it('stops waiting on a fault or a power loss', async () => {
    const t = await setup({ requirePlugIn: true });
    const start = t.charger.localStart();
    await t.charger.waitForStatus('Preparing');
    await t.charger.simulate.fault('GroundFailure');
    expect(await start).toEqual({ ok: false, reason: 'connector_unavailable' });
    expect(t.state().state).toBe('Faulted');
    await t.charger.simulate.clearFault();

    const second = t.charger.localStart();
    await t.charger.waitForStatus('Preparing');
    await t.charger.simulate.powerLoss({ forMs: 20 });
    expect((await second).ok).toBe(false);
    expect(t.state()).toMatchObject({ state: 'Available', transactionId: null });
  });
});

describe('ClockAlignedDataInterval', () => {
  it('sends values at fixed times during fastForward, for every connector', async () => {
    const t = await setup({ connectors: 2 });
    t.charger.setClock(new Date('2026-01-01T20:07:00Z'));
    await configure(t, 'ClockAlignedDataInterval', '900');
    await configure(t, 'MeterValuesAlignedData', 'Energy.Active.Import.Register,Power.Active.Import');
    await t.charger.localStart();
    t.forget();
    await t.charger.fastForward(30, { intervalMinutes: 30 });

    expect(meterContexts(t)).toEqual(['Sample.Clock', 'Sample.Clock', 'Sample.Clock', 'Sample.Clock', 'Sample.Periodic']);
    const [first, idle, second] = t.of('MeterValues');
    expect(first).toMatchObject({ connectorId: 1, transactionId: 100 });
    expect(first.meterValue[0].timestamp).toBe('2026-01-01T20:15:00.000Z');
    expect(second.meterValue[0].timestamp).toBe('2026-01-01T20:30:00.000Z');
    expect(first.meterValue[0].sampledValue).toHaveLength(2);
    expect(idle.connectorId).toBe(2);
    expect(idle).not.toHaveProperty('transactionId');
    expect(t.charger.getMeterValue()).toBe(1_840);
  });

  it('sends each quarter once when starting exactly on the clock', async () => {
    const t = await setup();
    await configure(t, 'ClockAlignedDataInterval', '900');
    await t.charger.localStart();
    t.charger.setClock(new Date('2026-01-01T20:00:00Z'));
    await t.charger.fastForward(60);
    expect(meterContexts(t).filter(c => c === 'Sample.Clock')).toHaveLength(4);
  });

  it('works live and can be switched off', async () => {
    const t = await setup({ meter: { startWh: 0 } });
    await configure(t, 'ClockAlignedDataInterval', '0.1');
    await vi.waitFor(() => expect(t.of('MeterValues').length).toBeGreaterThan(1));
    await configure(t, 'ClockAlignedDataInterval', '0');
    t.forget();
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(t.of('MeterValues')).toEqual([]);
  });
});

describe('other settings', () => {
  it('AuthorizeRemoteTxRequests=false skips Authorize', async () => {
    const t = await setup();
    await configure(t, 'AuthorizeRemoteTxRequests', 'false');
    await remoteStart(t);
    await t.charger.waitForStatus('Charging');
    expect(t.of('Authorize')).toEqual([]);
  });

  it('LocalPreAuthorize skips Authorize for a known idTag only', async () => {
    const t = await setup();
    await configure(t, 'LocalPreAuthorize', 'true');
    for (const tag of ['A', 'A', 'B']) {
      await t.charger.localStart(1, tag);
      await t.charger.stopConnector();
    }
    expect(t.of('Authorize')).toEqual([{ idTag: 'A' }, { idTag: 'B' }]);
  });

  it('WebSocketPingInterval pings the CSMS', async () => {
    const t = await setup();
    await configure(t, 'WebSocketPingInterval', '0.02');
    await vi.waitFor(() => expect(t.pings()).toBeGreaterThan(1));
    await configure(t, 'WebSocketPingInterval', '0');
    const pings = t.pings();
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(t.pings() - pings).toBeLessThanOrEqual(1);
  });

  it('refuses impossible values and unknown keys', async () => {
    const t = await setup();
    const change = (key: string, value: string) => t.request('ChangeConfiguration', { key, value });
    expect(await change('ConnectionTimeOut', 'soon')).toEqual({ status: 'Rejected' });
    expect(await change('HeartbeatInterval', '-1')).toEqual({ status: 'Rejected' });
    expect(await change('LocalAuthorizeOffline', 'maybe')).toEqual({ status: 'Rejected' });
    expect(await change('MeterValuesAlignedData', 'Nonsense')).toEqual({ status: 'Rejected' });
    expect(await change('Nonsense', '1')).toEqual({ status: 'NotSupported' });
  });
});
