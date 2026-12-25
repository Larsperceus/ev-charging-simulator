import { X509Certificate } from 'node:crypto';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { Charger } from '../public.js';
import { loadBrandProfiles, selectBrandProfile } from '../brandProfiles.js';
import { issue, newKey, signRequest } from './helpers/certificates.js';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

type Context = Awaited<ReturnType<typeof setup>>;
const root = issue('Root', { ca: true });
const otherRoot = issue('Other root', { ca: true });
const server = issue('localhost', { issuer: root, dns: 'localhost' });
const PASSWORD = 'a-password-of-24-chars!!';
const tls = { cert: server.pem, key: server.keyPem };
const mutualTls = { ...tls, ca: root.pem, requestCert: true, rejectUnauthorized: true };

const events = (t: Context) => t.of('SecurityEventNotification').map(e => e.type);
const configure = async (t: Context, key: string, value: string) => (await t.request('ChangeConfiguration', { key, value })).status;
const read = async (t: Context, key: string) => (await t.request('GetConfiguration', { key: [key] })).configurationKey[0]?.value;
const install = (t: Context, pem: string, certificateType = 'CentralSystemRootCertificate') =>
  t.request('InstallCertificate', { certificateType, certificate: pem });
const eventually = <T>(check: () => T) => vi.waitFor(check, 5_000);
/** Waits until the charger is online on its nth connection. */
const connections = (t: Context, count: number) => eventually(() => {
  expect(t.requests).toHaveLength(count);
  expect(t.charger.isConnected()).toBe(true);
});
const serialOf = (pem: string) => new X509Certificate(pem).serialNumber;

/** A charger that connects with a client certificate. */
const withCertificate = (client = issue('EVSE-T', { issuer: root }), options = {}) => (csmsUrl: string) =>
  ({ csmsUrl, tls: { ca: root.pem, cert: client.pem, key: client.keyPem }, security: { cpoName: 'Operator', ...options } });

async function requestedCsr(t: Context): Promise<string> {
  await t.charger.requestCertificate();
  return t.of('SignCertificate').at(-1).csr;
}

describe('turning it on', () => {
  it('changes nothing when it is off', async () => {
    const t = await setup();
    expect(await t.request('GetInstalledCertificateIds', { certificateType: 'ManufacturerRootCertificate' })).toEqual({ error: 'NotSupported' });
    expect(await configure(t, 'SecurityProfile', '1')).toBe('NotSupported');
    expect(events(t)).toEqual([]);
    expect(() => t.charger.getSecurityLog()).toThrow('security: true');
  });

  it('works for a brand with a fixed list of settings, and refuses unsigned firmware', async () => {
    const brandProfile = selectBrandProfile(await loadBrandProfiles(), 'peblar');
    const t = await setup();
    const charger = new Charger({ evseId: 'P', csmsUrl: t.charger.csmsUrl, security: true }, { brandProfile });
    await charger.connect();
    expect(await read(t, 'SecurityProfile')).toBe('0');
    expect((await t.request('GetInstalledCertificateIds', { certificateType: 'ManufacturerRootCertificate' })).status).toBe('NotFound');
    expect(await t.request('UpdateFirmware', { location: 'https://x.test/2.0.0', retrieveDate: new Date().toISOString() })).toEqual({ error: 'NotSupported' });
    await charger.shutdown();
  });

  it('checks the requests and answers of the CSMS', async () => {
    const t = await setup({ security: true }, { replies: { SecurityEventNotification: { status: 'Accepted' } } });
    expect(await t.request('GetLog', { logType: 'SecurityLog', log: { remoteLocation: 'https://x.test/' } })).toEqual({ error: 'ProtocolError' });
    await eventually(() => expect(t.charger.getProtocolViolations().map(v => `${v.action}: ${v.problem}`)).toEqual(expect.arrayContaining([
      'GetLog: requestId is missing', 'SecurityEventNotification: status is not part of OCPP 1.6',
    ])));
  });
});

