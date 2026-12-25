import { describe, expect, it, vi } from 'vitest';
import { loadBrandProfiles, selectBrandProfile } from '../brandProfiles.js';
import { ChargePointErrorCode } from '../public.js';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

type Context = Awaited<ReturnType<typeof setup>>;
const eventually = <T>(check: () => T) => vi.waitFor(check, 5_000);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const change = async (t: Context, key: string, value: string) => (await t.request('ChangeConfiguration', { key, value })).status;
const value = async (t: Context, key: string) => (await t.request('GetConfiguration', { key: [key] })).configurationKey[0]?.value;
const reserve = async (t: Context, more: object = {}) =>
  (await t.request('ReserveNow', { connectorId: 1, expiryDate: inMinutes(10), idTag: 'A', reservationId: 1, ...more })).status;
const update = (t: Context, more: object = {}) =>
  t.request('UpdateFirmware', { location: 'https://x.test/fw-2.0.0.bin', retrieveDate: new Date().toISOString(), ...more });
const firmware = (t: Context) => t.of('FirmwareStatusNotification').map(s => s.status);
const families = (groups: Record<string, string>) => ({
  Authorize: ({ idTag }: { idTag: string }) => ({ idTagInfo: { status: 'Accepted', ...(groups[idTag] ? { parentIdTag: groups[idTag] } : {}) } }),
});

describe('configuration', () => {
  it('describes the phases of every connector', async () => {
    const t = await setup({ connectors: 2, power: { phases: 3, connectors: { 2: { phases: 1 } } } } as any);
    expect(await value(t, 'ConnectorPhaseRotation')).toBe('1.RST,2.NotApplicable');
    expect(await change(t, 'ConnectorPhaseRotation', '0.RST, 1.STR, 2.Unknown')).toBe('Accepted');
    for (const wrong of ['3.RST', '1.RSS', 'RST', '']) expect(await change(t, 'ConnectorPhaseRotation', wrong)).toBe('Rejected');
    expect(await value(t, 'ConnectorPhaseRotation')).toBe('0.RST, 1.STR, 2.Unknown');
  });

  it('knows keys regardless of upper and lower case', async () => {
    const t = await setup();
    expect(await change(t, 'heartbeatinterval', '77')).toBe('Accepted');
    expect(await t.request('GetConfiguration', { key: ['HEARTBEATINTERVAL', 'Nope'] }))
      .toEqual({ configurationKey: [{ key: 'HeartbeatInterval', readonly: false, value: '77' }], unknownKey: ['Nope'] });
  });

  it('shows the heartbeat interval that the CSMS gave at boot', async () => {
    const t = await setup({}, { replies: { BootNotification: { status: 'Accepted', interval: 123 } } });
    expect(await value(t, 'HeartbeatInterval')).toBe('123');
  });
});

describe('transactionData', () => {
  it('has the samples of the whole transaction when the CSMS asks for them', async () => {
    const t = await setup();
    expect(await change(t, 'StopTxnSampledData', 'Nonsense')).toBe('Rejected');
    await change(t, 'StopTxnSampledData', 'Energy.Active.Import.Register');
    await change(t, 'StopTxnAlignedData', 'Power.Active.Import');
    await change(t, 'ClockAlignedDataInterval', '900');
    t.charger.setClock(new Date('2030-01-01T12:01:00Z'));
    await t.charger.localStart();
    await t.charger.fastForward(30);
    await t.charger.stopConnector();

    const { transactionData } = t.of('StopTransaction')[0];
    expect(transactionData.map((m: any) => m.sampledValue[0].context))
      .toEqual(['Transaction.Begin', 'Sample.Clock', 'Sample.Periodic', 'Sample.Clock', 'Sample.Periodic', 'Transaction.End']);
    expect(transactionData[1]).toMatchObject({ timestamp: '2030-01-01T12:15:00.000Z', sampledValue: [{ measurand: 'Power.Active.Import' }] });

    t.forget();
    await change(t, 'StopTxnSampledData', '');
    await change(t, 'StopTxnAlignedData', '');
    await t.charger.localStart();
    await t.charger.stopConnector();
    expect(t.of('StopTransaction')[0]).not.toHaveProperty('transactionData');
  });

  it('survives a power loss', async () => {
    const t = await setup();
    await change(t, 'StopTxnSampledData', 'Energy.Active.Import.Register');
    await t.charger.localStart();
    await t.charger.simulate.powerLoss({ forMs: 20 });
    await eventually(() => expect(t.of('StopTransaction')[0]).toMatchObject({
      reason: 'PowerLoss', transactionData: [{ sampledValue: [{ context: 'Transaction.Begin' }] }],
    }));
  });

  it('sends no samples with an interval of 0', async () => {
    const t = await setup();
    await change(t, 'MeterValueSampleInterval', '0');
    await t.charger.localStart();
    await t.charger.fastForward(30);
    await t.charger.stopConnector();
    expect(t.of('MeterValues')).toEqual([]);
  });
});

