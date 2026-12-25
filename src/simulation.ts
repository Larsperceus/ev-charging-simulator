import type { FailureStep } from './security.js';
import type { ChargePointErrorCode, ConnectorState, OcppClient, Phase, StopTransactionReason } from './ocppClient.js';

export const NORMAL_TEMPERATURE = 25;

export type FaultCode = Exclude<`${ChargePointErrorCode}`, 'NoError'>;

export type FaultOptions = {
  /** 0 is the station itself: all connectors become unusable. Default 1. */
  connectorId?: number;
  /** Free text sent along in the StatusNotification. */
  info?: string;
  vendorErrorCode?: string;
  /** Clear the fault after this time; the promise then resolves after recovery. */
  recoverAfterMs?: number;
};

export type OverheatingOptions = Omit<FaultOptions, 'info'> & {
  /** Keep charging at this lower current and only report the error code, instead of faulting. */
  reduceToAmps?: number;
  /** Peak temperature in Celsius. Default 90. */
  temperature?: number;
  /** Let the temperature climb over this time first, sending MeterValues along the way. Default 0. */
  rampMs?: number;
};

export class SimulationError extends Error {
  constructor(public readonly reason: 'connector_not_found' | 'no_active_transaction', connectorId: number) {
    super(`${reason} (connector ${connectorId})`);
    this.name = 'SimulationError';
  }
}

/** Real-world incidents, expressed as the OCPP behaviour a charge point shows. */
export class ChargerSimulator {
  constructor(private readonly client: OcppClient) {}

  /**
   * Mains power fails: the connection dies without a goodbye. After `forMs` the charger boots again
   * and reports the cut-off transactions with reason PowerLoss. With `backupPower` it still stops them
   * before it goes down. Resolves when it is back online.
   */
  public powerLoss({ forMs = 5_000, backupPower = false }: { forMs?: number; backupPower?: boolean } = {}): Promise<void> {
    return this.client.losePower(forMs, backupPower);
  }

  /** Only the network fails: charging continues. Resolves when the charger is back online. */
  public networkLoss({ forMs = 5_000 }: { forMs?: number } = {}): Promise<void> {
    return this.client.dropConnection(forMs);
  }

  /** The charger restarts by itself: it stops its transactions with reason Reboot and boots again. Resolves when it is back online. */
  public reboot({ forMs = 5_000 }: { forMs?: number } = {}): Promise<void> {
    return this.client.reboot(forMs);
  }

  /** Lets the next firmware download, signature check, installation, log upload, reset or unlock fail, once or more often. */
  public failNext(step: FailureStep, times = 1): void {
    this.client.failNext(step, times);
  }

  /** Any OCPP error code. Ends a running transaction and leaves the connector Faulted. */
  public async fault(errorCode: FaultCode, options: FaultOptions = {}): Promise<void> {
    await this.raise(errorCode, 'Other', options);
  }

  public async overheating(options: OverheatingOptions = {}): Promise<void> {
    const { reduceToAmps, connectorId = 1, recoverAfterMs, temperature = 90, rampMs = 0 } = options;
    if (reduceToAmps !== undefined && !(reduceToAmps > 0)) throw new RangeError('reduceToAmps must be greater than 0');
    this.requireTarget(connectorId);
    if (!await this.heatUp(connectorId, temperature, rampMs)) return;
    if (reduceToAmps === undefined) {
      await this.raise('HighTemperature', 'Other', options);
      return;
    }

    this.client.setDerating(connectorId, reduceToAmps);
    await this.client.setConnectorWarning(connectorId, 'HighTemperature' as ChargePointErrorCode, options);
    await this.recover(connectorId, recoverAfterMs);
  }

  /**
   * One phase of a three-phase supply fails, for one connector or with connectorId 0 for all of them.
   * Charging continues on the remaining phases, reported as UnderVoltage. A single-phase car on the lost phase gets no power at all.
   */
  public async phaseLoss(phase: Phase, options: FaultOptions = {}): Promise<void> {
    const { connectorId = 1, recoverAfterMs } = options;
    this.requireTarget(connectorId);
    this.client.losePhase(phase, connectorId);
    await this.client.setConnectorWarning(
      connectorId, 'UnderVoltage' as ChargePointErrorCode, { info: `Phase ${phase} lost`, ...options });
    await this.recover(connectorId, recoverAfterMs);
  }

