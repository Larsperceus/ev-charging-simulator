/**
 * The behaviour that the Open Charge Alliance tests in a charge point with OCPP 1.6, by the number of its test case.
 * Written from scratch after the public "Test case document OCTT for OCPP 1.6" (2026-02). This is not a certification.
 */
import { createServer } from 'node:http';
import { X509Certificate, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ChargingProfile } from '../public.js';
import { issue, signRequest } from './helpers/certificates.js';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

type Context = Awaited<ReturnType<typeof setup>>;
const Accepted = { status: 'Accepted' };
const Rejected = { status: 'Rejected' };
const eventually = <T>(check: () => T) => vi.waitFor(check, 6_000);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const start = (properties: Parameters<typeof setup>[0] = {}, options: Parameters<typeof setup>[1] = {}) =>
  setup({ requirePlugIn: true, ...(properties as object) }, options);
const configure = async (t: Context, values: Record<string, string>) => {
  for (const [key, value] of Object.entries(values)) expect(await t.request('ChangeConfiguration', { key, value })).toEqual(Accepted);
};
const read = async (t: Context, key: string) => (await t.request('GetConfiguration', { key: [key] })).configurationKey[0]?.value;

/** The messages so far in short: the statuses of connector 1, and the reason or reservation of a transaction. */
const flow = (t: Context) => t.received.flatMap(({ action, payload }) => {
  if (action === 'StatusNotification') return payload.connectorId === 1 ? [payload.status] : [];
  if (action === 'StopTransaction') return [`Stop:${payload.reason}`];
  if (action === 'StartTransaction') return ['Start'];
  if (action === 'FirmwareStatusNotification' || action === 'DiagnosticsStatusNotification') return [`${action.slice(0, 4)}:${payload.status}`];
  if (action === 'SignedFirmwareStatusNotification') return [`Firm:${payload.status}`];
  return ['BootNotification', 'Authorize'].includes(action) ? [action] : [];
});
const expectFlow = (t: Context, ...expected: string[]) => eventually(() => expect(flow(t)).toEqual(expected));
/** For steps that may come in another order. */
const expectSteps = (t: Context, ...expected: string[]) => eventually(() => expect(flow(t).sort()).toEqual(expected.sort()));

const remoteStart = (t: Context, idTag = 'TAG', rest = {}) => t.request('RemoteStartTransaction', { connectorId: 1, idTag, ...rest });
/** Remote start, then the car. Returns the id of the transaction. */
async function charging(t: Context, idTag = 'TAG'): Promise<number> {
  expect(await remoteStart(t, idTag)).toEqual(Accepted);
  await t.charger.waitForStatus('Preparing');
  await t.charger.plugIn();
  await t.charger.waitForStatus('Charging');
  await eventually(() => expect(flow(t).at(-1)).toBe('Charging'));
  t.forget();
  return t.state().transactionId!;
}
async function cached(t: Context): Promise<void> {
  await charging(t);
  await t.charger.stopConnector();
  await t.charger.unplug();
  t.forget();
}
const reserve = (t: Context, rest = {}) =>
  t.request('ReserveNow', { connectorId: 1, idTag: 'TAG', reservationId: 5, expiryDate: new Date(Date.now() + 60_000).toISOString(), ...rest });

describe('booting', () => {
  it.each([['TC_001', 'Rejected'], ['TC_002', 'Pending']])('%s: tries again after %s', async (_id, status) => {
    let boots = 0;
    const t = await setup({}, { connect: false, replies: { BootNotification: () => (boots++ ? { ...Accepted, interval: 1 } : { status, interval: 1 }) } });
    void t.charger.connect().catch(() => undefined);
    await expectFlow(t, 'BootNotification');
    const first = Date.now();
    if (status === 'Pending') {
      await wait(50);
      expect((await t.request('GetConfiguration')).configurationKey.length).toBeGreaterThan(20);
      await configure(t, { MeterValueSampleInterval: '7' });
      expect(await read(t, 'MeterValueSampleInterval')).toBe('7');
    }
    await expectFlow(t, 'BootNotification', 'BootNotification', 'Available');
    expect(Date.now() - first).toBeGreaterThan(900);
    expect(t.statuses().sort()).toEqual(['0:Available', '1:Available']);
    await eventually(() => expect(t.of('Heartbeat').length).toBeGreaterThan(1));
  });
});

describe('charging', () => {
  it('TC_003: the car first', async () => {
    const t = await start();
    t.forget();
    await t.charger.plugIn();
    await expectFlow(t, 'Preparing');
    await t.charger.localStart(1, 'TAG');
    await expectFlow(t, 'Preparing', 'Authorize', 'Start', 'Charging');
  });

  it('TC_004_1: the card first', async () => {
    const t = await start();
    t.forget();
    void t.charger.localStart(1, 'TAG');
    await expectFlow(t, 'Authorize', 'Preparing');
    await t.charger.plugIn();
    await expectFlow(t, 'Authorize', 'Preparing', 'Start', 'Charging');
  });

  it('TC_004_2: the card, but no car', async () => {
    const t = await start();
    await configure(t, { ConnectionTimeOut: '1' });
    t.forget();
    await t.charger.localStart(1, 'TAG');
    await expectFlow(t, 'Authorize', 'Preparing', 'Available');
  });

  it('TC_068: only the card that started may stop', async () => {
    const t = await start();
    await charging(t);
    expect((await t.charger.stopConnector(1, 'OTHER')).ok).toBe(false);
    expect(t.of('StopTransaction')).toEqual([]);
    t.forget();
    await t.charger.stopConnector(1, 'TAG');
    await expectSteps(t, 'Stop:Local', 'Finishing');
    expect(t.of('StopTransaction')[0].idTag).toBe('TAG');
  });

  it('TC_069: or one of the same group', async () => {
    const info = { idTagInfo: { ...Accepted, parentIdTag: 'GROUP' } };
    const t = await start({}, { replies: { Authorize: info, StartTransaction: { transactionId: 9, ...info } } });
    await charging(t);
    await t.charger.stopConnector(1, 'OTHER');
    await expectSteps(t, 'Authorize', 'Stop:Local', 'Finishing');
    expect(t.of('StopTransaction')[0].idTag).toBe('OTHER');
  });

  it('TC_005_1: the car leaves, and the cable comes free', async () => {
    const t = await start();
    await charging(t);
    await t.charger.unplug();
    await eventually(() => expect(flow(t).at(-1)).toBe('Available'));
    await expectSteps(t, 'Finishing', 'Stop:EVDisconnected', 'Available');
  });

  it('TC_005_2: the car leaves, and the cable stays', async () => {
    const t = await start();
    await configure(t, { UnlockConnectorOnEVSideDisconnect: 'false' });
    await charging(t);
    await t.charger.unplug();
    await expectSteps(t, 'Finishing', 'Stop:EVDisconnected');
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'Unlocked' });
    await eventually(() => expect(flow(t).at(-1)).toBe('Available'));
  });

  it('TC_005_3: the car leaves, but the transaction goes on', async () => {
    const t = await start();
    await configure(t, { StopTransactionOnEVSideDisconnect: 'false', UnlockConnectorOnEVSideDisconnect: 'false' });
    const transactionId = await charging(t);
    await t.charger.unplug();
    await expectFlow(t, 'SuspendedEV');
    expect(t.of('StatusNotification')[0].info).toBe('EV side disconnected');
    expect(await t.request('RemoteStopTransaction', { transactionId })).toEqual(Accepted);
    await eventually(() => expect(flow(t)).toEqual(expect.arrayContaining(['Finishing', 'Stop:Remote'])));
  });
});