describe('ending a transaction', () => {
  it('gives UnlockCommand as the reason, and does not know connector 9', async () => {
    const t = await setup();
    await t.charger.localStart();
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'Unlocked' });
    await eventually(() => expect(t.of('StopTransaction')[0]?.reason).toBe('UnlockCommand'));
    expect(await t.request('UnlockConnector', { connectorId: 9 })).toEqual({ status: 'NotSupported' });
  });

  it('does not make an unavailable connector available by unlocking it', async () => {
    const t = await setup();
    await t.request('ChangeAvailability', { connectorId: 1, type: 'Inoperative' });
    await t.request('UnlockConnector', { connectorId: 1 });
    expect(t.state().state).toBe('Unavailable');
  });

  it('only lets another card stop it when both are in the same group', async () => {
    const t = await setup({}, { replies: families({ A: 'FAMILY', B: 'family', C: 'OTHER' }) });
    await t.charger.localStart(1, 'A');
    expect(await t.charger.stopConnector(1, 'C')).toEqual({ ok: false, reason: 'authorize_rejected' });
    expect(await t.charger.stopConnector(1, 'D')).toEqual({ ok: false, reason: 'authorize_rejected' });
    expect(await t.charger.stopConnector(1, 'B')).toEqual({ ok: true });
    expect(t.of('StopTransaction')).toMatchObject([{ idTag: 'B', reason: 'Local' }]);

    await t.charger.localStart(1, 'A');
    t.forget();
    expect(await t.charger.stopConnector(1, 'a')).toEqual({ ok: true });
    expect(t.of('Authorize')).toEqual([]);
  });

  it('works for transaction 0', async () => {
    const t = await setup({}, { replies: { StartTransaction: { transactionId: 0, idTagInfo: { status: 'Accepted' } } } });
    await t.charger.localStart();
    expect(await t.request('RemoteStopTransaction', { transactionId: 0 })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(t.of('StopTransaction')[0]?.transactionId).toBe(0));
  });

  it('says that the car was disconnected', async () => {
    const t = await setup();
    await t.charger.plugIn();
    await t.charger.localStart();
    await t.charger.unplug();
    expect(t.of('StatusNotification').filter(s => s.info).map(s => [s.status, s.info]))
      .toEqual([['Finishing', 'EV side disconnected']]);
  });

  it('gives the kind of reset as the reason', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.request('Reset', { type: 'Soft' });
    await eventually(() => expect(t.of('StopTransaction')[0]?.reason).toBe('SoftReset'));
  });
});

