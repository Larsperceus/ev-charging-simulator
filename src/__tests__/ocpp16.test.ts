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
      .toEqual([['SuspendedEV', 'EV side disconnected'], ['Finishing', 'EV side disconnected']]);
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
    expect(await t.request('RemoteStartTransaction', { connectorId: 1, idTag: 'D' })).toEqual({ status: 'Rejected' });
    expect(await t.request('RemoteStartTransaction', { connectorId: 1, idTag: 'B' })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(t.of('StartTransaction')).toMatchObject([{ idTag: 'B', reservationId: 1 }]));
  });

  it('refuses connector 0, as its configuration says', async () => {
    const t = await setup();
    expect(await value(t, 'ReserveConnectorZeroSupported')).toBe('false');
    expect(await reserve(t, { connectorId: 0 })).toBe('Rejected');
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
