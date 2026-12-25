import { sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { issue } from './helpers/certificates.js';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

type Context = Awaited<ReturnType<typeof setup>>;
const eventually = <T>(check: () => T) => vi.waitFor(check, 5_000);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const change = async (t: Context, key: string, value: string) => (await t.request('ChangeConfiguration', { key, value })).status;

describe('OCPP-J messages', () => {
  it('sends one request at a time, and goes on after MessageTimeout', async () => {
    const t = await setup({}, { replies: { DataTransfer: 'silent' } });
    expect(await change(t, 'MessageTimeout', '1')).toBe('Accepted');
    t.forget();
    const client = t.charger.getClient();
    const first = client.dataTransfer('Vendor').catch(error => error.message);
    const second = client.sendHeartbeat();
    await wait(200);
    expect(t.received.map(c => c.action)).toEqual(['DataTransfer']);
    // The charger still answers the CSMS in the meantime
    expect(await t.request('ClearCache')).toEqual({ status: 'Accepted' });
    expect(await first).toBe('DataTransfer timed out after 1000ms');
    await second;
    expect(t.received.map(c => c.action)).toEqual(['DataTransfer', 'Heartbeat']);
  });

  it('answers with the error code that fits the mistake', async () => {
    const t = await setup();
    const start = (payload: object) => t.request('RemoteStartTransaction', payload);
    expect(await start({})).toEqual({ error: 'ProtocolError' });
    expect(await start({ idTag: 5 })).toEqual({ error: 'TypeConstraintViolation' });
    expect(await start({ idTag: 'A'.repeat(21) })).toEqual({ error: 'PropertyConstraintViolation' });
    expect(await start([])).toEqual({ error: 'FormationViolation' });
    expect(await t.request('GetCompositeSchedule', { connectorId: 1, duration: 60, chargingRateUnit: 'kW' }))
      .toEqual({ error: 'PropertyConstraintViolation' });
    expect(await t.request('UpdateFirmware', { location: 'nowhere', retrieveDate: new Date().toISOString() }))
      .toEqual({ error: 'PropertyConstraintViolation' });
    expect(await t.request('TriggerMessage', { requestedMessage: 'Coffee' })).toEqual({ status: 'NotImplemented' });
    vi.spyOn(t.charger.getClient(), 'applyClearCache').mockImplementation(() => { throw new Error('broken'); });
    expect(await t.request('ClearCache')).toEqual({ error: 'InternalError' });
  });

  it('accepts null as an empty payload, and refuses a message id that is in use or too long', async () => {
    const t = await setup({}, { replies: { Heartbeat: null as unknown as object } });
    expect(await t.charger.getClient().sendHeartbeat()).toEqual({});
    const client = t.charger.getClient();
    const answers = () => t.charger.messages({ dir: 'send' }).filter(m => m.msgType !== 2).map(m => m.error?.split(':')[0] ?? m.payload);
    t.sendRaw('[2,"n","GetLocalListVersion",null]');
    await eventually(() => expect(answers()).toEqual([{ listVersion: 0 }]));
    t.sendRaw(`[2,"${'x'.repeat(37)}","ClearCache",{}]`);
    await eventually(() => expect(answers().at(-1)).toBe('FormationViolation'));
    t.charger.onCall('ClearCache', { delayMs: 100, response: { status: 'Rejected' } });
    t.sendRaw('[2,"twice","ClearCache",{}]');
    t.sendRaw('[2,"twice","ClearCache",{}]');
    await eventually(() => expect(answers().slice(-2)).toEqual(['GenericError', { status: 'Rejected' }]));
    expect(t.charger.getProtocolViolations().map(v => v.kind)).toContain('message');
  });

  it('escapes the identity in the address', async () => {
    const t = await setup({ evseId: 'RDAM|1/2 3' });
    expect(t.requests[0].url).toBe('/RDAM%7C1%2F2%203');
  });
});

describe('coming back online', () => {
  it('boots again only after a restart or with other contents', async () => {
    const t = await setup();
    t.forget();
    await t.charger.simulate.networkLoss({ forMs: 20 });
    expect(t.received).toEqual([]);
    expect(await t.request('TriggerMessage', { requestedMessage: 'BootNotification' })).toEqual({ status: 'Rejected' });
    await t.charger.simulate.powerLoss({ forMs: 20 });
    expect(t.of('BootNotification')).toHaveLength(1);
    expect(t.statuses()).toEqual(['0:Available', '1:Available']);
    await t.charger.simulate.reboot({ forMs: 20 });
    expect(t.of('BootNotification')).toHaveLength(2);
    await t.charger.disconnect();
    (t.charger.getClient() as any).bootOpts = { ...(t.charger.getClient() as any).bootOpts, firmwareVersion: '9.9.9' };
    await t.charger.reconnect();
    expect(t.of('BootNotification').at(-1)).toMatchObject({ firmwareVersion: '9.9.9' });
  });

  it('boots again when it was never accepted', async () => {
    const t = await setup({}, { replies: { BootNotification: { status: 'Pending', interval: 60 } }, connect: false });
    void t.charger.connect().catch(() => undefined);
    await eventually(() => expect(t.of('BootNotification')).toHaveLength(1));
    t.drop();
    await eventually(() => expect(t.of('BootNotification')).toHaveLength(2));
  });
});

describe('after a refused card', () => {
  it('keeps the cable until the same card or one of its group is presented', async () => {
    const t = await setup({}, { replies: {
      Authorize: ({ idTag }) => ({ idTagInfo: { status: 'Accepted', ...(idTag === 'STRANGER' ? {} : { parentIdTag: 'FAMILY' }) } }),
      StartTransaction: { transactionId: 5, idTagInfo: { status: 'Blocked' } },
    } });
    await t.charger.plugIn({});
    await t.charger.localStart(1, 'ME');
    expect(t.of('StopTransaction')).toMatchObject([{ reason: 'DeAuthorized' }]);
    await t.charger.unplug();
    expect(t.state().state).toBe('Finishing');
    expect(await t.charger.stopConnector(1, 'STRANGER')).toEqual({ ok: false, reason: 'authorize_rejected' });
    expect(await t.charger.stopConnector(1, 'PARTNER')).toEqual({ ok: true });
    expect(t.state().state).toBe('Available');
  });
});

describe('meter values in StopTransaction', () => {
  it('keeps the begin and the end when there are too many', async () => {
    const t = await setup();
    await change(t, 'StopTxnSampledData', 'Energy.Active.Import.Register');
    const max = Number((await t.request('GetConfiguration', { key: ['StopTransactionMaxMeterValues'] })).configurationKey[0].value);
    await t.charger.localStart();
    for (let i = 0; i < max + 50; i++) (t.charger.getClient() as any).keepSample((t.charger.getClient() as any).connectors.get(1), 'StopTxnSampledData', 'Sample.Periodic');
    await t.charger.stopConnector();
    const { transactionData } = t.of('StopTransaction')[0];
    const contexts = transactionData.map((v: any) => v.sampledValue[0].context);
    expect(transactionData.length).toBeLessThanOrEqual(max);
    expect([contexts[0], contexts.at(-1)]).toEqual(['Transaction.Begin', 'Transaction.End']);
  });
});

describe('real file transfers', () => {
  const firmware = Buffer.from('the new firmware');
  let server: Server | undefined;
  afterEach(() => { server?.close(); });

  async function fileServer() {
    const uploads: Array<{ url: string; text: string; authorization?: string }> = [];
    server = createServer((req, res) => {
      if (req.method !== 'PUT') return void (req.url === '/fw-2.0.0.bin' ? res.end(firmware) : res.writeHead(404).end());
      let text = '';
      req.on('data', chunk => { text += chunk; }).on('end', () => {
        uploads.push({ url: req.url!, text, authorization: req.headers.authorization });
        res.end();
      });
    });
    await new Promise<void>(resolve => server!.listen(0, resolve));
    return { base: `localhost:${(server.address() as AddressInfo).port}`, uploads };
  }

  it('uploads diagnostics and downloads firmware when turned on', async () => {
    const { base, uploads } = await fileServer();
    const t = await setup({ transferFiles: true });
    t.charger.getClient().setFirmwareTimings({ downloadMs: 1, installMs: 1 });
    expect((await t.request('GetConfiguration', { key: ['SupportedFileTransferProtocols'] })).configurationKey[0].value).toBe('HTTP,HTTPS');
    await t.request('ChangeConfiguration', { key: 'AuthorizationKey', value: '00' });
    const { fileName } = await t.request('GetDiagnostics', { location: `http://me:secret@${base}/logs/` });
    await eventually(() => expect(t.of('DiagnosticsStatusNotification').map(s => s.status)).toEqual(['Uploading', 'Uploaded']));
    expect(uploads).toMatchObject([{ url: `/logs/${fileName}`, authorization: `Basic ${Buffer.from('me:secret').toString('base64')}` }]);
    expect(uploads[0].text).toContain('BootNotification');
    expect(uploads[0].text).toContain('"value":"***"');
    await t.request('GetDiagnostics', { location: 'http://localhost:1/' });
    await eventually(() => expect(t.of('DiagnosticsStatusNotification').at(-1).status).toBe('UploadFailed'));

    const statuses = () => t.of('FirmwareStatusNotification').map(s => s.status);
    const retrieveDate = new Date().toISOString();
    await t.request('UpdateFirmware', { location: `http://${base}/missing.bin`, retrieveDate });
    await eventually(() => expect(statuses()).toEqual(['Downloading', 'DownloadFailed']));
    await t.request('UpdateFirmware', { location: `http://${base}/fw-2.0.0.bin`, retrieveDate });
    await eventually(() => expect(statuses().slice(2)).toEqual(['Downloading', 'Downloaded', 'Installing', 'Installed']));
  });

  it('checks the signature of the firmware and uploads the security log', async () => {
    const { base, uploads } = await fileServer();
    const root = issue('Root', { ca: true });
    const signer = issue('Firmware', { issuer: root });
    const t = await setup({ transferFiles: true, security: { manufacturerCa: root.pem } });
    t.charger.getClient().setFirmwareTimings({ downloadMs: 1, installMs: 1 });
    const update = (requestId: number, signed: Buffer) => t.request('SignedUpdateFirmware', { requestId, firmware: {
      location: `http://${base}/fw-2.0.0.bin`, retrieveDateTime: new Date().toISOString(), signingCertificate: signer.pem,
      signature: sign('sha256', signed, signer.key).toString('base64'),
    } });
    const last = () => t.of('SignedFirmwareStatusNotification').at(-1);
    await update(1, Buffer.from('something else'));
    await eventually(() => expect(last()).toMatchObject({ requestId: 1, status: 'InvalidSignature' }));
    await update(2, firmware);
    await eventually(() => expect(last()).toMatchObject({ requestId: 2, status: 'Installed' }));
    const { filename } = await t.request('GetLog', { logType: 'SecurityLog', requestId: 3, log: { remoteLocation: `http://${base}` } });
    await eventually(() => expect(t.of('LogStatusNotification').at(-1)).toMatchObject({ status: 'Uploaded' }));
    expect(uploads[0]).toMatchObject({ url: `/${filename}` });
    expect(uploads[0].text).toContain('InvalidFirmwareSignature');
  });
});

describe('new firmware during a transaction', () => {
  it('keeps the other connectors unavailable until it is installed', async () => {
    const t = await setup({ connectors: 2 });
    t.charger.getClient().setFirmwareTimings({ downloadMs: 1, installMs: 1 });
    await t.charger.localStart(1);
    await t.request('UpdateFirmware', { location: 'https://x.test/fw-2.0.0.bin', retrieveDate: new Date().toISOString() });
    await eventually(() => expect(t.state(2).state).toBe('Unavailable'));
    expect(t.state(1).state).toBe('Charging');
    await t.charger.stopConnector(1);
    await eventually(() => expect(t.of('FirmwareStatusNotification').at(-1).status).toBe('Installed'));
    await eventually(() => expect([t.state(1).state, t.state(2).state]).toEqual(['Available', 'Available']));
  });
});