describe('reservations', () => {
  it('replaces the one with the same id, also on another connector', async () => {
    const t = await setup({ connectors: 2 });
    expect(await reserve(t)).toBe('Accepted');
    expect(await reserve(t, { idTag: 'B' })).toBe('Accepted');
    expect(await t.charger.localStart(1, 'A')).toEqual({ ok: false, reason: 'reservation_conflict' });
    expect(await reserve(t, { reservationId: 2 })).toBe('Occupied');
    expect(await reserve(t, { connectorId: 2, idTag: 'B' })).toBe('Accepted');
    expect([t.state(1).state, t.state(2).state]).toEqual(['Available', 'Reserved']);
    expect((await t.charger.localStart(2, 'b')).ok).toBe(true);
    expect(t.of('StartTransaction')[0].reservationId).toBe(1);
  });

  it('lets another card of the same group in', async () => {
    const t = await setup({}, { replies: families({ B: 'FAMILY', C: 'OTHER' }) });
    await change(t, 'AuthorizeRemoteTxRequests', 'false');
    await reserve(t, { parentIdTag: 'FAMILY' });
    expect(await t.charger.localStart(1, 'C')).toEqual({ ok: false, reason: 'reservation_conflict' });
    await t.request('RemoteStartTransaction', { connectorId: 1, idTag: 'D' }); // accepted, but not started
    await eventually(() => expect(t.of('Authorize').at(-1)).toEqual({ idTag: 'D' }));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(await t.request('RemoteStartTransaction', { connectorId: 1, idTag: 'B' })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(t.of('StartTransaction')).toMatchObject([{ idTag: 'B', reservationId: 1 }]));
  });

  it('keeps one connector free with a reservation for connector 0', async () => {
    const t = await setup({ connectors: 2 });
    expect(await value(t, 'ReserveConnectorZeroSupported')).toBe('true');
    expect(await reserve(t, { connectorId: 0 })).toBe('Accepted');
    expect(await reserve(t, { connectorId: 0, reservationId: 2 })).toBe('Occupied');
    expect([t.state(1).state, t.state(2).state]).toEqual(['Available', 'Available']);

    expect((await t.charger.localStart(1, 'B')).ok).toBe(true);
    expect(await t.charger.localStart(2, 'B')).toEqual({ ok: false, reason: 'reservation_conflict' });
    expect(await reserve(t, { connectorId: 2, reservationId: 2 })).toBe('Occupied');
    expect((await t.charger.localStart(2, 'A')).ok).toBe(true);
    expect(t.of('StartTransaction').map(s => s.reservationId)).toEqual([undefined, 1]);
    expect(await reserve(t, { connectorId: 0 })).toBe('Occupied');

    await t.charger.stopConnector(2);
    expect(await reserve(t, { connectorId: 0 })).toBe('Accepted');
    expect(await t.request('CancelReservation', { reservationId: 1 })).toEqual({ status: 'Accepted' });
    expect((await t.charger.localStart(2, 'C')).ok).toBe(true);
  });

  it('follows the clock of the charger, and accepts id 0', async () => {
    const t = await setup();
    expect(await reserve(t, { reservationId: 0 })).toBe('Accepted');
    t.charger.setClock(new Date(inMinutes(11)));
    await eventually(() => expect(t.statuses().slice(-2)).toEqual(['1:Reserved', '1:Available']));
    expect(await reserve(t, { reservationId: 0 })).toBe('Rejected'); // expired by now

    expect(await reserve(t, { reservationId: 0, expiryDate: inMinutes(60) })).toBe('Accepted');
    expect(await t.request('CancelReservation', { reservationId: 0 })).toEqual({ status: 'Accepted' });
  });

  it('ends when the connector becomes faulted or unavailable', async () => {
    const t = await setup();
    await reserve(t);
    await t.charger.simulate.fault(ChargePointErrorCode.GroundFailure);
    expect(await t.request('CancelReservation', { reservationId: 1 })).toEqual({ status: 'Rejected' });
  });
});

