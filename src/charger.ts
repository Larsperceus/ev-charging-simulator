import { loadBrandProfiles, selectBrandProfile, type BrandProfile, type BrandProfilesConfig } from './brandProfiles.js';
import { loadEvseConfig, normalizeEvseConfigObject, type EvseConfigEntry } from './evseConfig.js';
import {
  type BootOptions, OcppClient, type CallOverride, type ConnectorState, type LocalStartResult,
  type ConnectorPower, type LocalStopResult, type TlsOptions,
} from './ocppClient.js';
import type { MessageFilter, WaitOptions } from './messageLog.js';
import type { EvOptions } from './ev.js';
import type { ChargerSimulator } from './simulation.js';
import type { IdTagInfo } from './localList.js';
import type { InstalledCertificates, SecurityEvent, SecurityOptions } from './security.js';
import type { ProtocolViolation } from './ocppCompliance.js';
import type { InstalledChargingProfile } from './smartCharging.js';
import type { TrafficEvent } from './trafficBus.js';

const DEFAULT_CSMS_URL = 'ws://localhost:9000/ocpp1.6';

export type ChargerProperties = EvseConfigEntry & {
  tls?: TlsOptions;
  /** Turns on the security extension of OCPP 1.6. */
  security?: boolean | SecurityOptions;
  /**
   * Really downloads firmware and uploads diagnostics and logs, over HTTP(S). Off by default, because the charger
   * then opens every address that the CSMS gives.
   */
  transferFiles?: boolean;
  /** How many messages to remember. Default 10000. */
  keepMessages?: number;
};

export type ChargerOptions = {
  csmsUrl?: string;
  connectors?: number;
  bootOverrides?: Partial<BootOptions>;
  brandProfile?: BrandProfile | null;
  chargerPassword?: string;
};

export type ChargerFleetLoadOptions = {
  csmsUrl?: string;
  connectors?: number;
  bootTemplate?: Partial<BootOptions>;
  bootOverrides?: Partial<BootOptions>;
  baseBrandName?: string;
  profilesConfig?: BrandProfilesConfig | null;
  chargerPassword?: string;
};

export type ChargeOptions = {
  /** Default 1. */
  connectorId?: number;
  /** Default 'LOCALTAG'. */
  idTag?: string;
  /** Plugs in this car first and unplugs it afterwards. */
  ev?: EvOptions;
  /** How long to charge, without waiting for it: the session started this long ago. Default 30; 0 skips it. */
  minutes?: number;
  /** Set to false to leave the session running. Default true. */
  stop?: boolean;
};

export type ChargeResult = { transactionId: number | null; energyWh: number };

export type ChargerSnapshot = {
  evseId: string;
  csmsUrl: string;
  connectors: number;
  connected: boolean;
  state: ConnectorState;
  firmwareVersion: string;
  power: { amps: number; volts: number; phases: 1 | 3; watts: number };
};

function resolveBootOptions(evseId: string, source?: Partial<BootOptions>, overrides?: Partial<BootOptions>): BootOptions {
  const merged = {
    ...source,
    ...overrides,
  };

  return {
    chargeBoxSerialNumber: merged.chargeBoxSerialNumber ?? evseId,
    chargePointModel: merged.chargePointModel ?? 'GenericModel',
    chargePointSerialNumber: merged.chargePointSerialNumber ?? evseId,
    chargePointVendor: merged.chargePointVendor ?? 'GenericVendor',
    firmwareVersion: merged.firmwareVersion ?? '1.0.0',
  };
}

export class Charger {
  public readonly evseId: string;
  public readonly csmsUrl: string;
  public readonly connectors: number;
  public readonly bootOptions: BootOptions;
  public readonly brandProfile: BrandProfile | null;

  private readonly client: OcppClient;

  constructor(properties: ChargerProperties, options: ChargerOptions = {}) {
    if (typeof properties?.evseId !== 'string' || properties.evseId.trim().length === 0) {
      throw new Error('Charger requires a non-empty evseId');
    }

    this.evseId = properties.evseId.trim();
    this.csmsUrl = properties.csmsUrl ?? options.csmsUrl ?? process.env.CSMS_URL ?? DEFAULT_CSMS_URL;
    this.connectors = properties.connectors ?? options.connectors ?? 1;
    this.bootOptions = resolveBootOptions(this.evseId, properties.boot, options.bootOverrides);
    this.brandProfile = options.brandProfile ?? null;

    this.client = new OcppClient(
      this.evseId,
      this.bootOptions,
      this.csmsUrl,
      this.connectors,
      this.brandProfile,
    );

    if (properties.power) {
      this.client.configurePower(properties.power);
    }

    this.client.requirePlugIn = properties.requirePlugIn === true;
    this.client.fixedCable = properties.fixedCable === true;
    this.client.auth = properties.auth ?? null;
    this.client.tls = properties.tls ?? {};
    if (properties.security) this.client.enableSecurity(properties.security === true ? {} : properties.security);

    if (properties.transferFiles) this.client.enableFileTransfer();
    if (properties.keepMessages !== undefined) this.client.messages.limit = Math.max(1, properties.keepMessages);

    if (properties.meter) {
      this.client.configureMeter(properties.meter);
    }

    if (typeof options.chargerPassword === 'string' && options.chargerPassword.length > 0) {
      this.client.setChargerPassword(options.chargerPassword);
    }
  }

