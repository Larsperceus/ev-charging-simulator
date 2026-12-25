import { X509Certificate, constants, createPrivateKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { checkServerIdentity, rootCertificates, type ConnectionOptions, type PeerCertificate } from 'node:tls';
import {
  certificateProblem, chainProblem, commonNameOf, createSigningRequest, hashData, parseCertificates, plainSerial,
  type CertificateHashData,
} from './certificates.js';
import type { OcppPayload, TlsOptions } from './ocppClient.js';
import type { FirmwareSchedule } from './firmwareManager.js';
import { TRANSFER_PROTOCOLS } from './ocppConfig.js';

export type SecurityProfile = 0 | 1 | 2 | 3;

export type SecurityOptions = {
  /** Name of the operator, for in a signing request. The CSMS can also set it, as CpoName. */
  cpoName?: string;
  /** Root certificates (PEM) that signed firmware is checked against. The CSMS can add more with InstallCertificate. */
  manufacturerCa?: string | Buffer;
  /** Where to connect per security profile, when the CSMS uses another address or port for it. */
  csmsUrls?: { 1?: string; 2?: string; 3?: string };
};

export type SecurityEvent = { type: string; timestamp: string; techInfo?: string };

export type InstalledCertificates = {
  /** The certificate of the charger itself, with its intermediate certificates. */
  chargePoint?: string;
  centralSystem: string[];
  manufacturer: string[];
};

/** Events that only go into the log of the charger; all others are sent to the CSMS. */
const NOT_CRITICAL = [
  'FailedToAuthenticateAtCentralSystem', 'CentralSystemFailedToAuthenticate', 'ReconfigurationOfSecurityParameters',
  'InvalidMessages', 'AttemptedReplayAttacks', 'InvalidFirmwareSignature',
];

export const SECURITY_ACTIONS = [
  'CertificateSigned', 'DeleteCertificate', 'ExtendedTriggerMessage', 'GetInstalledCertificateIds', 'GetLog',
  'InstallCertificate', 'SignedUpdateFirmware',
];

const MAX_CERTIFICATES = 20;
const MAX_CHAIN_SIZE = 10_000;
const MAX_LOG = 1_000;

export const securityConfiguration = [
  { key: 'SecurityProfile', readonly: false, value: '0' },
  { key: 'CpoName', readonly: false, value: '' },
  { key: 'AdditionalRootCertificateCheck', readonly: true, value: 'false' },
  { key: 'AllowCentralSystemTLSWildcards', readonly: false, value: 'true' },
  { key: 'AllowSecurityProfileDowngrade', readonly: false, value: 'false' },
  { key: 'CertificateSignedMaxChainSize', readonly: true, value: String(MAX_CHAIN_SIZE) },
  { key: 'CertificateStoreMaxLength', readonly: true, value: String(MAX_CERTIFICATES) },
  { key: 'CertSigningWaitMinimum', readonly: false, value: '60' },
  { key: 'CertSigningRepeatTimes', readonly: false, value: '3' },
];

export type FailureStep = 'firmwareDownload' | 'firmwareSignature' | 'firmwareInstall' | 'logUpload' | 'reset' | 'unlock';

/** What the extension needs from the charger. */
export type SecurityHost = {
  chargerId: string;
  serialNumber: string;
  csmsUrl: string;
  tls: TlsOptions;
  rebootsAfterFirmware: boolean;
  now(): Date;
  isConnected(): boolean;
  password(): string | Buffer | undefined;
  config(key: string): string;
  setConfig(key: string, value: string): void;
  call(action: string, payload: OcppPayload): Promise<OcppPayload>;
  /** Answers false when cut short. */
  pause(ms: number, onStart?: (cancel: () => void) => void): Promise<boolean>;
  reconnectSoon(): void;
  reboot(): Promise<void>;
  isCharging(): boolean;
  firmwareTimings(): FirmwareSchedule;
  installFirmware(location: string): void;
  takeFailure(step: FailureStep): boolean;
  trigger(payload: { requestedMessage: string; connectorId?: number }): Answer;
  /** Nobody can start charging in between. */
  holdConnectors(): void;
  releaseConnectors(): void;
  /** Undefined when the charger does not really transfer files. Rejects when the download fails. */
  download(location: string): Promise<Buffer | undefined>;
  /** Without a text, the log of all messages. */
  upload(location: string, fileName: string, text?: string): Promise<void>;
  warn(message: string): void;
};

/** `afterwards` runs once the answer has been sent. */
type Answer = { status: string; afterwards?: () => unknown };

type Identity = { chain: string; key: KeyObject };
/** An update or upload that a newer one can cut short. */
type Job = { requestId: number; status: string; cancelled: boolean; locked?: boolean; cancel?: () => void };

type SignedUpdate = {
  requestId: number; retries?: number; retryInterval?: number;
  firmware: { location: string; retrieveDateTime: string; installDateTime?: string; signingCertificate: string; signature: string };
};
type GetLog = { logType: 'DiagnosticsLog' | 'SecurityLog'; requestId: number; retries?: number; retryInterval?: number; log: { remoteLocation: string } };

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const canTransfer = (location: string) =>
  URL.canParse(location) && TRANSFER_PROTOCOLS.includes(new URL(location).protocol.slice(0, -1).toUpperCase());

/** RSA-PSS or ECDSA over the whole file, with SHA-256. */
function isSignedBy(certificate: string, file: Buffer, signature: string): boolean {
  const key = parseCertificates(certificate)[0].publicKey;
  const padding = key.asymmetricKeyType === 'ec'
    ? {}
    : { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_AUTO };
  return verify('sha256', file, { key, ...padding }, Buffer.from(signature, 'base64'));
}

/** The security extension of OCPP 1.6, after "Improved security for OCPP 1.6-J" edition 4. */
export class Security {
  private profile: SecurityProfile;
  private readonly firstProfile: SecurityProfile;
  /** The profile to return to when connecting with the new one fails. */
  private previousProfile: SecurityProfile | null = null;

  private readonly roots: X509Certificate[];
  private readonly manufacturerRoots: X509Certificate[];
  private rootsChanged = false;
  private identity: Identity | null = null;
  /** The new certificate, until a connection shows which of the two works. */
  private renewal: Identity | null = null;
  private triesRenewal = true;

  private requestedKey: KeyObject | null = null;
  private stopAsking: (() => void) | null = null;

  private readonly log: SecurityEvent[] = [];
  private readonly outbox: Array<{ action: string; payload: OcppPayload }> = [];
  private sending = false;
  private started = false;
  private restartReason: string | null = null;

  private update: Job | null = null;
  private lastUpdate: { requestId: number; status: string } | null = null;
  private upload: Job | null = null;

  constructor(private readonly host: SecurityHost, private readonly options: SecurityOptions) {
    const { ca, cert, key } = host.tls;
    this.roots = ca ? parseCertificates(ca.toString()) : [];
    this.manufacturerRoots = options.manufacturerCa ? parseCertificates(options.manufacturerCa.toString()) : [];
    if (cert && key) this.identity = { chain: cert.toString(), key: createPrivateKey(key) };
    if (options.cpoName) host.setConfig('CpoName', options.cpoName);

    const encrypted = host.csmsUrl.startsWith('wss:');
    if (encrypted && this.identity) this.profile = 3;
    else if (host.password()) this.profile = encrypted ? 2 : 1;
    else this.profile = 0;
    this.firstProfile = this.profile;
    host.setConfig('SecurityProfile', String(this.profile));
  }

  /* ===========================
   * Connecting
   * =========================== */

  /** How to make the next connection. */
  public connection(): { url: string; sendsPassword: boolean; tls: TlsOptions & Pick<ConnectionOptions, 'checkServerIdentity'> } {
    if (!this.started) {
      this.started = true;
      if (this.restartReason) this.record('ResetOrReboot', this.restartReason);
      this.restartReason = null;
      this.record('StartupOfTheDevice');
    }

    const { cert: _cert, key: _key, ...tls } = this.host.tls;
    const identity = this.profile === 2 ? null : this.renewal && this.triesRenewal ? this.renewal : this.identity;
    const configured = this.profile === 0 ? undefined : this.options.csmsUrls?.[this.profile];
    const url = configured ?? (this.profile >= 2 ? this.host.csmsUrl.replace(/^ws:/, 'wss:') : this.host.csmsUrl);
    return {
      url,
      // Profile 3 has no password, but whoever configured both from the start gets both
      sendsPassword: this.profile !== 3 || this.firstProfile === 3,
      tls: {
        ...tls,
        ...(identity ? { cert: identity.chain, key: identity.key.export({ type: 'pkcs8', format: 'pem' }) as string } : {}),
        ...(this.rootsChanged
          ? { ca: [...(this.host.tls.ca ? [] : rootCertificates), ...this.roots.map(root => root.toString())] }
          : {}),
        checkServerIdentity: (hostname: string, certificate: PeerCertificate) => this.checkServer(hostname, certificate),
      },
    };
  }

  /** On top of what Node checks: the clock of the charger, and wildcards when they are not allowed. */
  private checkServer(hostname: string, certificate: PeerCertificate): Error | undefined {
    const problem = (message: string) => Object.assign(new Error(message), { code: 'CERT_REJECTED' });
    const now = this.host.now();
    if (now > new Date(certificate.valid_to)) return problem('certificate has expired');
    if (now < new Date(certificate.valid_from)) return problem('certificate is not yet valid');
    if (this.host.config('AllowCentralSystemTLSWildcards') === 'false') {
      const names = [String(certificate.subject?.CN), ...(certificate.subjectaltname ?? '').split(', ').map(name => name.replace(/^[^:]+:/, ''))];
      if (!names.some(name => name.toLowerCase() === hostname.toLowerCase())) return problem('wildcard certificates are not allowed');
    }
    return checkServerIdentity(hostname, certificate);
  }

  public connectionOpened(): void {
    if (this.renewal) {
      const usedRenewal = this.triesRenewal;
      if (usedRenewal) this.identity = this.renewal;
      this.renewal = null;
      if (!usedRenewal) this.record('DiscardedRenewedClientCertificate');
    }
    this.previousProfile = null;
  }

  /** The connection was refused or could not be secured. */
  public connectionFailed(error: Error): void {
    const code = String((error as NodeJS.ErrnoException).code ?? '');
    const refusesUs = /ALERT.*(CERT|UNKNOWN_CA)/.test(code) || /\b40[13]\b/.test(error.message);
    if (refusesUs) this.record('FailedToAuthenticateAtCentralSystem', error.message);
    else if (/CERT|SELF_SIGNED|UNABLE_TO/.test(code)) this.recordOnce('InvalidCentralSystemCertificate', error.message);
    else if (/UNSUPPORTED_PROTOCOL|PROTOCOL_VERSION/.test(code)) this.recordOnce('InvalidTLSVersion', error.message);

    if (this.renewal && this.identity) this.triesRenewal = !this.triesRenewal;
    if (this.previousProfile !== null) {
      this.setProfile(this.previousProfile);
      this.previousProfile = null;
    }
  }

  /** The next connection counts as a start of the device. */
  public restarting(reason: string | null): void {
    this.started = false;
    this.restartReason = reason;
  }

  private setProfile(profile: SecurityProfile): void {
    this.profile = profile;
    this.host.setConfig('SecurityProfile', String(profile));
    this.record('ReconfigurationOfSecurityParameters', `SecurityProfile ${profile}`);
  }

  public changeProfile(value: string): 'Accepted' | 'Rejected' {
    const next = Number(value) as SecurityProfile;
    if (!['1', '2', '3'].includes(value.trim())) return 'Rejected';
    const isDowngrade = this.profile === 3 && next === 2 && this.host.config('AllowSecurityProfileDowngrade') === 'true';
    if (next <= this.profile && !isDowngrade) return 'Rejected';
    if (!isDowngrade && !this.isReadyFor(next)) return 'Rejected';
    this.previousProfile = this.profile;
    this.setProfile(next);
    this.host.reconnectSoon();
    return 'Accepted';
  }

  private isReadyFor(profile: SecurityProfile): boolean {
    const now = this.host.now();
    if (profile < 3 && (this.host.password()?.length ?? 0) < 16) return false;
    if (profile >= 2 && !this.roots.some(root => !certificateProblem(root, now))) return false;
    const identity = this.renewal ?? this.identity;
    return profile < 3 || (identity !== null && !certificateProblem(parseCertificates(identity.chain)[0], now));
  }

  /* ===========================
   * Events
   * =========================== */

  /** Writes it in the log, and sends it when it is critical or when asked to. */
  public record(type: string, techInfo?: string, send = !NOT_CRITICAL.includes(type)): void {
    const event = { type, timestamp: this.host.now().toISOString(), ...(techInfo ? { techInfo: techInfo.slice(0, 255) } : {}) };
    this.log.push(event);
    if (this.log.length > MAX_LOG) this.log.shift();
    if (send) this.send('SecurityEventNotification', event);
  }

  /** For what happens again at every attempt to connect. */
  private recordOnce(type: string, techInfo: string): void {
    this.record(type, techInfo, !this.outbox.some(({ payload }) => payload.type === type));
  }

  public getLog(): SecurityEvent[] {
    return this.log.map(event => ({ ...event }));
  }

  private send(action: string, payload: OcppPayload): void {
    this.outbox.push({ action, payload });
    if (this.outbox.length > MAX_LOG) this.outbox.shift();
    void this.deliver();
  }

  /** Sends what is waiting, in order. What gets no answer stays, for the next time. */
  public async deliver(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.outbox.length > 0 && this.host.isConnected()) {
        const message = this.outbox[0];
        try {
          await this.host.call(message.action, message.payload);
        } catch (error) {
          this.host.warn(`${message.action} failed: ${reasonOf(error)}`);
          if (!/ failed: /.test(reasonOf(error))) return; // no answer; a CALLERROR did arrive
        }
        if (this.outbox[0] === message) this.outbox.shift();
      }
    } finally {
      this.sending = false;
    }
  }

  /* ===========================
   * Requests of the CSMS
   * =========================== */
  public handle(action: string, payload: OcppPayload): Answer & OcppPayload {
    switch (action) {
      case 'CertificateSigned': return this.certificateSigned(String(payload.certificateChain));
      case 'InstallCertificate': return this.installCertificate(String(payload.certificateType), String(payload.certificate));
      case 'GetInstalledCertificateIds': return this.installedCertificateIds(String(payload.certificateType));
      case 'DeleteCertificate': return this.deleteCertificate(payload.certificateHashData as CertificateHashData);
      case 'ExtendedTriggerMessage': return this.extendedTrigger(payload as { requestedMessage: string; connectorId?: number });
      case 'GetLog': return this.sendLog(payload as GetLog);
      default: return this.updateFirmware(payload as SignedUpdate);
    }
  }

  private extendedTrigger(payload: { requestedMessage: string; connectorId?: number }): Answer {
    switch (payload.requestedMessage) {
      case 'LogStatusNotification': {
        const { requestId, status } = this.upload ?? { status: 'Idle' } as { requestId?: number; status: string };
        return { status: 'Accepted', afterwards: () => this.send('LogStatusNotification', { status, ...(requestId === undefined ? {} : { requestId }) }) };
      }
      case 'FirmwareStatusNotification': {
        const last = this.lastUpdate?.status === 'Installed' ? null : this.lastUpdate;
        return { status: 'Accepted', afterwards: () => this.send('SignedFirmwareStatusNotification', { ...(last ?? { status: 'Idle' }) }) };
      }
      case 'SignChargePointCertificate':
        if (!this.host.config('CpoName')) return { status: 'Rejected' };
        return { status: 'Accepted', afterwards: () => this.requestCertificate().catch(error => this.host.warn(reasonOf(error))) };
      case 'DiagnosticsStatusNotification': // only in the normal TriggerMessage
        return { status: 'NotImplemented' };
      default:
        return this.host.trigger(payload);
    }
  }

  /* ===========================
   * Certificates
   * =========================== */

  /** Asks the CSMS to sign a new key, and asks again as long as no certificate arrives. */
  public async requestCertificate(): Promise<'Accepted' | 'Rejected'> {
    const organization = this.host.config('CpoName');
    if (!organization) throw new Error('A certificate needs the name of the operator: set security.cpoName, or CpoName from the CSMS');
    this.stopAsking?.();
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.requestedKey = privateKey;
    const csr = createSigningRequest({ organization, commonName: this.host.serialNumber }, privateKey);
    const status = await this.sign(csr);
    if (status === 'Accepted' && this.requestedKey === privateKey) void this.askAgain(csr);
    return status;
  }

  private async sign(csr: string): Promise<'Accepted' | 'Rejected'> {
    return (await this.host.call('SignCertificate', { csr })).status === 'Accepted' ? 'Accepted' : 'Rejected';
  }

  private async askAgain(csr: string): Promise<void> {
    let stopped = false;
    let cancelPause = () => {};
    this.stopAsking = () => { stopped = true; cancelPause(); };
    let wait = Number(this.host.config('CertSigningWaitMinimum')) * 1000;
    for (let turn = 0; turn < Number(this.host.config('CertSigningRepeatTimes')); turn += 1, wait *= 2) {
      if (!await this.host.pause(Math.min(wait, 2 ** 31 - 1), cancel => { cancelPause = cancel; }) || stopped) return;
      const status = await this.sign(csr).catch(() => 'Accepted'); // offline: the next turn may succeed
      if (status === 'Rejected' || stopped) return;
    }
  }

  private certificateSigned(chain: string): Answer {
    const refuse = (problem: string): Answer => {
      this.stopAsking?.();
      return { status: 'Rejected', afterwards: () => this.record('InvalidChargePointCertificate', problem) };
    };
    if (chain.length > MAX_CHAIN_SIZE) return refuse('the chain is too long');
    let certificates: X509Certificate[];
    try {
      certificates = parseCertificates(chain);
    } catch (error) {
      return refuse(reasonOf(error));
    }
    const [own] = certificates;
    const key = [this.requestedKey, this.identity?.key].find(candidate => candidate && own.checkPrivateKey(candidate));
    if (!key) return refuse('the certificate does not belong to the key of the charger');
    if (commonNameOf(own) !== this.host.serialNumber) return refuse(`the common name is ${commonNameOf(own)}, not ${this.host.serialNumber}`);
    const problem = chainProblem(certificates, this.roots, this.host.now());
    if (problem) return refuse(problem);

    this.stopAsking?.();
    this.requestedKey = null;
    this.renewal = { chain, key };
    this.triesRenewal = true;
    this.record('ReconfigurationOfSecurityParameters', 'new charge point certificate');
    if (this.profile === 3) {
      this.host.reconnectSoon();
    } else {
      this.identity = this.renewal; // not in use yet, so there is nothing to try
      this.renewal = null;
    }
    return { status: 'Accepted' };
  }

  private storeOf(certificateType: string): X509Certificate[] {
    return certificateType === 'ManufacturerRootCertificate' ? this.manufacturerRoots : this.roots;
  }

  private installCertificate(certificateType: string, pem: string): Answer {
    let certificates: X509Certificate[];
    try {
      certificates = parseCertificates(pem);
    } catch {
      return { status: 'Rejected' };
    }
    const [certificate] = certificates;
    if (certificates.length !== 1 || !certificate.ca || certificateProblem(certificate, this.host.now())) return { status: 'Rejected' };
    const store = this.storeOf(certificateType);
    if (store.some(other => other.fingerprint256 === certificate.fingerprint256)) return { status: 'Accepted' };
    if (this.roots.length + this.manufacturerRoots.length >= MAX_CERTIFICATES) return { status: 'Rejected' };
    store.push(certificate);
    if (store === this.roots) this.rootsChanged = true;
    this.record('ReconfigurationOfSecurityParameters', `${certificateType} installed`);
    return { status: 'Accepted' };
  }

  private installedCertificateIds(certificateType: string): Answer & OcppPayload {
    const store = this.storeOf(certificateType);
    if (store.length === 0) return { status: 'NotFound' };
    return { status: 'Accepted', certificateHashData: store.map(certificate => hashData(certificate, store)) };
  }

  private deleteCertificate(wanted: CertificateHashData): Answer {
    const matches = (store: X509Certificate[]) => store.findIndex(certificate => {
      const own = hashData(certificate, store, wanted.hashAlgorithm);
      return own.serialNumber === plainSerial(wanted.serialNumber)
        && own.issuerNameHash === wanted.issuerNameHash.toLowerCase() && own.issuerKeyHash === wanted.issuerKeyHash.toLowerCase();
    });
    const index = matches(this.manufacturerRoots);
    if (index < 0) return { status: matches(this.roots) < 0 ? 'NotFound' : 'Failed' }; // without those it could never connect again
    this.manufacturerRoots.splice(index, 1);
    this.record('ReconfigurationOfSecurityParameters', 'ManufacturerRootCertificate deleted');
    return { status: 'Accepted' };
  }

  public getCertificates(): InstalledCertificates {
    const chain = (this.renewal ?? this.identity)?.chain;
    return {
      ...(chain ? { chargePoint: chain } : {}),
      centralSystem: this.roots.map(root => root.toString()),
      manufacturer: this.manufacturerRoots.map(root => root.toString()),
    };
  }

  /* ===========================
   * Firmware and logs
   * =========================== */
  private wait(job: Job, ms: number): Promise<boolean> {
    if (job.cancelled) return Promise.resolve(false);
    return this.host.pause(ms, cancel => { job.cancel = cancel; }).then(elapsed => elapsed && !job.cancelled);
  }

  /** Looks at the clock every second, because a test can move it. */
  private async waitUntil(job: Job, date: string): Promise<boolean> {
    for (;;) {
      const remaining = Date.parse(date) - this.host.now().getTime();
      if (remaining <= 0) return !job.cancelled;
      if (!await this.wait(job, Math.min(remaining, 1_000))) return false;
    }
  }

  private cancel(job: Job): void {
    job.cancelled = true;
    job.cancel?.();
  }

  private isFuture(date: string): boolean {
    return Date.parse(date) > this.host.now().getTime();
  }

  private updateFirmware(request: SignedUpdate): Answer {
    const { firmware, requestId } = request;
    if (!canTransfer(firmware.location)) return { status: 'Rejected' };
    let problem: string | undefined;
    try {
      // The manufacturer uses no intermediate certificates for this one
      problem = chainProblem(parseCertificates(firmware.signingCertificate).slice(0, 1), this.manufacturerRoots, this.host.now());
    } catch (error) {
      problem = reasonOf(error);
    }
    if (problem) return { status: 'InvalidCertificate', afterwards: () => this.record('InvalidFirmwareSigningCertificate', problem) };

    const running = this.update;
    if (running?.locked) return { status: 'Rejected' };
    if (running) this.cancel(running);
    const job: Job = { requestId, status: 'Idle', cancelled: false };
    this.update = job;
    return {
      status: running ? 'AcceptedCanceled' : 'Accepted',
      afterwards: async () => {
        await this.runUpdate(job, request);
        if (this.update !== job) return;
        this.update = null;
        this.host.releaseConnectors();
      },
    };
  }

  private async runUpdate(job: Job, { firmware, retries = 0, retryInterval = 0 }: SignedUpdate): Promise<void> {
    const report = (status: string) => {
      job.status = status;
      this.lastUpdate = { status, requestId: job.requestId };
      this.send('SignedFirmwareStatusNotification', { status, requestId: job.requestId });
    };
    const { downloadMs, installMs } = this.host.firmwareTimings();

    if (this.isFuture(firmware.retrieveDateTime)) report('DownloadScheduled');
    if (!await this.waitUntil(job, firmware.retrieveDateTime)) return;
    let file: Buffer | undefined;
    for (let attempt = 0; ; attempt += 1) {
      report('Downloading');
      let fails = this.host.takeFailure('firmwareDownload');
      if (!await this.wait(job, downloadMs)) return;
      if (!fails) file = await this.host.download(firmware.location).catch(() => { fails = true; return undefined; });
      if (job.cancelled) return;
      if (!fails) break;
      if (attempt >= retries) return report('DownloadFailed');
      if (!await this.wait(job, retryInterval * 1000)) return;
    }
    report('Downloaded');

    const isBase64 = /^[A-Za-z0-9+/\s]+={0,2}\s*$/.test(firmware.signature);
    const isSigned = isBase64 && (!file || isSignedBy(firmware.signingCertificate, file, firmware.signature));
    if (this.host.takeFailure('firmwareSignature') || !isSigned) {
      report('InvalidSignature');
      return this.record('InvalidFirmwareSignature', firmware.location, true);
    }
    report('SignatureVerified');

    if (firmware.installDateTime) {
      if (this.isFuture(firmware.installDateTime)) report('InstallScheduled');
      if (!await this.waitUntil(job, firmware.installDateTime)) return;
    }
    report('Installing');
    const fails = this.host.takeFailure('firmwareInstall');
    if (!await this.wait(job, installMs)) return;
    if (fails) return report('InstallationFailed');

    if (this.host.rebootsAfterFirmware) {
      // Charging goes on during the installation, but not during a restart
      this.host.holdConnectors();
      while (this.host.isCharging()) if (!await this.wait(job, 100)) return;
      job.locked = true;
      report('InstallRebooting');
      await this.deliver();
      this.host.installFirmware(firmware.location);
      await this.host.reboot().catch(error => this.host.warn(`Reboot after firmware failed: ${reasonOf(error)}`));
    } else {
      this.host.installFirmware(firmware.location);
    }
    report('Installed');
    this.record('FirmwareUpdated', firmware.location);
  }

  private sendLog(request: GetLog): Answer & OcppPayload {
    if (!canTransfer(request.log.remoteLocation)) return { status: 'Rejected' };
    const running = this.upload;
    if (running) this.cancel(running);
    const job: Job = { requestId: request.requestId, status: 'Uploading', cancelled: false };
    this.upload = job;
    const name = request.logType === 'SecurityLog' ? 'security' : 'diagnostics';
    const filename = `${name}-${this.host.chargerId}-${this.host.now().getTime()}.log`.slice(-255);
    return {
      status: running ? 'AcceptedCanceled' : 'Accepted',
      filename,
      afterwards: async () => {
        const status = await this.runUpload(job, request, filename);
        if (this.upload === job) this.upload = null;
        if (status) this.send('LogStatusNotification', { status, requestId: job.requestId });
      },
    };
  }

  private async runUpload(job: Job, { log, logType, retries = 0, retryInterval = 0 }: GetLog, filename: string): Promise<string | undefined> {
    for (let attempt = 0; ; attempt += 1) {
      this.send('LogStatusNotification', { status: 'Uploading', requestId: job.requestId });
      let fails = this.host.takeFailure('logUpload');
      if (!await this.wait(job, 250)) return undefined;
      const text = logType === 'SecurityLog' ? this.log.map(event => JSON.stringify(event)).join('\n') : undefined;
      if (!fails) await this.host.upload(log.remoteLocation, filename, text).catch(() => { fails = true; });
      if (job.cancelled) return undefined;
      if (!fails) return 'Uploaded';
      if (attempt >= retries) return 'UploadFailure';
      if (!await this.wait(job, retryInterval * 1000)) return undefined;
    }
  }
}