describe('firmware and diagnostics', () => {
  it('accepts an older version and an FTP address, and restarts before it is done', async () => {
    const t = await setup();
    (t.charger.getClient() as any).brandProfile = selectBrandProfile(await loadBrandProfiles(), 'generic');
    t.charger.getClient().setFirmwareTimings({ downloadMs: 5, installMs: 5 });
    expect(await update(t, { location: 'ftp://x.test/fw-0.0.1.bin' })).toEqual({});
    await eventually(() => expect(firmware(t)).toEqual(['Downloading', 'Downloaded', 'Installing', 'Installed']));
    const actions = t.received.map(c => c.action);
    expect(t.of('BootNotification')[1].firmwareVersion).toBe('0.0.1');
    expect(actions.lastIndexOf('BootNotification')).toBeLessThan(actions.lastIndexOf('FirmwareStatusNotification'));
  });

  it('waits for a transaction before installing', async () => {
    const t = await setup();
    t.charger.getClient().setFirmwareTimings({ downloadMs: 5, installMs: 5 });
    await t.charger.localStart();
    await update(t);
    await eventually(() => expect(firmware(t)).toEqual(['Downloading', 'Downloaded']));
    await wait(250);
    expect(firmware(t)).toHaveLength(2);
    await t.charger.stopConnector();
    await eventually(() => expect(firmware(t).at(-1)).toBe('Installed'));
  });

  it('reports the upload, and the failure only after the last attempt', async () => {
    const t = await setup();
    const uploads = () => t.of('DiagnosticsStatusNotification').map(s => s.status);
    await t.request('GetDiagnostics', { location: 'ftp://x.test/' });
    await eventually(() => expect(uploads()).toEqual(['Uploading', 'Uploaded']));
    t.forget();
    t.charger.simulate.failNext('logUpload', 2);
    await t.request('GetDiagnostics', { location: 'ftp://x.test/', retries: 1, retryInterval: 0 });
    await eventually(() => expect(uploads()).toEqual(['Uploading', 'Uploading', 'UploadFailed']));
  });
});

describe('talking to the CSMS', () => {
  it('distinguishes unknown actions from unsupported ones', async () => {
    const t = await setup();
    expect(await t.request('MakeCoffee')).toEqual({ error: 'NotImplemented' });
    expect(await t.request('GetLog')).toEqual({ error: 'NotSupported' });
  });

  it('sends nothing by itself while the boot is pending, and boots again when asked', async () => {
    const t = await setup({}, { replies: { BootNotification: { status: 'Pending', interval: 60 } }, connect: false });
    const connected = t.charger.connect();
    await eventually(() => expect(t.of('BootNotification')).toHaveLength(1));
    await t.charger.plugIn();
    expect(await t.request('RemoteStartTransaction', { idTag: 'A' })).toEqual({ status: 'Rejected' });
    expect(t.received.map(c => c.action)).toEqual(['BootNotification']);

    expect(await t.request('TriggerMessage', { requestedMessage: 'StatusNotification', connectorId: 1 })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(t.statuses()).toEqual(['1:Preparing']));

    delete t.replies.BootNotification;
    await t.request('TriggerMessage', { requestedMessage: 'BootNotification' });
    await connected;
    expect(t.charger.isConnected()).toBe(true);
  });

  it('sends meter values again when the CSMS cannot process them', async () => {
    let failures = 1;
    const t = await setup({}, { replies: { MeterValues: () => (failures-- > 0 ? 'error' : {}) } });
    await change(t, 'TransactionMessageRetryInterval', '0');
    await t.charger.localStart();
    await t.charger.stopConnector();
    await eventually(() => expect(t.received.slice(-3).map(c => c.action)).not.toContain('StartTransaction'));
    await eventually(() => expect(t.of('StopTransaction')).toHaveLength(1));
    expect(t.of('MeterValues')).toHaveLength(2);
    const order = t.received.map(c => c.action);
    expect(order.lastIndexOf('MeterValues')).toBeLessThan(order.indexOf('StopTransaction'));
  });

  it('remembers that a card was refused', async () => {
    const t = await setup({}, { replies: { Authorize: { idTagInfo: { status: 'Blocked' } } } });
    await change(t, 'AllowOfflineTxForUnknownId', 'true');
    await t.charger.localStart(1, 'LOST');
    const outage = t.charger.simulate.networkLoss({ forMs: 50 });
    expect(await t.charger.localStart(1, 'LOST')).toEqual({ ok: false, reason: 'not_connected' });
    expect((await t.charger.localStart(1, 'NEW')).ok).toBe(true);
    await outage;
  });

  it('keeps a connector unavailable through a fault and a reset', async () => {
    const t = await setup();
    await t.request('ChangeAvailability', { connectorId: 1, type: 'Inoperative' });
    await t.charger.simulate.fault(ChargePointErrorCode.GroundFailure);
    await t.charger.simulate.clearFault();
    expect(t.state().state).toBe('Unavailable');
    await t.request('Reset', { type: 'Hard' });
    await eventually(() => expect(t.of('BootNotification')).toHaveLength(2));
    await eventually(() => expect(t.statuses().at(-1)).toBe('1:Unavailable'));
  });
});