  public connect(): Promise<void> {
    return this.client.connect();
  }

  public async shutdown(): Promise<void> {
    await this.client.shutdown();
  }

  public async disconnect(): Promise<void> {
    await this.client.disconnectWs();
  }

  public reconnect(): Promise<void> {
    return this.client.reconnectWs();
  }

  public isConnected(): boolean {
    return this.client.isConnected();
  }

  public getState(): ConnectorState {
    return this.client.getState();
  }

  /** The station, or what the given connector may use right now. */
  public getPower(connectorId?: number) {
    return this.client.getPower(connectorId);
  }

  /** Amps and volts are per phase. */
  public setPower(amps?: number, volts?: number, phases?: 1 | 3): void {
    this.client.setPower(amps, volts, phases);
  }

  /** Limits one connector; an empty object removes the limits. */
  public setConnectorPower(connectorId: number, power: ConnectorPower): void {
    this.client.setConnectorPower(connectorId, power);
  }

  public async localStart(connectorId = 1, idTag = 'LOCALTAG'): Promise<LocalStartResult> {
    return this.client.localStart(connectorId, idTag);
  }

  /** With another idTag than the one that started, it only stops when both have the same parentIdTag. */
  public async stopConnector(connectorId = 1, idTag?: string): Promise<LocalStopResult> {
    return this.client.stopConnector(connectorId, idTag);
  }

  /** A whole charging session: plug in, start, charge, stop and unplug. Throws if it cannot start. */
  public charge(options: ChargeOptions = {}): Promise<ChargeResult> {
    return this.client.endingNow(options.minutes ?? 30, () => this.runSession(options));
  }

  private async runSession({ connectorId = 1, idTag, ev, minutes = 30, stop = true }: ChargeOptions): Promise<ChargeResult> {
    if (ev) await this.plugIn(ev, connectorId);
    const before = this.getMeterValue(connectorId);
    const started = await this.localStart(connectorId, idTag);
    if (!started.ok) throw new Error(`Charging on connector ${connectorId} of ${this.evseId} did not start: ${started.reason}`);
    if (minutes > 0) await this.fastForward(minutes);
    if (stop) {
      await this.stopConnector(connectorId);
      if (ev) await this.unplug(connectorId);
    }
    return { transactionId: started.transactionId, energyWh: this.getMeterValue(connectorId) - before };
  }

  public async setStatus(status: `${ConnectorState}`, connectorId = 1): Promise<void> {
    await this.client.setConnectorStatus(connectorId, status as ConnectorState);
  }

  /** Power loss, overheating, faults and other incidents. */
  public get simulate(): ChargerSimulator {
    return this.client.simulate;
  }

  /** Plugs in a car with a battery: the SoC rises while charging and charging stops at `targetSoc`. */
  public plugIn(ev: EvOptions = {}, connectorId = 1): Promise<void> {
    return this.client.plugIn(ev, connectorId);
  }

  public unplug(connectorId = 1): Promise<void> {
    return this.client.unplug(connectorId);
  }

  /** Overrides how the charger answers a CSMS request. Returns a function that undoes it. */
  public onCall(action: string, override: CallOverride): () => void {
    return this.client.onCall(action, override);
  }

  public sendRaw(text: string): void {
    this.client.sendRaw(text);
  }

  public messages(filter: MessageFilter = {}): TrafficEvent[] {
    return this.client.messages.find(filter);
  }

  /** Transaction messages that still have to be sent, e.g. because the charger is offline. */
  public getQueuedMessages() {
    return this.client.getQueuedMessages();
  }

  /** The cards the CSMS sent with SendLocalList. */
  public getLocalList(): { version: number; entries: Array<{ idTag: string; idTagInfo: IdTagInfo }> } {
    return this.client.getLocalList();
  }

  /** Reports a security event, such as TamperDetectionActivated. Waits for a connection when there is none. */
  public securityEvent(type: string, techInfo?: string): void {
    this.client.getSecurity().record(type, techInfo, true);
  }

  /** All security events so far, also the ones that OCPP does not send to the CSMS. */
  public getSecurityLog(): SecurityEvent[] {
    return this.client.getSecurity().getLog();
  }