describe('security events', () => {
  it('reports starts and resets, and keeps the rest in its log', async () => {
    const t = await setup({ security: true });
    await eventually(() => expect(events(t)).toEqual(['StartupOfTheDevice']));
    await t.charger.simulate.reboot({ forMs: 10 });
    await eventually(() => expect(events(t)).toHaveLength(3));
    await t.charger.simulate.powerLoss({ forMs: 10 });
    await eventually(() => expect(events(t)).toHaveLength(4));
    await t.charger.simulate.networkLoss({ forMs: 10 });
    t.sendRaw('{');
    t.charger.setClock(new Date('2030-01-01T00:00:00Z'));
    await eventually(() => expect(events(t)).toEqual([
      'StartupOfTheDevice', 'ResetOrReboot', 'StartupOfTheDevice', 'StartupOfTheDevice', 'SettingSystemTime',
    ]));
    await eventually(() => expect(t.charger.getSecurityLog().map(e => e.type)).toContain('InvalidMessages'));
    expect(events(t)).not.toContain('InvalidMessages');
  });

  it('keeps events until the CSMS has them, in order', async () => {
    const t = await setup({ security: true });
    await eventually(() => expect(events(t)).toHaveLength(1));
    const outage = t.charger.simulate.networkLoss({ forMs: 50 });
    t.charger.securityEvent('TamperDetectionActivated', 'front door');
    t.charger.securityEvent('MemoryExhaustion');
    t.forget();
    let answers = 0;
    t.replies.SecurityEventNotification = () => (answers++ === 0 ? 'drop' : {});
    await outage;
    await eventually(() => expect(t.of('SecurityEventNotification')).toMatchObject([
      { type: 'TamperDetectionActivated', techInfo: 'front door' },
      { type: 'TamperDetectionActivated' }, // the first one was never answered
      { type: 'MemoryExhaustion' },
    ]));
  });

  it('logs that the CSMS refused its password', async () => {
    const http = createServer((_request, response) => { response.writeHead(401).end(); });
    http.on('upgrade', (_request, stream) => { stream.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); });
    await new Promise<void>(resolve => http.listen(0, resolve));
    const csmsUrl = `ws://localhost:${(http.address() as { port: number }).port}`;
    const charger = new Charger({ evseId: 'P', csmsUrl, auth: { password: PASSWORD }, security: true });
    await expect(charger.connect()).rejects.toThrow('401');
    expect(charger.getSecurityLog().map(e => e.type)).toEqual(['StartupOfTheDevice', 'FailedToAuthenticateAtCentralSystem']);
    await charger.shutdown();
    http.close();
  });

  it('does not repeat an event that the CSMS answered with an error', async () => {
    const t = await setup({ security: true }, { replies: { SecurityEventNotification: 'error' } });
    t.charger.securityEvent('TamperDetectionActivated');
    await eventually(() => expect(events(t)).toEqual(['StartupOfTheDevice', 'TamperDetectionActivated']));
  });
});

describe('the certificate of the CSMS', () => {
  it.each([
    ['of another root', issue('localhost', { issuer: otherRoot, dns: 'localhost' })],
    ['that has expired', issue('localhost', { issuer: root, dns: 'localhost', to: '2021-01-01' })],
    ['for another host', issue('elsewhere', { issuer: root, dns: 'elsewhere' })],
  ])('refuses one %s, and reports it once connected', async (_what, wrong) => {
    const t = await setup(csmsUrl => ({ csmsUrl, tls: { ca: root.pem }, security: true }), { tls: { cert: wrong.pem, key: wrong.keyPem }, connect: false });
    await expect(t.charger.connect()).rejects.toThrow('WebSocket error');
    t.secure.setSecureContext(tls);
    await eventually(() => expect(events(t)).toEqual(['StartupOfTheDevice', 'InvalidCentralSystemCertificate']));
  });

  it('checks it against the clock of the charger', async () => {
    const t = await setup(csmsUrl => ({ csmsUrl, tls: { ca: root.pem }, security: true }), { tls, connect: false });
    t.charger.setClock(new Date('2050-01-01T00:00:00Z'));
    await expect(t.charger.connect()).rejects.toThrow('certificate has expired');
    t.charger.setClock(new Date());
    await connections(t, 1);
  });

  it('refuses a wildcard certificate only when told to', async () => {
    const wildcard = issue('*.localhost', { issuer: root, dns: '*.localhost' });
    const t = await setup(csmsUrl => ({ csmsUrl: csmsUrl.replace('localhost', 'a.localhost'), tls: { ca: root.pem }, security: true }),
      { tls: { cert: wildcard.pem, key: wildcard.keyPem }, connect: false });
    const check = (t.charger.getClient().getSecurity().connection().tls.checkServerIdentity)!;
    const certificate = new X509Certificate(issue('x.example.com', { dns: '*.example.com' }).pem).toLegacyObject() as any;
    expect(check('a.example.com', certificate)).toBeUndefined();
    t.charger.getClient().applyChangeConfiguration({ key: 'AllowCentralSystemTLSWildcards', value: 'false' });
    expect(check('a.example.com', certificate)?.message).toBe('wildcard certificates are not allowed');
  });
});