describe('cards the charger knows', () => {
  const settings = { AuthorizationCacheEnabled: 'true', LocalPreAuthorize: 'true' };

  it.each([['TC_007_1', false], ['TC_007_2', true]])('%s: starts without asking for a card in the cache (remote: %s)', async (_id, remote) => {
    const t = await start();
    await configure(t, settings);
    await cached(t);
    if (remote) expect(await remoteStart(t)).toEqual(Accepted);
    else void t.charger.localStart(1, 'TAG');
    await expectFlow(t, 'Preparing');
    await t.charger.plugIn();
    await expectFlow(t, 'Preparing', 'Start', 'Charging');
  });

  it.each([['TC_061_1', false], ['TC_061_2', true]])('%s: asks again after ClearCache (remote: %s)', async (_id, remote) => {
    const t = await start();
    await configure(t, settings);
    await cached(t);
    expect(await t.request('ClearCache')).toEqual(Accepted);
    if (remote) await remoteStart(t);
    else void t.charger.localStart(1, 'TAG');
    await expectFlow(t, 'Authorize', 'Preparing');
  });

  it.each([['TC_008_1', false], ['TC_008_2', true]])('%s: starts without asking for a card in the local list (remote: %s)', async (_id, remote) => {
    const t = await start();
    await configure(t, { LocalPreAuthorize: 'true', AuthorizationCacheEnabled: 'false', LocalAuthListEnabled: 'true' });
    expect(await t.request('GetLocalListVersion')).toEqual({ listVersion: 0 });
    expect(await t.request('SendLocalList', { listVersion: 1, updateType: 'Full', localAuthorizationList: [{ idTag: 'TAG', idTagInfo: Accepted }] })).toEqual(Accepted);
    t.forget();
    if (remote) expect(await remoteStart(t)).toEqual(Accepted);
    else void t.charger.localStart(1, 'TAG');
    await expectFlow(t, 'Preparing');
    await t.charger.plugIn();
    await expectFlow(t, 'Preparing', 'Start', 'Charging');
  });
});

describe('remote start and stop', () => {
  it.each(['true', 'false'])('TC_010: the car first, AuthorizeRemoteTxRequests %s', async ask => {
    const t = await start();
    await configure(t, { AuthorizeRemoteTxRequests: ask });
    t.forget();
    await t.charger.plugIn();
    await expectFlow(t, 'Preparing');
    expect(await remoteStart(t)).toEqual(Accepted);
    await expectFlow(t, 'Preparing', ...(ask === 'true' ? ['Authorize'] : []), 'Start', 'Charging');
    expect(t.of('StartTransaction')[0]).toMatchObject({ connectorId: 1, idTag: 'TAG' });
  });

  it('TC_011_1: accepts first, asks for the card, and waits for the car', async () => {
    const t = await start({}, { replies: { Authorize: 'silent' } });
    t.forget();
    expect(await remoteStart(t)).toEqual(Accepted);
    await expectFlow(t, 'Authorize');
    await t.charger.shutdown();
    const u = await start();
    u.forget();
    await remoteStart(u);
    await expectFlow(u, 'Authorize', 'Preparing');
    await u.charger.plugIn();
    await expectFlow(u, 'Authorize', 'Preparing', 'Start', 'Charging');
  });

  it('TC_011_2: gives up when no car comes', async () => {
    const t = await start();
    await configure(t, { ConnectionTimeOut: '1' });
    t.forget();
    await remoteStart(t);
    await expectFlow(t, 'Authorize', 'Preparing', 'Available');
  });

  it('TC_012: stops', async () => {
    const t = await start();
    const transactionId = await charging(t);
    expect(await t.request('RemoteStopTransaction', { transactionId })).toEqual(Accepted);
    await expectSteps(t, 'Stop:Remote', 'Finishing');
  });

  it('TC_026, TC_027, TC_028: refuses what it cannot do', async () => {
    const t = await start();
    const zero = await t.request('RemoteStartTransaction', { connectorId: 0, idTag: 'TAG' });
    expect([zero.status, zero.error]).toEqual(expect.arrayContaining([expect.stringMatching(/Rejected|Violation/)]));
    await configure(t, { LocalPreAuthorize: 'false' });
    await charging(t);
    expect(await remoteStart(t)).toEqual(Rejected);
    expect(await t.request('RemoteStopTransaction', { transactionId: 987_654 })).toEqual(Rejected);
    expect(flow(t)).toEqual([]);
  });

  it.each([['TC_023_4', false], ['TC_023_5', true]])('%s: a refused card does not start (remote: %s)', async (_id, remote) => {
    const t = await start({}, { replies: { Authorize: { idTagInfo: { status: 'Invalid' } } } });
    await configure(t, { MinimumStatusDuration: '1', LocalPreAuthorize: 'true' });
    await wait(1_100);
    t.forget();
    if (remote) expect(await remoteStart(t, 'BAD')).toEqual(Accepted);
    else await t.charger.localStart(1, 'BAD');
    await expectFlow(t, 'Authorize');
    await t.charger.plugIn();
    await expectFlow(t, 'Authorize', 'Preparing');
    await wait(200);
    expect(t.of('StartTransaction')).toEqual([]);
  });

  it('TC_024: a lock that fails', async () => {
    const t = await start();
    t.forget();
    await remoteStart(t);
    await t.charger.waitForStatus('Preparing');
    await t.charger.simulate.fault('ConnectorLockFailure');
    await expectFlow(t, 'Authorize', 'Preparing', 'Faulted');
    expect(t.of('StatusNotification').at(-1).errorCode).toBe('ConnectorLockFailure');
  });
});

