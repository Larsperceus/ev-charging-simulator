import WebSocket from 'ws';
import { logger } from './utils/logger.js';
import { defaultConfiguration, MAX_STOP_SAMPLES } from './ocppConfig.js';
import { validateCsCall } from './ocppSchemas.js';
import { checkAnswer, checkErrorCode, checkRequest, refuseRequest, isKnownRequest, type ProtocolViolation } from './ocppCompliance.js';
import {
  BrandProfile,
  isActionAllowed,
  isConfigKeyAllowed
} from './brandProfiles.js';
import { FirmwareManager, FirmwareJob, FirmwareStatus } from './firmwareManager.js';
import { parsePasswordChangeValue } from './utils/passwordParser.js';
import { trafficBus, type TrafficEvent } from './trafficBus.js';
import { MessageLog, waitUntil, type WaitOptions } from './messageLog.js';
import { ChargerSimulator, NORMAL_TEMPERATURE } from './simulation.js';
import { Ev, type EvOptions } from './ev.js';
import { download, REAL_TRANSFER_PROTOCOLS, upload } from './fileTransfer.js';
import { LocalList, type SendLocalList } from './localList.js';
import { SECURITY_ACTIONS, Security, securityConfiguration, type FailureStep, type SecurityOptions } from './security.js';
import {
  ChargingProfiles, isValidProfile,
  type ChargingLimit, type ChargingProfile, type ChargingProfileFilter, type ChargingRateUnit,
  type ChargingSchedulePeriod, type InstalledChargingProfile,
} from './smartCharging.js';

export type LocalStartResult =
  | { ok: true; transactionId: number | null }
  | { ok: false; reason: 'not_connected' | 'connector_not_found' | 'already_charging' | 'reservation_conflict' | 'authorize_rejected' | 'connector_unavailable' | 'connection_timeout' };

export type LocalStopResult =
  | { ok: true }
  | { ok: false; reason: 'connector_not_found' | 'no_active_transaction' | 'authorize_rejected' };

export type StopTransactionReason =
  | 'DeAuthorized' | 'EmergencyStop' | 'EVDisconnected' | 'HardReset'
  | 'Local' | 'Other' | 'PowerLoss' | 'Reboot' | 'Remote' | 'SoftReset' | 'UnlockCommand';

export interface BootOptions {
  chargeBoxSerialNumber: string;
  chargePointModel: string;
  chargePointSerialNumber: string;
  chargePointVendor: string;
  firmwareVersion: string;
}

export enum ConnectorState {
  Unavailable = 'Unavailable',
  Available = 'Available',
  Preparing = 'Preparing',
  Charging = 'Charging',
  SuspendedEV = 'SuspendedEV',
  SuspendedEVSE = 'SuspendedEVSE',
  Finishing = 'Finishing',
  Reserved = 'Reserved',
  Faulted = 'Faulted',
}

export enum ChargePointErrorCode {
  ConnectorLockFailure = 'ConnectorLockFailure',
  EVCommunicationError = 'EVCommunicationError',
  GroundFailure = 'GroundFailure',
  HighTemperature = 'HighTemperature',
  InternalError = 'InternalError',
  LocalListConflict = 'LocalListConflict',
  NoError = 'NoError',
  OtherError = 'OtherError',
  OverCurrentFailure = 'OverCurrentFailure',
  OverVoltage = 'OverVoltage',
  PowerMeterFailure = 'PowerMeterFailure',
  PowerSwitchFailure = 'PowerSwitchFailure',
  ReaderFailure = 'ReaderFailure',
  ResetFailure = 'ResetFailure',
  UnderVoltage = 'UnderVoltage',
  WeakSignal = 'WeakSignal',
}

/** What the meter counted, in Wh or varh. */
type Energy = { imported: number; exported: number; reactiveImported: number; reactiveExported: number };

interface Connector {
  id: number;
  state: ConnectorState;
  errorCode: ChargePointErrorCode;
  transactionId: number | null;
  meterValueWh: number;
  /** The other registers of the meter. */
  exportedWh: number;
  reactiveImportedVarh: number;
  reactiveExportedVarh: number;
  /** The registers at the last periodic and clock-aligned sample, for the Interval measurands. */
  lastSample: Partial<Record<'periodic' | 'aligned', Energy>>;
  /** The car feeds this much back; 0 when it charges. */
  exportWatts: number;
  /** No energy beyond this reading, because the CSMS did not accept the card. */
  energyLimitWh?: number;
  /** The cable is stuck in the charger until someone presents a card or the CSMS unlocks it. */
  cableLocked?: boolean;
  soc?: number;
  ev?: Ev;
  temperature: number;
  meterTimer: NodeJS.Timeout | null;
  idTag?: string;
  reservationId?: number | null;
  reservedIdTag?: string | null;
  /** Any card with this parent may use the reservation too. */
  reservedParent?: string;
  /** What goes into the transactionData of StopTransaction. */
  stopSamples?: OcppPayload[];
  reservationExpiryAt?: number | null;
  reservationTimer?: NodeJS.Timeout | null;
  starting?: boolean;
  /** When the transaction began, on the clock of the charger. */
  startedAt?: number;
  /** SuspendedEVSE because a charging profile allows nothing at the moment. */
  pausedByProfile?: boolean;
  inoperativeWhenIdle?: boolean;
  /** Ends the wait for a car after a start: true when it was plugged in. */
  endCarWait?: (arrived: boolean) => void;
}

type Reservable = Pick<Connector, 'id' | 'state' | 'transactionId' | 'ev' | 'cableLocked'
  | 'reservationId' | 'reservedIdTag' | 'reservedParent' | 'reservationExpiryAt' | 'reservationTimer'>;

/** Feature profiles with actual handlers; a brand profile cannot advertise more than this. */
const IMPLEMENTED_FEATURE_PROFILES = ['Core', 'FirmwareManagement', 'LocalAuthListManagement', 'RemoteTrigger', 'Reservation', 'SmartCharging'];

interface PowerModel {
  amps: number;  // per phase, default 16
  volts: number; // between phase and neutral, default 230
  factor: number; // active power / apparent power, default 1
  frequency: number; // in hertz, default 50
  phases: 1 | 3; // default 1
}

/** HTTP Basic Auth on the WebSocket (OCPP security profiles 1 and 2). */
export type AuthOptions = {
  password: string | Buffer;
  /** Default: the identity of the charge point, as OCPP prescribes. */
  username?: string;
};

/** For wss:// endpoints. Contents in PEM format, not paths. */
export type TlsOptions = {
  /** Trusts a private CA or self-signed certificate. */
  ca?: string | Buffer | string[];
  /** Client certificate and key (OCPP security profile 3). */
  cert?: string | Buffer;
  key?: string | Buffer;
  /** Set to false to accept any server certificate. Only for test environments. */
  rejectUnauthorized?: boolean;
};

/** What a single connector can deliver, on top of the limits of the station. */
export type ConnectorPower = { amps?: number; phases?: 1 | 3 };

export type PowerOptions = {
  /** Per phase. Default 16. */
  amps?: number;
  /** Between phase and neutral. Default 230. */
  volts?: number;
  /** Default 1. */
  phases?: 1 | 3;
  /** Power factor (cos phi). Default 1; lower means less active and more reactive power from the same current. */
  factor?: number;
  /** Of the grid, in hertz. Default 50. */
  frequency?: number;
  /** Divide `amps` over the charging connectors instead of giving it to each of them. Default false. */
  shared?: boolean;
  /** Limits by connector id. */
  connectors?: Record<number, ConnectorPower>;
};

/** States that survive a restart; all others follow from whether a car is plugged in. */
const LASTING_STATES = [ConnectorState.Unavailable, ConnectorState.Faulted, ConnectorState.Reserved];

const PHASES = ['L1', 'L2', 'L3'] as const;
export type Phase = typeof PHASES[number];

export type OcppPayload = Record<string, unknown>;

const SUPPORTED_MEASURANDS = [
  'Energy.Active.Import.Register',
  'Power.Active.Import',
  'Power.Offered',
  'Current.Import',
  'Current.Offered',
  'Voltage',
  'SoC',
  'Temperature',
  'Current.Export',
  'Power.Active.Export',
  'Power.Reactive.Import',
  'Power.Reactive.Export',
  'Power.Factor',
  'Energy.Active.Export.Register',
  'Energy.Reactive.Import.Register',
  'Energy.Reactive.Export.Register',
  'Energy.Active.Import.Interval',
  'Energy.Active.Export.Interval',
  'Energy.Reactive.Import.Interval',
  'Energy.Reactive.Export.Interval',
  'Frequency',
  'RPM',
] as const;
export type Measurand = typeof SUPPORTED_MEASURANDS[number];

export type MeterOptions = {
  /** Meter reading at the start, in Wh. Default: random between 1000 and 1500. */
  startWh?: number;
  /** Random spread on consumption; 0 makes it exact. Default 0.1 (plus or minus 10%). */
  variation?: number;
  /** Seconds between MeterValues: the initial MeterValueSampleInterval. Default 5. */
  interval?: number;
  /** Set to false to stop the periodic growth and MeterValues, and drive the meter yourself. */
  auto?: boolean;
  /** Initial value of MeterValuesSampledData. */
  measurands?: Measurand[];
};

export type CallBehaviour = {
  /** Wait before responding. Without a response or error the normal handling follows after the delay. */
  delayMs?: number;
  /** Ignore the request completely. */
  noReply?: boolean;
  /** Reply with this payload instead of the normal handling. */
  response?: OcppPayload;
  /** Reply with a CALLERROR. */
  error?: { code: string; description?: string };
};

/** A function returns the response payload, or undefined to fall back to the normal handling. */
export type CallOverride =
  | CallBehaviour
  | ((payload: OcppPayload) => OcppPayload | undefined | Promise<OcppPayload | undefined>);
type CallFrame = [2, string, string, OcppPayload];
type CallResultFrame = [3, string, OcppPayload];
type CallErrorFrame = [4, string, string, string, OcppPayload];
type OcppFrame = CallFrame | CallResultFrame | CallErrorFrame;

/** StartTransaction, StopTransaction and MeterValues must arrive in order and survive an outage. */
type TransactionMessage = {
  action: string;
  payload: OcppPayload;
  attempts: number;
  /** Position in time, because messages in flight return to the queue when the connection drops. */
  sequence: number;
  /** Set on a StartTransaction whose transactionId is not known yet. */
  onSent?: (result: OcppPayload) => void;
};

const MAX_QUEUED_MESSAGES = 1_000;
const MAX_VIOLATIONS = 1_000;
/** Keeps the answer to a GetCompositeSchedule for a very long duration within bounds. */
const MAX_COMPOSITE_PERIODS = 1_000;

const MEASURAND_KEYS = ['MeterValuesSampledData', 'MeterValuesAlignedData', 'StopTxnSampledData', 'StopTxnAlignedData'];
const PHASE_ROTATION = /^(\d+)\.(NotApplicable|Unknown|RST|RTS|SRT|STR|TRS|TSR)$/;
/** The longest message id that OCPP-J allows. */
const MAX_MESSAGE_ID = 36;
const MAX_TIMER_MS = 2 ** 31 - 1;

const NUMERIC_KEYS = [
  'HeartbeatInterval', 'MeterValueSampleInterval', 'ClockAlignedDataInterval', 'ConnectionTimeOut', 'ResetRetries',
  'TransactionMessageAttempts', 'TransactionMessageRetryInterval', 'WebSocketPingInterval', 'MessageTimeout',
  'CertSigningWaitMinimum', 'CertSigningRepeatTimes', 'MaxEnergyOnInvalidId', 'MinimumStatusDuration', 'LightIntensity', 'BlinkRepeat',
];
const BOOLEAN_KEYS = [
  'StopTransactionOnEVSideDisconnect', 'StopTransactionOnInvalidId', 'UnlockConnectorOnEVSideDisconnect',
  'AuthorizeRemoteTxRequests', 'LocalAuthorizeOffline', 'LocalPreAuthorize', 'LocalAuthListEnabled', 'AllowOfflineTxForUnknownId',
  'AllowCentralSystemTLSWildcards', 'AllowSecurityProfileDowngrade', 'AuthorizationCacheEnabled',
];

type RemoteStartPayload = { connectorId?: number; idTag: string; chargingProfile?: ChargingProfile };

/** 'error' is a CALLERROR; 'lost' means that the connection dropped before the answer. */
export type RequestOutcome = 'ok' | 'error' | 'timeout' | 'lost';

type PendingRequest = {
  resolve: (payload: OcppPayload) => void;
  reject: (error: Error, outcome?: RequestOutcome) => void;
  action: string;
};

type WaitingCall = {
  action: string;
  payload: OcppPayload;
  resolve: (payload: OcppPayload) => void;
  reject: (error: Error) => void;
};

function errorText([, , code, description]: CallErrorFrame): string {
  return description ? `${code}: ${description}` : code;
}

export class OcppClient {
  private readonly log: ReturnType<typeof logger.child>;
  private readonly logTraffic = (process.env.LOG_OCPP_TRAFFIC ?? '').toLowerCase() === 'true';
  private ws: WebSocket | null = null;
  /** At most one, see sendCall(). */
  private readonly pending = new Map<string, PendingRequest>();
  private transferFiles = false;
  /** Unavailable until the new firmware is installed. */
  private readonly heldConnectors = new Set<number>();
  /** Requests of the CSMS that are not answered yet. */
  private isAnswering = false;
  private readonly openRequests = new Set<string>();
  private readonly waitingCalls: WaitingCall[] = [];

  /** When set, a start waits for plugIn() for up to ConnectionTimeOut seconds. */
  public requirePlugIn = false;
  /** The cable belongs to the charger, so there is nothing to lock or unlock. */
  public fixedCable = false;
  public auth: AuthOptions | null = null;
  public tls: TlsOptions = {};
  private hbTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private alignedTimer: NodeJS.Timeout | null = null;
  private profileTimer: NodeJS.Timeout | null = null;
  private readonly profiles = new ChargingProfiles();
  private heartbeatPeriod = 30_000;
  private meterPeriod = 5_000;
  public reconnectInterval = 2_000;
  private readonly reconnectMaxInterval = 30_000;
  private readonly reconnectJitterRatio = 0.2;
  private reconnectAttempts = 0;
  private isReconnecting = false;
  private msgCounter = 1;
  private shouldReconnect = true;
  private isShuttingDown = false;

  private readonly connectors = new Map<number, Connector>();

  private connected = false;
  private bootStatus: string | null = null;
  /** False during a power loss or reboot, when nothing can start. */
  private powered = true;
  private transactionQueue: TransactionMessage[] = [];
  private nextSequence = 1;
  private flushing = false;
  private delivery: Promise<void> = Promise.resolve();
  private retryTimer: NodeJS.Timeout | null = null;
  /** Transactions started offline get a negative id until the CSMS assigns one; null if it never did. */
  private readonly assignedTransactionIds = new Map<number, number>();
  private nextLocalTransactionId = -1;
  /** What the CSMS last said about each idTag, for starting without a connection. */
  private readonly authorizationCache = new Map<string, { accepted: boolean; expiry: number }>();
  private readonly parents = new Map<string, string>();
  private readonly localList = new LocalList();
  /** Only with the security extension turned on. */
  private security: Security | null = null;
  private readonly failures = new Map<FailureStep, number>();
  private readonly callOverrides = new Map<string, CallOverride>();
  private readonly statusTimers = new Map<number, NodeJS.Timeout>();
  private readonly lastStatuses = new Map<number, OcppPayload>();
  private readonly pauses = new Set<(elapsed: boolean) => void>();
  private cancelOffline: (() => void) | null = null;
  /** Holds the reservation for connector 0: any connector, as long as one stays free. */
  private readonly anyConnector: Reservable = { id: 0, state: ConnectorState.Available, transactionId: null };
  private clockOffsetMs = 0;
  /** Until the clock is set or moved by hand. */
  private followsCsmsClock = true;
  private clockSetByHand = false;
  /** The clock as it was before the sessions of endingNow(). */
  private realClock: { sessions: number; starting: boolean; offsetMs: number; followsCsms: boolean } | undefined;
  private meterVariation = 0.1;
  private meterAuto = true;

  public readonly messages = new MessageLog();
  private violations: ProtocolViolation[] = [];
  /** Called for every request to the CSMS that was sent, with its response time. */
  public onRequestDone: ((request: { action: string; ms: number; outcome: RequestOutcome }) => void) | null = null;
  /** Called when a connection is started, and when the CSMS accepted the BootNotification. */
  public onConnection: ((step: 'connecting' | 'accepted') => void) | null = null;
  public readonly simulate = new ChargerSimulator(this);
  private bootTimer: NodeJS.Timeout | null = null;
  private stationState: ConnectorState = ConnectorState.Unavailable;
  private stationErrorCode = ChargePointErrorCode.NoError;
  /** Set while a fault affects the whole station; holds the connector states to return to. */
  private statesBeforeStationFault: Map<number, ConnectorState> | null = null;
  private stationInoperative = false;
  /** Null until the CSMS accepted the charger since its last start. */
  private acceptedBoot: string | null = null;
  private reportedStationStatus: ConnectorState | null = null;
  private pendingDiagnostics = 0;
  private lastMessageAt: number | null = null;
  private rebootDelayMs = 2_000;
  private power: PowerModel = { amps: 16, volts: 230, phases: 1, factor: 1, frequency: 50 };
  private powerShared = false;
  private readonly connectorPower = new Map<number, ConnectorPower>();
  /** Temporary limits in amps by connector id; 0 is the station. */
  private readonly derating = new Map<number, number>();
  /** By connector id; 0 is the supply of the whole station. */
  private readonly lostPhases = new Map<number, Set<Phase>>();
  private readonly configuration = new Map<string, { readonly: boolean; value: string }>();
  private chargerPassword = (process.env.ACE_LOGIN_PASSWORD ?? '').trim();
  private readonly firmwareManager: FirmwareManager;

  constructor(
    private readonly chargerId: string,
    private bootOpts: BootOptions,
    private readonly csmsBaseUrl: string,
    connectorCount = 1,
    private readonly brandProfile: BrandProfile | null = null
  ) {
    this.log = logger.child({ ocppid: chargerId });
    for (const item of defaultConfiguration) {
      this.configuration.set(item.key, { readonly: item.readonly, value: item.value });
    }
    this.configuration.set('NumberOfConnectors', { readonly: true, value: String(connectorCount) });
    this.configuration.set('ConnectorPhaseRotationMaxLength', { readonly: true, value: String(connectorCount + 1) });
    if (this.brandProfile?.supportedProfiles?.length) {
      const supported = this.brandProfile.supportedProfiles;
      this.configuration.set('SupportedFeatureProfiles', {
        readonly: true,
        value: IMPLEMENTED_FEATURE_PROFILES.filter(name => supported.includes(name)).join(',')
      });
      this.configuration.set('SupportedProfiles', {
        readonly: true,
        value: this.brandProfile.supportedProfiles.join(',')
      });
    }

    this.firmwareManager = new FirmwareManager({
      schedule: { downloadMs: 500, installMs: 500 },
      onStatus: async status => {
        // runs from a timer: a CSMS error here must not become an unhandled rejection
        await this.firmwareStatusNotification(status as Exclude<FirmwareStatus, 'Idle'>)
          .catch(e => this.log.warn(`FirmwareStatusNotification failed: ${e.message}`));
      },
      onInstalled: version => {
        this.bootOpts = { ...this.bootOpts, firmwareVersion: version };
      },
      onVersionResolve: location => this.resolveFirmwareVersion(location),
      download: async location => {
        if (this.transferFiles) await this.withWarning('Firmware download', download(location));
      },
      onDone: () => this.releaseConnectors(),
      beforeInstall: async () => {
        this.holdConnectors();
        while (this.isCharging()) if (!await this.pause(100)) return false;
        return true;
      },
      reboot: async () => {
        if (this.brandProfile?.firmware?.rebootAfterInstall === false) return;
        await this.reboot(this.rebootDelayMs).catch(e => this.log.warn(`Reboot after firmware failed: ${e.message}`));
      },
      shouldFail: stage => this.takeFailure(stage === 'download' ? 'firmwareDownload' : 'firmwareInstall')
    });
    for (let i = 1; i <= connectorCount; i++) {
      this.connectors.set(i, {
        id: i,
        state: ConnectorState.Available,
        errorCode: ChargePointErrorCode.NoError,
        transactionId: null,
        meterValueWh: Math.floor(Math.random() * 500) + 1000,
        exportedWh: 0,
        reactiveImportedVarh: 0,
        reactiveExportedVarh: 0,
        lastSample: {},
        exportWatts: 0,
        meterTimer: null,
        temperature: NORMAL_TEMPERATURE,
        reservationId: null,
        reservedIdTag: null,
        reservationExpiryAt: null,
        reservationTimer: null
      });
    }
    this.describePhases();
  }