describe('managing root certificates', () => {
  it('installs, lists and deletes them', async () => {
    const t = await setup({ security: true });
    const type = 'ManufacturerRootCertificate';
    expect(await install(t, root.pem, type)).toEqual({ status: 'Accepted' });
    expect(await install(t, root.pem, type)).toEqual({ status: 'Accepted' });
    expect(await install(t, root.pem)).toEqual({ status: 'Accepted' });
    const { status, certificateHashData } = await t.request('GetInstalledCertificateIds', { certificateType: type });
    expect([status, certificateHashData.length]).toEqual(['Accepted', 1]);
    expect(certificateHashData[0]).toMatchObject({ hashAlgorithm: 'SHA256', serialNumber: serialOf(root.pem) });

    const [hash] = certificateHashData;
    expect(await t.request('DeleteCertificate', { certificateHashData: { ...hash, serialNumber: '1' } })).toEqual({ status: 'NotFound' });
    expect(await t.request('DeleteCertificate', { certificateHashData: hash })).toEqual({ status: 'Accepted' });
    // Now only the one of the CSMS is left, and without it the charger could never connect again
    expect(await t.request('DeleteCertificate', { certificateHashData: hash })).toEqual({ status: 'Failed' });
    expect(t.charger.getCertificates()).toEqual({ centralSystem: [new X509Certificate(root.pem).toString()], manufacturer: [] });
  });

  it('refuses what is not a valid root certificate', async () => {
    const t = await setup({ security: true });
    const wrong = [issue('Old', { ca: true, to: '2021-01-01' }).pem, server.pem, 'nonsense',
      '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----', root.pem + otherRoot.pem];
    for (const pem of wrong) expect(await install(t, pem)).toEqual({ status: 'Rejected' });
    for (let i = 0; i < 20; i += 1) expect(await install(t, issue(`Root ${i}`, { ca: true }).pem)).toEqual({ status: 'Accepted' });
    expect(await install(t, root.pem)).toEqual({ status: 'Rejected' });
  });
});