describe('restarting', () => {
  it.each([['TC_013', 'Hard'], ['TC_014', 'Soft']])('%s: %s reset keeps a connector unavailable', async (_id, type) => {
    const t = await start({ connectors: 2 });
    expect(await t.request('ChangeAvailability', { connectorId: 1, type: 'Inoperative' })).toEqual(Accepted);
    await expectFlow(t, 'BootNotification', 'Available', 'Unavailable');
    t.forget();
    expect(await t.request('Reset', { type })).toEqual(Accepted);
    await eventually(() => expect(t.statuses()).toEqual(['0:Available', '1:Unavailable', '2:Available']));
    expect(await t.request('ChangeAvailability', { connectorId: 1, type: 'Operative' })).toEqual(Accepted);
    await expectFlow(t, 'BootNotification', 'Unavailable', 'Available');
  });

  it('TC_015: hard reset while charging', async () => {
    const t = await start();
    await charging(t);
    await t.request('Reset', { type: 'Hard' });
    await expectFlow(t, 'BootNotification', 'Stop:HardReset', 'Finishing');
  });

  it('TC_016: soft reset while charging', async () => {
    const t = await start();
    await charging(t);
    await t.request('Reset', { type: 'Soft' });
    await expectFlow(t, 'Finishing', 'Stop:SoftReset', 'BootNotification', 'Finishing');
  });

  it('TC_032_1: power loss with backup power', async () => {
    const t = await start();
    await charging(t);
    await t.charger.simulate.powerLoss({ forMs: 20, backupPower: true });
    await expectFlow(t, 'Finishing', 'Stop:PowerLoss', 'BootNotification', 'Finishing');
  });

  it('TC_032_2: power loss without', async () => {
    const t = await start();
    await charging(t);
    await t.charger.simulate.powerLoss({ forMs: 20 });
    await expectFlow(t, 'BootNotification', 'Stop:PowerLoss', 'Finishing');
  });

  it('TC_034: an unavailable station stays so', async () => {
    const t = await start({ connectors: 2 });
    const all = ['0:Unavailable', '1:Unavailable', '2:Unavailable'];
    t.forget();
    expect(await t.request('ChangeAvailability', { connectorId: 0, type: 'Inoperative' })).toEqual(Accepted);
    await eventually(() => expect(t.statuses().sort()).toEqual(all));
    t.forget();
    await t.charger.simulate.powerLoss({ forMs: 20 });
    await eventually(() => expect(t.statuses().sort()).toEqual(all));
  });
});

describe('unlocking', () => {
  it('TC_017_1, TC_018_1: a cable that belongs to the driver', async () => {
    const t = await start();
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'Unlocked' });
    await charging(t);
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'Unlocked' });
    await expectSteps(t, 'Stop:UnlockCommand', 'Finishing');
    await t.charger.unplug();
    await eventually(() => expect(flow(t).at(-1)).toBe('Available'));
  });

  it('TC_017_2, TC_018_2: a fixed cable', async () => {
    const t = await start({ fixedCable: true });
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'NotSupported' });
    await charging(t);
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'NotSupported' });
    await wait(50);
    expect(flow(t)).toEqual([]);
    await configure(t, { UnlockConnectorOnEVSideDisconnect: 'false' });
    await t.charger.unplug();
    await eventually(() => expect(flow(t).at(-1)).toBe('Available'));
  });

  it('TC_030, TC_031: a lock that is stuck, and a connector that does not exist', async () => {
    const t = await start();
    t.charger.simulate.failNext('unlock');
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'UnlockFailed' });
    expect(await t.request('UnlockConnector', { connectorId: 9 })).toEqual({ status: 'NotSupported' });
  });
});

describe('configuration', () => {
  it('TC_019: has all required keys, with the right access', async () => {
    const t = await start({ auth: { password: 'a-password-of-24-chars!!' } });
    expect(await read(t, 'SupportedFeatureProfiles')).toContain('Core');
    const all = await t.request('GetConfiguration');
    const access = Object.fromEntries(all.configurationKey.map((k: any) => [k.key, k.readonly ? 'R' : 'RW']));
    const RW = ['ClockAlignedDataInterval', 'ConnectionTimeOut', 'ConnectorPhaseRotation', 'HeartbeatInterval', 'LocalAuthorizeOffline',
      'LocalPreAuthorize', 'MeterValuesAlignedData', 'MeterValuesSampledData', 'MeterValueSampleInterval', 'ResetRetries',
      'StopTransactionOnInvalidId', 'StopTxnAlignedData', 'StopTxnSampledData', 'TransactionMessageAttempts',
      'TransactionMessageRetryInterval', 'LocalAuthListEnabled', 'AuthorizeRemoteTxRequests', 'UnlockConnectorOnEVSideDisconnect'];
    const R = ['GetConfigurationMaxKeys', 'NumberOfConnectors', 'SupportedFeatureProfiles', 'LocalAuthListMaxLength', 'SendLocalListMaxLength',
      'ChargeProfileMaxStackLevel', 'ChargingScheduleAllowedChargingRateUnit', 'ChargingScheduleMaxPeriods', 'MaxChargingProfilesInstalled'];
    expect(access).toMatchObject(Object.fromEntries([...RW.map(k => [k, 'RW']), ...R.map(k => [k, 'R'])]));
    expect(all.configurationKey.find((k: any) => k.key === 'AuthorizationKey')?.value).toBeUndefined();

    const some = Object.keys(access).slice(0, Number(await read(t, 'GetConfigurationMaxKeys')));
    const answer = await t.request('GetConfiguration', { key: some });
    expect(answer.unknownKey ?? []).toEqual([]);
    expect(answer.configurationKey.map((k: any) => k.key)).toEqual(some);
  });

  it('TC_021, TC_040: takes a value, or refuses it', async () => {
    const t = await start();
    await configure(t, { MeterValueSampleInterval: '33' });
    expect(await read(t, 'MeterValueSampleInterval')).toBe('33');
    expect(await t.request('ChangeConfiguration', { key: 'Testing', value: 'true' })).toEqual({ status: 'NotSupported' });
    expect(await t.request('ChangeConfiguration', { key: 'MeterValueSampleInterval', value: '-1' })).toEqual(Rejected);
  });
});