describe('the clock', () => {
  const behind = (ms: number) => ({ currentTime: new Date(Date.now() - ms).toISOString() });
  const off = (t: Context) => Math.round((t.charger.getClient().now().getTime() - Date.now()) / 60_000) + 0; // no -0

  it('follows the CSMS at boot and with every heartbeat, until it is set by hand', async () => {
    const t = await setup({}, { replies: {
      BootNotification: () => ({ status: 'Accepted', interval: 60, ...behind(3_600_000) }), Heartbeat: () => behind(7_200_000),
    } });
    expect(off(t)).toBe(-60);
    await t.request('TriggerMessage', { requestedMessage: 'Heartbeat' });
    await eventually(() => expect(off(t)).toBe(-120));

    t.charger.setClock(new Date());
    t.forget();
    await t.request('TriggerMessage', { requestedMessage: 'Heartbeat' });
    await eventually(() => expect(t.of('Heartbeat')).toHaveLength(1));
    await wait(50);
    expect(off(t)).toBe(0);
  });
});

describe('failing hardware', () => {
  it('tries a reset again, and reports ResetFailure after ResetRetries', async () => {
    const t = await setup();
    await change(t, 'ResetRetries', '1');
    t.charger.simulate.failNext('reset', 2);
    expect(await t.request('Reset', { type: 'Hard' })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(t.of('StatusNotification').at(-1)).toMatchObject({ connectorId: 0, errorCode: 'ResetFailure' }));
    expect(t.of('BootNotification')).toHaveLength(1);

    t.charger.simulate.failNext('reset');
    await t.request('Reset', { type: 'Hard' });
    await eventually(() => expect(t.of('BootNotification')).toHaveLength(2));
    await eventually(() => expect(t.of('StatusNotification').at(-1)).toMatchObject({ connectorId: 1, errorCode: 'NoError' }));
  });

  it('keeps the cable when the EV side is disconnected, until a card or the CSMS frees it', async () => {
    const t = await setup();
    await change(t, 'UnlockConnectorOnEVSideDisconnect', 'false');
    const leave = async () => {
      await t.charger.plugIn();
      await t.charger.localStart(1, 'A');
      await t.charger.unplug();
      expect(t.state().state).toBe('Finishing');
    };
    await leave();
    expect(await t.charger.stopConnector(1, 'B')).toEqual({ ok: false, reason: 'authorize_rejected' });
    expect(await t.charger.stopConnector(1, 'A')).toEqual({ ok: true });
    expect(t.state().state).toBe('Available');

    await leave();
    t.charger.simulate.failNext('unlock');
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'UnlockFailed' });
    expect(t.state().state).toBe('Finishing');
    expect(await t.request('UnlockConnector', { connectorId: 1 })).toEqual({ status: 'Unlocked' });
    await eventually(() => expect(t.state().state).toBe('Available'));
  });
});