describe('the certificate of the charger', () => {
  it('is renewed: new key, signed by the CSMS, used from the next connection on', async () => {
    const old = issue('EVSE-T', { issuer: root });
    const t = await setup(withCertificate(old), { tls: mutualTls, replies: { SignCertificate: { status: 'Accepted' } } });
    expect(await read(t, 'SecurityProfile')).toBe('3');
    expect(await t.request('ExtendedTriggerMessage', { requestedMessage: 'SignChargePointCertificate' })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(t.of('SignCertificate')).toHaveLength(1));

    const intermediate = issue('Intermediate', { issuer: root, ca: true });
    const pem = signRequest(t.of('SignCertificate')[0].csr, 'EVSE-T', { issuer: intermediate });
    expect(await t.request('CertificateSigned', { certificateChain: pem + intermediate.pem })).toEqual({ status: 'Accepted' });
    await connections(t, 2);
    expect(t.clientCertificates).toEqual([serialOf(old.pem), serialOf(pem)]);
    expect(events(t)).toEqual(['StartupOfTheDevice']);
  });

  it('is refused when something is wrong with it', async () => {
    const t = await setup(withCertificate(), { tls: mutualTls, replies: { SignCertificate: { status: 'Accepted' } } });
    const csr = await requestedCsr(t);
    const wrong = [
      signRequest(csr, 'EVSE-T', { issuer: root, to: '2021-01-01' }),
      signRequest(csr, 'EVSE-T', { issuer: root, from: '2039-01-01' }),
      signRequest(csr, 'EVSE-T', { issuer: otherRoot }),
      signRequest(csr, 'EVSE-X', { issuer: root }),
      issue('EVSE-T', { issuer: root, key: newKey() }).pem,
      'nonsense',
    ];
    for (const certificateChain of wrong) expect(await t.request('CertificateSigned', { certificateChain })).toEqual({ status: 'Rejected' });
    await eventually(() => expect(t.of('SecurityEventNotification').slice(1).map(e => e.techInfo)).toEqual([
      expect.stringContaining('expired on'),
      expect.stringContaining('not valid before'),
      'the certificate is not signed by an installed root certificate',
      'the common name is EVSE-X, not EVSE-T',
      'the certificate does not belong to the key of the charger',
      'not a PEM certificate',
    ]));
    expect(events(t).slice(1)).toEqual(Array(6).fill('InvalidChargePointCertificate'));
    expect(t.of('BootNotification')).toHaveLength(1);
  });

  it('falls back to the old one when the CSMS does not accept the new one', async () => {
    const old = issue('EVSE-T', { issuer: root });
    const t = await setup(withCertificate(old), { tls: mutualTls, replies: { SignCertificate: { status: 'Accepted' } } });
    // The charger trusts this root, the server does not
    expect((await install(t, otherRoot.pem)).status).toBe('Accepted');
    const certificateChain = signRequest(await requestedCsr(t), 'EVSE-T', { issuer: otherRoot });
    expect(await t.request('CertificateSigned', { certificateChain })).toEqual({ status: 'Accepted' });
    await connections(t, 2);
    expect(t.clientCertificates).toEqual([serialOf(old.pem), serialOf(old.pem)]);
    await eventually(() => expect(events(t)).toContain('DiscardedRenewedClientCertificate'));
  });

  it('is asked for again, with longer pauses, until it arrives', async () => {
    const t = await setup({ security: { cpoName: 'Operator' } }, { replies: { SignCertificate: { status: 'Accepted' } } });
    await configure(t, 'CertSigningWaitMinimum', '0.05');
    await configure(t, 'CertSigningRepeatTimes', '2');
    expect(await t.charger.requestCertificate()).toBe('Accepted');
    await eventually(() => expect(t.of('SignCertificate')).toHaveLength(3));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(t.of('SignCertificate')).toHaveLength(3);
    t.replies.SignCertificate = { status: 'Rejected' };
    expect(await t.charger.requestCertificate()).toBe('Rejected');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(t.of('SignCertificate')).toHaveLength(4);
  });

  it('needs the name of the operator', async () => {
    const t = await setup({ security: true });
    expect(await t.request('ExtendedTriggerMessage', { requestedMessage: 'SignChargePointCertificate' })).toEqual({ status: 'Rejected' });
    await expect(t.charger.requestCertificate()).rejects.toThrow('CpoName');
    expect(await configure(t, 'CpoName', 'Operator')).toBe('Accepted');
    t.replies.SignCertificate = { status: 'Accepted' };
    expect(await t.charger.requestCertificate()).toBe('Accepted');
  });
});

describe('the security profile', () => {
  it('goes up step by step, once everything for it is there', async () => {
    const t = await setup(secureUrl => ({ auth: { password: PASSWORD }, security: { cpoName: 'Operator', csmsUrls: { 2: secureUrl, 3: secureUrl } } }),
      { tls: { ...mutualTls, rejectUnauthorized: false }, replies: { SignCertificate: { status: 'Accepted' } } });
    expect(await read(t, 'SecurityProfile')).toBe('1');
    expect(await configure(t, 'SecurityProfile', '2')).toBe('Rejected'); // no root certificate
    await install(t, root.pem);
    expect(await configure(t, 'SecurityProfile', '3')).toBe('Rejected'); // no certificate of its own
    expect(await configure(t, 'SecurityProfile', '2')).toBe('Accepted');
    await connections(t, 2);
    expect(t.clientCertificates).toEqual([undefined]);

    const certificateChain = signRequest(await requestedCsr(t), 'EVSE-T', { issuer: root });
    expect(await t.request('CertificateSigned', { certificateChain })).toEqual({ status: 'Accepted' });
    expect(await configure(t, 'SecurityProfile', '3')).toBe('Accepted');
    await connections(t, 3);
    expect(t.clientCertificates).toEqual([undefined, serialOf(certificateChain)]);
    expect(t.requests.map(r => r.headers.authorization !== undefined)).toEqual([true, true, false]);

    expect(await configure(t, 'SecurityProfile', '2')).toBe('Rejected');
    await configure(t, 'AllowSecurityProfileDowngrade', 'true');
    expect(await configure(t, 'SecurityProfile', '1')).toBe('Rejected');
    expect(await configure(t, 'SecurityProfile', '2')).toBe('Accepted');
    await connections(t, 4);
    expect(await read(t, 'SecurityProfile')).toBe('2');
  });

  it('goes back when the CSMS cannot be reached with the new one', async () => {
    const t = await setup({ auth: { password: PASSWORD }, security: { csmsUrls: { 2: 'wss://localhost:1' } } });
    await install(t, root.pem);
    expect(await configure(t, 'SecurityProfile', '2')).toBe('Accepted');
    await connections(t, 2);
    expect(await read(t, 'SecurityProfile')).toBe('1');
  });
});