describe('meter values', () => {
  const measurands = 'Energy.Active.Import.Register,Power.Active.Import,SoC';
  const samples = (t: Context) => t.of('MeterValues').flatMap(m => m.meterValue);
  const check = (values: any[], context: string) => {
    for (const { sampledValue } of values) {
      expect(sampledValue.map((v: any) => v.measurand ?? 'Energy.Active.Import.Register').sort()).toEqual(measurands.split(',').sort());
      for (const v of sampledValue) {
        expect(v.context).toBe(context);
        expect(v.format ?? 'Raw').toBe('Raw');
        if (v.measurand !== 'SoC') expect(v.location).not.toBe('EV');
      }
    }
  };
  const gaps = (values: any[]) => values.slice(1).map((v, i) => Math.round((Date.parse(v.timestamp) - Date.parse(values[i].timestamp)) / 1000));

  it('TC_070: every interval', async () => {
    const t = await start({ meter: { startWh: 0 } });
    await configure(t, { MeterValueSampleInterval: '1', ClockAlignedDataInterval: '0', MeterValuesSampledData: measurands });
    await charging(t);
    await eventually(() => expect(samples(t).length).toBeGreaterThanOrEqual(3));
    check(samples(t), 'Sample.Periodic');
    expect(new Set(gaps(samples(t)))).toEqual(new Set([1]));
  });

  it('TC_071: at fixed times', async () => {
    const t = await start({ meter: { startWh: 0 } });
    await configure(t, { MeterValueSampleInterval: '0', ClockAlignedDataInterval: '2', MeterValuesAlignedData: measurands });
    await charging(t);
    await vi.waitFor(() => expect(samples(t).length).toBeGreaterThanOrEqual(3), 9_000);
    check(samples(t), 'Sample.Clock');
    expect(new Set(gaps(samples(t)))).toEqual(new Set([2]));
    for (const { timestamp } of samples(t)) expect(new Date(timestamp).getUTCSeconds() % 2).toBe(0);
  }, 15_000);

  it('TC_071: once per time, also when a timer fires too early', async () => {
    const t = await start({ meter: { startWh: 0 } });
    await charging(t);
    await configure(t, { MeterValueSampleInterval: '0', ClockAlignedDataInterval: '1', MeterValuesAlignedData: measurands });
    const real = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() - 20); // the timer was set before this
    try {
      await vi.waitFor(() => expect(samples(t).length).toBeGreaterThanOrEqual(3), 9_000);
    } finally {
      clock.mockRestore();
    }
    expect(new Set(gaps(samples(t)))).toEqual(new Set([1]));
  }, 15_000);

  it('TC_036: none is lost without a connection', async () => {
    const t = await start({ meter: { startWh: 0 } });
    await configure(t, { MeterValueSampleInterval: '1' });
    await charging(t);
    await t.charger.simulate.networkLoss({ forMs: 3_500 });
    await eventually(() => expect(samples(t).length).toBeGreaterThanOrEqual(4));
    expect(new Set(gaps(samples(t)))).toEqual(new Set([1]));
  }, 15_000);
});

describe('without a connection', () => {
  const settings = { LocalAuthorizeOffline: 'true', LocalAuthListEnabled: 'true', AuthorizationCacheEnabled: 'true', AllowOfflineTxForUnknownId: 'true' };
  /** Runs `during` while the connection is gone. */
  async function offline(t: Context, during: () => Promise<unknown>) {
    t.forget();
    const back = t.charger.simulate.networkLoss({ forMs: 300 });
    await during();
    expect(flow(t)).toEqual([]);
    await back;
  }
  const chargeOffline = (t: Context) => async () => {
    await t.charger.plugIn();
    expect((await t.charger.localStart(1, 'TAG')).ok).toBe(true);
  };

  it('TC_037_1: starts, and reports it afterwards', async () => {
    const t = await start();
    await configure(t, settings);
    await offline(t, chargeOffline(t));
    await expectFlow(t, 'Start', 'Charging');
  });

  it.each([
    ['TC_037_2', 'false', ['Start', 'Charging', 'SuspendedEVSE']],
    ['TC_037_3', 'true', ['Start', 'Charging', 'Finishing', 'Stop:DeAuthorized']],
  ])('%s: a card that turns out to be invalid, StopTransactionOnInvalidId %s', async (_id, stop, expected) => {
    const t = await start({}, { replies: { StartTransaction: { transactionId: 3, idTagInfo: { status: 'Invalid' } } } });
    await configure(t, { ...settings, StopTransactionOnInvalidId: stop, MaxEnergyOnInvalidId: '0' });
    await offline(t, chargeOffline(t));
    await expectFlow(t, ...expected);
  });

  it('TC_038: stops', async () => {
    const t = await start();
    await charging(t);
    await offline(t, () => t.charger.stopConnector(1, 'TAG'));
    await expectFlow(t, 'Stop:Local', 'Finishing');
  });

  it('TC_039: a whole transaction', async () => {
    const t = await start();
    await configure(t, settings);
    await offline(t, async () => {
      await chargeOffline(t)();
      await t.charger.stopConnector(1, 'TAG');
      await t.charger.unplug();
    });
    await expectFlow(t, 'Start', 'Stop:Local');
  });
});

it('TC_041: a fault prevents charging', async () => {
  const t = await start();
  t.forget();
  await t.charger.simulate.fault('GroundFailure');
  await expectFlow(t, 'Faulted');
  await t.charger.localStart(1, 'TAG');
  expect(await remoteStart(t)).toEqual(Rejected);
  await expectFlow(t, 'Faulted');
});