describe('measurands', () => {
  const samples = (payload: any) => Object.fromEntries(payload.meterValue[0].sampledValue.map((s: any) => [s.measurand, `${s.value} ${s.unit ?? ''}`.trim()]));

  it('covers feeding back to the grid, reactive power and intervals', async () => {
    const t = await setup({ power: { amps: 10, volts: 200, factor: 0.8, frequency: 60 }, meter: { startWh: 0, auto: false } });
    expect(await change(t, 'MeterValuesSampledData', [
      'Energy.Active.Import.Register', 'Energy.Active.Export.Register', 'Energy.Reactive.Import.Register', 'Energy.Reactive.Export.Register',
      'Energy.Active.Import.Interval', 'Energy.Active.Export.Interval', 'Energy.Reactive.Import.Interval', 'Energy.Reactive.Export.Interval',
      'Power.Active.Import', 'Power.Active.Export', 'Power.Reactive.Import', 'Power.Reactive.Export', 'Power.Factor', 'Power.Offered',
      'Current.Import', 'Current.Export', 'Current.Offered', 'Voltage', 'Frequency', 'Temperature', 'RPM', 'SoC',
    ].join(','))).toBe('Accepted');
    await t.charger.plugIn({ batteryKwh: 10, soc: 50, phases: 1 });
    await t.charger.localStart();
    await t.charger.fastForward(120, { intervalMinutes: 60 });
    expect(samples(t.of('MeterValues')[1])).toMatchObject({
      'Energy.Active.Import.Register': '3.200 kWh', 'Energy.Reactive.Import.Register': '2.400 kvarh',
      'Energy.Active.Import.Interval': '1600 Wh', 'Energy.Reactive.Import.Interval': '1200 varh',
      'Power.Active.Import': '1600 W', 'Power.Reactive.Import': '1200 var', 'Power.Active.Export': '0 W',
      'Power.Factor': '0.8', Frequency: '60', RPM: '1200',
    });

    t.forget();
    await t.charger.simulate.evExports(1);
    expect(t.state().watts).toBe(-1000);
    await t.charger.fastForward(60, { intervalMinutes: 60 });
    expect(samples(t.of('MeterValues')[0])).toMatchObject({
      'Energy.Active.Import.Register': '3.200 kWh', 'Energy.Active.Export.Register': '1.000 kWh',
      'Energy.Active.Import.Interval': '0 Wh', 'Energy.Active.Export.Interval': '1000 Wh',
      'Power.Active.Import': '0 W', 'Power.Active.Export': '1000 W', 'Current.Import': '0 A', 'Current.Export': '6.25 A',
    });
    expect(t.charger.getSoC()).toBe(72);
    await t.charger.simulate.evExports(0);
    expect(t.state().watts).toBe(1600);
  });

  it('stops feeding back when the battery is empty', async () => {
    const t = await setup({ meter: { startWh: 0, auto: false } });
    await t.charger.plugIn({ batteryKwh: 10, soc: 10 });
    await t.charger.localStart();
    await t.charger.simulate.evExports(2);
    await t.charger.fastForward(60);
    expect(t.charger.getSoC()).toBe(0);
    expect(t.state().watts).toBe(0);
  });
});

