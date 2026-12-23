import type express from 'express';
import { ChargePointErrorCode, type ConnectorState } from '../../ocppClient.js';
import { SimulationError, type ChargerSimulator, type FaultCode } from '../../simulation.js';
import { sendError } from '../http/errorResponses.js';

type RequireClientEntry<TEntry> = (req: express.Request, res: express.Response) => TEntry | null;

type ParseOptionalInteger = (
  value: unknown,
  fieldName: string,
  res: express.Response,
  opts?: { min?: number; max?: number },
) => number | undefined | null;

type ParseOptionalFiniteNumber = (
  value: unknown,
  fieldName: string,
  res: express.Response,
  opts?: { min?: number; max?: number },
) => number | undefined | null;

type ParseRequiredString = (value: unknown, fieldName: string, res: express.Response) => string | null;

type SendUnexpectedError = (res: express.Response, route: string, error: unknown) => void;

export function registerControlRoutes<TEntry extends {
  evseId: string;
  client: {
    localStart(connectorId: number, idTag: string): Promise<{ ok: boolean; reason?: string; transactionId?: number | null }>;
    stopConnector(connectorId: number): Promise<{ ok: boolean; reason?: string }>;
    setConnectorStatus(connectorId: number, state: ConnectorState): Promise<void>;
    setPower(amps?: number, volts?: number): void;
    getPower(): { amps: number; volts: number; watts: number };
    disconnectWs(): Promise<void>;
    reconnectWs(): Promise<void>;
    localReset(type: 'Soft' | 'Hard'): Promise<void>;
    simulate: ChargerSimulator;
    getStateAll(): Array<{ id: number; transactionId: number | null }>;
  };
}>(params: {
  app: express.Express;
  requireClientEntry: RequireClientEntry<TEntry>;
  parseOptionalInteger: ParseOptionalInteger;
  parseOptionalFiniteNumber: ParseOptionalFiniteNumber;
  parseRequiredString: ParseRequiredString;
  sendUnexpectedError: SendUnexpectedError;
  getContainerId: () => string;
}) {
  const {
    app,
    requireClientEntry,
    parseOptionalInteger,
    parseOptionalFiniteNumber,
    parseRequiredString,
    sendUnexpectedError,
    getContainerId,
  } = params;

  app.post('/control/start', async (req, res) => {
    const { connectorId, idTag } = req.body ?? {};
    const parsedConnectorId = parseOptionalInteger(connectorId, 'connectorId', res, { min: 1 });
    if (parsedConnectorId === null) return;
    const parsedIdTag =
      idTag == null
        ? 'LOCALTAG'
        : parseRequiredString(idTag, 'idTag', res);
    if (parsedIdTag === null) return;
    const entry = requireClientEntry(req, res);
    if (!entry) return;
    try {
      const result = await entry.client.localStart(parsedConnectorId ?? 1, parsedIdTag);
      res.status(result.ok ? 200 : 422).json(result);
    } catch (error) {
      sendUnexpectedError(res, 'POST /control/start', error);
    }
  });

  app.post('/control/stop', async (req, res) => {
    const { connectorId } = req.body ?? {};
    const parsedConnectorId = parseOptionalInteger(connectorId, 'connectorId', res, { min: 1 });
    if (parsedConnectorId === null) return;
    const entry = requireClientEntry(req, res);
    if (!entry) return;
    try {
      const result = await entry.client.stopConnector(parsedConnectorId ?? 1);
      res.status(result.ok ? 200 : 422).json(result);
    } catch (error) {
      sendUnexpectedError(res, 'POST /control/stop', error);
    }
  });

  app.post('/control/status', async (req, res) => {
    const { connectorId, state } = req.body ?? {};
    const parsedConnectorId = parseOptionalInteger(connectorId, 'connectorId', res, { min: 1 });
    if (parsedConnectorId === null) return;
    const parsedState = parseRequiredString(state, 'state', res);
    if (parsedState === null) return;
    const entry = requireClientEntry(req, res);
    if (!entry) return;
    try {
      await entry.client.setConnectorStatus(parsedConnectorId ?? 1, parsedState as ConnectorState);
      res.status(200).json({ ok: true });
    } catch (error) {
      sendUnexpectedError(res, 'POST /control/status', error);
    }
  });

  app.post('/control/power', (req, res) => {
    const { amps, volts } = req.body ?? {};
    const parsedAmps = parseOptionalFiniteNumber(amps, 'amps', res, { min: 0 });
    if (parsedAmps === null) return;
    const parsedVolts = parseOptionalFiniteNumber(volts, 'volts', res, { min: 0 });
    if (parsedVolts === null) return;
    const entry = requireClientEntry(req, res);
    if (!entry) return;
    entry.client.setPower(
      parsedAmps,
      parsedVolts,
    );
    res.status(200).json({ ok: true, power: entry.client.getPower() });
  });

  app.post('/control/disconnect', async (_req, res) => {
    const entry = requireClientEntry(_req, res);
    if (!entry) return;
    await entry.client.disconnectWs();
    res.status(200).json({ ok: true, evseId: entry.evseId });
  });

  app.post('/control/reconnect', async (_req, res) => {
    const entry = requireClientEntry(_req, res);
    if (!entry) return;
    // Only triggers the attempt; the outcome is visible via the status endpoints
    entry.client.reconnectWs().catch(() => undefined);
    res.status(200).json({ ok: true, evseId: entry.evseId });
  });

  app.post('/control/reset', async (req, res) => {
    const { type = 'Soft' } = req.body ?? {};
    const resetType = type === 'Hard' ? 'Hard' : 'Soft';
    const entry = requireClientEntry(req, res);
    if (!entry) return;

    try {
      await entry.client.localReset(resetType);
      res.status(200).json({
        ok: true,
        resetType,
        evseId: entry.evseId,
        containerId: getContainerId(),
        message: `${resetType} reset initiated`
      });
    } catch (error) {
      sendUnexpectedError(res, 'POST /control/reset', error);
    }
  });

  app.post('/control/simulate/:scenario', async (req, res) => {
    const body = req.body ?? {};
    const connectorId = parseOptionalInteger(body.connectorId, 'connectorId', res, { min: 1 });
    if (connectorId === null) return;
    const forMs = parseOptionalInteger(body.forMs, 'forMs', res, { min: 0 });
    if (forMs === null) return;
    const recoverAfterMs = parseOptionalInteger(body.recoverAfterMs, 'recoverAfterMs', res, { min: 0 });
    if (recoverAfterMs === null) return;
    const reduceToAmps = parseOptionalFiniteNumber(body.reduceToAmps, 'reduceToAmps', res, { min: 0.1 });
    if (reduceToAmps === null) return;

    const { scenario } = req.params;
    const errorCode = body.errorCode;
    if (scenario === 'fault' && (errorCode === 'NoError' || !Object.values(ChargePointErrorCode).includes(errorCode))) {
      sendError(res, 400, 'bad_request', 'errorCode must be an OCPP 1.6 error code other than NoError');
      return;
    }

    const entry = requireClientEntry(req, res);
    if (!entry) return;
    const { simulate } = entry.client;
    const fault = {
      connectorId,
      recoverAfterMs,
      ...(typeof body.info === 'string' ? { info: body.info } : {}),
      ...(typeof body.vendorErrorCode === 'string' ? { vendorErrorCode: body.vendorErrorCode } : {}),
    };
    const scenarios = new Map<string, () => Promise<void>>([
      ['power-loss', () => simulate.powerLoss({ forMs })],
      ['network-loss', () => simulate.networkLoss({ forMs })],
      ['overheating', () => simulate.overheating({ ...fault, reduceToAmps })],
      ['fault', () => simulate.fault(errorCode as FaultCode, fault)],
      ['emergency-stop', () => simulate.emergencyStop(fault)],
      ['clear-fault', () => simulate.clearFault(connectorId)],
      ['ev-disconnect', () => simulate.evDisconnects(connectorId)],
      ['ev-pause', () => simulate.evPauses(connectorId)],
      ['ev-resume', () => simulate.evResumes(connectorId)],
    ]);
    const run = scenarios.get(scenario);
    if (!run) {
      sendError(res, 404, 'unknown_scenario', `Use one of: ${[...scenarios.keys()].join(', ')}`);
      return;
    }

    // Outages and recoveries take a while: answer once the incident has started
    const started = new Promise<'started'>(resolve => setTimeout(() => resolve('started'), 250));
    try {
      const running = run();
      running.catch(() => undefined);
      const outcome = await Promise.race([running, started]);
      res.status(outcome === 'started' ? 202 : 200).json({ ok: true, scenario, evseId: entry.evseId });
    } catch (error) {
      if (error instanceof SimulationError) {
        res.status(422).json({ ok: false, reason: error.reason });
        return;
      }
      sendUnexpectedError(res, 'POST /control/simulate', error);
    }
  });

  app.post('/control/emergency-stop', async (_req, res) => {
    const entry = requireClientEntry(_req, res);
    if (!entry) return;
    try {
      const connectors = entry.client.getStateAll();
      const stopped = [];

      for (const connector of connectors) {
        if (connector.transactionId) {
          const result = await entry.client.stopConnector(connector.id);
          stopped.push({ connectorId: connector.id, stopped: result.ok });
        }
      }

      res.status(200).json({
        ok: true,
        message: 'Emergency stop executed',
        chargerId: entry.evseId,
        evseId: entry.evseId,
        containerId: getContainerId(),
        stopped
      });
    } catch (error) {
      sendUnexpectedError(res, 'POST /control/emergency-stop', error);
    }
  });
}