describe('the local list', () => {
  const list = (listVersion: number, updateType = 'Full', rest: object = { localAuthorizationList: [{ idTag: 'TAG', idTagInfo: Accepted }] }) =>
    ({ listVersion, updateType, ...rest });

  it('TC_042, TC_043_1: turned off, or empty', async () => {
    const t = await start();
    expect(await t.request('SendLocalList', list(1, 'Full', {}))).toEqual(Accepted);
    expect(await t.request('GetLocalListVersion')).toEqual({ listVersion: 0 });
    await configure(t, { LocalAuthListEnabled: 'false' });
    expect(await t.request('GetLocalListVersion')).toEqual({ listVersion: -1 });
    expect(await t.request('SendLocalList', list(1))).toEqual({ status: 'NotSupported' });
  });

  it('TC_043: updates it', async () => {
    const t = await start();
    const version = async () => (await t.request('GetLocalListVersion')).listVersion;
    expect(await t.request('SendLocalList', list(2))).toEqual(Accepted);
    expect(await version()).toBe(2);
    expect(await t.request('SendLocalList', list(5, 'Differential'))).toEqual(Accepted);
    expect(await version()).toBe(5);
    expect(await t.request('SendLocalList', list(4, 'Differential'))).toEqual({ status: 'VersionMismatch' });
    expect(await version()).toBe(5);
  });
});