  /** Has a new key signed by the CSMS. Resolves with its answer; the certificate itself comes later. */
  public requestCertificate(): Promise<'Accepted' | 'Rejected'> {
    return this.client.getSecurity().requestCertificate();
  }

  /** The certificates in the charger, as PEM. */
  public getCertificates(): InstalledCertificates {
    return this.client.getSecurity().getCertificates();
  }

  /** The charging profiles set by the CSMS that are still installed; connectorId 0 is the station. */
  public getChargingProfiles(): InstalledChargingProfile[] {
    return this.client.getChargingProfiles();
  }

  /** What the CSMS sent that OCPP 1.6 does not allow, such as an answer without a required field. */
  public getProtocolViolations(): ProtocolViolation[] {
    return this.client.getProtocolViolations();
  }

  /** All OCPP traffic as text, one line per message. Also after `clearMessages()`; passwords are left out. */
  public transcript(): string {
    return this.client.messages.transcript();
  }

  public clearMessages(): void {
    this.client.messages.clear();
  }

  /** Waits for a request from the CSMS and returns it. Also matches one that already arrived. */
  public waitForCall(action: string, options: WaitOptions & Pick<MessageFilter, 'where'> = {}): Promise<TrafficEvent> {
    return this.client.messages.waitFor({ action, dir: 'recv', where: options.where }, options);
  }

  /** Waits for any message, in either direction. */
  public waitForMessage(filter: MessageFilter, options: WaitOptions = {}): Promise<TrafficEvent> {
    return this.client.messages.waitFor(filter, options);
  }

  public waitForStatus(status: `${ConnectorState}`, options: WaitOptions & { connectorId?: number } = {}): Promise<void> {
    return this.client.waitForStatus(status, options.connectorId, options);
  }

  /** Meter reading in Wh. */
  public getMeterValue(connectorId = 1): number {
    return this.client.getMeterValue(connectorId);
  }

  public setMeterValue(wh: number, connectorId = 1): void {
    this.client.setMeterValue(wh, connectorId);
  }

  public setSoC(percent: number, connectorId = 1): void {
    this.client.setSoC(percent, connectorId);
  }

  public getSoC(connectorId = 1): number | undefined {
    return this.client.getSoC(connectorId);
  }

  public setTemperature(celsius: number, connectorId = 1): void {
    this.client.setTemperature(celsius, connectorId);
  }

  /** Sets the charger's own clock, used for transaction and meter timestamps. */
  public setClock(date: Date): void {
    this.client.setClock(date);
  }

  /** Lets all transactions charge for the given time without waiting, sending MeterValues per interval (default 15 minutes). */
  public fastForward(minutes: number, options: { connectorId?: number; intervalMinutes?: number } = {}): Promise<void> {
    return this.client.fastForward(minutes, options);
  }

  public getClient(): OcppClient {
    return this.client;
  }

  public snapshot(): ChargerSnapshot {
    return {
      evseId: this.evseId,
      csmsUrl: this.csmsUrl,
      connectors: this.connectors,
      connected: this.client.isConnected(),
      state: this.client.getState(),
      firmwareVersion: this.client.getFirmwareVersion(),
      power: this.client.getPower(),
    };
  }
}

export function createChargers(
  propertiesList: ChargerProperties[],
  options: ChargerOptions = {},
): Charger[] {
  return propertiesList.map((properties) => new Charger(properties, options));
}

export type ChargerConfigSource =
  | string
  | ChargerProperties[]
  | Record<string, unknown>;

export async function loadChargersFromConfig(
  source: ChargerConfigSource = './evse-config.json',
  options: ChargerFleetLoadOptions = {},
): Promise<Charger[]> {
  let entries: EvseConfigEntry[];

  if (typeof source === 'string') {
    const config = await loadEvseConfig(source);
    entries = config.entries;
  } else if (Array.isArray(source)) {
    entries = source;
  } else if (source && typeof source === 'object') {
    const config = normalizeEvseConfigObject(source);
    entries = config.entries;
  } else {
    entries = [];
  }

  const profilesConfig = options.profilesConfig ?? await loadBrandProfiles();

  return entries.map((entry) => {
    const evseId = entry.evseId;
    const bootFromEntry = {
      ...options.bootTemplate,
      ...entry.boot,
      ...options.bootOverrides,
      chargeBoxSerialNumber: entry.evseId,
      chargePointSerialNumber: entry.evseId,
    };
    const brandName = entry.brand ?? options.baseBrandName;

    return new Charger(
      { ...entry, evseId, boot: bootFromEntry },
      {
        csmsUrl: entry.csmsUrl ?? options.csmsUrl,
        connectors: entry.connectors ?? options.connectors,
        brandProfile: selectBrandProfile(profilesConfig, brandName),
        chargerPassword: options.chargerPassword,
      },
    );
  });
}