  /** Turns on the security extension of OCPP 1.6. To be called after setting `auth` and `tls`. */
  public enableSecurity(options: SecurityOptions): void {
    for (const { key, readonly, value } of securityConfiguration) this.configuration.set(key, { readonly, value });
    this.security = new Security({
      chargerId: this.chargerId,
      serialNumber: this.bootOpts.chargePointSerialNumber,
      csmsUrl: this.csmsBaseUrl,
      tls: this.tls,
      rebootsAfterFirmware: this.brandProfile?.firmware?.rebootAfterInstall ?? true,
      now: () => this.now(),
      isConnected: () => this.connected,
      password: () => this.auth?.password,
      config: key => this.getConfigurationValue(key) ?? '',
      setConfig: (key, value) => { this.configuration.get(key)!.value = value; },
      call: (action, payload) => this.sendCall(action, payload),
      pause: (ms, onStart) => this.pause(ms, onStart),
      reconnectSoon: () => this.reconnectSoon(),
      reboot: () => this.reboot(this.rebootDelayMs),
      isCharging: () => this.isCharging(),
      firmwareTimings: () => this.firmwareManager.getSchedule(),
      installFirmware: location => {
        this.bootOpts = { ...this.bootOpts, firmwareVersion: this.resolveFirmwareVersion(location) };
      },
      takeFailure: step => this.takeFailure(step),
      trigger: payload => {
        const { status, send } = this.planTrigger(payload);
        return { status, afterwards: () => send?.().catch(() => undefined) };
      },
      holdConnectors: () => this.holdConnectors(),
      releaseConnectors: () => this.releaseConnectors(),
      download: async location => (this.transferFiles ? this.withWarning('Firmware download', download(location)) : undefined),
      upload: async (location, fileName, text) => {
        if (this.transferFiles) await this.withWarning('Log upload', upload(location, fileName, text ?? this.messages.transcript()));
      },
      warn: message => this.log.warn(message),
    }, options);
  }

  /** Really downloads firmware and uploads logs, over HTTP or HTTPS, to every address that the CSMS gives. */
  public enableFileTransfer(): void {
    this.transferFiles = true;
    this.configuration.set('SupportedFileTransferProtocols', { readonly: true, value: REAL_TRANSFER_PROTOCOLS });
  }

