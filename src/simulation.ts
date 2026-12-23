import type { ChargePointErrorCode, ConnectorState, OcppClient, StopTransactionReason } from './ocppClient.js';

export type FaultCode = Exclude<`${ChargePointErrorCode}`, 'NoError'>;

export type FaultOptions = {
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
};

export class SimulationError extends Error {
  constructor(public readonly reason: 'connector_not_found' | 'no_active_transaction', connectorId: number) {
    super(`${reason} (connector ${connectorId})`);
    this.name = 'SimulationError';
  }
}

/** Real-world incidents, expressed as the OCPP behaviour a charge point shows. */
export class ChargerSimulator {
  private ampsBeforeDerating: number | null = null;

  constructor(private readonly client: OcppClient) {}

  /**
   * Mains power fails: the connection dies without a goodbye. After `forMs` the charger boots again
   * and reports the cut-off transactions with reason PowerLoss. Resolves when it is back online.
   */
  public powerLoss({ forMs = 5_000 }: { forMs?: number } = {}): Promise<void> {
    return this.client.losePower(forMs);
  }

  /** Only the network fails: charging continues. Resolves when the charger is back online. */
  public networkLoss({ forMs = 5_000 }: { forMs?: number } = {}): Promise<void> {
    return this.client.dropConnection(forMs);
  }

  /** Any OCPP error code. Ends a running transaction and leaves the connector Faulted. */
  public async fault(errorCode: FaultCode, options: FaultOptions = {}): Promise<void> {
    await this.raise(errorCode, 'Other', options);
  }

  public async overheating(options: OverheatingOptions = {}): Promise<void> {
    const { reduceToAmps, connectorId = 1, recoverAfterMs } = options;
    if (reduceToAmps === undefined) {
      await this.raise('HighTemperature', 'Other', options);
      return;
    }

    if (!(reduceToAmps > 0)) throw new RangeError('reduceToAmps must be greater than 0');
    this.requireConnector(connectorId);
    this.ampsBeforeDerating ??= this.client.getPower().amps;
    this.client.setPower(reduceToAmps);
    await this.client.setConnectorWarning(connectorId, 'HighTemperature' as ChargePointErrorCode, options);
    await this.recover(connectorId, recoverAfterMs);
  }

  /** The emergency button is pressed. The connector stays Faulted until `clearFault()`. */
  public async emergencyStop(options: FaultOptions = {}): Promise<void> {
    await this.raise('OtherError', 'EmergencyStop', { info: 'Emergency stop pressed', ...options });
  }

  /** Ends any fault or overheating on the connector and restores the original power. */
  public async clearFault(connectorId = 1): Promise<void> {
    this.requireConnector(connectorId);
    if (this.ampsBeforeDerating !== null) {
      this.client.setPower(this.ampsBeforeDerating);
      this.ampsBeforeDerating = null;
    }
    await this.client.setConnectorError(connectorId, 'NoError' as ChargePointErrorCode);
  }

  /**
   * The cable is pulled on the EV side. Honours StopTransactionOnEVSideDisconnect:
   * when that is false the transaction stays open in SuspendedEV.
   */
  public async evDisconnects(connectorId = 1): Promise<void> {
    await this.evPauses(connectorId);
    if (this.client.getConfigurationValue('StopTransactionOnEVSideDisconnect') !== 'false') {
      await this.client.stopTransaction(connectorId, 'EVDisconnected');
    }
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

  private async raise(errorCode: FaultCode, reason: StopTransactionReason, options: FaultOptions): Promise<void> {
    const { connectorId = 1, recoverAfterMs, info, vendorErrorCode } = options;
    this.requireConnector(connectorId);
    await this.client.setConnectorError(connectorId, errorCode as ChargePointErrorCode, { reason, info, vendorErrorCode });
    await this.recover(connectorId, recoverAfterMs);
  }

  private async recover(connectorId: number, afterMs: number | undefined): Promise<void> {
    if (afterMs === undefined) return;
    if (await this.client.pause(afterMs)) await this.clearFault(connectorId);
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