describe('firmware and logs', () => {
  const root = issue('Root', { ca: true });
  const signer = issue('Firmware', { issuer: root });
  const firmware = Buffer.from('firmware 2.0.0');
  async function fileServer() {
    const uploads: string[] = [];
    const http = createServer((request, response) => {
      if (request.method === 'PUT') uploads.push(request.url!);
      request.resume().on('end', () => {
        if (request.method === 'PUT') response.writeHead(201).end();
        else if (request.url === '/fw-2.0.0.bin') response.end(firmware);
        else response.writeHead(404).end();
      });
    });
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(http.address() as { port: number }).port}/`, uploads, close: () => http.close() };
  }
  async function ready(properties = {}) {
    const t = await start({ transferFiles: true, ...properties });
    t.charger.getClient().setFirmwareTimings({ downloadMs: 20, installMs: 20 });
    const files = await fileServer();
    t.forget();
    return { t, files };
  }
  const update = (t: Context, location: string) => t.request('UpdateFirmware', { location, retrieveDate: new Date().toISOString(), retries: 0 });
  const withoutUnavailable = (t: Context) => flow(t).filter(step => step !== 'Unavailable');

  it('TC_044_1: installs', async () => {
    const { t, files } = await ready();
    expect(await update(t, `${files.url}fw-2.0.0.bin`)).toEqual({});
    await eventually(() => expect(withoutUnavailable(t).filter(s => s !== 'Available'))
      .toEqual(['Firm:Downloading', 'Firm:Downloaded', 'Firm:Installing', 'BootNotification', 'Firm:Installed']));
    await eventually(() => expect(flow(t)).toContain('Available'));
    files.close();
  });

  it('TC_044_2: a file that does not exist', async () => {
    const { t, files } = await ready();
    await update(t, `${files.url}does_not_exist_fw-2.0.0.bin`);
    await expectFlow(t, 'Firm:Downloading', 'Firm:DownloadFailed');
    expect(t.state().state).toBe('Available');
    files.close();
  });

  it('TC_044_3: a file that cannot be installed', async () => {
    const { t, files } = await ready();
    t.charger.simulate.failNext('firmwareInstall');
    await update(t, `${files.url}fw-2.0.0.bin`);
    await eventually(() => expect(flow(t).filter(s => s.startsWith('Firm:')))
      .toEqual(['Firm:Downloading', 'Firm:Downloaded', 'Firm:Installing', 'Firm:InstallationFailed']));
    await eventually(() => expect(t.state().state).toBe('Available'));
    files.close();
  });

  it('TC_045: sends its diagnostics, or fails', async () => {
    const { t, files } = await ready();
    const { fileName } = await t.request('GetDiagnostics', { location: files.url });
    await expectFlow(t, 'Diag:Uploading', 'Diag:Uploaded');
    expect(files.uploads).toEqual([`/${fileName}`]);
    t.forget();
    await t.request('GetDiagnostics', { location: 'ftp://127.0.0.1:21/files/failedLocation', retries: 0 });
    await expectFlow(t, 'Diag:Uploading', 'Diag:UploadFailed');
    files.close();
  });

  it('TC_079: sends its security log', async () => {
    const { t, files } = await ready({ security: true });
    expect(await t.request('GetLog', { logType: 'SecurityLog', requestId: 4, log: { remoteLocation: files.url } })).toMatchObject(Accepted);
    await eventually(() => expect(t.of('LogStatusNotification')).toEqual([{ status: 'Uploading', requestId: 4 }, { status: 'Uploaded', requestId: 4 }]));
    expect(files.uploads).toHaveLength(1);
    files.close();
  });

  const signedUpdate = (t: Context, url: string, signature: string) => t.request('SignedUpdateFirmware', {
    requestId: 1, firmware: { location: `${url}fw-2.0.0.bin`, retrieveDateTime: new Date().toISOString(), signingCertificate: signer.pem, signature },
  });

  it('TC_080: installs signed firmware', async () => {
    const { t, files } = await ready({ security: { manufacturerCa: root.pem } });
    expect(await signedUpdate(t, files.url, sign('sha256', firmware, signer.key).toString('base64'))).toEqual(Accepted);
    const steps = ['Downloading', 'Downloaded', 'SignatureVerified', 'Installing', 'Installed'];
    await eventually(() => expect(t.of('SignedFirmwareStatusNotification').map(s => s.status).filter(s => s !== 'InstallRebooting')).toEqual(steps));
    expect(t.of('BootNotification')).toHaveLength(1);
    await eventually(() => expect(t.state().state).toBe('Available'));
    files.close();
  });

  it('TC_081: refuses a wrong signature', async () => {
    const { t, files } = await ready({ security: { manufacturerCa: root.pem } });
    expect(await signedUpdate(t, files.url, sign('sha256', Buffer.from('else'), signer.key).toString('base64'))).toEqual(Accepted);
    await eventually(() => expect(t.of('SignedFirmwareStatusNotification').map(s => s.status)).toEqual(['Downloading', 'Downloaded', 'InvalidSignature']));
    await eventually(() => expect(t.of('SecurityEventNotification').map(e => e.type)).toContain('InvalidFirmwareSignature'));
    files.close();
  });
});

describe('reservations', () => {
  it('TC_046_1: only the right card can start', async () => {
    const t = await start();
    t.forget();
    expect(await reserve(t)).toEqual(Accepted);
    await expectFlow(t, 'Reserved');
    expect((await t.charger.localStart(1, 'OTHER')).ok).toBe(false);
    await expectFlow(t, 'Reserved');
    void t.charger.localStart(1, 'TAG');
    await expectFlow(t, 'Reserved', 'Authorize', 'Preparing');
    await t.charger.plugIn();
    await expectFlow(t, 'Reserved', 'Authorize', 'Preparing', 'Start', 'Charging');
    expect(t.of('StartTransaction')[0]).toMatchObject({ idTag: 'TAG', reservationId: 5 });
  });

  it.each([['TC_046_2', 1], ['TC_049', 0]])('%s: a remote start uses it, connector %i', async (_id, connectorId) => {
    const t = await start({ connectors: 2 });
    await t.request('ChangeAvailability', { connectorId: 2, type: 'Inoperative' });
    t.forget();
    expect(await reserve(t, { connectorId })).toEqual(Accepted);
    await eventually(() => expect(t.of('StatusNotification').map(s => s.status)).toEqual(['Reserved']));
    await remoteStart(t);
    await t.charger.waitForStatus('Preparing');
    await t.charger.plugIn();
    await eventually(() => expect(t.of('StartTransaction')).toMatchObject([{ idTag: 'TAG', reservationId: 5 }]));
  });

  it('TC_047: expires', async () => {
    const t = await start();
    t.forget();
    await reserve(t, { expiryDate: new Date(Date.now() + 500).toISOString() });
    await expectFlow(t, 'Reserved', 'Available');
    await charging(t, 'OTHER');
  });

  it('TC_048: says why not', async () => {
    const t = await start({ connectors: 3 });
    await t.charger.simulate.fault('GroundFailure', { connectorId: 1 });
    await t.charger.plugIn({}, 2);
    await t.request('ChangeAvailability', { connectorId: 3, type: 'Inoperative' });
    const answers = [];
    for (const connectorId of [1, 2, 3]) answers.push((await reserve(t, { connectorId })).status);
    expect(answers).toEqual(['Faulted', 'Occupied', 'Unavailable']);
  });

  it('TC_050: says why not for the station', async () => {
    const t = await start({ connectors: 2 });
    await t.charger.plugIn({}, 1);
    await t.charger.plugIn({}, 2);
    expect(await reserve(t, { connectorId: 0 })).toEqual({ status: 'Occupied' });
    await t.charger.unplug(1);
    await t.charger.unplug(2);
    await t.charger.simulate.fault('GroundFailure', { connectorId: 0 });
    expect(await reserve(t, { connectorId: 0 })).toEqual({ status: 'Faulted' });
    await t.charger.simulate.clearFault(0);
    await t.request('ChangeAvailability', { connectorId: 0, type: 'Inoperative' });
    expect(await reserve(t, { connectorId: 0 })).toEqual({ status: 'Unavailable' });
  });

  it('TC_048_4, TC_050_4: rejects when it has no reservations', async () => {
    const t = await setup();
    (t.charger.getClient() as any).brandProfile = { name: 'plain', allowedActions: ['GetConfiguration'], config: { mode: 'permissive' } };
    for (const connectorId of [0, 1]) expect(await reserve(t, { connectorId })).toEqual(Rejected);
  });

  it('TC_051, TC_052: cancels only the right one', async () => {
    const t = await start();
    t.forget();
    await reserve(t);
    expect(await t.request('CancelReservation', { reservationId: 6 })).toEqual(Rejected);
    await expectFlow(t, 'Reserved');
    expect(await t.request('CancelReservation', { reservationId: 5 })).toEqual(Accepted);
    await expectFlow(t, 'Reserved', 'Available');
    await remoteStart(t, 'OTHER');
    await t.charger.waitForStatus('Preparing');
    await t.charger.plugIn();
    await eventually(() => expect(t.of('StartTransaction')).toHaveLength(1));
    expect(t.of('StartTransaction')[0]).not.toHaveProperty('reservationId');
  });

  it.each([['TC_053_1', false], ['TC_053_2', true]])('%s: a card of the same group can use it (remote: %s)', async (_id, remote) => {
    const t = await start({}, { replies: { Authorize: { idTagInfo: { ...Accepted, parentIdTag: 'GROUP' } } } });
    await reserve(t, { parentIdTag: 'GROUP' });
    t.forget();
    if (remote) expect(await remoteStart(t, 'OTHER')).toEqual(Accepted);
    else void t.charger.localStart(1, 'OTHER');
    await expectFlow(t, 'Authorize', 'Preparing');
    await t.charger.plugIn();
    await expectFlow(t, 'Authorize', 'Preparing', 'Start', 'Charging');
    expect(t.of('StartTransaction')[0].reservationId).toBe(5);
  });
});

it('TC_054, TC_055: sends what the CSMS asks for', async () => {
  const t = await start();
  t.forget();
  const trigger = (requestedMessage: string, connectorId?: number) => t.request('TriggerMessage', { requestedMessage, connectorId });
  expect(await trigger('MeterValues', 1)).toEqual(Accepted);
  await eventually(() => expect(t.of('MeterValues')).toHaveLength(1));
  expect(t.of('MeterValues')[0]).not.toHaveProperty('transactionId');
  for (const value of t.of('MeterValues')[0].meterValue[0].sampledValue) expect(value.context).toBe('Trigger');
  for (const message of ['Heartbeat', 'StatusNotification', 'DiagnosticsStatusNotification', 'FirmwareStatusNotification']) {
    expect(await trigger(message, message === 'StatusNotification' ? 1 : undefined)).toEqual(Accepted);
    await eventually(() => expect(t.received.at(-1)!.action).toBe(message));
    if (message !== 'Heartbeat' && message !== 'StatusNotification') expect(t.received.at(-1)!.payload).toEqual({ status: 'Idle' });
  }
  t.forget();
  expect(await trigger('MeterValues', 2)).toEqual(Rejected);
  await wait(50);
  expect(t.received).toEqual([]);
});

describe('smart charging', () => {
  type Period = [startPeriod: number, limit: number];
  let id = 1;
  const profile = (purpose: ChargingProfile['chargingProfilePurpose'], duration: number, periods: Period[], rest = {}): ChargingProfile => ({
    chargingProfileId: id++,
    stackLevel: 0,
    chargingProfilePurpose: purpose,
    chargingProfileKind: 'Absolute',
    chargingSchedule: {
      duration: duration + 1, chargingRateUnit: 'A', startSchedule: new Date(Date.now() - 1_000).toISOString(),
      chargingSchedulePeriod: periods.map(([startPeriod, limit]) => ({ startPeriod, limit, numberPhases: 3 })),
    },
    ...rest,
  });
  const set = (t: Context, csChargingProfiles: ChargingProfile, connectorId = 1) => t.request('SetChargingProfile', { connectorId, csChargingProfiles });
  /** The periods of the composite schedule. They can be a little off, as the profile began a second ago and time passes during the test. */
  async function expectSchedule(t: Context, duration: number, expected: Period[]) {
    const answer = await t.request('GetCompositeSchedule', { connectorId: 1, duration, chargingRateUnit: 'A' });
    expect(answer).toMatchObject({ ...Accepted, connectorId: 1, chargingSchedule: { duration, chargingRateUnit: 'A' } });
    expect(Math.abs(Date.parse(answer.scheduleStart) - Date.now())).toBeLessThan(2_000);
    const periods = answer.chargingSchedule.chargingSchedulePeriod;
    expect(periods.map((p: any) => p.limit)).toEqual(expected.map(([, limit]) => limit));
    periods.forEach((p: any, i: number) => {
      expect(p.startPeriod).toBeLessThanOrEqual(expected[i][0] + 1);
      expect(p.startPeriod).toBeGreaterThanOrEqual(Math.max(0, expected[i][0] - 3));
    });
  }
  const power = { amps: 32, volts: 230, phases: 3 as const };

  it('TC_056: a default for new transactions', async () => {
    const t = await start({ power });
    expect(await set(t, profile('TxDefaultProfile', 310, [[0, 6]]))).toEqual(Accepted);
    await expectSchedule(t, 300, [[0, 6]]);
  });

  it('TC_057, TC_058, TC_082: during a transaction', async () => {
    const t = await start({ power });
    expect((await set(t, profile('TxProfile', 310, [[0, 6]], { transactionId: 100 }))).status).toBe('Rejected');
    const transactionId = await charging(t);
    expect((await set(t, profile('TxProfile', 310, [[0, 6]], { transactionId: transactionId + 1 }))).status).toBe('Rejected');
    expect(await set(t, profile('TxDefaultProfile', 310, [[0, 7]]))).toEqual(Accepted);
    await expectSchedule(t, 300, [[0, 7]]);
    expect(await set(t, profile('TxProfile', 310, [[0, 6]], { transactionId }))).toEqual(Accepted);
    await expectSchedule(t, 300, [[0, 6]]);
  });

  it('TC_066: combines three profiles', async () => {
    const t = await start({ power });
    const transactionId = await charging(t);
    await set(t, profile('ChargePointMaxProfile', 86_400, [[0, 10]]), 0);
    await set(t, profile('TxDefaultProfile', 300, [[0, 6], [60, 10], [120, 8], [180, 15], [260, 8]]));
    await set(t, profile('TxProfile', 260, [[0, 8], [50, 11], [140, 16], [200, 6], [240, 12]], { transactionId }));
    await expectSchedule(t, 400, [[0, 8], [50, 10], [200, 6], [240, 10], [260, 8], [300, 10]]);
  });

  it('TC_067: clears them one by one', async () => {
    const t = await start({ power });
    const first = profile('TxDefaultProfile', 400, [[0, 6], [60, 8], [200, 10]], { stackLevel: 1 });
    await set(t, first);
    await set(t, profile('TxDefaultProfile', 400, [[0, 7], [100, 9]]));
    await set(t, profile('ChargePointMaxProfile', 86_400, [[0, 11], [200, 12]]), 0);
    expect(await t.request('ClearChargingProfile', { id: first.chargingProfileId })).toEqual(Accepted);
    await expectSchedule(t, 350, [[0, 7], [100, 9]]);
    expect(await t.request('ClearChargingProfile', { chargingProfilePurpose: 'TxDefaultProfile', stackLevel: 0 })).toEqual(Accepted);
    await expectSchedule(t, 350, [[0, 11], [200, 12]]);
    expect(await t.request('ClearChargingProfile')).toEqual(Accepted);
    await expectSchedule(t, 350, [[0, 32]]);
  });

  it('TC_072: stacks them', async () => {
    const t = await start({ power });
    await set(t, profile('TxDefaultProfile', 400, [[0, 6], [100, 8], [200, 10]]));
    await set(t, profile('TxDefaultProfile', 150, [[0, 7], [100, 9]], { stackLevel: 1 }));
    await expectSchedule(t, 350, [[0, 7], [100, 9], [150, 8], [200, 10]]);
  });

  it('TC_059, TC_060: comes with a remote start', async () => {
    const t = await start({ power });
    const wrong = await remoteStart(t, 'TAG', { chargingProfile: profile('TxDefaultProfile', 300, [[0, 6]]) });
    expect(wrong.status ?? wrong.error).toMatch(/^(Rejected|PropertyConstraintViolation)$/);
    expect(await remoteStart(t, 'TAG', { chargingProfile: profile('TxProfile', 310, [[0, 6]]) })).toEqual(Accepted);
    await t.charger.waitForStatus('Preparing');
    await t.charger.plugIn();
    await t.charger.waitForStatus('Charging');
    await expectSchedule(t, 300, [[0, 6]]);
  });
});

it('answers a request before it sends what follows from it', async () => {
  const t = await start({ connectors: 2 });
  await charging(t);
  t.charger.clearMessages();
  await reserve(t, { connectorId: 2, reservationId: 8 });
  await t.request('CancelReservation', { reservationId: 8 });
  await t.request('ChangeAvailability', { connectorId: 2, type: 'Inoperative' });
  await t.request('UnlockConnector', { connectorId: 1 });
  await eventually(() => expect(t.of('StopTransaction')).toHaveLength(1));
  const own = t.charger.messages().filter(m => m.dir === 'send').map(m => (m.msgType === 3 ? 'answer' : m.action));
  expect(own.slice(0, 7)).toEqual(['answer', 'StatusNotification', 'answer', 'StatusNotification', 'answer', 'StatusNotification', 'answer']);
});

it('TC_062: does not know the messages of a vendor', async () => {
  const t = await start();
  expect((await t.request('DataTransfer', { vendorId: 'org.example' })).status).toMatch(/^(Rejected|UnknownMessageId|UnknownVendorId)$/);
});

describe('security', () => {
  const root = issue('Root', { ca: true });
  const server = issue('localhost', { issuer: root, dns: 'localhost' });
  const tls = { cert: server.pem, key: server.keyPem };
  const auth = { password: 'a-password-of-24-chars!!' };
  const passwordOf = (t: Context) => Buffer.from(t.requests.at(-1)!.headers.authorization!.split(' ')[1], 'base64').subarray('EVSE-T:'.length);
  const connections = (t: Context, count: number) => eventually(() => {
    expect(t.requests).toHaveLength(count);
    expect(t.charger.isConnected()).toBe(true);
  });
  const events = (t: Context) => t.of('SecurityEventNotification').map(e => e.type);
  const withCertificate = () => {
    const client = issue('EVSE-T', { issuer: root });
    return setup(csmsUrl => ({ csmsUrl, tls: { ca: root.pem, cert: client.pem, key: client.keyPem }, security: { cpoName: 'Operator' } }),
      { tls: { ...tls, ca: root.pem, requestCert: true, rejectUnauthorized: true }, replies: { SignCertificate: Accepted } });
  };

  it('TC_073, TC_085: uses a new password', async () => {
    const t = await setup({ auth });
    expect(passwordOf(t).toString()).toBe(auth.password);
    const passwords = ['4F43415F4F4354545F61646D696E5F74657374', 'ff00'.repeat(10)];
    for (const [index, value] of passwords.entries()) {
      await configure(t, { AuthorizationKey: value });
      await connections(t, index + 2);
      expect(passwordOf(t).toString('hex')).toBe(value.toLowerCase());
    }
  });

  it('TC_074: renews its certificate', async () => {
    const t = await withCertificate();
    expect(await t.request('ExtendedTriggerMessage', { requestedMessage: 'SignChargePointCertificate' })).toEqual(Accepted);
    await eventually(() => expect(t.of('SignCertificate')).toHaveLength(1));
    const certificateChain = signRequest(t.of('SignCertificate')[0].csr, 'EVSE-T', { issuer: root });
    expect(await t.request('CertificateSigned', { certificateChain })).toEqual(Accepted);
    await connections(t, 2);
    expect(t.clientCertificates[1]).toBe(new X509Certificate(certificateChain).serialNumber);
  });

  it('TC_077: reports a wrong certificate', async () => {
    const t = await withCertificate();
    await t.request('ExtendedTriggerMessage', { requestedMessage: 'SignChargePointCertificate' });
    await eventually(() => expect(t.of('SignCertificate')).toHaveLength(1));
    expect(await t.request('CertificateSigned', { certificateChain: issue('EVSE-T', { issuer: root }).pem })).toEqual(Rejected);
    await eventually(() => expect(events(t)).toContain('InvalidChargePointCertificate'));
  });

  it.each(['ManufacturerRootCertificate', 'CentralSystemRootCertificate'])('TC_075, TC_076: installs and deletes a %s', async certificateType => {
    const t = await setup({ security: true });
    const listed = async () => (await t.request('GetInstalledCertificateIds', { certificateType })).certificateHashData ?? [];
    expect(await t.request('InstallCertificate', { certificateType, certificate: root.pem })).toEqual(Accepted);
    const [certificateHashData, ...others] = await listed();
    expect(others).toEqual([]);
    expect(BigInt(`0x${certificateHashData.serialNumber}`)).toBe(BigInt(`0x${new X509Certificate(root.pem).serialNumber}`));
    // The test case deletes a root certificate for the CSMS too, but requirement M04.FR.06 of the security whitepaper forbids that
    const isDeleted = certificateType === 'ManufacturerRootCertificate';
    expect(await t.request('DeleteCertificate', { certificateHashData })).toEqual({ status: isDeleted ? 'Accepted' : 'Failed' });
    expect(await listed()).toHaveLength(isDeleted ? 0 : 1);
  });

  it.each([
    ['expired', issue('localhost', { issuer: root, dns: 'localhost', to: '2021-01-01' })],
    ['not valid yet', issue('localhost', { issuer: root, dns: 'localhost', from: '2039-01-01' })],
    ['of an unknown root', issue('localhost', { issuer: issue('Else', { ca: true }), dns: 'localhost' })],
    ['for another name', issue('elsewhere', { issuer: root, dns: 'elsewhere' })],
  ])('TC_078: refuses a CSMS with a certificate that is %s', async (_what, wrong) => {
    const t = await setup(csmsUrl => ({ csmsUrl, tls: { ca: root.pem }, security: true }), { tls });
    t.secure.setSecureContext({ cert: wrong.pem, key: wrong.keyPem });
    t.drop();
    await eventually(() => expect(t.charger.isConnected()).toBe(false));
    await wait(300);
    expect(t.requests).toHaveLength(1);
    t.secure.setSecureContext(tls);
    await eventually(() => expect(events(t)).toContain('InvalidCentralSystemCertificate'));
  });

  it('TC_083, TC_084: goes to a higher profile, and not back', async () => {
    const t = await setup(url => ({ auth, security: { csmsUrls: { 2: url } } }), { tls });
    await t.request('InstallCertificate', { certificateType: 'CentralSystemRootCertificate', certificate: root.pem });
    await configure(t, { SecurityProfile: '2' });
    await connections(t, 2);
    t.forget();
    expect(await t.request('Reset', { type: 'Hard' })).toEqual(Accepted);
    await expectFlow(t, 'BootNotification', 'Available');
    expect(t.clientCertificates).toHaveLength(2); // both on the secure address
    expect(await t.request('ChangeConfiguration', { key: 'SecurityProfile', value: '1' })).toEqual(Rejected);
  });

  it('TC_086, TC_087: uses TLS 1.2 or higher with the required ciphers', async () => {
    const client = issue('EVSE-T', { issuer: root });
    for (const ciphers of ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-ECDSA-AES256-GCM-SHA384']) {
      const t = await setup(csmsUrl => ({ csmsUrl, tls: { ca: root.pem, cert: client.pem, key: client.keyPem }, security: true }),
        { tls: { ...tls, ca: root.pem, requestCert: true, rejectUnauthorized: true, ciphers, maxVersion: 'TLSv1.2' } });
      expect(t.clientCertificates).toEqual([new X509Certificate(client.pem).serialNumber]);
      expect(t.requests[0].headers.authorization).toBeUndefined();
      await eventually(() => expect(t.statuses()).toEqual(['0:Available', '1:Available']));
    }
    const old = await setup(csmsUrl => ({ csmsUrl, tls: { ca: root.pem }, security: true }),
      { connect: false, tls: { ...tls, minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' } });
    await expect(old.charger.connect()).rejects.toThrow();
  });
});