  /** The emergency button is pressed. The connector stays Faulted until `clearFault()`. */
  public async emergencyStop(options: FaultOptions = {}): Promise<void> {
    await this.raise('OtherError', 'EmergencyStop', { info: 'Emergency stop pressed', ...options });
  }

  /** Ends any fault on the connector and restores the original power, phases and temperature. */
  public async clearFault(connectorId = 1): Promise<void> {
    this.requireTarget(connectorId);
    this.client.setDerating(connectorId);
    this.client.restorePhases(connectorId);
    for (const id of this.targets(connectorId)) this.client.setTemperature(NORMAL_TEMPERATURE, id);
    await this.client.setConnectorError(connectorId, 'NoError' as ChargePointErrorCode);
  }

  /**
   * The cable is pulled on the EV side. Honours StopTransactionOnEVSideDisconnect:
   * when that is false the transaction stays open in SuspendedEV.
   */
  public async evDisconnects(connectorId = 1): Promise<void> {
    this.requireTransaction(connectorId);
    await this.client.unplug(connectorId);
  }

  /** The EV stops drawing current, e.g. because the battery is full. The transaction stays open. */
  public async evPauses(connectorId = 1): Promise<void> {
    this.requireTransaction(connectorId);
    await this.client.setConnectorStatus(connectorId, 'SuspendedEV' as ConnectorState);
  }

  public async evResumes(connectorId = 1): Promise<void> {
    this.requireTransaction(connectorId);
    await this.client.setConnectorStatus(connectorId, 'Charging' as ConnectorState);
  }

  /** The car feeds this much power back to the grid (V2G), within the limits of the charger. 0 lets it charge again. */
  public async evExports(kw: number, connectorId = 1): Promise<void> {
    this.requireTransaction(connectorId);
    await this.client.setExport(kw * 1000, connectorId);
  }

  /** Returns false when cut short by shutdown(). */
  private async heatUp(connectorId: number, target: number, rampMs: number): Promise<boolean> {
    const steps = 5;
    const targets = this.targets(connectorId);
    const start = this.client.getTemperature(targets[0]);
    for (let step = 1; rampMs > 0 && step < steps; step += 1) {
      for (const id of targets) {
        this.client.setTemperature(start + ((target - start) * step) / steps, id);
        if (this.requireConnector(id).transactionId != null) {
          await this.client.sendMeterValues(id).catch(() => undefined);
        }
      }
      if (!await this.client.pause(rampMs / (steps - 1))) return false;
    }
    for (const id of targets) this.client.setTemperature(target, id);
    return true;
  }

  private async raise(errorCode: FaultCode, reason: StopTransactionReason, options: FaultOptions): Promise<void> {
    const { connectorId = 1, recoverAfterMs, info, vendorErrorCode } = options;
    this.requireTarget(connectorId);
    await this.client.setConnectorError(connectorId, errorCode as ChargePointErrorCode, { reason, info, vendorErrorCode });
    await this.recover(connectorId, recoverAfterMs);
  }

  private async recover(connectorId: number, afterMs: number | undefined): Promise<void> {
    if (afterMs === undefined) return;
    if (await this.client.pause(afterMs)) await this.clearFault(connectorId);
  }

  private requireTarget(connectorId: number): void {
    if (connectorId !== 0) this.requireConnector(connectorId);
  }

  private targets(connectorId: number): number[] {
    return connectorId === 0 ? this.client.getStateAll().map(c => c.id) : [connectorId];
  }

  private requireConnector(connectorId: number) {
    const connector = this.client.getStateAll().find(c => c.id === connectorId);
    if (!connector) throw new SimulationError('connector_not_found', connectorId);
    return connector;
  }

  private requireTransaction(connectorId: number): void {
    if (this.requireConnector(connectorId).transactionId == null) {
      throw new SimulationError('no_active_transaction', connectorId);
    }
  }
}