  private async withWarning<T>(what: string, work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error: unknown) {
      this.log.warn(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  /** While new firmware waits for the last transaction, nobody can start another one. */
  private holdConnectors(): void {
    if (!this.isCharging()) return;
    for (const c of this.connectors.values()) {
      if (this.isOutOfOrder(c) || c.inoperativeWhenIdle) continue;
      this.applyChangeAvailability({ connectorId: c.id, type: 'Inoperative' });
      this.heldConnectors.add(c.id);
    }
  }

  private releaseConnectors(): void {
    for (const connectorId of [...this.heldConnectors]) this.applyChangeAvailability({ connectorId, type: 'Operative' });
  }

  public getSecurity(): Security {
    if (!this.security) throw new Error('The security extension is off. Turn it on with security: true');
    return this.security;
  }

  public failNext(step: FailureStep, times: number): void {
    this.failures.set(step, times);
  }

  private takeFailure(step: FailureStep): boolean {
    const left = this.failures.get(step) ?? 0;
    if (left > 0) this.failures.set(step, left - 1);
    return left > 0;
  }

  /** After the answer that is about to be sent. */
  private reconnectSoon(): void {
    const ws = this.ws;
    setTimeout(() => { if (this.ws === ws && ws?.readyState === WebSocket.OPEN) ws.close(1000); }, 50);
  }

  private reservable(): Reservable[] {
    return [this.anyConnector, ...this.connectors.values()];
  }

  private clearReservation(connector: Reservable) {
    if (connector.reservationTimer) {
      clearTimeout(connector.reservationTimer);
      connector.reservationTimer = null;
    }
    connector.reservationId = null;
    connector.reservedIdTag = null;
    connector.reservedParent = undefined;
    connector.reservationExpiryAt = null;
  }

  private endReservation(c: Reservable): void {
    this.clearReservation(c);
    if (c === this.anyConnector) void this.showStationReservation();
    if (c.state !== ConnectorState.Reserved || c.transactionId != null) return;
    c.state = this.restingState(c);
    this.stationState = this.deriveStationState();
    void this.safeCall('StatusNotification', this.statusPayload(c.id, c.state));
  }

  /** A reservation of the station claims no connector in particular, until there is only one left. */
  private async showStationReservation(): Promise<void> {
    const free = [...this.connectors.values()].filter(c => !this.isBusy(c) && c.reservationId == null
      && [ConnectorState.Available, ConnectorState.Reserved].includes(c.state));
    const isClaimed = this.anyConnector.reservationId != null && free.length === 1;
    for (const c of free) {
      if (isClaimed === (c.state === ConnectorState.Reserved)) continue;
      c.state = isClaimed ? ConnectorState.Reserved : this.restingState(c);
      this.stationState = this.deriveStationState();
      await this.safeCall('StatusNotification', this.statusPayload(c.id, c.state));
    }
  }

  /** Ends the reservation at its expiry date, or right away when that has passed. */
  private watchReservation(c: Reservable): void {
    if (c.reservationTimer) clearTimeout(c.reservationTimer);
    c.reservationTimer = null;
    if (c.reservationId == null || c.reservationExpiryAt == null) return;
    const remaining = c.reservationExpiryAt - this.now().getTime();
    if (remaining <= 0) this.endReservation(c);
    else c.reservationTimer = setTimeout(() => this.watchReservation(c), Math.min(remaining, MAX_TIMER_MS)).unref();
  }

  /** Whether a reservation lets this card in. 'ask' means that the CSMS has to tell which group the card is in. */
  private reservationAllows(c: Connector, idTag: string): 'yes' | 'no' | 'ask' {
    const own = this.matchesReservation(c, idTag);
    if (own !== 'yes' || c.reservationId != null) return own;
    return this.othersFree(c) ? 'yes' : this.matchesReservation(this.anyConnector, idTag);
  }

  /** Whether another connector than this one can still be used without a reservation. */
  private othersFree(c: Connector): boolean {
    return [...this.connectors.values()].some(other => other !== c && !this.isBusy(other) && other.reservationId == null
      && [ConnectorState.Available, ConnectorState.Preparing].includes(other.state));
  }

  private matchesReservation(c: Reservable, idTag: string): 'yes' | 'no' | 'ask' {
    if (c.reservationId == null || c.reservedIdTag?.toLowerCase() === idTag.toLowerCase()) return 'yes';
    if (c.reservedParent === undefined) return 'no';
    const parent = this.parentOf(idTag);
    if (parent === undefined) return this.connected ? 'ask' : 'no';
    return parent.toLowerCase() === c.reservedParent.toLowerCase() ? 'yes' : 'no';
  }

  private parentOf(idTag: string): string | undefined {
    return (this.isLocalListEnabled() ? this.localList.parentOf(idTag) : undefined) ?? this.parents.get(idTag.toLowerCase());
  }

  private isCharging(): boolean {
    return [...this.connectors.values()].some(c => c.transactionId != null);
  }

  /* ===========================
   * Public getters & controls
   * =========================== */
  private connectPromise: Promise<void> | null = null;
  private resolveConnectPromise: (() => void) | null = null;
  private rejectConnectPromise: ((error: Error) => void) | null = null;

  public isConnected() { return this.connected; }
  private isBootRefused() { return this.bootStatus != null && this.bootStatus !== 'Accepted'; }
  /**
   * The station as a whole: Unavailable when offline or out of order, Faulted on a station fault,
   * otherwise the state of the charging connector or else the first one.
   */
  public getState() { return this.stationState; }
  /** What is reported for connector 0. */
  public getStationStatus(): ConnectorState {
    if (this.statesBeforeStationFault) return ConnectorState.Faulted;
    const occupied = [...this.connectors.values()].some(c => this.isBusy(c));
    return this.stationInoperative && !occupied ? ConnectorState.Unavailable : ConnectorState.Available;
  }
  public getStateAll() {
    return [...this.connectors.values()].map(c => ({
      id: c.id,
      state: c.state,
      errorCode: c.errorCode,
      transactionId: c.transactionId,
      // Negative while the car feeds energy back
      watts: Math.round(this.activePower(c).watts - this.exportedPower(c).watts),
      amps: Math.round((this.activePower(c).amps - this.exportedPower(c).amps) * 100) / 100,
      soc: this.getSoC(c.id)
    }));
  }
  public getTransactionId(connectorId?: number) {
    if (connectorId) return this.connectors.get(connectorId)?.transactionId ?? null;
    for (const c of this.connectors.values()) if (c.transactionId != null) return c.transactionId;
    return null;
  }
  /** What the station can deliver or, given a connectorId, what that connector may use right now. Amps are per phase. */
  public getPower(connectorId = 0) {
    const { volts } = this.power;
    if (connectorId === 0) {
      const phases = this.installedPhases().filter(phase => !this.isPhaseLost(phase)).length;
      const limit = this.stationLimit();
      const amps = Math.min(this.stationAmps(), this.toAmps(limit, phases));
      const watts = Math.min(amps * volts * phases, limit?.unit === 'W' ? limit.limit : Infinity);
      return { amps, volts, phases: this.power.phases, watts };
    }
    const c = this.requireConnector(connectorId);
    const limits = [this.stationLimit(), this.connectorLimit(c)];
    const phases = this.allowedPhases(c).length;
    const amps = this.divideAmps(c).get(connectorId) ?? 0;
    // A limit in watts counts for all phases together, also when the car uses only one of them
    const watts = Math.min(amps * volts * phases, ...limits.map(limit => (limit?.unit === 'W' ? limit.limit : Infinity)));
    return { amps, volts, phases: this.installedPhases(connectorId).length as 1 | 3, watts };
  }

  public configurePower({ amps, volts, phases, factor = this.power.factor, frequency = this.power.frequency, shared, connectors = {} }: PowerOptions): void {
    this.setPower(amps, volts, phases);
    if (!(factor > 0 && factor <= 1)) throw new RangeError('power.factor must be above 0 and at most 1');
    if (!(frequency > 0 && Number.isFinite(frequency))) throw new RangeError('power.frequency must be greater than 0');
    this.power.factor = factor;
    this.power.frequency = frequency;
    if (shared !== undefined) this.powerShared = shared;
    for (const [id, power] of Object.entries(connectors)) this.setConnectorPower(Number(id), power);
  }

  /** Replaces the limits of one connector; an empty object removes them. */
  public setConnectorPower(connectorId: number, power: ConnectorPower): void {
    this.requireConnector(connectorId);
    if (power.amps !== undefined && !(power.amps > 0)) throw new RangeError('amps must be greater than 0');
    this.connectorPower.set(connectorId, { ...power });
    this.describePhases();
  }

  /** Limits a connector, or the station with 0, until called again without amps. */
  public setDerating(connectorId: number, amps?: number): void {
    if (amps === undefined) this.derating.delete(connectorId);
    else this.derating.set(connectorId, amps);
  }

  private describePhases(): void {
    const value = [...this.connectors.keys()].map(id => `${id}.${this.installedPhases(id).length === 3 ? 'RST' : 'NotApplicable'}`).join(',');
    this.configuration.set('ConnectorPhaseRotation', { readonly: false, value });
  }

  /** Amps and volts are per phase, so 16 A at 230 V on 3 phases is 11 kW. */
  public setPower(amps?: number, volts?: number, phases?: 1 | 3) {
    if (phases === 1 || phases === 3) {
      this.power.phases = phases;
      this.describePhases();
    }
    if (typeof amps === 'number' && amps > 0) this.power.amps = amps;
    if (typeof volts === 'number' && volts > 0) this.power.volts = volts;
  }
  public getHeartbeatPeriodMs() { return this.heartbeatPeriod; }
  public getLastMessageAt() { return this.lastMessageAt; }
  public getFirmwareVersion() { return this.bootOpts.firmwareVersion; }
  public isActionAllowed(action: string) { return isActionAllowed(this.brandProfile, action); }
  public isConfigKeyAllowed(key: string) { return isConfigKeyAllowed(this.brandProfile, key); }
  public setChargerPassword(password: string | undefined) {
    this.chargerPassword = typeof password === 'string' ? password : '';
  }

  public getConfigurationValue(key: string): string | undefined {
    return this.configuration.get(key)?.value;
  }

  /* ===========================
   * Test control
   * =========================== */
  /** Overrides how a CSMS request is answered, also for unsupported actions. Returns a function that undoes it. */
  public onCall(action: string, override: CallOverride): () => void {
    this.callOverrides.set(action, override);
    return () => {
      if (this.callOverrides.get(action) === override) this.callOverrides.delete(action);
    };
  }

  /** Sends text as is, e.g. malformed JSON. It does not show up in the message log; the reply does. */
  public sendRaw(text: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('WS not open – cannot send raw text');
    this.ws.send(text);
  }

  public async waitForStatus(status: `${ConnectorState}`, connectorId = 1, options: WaitOptions = {}): Promise<void> {
    const timeout = options.timeout ?? 5_000;
    const current = () => this.connectors.get(connectorId)?.state;
    await waitUntil(
      () => (current() === status ? true : undefined),
      timeout,
      () => `Timed out after ${timeout}ms waiting for connector ${connectorId} to become ${status}, it is ${current() ?? 'unknown'}. ${this.messages.describe()}`,
    );
  }

  /** Cuts the connection without a close handshake. Resolves when back online after `forMs`. */
  public dropConnection(forMs = 0): Promise<void> {
    this.goOffline();
    return this.returnOnline(forMs);
  }

  /** Like dropConnection(), but transactions end too, with reason PowerLoss: before it goes down with backup power, otherwise reported afterwards. */
  public async losePower(forMs = 0, backupPower = false): Promise<void> {
    if (backupPower) {
      for (const c of this.connectors.values()) if (c.transactionId != null) await this.doStopConnector(c, 'PowerLoss');
    }
    const states = this.connectorStates();
    this.powered = false;
    this.acceptedBoot = null;
    this.security?.restarting(null);
    this.goOffline();
    this.cutOffTransactions('PowerLoss', states);
    return this.returnOnline(forMs);
  }

  /** Restarts by itself: transactions are stopped first. Resolves when back online after `forMs`. */
  public async reboot(forMs = 0): Promise<void> {
    await this.performReboot('Soft', 'Reboot', forMs);
    if (this.shouldReconnect) await this.connect();
  }

  private goOffline(): void {
    this.cancelOffline?.();
    this.shouldReconnect = false;
    this.connected = false;
    this.bootStatus = null;
    this.stationState = ConnectorState.Unavailable;
    this.stopConnectionTimers();
    this.rejectAllPendingRequests('Connection lost');
    this.settleConnect(new Error('Connection lost'));

    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      ws.terminate();
    }
  }

  private returnOnline(afterMs: number): Promise<void> {
    const result = (async () => {
      let cancelled = false;
      const waiting = this.pause(afterMs, cancel => {
        this.cancelOffline = () => { cancelled = true; cancel(); };
      });
      await waiting;
      if (cancelled || this.isShuttingDown) return;
      this.cancelOffline = null;
      await this.reconnectWs();
    })();
    result.catch(() => undefined); // callers may choose not to await
    return result;
  }

  /** Resolves to false when cut short by shutdown(). */
  public pause(ms: number, onStart?: (cancel: () => void) => void): Promise<boolean> {
    return new Promise(resolve => {
      const finish = (elapsed: boolean) => {
        clearTimeout(timer);
        this.pauses.delete(finish);
        resolve(elapsed);
      };
      const timer = setTimeout(() => finish(true), ms);
      this.pauses.add(finish);
      onStart?.(() => finish(false));
    });
  }

  /* ===========================
   * Meter & clock
   * =========================== */
  public configureMeter(options: MeterOptions): void {
    if (options.startWh !== undefined) {
      for (const id of this.connectors.keys()) this.setMeterValue(options.startWh, id);
    }
    if (options.variation !== undefined) {
      if (!(options.variation >= 0 && options.variation <= 1)) throw new RangeError('meter.variation must be between 0 and 1');
      this.meterVariation = options.variation;
    }
    if (options.auto !== undefined) this.meterAuto = options.auto;
    if (options.interval !== undefined) {
      if (!(options.interval > 0 && Number.isFinite(options.interval))) throw new RangeError('meter.interval must be greater than 0');
      this.configuration.get('MeterValueSampleInterval')!.value = String(options.interval);
      this.applyConfiguration('MeterValueSampleInterval', String(options.interval));
    }
    if (options.measurands) {
      const value = options.measurands.join(',');
      if (!this.areMeasurandsSupported(value)) throw new RangeError(`Unsupported measurand in: ${value}`);
      this.configuration.set('MeterValuesSampledData', { readonly: false, value });
    }
  }

  public getMeterValue(connectorId = 1): number {
    return Math.round(this.requireConnector(connectorId).meterValueWh);
  }

  public setMeterValue(wh: number, connectorId = 1): void {
    if (!Number.isFinite(wh) || wh < 0) throw new RangeError('Meter value must be a number of Wh >= 0');
    this.requireConnector(connectorId).meterValueWh = wh;
  }

  /** Sets the state of charge, of the plugged-in car if there is one. */
  public setSoC(percent: number, connectorId = 1): void {
    if (!(percent >= 0 && percent <= 100)) throw new RangeError('SoC must be between 0 and 100');
    const c = this.requireConnector(connectorId);
    if (c.ev) c.ev.soc = percent;
    else c.soc = percent;
  }

  /** In percent, with one decimal. Undefined when no car is plugged in and none was set. */
  public getSoC(connectorId = 1): number | undefined {
    const c = this.requireConnector(connectorId);
    const soc = c.ev?.soc ?? c.soc;
    return soc === undefined ? undefined : Math.round(soc * 10) / 10;
  }

  public getTemperature(connectorId = 1): number {
    return this.requireConnector(connectorId).temperature;
  }

  public setTemperature(celsius: number, connectorId = 1): void {
    if (!Number.isFinite(celsius)) throw new RangeError('Temperature must be a number');
    this.requireConnector(connectorId).temperature = celsius;
  }

  /** Use connector 0 for the supply of the whole station. */
  public losePhase(phase: Phase, connectorId: number): void {
    if (!this.installedPhases(connectorId).includes(phase)) throw new RangeError(`There is no phase ${phase} here`);
    const lost = this.lostPhases.get(connectorId) ?? new Set();
    this.lostPhases.set(connectorId, lost.add(phase));
  }

  public restorePhases(connectorId: number): void {
    this.lostPhases.delete(connectorId);
  }

  private isPhaseLost(phase: Phase, connectorId = 0): boolean {
    return [0, connectorId].some(id => this.lostPhases.get(id)?.has(phase));
  }

  /** Connects a car. Without one, the connector always draws the full power of the charger. */
  public async plugIn(options: EvOptions = {}, connectorId = 1): Promise<void> {
    const c = this.requireConnector(connectorId);
    if (c.ev) throw new Error('ev_already_connected');
    c.ev = new Ev(options);
    if (c.state === ConnectorState.Available || (c.state === ConnectorState.Finishing && c.cableLocked)) {
      await this.setConnectorStatus(connectorId, ConnectorState.Preparing);
    } else if (c.state === ConnectorState.SuspendedEV && c.transactionId != null) {
      await this.setConnectorStatus(connectorId, ConnectorState.Charging); // back after an EV-side disconnect
    }
    c.endCarWait?.(true);
  }

  /** Disconnects the car. During a transaction this is an EV-side disconnect. */
  public async unplug(connectorId = 1): Promise<void> {
    const c = this.requireConnector(connectorId);
    c.ev = undefined;
    if (c.transactionId != null) {
      if (this.getConfigurationValue('StopTransactionOnEVSideDisconnect') === 'false') {
        await this.setConnectorStatus(connectorId, ConnectorState.SuspendedEV, 'EV side disconnected');
        return;
      }
      c.cableLocked = !this.fixedCable && this.getConfigurationValue('UnlockConnectorOnEVSideDisconnect') === 'false';
      await this.stopTransaction(connectorId, 'EVDisconnected');
      return;
    }
    if (c.state === ConnectorState.Preparing || c.state === ConnectorState.Finishing) {
      await this.setConnectorStatus(connectorId, this.restingState(c));
    }
  }

  private async releaseCable(c: Connector): Promise<void> {
    c.cableLocked = false;
    if (c.state === ConnectorState.Finishing && c.transactionId == null && this.restingState(c) !== c.state) await this.setConnectorStatus(c.id, this.restingState(c));
  }

  /** The charger's own clock, used for all transaction and meter timestamps. */
  public now(): Date {
    return new Date(Date.now() + this.clockOffsetMs);
  }

  public setClock(date: Date): void {
    if (Number.isNaN(date.getTime())) throw new RangeError('Invalid date');
    this.followsCsmsClock = false;
    this.clockSetByHand = true;
    this.moveClock(date);
  }

  /** Takes over the time that the CSMS gives in a BootNotification or Heartbeat. */
  private syncClock(currentTime: unknown): void {
    const time = typeof currentTime === 'string' ? Date.parse(currentTime) : NaN;
    if (!this.followsCsmsClock || Number.isNaN(time)) return;
    if (Math.abs(time - this.now().getTime()) >= 1_000) this.moveClock(new Date(time)); // less is just the network
  }

  /**
   * Runs a session of `minutes` that uses fastForward() with the clock set back, so that it ends now: a CSMS may refuse
   * a StopTransaction from the future. Leaves a clock alone that was set by hand, or that a running transaction uses.
   */
  public async endingNow<T>(minutes: number, session: () => Promise<T>): Promise<T> {
    const inUse = [...this.connectors.values()].some(c => c.transactionId != null);
    if (!(minutes > 0 && Number.isFinite(minutes)) || this.clockSetByHand || inUse) return session();

    const real = this.realClock ??= { sessions: 0, starting: true, offsetMs: this.clockOffsetMs, followsCsms: this.followsCsmsClock };
    if (!real.starting) return session();
    real.sessions += 1;
    this.followsCsmsClock = false;
    this.clockOffsetMs -= minutes * 60_000;
    await Promise.resolve(); // sessions that are started together all move the clock before the first message
    real.starting = false;
    try {
      return await session();
    } finally {
      real.sessions -= 1;
      if (real.sessions === 0) {
        this.realClock = undefined;
        if (!this.clockSetByHand) {
          this.followsCsmsClock = real.followsCsms;
          this.changeClock(real.offsetMs);
        }
      }
    }
  }

  private moveClock(date: Date): void {
    this.changeClock(date.getTime() - Date.now());
    this.security?.record('SettingSystemTime');
  }

  private changeClock(offsetMs: number): void {
    this.clockOffsetMs = offsetMs;
    if (this.alignedTimer) this.scheduleAlignedValues();
    for (const c of this.reservable()) this.watchReservation(c);
    void this.applyChargingLimits();
  }

  /**
   * Charges for `minutes` without waiting: moves the charger's clock and meters forward and
   * sends MeterValues for every interval. The energy is exact, without random variation.
   * Applies to all transactions, unless a connectorId is given.
   */
  public async fastForward(minutes: number, options: { connectorId?: number; intervalMinutes?: number } = {}): Promise<void> {
    const { connectorId, intervalMinutes = 15 } = options;
    if (!(minutes > 0 && Number.isFinite(minutes)) || !(intervalMinutes > 0)) {
      throw new RangeError('minutes and intervalMinutes must be greater than 0');
    }
    const selected = connectorId === undefined ? [...this.connectors.values()] : [this.requireConnector(connectorId)];
    const running = () => selected.filter(c => c.transactionId != null);
    if (running().length === 0) throw new Error('transaction_not_found');

    this.followsCsmsClock = false;
    for (const c of running()) this.stopMeterLoop(c);
    this.stopAlignedValues();
    let alignedAt = this.nextAlignedTime();
    try {
      for (let left = minutes; left > 0 && running().length > 0; left -= intervalMinutes) {
        let hours = Math.min(left, intervalMinutes) / 60;
        while (hours > 1e-9) {
          const untilAligned = (alignedAt - this.now().getTime()) / 3_600_000;
          const untilLimit = (this.nextLimitChange() - this.now().getTime()) / 3_600_000;
          const charged = this.deliverEnergy(running(), Math.min(hours, Math.max(0, untilAligned), untilLimit));
          this.clockOffsetMs += charged * 3_600_000;
          hours -= charged;
          await this.applyChargingLimits();
          for (const c of running()) await this.suspendIfFull(c); // reported at the moment the car became full
          while (this.now().getTime() + 1 >= alignedAt) { // the clock has whole milliseconds
            await this.sendAlignedValues(alignedAt);
            alignedAt = this.nextAlignedTime(alignedAt);
          }
        }
        for (const c of running()) await this.sendPeriodicMeterValues(c);
      }
    } finally {
      for (const c of this.reservable()) this.watchReservation(c);
      if (this.powered && !this.isShuttingDown) {
        for (const c of running()) this.startMeterLoop(c);
        this.scheduleAlignedValues();
      }
    }
  }

  private requireConnector(connectorId: number): Connector {
    const c = this.connectors.get(connectorId);
    if (!c) throw new Error('connector_not_found');
    return c;
  }

  private installedPhases(connectorId = 0): Phase[] {
    const phases = Math.min(this.power.phases, this.connectorPower.get(connectorId)?.phases ?? 3);
    return PHASES.slice(0, phases);
  }

  private stationAmps(): number {
    return Math.min(this.power.amps, this.derating.get(0) ?? Infinity);
  }

  /** The phases a car on this connector can use now. */
  private usablePhases(c: Connector): Phase[] {
    return this.allowedPhases(c).filter(phase => PHASES.indexOf(phase) < (c.ev?.phases ?? 3));
  }

  /** The phases this connector can offer now, regardless of the car. */
  private allowedPhases(c: Connector): Phase[] {
    const allowed = Math.min(this.stationLimit()?.phases ?? 3, this.connectorLimit(c)?.phases ?? 3);
    return this.installedPhases(c.id).slice(0, allowed).filter(phase => !this.isPhaseLost(phase, c.id));
  }

  /* ===========================
   * Smart charging
   * =========================== */
  private stationLimit(at = this.now().getTime()): ChargingLimit | undefined {
    return this.profiles.stationLimit(at).limit;
  }

  private connectorLimit(c: Connector, at = this.now().getTime()): ChargingLimit | undefined {
    return this.profiles.connectorLimit(c.id, at, c.startedAt).limit;
  }

  /** Amps per phase; Infinity without a limit. */
  private toAmps(limit: ChargingLimit | undefined, phases: number): number {
    if (!limit) return Infinity;
    return limit.unit === 'A' ? limit.limit : limit.limit / (this.power.volts * this.power.factor * Math.max(1, phases));
  }

  private nextLimitChange(): number {
    const at = this.now().getTime();
    return Math.min(
      this.profiles.stationLimit(at).changesAt,
      ...[...this.connectors.values()]
        .filter(c => c.transactionId != null)
        .map(c => this.profiles.connectorLimit(c.id, at, c.startedAt).changesAt),
    );
  }

  private isPausedByProfile(c: Connector): boolean {
    return this.stationLimit()?.limit === 0 || this.connectorLimit(c)?.limit === 0;
  }

  /** Suspends or resumes transactions when a limit becomes zero or no longer is, now and at the next change. */
  private async applyChargingLimits(): Promise<void> {
    this.scheduleLimitChange();
    for (const c of this.connectors.values()) {
      if (c.transactionId == null) continue;
      const paused = this.isPausedByProfile(c);
      if (paused && c.state === ConnectorState.Charging) {
        const reported = this.setConnectorStatus(c.id, ConnectorState.SuspendedEVSE);
        c.pausedByProfile = true;
        await reported;
      } else if (!paused && c.pausedByProfile && c.state === ConnectorState.SuspendedEVSE) {
        await this.setConnectorStatus(c.id, ConnectorState.Charging);
        await this.suspendIfFull(c);
      }
    }
  }

  private scheduleLimitChange(): void {
    this.stopLimitTimer();
    if (this.isShuttingDown || !this.powered || ![...this.connectors.values()].some(c => c.transactionId != null)) return;
    const at = this.nextLimitChange();
    if (at === Infinity) return;
    const delay = Math.min(Math.max(1, at - this.now().getTime()), 86_400_000); // setTimeout cannot wait for weeks
    this.profileTimer = setTimeout(() => { void this.applyChargingLimits(); }, delay);
  }

  private stopLimitTimer(): void {
    if (this.profileTimer) { clearTimeout(this.profileTimer); this.profileTimer = null; }
  }

  /** The profiles set by the CSMS that are still installed. */
  public getChargingProfiles(): InstalledChargingProfile[] {
    return this.profiles.list();
  }

  private isAcceptableProfile(profile: ChargingProfile): boolean {
    return isValidProfile(profile)
      && profile.stackLevel <= this.configuredNumber('ChargeProfileMaxStackLevel', 0)
      && profile.chargingSchedule.chargingSchedulePeriod.length <= this.configuredNumber('ChargingScheduleMaxPeriods', 1);
  }

  private installProfile(connectorId: number, profile: ChargingProfile): boolean {
    return this.profiles.install(
      connectorId, profile, this.now().getTime(), this.configuredNumber('MaxChargingProfilesInstalled', 1));
  }

  public applySetChargingProfile(payload: { connectorId: number; csChargingProfiles: ChargingProfile }) {
    const { connectorId, csChargingProfiles: profile } = payload;
    const rejected = { status: 'Rejected' as const };
    const c = this.connectors.get(connectorId);
    if (connectorId !== 0 && !c) return rejected;
    if (profile.chargingProfilePurpose === 'ChargePointMaxProfile' && connectorId !== 0) return rejected;
    if (profile.chargingProfilePurpose === 'TxProfile') {
      if (c?.transactionId == null) return rejected;
      if (profile.transactionId !== undefined && profile.transactionId !== c.transactionId) return rejected;
    }
    if (!this.isAcceptableProfile(profile) || !this.installProfile(connectorId, profile)) return rejected;
    setImmediate(() => { void this.applyChargingLimits(); }); // answer first
    return { status: 'Accepted' as const };
  }

  public applyClearChargingProfile(payload: ChargingProfileFilter) {
    if (!this.profiles.clear(payload)) return { status: 'Unknown' as const };
    setImmediate(() => { void this.applyChargingLimits(); });
    return { status: 'Accepted' as const };
  }

  /** What the profiles and the hardware allow in the coming `duration` seconds, not counting the other connectors. */
  public applyGetCompositeSchedule(payload: { connectorId: number; duration: number; chargingRateUnit?: ChargingRateUnit }) {
    const { connectorId, duration, chargingRateUnit = 'A' } = payload;
    const c = this.connectors.get(connectorId);
    if (connectorId !== 0 && !c) return { status: 'Rejected' as const };

    const start = Math.floor(this.now().getTime() / 1000) * 1000;
    const startedAt = Math.min(c?.startedAt ?? start, start);
    const hardwareAmps = Math.min(
      this.stationAmps(), this.connectorPower.get(connectorId)?.amps ?? Infinity, this.derating.get(connectorId) ?? Infinity);
    const periods: ChargingSchedulePeriod[] = [];
    let end = start + duration * 1000;
    for (let at = start; at < end || at === start;) {
      const station = this.profiles.stationLimit(at);
      const connector = c ? this.profiles.connectorLimit(c.id, at, startedAt) : { changesAt: Infinity };
      const numberPhases = Math.min(
        this.installedPhases(connectorId).length, station.limit?.phases ?? 3, connector.limit?.phases ?? 3);
      const amps = Math.min(
        hardwareAmps, this.toAmps(station.limit, numberPhases), this.toAmps(connector.limit, numberPhases));
      const limit = Math.round((chargingRateUnit === 'A' ? amps : amps * this.power.volts * this.power.factor * numberPhases) * 10) / 10;
      const last = periods.at(-1);
      if (last?.limit !== limit || last.numberPhases !== numberPhases) {
        if (periods.length === MAX_COMPOSITE_PERIODS) {
          end = at;
          break;
        }
        const startPeriod = Math.round((at - start) / 1000);
        if (last?.startPeriod === startPeriod) periods.pop(); // changed within the same second
        periods.push({ startPeriod, limit, numberPhases });
      }
      at = Math.min(station.changesAt, connector.changesAt);
    }

    const scheduleStart = new Date(start).toISOString();
    return {
      status: 'Accepted' as const,
      connectorId,
      scheduleStart,
      chargingSchedule: {
        duration: Math.round((end - start) / 1000),
        chargingRateUnit,
        chargingSchedulePeriod: periods,
      },
    };
  }

  /**
   * Amps per phase for every charging connector: limited by the station, the connector and the car.
   * When shared, or with a maximum for the station set by the CSMS, everyone gets an equal part and what a car does not need goes to the others.
   * `offerTo` is counted as charging and without the limit of its car. With `exporting`, cars that feed back get their part too.
   */
  private divideAmps(offerTo?: Connector, exporting = false): Map<number, number> {
    const feedsBack = (c: Connector) => exporting && c.exportWatts > 0 && !c.ev?.isEmpty;
    const takers = [...this.connectors.values()]
      .filter(c => c === offerTo || (c.state === ConnectorState.Charging && (c.exportWatts === 0 || feedsBack(c))))
      .map(c => {
        const phases = this.usablePhases(c);
        const connectorLimit = Math.min(
          this.stationAmps(), this.connectorPower.get(c.id)?.amps ?? Infinity, this.derating.get(c.id) ?? Infinity,
          this.toAmps(this.connectorLimit(c), phases.length));
        const carWatts = feedsBack(c) ? c.exportWatts : c.ev?.acceptedWatts ?? Infinity;
        const carLimit = c === offerTo ? Infinity : carWatts / (this.power.volts * phases.length * this.power.factor);
        return { id: c.id, phases, limit: Math.min(connectorLimit, carLimit), amps: 0 };
      })
      .filter(taker => taker.phases.length > 0);

    const station = this.stationLimit();
    if (!this.powerShared && !station) return new Map(takers.map(({ id, limit }) => [id, limit]));

    const freeAmps = Math.min(
      this.powerShared ? this.stationAmps() : Infinity, station?.unit === 'A' ? station.limit : Infinity);
    const free = new Map<Phase, number>(PHASES.map(phase => [phase, freeAmps]));
    let freeWatts = station?.unit === 'W' ? station.limit : Infinity;
    let open = takers.filter(taker => taker.limit > 0);
    while (open.length > 0) {
      const users = (phase: Phase) => open.filter(taker => taker.phases.includes(phase)).length;
      const wattsPerAmp = this.power.volts * this.power.factor * open.reduce((sum, taker) => sum + taker.phases.length, 0);
      const step = Math.min(
        freeWatts / wattsPerAmp,
        ...open.map(taker => taker.limit - taker.amps),
        ...PHASES.filter(phase => users(phase) > 0).map(phase => free.get(phase)! / users(phase)),
      );
      for (const phase of PHASES) free.set(phase, free.get(phase)! - step * users(phase));
      for (const taker of open) taker.amps += step;
      freeWatts -= step * wattsPerAmp;
      open = open.filter(taker =>
        freeWatts > 1e-6 && taker.limit - taker.amps > 1e-9 && taker.phases.every(phase => free.get(phase)! > 1e-9));
    }
    return new Map(takers.map(({ id, amps }) => [id, amps]));
  }

  /** What actually flows. Amps are per phase. */
  private activePower(c: Connector): { amps: number; watts: number; phases: Phase[] } {
    const phases = this.usablePhases(c);
    const amps = c.state === ConnectorState.Charging ? this.divideAmps().get(c.id) ?? 0 : 0;
    if (amps === 0) return { amps: 0, watts: 0, phases: [] };
    return { amps, watts: amps * this.power.volts * phases.length * this.power.factor, phases };
  }

  /** What the car feeds back: as much as was asked, within the limits that also apply to charging. */
  private exportedPower(c: Connector): { amps: number; watts: number; phases: Phase[] } {
    const phases = this.usablePhases(c);
    const wattsPerAmp = this.power.volts * phases.length * this.power.factor;
    if (c.exportWatts === 0 || c.state !== ConnectorState.Charging || c.ev?.isEmpty || phases.length === 0) {
      return { amps: 0, watts: 0, phases: [] };
    }
    const amps = this.divideAmps(undefined, true).get(c.id) ?? 0;
    return { amps, watts: amps * wattsPerAmp, phases };
  }

  /** Lets the car feed energy back to the grid (V2G), until called with 0. */
  public async setExport(watts: number, connectorId = 1): Promise<void> {
    if (!(watts >= 0 && Number.isFinite(watts))) throw new RangeError('The exported power must be 0 or more');
    const c = this.requireConnector(connectorId);
    c.exportWatts = watts;
    if (watts > 0 && c.state === ConnectorState.SuspendedEV && c.transactionId != null) {
      await this.setConnectorStatus(connectorId, ConnectorState.Charging); // it may have been full
    }
    await this.suspendIfFull(c);
  }

  private energyOf(c: Connector): Energy {
    return { imported: c.meterValueWh, exported: c.exportedWh, reactiveImported: c.reactiveImportedVarh, reactiveExported: c.reactiveExportedVarh };
  }

  private isAtEnergyLimit(c: Connector): boolean {
    return c.energyLimitWh !== undefined && c.meterValueWh >= c.energyLimitWh - 1e-6;
  }

  private takesNoMore(c: Connector): boolean {
    return c.exportWatts === 0 && (c.ev?.isFull === true || this.isAtEnergyLimit(c));
  }

  /** Charges for up to `hours` and returns how long energy flowed: less than asked if a car became full. */
  private deliverEnergy(connectors: Connector[], hours: number, factor = 1): number {
    const charging = connectors.filter(c => c.state === ConnectorState.Charging && !this.takesNoMore(c));
    // Small steps, because the accepted power drops while a battery fills up
    const maxStep = charging.some(c => c.ev) ? 10 / 3600 : hours;
    let left = hours;
    const reactive = Math.sqrt(1 - this.power.factor ** 2) / this.power.factor;
    while (left > 1e-9 && !charging.some(c => this.takesNoMore(c))) {
      const flows = charging.map(c => ({ c, watts: this.activePower(c).watts * factor, exported: this.exportedPower(c).watts * factor }));
      const step = Math.min(left, maxStep, ...flows.flatMap(({ c, watts, exported }) => [
        c.ev && watts > 0 ? c.ev.missingWh / watts : Infinity,
        c.ev && exported > 0 ? c.ev.remainingWh / exported : Infinity,
        c.energyLimitWh !== undefined && watts > 0 ? (c.energyLimitWh - c.meterValueWh) / watts : Infinity,
      ]));
      for (const { c, watts, exported } of flows) {
        c.meterValueWh += watts * step;
        c.exportedWh += exported * step;
        c.reactiveImportedVarh += watts * reactive * step;
        c.reactiveExportedVarh += exported * reactive * step;
        if (watts > 0) c.ev?.add(watts * step);
        if (exported > 0) c.ev?.remove(exported * step);
      }
      left -= step;
    }
    return left > 1e-9 ? hours - left : hours;
  }

  /** The car stops drawing power once it reached its target; the transaction stays open. */
  private async suspendIfFull(c: Connector): Promise<void> {
    if (c.state === ConnectorState.Charging && c.transactionId != null && this.takesNoMore(c)) {
      await this.setConnectorStatus(c.id, this.isAtEnergyLimit(c) ? ConnectorState.SuspendedEVSE : ConnectorState.SuspendedEV);
    }
  }

  private areMeasurandsSupported(csv: string): boolean {
    return this.parseMeasurands(csv).every(m => (SUPPORTED_MEASURANDS as readonly string[]).includes(m));
  }

  private parseMeasurands(csv: string): string[] {
    return csv.split(',').map(m => m.trim()).filter(Boolean);
  }

  private sendsSamples(key: string): boolean {
    return this.configuredNumber('MeterValueSampleInterval', 0) > 0
      && this.parseMeasurands(this.getConfigurationValue(key) ?? '').length > 0;
  }

  /** Remembers a sample for StopTransaction, when the CSMS configured that. */
  private keepSample(c: Connector, key: 'StopTxnSampledData' | 'StopTxnAlignedData', context: string, at = this.now()): void {
    if (!c.stopSamples || this.parseMeasurands(this.getConfigurationValue(key) ?? '').length === 0) return;
    c.stopSamples.push(...this.meterValuesPayload(c, null, context, at, key).meterValue as OcppPayload[]);
    // As the errata advise: thin out what is in between, and keep the begin and the end
    const last = c.stopSamples.length - 1;
    if (last >= MAX_STOP_SAMPLES) c.stopSamples = c.stopSamples.filter((_, i) => i === 0 || i === last || i % 2 === 0);
  }

  private transactionData(c: Connector): OcppPayload {
    this.keepSample(c, 'StopTxnSampledData', 'Transaction.End');
    return c.stopSamples?.length ? { transactionData: c.stopSamples } : {};
  }

  private meterValuesPayload(
    c: Connector, transactionId: number | null, context: string, at = this.now(),
    key = context === 'Sample.Clock' ? 'MeterValuesAlignedData' : 'MeterValuesSampledData',
  ): OcppPayload {
    const active = this.activePower(c);
    const exported = this.exportedPower(c);
    const reactive = Math.sqrt(1 - this.power.factor ** 2) / this.power.factor;
    const energy = this.energyOf(c);
    const last = c.lastSample[context === 'Sample.Clock' ? 'aligned' : 'periodic'] ?? energy;
    const installed = this.installedPhases(c.id);
    const offered = c.state === ConnectorState.SuspendedEVSE
      ? { amps: 0, watts: 0 }
      : this.getPower(c.id);
    const soc = this.getSoC(c.id);
    const round = (value: number) => String(Math.round(value * 100) / 100);
    // Per phase on a three-phase charger, a single value otherwise
    const perPhase = (unit: string, valueOf: (phase: Phase) => number, suffix = ''): OcppPayload[] =>
      installed.map(phase => ({
        value: round(valueOf(phase)),
        location: 'Outlet',
        unit,
        ...(installed.length === 3 ? { phase: `${phase}${suffix}` } : {}),
      }));
    const single = (value: number, unit?: string, location = 'Outlet'): OcppPayload[] =>
      [{ value: round(value), location, ...(unit ? { unit } : {}) }];
    const register = (value: number, unit: string): OcppPayload[] =>
      [{ value: (Math.round(value) / 1000).toFixed(3), location: 'Outlet', unit }];
    const samples: Record<Measurand, OcppPayload[]> = {
      'Energy.Active.Import.Register': register(energy.imported, 'kWh'),
      'Energy.Active.Export.Register': register(energy.exported, 'kWh'),
      'Energy.Reactive.Import.Register': register(energy.reactiveImported, 'kvarh'),
      'Energy.Reactive.Export.Register': register(energy.reactiveExported, 'kvarh'),
      'Energy.Active.Import.Interval': single(energy.imported - last.imported, 'Wh'),
      'Energy.Active.Export.Interval': single(energy.exported - last.exported, 'Wh'),
      'Energy.Reactive.Import.Interval': single(energy.reactiveImported - last.reactiveImported, 'varh'),
      'Energy.Reactive.Export.Interval': single(energy.reactiveExported - last.reactiveExported, 'varh'),
      'Power.Active.Export': single(exported.watts, 'W'),
      'Power.Reactive.Import': single(active.watts * reactive, 'var'),
      'Power.Reactive.Export': single(exported.watts * reactive, 'var'),
      'Power.Factor': single(this.power.factor),
      'Current.Export': perPhase('A', phase => (exported.phases.includes(phase) ? exported.amps : 0)),
      Frequency: single(this.power.frequency), // OCPP 1.6 has no unit for hertz
      RPM: single(c.temperature > 40 ? 3000 : active.watts + exported.watts > 0 ? 1200 : 0, undefined, 'Body'),
      'Power.Active.Import': [{ value: round(active.watts), location: 'Outlet', unit: 'W' }],
      'Power.Offered': [{ value: round(offered.watts), location: 'Outlet', unit: 'W' }],
      'Current.Import': perPhase('A', phase => (active.phases.includes(phase) ? active.amps : 0)),
      'Current.Offered': [{ value: round(offered.amps), location: 'Outlet', unit: 'A' }],
      Voltage: perPhase('V', phase => (this.isPhaseLost(phase, c.id) ? 0 : this.power.volts), '-N'),
      SoC: soc === undefined ? [] : [{ value: String(Math.round(soc)), location: 'EV', unit: 'Percent' }],
      Temperature: [{ value: round(c.temperature), location: 'Body', unit: 'Celsius' }],
    };
    const wanted = this.parseMeasurands(this.getConfigurationValue(key) ?? '') as Measurand[];
    const build = (names: Measurand[]) =>
      names.flatMap(measurand => samples[measurand].map(sample => ({ ...sample, context, measurand })));
    const sampledValue = build(wanted);
    return {
      connectorId: c.id,
      ...(transactionId != null ? { transactionId } : {}),
      meterValue: [{
        timestamp: at.toISOString(),
        // OCPP requires at least one sample
        sampledValue: sampledValue.length > 0 ? sampledValue : build(['Energy.Active.Import.Register']),
      }],
    };
  }

  private async sendPeriodicMeterValues(c: Connector): Promise<void> {
    if (c.transactionId == null) return;
    if (this.configuredNumber('MeterValueSampleInterval', 0) === 0) return;
    this.keepSample(c, 'StopTxnSampledData', 'Sample.Periodic');
    const payload = this.meterValuesPayload(c, c.transactionId, 'Sample.Periodic');
    c.lastSample.periodic = this.energyOf(c);
    if (this.sendsSamples('MeterValuesSampledData')) await this.sendTransactionMessage('MeterValues', payload);
  }

  /** The next multiple of ClockAlignedDataInterval since midnight UTC; Infinity when switched off. */
  private nextAlignedTime(after = this.now().getTime()): number {
    const interval = this.configuredNumber('ClockAlignedDataInterval', 0) * 1000;
    return interval > 0 ? (Math.floor(after / interval) + 1) * interval : Infinity;
  }

  private scheduleAlignedValues(after = this.now().getTime()): void {
    this.stopAlignedValues();
    const at = this.nextAlignedTime(after);
    if (!this.meterAuto || at === Infinity) return;
    this.alignedTimer = setTimeout(() => {
      void this.sendAlignedValues(at);
      this.scheduleAlignedValues(Math.max(at, this.now().getTime())); // a timer can fire just too early
    }, Math.max(1, at - this.now().getTime()));
  }

  private stopAlignedValues(): void {
    if (this.alignedTimer) { clearTimeout(this.alignedTimer); this.alignedTimer = null; }
  }

  /** Unlike the periodic samples, these are sent for connectors without a transaction too. */
  private async sendAlignedValues(at: number): Promise<void> {
    for (const c of this.connectors.values()) {
      if (c.transactionId != null) this.keepSample(c, 'StopTxnAlignedData', 'Sample.Clock', new Date(at));
    }
    const payloads = [...this.connectors.values()].map(c => ({ c, payload: this.meterValuesPayload(c, c.transactionId, 'Sample.Clock', new Date(at)) }));
    for (const c of this.connectors.values()) c.lastSample.aligned = this.energyOf(c);
    if (this.parseMeasurands(this.getConfigurationValue('MeterValuesAlignedData') ?? '').length === 0) return;
    for (const { c, payload } of payloads) {
      if (c.transactionId != null) await this.sendTransactionMessage('MeterValues', payload);
      else if (this.connected) await this.safeCall('MeterValues', payload);
    }
  }

  /* ===========================
   * Transaction messages
   * =========================== */
  /** Messages about transactions that the CSMS did not get yet, oldest first. */
  public getQueuedMessages(): Array<{ action: string; payload: OcppPayload }> {
    return this.transactionQueue.map(({ action, payload }) => ({ action, payload }));
  }

  /** Never rejects. Resolves once delivered, or when the message has to wait for a connection or retry. */
  private async sendTransactionMessage(
    action: string,
    payload: OcppPayload,
    options: Pick<TransactionMessage, 'onSent'> = {},
  ): Promise<void> {
    const message: TransactionMessage = { action, payload, attempts: 0, sequence: this.nextSequence++, ...options };
    if (action === 'MeterValues' && this.connected && this.transactionQueue.length === 0) {
      // Nothing is waiting, so there is no order to keep
      try {
        await this.sendCall(action, payload);
      } catch (e: unknown) {
        if (this.isShuttingDown || (this.connected && this.isGivenUp(message, e))) return;
        this.enqueue(message);
        if (this.connected && !this.flushing && !this.retryTimer) this.retryLater(message);
      }
      return;
    }
    this.enqueue(message);
    if (!this.retryTimer) await this.deliverTransactionMessages();
  }

  private enqueue(message: TransactionMessage): void {
    const queue = this.transactionQueue;
    if (queue.length >= MAX_QUEUED_MESSAGES) {
      // OCPP allows dropping intermediate meter values; the first message may be in flight
      const oldest = queue.findIndex((m, index) => index > 0 && m.action === 'MeterValues');
      if (oldest > 0) queue.splice(oldest, 1);
    }
    const next = queue.findIndex(m => m.sequence > message.sequence);
    queue.splice(next === -1 ? queue.length : next, 0, message);
  }

  private deliverTransactionMessages(): Promise<void> {
    if (!this.flushing) this.delivery = this.flushTransactionQueue();
    return this.delivery;
  }

  /** Counts the failed attempt. */
  private isGivenUp(message: TransactionMessage, error: unknown): boolean {
    message.attempts += 1;
    const reason = error instanceof Error ? error.message : String(error);
    // A CSMS that does not know MeterValues at all will not learn it by asking again
    const isPointless = message.action === 'MeterValues' && / failed: (NotImplemented|NotSupported)\b/.test(reason);
    const isLast = isPointless || message.attempts >= this.configuredNumber('TransactionMessageAttempts', 1);
    this.log.warn(`${message.action} ${isLast ? 'given up' : 'failed'} after attempt ${message.attempts}: ${reason}`);
    return isLast;
  }

  private retryLater(message: TransactionMessage): void {
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.deliverTransactionMessages();
    }, this.configuredNumber('TransactionMessageRetryInterval', 0) * message.attempts * 1000);
  }

  private async flushTransactionQueue(): Promise<void> {
    this.flushing = true;
    try {
      while (this.connected && this.transactionQueue.length > 0) {
        const message = this.transactionQueue[0];
        try {
          const result = await this.sendCall(message.action, this.withAssignedTransactionId(message.payload));
          message.onSent?.(result);
        } catch (e: unknown) {
          if (!this.connected) return; // sent again once back online
          if (!this.isGivenUp(message, e)) return this.retryLater(message);
        }
        if (this.transactionQueue[0] === message) this.transactionQueue.shift();
      }
    } finally {
      this.flushing = false;
    }
  }

  /** The errata prescribe -1 when the CSMS never gave an id. */
  private withAssignedTransactionId(payload: OcppPayload): OcppPayload {
    const id = payload.transactionId;
    if (typeof id !== 'number' || id >= 0) return payload;
    return { ...payload, transactionId: this.assignedTransactionIds.get(id) ?? -1 };
  }

  private configuredNumber(key: string, minimum: number): number {
    const value = Number(this.getConfigurationValue(key));
    return Number.isFinite(value) ? Math.max(minimum, value) : minimum;
  }

  private rememberIdTag(idTag: string, info: OcppPayload | undefined): void {
    if (info?.status === undefined) return;
    if (typeof info.parentIdTag === 'string') this.parents.set(idTag.toLowerCase(), info.parentIdTag);
    const listed = this.isLocalListEnabled() ? this.localList.allows(idTag, this.now()) : undefined;
    if (listed !== undefined) {
      // Only the CSMS may change the list, so it has to know that its list is out of date
      if (info.status !== 'ConcurrentTx' && listed !== (info.status === 'Accepted')) {
        void this.safeCall('StatusNotification', this.statusPayload(0, this.getStationStatus(), ChargePointErrorCode.LocalListConflict));
      }
      return;
    }
    if (this.getConfigurationValue('AuthorizationCacheEnabled') === 'false') return;
    const expiry = typeof info.expiryDate === 'string' ? Date.parse(info.expiryDate) : NaN;
    // ConcurrentTx says something about this moment, not about the card
    if (info.status === 'ConcurrentTx') this.authorizationCache.delete(idTag.toLowerCase());
    else this.authorizationCache.set(idTag.toLowerCase(), { accepted: info.status === 'Accepted', expiry: Number.isNaN(expiry) ? Infinity : expiry });
  }

  private isLocalListEnabled(): boolean {
    return this.getConfigurationValue('LocalAuthListEnabled') !== 'false';
  }

  /** Whether the card may charge as far as the charger itself knows, or undefined. The list of the CSMS comes before the cache. */
  private knowsIdTag(idTag: string): boolean | undefined {
    const listed = this.isLocalListEnabled() ? this.localList.allows(idTag, this.now()) : undefined;
    if (listed !== undefined || this.getConfigurationValue('AuthorizationCacheEnabled') === 'false') return listed;
    const cached = this.authorizationCache.get(idTag.toLowerCase());
    return cached && cached.accepted && cached.expiry > this.now().getTime();
  }

  private canStartOffline(idTag: string): boolean {
    if (!this.powered || this.isShuttingDown || this.isBootRefused()) return false;
    const known = this.knowsIdTag(idTag);
    if (known === false) return false;
    return (known === true && this.getConfigurationValue('LocalAuthorizeOffline') !== 'false')
      || this.getConfigurationValue('AllowOfflineTxForUnknownId') === 'true';
  }

  /* ===========================
   * Lifecycle
   * =========================== */
  // Not async on purpose: callers get connectPromise itself, whose rejection is already
  // handled below, so fire-and-forget callers cannot trigger an unhandled rejection.
  public connect(): Promise<void> {
    if (this.connected) {
      return Promise.resolve();
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    const connectPromise = new Promise<void>((resolve, reject) => {
      this.resolveConnectPromise = resolve;
      this.rejectConnectPromise = reject;
    });

    this.connectPromise = connectPromise;
    this.onConnection?.('connecting');

    // avoid unhandled rejection when consumers do not await .connect()
    connectPromise.catch(err => this.log.warn(`Connect failed: ${err.message}`));

    this.shouldReconnect = true;
    this.isShuttingDown = false;
    this.powered = true;
    this.bootStatus = null;
    this.clearBootTimer();
    if (this.ws) {
      this.ws.removeAllListeners();
      // closing a socket that is still connecting emits 'error', which throws without a listener
      this.ws.on('error', () => undefined);
      this.ws.close();
    }
    const { url: baseUrl, sendsPassword, tls } = this.security?.connection() ?? { url: this.csmsBaseUrl, sendsPassword: true, tls: this.tls };
    const url = `${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(this.bootOpts.chargeBoxSerialNumber)}`;
    this.log.info(`🔗 Connecting to ${url} (${this.chargerId})`);

    const ws = new WebSocket(url, ['ocpp1.6'], {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Protocol': 'ocpp1.6',
        ...(this.auth && sendsPassword ? { Authorization: this.basicAuthHeader(this.auth) } : {})
      },
      ...tls
    });
    this.ws = ws;
    let opened = false;

    ws
      .on('open', () => {
        this.lastMessageAt = Date.now();
        this.log.info('✅ WS open');
        opened = true;
        this.security?.connectionOpened();
        this.isReconnecting = false;
        this.reconnectAttempts = 0;
        this.startPinging();
        // OCPP-J: no BootNotification after losing only the connection, unless its contents changed
        if (this.acceptedBoot === this.bootIdentity()) void this.goOnline(ws, false);
        else void this.boot(ws);
      })
      .on('message', raw => {
        this.lastMessageAt = Date.now();
        this.handleIncoming(raw.toString()).catch(err => {
          this.log.error(`Message handler failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      })
      .on('ping', () => this.ws?.pong())
      .on('close', code => {
        this.lastMessageAt = Date.now();
        this.log.warn(`⚠️ WS closed (${code})`);
        if (this.rejectConnectPromise) {
          this.rejectConnectPromise(new Error(`WebSocket closed (${code})`));
        }
        this.connected = false;
        this.stationState = ConnectorState.Unavailable;
        this.rejectAllPendingRequests(`WebSocket closed (${code})`);

        this.connectPromise = null;
        this.resolveConnectPromise = null;
        this.rejectConnectPromise = null;

        if (this.shouldReconnect && !this.isShuttingDown) {
          this.reconnect();
        }
      })
      .on('error', err => {
        this.lastMessageAt = Date.now();
        this.log.error(`❌ WS error: ${err.message}`);
        if (!opened) this.security?.connectionFailed(err);
        if (this.rejectConnectPromise) {
          this.rejectConnectPromise(new Error(`WebSocket error (${err.message})`));
        }
        this.connected = false;
        this.stationState = ConnectorState.Unavailable;
        this.rejectAllPendingRequests(`WebSocket error (${err.message})`);

        this.connectPromise = null;
        this.resolveConnectPromise = null;
        this.rejectConnectPromise = null;

        if (this.shouldReconnect && !this.isShuttingDown) {
          this.reconnect();
        }
      });

    return connectPromise;
  }

  private basicAuthHeader({ username, password }: AuthOptions): string {
    const user = Buffer.from(`${username ?? this.bootOpts.chargeBoxSerialNumber}:`);
    return `Basic ${Buffer.concat([user, Buffer.from(password)]).toString('base64')}`;
  }

  /** Which charger the CSMS accepted. */
  private bootIdentity(): string {
    return JSON.stringify([this.csmsBaseUrl, this.bootOpts]);
  }

  private async goOnline(ws: WebSocket, booted: boolean): Promise<void> {
    this.bootStatus = 'Accepted';
    this.connected = true;
    this.onConnection?.('accepted');
    this.stationState = this.deriveStationState();
    this.startHeartbeat();
    await this.syncWithCsms(booted);
    void this.security?.deliver();
    if (this.ws === ws) this.settleConnect();
  }

  /** Sends BootNotification; the charger only counts as connected once the CSMS accepts it. */
  private async boot(ws: WebSocket): Promise<void> {
    let failure: string;
    let retryMs = this.heartbeatPeriod;
    this.acceptedBoot = null;

    try {
      const identity = this.bootIdentity();
      const result = await this.sendCall('BootNotification', { ...this.bootOpts });
      if (this.ws !== ws) return;

      const interval = typeof result.interval === 'number' && result.interval > 0 ? result.interval : null;
      this.bootStatus = String(result.status);

      if (this.bootStatus === 'Accepted') {
        this.syncClock(result.currentTime);
        this.acceptedBoot = identity;
        if (interval) {
          this.heartbeatPeriod = interval * 1000;
          this.configuration.get('HeartbeatInterval')!.value = String(interval);
          this.log.info(`💓 Heartbeat negotiated → ${interval}s`);
        }
        return await this.goOnline(ws, true);
      }

      if (interval) retryMs = interval * 1000;
      failure = `BootNotification status ${this.bootStatus}`;
    } catch (e: unknown) {
      failure = e instanceof Error ? e.message : String(e);
    }

    if (this.ws !== ws) return;
    if (this.bootStatus === 'Pending') {
      this.log.warn(`⏳ Boot pending, retrying in ${retryMs}ms`);
    } else {
      this.log.error(`❌ Boot failed: ${failure}`);
      this.settleConnect(new Error(`Boot failed: ${failure}`));
    }

    // OCPP 1.6: a charge point that was not accepted retries after the given interval
    if (ws.readyState === WebSocket.OPEN && this.shouldReconnect) {
      this.bootTimer = setTimeout(() => void this.boot(ws), retryMs);
    }
  }

  /** Tells the CSMS the real connector states and picks up transactions that outlived the connection. */
  private async syncWithCsms(booted: boolean): Promise<void> {
    for (const c of this.connectors.values()) {
      if (c.transactionId != null && !c.meterTimer) this.startMeterLoop(c); // one that kept running keeps its rhythm
    }
    this.scheduleAlignedValues();
    await this.deliverTransactionMessages();
    await this.applyChargingLimits();
    if (booted) this.lastStatuses.clear();
    this.reportedStationStatus = this.getStationStatus();
    for (const id of [0, ...this.connectors.keys()]) await this.reportStatus(id);
  }

  /** Unless the CSMS already knows it. */
  private async reportStatus(id: number): Promise<void> {
    const payload = this.statusPayload(id, this.connectors.get(id)?.state ?? this.getStationStatus());
    const last = this.lastStatuses.get(id);
    const isKnown = last?.status === payload.status && last.errorCode === payload.errorCode;
    if (!isKnown) await this.safeCall('StatusNotification', payload);
  }

  /** Reports connector 0 if its status changed. */
  private async syncStationStatus(): Promise<void> {
    await this.showStationReservation();
    const status = this.getStationStatus();
    if (status === this.reportedStationStatus) return;
    this.reportedStationStatus = status;
    await this.safeCall('StatusNotification', this.statusPayload(0, status));
  }

  private deriveStationState(): ConnectorState {
    const station = this.getStationStatus();
    if (station !== ConnectorState.Available) return station;
    const all = [...this.connectors.values()];
    return (all.find(c => c.transactionId != null) ?? all[0])?.state ?? ConnectorState.Available;
  }

  private settleConnect(error?: Error): void {
    if (error) this.rejectConnectPromise?.(error);
    else this.resolveConnectPromise?.();
    this.resolveConnectPromise = null;
    this.rejectConnectPromise = null;
    this.connectPromise = null;
  }

  public async disconnectWs() {
    this.cancelOffline?.();
    this.cancelOffline = null;
    this.shouldReconnect = false;
    this.connected = false; // not only on 'close', so an immediate reconnect opens a new socket
    this.stationState = ConnectorState.Unavailable;
    this.stopTimers();
    this.rejectAllPendingRequests('Disconnected by control command');
    if (this.rejectConnectPromise) {
      this.rejectConnectPromise(new Error('Disconnected by control command'));
    }

    this.resolveConnectPromise = null;
    this.rejectConnectPromise = null;
    this.connectPromise = null;

    if (this.ws && this.ws.readyState === this.ws.OPEN) this.ws.close(1000);
    if (this.ws && this.ws.readyState === this.ws.CONNECTING) this.ws.terminate();
  }
  public reconnectWs(): Promise<void> {
    this.shouldReconnect = true;
    return this.connect();
  }

  public async shutdown() {
    this.isShuttingDown = true;
    this.shouldReconnect = false;
    this.connected = false;
    for (const finish of [...this.pauses]) finish(false);
    for (const c of this.connectors.values()) c.endCarWait?.(false);
    this.stopTimers();
    this.rejectAllPendingRequests('Client shutting down');

    if (!this.ws) return;

    if (this.rejectConnectPromise) {
      this.rejectConnectPromise(new Error('Client shutting down'));
    }
    this.resolveConnectPromise = null;
    this.rejectConnectPromise = null;
    this.connectPromise = null;

    await new Promise<void>((resolve) => {
      const socket = this.ws;
      if (!socket) {
        resolve();
        return;
      }

      const finish = () => {
        socket.removeAllListeners('close');
        resolve();
      };

      if (socket.readyState === WebSocket.CLOSED) {
        finish();
        return;
      }

      socket.once('close', finish);

      if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
        return;
      }

      if (socket.readyState === WebSocket.OPEN) {
        socket.close(1000);
        setTimeout(() => {
          if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
        }, 2000);
      }
    });
  }

  /* ===========================
   * Helpers
   * =========================== */
  private reconnect(): void {
    if (this.isReconnecting) return;
    this.isReconnecting = true;
    this.stopConnectionTimers();
    const nextAttempt = this.reconnectAttempts + 1;
    const reconnectBaseInterval = Math.max(100, this.reconnectInterval);
    const exponentialDelay = Math.min(
      this.reconnectMaxInterval,
      reconnectBaseInterval * 2 ** Math.max(0, nextAttempt - 1),
    );
    const jitterSpan = exponentialDelay * this.reconnectJitterRatio;
    const delay = Math.max(
      100,
      Math.round(exponentialDelay - jitterSpan + Math.random() * jitterSpan * 2),
    );

    this.reconnectAttempts = nextAttempt;
    this.log.warn(`↻ Reconnect attempt #${nextAttempt} in ${delay}ms`);

    setTimeout(() => {
      this.isReconnecting = false;
      if (!this.shouldReconnect || this.isShuttingDown) return;
      void this.connect();
    }, delay);
  }

  private rejectAllPendingRequests(reason: string) {
    const waiting = this.waitingCalls.splice(0);
    for (const call of [...this.pending.values(), ...waiting]) call.reject(new Error(`${call.action} aborted: ${reason}`));
  }
  /** Tries again up to ResetRetries times, and reports ResetFailure when that did not help. */
  private async reset(type: 'Hard' | 'Soft'): Promise<void> {
    for (let retries = this.configuredNumber('ResetRetries', 0); this.takeFailure('reset'); retries -= 1) {
      if (retries <= 0) return this.setConnectorWarning(0, ChargePointErrorCode.ResetFailure, { info: `${type} reset failed` });
      if (!await this.pause(this.rebootDelayMs)) return;
    }
    if (this.stationErrorCode === ChargePointErrorCode.ResetFailure) this.stationErrorCode = ChargePointErrorCode.NoError;
    await this.performReboot(type);
  }

  private async performReboot(type: 'Hard' | 'Soft' = 'Hard', reason: StopTransactionReason = `${type}Reset`, downMs = this.rebootDelayMs) {
    // Stop loops, end transactions gracefully on Soft
    for (const c of this.connectors.values()) {
      if (type === 'Soft' && c.transactionId != null) {
        await this.doStopConnector(c, reason); // gracefully end
      }
    }

    const statesBeforeReboot = this.connectorStates();

    // Nothing can start anymore. The CSMS hears the real states after the restart
    for (const c of this.connectors.values()) c.state = ConnectorState.Unavailable;

    this.stopTimers();
    this.rejectAllPendingRequests('Charger rebooting');
    this.settleConnect(new Error('Charger rebooting'));
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners(); // it would otherwise reconnect before the restart is over
      ws.on('error', () => undefined);
      if (ws.readyState === WebSocket.OPEN) ws.close(1000);
      else ws.terminate();
    }

    this.connected = false;
    this.powered = false;
    this.acceptedBoot = null;
    this.security?.restarting(`${type} reset`);
    this.cutOffTransactions(reason, statesBeforeReboot);

    // Wait to simulate power cycle / restart
    await this.pause(downMs);
    if (!this.shouldReconnect) return; // disconnected or shut down in the meantime

    // Reconnect (your connect() already sends BootNotification & sets Available)
    void this.reconnectWs();
  }
  private connectorStates(): Map<number, ConnectorState> {
    return new Map([...this.connectors.values()].map(c => [c.id, c.state]));
  }

  /** Ends transactions on the spot, to be reported once we are accepted again, and sets the states after restart. */
  private cutOffTransactions(reason: StopTransactionReason, statesBefore: Map<number, ConnectorState>): void {
    this.stopAlignedValues();
    for (const c of this.connectors.values()) {
      this.stopMeterLoop(c);
      c.endCarWait?.(false);
      if (c.transactionId != null) {
        void this.sendTransactionMessage('StopTransaction', {
          timestamp: this.now().toISOString(),
          transactionId: c.transactionId,
          meterStop: Math.round(c.meterValueWh),
          reason,
          ...(c.idTag ? { idTag: c.idTag } : {}),
          ...(c.stopSamples?.length ? { transactionData: c.stopSamples } : {}),
        });
        this.forgetTransaction(c);
        c.state = this.takeIdleState(c);
        continue;
      }
      const before = statesBefore.get(c.id);
      c.state = before && LASTING_STATES.includes(before) ? before : this.restingState(c);
    }
  }
  public async localReset(type: 'Hard' | 'Soft' = 'Hard') {
    await this.performReboot(type, 'Reboot');
  }
  private publish(event: TrafficEvent): void {
    this.messages.add(event);
    trafficBus.emit('message', event);
  }
  private newId(): string { return (this.msgCounter++).toString(); }
  private rawSend(frame: OcppFrame, label: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error(`WS not open – cannot send ${label}`);
    this.ws.send(JSON.stringify(frame));
    this.log.debug({ frame }, `📤 ${label}`);
    if (this.logTraffic) {
      this.log.info({ frame }, 'OCPP ->');
    }
    const isCall = frame[0] === 2;
    this.publish({
      ts: new Date().toISOString(),
      evseId: this.chargerId,
      dir: 'send',
      msgType: frame[0],
      action: isCall ? String(frame[2]) : undefined,
      msgId: frame[1],
      payload: isCall ? (frame as CallFrame)[3] : frame[0] === 4 ? (frame as CallErrorFrame)[4] : (frame as CallResultFrame)[2],
      ...(frame[0] === 4 ? { error: errorText(frame) } : {}),
    });
  }
  /** OCPP-J allows one request at a time, so this one waits until the earlier ones are answered or timed out. */
  private sendCall(action: string, payload: OcppPayload): Promise<OcppPayload> {
    return new Promise((resolve, reject) => {
      this.waitingCalls.push({ action, payload, resolve, reject });
      this.sendNextCall();
    });
  }
  private sendNextCall(): void {
    while (this.pending.size === 0 && !this.isAnswering) {
      const call = this.waitingCalls.shift();
      if (!call) return;
      const { action, payload } = call;
      const uniqueId = this.newId();
      const timeoutMs = this.configuredNumber('MessageTimeout', 1) * 1000;
      const sentAt = performance.now();
      const finish = (outcome: RequestOutcome) => {
        clearTimeout(timeout);
        this.pending.delete(uniqueId);
        this.onRequestDone?.({ action, ms: performance.now() - sentAt, outcome });
      };
      const timeout = setTimeout(() => {
        finish('timeout');
        call.reject(new Error(`${action} timed out after ${timeoutMs}ms`));
        this.sendNextCall();
      }, Math.min(timeoutMs, MAX_TIMER_MS));

      try {
        this.rawSend([2, uniqueId, action, payload], action);
      } catch (err: unknown) {
        clearTimeout(timeout);
        call.reject(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      this.pending.set(uniqueId, {
        action,
        resolve: (result: OcppPayload) => {
          finish('ok');
          call.resolve(result);
        },
        reject: (error: Error, outcome: RequestOutcome = 'lost') => {
          finish(outcome);
          call.reject(error);
        }
      });
    }
  }
  private sendCallResult(uniqueId: string, payload: OcppPayload, label: string) {
    this.openRequests.delete(uniqueId);
    try {
      const frame: CallResultFrame = [3, uniqueId, payload];
      this.rawSend(frame, label);
    } catch (err: unknown) {
      this.log.warn(`Failed to send CALLRESULT: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  private sendCallError(uniqueId: string, errorCode: string, errorDescription: string, errorDetails: OcppPayload = {}) {
    this.openRequests.delete(uniqueId);
    try {
      const frame: CallErrorFrame = [4, uniqueId, errorCode, errorDescription, errorDetails];
      this.rawSend(frame, `${errorCode}.CALLERROR`);
    } catch (err: unknown) {
      this.log.warn(`Failed to send CALLERROR: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  /** What the CSMS sent that OCPP 1.6 does not allow. The charger still handles it as well as it can. */
  public getProtocolViolations(): ProtocolViolation[] {
    return [...this.violations];
  }

  public clearProtocolViolations(): void {
    this.violations = [];
  }

  private recordViolations(kind: ProtocolViolation['kind'], action: string | undefined, problems: string[], payload: unknown): void {
    for (const problem of problems) {
      if (this.violations.length >= MAX_VIOLATIONS) return;
      this.violations.push({ ts: new Date().toISOString(), kind, action, problem, payload });
    }
  }

  private isValidFrame(raw: unknown): raw is OcppFrame {
    return Array.isArray(raw) && raw.length >= 3 && typeof raw[0] === 'number';
  }
  private statusPayload(connectorId: number, status: ConnectorState, errorCode?: ChargePointErrorCode) {
    const connectorError = connectorId === 0
      ? this.stationErrorCode
      : this.connectors.get(connectorId)?.errorCode ?? 'NoError';
    return { connectorId, errorCode: errorCode ?? connectorError, status, timestamp: this.now().toISOString() };
  }

  /* ===========================
   * Incoming (CSMS → CP)
   * =========================== */
  private async handleIncoming(raw: string): Promise<void> {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch {
      this.log.error('❌ Bad JSON');
      this.recordViolations('message', undefined, ['not valid JSON'], raw.slice(0, 1_000));
      this.security?.record('InvalidMessages', 'not valid JSON');
      return;
    }
    if (this.logTraffic) {
      this.log.info({ frame: parsed }, 'OCPP <-');
    }
    if (!this.isValidFrame(parsed)) {
      this.log.warn('⚠️ Invalid OCPP frame received');
      this.recordViolations('message', undefined, ['not an OCPP message'], parsed);
      this.security?.record('InvalidMessages', 'not an OCPP message');
      return;
    }
    const msg = parsed;
    const isCall = msg[0] === 2;
    this.publish({
      ts: new Date().toISOString(),
      evseId: this.chargerId,
      dir: 'recv',
      msgType: msg[0],
      action: isCall ? String(msg[2]) : undefined,
      msgId: msg[1],
      payload: isCall ? (msg as CallFrame)[3] : msg[0] === 4 ? (msg as CallErrorFrame)[4] : (msg as CallResultFrame)[2],
      ...(msg[0] === 4 ? { error: errorText(msg) } : {}),
    });
    const type = msg[0];

    // CALLRESULT
    if (type === 3) {
      const uniqueId: string = msg[1];
      const payload: OcppPayload = msg[2] ?? {}; // OCPP-J allows null for a payload without fields
      const pending = this.pending.get(uniqueId);
      if (pending) {
        this.recordViolations('answer', pending.action, checkAnswer(pending.action, payload), payload);
        pending.resolve(payload);
        this.sendNextCall();
      } else {
        this.log.warn(`⚠️ Unsolicited CALLRESULT id=${uniqueId}`);
      }
      return;
    }

    // CALLERROR
    if (type === 4) {
      const uniqueId: string = msg[1];
      const errorCode: string = msg[2];
      const errorDescription: string = msg[3];
      const pending = this.pending.get(uniqueId);
      if (pending) {
        this.recordViolations('answer', pending.action, checkErrorCode(errorCode), msg);
        pending.reject(new Error(`${pending.action} failed: ${errorCode} ${errorDescription}`), 'error');
        this.sendNextCall();
      } else {
        this.log.warn(`⚠️ Unsolicited CALLERROR id=${uniqueId}: ${errorCode}`);
      }
      return;
    }

    // Only handle CALL
    if (type !== 2) return;
    const [, uniqueId, action] = msg as CallFrame;
    const payload: OcppPayload = (msg as CallFrame)[3] === null ? {} : (msg as CallFrame)[3];

    if (typeof uniqueId !== 'string' || typeof action !== 'string') {
      if (typeof uniqueId === 'string') {
        this.sendCallError(uniqueId, 'FormationViolation', 'Invalid CALL frame');
      }
      this.recordViolations('message', undefined, ['the message id and action must be text'], msg);
      return;
    }

    const isDouble = this.openRequests.has(uniqueId);
    if (isDouble || uniqueId.length > MAX_MESSAGE_ID) {
      const problem = isDouble ? 'an earlier request with this message id is not answered yet' : `the message id is longer than ${MAX_MESSAGE_ID} characters`;
      this.sendCallError(uniqueId, isDouble ? 'GenericError' : 'FormationViolation', problem);
      this.recordViolations('message', action, [problem], msg);
      return;
    }

    this.openRequests.add(uniqueId);
    try {
      await this.answerFirst(() => this.handleRequest(uniqueId, action, payload));
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      this.log.error(`${action} failed: ${reason}`);
      if (this.openRequests.has(uniqueId)) this.sendCallError(uniqueId, 'InternalError', reason);
    } finally {
      this.openRequests.delete(uniqueId);
    }
  }

  /** What the charger sends because of a request, goes out after the answer to it. */
  private answerFirst<T>(handle: () => T): T {
    this.isAnswering = true;
    try {
      return handle();
    } finally {
      this.isAnswering = false;
      this.sendNextCall();
    }
  }

  private async handleRequest(uniqueId: string, action: string, payload: OcppPayload): Promise<void> {
    this.recordViolations('request', action, checkRequest(action, payload), payload);

    const override = this.callOverrides.get(action);
    if (override && await this.applyOverride(override, uniqueId, payload)) return;

    // OCPP 1.6: a charger that was refused stays silent until its next BootNotification
    if (this.bootStatus === 'Rejected') return;

    if (this.security && SECURITY_ACTIONS.includes(action)) {
      const refusal = refuseRequest(action, payload);
      if (refusal) {
        this.sendCallError(uniqueId, refusal.code, refusal.message);
        return;
      }
      const { afterwards, ...answer } = this.security.handle(action, payload);
      this.sendCallResult(uniqueId, answer, `${action}.CALLRESULT`);
      void afterwards?.();
      return;
    }

    if (!isKnownRequest(action)) {
      this.sendCallError(uniqueId, 'NotImplemented', `Unknown action: ${action}`);
      return;
    }

    // Without the extension its messages are not supported; with it, firmware must be signed
    if (action === 'ReserveNow' && !isActionAllowed(this.brandProfile, action)) {
      this.sendCallResult(uniqueId, { status: 'Rejected' }, 'ReserveNow.CALLRESULT'); // OCPP 1.6 has a status for this
      return;
    }

    if (SECURITY_ACTIONS.includes(action) || !isActionAllowed(this.brandProfile, action) || (this.security && action === 'UpdateFirmware')) {
      this.sendCallError(uniqueId, 'NotSupported', `Action not supported: ${action}`);
      return;
    }

    const refusal = validateCsCall(action, payload);
    if (!refusal.valid) {
      this.sendCallError(uniqueId, refusal.code, refusal.message);
      return;
    }

    switch (action) {
      case 'GetConfiguration':
        this.handleGetConfiguration(uniqueId, payload);
        break;

      case 'ChangeConfiguration':
        this.handleChangeConfiguration(uniqueId, payload as { key: string; value: string });
        break;

      case 'ChangeAvailability':
        this.handleChangeAvailability(uniqueId, payload as { connectorId: number; type: 'Operative' | 'Inoperative' });
        break;

      case 'ClearCache':
        this.sendCallResult(uniqueId, this.applyClearCache(), 'ClearCache.CALLRESULT');
        break;

      case 'RemoteStartTransaction':
        await this.handleRemoteStart(uniqueId, payload as RemoteStartPayload);
        break;

      case 'Reset': {
        const kind = (payload?.type === 'Soft' ? 'Soft' : 'Hard') as 'Hard' | 'Soft';
        // Immediately accept (or add policy to reject if busy)
        this.sendCallResult(uniqueId, { status: 'Accepted' }, 'Reset.CALLRESULT');

        // Kick off the reboot cycle (don’t block the message loop)
        this.reset(kind).catch(e => this.log.error(`Reboot failed: ${e.message}`));
        break;
      }


      case 'RemoteStopTransaction':
        await this.handleRemoteStop(uniqueId, payload as { transactionId?: number; connectorId?: number });
        break;

      case 'UnlockConnector':
        this.handleUnlockConnector(uniqueId, payload as { connectorId: number });
        break;

      case 'UpdateFirmware':
        this.handleUpdateFirmware(uniqueId, payload as { location: string; retrieveDate: string; retries?: number; retryInterval?: number });
        break;

      case 'GetDiagnostics':
        this.handleGetDiagnostics(uniqueId, payload as { location: string });
        break;

      case 'TriggerMessage':
        this.handleTriggerMessage(uniqueId, payload as { requestedMessage: string; connectorId?: number });
        break;

      case 'ReserveNow':
        this.handleReserveNow(uniqueId, payload as { connectorId: number; expiryDate: string; idTag: string; reservationId: number });
        break;

      case 'DataTransfer':
        // Part of Core, so it must be answered; the simulator knows no vendor extensions
        this.sendCallResult(uniqueId, { status: 'UnknownVendorId' }, 'DataTransfer.CALLRESULT');
        break;

      case 'CancelReservation':
        this.handleCancelReservation(uniqueId, payload as { reservationId: number });
        break;

      case 'SetChargingProfile': {
        const request = payload as { connectorId: number; csChargingProfiles: ChargingProfile };
        if (request.connectorId !== 0 && !this.connectors.has(request.connectorId)) {
          this.sendCallError(uniqueId, 'PropertyConstraintViolation', `There is no connector ${request.connectorId}`);
        } else {
          this.sendCallResult(uniqueId, this.applySetChargingProfile(request), 'SetChargingProfile.CALLRESULT');
        }
        break;
      }

      case 'ClearChargingProfile':
        this.sendCallResult(uniqueId, this.applyClearChargingProfile(payload), 'ClearChargingProfile.CALLRESULT');
        break;

      case 'GetCompositeSchedule':
        this.sendCallResult(uniqueId, this.applyGetCompositeSchedule(
          payload as { connectorId: number; duration: number; chargingRateUnit?: ChargingRateUnit }), 'GetCompositeSchedule.CALLRESULT');
        break;

      case 'SendLocalList':
        this.sendCallResult(uniqueId, this.applySendLocalList(payload as SendLocalList), 'SendLocalList.CALLRESULT');
        break;

      case 'GetLocalListVersion':
        this.sendCallResult(uniqueId, this.applyGetLocalListVersion(), 'GetLocalListVersion.CALLRESULT');
        break;

      default:
        this.sendCallError(uniqueId, 'NotSupported', `Unsupported action: ${action}`);
    }
  }

  /** Returns false when the normal handling should still run. */
  private async applyOverride(override: CallOverride, uniqueId: string, payload: OcppPayload): Promise<boolean> {
    let behaviour: CallBehaviour;
    if (typeof override === 'function') {
      try {
        behaviour = { response: await override(payload) };
      } catch (err: unknown) {
        behaviour = { error: { code: 'InternalError', description: err instanceof Error ? err.message : String(err) } };
      }
    } else {
      behaviour = override;
    }

    if (behaviour.noReply) return true;
    if (behaviour.delayMs) {
      const ws = this.ws;
      if (!await this.pause(behaviour.delayMs) || this.ws !== ws) return true; // that connection is gone
    }
    if (behaviour.error) {
      this.sendCallError(uniqueId, behaviour.error.code, behaviour.error.description ?? '');
      return true;
    }
    if (behaviour.response) {
      this.sendCallResult(uniqueId, behaviour.response, 'override.CALLRESULT');
      return true;
    }
    return false;
  }

  private async handleRemoteStart(uniqueId: string, payload: RemoteStartPayload) {
    const reply = (status: 'Accepted' | 'Rejected') =>
      this.sendCallResult(uniqueId, { status }, 'RemoteStartTransaction.CALLRESULT');

    const c = this.connectorForRemoteStart(payload);
    if (!c) {
      reply('Rejected');
      return;
    }

    await this.whileStarting(c, async () => {
      reply('Accepted'); // it only says that the charger will try
      if (!await this.authorizeRemote(c, payload.idTag) || !await this.waitForCar(c)) return;
      await this.beginTransaction(c, payload.idTag, this.profileFrom(payload));
    });
  }

  private async authorizeRemote(c: Connector, idTag: string): Promise<boolean> {
    const mustAsk = this.reservationAllows(c, idTag) === 'ask';
    if (!mustAsk && this.getConfigurationValue('AuthorizeRemoteTxRequests') === 'false') return true;
    if (this.isPreAuthorized(c, idTag)) return true;
    return await this.authorize(idTag) === 'Accepted' && this.reservationAllows(c, idTag) === 'yes';
  }

  /** The charger knows the card, and does not have to ask the CSMS first. */
  private isPreAuthorized(c: Connector, idTag: string): boolean {
    return this.reservationAllows(c, idTag) === 'yes'
      && this.getConfigurationValue('LocalPreAuthorize') === 'true' && this.knowsIdTag(idTag) === true;
  }

  /** Resolves to false if no car was plugged in within ConnectionTimeOut (0 waits forever), or the wait was cut short. */
  private async waitForCar(c: Connector): Promise<boolean> {
    if (!this.requirePlugIn || c.ev) return true;
    await this.setConnectorStatus(c.id, ConnectorState.Preparing);

    const seconds = this.configuredNumber('ConnectionTimeOut', 0);
    let timer: NodeJS.Timeout | undefined;
    const arrived = c.ev !== undefined || await new Promise<boolean>(resolve => {
      c.endCarWait = resolve;
      if (seconds > 0) timer = setTimeout(() => resolve(false), seconds * 1000);
    });
    clearTimeout(timer);
    c.endCarWait = undefined;

    if (!arrived && c.state === ConnectorState.Preparing && !this.isShuttingDown) {
      const state = c.reservationId != null ? ConnectorState.Reserved : this.restingState(c);
      await this.setConnectorStatus(c.id, state);
    }
    return arrived;
  }

  private isBusy(c: Connector): boolean {
    return c.starting === true || c.transactionId != null;
  }

  private isOutOfOrder(c: Connector): boolean {
    return c.state === ConnectorState.Faulted || c.state === ConnectorState.Unavailable;
  }

  /** The profile to use for the new transaction. A charger without smart charging ignores it, as OCPP prescribes. */
  private profileFrom(payload: RemoteStartPayload): ChargingProfile | undefined {
    return isActionAllowed(this.brandProfile, 'SetChargingProfile') ? payload.chargingProfile : undefined;
  }

  private connectorForRemoteStart(payload: RemoteStartPayload): Connector | null {
    if (this.isBootRefused()) return null;
    const profile = this.profileFrom(payload);
    if (profile && !(profile.chargingProfilePurpose === 'TxProfile' && this.isAcceptableProfile(profile))) return null;
    // Without a connectorId the charge point picks one itself: prefer one with a car waiting, then a free one
    const c = payload.connectorId != null
      ? this.connectors.get(payload.connectorId)
      : [...this.connectors.values()].find(conn => conn.reservedIdTag?.toLowerCase() === payload.idTag.toLowerCase())
        ?? [...this.connectors.values()].find(conn => conn.ev && conn.state === ConnectorState.Preparing && !this.isBusy(conn))
        ?? [...this.connectors.values()].find(conn => conn.state === ConnectorState.Available && !this.isBusy(conn))
        ?? this.connectors.get(1);
    if (!c || this.isBusy(c) || this.isOutOfOrder(c) || this.reservationAllows(c, payload.idTag) === 'no') return null;
    return c;
  }

  /** Claims the connector for the whole authorize/start sequence, so a second start cannot interleave. */
  private async whileStarting<T>(c: Connector, fn: () => Promise<T>): Promise<T> {
    c.starting = true;
    try {
      return await fn();
    } finally {
      c.starting = false;
      if (c.inoperativeWhenIdle && c.transactionId == null) {
        c.state = this.takeIdleState(c);
        this.stationState = this.deriveStationState();
        void this.safeCall('StatusNotification', this.statusPayload(c.id, c.state)).then(() => this.syncStationStatus());
      }
    }
  }

  /** Usable but not charging. As long as a car is plugged in, the connector is not Available. */
  private restingState(c: Pick<Connector, 'ev' | 'cableLocked'>): ConnectorState {
    if (!c.ev) return c.cableLocked ? ConnectorState.Finishing : ConnectorState.Available;
    return c.ev.sessionEnded ? ConnectorState.Finishing : ConnectorState.Preparing;
  }

  /** State for a connector that just became idle, honouring a scheduled ChangeAvailability. */
  private takeIdleState(c: Connector): ConnectorState {
    const state = c.inoperativeWhenIdle ? ConnectorState.Unavailable : this.restingState(c);
    c.inoperativeWhenIdle = false;
    return state;
  }

  /**
   * Runs Preparing -> StartTransaction -> Charging. Frees the connector and rethrows if the call fails.
   * Returns false if the CSMS answered that the idTag is not accepted after all.
   */
  private async beginTransaction(c: Connector, idTag: string, chargingProfile?: ChargingProfile): Promise<boolean> {
    const used = c.reservationId == null && this.matchesReservation(this.anyConnector, idTag) === 'yes' ? this.anyConnector : c;
    const reservationId = used.reservationId;
    this.clearReservation(used);
    c.idTag = idTag;
    if (c.ev) c.ev.sessionEnded = false;
    const alreadyPreparing = c.state === ConnectorState.Preparing; // reported when the car was plugged in
    c.state = ConnectorState.Preparing;
    this.stationState = this.deriveStationState();
    if (!alreadyPreparing) {
      await this.safeCall('StatusNotification', this.statusPayload(c.id, ConnectorState.Preparing));
    }

    let startRes: OcppPayload | null;
    const startedAt = this.now();
    c.stopSamples = [];
    c.cableLocked = false;
    c.lastSample = { periodic: this.energyOf(c), aligned: c.lastSample.aligned ?? this.energyOf(c) };
    this.keepSample(c, 'StopTxnSampledData', 'Transaction.Begin');
    try {
      startRes = await this.requestStart(c, idTag, {
        timestamp: startedAt.toISOString(),
        connectorId: c.id,
        meterStart: Math.round(c.meterValueWh),
        idTag,
        ...(reservationId != null ? { reservationId } : {})
      });
    } catch (err: unknown) {
      if (c.state === ConnectorState.Preparing) {
        c.state = this.restingState(c);
        if (this.connected) {
          this.stationState = this.deriveStationState();
          await this.safeCall('StatusNotification', this.statusPayload(c.id, c.state));
        }
      }
      throw err;
    }

    if (startRes) c.transactionId = typeof startRes.transactionId === 'number' ? startRes.transactionId : null;
    if (c.transactionId != null) {
      c.startedAt = startedAt.getTime();
      if (chargingProfile && !this.installProfile(c.id, chargingProfile)) {
        this.log.warn('No room for the charging profile of the RemoteStartTransaction');
      }
    }

    // A fault can hit while waiting for the CSMS; the transaction then ends right away
    if (this.statesBeforeStationFault) {
      await this.doStopConnector(c, 'Other', true);
      c.state = ConnectorState.Unavailable;
      return true;
    }
    if (this.connectors.get(c.id)?.state === ConnectorState.Faulted) {
      await this.setConnectorError(c.id, c.errorCode);
      return true;
    }

    if (startRes && await this.endIfDeauthorized(c, startRes)) return false;

    c.pausedByProfile = c.transactionId != null && this.isPausedByProfile(c);
    c.state = c.pausedByProfile ? ConnectorState.SuspendedEVSE : ConnectorState.Charging;
    this.stationState = this.deriveStationState();
    await this.safeCall('StatusNotification', this.statusPayload(c.id, c.state));

    if (c.transactionId != null) {
      this.startMeterLoop(c);
      await this.applyChargingLimits();
    }
    await this.suspendIfFull(c);
    return true;
  }

  /** Returns null if the start has to wait for the CSMS; the transaction then runs under a local id. */
  private async requestStart(c: Connector, idTag: string, payload: OcppPayload): Promise<OcppPayload | null> {
    const localTransactionId = this.nextLocalTransactionId--;
    const isBlocked = !this.connected || this.retryTimer !== null;
    let answer: OcppPayload | null = null;
    let answered = () => {};
    const answering = new Promise<void>(resolve => { answered = resolve; });
    const attempt = this.sendTransactionMessage('StartTransaction', payload, {
      onSent: result => {
        answer = result;
        answered();
        const assigned = typeof result.transactionId === 'number' ? result.transactionId : null;
        if (assigned !== null) this.assignedTransactionIds.set(localTransactionId, assigned);
        this.rememberIdTag(idTag, result.idTagInfo as OcppPayload | undefined);
        if (assigned === null || c.transactionId !== localTransactionId) return;
        c.transactionId = assigned;
        // The CSMS first has to know that it was charging
        void this.reportStatus(c.id).then(() => this.endIfDeauthorized(c, result));
      },
    });
    if (!isBlocked) await Promise.race([answering, attempt]);
    if (answer) return answer;
    if (!this.powered || this.isShuttingDown) {
      this.transactionQueue = this.transactionQueue.filter(message => message.payload !== payload);
      throw new Error('StartTransaction aborted: the charger went down');
    }
    // OCPP 1.6: the transaction has begun, whether the CSMS can process the message or not
    c.transactionId = localTransactionId;
    return null;
  }

  /** Stops or suspends a transaction whose idTag the CSMS did not accept after all. */
  private async endIfDeauthorized(c: Connector, startResult: OcppPayload): Promise<boolean> {
    const status = (startResult.idTagInfo as OcppPayload | undefined)?.status;
    if (c.transactionId == null || status === undefined || status === 'Accepted') return false;
    if (this.getConfigurationValue('StopTransactionOnInvalidId') !== 'false') {
      await this.doStopConnector(c, 'DeAuthorized');
    } else {
      // OCPP 1.6: the transaction stays open, but the car gets no energy or only a limited amount
      const allowance = this.configuredNumber('MaxEnergyOnInvalidId', 0);
      c.energyLimitWh = c.meterValueWh + allowance;
      await this.setConnectorStatus(c.id, allowance > 0 ? ConnectorState.Charging : ConnectorState.SuspendedEVSE);
      this.startMeterLoop(c);
    }
    return true;
  }

  private async handleRemoteStop(uniqueId: string, payload: { transactionId?: number; connectorId?: number }) {
    let c: Connector | undefined;
    if (payload.connectorId) {
      c = this.connectors.get(payload.connectorId);
    } else if (payload.transactionId !== undefined) {
      c = [...this.connectors.values()].find(conn => conn.transactionId === payload.transactionId);
    }

    if (!c || c.transactionId == null || this.isBootRefused()) {
      this.sendCallResult(uniqueId, { status: 'Rejected' }, 'RemoteStopTransaction.CALLRESULT');
      return;
    }

    this.sendCallResult(uniqueId, { status: 'Accepted' }, 'RemoteStopTransaction.CALLRESULT');
    await this.doStopConnector(c, 'Remote');
  }

  private handleGetConfiguration(uniqueId: string, payload: { key?: string[] }) {
    const result = this.applyGetConfiguration(payload);
    this.sendCallResult(uniqueId, result, 'GetConfiguration.CALLRESULT');
  }

  private handleChangeConfiguration(uniqueId: string, payload: { key: string; value: string }) {
    const result = this.applyChangeConfiguration(payload);
    this.sendCallResult(uniqueId, result, 'ChangeConfiguration.CALLRESULT');
  }

  private applyConfiguration(key: string, value: string) {
    if (key === 'HeartbeatInterval') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds > 0) {
        this.heartbeatPeriod = seconds * 1000;
        this.startHeartbeat();
      }
    }

    if (key === 'MeterValueSampleInterval') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds > 0) {
        this.meterPeriod = seconds * 1000;
        for (const c of this.connectors.values()) if (c.meterTimer) this.startMeterLoop(c);
      }
    }

    if (key === 'ClockAlignedDataInterval' && this.connected) this.scheduleAlignedValues();
    if (key === 'WebSocketPingInterval' && this.connected) this.startPinging();
  }

  private handleChangeAvailability(uniqueId: string, payload: { connectorId: number; type: 'Operative' | 'Inoperative' }) {
    const result = this.applyChangeAvailability(payload);
    this.sendCallResult(uniqueId, result, 'ChangeAvailability.CALLRESULT');
  }

  private handleUnlockConnector(uniqueId: string, payload: { connectorId: number }) {
    const result = this.applyUnlockConnector(payload);
    this.sendCallResult(uniqueId, result, 'UnlockConnector.CALLRESULT');
  }

  private handleUpdateFirmware(
    uniqueId: string,
    payload: { location: string; retrieveDate: string; retries?: number; retryInterval?: number }
  ) {
    const result = this.applyUpdateFirmware(payload);
    if (result.error) {
      this.sendCallError(uniqueId, result.error, result.message);
      return;
    }
    if (result.status === 'Rejected') {
      this.sendCallError(uniqueId, 'GenericError', 'Firmware update already in progress');
      return;
    }
    // UpdateFirmware.conf has no fields
    this.sendCallResult(uniqueId, {}, 'UpdateFirmware.CALLRESULT');
  }

  private handleGetDiagnostics(uniqueId: string, payload: { location: string }) {
    const result = this.applyGetDiagnostics(payload);
    if (result.error) {
      this.sendCallError(uniqueId, result.error, result.message);
      return;
    }
    this.sendCallResult(uniqueId, { fileName: result.fileName }, 'GetDiagnostics.CALLRESULT');
  }

  private handleTriggerMessage(uniqueId: string, payload: { requestedMessage: string; connectorId?: number }) {
    const { status, send } = this.planTrigger(payload);
    this.sendCallResult(uniqueId, { status }, 'TriggerMessage.CALLRESULT');
    send?.().catch(() => undefined);
  }

  /** Without a connectorId the message is sent for the station and every connector. */
  private planTrigger(payload: { requestedMessage: string; connectorId?: number }): {
    status: 'Accepted' | 'Rejected' | 'NotImplemented';
    send?: () => Promise<unknown>;
  } {
    const { requestedMessage, connectorId } = payload;
    const known = connectorId === undefined || connectorId === 0 || this.connectors.has(connectorId);
    const ids = connectorId === undefined ? [0, ...this.connectors.keys()] : [connectorId];

    switch (requestedMessage) {
      case 'Heartbeat':
        return { status: 'Accepted', send: () => this.sendHeartbeat() };

      case 'BootNotification':
        if (this.connected) return { status: 'Rejected' }; // already accepted; the errata advise against a second one
        return {
          status: 'Accepted',
          send: async () => {
            this.clearBootTimer(); // asked to try again before its time
            if (this.ws) await this.boot(this.ws);
          },
        };

      case 'StatusNotification':
        if (!known) return { status: 'Rejected' };
        return {
          status: 'Accepted',
          send: async () => {
            for (const id of ids) {
              await this.sendStatusNotification(id, this.connectors.get(id)?.state ?? this.getStationStatus());
            }
          },
        };

      case 'MeterValues':
        // There is no main meter, so nothing to send for connector 0
        if (!known || connectorId === 0) return { status: 'Rejected' };
        return {
          status: 'Accepted',
          send: async () => {
            for (const id of ids) {
              if (id !== 0) await this.sendMeterValues(id, undefined, 'Trigger');
            }
          },
        };

      case 'DiagnosticsStatusNotification':
        return {
          status: 'Accepted',
          send: () => this.diagnosticsStatusNotification(this.pendingDiagnostics > 0 ? 'Uploading' : 'Idle'),
        };

      case 'FirmwareStatusNotification':
        return { status: 'Accepted', send: () => this.firmwareStatusNotification(this.firmwareManager.getActivity()) };

      default:
        return { status: 'NotImplemented' };
    }
  }

  private handleReserveNow(uniqueId: string, payload: { connectorId: number; expiryDate: string; idTag: string; reservationId: number }) {
    const result = this.applyReserveNow(payload);
    if (result.error) {
      this.sendCallError(uniqueId, result.error, result.message ?? '');
      return;
    }
    this.sendCallResult(uniqueId, { status: result.status }, 'ReserveNow.CALLRESULT');
  }

  private handleCancelReservation(uniqueId: string, payload: { reservationId: number }) {
    const result = this.applyCancelReservation(payload);
    if (result.error) {
      this.sendCallError(uniqueId, result.error, result.message);
      return;
    }
    this.sendCallResult(uniqueId, { status: result.status }, 'CancelReservation.CALLRESULT');
  }

  /* ===========================
   * Loops & timers
   * =========================== */
  private startMeterLoop(c: Connector) {
    this.stopMeterLoop(c);
    if (!this.meterAuto) return;
    c.meterTimer = setInterval(async () => {
      this.deliverEnergy([c], this.meterPeriod / 3_600_000, 1 + (Math.random() * 2 - 1) * this.meterVariation);
      await this.sendPeriodicMeterValues(c);
      await this.suspendIfFull(c);
    }, this.meterPeriod);
  }

  private stopMeterLoop(c: Connector) {
    if (c.meterTimer) {
      clearInterval(c.meterTimer);
      c.meterTimer = null;
    }
  }

  private startHeartbeat() {
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.hbTimer = setInterval(() => {
      if (this.connected) this.sendHeartbeat().catch(e => this.log.warn(`Heartbeat failed: ${e.message}`));
    }, this.heartbeatPeriod);
  }

  private clearBootTimer() {
    if (this.bootTimer) { clearTimeout(this.bootTimer); this.bootTimer = null; }
  }

  /** Without a connection the EV keeps charging, so the meters keep running. */
  private stopConnectionTimers() {
    for (const timer of this.statusTimers.values()) clearTimeout(timer);
    this.clearBootTimer();
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private startPinging() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    const seconds = this.configuredNumber('WebSocketPingInterval', 0);
    if (seconds === 0) return;
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.ping();
    }, seconds * 1000);
  }

  private stopTimers() {
    this.stopConnectionTimers();
    this.stopAlignedValues();
    this.stopLimitTimer();
    for (const c of this.connectors.values()) this.stopMeterLoop(c);
  }

  /** With a MinimumStatusDuration, a status is only sent once it lasted that long. */
  private isStatusDue(payload: OcppPayload): boolean {
    const id = payload.connectorId as number;
    const seconds = this.configuredNumber('MinimumStatusDuration', 0);
    clearTimeout(this.statusTimers.get(id));
    if (seconds === 0) {
      this.lastStatuses.set(id, payload);
      return true;
    }
    this.statusTimers.set(id, setTimeout(() => {
      const last = this.lastStatuses.get(id);
      const isKnown = last !== undefined && (['status', 'errorCode', 'info'] as const).every(field => last[field] === payload[field]);
      if (!this.connected || isKnown) return;
      this.lastStatuses.set(id, payload);
      this.sendCall('StatusNotification', payload).catch(e => this.statusFailed(id, e));
    }, Math.min(seconds * 1000, MAX_TIMER_MS)));
    return false;
  }

  /** For what the charger sends by itself, which OCPP only allows once the CSMS has accepted it. */
  private async safeCall(action: string, payload: OcppPayload) {
    if (!this.connected) return;
    if (action === 'StatusNotification' && !this.isStatusDue(payload)) return;
    try {
      await this.sendCall(action, payload);
    } catch (e: unknown) {
      if (action === 'StatusNotification') this.statusFailed(payload.connectorId as number, e);
      else this.log.warn(`${action} soft-failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The CSMS may not know this status, so it has to be sent again after a reconnect. */
  private statusFailed(connectorId: number, error: unknown): void {
    this.lastStatuses.delete(connectorId);
    this.log.warn(`StatusNotification failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  /* ===========================
   * Public control helpers
   * =========================== */
  public async localStart(connectorId = 1, idTag = 'LOCALTAG'): Promise<LocalStartResult> {
    if (!this.connected && !this.canStartOffline(idTag)) return { ok: false, reason: 'not_connected' };
    const c = this.connectors.get(connectorId);
    if (!c) return { ok: false, reason: 'connector_not_found' };
    if (this.isBusy(c)) return { ok: false, reason: 'already_charging' };
    if (this.isOutOfOrder(c)) return { ok: false, reason: 'connector_unavailable' };
    const reservation = this.reservationAllows(c, idTag);
    if (reservation === 'no') return { ok: false, reason: 'reservation_conflict' };

    return this.whileStarting<LocalStartResult>(c, async () => {
      if (this.connected && !this.isPreAuthorized(c, idTag) && await this.authorize(idTag) !== 'Accepted') {
        return { ok: false, reason: 'authorize_rejected' };
      }
      if (this.reservationAllows(c, idTag) !== 'yes') return { ok: false, reason: 'reservation_conflict' };
      if (!await this.waitForCar(c)) {
        return { ok: false, reason: this.isOutOfOrder(c) ? 'connector_unavailable' : 'connection_timeout' };
      }
      if (!await this.beginTransaction(c, idTag)) return { ok: false, reason: 'authorize_rejected' };
      return { ok: true, transactionId: c.transactionId };
    });
  }

  /** Another card than the one that started may only stop it when both are in the same group. */
  private async mayStop(c: Connector, idTag: string): Promise<boolean> {
    if (idTag.toLowerCase() === c.idTag?.toLowerCase()) return true;
    if (this.connected ? !['Accepted', 'ConcurrentTx'].includes(await this.authorize(idTag)) : !this.knowsIdTag(idTag)) return false;
    const parent = this.parentOf(idTag);
    return parent !== undefined && parent.toLowerCase() === this.parentOf(c.idTag ?? '')?.toLowerCase();
  }

  public async stopConnector(connectorId = 1, idTag?: string): Promise<LocalStopResult> {
    const c = this.connectors.get(connectorId);
    if (!c) return { ok: false, reason: 'connector_not_found' };
    if (c.transactionId == null && !c.cableLocked) return { ok: false, reason: 'no_active_transaction' };
    if (idTag !== undefined && !await this.mayStop(c, idTag)) return { ok: false, reason: 'authorize_rejected' };
    if (c.transactionId == null) await this.releaseCable(c); // the card frees the cable
    else await this.doStopConnector(c, 'Local', false, idTag);
    return { ok: true };
  }

  public async setConnectorStatus(connectorId = 1, state: ConnectorState, info?: string) {
    const c = this.connectors.get(connectorId);
    if (!c) return;

    const keepsTransaction = [ConnectorState.Charging, ConnectorState.SuspendedEV, ConnectorState.SuspendedEVSE].includes(state);
    if (!keepsTransaction && c.transactionId != null) {
      await this.doStopConnector(c, 'Remote');
    }
    if (state !== ConnectorState.Preparing) c.endCarWait?.(false);
    if ([ConnectorState.Unavailable, ConnectorState.Faulted].includes(state)) this.clearReservation(c);
    c.state = state;
    c.pausedByProfile = false;
    this.stationState = this.deriveStationState();
    await this.notifyError(c, { info });
    if (state === ConnectorState.Charging) await this.applyChargingLimits(); // a profile may still forbid it
  }

  public async setConnectorError(
    connectorId: number,
    errorCode: ChargePointErrorCode,
    options: { reason?: StopTransactionReason; info?: string; vendorErrorCode?: string } = {},
  ): Promise<boolean> {
    if (connectorId === 0) {
      await this.setStationError(errorCode, options);
      return true;
    }
    const c = this.connectors.get(connectorId);
    if (!c) return false;

    if (errorCode !== ChargePointErrorCode.NoError) {
      c.endCarWait?.(false);
      this.clearReservation(c);
      // Out of order before the fault means out of order after it
      if (c.state === ConnectorState.Unavailable && !this.statesBeforeStationFault) c.inoperativeWhenIdle = true;
    }
    c.errorCode = errorCode;

    if (errorCode !== ChargePointErrorCode.NoError) {
      this.statesBeforeStationFault?.set(c.id, ConnectorState.Faulted);
      c.state = ConnectorState.Faulted;
      if (c.transactionId != null) {
        await this.doStopConnector(c, options.reason ?? 'Other', true);
      }
      c.state = ConnectorState.Faulted;
      this.stationState = this.deriveStationState();
      await this.notifyError(c, options);
      return true;
    }

    // A warning can be cleared during a transaction, which then simply continues
    if (c.transactionId == null) {
      const idle = this.takeIdleState(c);
      this.statesBeforeStationFault?.set(c.id, idle);
      c.state = this.statesBeforeStationFault ? ConnectorState.Unavailable : idle;
      this.stationState = this.deriveStationState();
    }
    await this.safeCall('StatusNotification', this.statusPayload(connectorId, c.state));
    return true;
  }

  /** A fault of the station itself: connector 0 is Faulted and none of the connectors can be used. */
  private async setStationError(
    errorCode: ChargePointErrorCode,
    options: { reason?: StopTransactionReason; info?: string; vendorErrorCode?: string },
  ): Promise<void> {
    this.stationErrorCode = errorCode;
    const connectors = [...this.connectors.values()];

    if (errorCode === ChargePointErrorCode.NoError) {
      const before = this.statesBeforeStationFault;
      this.statesBeforeStationFault = null;
      this.reportedStationStatus = null;
      await this.syncStationStatus();
      if (before) {
        for (const c of connectors) {
          const state = before.get(c.id);
          c.state = state && LASTING_STATES.includes(state) ? state : this.takeIdleState(c);
          await this.safeCall('StatusNotification', this.statusPayload(c.id, c.state));
        }
      }
      this.stationState = this.deriveStationState();
      return;
    }

    for (const c of connectors) {
      this.clearReservation(c);
      if (c.state === ConnectorState.Reserved) c.state = this.restingState(c);
    }
    this.clearReservation(this.anyConnector);
    this.statesBeforeStationFault ??= this.connectorStates();
    this.stationState = ConnectorState.Faulted;
    this.reportedStationStatus = ConnectorState.Faulted;
    for (const c of connectors) c.endCarWait?.(false);
    await this.notifyError({ id: 0, state: ConnectorState.Faulted }, options);
    for (const c of connectors) {
      if (c.transactionId != null) await this.doStopConnector(c, options.reason ?? 'Other', true);
      if (c.state === ConnectorState.Unavailable) continue;
      c.state = ConnectorState.Unavailable;
      await this.safeCall('StatusNotification', this.statusPayload(c.id, c.state));
    }
  }

  /** Reports an error code without interrupting anything, as OCPP allows for non-critical problems. */
  public async setConnectorWarning(
    connectorId: number,
    errorCode: ChargePointErrorCode,
    options: { info?: string; vendorErrorCode?: string } = {},
  ): Promise<void> {
    if (connectorId === 0) {
      this.stationErrorCode = errorCode;
      await this.notifyError({ id: 0, state: this.getStationStatus() }, options);
      return;
    }
    const c = this.requireConnector(connectorId);
    c.errorCode = errorCode;
    await this.notifyError(c, options);
  }

  private async notifyError(c: Pick<Connector, 'id' | 'state'>, { info, vendorErrorCode }: { info?: string; vendorErrorCode?: string }) {
    await this.safeCall('StatusNotification', {
      ...this.statusPayload(c.id, c.state),
      ...(info !== undefined ? { info } : {}),
      ...(vendorErrorCode !== undefined ? { vendorErrorCode } : {}),
    });
  }

  private forgetTransaction(c: Connector): void {
    c.transactionId = null;
    c.startedAt = undefined;
    c.stopSamples = undefined;
    c.energyLimitWh = undefined;
    c.exportWatts = 0;
    c.pausedByProfile = false;
    this.profiles.endTransaction(c.id);
    if (c.ev) c.ev.sessionEnded = true;
  }

  /* ===========================
   * Internal: doStopConnector
   * =========================== */
  private async doStopConnector(c: Connector, reason: StopTransactionReason, becomesFaulted = false, idTag = c.idTag) {
    this.stopMeterLoop(c);

    c.state = ConnectorState.Finishing;
    this.stationState = this.deriveStationState();
    await this.notifyError(c, reason === 'EVDisconnected' ? { info: 'EV side disconnected' } : {});

    if (c.transactionId != null) {
      const stop = {
        timestamp: this.now().toISOString(),
        meterStop: Math.round(c.meterValueWh),
        reason,
        ...(idTag ? { idTag } : {}),
        ...this.transactionData(c),
      };
      if (this.sendsSamples('MeterValuesSampledData')) {
        await this.sendTransactionMessage('MeterValues', this.meterValuesPayload(c, c.transactionId, 'Transaction.End'));
      }
      // A power loss in the meantime already ended it
      if (c.transactionId != null) {
        await this.sendTransactionMessage('StopTransaction', { ...stop, transactionId: c.transactionId }, {
          onSent: result => { if (idTag) this.rememberIdTag(idTag, result.idTagInfo as OcppPayload | undefined); },
        });
      }
    }

    this.forgetTransaction(c);
    // OCPP 1.6: after a refused card the cable stays until that card, or one of the same group, is presented
    if (reason === 'DeAuthorized' && c.ev && !this.fixedCable) c.cableLocked = true;
    if (!becomesFaulted) {
      c.state = this.takeIdleState(c);
      this.stationState = this.deriveStationState();
      // With the car still plugged in it stays Finishing, which was reported above
      if (c.state !== ConnectorState.Finishing) {
        await this.safeCall('StatusNotification', this.statusPayload(c.id, c.state));
      }
    }
    await this.syncStationStatus();
  }

  public async authorize(idTag: string): Promise<'Accepted' | 'Rejected' | 'Invalid' | 'Blocked' | 'Expired' | 'ConcurrentTx'> {
    try {
      const res = await this.sendCall('Authorize', { idTag });
      const tagInfo = res.idTagInfo as OcppPayload | undefined;
      this.parents.delete(idTag.toLowerCase()); // it may have left its group
      this.rememberIdTag(idTag, tagInfo);
      const status = String(tagInfo?.status ?? 'Rejected');
      return status as 'Accepted' | 'Rejected' | 'Invalid' | 'Blocked' | 'Expired' | 'ConcurrentTx';
    } catch (e: unknown) {
      this.log.warn(`Authorize failed: ${e instanceof Error ? e.message : String(e)}`);
      return 'Rejected';
    }
  }

  public async dataTransfer(vendorId: string, messageId?: string, data?: string) {
    const payload: OcppPayload = { vendorId };
    if (messageId) payload.messageId = messageId;
    if (data) payload.data = data;
    return this.sendCall('DataTransfer', payload);
  }

  public setFirmwareTimings(schedule: { downloadMs?: number; installMs?: number }) {
    this.firmwareManager.setSchedule(schedule);
  }

  public async sendBootNotification() {
    const result = await this.sendCall('BootNotification', { ...this.bootOpts });
    this.syncClock(result.currentTime);
    return result;
  }

  public async sendHeartbeat() {
    const result = await this.sendCall('Heartbeat', {});
    this.syncClock(result.currentTime);
    return result;
  }

  public async sendStatusNotification(connectorId: number, status: ConnectorState, errorCode?: ChargePointErrorCode) {
    return this.sendCall('StatusNotification', this.statusPayload(connectorId, status, errorCode));
  }

  public async sendMeterValues(connectorId: number, transactionId?: number, context = 'Sample.Periodic') {
    const c = this.connectors.get(connectorId);
    if (!c) throw new Error('connector_not_found');
    const txId = transactionId ?? c.transactionId;
    if (txId == null && context !== 'Trigger') throw new Error('transaction_not_found');

    const payload = this.meterValuesPayload(c, txId, context);
    if (txId != null && (!this.connected || this.transactionQueue.length > 0 || txId < 0)) {
      await this.sendTransactionMessage('MeterValues', payload);
      return {};
    }
    return this.sendCall('MeterValues', payload);
  }

  public async startTransaction(connectorId = 1, idTag = 'LOCALTAG') {
    await this.localStart(connectorId, idTag);
    return this.connectors.get(connectorId)?.transactionId ?? null;
  }

  public async stopTransaction(connectorId = 1, reason: StopTransactionReason = 'Remote') {
    const c = this.connectors.get(connectorId);
    if (!c || c.transactionId == null) return false;
    await this.doStopConnector(c, reason);
    return true;
  }

  public async diagnosticsStatusNotification(status: 'Idle' | 'Uploaded' | 'UploadFailed' | 'Uploading') {
    return this.sendCall('DiagnosticsStatusNotification', { status });
  }

  public async firmwareStatusNotification(
    status: 'Idle' | 'Downloading' | 'Downloaded' | 'Installing' | 'Installed' | 'DownloadFailed' | 'InstallationFailed'
  ) {
    return this.sendCall('FirmwareStatusNotification', { status });
  }

  private resolveFirmwareVersion(location: string): string {
    const match = location.match(/\d+(?:\.\d+)+/g) ?? location.match(/\d+/g);
    const version = match ? match[match.length - 1] : '';
    if (version) return version.replace(/\.+$/, '');
    return `${this.bootOpts.firmwareVersion}-updated`;
  }

  private parseVersionNumbers(version: string): number[] {
    const matches = version.match(/\d+/g) ?? [];
    return matches.map(v => Number(v)).filter(v => Number.isFinite(v));
  }

  private isVersionGreater(nextVersion: string, currentVersion: string): boolean {
    const next = this.parseVersionNumbers(nextVersion);
    const current = this.parseVersionNumbers(currentVersion);
    const length = Math.max(next.length, current.length);
    for (let index = 0; index < length; index += 1) {
      const nextPart = next[index] ?? 0;
      const currentPart = current[index] ?? 0;
      if (nextPart > currentPart) return true;
      if (nextPart < currentPart) return false;
    }
    return false;
  }

  private compareVersions(leftVersion: string, rightVersion: string): number {
    const left = this.parseVersionNumbers(leftVersion);
    const right = this.parseVersionNumbers(rightVersion);
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const leftPart = left[index] ?? 0;
      const rightPart = right[index] ?? 0;
      if (leftPart > rightPart) return 1;
      if (leftPart < rightPart) return -1;
    }
    return 0;
  }

  private isVersionFamily(version: string, family: string): boolean {
    const values = this.parseVersionNumbers(version);
    const familyValues = this.parseVersionNumbers(family);
    if (values.length < familyValues.length) return false;
    for (let index = 0; index < familyValues.length; index += 1) {
      if ((values[index] ?? 0) !== familyValues[index]) return false;
    }
    return true;
  }

  private isAlfenNg9xx(): boolean {
    return this.brandProfile?.name.toLowerCase() === 'alfen' || /^NG9/i.test(this.bootOpts.chargePointModel);
  }

  private validateNg9xxFirmwarePath(targetVersion: string, location: string): string | null {
    const currentVersion = this.bootOpts.firmwareVersion;
    const locationValue = location.toLowerCase();
    const currentVs662 = this.compareVersions(currentVersion, '6.6.2');
    if (currentVs662 >= 0) return null;

    const currentVs412 = this.compareVersions(currentVersion, '4.12.0');
    const currentVs414 = this.compareVersions(currentVersion, '4.14.0');
    const currentVs561 = this.compareVersions(currentVersion, '5.6.1');

    if (currentVs412 > 0 && currentVs414 < 0) {
      return 'Firmware 4.13.x path is undefined; manual upgrade guidance required';
    }

    if (currentVs412 <= 0) {
      if (!this.isVersionFamily(targetVersion, '5.6.1') || !locationValue.includes('4381-a')) {
        return "Current firmware 4.12 or lower must first install intermediate 'NG9xx 5.6.1-4381-A'";
      }
      return null;
    }

    if (currentVs414 >= 0 && currentVs561 < 0) {
      if (!this.isVersionFamily(targetVersion, '5.6.1') || !locationValue.includes('4381-b')) {
        return "Firmware between 4.14.0 and 5.6.1 must first install intermediate 'NG9xx 5.6.1-4381-B'";
      }
      return null;
    }

    if (currentVs561 >= 0 && currentVs662 < 0) {
      const hasAccepted662UpgradeLabel =
        locationValue.includes('4351-bl-upgrade-b')
        || locationValue.includes('4351-bl_upgrade')
        || locationValue.includes('4351-bl-upgrade');
      if (!this.isVersionFamily(targetVersion, '6.6.2') || !hasAccepted662UpgradeLabel) {
        return "Firmware between 5.6.1 and 6.x must first install intermediate 'NG9xx 6.6.2-4351-BL-upgrade-B'";
      }
      return null;
    }

    return null;
  }

  private isKeyVisible(key: string): boolean {
    return isConfigKeyAllowed(this.brandProfile, key) || (this.security !== null && securityConfiguration.some(item => item.key === key));
  }

  /** OCPP does not distinguish upper and lower case in the name of a key. */
  private keyNamed(name: string): string {
    const wanted = name.toLowerCase();
    return ['AuthorizationKey', ...this.configuration.keys()].find(key => key.toLowerCase() === wanted) ?? name;
  }

  public applyGetConfiguration(payload: { key?: string[] }) {
    const keys = Array.isArray(payload?.key) ? payload.key : undefined;
    const configurationKey = [] as Array<{ key: string; readonly: boolean; value?: string }>;
    const unknownKey: string[] = [];

    if (keys && keys.length > 0) {
      for (const name of keys) {
        const key = this.keyNamed(name);
        if (!this.isKeyVisible(key)) {
          unknownKey.push(name);
          continue;
        }
        const cfg = this.configuration.get(key);
        if (key === 'AuthorizationKey') configurationKey.push({ key, readonly: false }); // write-only
        else if (cfg) configurationKey.push({ key, readonly: cfg.readonly, value: cfg.value });
        else unknownKey.push(name);
      }
    } else {
      const allKeys = [...this.configuration.keys()];
      const filtered = allKeys.filter(key => this.isKeyVisible(key));
      for (const key of filtered) {
        const cfg = this.configuration.get(key);
        if (!cfg) continue;
        configurationKey.push({ key, readonly: cfg.readonly, value: cfg.value });
      }
    }

    return { configurationKey, unknownKey };
  }

  public applyChangeConfiguration(payload: { key: string; value: string }) {
    const key = this.keyNamed(String(payload?.key ?? '').trim());
    const value = String(payload?.value ?? '');

    if (key.toLowerCase() === 'pw-setchargerpassword') {
      const parsed = parsePasswordChangeValue(value);
      if (!parsed) {
        return { status: 'Rejected' as const };
      }

      if (this.chargerPassword.length > 0 && parsed.oldPassword !== this.chargerPassword) {
        return { status: 'Rejected' as const };
      }

      this.chargerPassword = parsed.newPassword;
      this.configuration.set('PW-SetChargerPassword', { readonly: false, value: '***' });
      return { status: 'Accepted' as const };
    }

    if (key === 'AuthorizationKey') {
      // The password itself is 16 to 20 bytes, of which this is the hexadecimal form
      if (!/^([\da-f]{2}){16,20}$/i.test(value)) return { status: 'Rejected' as const };
      this.auth = { ...this.auth, password: Buffer.from(value, 'hex') };
      this.security?.record('ReconfigurationOfSecurityParameters', 'AuthorizationKey');
      this.reconnectSoon(); // the new password is used from the next connection on
      return { status: 'Accepted' as const };
    }

    if (key === 'SecurityProfile' && this.security) {
      return { status: this.security.changeProfile(value) };
    }

    if (!this.isKeyVisible(key)) {
      return { status: 'NotSupported' as const };
    }
    const cfg = this.configuration.get(key);
    if (!cfg) {
      return { status: 'NotSupported' as const };
    }

    if (cfg.readonly) {
      return { status: 'Rejected' as const };
    }

    const invalid = (NUMERIC_KEYS.includes(key) && !(value.trim() !== '' && Number(value) >= 0 && Number.isFinite(Number(value))))
      || (BOOLEAN_KEYS.includes(key) && !['true', 'false'].includes(value.toLowerCase()))
      || (MEASURAND_KEYS.includes(key) && !this.areMeasurandsSupported(value))
      || (key === 'LightIntensity' && Number(value) > 100)
      || (key === 'ConnectorPhaseRotation' && !value.split(',').every(item => Number(PHASE_ROTATION.exec(item.trim())?.[1]) <= this.connectors.size));
    if (invalid) {
      return { status: 'Rejected' as const };
    }

    cfg.value = BOOLEAN_KEYS.includes(key) ? value.toLowerCase() : value;
    this.applyConfiguration(key, cfg.value);
    return { status: 'Accepted' as const };
  }

  public applyChangeAvailability(payload: { connectorId: number; type: 'Operative' | 'Inoperative' }) {
    const inoperative = payload.type === 'Inoperative';
    const targets = payload.connectorId === 0
      ? [...this.connectors.values()]
      : [...this.connectors.values()].filter(c => c.id === payload.connectorId);
    if (targets.length === 0) {
      return { status: 'Rejected' as const };
    }

    for (const c of targets) this.heldConnectors.delete(c.id);
    if (payload.connectorId === 0) this.stationInoperative = inoperative;
    if (payload.connectorId === 0 && inoperative) this.clearReservation(this.anyConnector);
    let scheduled = false;
    for (const c of targets) {
      const before = this.statesBeforeStationFault;
      const isFaulted = c.state === ConnectorState.Faulted || before?.get(c.id) === ConnectorState.Faulted;
      // OCPP 1.6: a running transaction is not interrupted, the change applies once it ends. A fault stays too.
      if (this.isBusy(c) || isFaulted) {
        c.inoperativeWhenIdle = inoperative;
        scheduled ||= inoperative && !isFaulted;
        continue;
      }
      c.inoperativeWhenIdle = false;
      if (inoperative) this.clearReservation(c);
      if (before) {
        before.set(c.id, inoperative ? ConnectorState.Unavailable : ConnectorState.Available);
        continue;
      }
      if (inoperative === (c.state === ConnectorState.Unavailable)) continue; // nothing changes
      c.state = inoperative ? ConnectorState.Unavailable : this.restingState(c);
      this.stationState = this.deriveStationState();
      void this.safeCall('StatusNotification', this.statusPayload(c.id, c.state));
    }
    if (payload.connectorId === 0) {
      this.stationState = this.deriveStationState();
    }
    void this.syncStationStatus();
    return { status: scheduled ? 'Scheduled' as const : 'Accepted' as const };
  }

  public applyClearCache() {
    this.authorizationCache.clear();
    this.parents.clear();
    return { status: 'Accepted' as const };
  }

  public applySendLocalList(payload: SendLocalList) {
    return { status: this.isLocalListEnabled() ? this.localList.update(payload) : 'NotSupported' as const };
  }

  public applyGetLocalListVersion() {
    return { listVersion: this.isLocalListEnabled() ? this.localList.version : -1 };
  }

  public getLocalList() {
    return { version: this.localList.version, entries: this.localList.list() };
  }

  public async applyTriggerMessage(payload: { requestedMessage: string; connectorId?: number }) {
    if (!payload?.requestedMessage) {
      return { status: 'Rejected' as const, error: 'requestedMessage is required' };
    }
    const { status, send } = this.planTrigger(payload);
    await send?.().catch(() => undefined);
    return status === 'NotImplemented' ? { status, error: 'unsupported_requested_message' } : { status };
  }

  public async applyRemoteStart(payload: RemoteStartPayload) {
    const c = this.connectorForRemoteStart(payload);
    if (!c) {
      return { status: 'Rejected' as const };
    }

    return this.whileStarting(c, async () => {
      if (!await this.authorizeRemote(c, payload.idTag) || !await this.waitForCar(c)) {
        return { status: 'Rejected' as const };
      }
      const started = await this.beginTransaction(c, payload.idTag, this.profileFrom(payload));
      return { status: started ? 'Accepted' as const : 'Rejected' as const };
    });
  }

  public async applyRemoteStop(payload: { transactionId?: number; connectorId?: number }) {
    let c: Connector | undefined;
    if (payload.connectorId) {
      c = this.connectors.get(payload.connectorId);
    } else if (payload.transactionId !== undefined) {
      c = [...this.connectors.values()].find(conn => conn.transactionId === payload.transactionId);
    }

    if (!c || c.transactionId == null) {
      return { status: 'Rejected' as const };
    }

    await this.doStopConnector(c, 'Remote');
    return { status: 'Accepted' as const };
  }

  public async applyReset(payload: { type?: 'Soft' | 'Hard' }) {
    const kind = (payload?.type === 'Soft' ? 'Soft' : 'Hard') as 'Hard' | 'Soft';
    this.reset(kind).catch(e => this.log.error(`Reboot failed: ${e.message}`));
    return { status: 'Accepted' as const };
  }

  public applyUnlockConnector(payload: { connectorId: number }) {
    const c = this.connectors.get(payload.connectorId);
    if (!c || this.fixedCable) return { status: 'NotSupported' as const };
    const fails = this.takeFailure('unlock');
    const wasLocked = c.cableLocked === true;
    c.cableLocked = fails && (wasLocked || c.transactionId != null || c.ev !== undefined);
    if (c.transactionId != null) this.doStopConnector(c, 'UnlockCommand').catch(() => undefined);
    else if (wasLocked && !fails) setImmediate(() => void this.releaseCable(c)); // answer first
    return { status: fails ? 'UnlockFailed' as const : 'Unlocked' as const };
  }

  public applyUpdateFirmware(payload: {
    location: string;
    retrieveDate: string;
    retries?: number;
    retryInterval?: number;
    checksum?: string;
    version?: string;
  }) {
    if (!payload?.location || !payload?.retrieveDate) {
      return { status: 'Rejected' as const, error: 'ProtocolError', message: 'Missing location or retrieveDate' };
    }

    let firmwareUrl: URL;
    try {
      firmwareUrl = new URL(payload.location);
    } catch {
      return { status: 'Rejected' as const, error: 'PropertyConstraintViolation', message: 'Invalid location URL' };
    }

    if (!['http:', 'https:', 'ftp:', 'ftps:'].includes(firmwareUrl.protocol)) {
      return { status: 'Rejected' as const, error: 'NotSupported', message: 'Firmware URL must use HTTP, HTTPS, FTP or FTPS' };
    }

    const allowedHosts = (process.env.FIRMWARE_ALLOWED_HOSTS ?? '')
      .split(',')
      .map(v => v.trim().toLowerCase())
      .filter(Boolean);
    if (allowedHosts.length > 0 && !allowedHosts.includes(firmwareUrl.hostname.toLowerCase())) {
      return { status: 'Rejected' as const, error: 'SecurityError', message: 'Firmware host not allowed' };
    }

    // Off by default: the OCPP 1.6 UpdateFirmware.req has no checksum field
    const requireChecksum = (process.env.FIRMWARE_REQUIRE_CHECKSUM ?? '').toLowerCase() === 'true';
    const checksum = typeof payload.checksum === 'string' ? payload.checksum.trim() : '';
    if (requireChecksum && checksum.length < 8) {
      return { status: 'Rejected' as const, error: 'SecurityError', message: 'Firmware checksum is required' };
    }

    const retrieveDate = new Date(payload.retrieveDate);
    if (Number.isNaN(retrieveDate.getTime())) {
      return { status: 'Rejected' as const, error: 'PropertyConstraintViolation', message: 'Invalid retrieveDate' };
    }

    const targetVersion =
      (typeof payload.version === 'string' && payload.version.trim().length > 0)
        ? payload.version.trim()
        : this.resolveFirmwareVersion(payload.location);

    const pathValidationError = this.isAlfenNg9xx()
      ? this.validateNg9xxFirmwarePath(targetVersion, payload.location)
      : null;
    if (pathValidationError) {
      return { status: 'Rejected' as const, error: 'SecurityError', message: pathValidationError };
    }

    // OCPP does not forbid going back, but this brand does
    if (this.isAlfenNg9xx() && !this.isVersionGreater(targetVersion, this.bootOpts.firmwareVersion)) {
      return { status: 'Rejected' as const, error: 'SecurityError', message: 'Firmware version rollback not allowed' };
    }

    const job: FirmwareJob = {
      location: payload.location,
      retrieveDate: new Date(retrieveDate.getTime() - this.clockOffsetMs),
      version: targetVersion,
      retries: Number.isInteger(payload.retries) && (payload.retries as number) > 0 ? payload.retries : 0,
      retryIntervalMs: Number.isInteger(payload.retryInterval) && (payload.retryInterval as number) > 0
        ? (payload.retryInterval as number) * 1000
        : 0
    };

    const started = this.firmwareManager.start(job);
    return { status: started ? 'Accepted' as const : 'Rejected' as const };
  }

  public applyGetDiagnostics(payload: { location?: string; retries?: number; retryInterval?: number; startTime?: string; stopTime?: string }) {
    if (!payload?.location) {
      return { status: 'Rejected' as const, error: 'ProtocolError', message: 'Missing location' };
    }

    try {
      new URL(payload.location);
    } catch {
      return { status: 'Rejected' as const, error: 'PropertyConstraintViolation', message: 'Invalid location URL' };
    }

    const fileName = `diagnostics-${this.chargerId}-${Date.now()}.log`;

    void this.uploadDiagnostics(payload.location, fileName, payload.retries ?? 0, (payload.retryInterval ?? 0) * 1000);
    return { status: 'Accepted' as const, fileName };
  }

  private async uploadDiagnostics(location: string, fileName: string, retries: number, retryIntervalMs: number): Promise<void> {
    const report = (status: 'Uploading' | 'Uploaded' | 'UploadFailed') => this.diagnosticsStatusNotification(status)
      .catch(e => this.log.warn(`DiagnosticsStatusNotification failed: ${e.message}`));
    this.pendingDiagnostics += 1;
    try {
      await this.pause(0); // answer first
      for (let attempt = 0; ; attempt += 1) {
        void report('Uploading');
        let fails = this.takeFailure('logUpload');
        if (!await this.pause(250)) return;
        if (!fails && this.transferFiles) {
          await this.withWarning('Diagnostics upload', upload(location, fileName, this.messages.transcript())).catch(() => { fails = true; });
        }
        if (!fails || attempt >= retries) return void report(fails ? 'UploadFailed' : 'Uploaded');
        if (!await this.pause(retryIntervalMs)) return;
      }
    } finally {
      this.pendingDiagnostics -= 1;
    }
  }

  public applyReserveNow(payload: { connectorId?: number; expiryDate?: string; idTag?: string; reservationId?: number; parentIdTag?: string }) {
    const { connectorId, expiryDate, idTag, reservationId, parentIdTag } = payload ?? {};
    if (connectorId === undefined || !idTag || !expiryDate || reservationId === undefined) {
      return { status: 'Rejected' as const, error: 'ProtocolError', message: 'Missing required fields' };
    }
    const expiry = Date.parse(expiryDate);
    if (Number.isNaN(expiry)) {
      return { status: 'Rejected' as const, error: 'PropertyConstraintViolation', message: 'Invalid expiryDate' };
    }

    if (connectorId === 0) return this.reserveAnyConnector(reservationId, idTag, parentIdTag, expiry);
    const connector = this.connectors.get(connectorId);
    if (!connector || expiry <= this.now().getTime()) return { status: 'Rejected' as const };

    const replaced = this.reservable().find(c => c.reservationId === reservationId);
    if (this.statesBeforeStationFault || connector.state === ConnectorState.Faulted) return { status: 'Faulted' as const };
    if (connector.state === ConnectorState.Unavailable) return { status: 'Unavailable' as const };
    if (connector !== replaced && (this.isBusy(connector) || connector.state !== ConnectorState.Available)) {
      return { status: 'Occupied' as const };
    }
    if (this.anyConnector.reservationId != null && replaced !== this.anyConnector && !this.othersFree(connector)) {
      return { status: 'Occupied' as const };
    }

    if (replaced && replaced !== connector) this.endReservation(replaced);
    this.setReservation(connector, reservationId, idTag, parentIdTag, expiry);
    if (connector.state !== ConnectorState.Reserved) {
      connector.state = ConnectorState.Reserved;
      this.stationState = this.deriveStationState();
      void this.safeCall('StatusNotification', this.statusPayload(connector.id, ConnectorState.Reserved));
    }
    return { status: 'Accepted' as const };
  }

  private setReservation(c: Reservable, id: number, idTag: string, parentIdTag: string | undefined, expiry: number): void {
    this.clearReservation(c);
    c.reservationId = id;
    c.reservedIdTag = idTag;
    c.reservedParent = parentIdTag;
    c.reservationExpiryAt = expiry;
    this.watchReservation(c);
  }

  private reserveAnyConnector(id: number, idTag: string, parentIdTag: string | undefined, expiry: number):
  { status: 'Accepted' | 'Rejected' | 'Occupied' | 'Faulted' | 'Unavailable'; error?: string; message?: string } {
    if (expiry <= this.now().getTime()) return { status: 'Rejected' as const };
    const all = [...this.connectors.values()];
    if (this.statesBeforeStationFault || all.every(c => c.state === ConnectorState.Faulted)) return { status: 'Faulted' as const };
    if (all.every(c => this.isOutOfOrder(c))) return { status: 'Unavailable' as const };
    const replaced = this.reservable().find(c => c.reservationId === id);
    const hasRoom = all.some(c => c === replaced
      || (c.state === ConnectorState.Available && !this.isBusy(c) && c.reservationId == null));
    if (!hasRoom || (this.anyConnector.reservationId != null && replaced !== this.anyConnector)) return { status: 'Occupied' as const };
    if (replaced) this.endReservation(replaced);
    this.setReservation(this.anyConnector, id, idTag, parentIdTag, expiry);
    void this.showStationReservation();
    return { status: 'Accepted' as const };
  }

  public applyCancelReservation(payload: { reservationId?: number }) {
    if (payload?.reservationId === undefined) {
      return { status: 'Rejected' as const, error: 'ProtocolError', message: 'Missing reservationId' };
    }
    const connector = this.reservable().find(c => c.reservationId === payload.reservationId);
    if (connector) this.endReservation(connector);
    return { status: connector ? 'Accepted' as const : 'Rejected' as const };
  }
}