describe('signed firmware', () => {
  const signer = issue('Firmware', { issuer: root });
  const now = () => new Date().toISOString();
  const update = (t: Context, requestId: number, firmware = {}, rest = {}) => t.request('SignedUpdateFirmware', {
    requestId, ...rest,
    firmware: { location: 'https://x.test/fw-2.0.0.bin', retrieveDateTime: now(), signingCertificate: signer.pem, signature: 'AAAA', ...firmware },
  });
  const statuses = (t: Context, requestId?: number) =>
    t.of('SignedFirmwareStatusNotification').filter(s => requestId === undefined || s.requestId === requestId).map(s => s.status);
  async function start() {
    const t = await setup({ security: { manufacturerCa: root.pem } });
    t.charger.getClient().setFirmwareTimings({ downloadMs: 20, installMs: 20 });
    return t;
  }

  it('is checked, installed after charging, and reported after the restart', async () => {
    const t = await start();
    await t.charger.localStart(1, 'TAG');
    expect(await update(t, 7)).toEqual({ status: 'Accepted' });
    await eventually(() => expect(statuses(t, 7)).toEqual(['Downloading', 'Downloaded', 'SignatureVerified', 'Installing']));
    expect(await t.request('ExtendedTriggerMessage', { requestedMessage: 'FirmwareStatusNotification' })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(statuses(t)).toHaveLength(5));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(t.of('StopTransaction')).toEqual([]);
    await t.charger.stopConnector();
    await eventually(() => expect(statuses(t, 7).slice(-2)).toEqual(['InstallRebooting', 'Installed']));
    await eventually(() => expect(events(t).slice(1)).toEqual(['ResetOrReboot', 'StartupOfTheDevice', 'FirmwareUpdated']));
    expect(t.of('BootNotification').map(b => b.firmwareVersion)).toEqual(['1.0.0', '2.0.0']);
    await t.request('ExtendedTriggerMessage', { requestedMessage: 'FirmwareStatusNotification' });
    await eventually(() => expect(t.of('SignedFirmwareStatusNotification').at(-1)).toEqual({ status: 'Idle' }));
  });

  it('is refused with a wrong signing certificate', async () => {
    const t = await start();
    const wrong = [issue('F', { issuer: otherRoot }), issue('F', { issuer: root, to: '2021-01-01' }), { pem: 'nonsense' }];
    for (const { pem } of wrong) expect(await update(t, 1, { signingCertificate: pem })).toEqual({ status: 'InvalidCertificate' });
    await eventually(() => expect(events(t).slice(1)).toEqual(Array(3).fill('InvalidFirmwareSigningCertificate')));
    expect(await update(t, 1, { location: 'sftp://x.test/fw' })).toEqual({ status: 'Rejected' });
    expect(statuses(t)).toEqual([]);
  });

  it('fails where the test wants it to', async () => {
    const t = await start();
    t.charger.simulate.failNext('firmwareDownload', 3);
    await update(t, 1, {}, { retries: 1 });
    await eventually(() => expect(statuses(t, 1)).toEqual(['Downloading', 'Downloading', 'DownloadFailed']));
    await update(t, 2, {}, { retries: 1 });
    await eventually(() => expect(statuses(t, 2)).toContain('Installed'));
    t.charger.simulate.failNext('firmwareSignature');
    await update(t, 3);
    await eventually(() => expect(statuses(t, 3).at(-1)).toBe('InvalidSignature'));
    await eventually(() => expect(events(t)).toContain('InvalidFirmwareSignature'));
    t.charger.simulate.failNext('firmwareInstall');
    await update(t, 4);
    await eventually(() => expect(statuses(t, 4).at(-1)).toBe('InstallationFailed'));
    await update(t, 5, { signature: '' });
    await eventually(() => expect(statuses(t, 5).at(-1)).toBe('InvalidSignature'));
  });

  it('waits for its time, and gives way to a newer update', async () => {
    const t = await start();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    expect(await update(t, 1, { retrieveDateTime: later })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(statuses(t, 1)).toEqual(['DownloadScheduled']));
    expect(await update(t, 2, { installDateTime: later })).toEqual({ status: 'AcceptedCanceled' });
    await eventually(() => expect(statuses(t, 2).at(-1)).toBe('InstallScheduled'));
    t.charger.setClock(new Date(Date.now() + 2 * 3_600_000));
    await eventually(() => expect(statuses(t, 2).at(-1)).toBe('Installed'));
    expect(statuses(t, 1)).toEqual(['DownloadScheduled']);
  });
});