describe('optional configuration', () => {
  it('delivers MaxEnergyOnInvalidId to a card that is not accepted after all', async () => {
    const t = await setup({ power: { amps: 10, volts: 200 } }, { replies: { StartTransaction: { transactionId: 5, idTagInfo: { status: 'Invalid' } } } });
    await change(t, 'StopTransactionOnInvalidId', 'false');
    await change(t, 'MaxEnergyOnInvalidId', '500');
    await t.charger.localStart();
    expect(t.state().state).toBe('Charging');
    await t.charger.fastForward(60);
    expect(t.state()).toMatchObject({ state: 'SuspendedEVSE', transactionId: 5 });
    expect(t.charger.getMeterValue()).toBe(500);
  });

  it('leaves out statuses that did not last for MinimumStatusDuration', async () => {
    const t = await setup();
    await change(t, 'MinimumStatusDuration', '1');
    t.forget();
    await t.charger.localStart();
    expect(t.statuses()).toEqual([]);
    await eventually(() => expect(t.statuses()).toEqual(['1:Charging']));
    await t.charger.simulate.evPauses();
    await t.charger.simulate.evResumes();
    await wait(1_200);
    expect(t.statuses()).toEqual(['1:Charging']);
  });

  it('checks the values', async () => {
    const t = await setup();
    expect(await change(t, 'LightIntensity', '101')).toBe('Rejected');
    expect(await change(t, 'LightIntensity', '40')).toBe('Accepted');
    expect(await change(t, 'BlinkRepeat', 'often')).toBe('Rejected');
  });

  it('continues when the car returns while the transaction stayed open', async () => {
    const t = await setup();
    await change(t, 'StopTransactionOnEVSideDisconnect', 'false');
    await t.charger.localStart();
    await t.charger.unplug();
    expect(t.state().state).toBe('SuspendedEV');
    await t.charger.plugIn();
    expect(t.state().state).toBe('Charging');
  });

  it('every brand has the required keys and messages', async () => {
    const { brands } = (await loadBrandProfiles())!;
    const t = await setup();
    const required = ['ConnectionTimeOut', 'StopTxnSampledData', 'TransactionMessageAttempts', 'ResetRetries'];
    for (const brand of Object.values(brands)) {
      (t.charger.getClient() as any).brandProfile = brand;
      expect((await t.request('GetConfiguration', { key: required })).unknownKey ?? [], brand.name).toEqual([]);
      expect(await t.request('ClearCache'), brand.name).toEqual({ status: 'Accepted' });
    }
  });
});

describe('limits on power', () => {
  const profile = (limit: number) => ({
    chargingProfileId: 1, stackLevel: 0, chargingProfilePurpose: 'TxDefaultProfile', chargingProfileKind: 'Relative',
    chargingSchedule: { chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit, numberPhases: 1 }] },
  });

  it('allows the watts of a profile, also with a power factor', async () => {
    const t = await setup({ power: { amps: 10, volts: 200, factor: 0.8 }, meter: { startWh: 0, variation: 0, auto: false } });
    expect(await t.request('SetChargingProfile', { connectorId: 1, csChargingProfiles: profile(1_000) })).toEqual({ status: 'Accepted' });
    await t.charger.localStart();
    await t.charger.fastForward(60);
    expect(t.charger.getMeterValue()).toBeCloseTo(1_000);
    expect(t.charger.getPower(1).watts).toBe(1_000);
    const composite = await t.request('GetCompositeSchedule', { connectorId: 1, duration: 60, chargingRateUnit: 'W' });
    expect(composite.chargingSchedule.chargingSchedulePeriod[0].limit).toBe(1_000);

    // The same for a maximum for the whole station
    await t.request('ClearChargingProfile', {});
    await t.request('SetChargingProfile', { connectorId: 0, csChargingProfiles: { ...profile(800), chargingProfilePurpose: 'ChargePointMaxProfile', chargingProfileKind: 'Absolute',
      chargingSchedule: { ...profile(800).chargingSchedule, startSchedule: new Date(0).toISOString() } } });
    await t.charger.fastForward(60);
    expect(t.charger.getMeterValue()).toBeCloseTo(1_800);
    expect(t.charger.getPower().watts).toBe(800);
  });

  it('divides shared power over the cars that feed back', async () => {
    const t = await setup({ connectors: 2, power: { amps: 10, volts: 200, shared: true }, meter: { startWh: 0, variation: 0, auto: false } });
    const watts = () => t.charger.getClient().getStateAll().map(c => c.watts);
    for (const id of [1, 2]) {
      await t.charger.localStart(id);
      await t.charger.simulate.evExports(2, id);
    }
    expect(watts()).toEqual([-1_000, -1_000]);
    await t.charger.simulate.evExports(0.5, 2);
    expect(watts()).toEqual([-1_500, -500]); // what one does not use goes to the other
  });
});