describe('sending logs', () => {
  const log = { remoteLocation: 'https://x.test/logs/' };
  const statuses = (t: Context) => t.of('LogStatusNotification').map(s => `${s.requestId}:${s.status}`);

  it('uploads, retries, and gives way to a newer request', async () => {
    const t = await setup({ security: true });
    const first = await t.request('GetLog', { logType: 'SecurityLog', requestId: 1, log });
    expect(first).toEqual({ status: 'Accepted', filename: expect.stringMatching(/^security-EVSE-T-\d+\.log$/) });
    expect((await t.request('GetLog', { logType: 'DiagnosticsLog', requestId: 2, log })).status).toBe('AcceptedCanceled');
    await eventually(() => expect(statuses(t)).toEqual(['1:Uploading', '2:Uploading', '2:Uploaded']));

    t.forget();
    t.charger.simulate.failNext('logUpload', 2);
    await t.request('GetLog', { logType: 'SecurityLog', requestId: 3, retries: 1, log });
    await t.request('ExtendedTriggerMessage', { requestedMessage: 'LogStatusNotification' });
    await eventually(() => expect(statuses(t)).toEqual(['3:Uploading', '3:Uploading', '3:Uploading', '3:UploadFailure']));
    await t.request('ExtendedTriggerMessage', { requestedMessage: 'LogStatusNotification' });
    await eventually(() => expect(t.of('LogStatusNotification').at(-1)).toEqual({ status: 'Idle' }));
    expect(await t.request('GetLog', { logType: 'SecurityLog', requestId: 4, log: { remoteLocation: 'nowhere' } })).toEqual({ status: 'Rejected' });
  });

  it('passes other messages on, and knows its own list only', async () => {
    const t = await setup({ security: true });
    t.forget();
    expect(await t.request('ExtendedTriggerMessage', { requestedMessage: 'Heartbeat' })).toEqual({ status: 'Accepted' });
    await eventually(() => expect(t.of('Heartbeat')).toHaveLength(1));
    expect(await t.request('ExtendedTriggerMessage', { requestedMessage: 'MeterValues', connectorId: 9 })).toEqual({ status: 'Rejected' });
    expect(await t.request('ExtendedTriggerMessage', { requestedMessage: 'DiagnosticsStatusNotification' })).toEqual({ status: 'NotImplemented' });
    expect(await t.request('ExtendedTriggerMessage', { requestedMessage: 'Coffee' })).toEqual({ status: 'NotImplemented' });
  });
});

describe('without the extension', () => {
  it('failNext also works for UpdateFirmware and GetDiagnostics', async () => {
    const t = await setup();
    t.charger.getClient().setFirmwareTimings({ downloadMs: 5, installMs: 5 });
    t.charger.simulate.failNext('firmwareDownload');
    t.charger.simulate.failNext('logUpload');
    await t.request('UpdateFirmware', { location: 'https://x.test/fw-2.0.0.bin', retrieveDate: new Date().toISOString() });
    await t.request('GetDiagnostics', { location: 'https://x.test/' });
    await eventually(() => expect(t.of('FirmwareStatusNotification').map(s => s.status)).toEqual(['Downloading', 'DownloadFailed']));
    await eventually(() => expect(t.of('DiagnosticsStatusNotification')).toEqual([{ status: 'Uploading' }, { status: 'UploadFailed' }]));
  });
});
