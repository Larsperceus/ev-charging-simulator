import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { Charger, SimulationError, type ChargerProperties } from '../public.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(properties: Partial<ChargerProperties> = {}, startTransaction: object = {}) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise(resolve => wss.on('listening', resolve));
  cleanups.push(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  let socket: WebSocket;
  let transactionId = 100;
  let callId = 1;
  const closeCodes: number[] = [];
  const replies = new Map<string, any[]>();
  wss.on('connection', ws => {
    socket = ws;
    ws.on('close', code => closeCodes.push(code));
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      const [type, id, action] = frame;
      if (type !== 2) return void replies.set(id, frame);
      let result: object = {};
      if (action === 'BootNotification') result = { status: 'Accepted', interval: 60 };
      if (action === 'Authorize') result = { idTagInfo: { status: 'Accepted' } };
      if (action === 'StartTransaction') result = { transactionId: transactionId++, ...startTransaction };
      ws.send(JSON.stringify([3, id, result]));
    });
  });

  const { port } = wss.address() as { port: number };
  const charger = new Charger({
    evseId: 'EVSE-QA',
    csmsUrl: `ws://localhost:${port}`,
    power: { amps: 16, volts: 230 },
    meter: { startWh: 0, auto: false },
    ...properties,
  });
  cleanups.push(() => charger.shutdown());
  await charger.connect();

  const send = (action: string, payload: object) => {
    const id = `cs-${callId++}`;
    socket.send(JSON.stringify([2, id, action, payload]));
    return id;
  };
  return {
    charger,
    closeCodes,
    replies,
    send,
    toCharger: (text: string) => socket.send(text),
    sent: (action: string): any[] => charger.messages({ action, dir: 'send' }).map(m => m.payload),
    lastStatus: () => charger.messages({ action: 'StatusNotification' }).at(-1)?.payload,
    state: (id = 1) => charger.getClient().getStateAll().find(c => c.id === id)!,
    async request(action: string, payload: object) {
      const id = send(action, payload);
      return vi.waitFor(() => {
        const reply = replies.get(id);
        if (!reply) throw new Error(`no reply to ${action}`);
        return reply;
      });
    },
  };
}

const minute = 60_000;

describe('waiting and message log', () => {
  it('finds calls that arrive before or after waiting starts, each only once', async () => {
    const t = await setup();
    await t.request('ClearCache', { nr: 1 });
    expect((await t.charger.waitForCall('ClearCache')).payload).toEqual({ nr: 1 });

    const second = t.charger.waitForCall('ClearCache');
    t.send('ClearCache', { nr: 2 });
    expect((await second).payload).toEqual({ nr: 2 });
  });

  it('explains a timeout with the messages that were exchanged', async () => {
    const t = await setup();
    await expect(t.charger.waitForCall('Reset', { timeout: 30 })).rejects.toThrow(/Reset from the CSMS[\s\S]*-> BootNotification/);
    await expect(t.charger.waitForStatus('Charging', { timeout: 30 })).rejects.toThrow(/become Charging, it is Available/);
  });

  it('waits for a status and keeps logs per charger', async () => {
    const t = await setup();
    const other = await setup();
    t.send('RemoteStartTransaction', { connectorId: 1, idTag: 'A' });
    await t.charger.waitForStatus('Charging');

    expect(t.sent('StartTransaction')).toHaveLength(1);
    expect(other.sent('StartTransaction')).toHaveLength(0);
    t.charger.clearMessages();
    expect(t.charger.messages()).toEqual([]);
  });
});

describe('onCall and sendRaw', () => {
  it('replaces a response without running the normal handling, until undone', async () => {
    const t = await setup();
    const undo = t.charger.onCall('RemoteStartTransaction', () => ({ status: 'Rejected' }));
    const start = { connectorId: 1, idTag: 'A' };
    expect((await t.request('RemoteStartTransaction', start))[2]).toEqual({ status: 'Rejected' });
    expect(t.sent('StartTransaction')).toHaveLength(0);

    undo();
    expect((await t.request('RemoteStartTransaction', start))[2]).toEqual({ status: 'Accepted' });
  });

  it('supports errors, unsupported actions, throwing handlers and falling back', async () => {
    const t = await setup();
    t.charger.onCall('ClearCache', { error: { code: 'GenericError', description: 'broken' } });
    t.charger.onCall('SetChargingProfile', { response: { status: 'Accepted' } });
    t.charger.onCall('Reset', () => { throw new Error('oops'); });
    t.charger.onCall('GetConfiguration', () => undefined);

    expect((await t.request('ClearCache', {})).slice(2, 4)).toEqual(['GenericError', 'broken']);
    expect((await t.request('SetChargingProfile', {}))[2]).toEqual({ status: 'Accepted' });
    expect((await t.request('Reset', { type: 'Hard' })).slice(2, 4)).toEqual(['InternalError', 'oops']);
    expect((await t.request('GetConfiguration', {}))[2].configurationKey.length).toBeGreaterThan(5);
  });

  it('delays before the normal handling, and can stay silent', async () => {
    const t = await setup();
    t.charger.onCall('ClearCache', { delayMs: 150 });
    t.charger.onCall('Reset', { noReply: true });
    const reset = t.send('Reset', { type: 'Hard' });
    const start = Date.now();

    expect((await t.request('ClearCache', {}))[2]).toEqual({ status: 'Accepted' });
    expect(Date.now() - start).toBeGreaterThanOrEqual(140);
    expect(t.replies.has(reset)).toBe(false);
    expect(t.charger.isConnected()).toBe(true);
  });

  it('sends raw text', async () => {
    const t = await setup();
    t.charger.sendRaw('[2,"raw-1","Heartbeat",{}]');
    await t.charger.waitForMessage({ dir: 'recv', where: m => m.msgId === 'raw-1' });
  });
});

describe('metering', () => {
  it('gives exact energy and timestamps with fastForward', async () => {
    const t = await setup({ meter: { startWh: 0, auto: false, measurands: ['Energy.Active.Import.Register', 'Power.Active.Import', 'Current.Import', 'Voltage', 'SoC'] } });
    const start = new Date('2026-01-01T20:00:00Z').getTime();
    t.charger.setClock(new Date(start));
    t.charger.setSoC(40);
    await t.charger.localStart();
    await t.charger.fastForward(240);
    await t.charger.stopConnector();

    const [stop] = t.sent('StopTransaction');
    expect(t.sent('StartTransaction')[0].meterStart).toBe(0);
    expect(stop.meterStop).toBe(14_720);
    expect(Math.abs(new Date(stop.timestamp).getTime() - start - 240 * minute)).toBeLessThan(5_000);

    const periodic = t.sent('MeterValues').filter(m => m.meterValue[0].sampledValue[0].context === 'Sample.Periodic');
    expect(periodic).toHaveLength(16);
    expect(periodic[0].meterValue[0].sampledValue.map((s: any) => [s.measurand, s.value, s.unit])).toEqual([
      ['Energy.Active.Import.Register', '0.920', 'kWh'],
      ['Power.Active.Import', '3680', 'W'],
      ['Current.Import', '16', 'A'],
      ['Voltage', '230', 'V'],
      ['SoC', '40', 'Percent'],
    ]);
  });

  it('delivers no energy while the EV is paused', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.charger.simulate.evPauses();
    expect(t.lastStatus()).toMatchObject({ status: 'SuspendedEV' });
    await t.charger.fastForward(60);
    expect(t.charger.getMeterValue()).toBe(0);

    await t.charger.simulate.evResumes();
    await t.charger.fastForward(60);
    expect(t.charger.getMeterValue()).toBe(3_680);
    expect(t.sent('StopTransaction')).toHaveLength(0);
  });

  it('grows exactly without variation in live mode', async () => {
    const t = await setup({ meter: { startWh: 0, variation: 0 } });
    await t.request('ChangeConfiguration', { key: 'MeterValueSampleInterval', value: '0.05' });
    await t.charger.localStart();
    await vi.waitFor(() => expect(t.sent('MeterValues').length).toBeGreaterThanOrEqual(3));
    // 3680 W * 0.05 s = 0.0511 Wh per tick: must accumulate instead of rounding to 0
    const raw = (t.charger.getClient() as any).connectors.get(1).meterValueWh;
    const ticks = raw / (3680 * 0.05 / 3600);
    expect(ticks).toBeCloseTo(Math.round(ticks), 6);
    expect(ticks).toBeGreaterThanOrEqual(3);
  });

  it('refuses unsupported measurands and invalid values', async () => {
    const t = await setup();
    expect((await t.request('ChangeConfiguration', { key: 'MeterValuesSampledData', value: 'Frequency' }))[2]).toEqual({ status: 'Rejected' });
    expect(() => t.charger.setMeterValue(-1)).toThrow(RangeError);
    expect(() => t.charger.setSoC(101)).toThrow(RangeError);
    await expect(t.charger.fastForward(10)).rejects.toThrow('transaction_not_found');
  });
});

describe('cars with a battery', () => {
  const measurands = ['Energy.Active.Import.Register', 'Power.Active.Import', 'SoC'] as const;
  const meter = { startWh: 0, auto: false, measurands: [...measurands] };
  const power = { amps: 16, volts: 230, phases: 3 as const };
  const samples = (payload: any) => Object.fromEntries(payload.meterValue[0].sampledValue.map((s: any) => [s.measurand, s.value]));
  const statuses = (t: Awaited<ReturnType<typeof setup>>) => t.sent('StatusNotification').map(s => s.status);

  it('raises the SoC, suspends at the target and stays occupied until unplugged', async () => {
    const t = await setup({ power, meter });
    const start = Date.parse('2026-01-01T20:00:00Z');
    t.charger.setClock(new Date(start));
    t.charger.clearMessages();
    await t.charger.plugIn({ batteryKwh: 60, soc: 20, targetSoc: 80, maxKw: 11 });
    await t.charger.localStart();
    await t.charger.fastForward(120);
    expect(t.charger.getSoC()).toBe(56.7); // 20% + 22 of 60 kWh

    await t.charger.fastForward(120);
    expect(t.charger.getSoC()).toBe(80);
    expect(t.charger.getMeterValue()).toBe(36_000);
    const suspended = t.sent('StatusNotification').find(s => s.status === 'SuspendedEV');
    // 36 kWh at 11 kW, although that is in the middle of an interval
    expect(Math.abs(Date.parse(suspended.timestamp) - start - (36 / 11) * 60 * minute)).toBeLessThan(5_000);
    expect(samples(t.sent('MeterValues').at(-1))).toEqual({ 'Energy.Active.Import.Register': '36.000', 'Power.Active.Import': '0', SoC: '80' });

    await t.charger.stopConnector();
    await t.charger.unplug();
    expect(statuses(t)).toEqual(['Preparing', 'Charging', 'SuspendedEV', 'Finishing', 'Available']);
    expect(t.charger.getSoC()).toBeUndefined();
  });

  it('takes less power when nearly full', async () => {
    const t = await setup({ power, meter });
    await t.charger.plugIn({ batteryKwh: 60, soc: 90, maxKw: 10 });
    await t.charger.localStart();
    expect(t.state().watts).toBe(5_500);
    await t.charger.fastForward(24 * 60);
    expect(t.charger.getSoC()).toBe(100);
    expect(t.charger.getMeterValue()).toBe(6_000);
  });

  it('is limited by the charger and by the phases of the car', async () => {
    const t = await setup({ power, meter });
    await t.charger.plugIn({ maxKw: 50, phases: 1 });
    await t.charger.localStart();
    expect(t.state().watts).toBe(3_680);
    expect(t.charger.getPower().watts).toBe(11_040);
  });

  it('suspends a full car right away and resumes after energy was used', async () => {
    const t = await setup({ power, meter });
    await t.charger.plugIn({ soc: 80, targetSoc: 80 });
    await t.charger.localStart();
    expect(t.state()).toMatchObject({ state: 'SuspendedEV', transactionId: 100 });
    t.charger.setSoC(70);
    await t.charger.simulate.evResumes();
    await t.charger.fastForward(15);
    expect(t.charger.getSoC()).toBeGreaterThan(70);
  });

  it('suspends in live mode too', async () => {
    const t = await setup({ power, meter: { startWh: 0, variation: 0 } });
    await t.request('ChangeConfiguration', { key: 'MeterValueSampleInterval', value: '0.05' });
    await t.charger.plugIn({ batteryKwh: 0.01, soc: 50, targetSoc: 60, maxKw: 10 });
    await t.charger.localStart();
    await t.charger.waitForStatus('SuspendedEV');
    expect(t.charger.getMeterValue()).toBe(1);
  });

  it('unplugging ends the transaction and frees the connector', async () => {
    const t = await setup({ power, meter });
    await t.charger.plugIn();
    await expect(t.charger.plugIn()).rejects.toThrow('ev_already_connected');
    await t.charger.localStart();
    await t.charger.unplug();
    expect(t.sent('StopTransaction')[0]).toMatchObject({ reason: 'EVDisconnected' });
    expect(t.state().state).toBe('Available');
    await t.charger.plugIn();
    expect(t.state().state).toBe('Preparing');
  });

  it('starts remotely on the connector where the car is, and keeps the car through a power loss', async () => {
    const t = await setup({ connectors: 2, power, meter });
    await t.charger.plugIn({ soc: 30 }, 2);
    await t.request('RemoteStartTransaction', { idTag: 'A' });
    await t.charger.waitForStatus('Charging', { connectorId: 2 });
    await t.charger.simulate.powerLoss({ forMs: 20 });
    expect(t.state(1).state).toBe('Available');
    expect(t.state(2)).toMatchObject({ state: 'Finishing', soc: 30 });
    expect((await t.charger.localStart(2)).ok).toBe(true);
  });

  it('refuses impossible cars', async () => {
    const t = await setup();
    await expect(t.charger.plugIn({ soc: 120 })).rejects.toThrow(RangeError);
    await expect(t.charger.plugIn({ batteryKwh: 0 })).rejects.toThrow(RangeError);
    expect(t.state().state).toBe('Available');
  });
});

describe('phases and temperature', () => {
  const power = { amps: 16, volts: 230, phases: 3 as const };

  it('sends values per phase and continues on two phases after a phase loss', async () => {
    const t = await setup({ power, meter: { startWh: 0, auto: false, measurands: ['Power.Active.Import', 'Power.Offered', 'Current.Import', 'Current.Offered', 'Voltage'] } });
    await t.charger.localStart();
    const values = async () => {
      await t.charger.fastForward(15);
      return t.sent('MeterValues').at(-1).meterValue[0].sampledValue.map((s: any) => [s.measurand, s.phase, s.value]);
    };
    expect(await values()).toEqual([
      ['Power.Active.Import', undefined, '11040'],
      ['Power.Offered', undefined, '11040'],
      ['Current.Import', 'L1', '16'], ['Current.Import', 'L2', '16'], ['Current.Import', 'L3', '16'],
      ['Current.Offered', undefined, '16'],
      ['Voltage', 'L1-N', '230'], ['Voltage', 'L2-N', '230'], ['Voltage', 'L3-N', '230'],
    ]);

    await t.charger.simulate.phaseLoss('L2');
    expect(t.lastStatus()).toMatchObject({ status: 'Charging', errorCode: 'UnderVoltage', info: 'Phase L2 lost' });
    const afterLoss = await values();
    expect(afterLoss[0][2]).toBe('7360');
    expect(afterLoss.filter((v: any) => v[1]?.startsWith('L2')).map((v: any) => v[2])).toEqual(['0', '0']);

    await t.charger.simulate.clearFault();
    expect((await values())[0][2]).toBe('11040');
  });

  it('gives a single-phase car no power when its phase is lost', async () => {
    const t = await setup({ power });
    await t.charger.plugIn({ phases: 1, maxKw: 7 });
    await t.charger.localStart();
    await t.charger.simulate.phaseLoss('L1');
    await t.charger.fastForward(60);
    expect(t.charger.getMeterValue()).toBe(0);
  });

  it('refuses a phase the charger does not have', async () => {
    const t = await setup();
    await expect(t.charger.simulate.phaseLoss('L2')).rejects.toThrow(RangeError);
    expect(t.lastStatus()).toMatchObject({ errorCode: 'NoError' });
  });

  it('shows the temperature climbing before it faults', async () => {
    const t = await setup({ meter: { startWh: 0, auto: false, measurands: ['Temperature'] } });
    await t.charger.localStart();
    await t.charger.simulate.overheating({ temperature: 100, rampMs: 40 });
    const temperatures = t.sent('MeterValues').map(m => Number(m.meterValue[0].sampledValue[0].value));
    expect(temperatures).toEqual([40, 55, 70, 85, 100]);
    expect(t.state().state).toBe('Faulted');
    await t.charger.simulate.clearFault();
    expect(t.charger.getClient().getTemperature()).toBe(25);
  });
});

describe('incidents', () => {
  it('power loss: abrupt disconnect, then StopTransaction with PowerLoss after booting', async () => {
    const t = await setup({ connectors: 2 });
    await t.charger.localStart(2);
    t.charger.setMeterValue(5_000, 2);
    t.charger.clearMessages();

    const back = t.charger.simulate.powerLoss({ forMs: 200 });
    expect(t.charger.isConnected()).toBe(false);
    await vi.waitFor(() => expect(t.closeCodes).toEqual([1006]));
    expect(t.charger.messages()).toEqual([]);
    await back;

    const actions = t.charger.messages({ dir: 'send' }).map(m => m.action);
    expect(actions).toEqual(['BootNotification', 'StopTransaction', 'StatusNotification', 'StatusNotification', 'StatusNotification']);
    expect(t.sent('StopTransaction')[0]).toMatchObject({ transactionId: 100, meterStop: 5_000, reason: 'PowerLoss' });
    expect(t.state(2)).toMatchObject({ state: 'Available', transactionId: null });
  });

  it('network loss: the transaction survives', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.charger.simulate.networkLoss({ forMs: 50 });

    expect(t.charger.isConnected()).toBe(true);
    expect(t.lastStatus()).toMatchObject({ status: 'Charging' });
    expect(t.sent('StopTransaction')).toHaveLength(0);
  });

  it('keeps metering during a network loss but not during a power loss', async () => {
    const t = await setup({ power: { amps: 1000, volts: 1000 }, meter: { startWh: 0, variation: 0 } });
    await t.request('ChangeConfiguration', { key: 'MeterValueSampleInterval', value: '0.02' });
    await t.charger.localStart();

    const network = t.charger.simulate.networkLoss({ forMs: 200 });
    const before = t.charger.getMeterValue();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(t.charger.getMeterValue()).toBeGreaterThan(before);
    await network;

    const power = t.charger.simulate.powerLoss({ forMs: 200 });
    const atLoss = t.charger.getMeterValue();
    await power;
    expect(t.charger.getMeterValue()).toBe(atLoss);
  });

  it('an outage ends early on shutdown and does not reconnect', async () => {
    const t = await setup();
    const outage = t.charger.simulate.powerLoss({ forMs: 60_000 });
    await t.charger.shutdown();
    await outage;
    expect(t.sent('BootNotification')).toHaveLength(1);
  });

  it('can be reconnected manually during an outage', async () => {
    const t = await setup();
    const outage = t.charger.simulate.networkLoss({ forMs: 60_000 });
    await t.charger.disconnect();
    await outage;
    expect(t.charger.isConnected()).toBe(false);
    await t.charger.reconnect();
    expect(t.charger.isConnected()).toBe(true);
  });

  it('overheating: faults, blocks new sessions and recovers', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.charger.simulate.overheating();

    expect(t.sent('StopTransaction')[0]).toMatchObject({ reason: 'Other' });
    expect(t.lastStatus()).toMatchObject({ status: 'Faulted', errorCode: 'HighTemperature' });
    expect(await t.charger.localStart()).toEqual({ ok: false, reason: 'connector_unavailable' });
    expect((await t.request('RemoteStartTransaction', { connectorId: 1, idTag: 'A' }))[2]).toEqual({ status: 'Rejected' });

    await t.charger.simulate.clearFault();
    expect(t.lastStatus()).toMatchObject({ status: 'Available', errorCode: 'NoError' });
    expect((await t.charger.localStart()).ok).toBe(true);
  });

  it('overheating with derating: keeps charging slower and restores the power', async () => {
    const t = await setup();
    await t.charger.localStart();
    const incident = t.charger.simulate.overheating({ reduceToAmps: 6, recoverAfterMs: 100 });

    await vi.waitFor(() => expect(t.lastStatus()).toMatchObject({ status: 'Charging', errorCode: 'HighTemperature' }));
    expect(t.charger.getPower(1).amps).toBe(6);
    await incident;

    expect(t.charger.getPower(1).amps).toBe(16);
    expect(t.lastStatus()).toMatchObject({ status: 'Charging', errorCode: 'NoError' });
    expect(t.state().transactionId).toBe(100);
  });

  it('a session that ends while derated frees the connector', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.charger.simulate.overheating({ reduceToAmps: 6 });
    await t.charger.stopConnector();
    expect(t.state().state).toBe('Available');
  });

  it('fault: reports code and details on the given connector only', async () => {
    const t = await setup({ connectors: 2 });
    await t.charger.simulate.fault('GroundFailure', { connectorId: 2, info: 'RCD', vendorErrorCode: 'E42' });
    expect(t.lastStatus()).toMatchObject({ connectorId: 2, status: 'Faulted', errorCode: 'GroundFailure', info: 'RCD', vendorErrorCode: 'E42' });
    expect(t.state(1).state).toBe('Available');
    await expect(t.charger.simulate.fault('GroundFailure', { connectorId: 9 })).rejects.toThrow(SimulationError);
  });

  it('emergency stop and EV disconnect use their own stop reasons', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.charger.simulate.emergencyStop();
    expect(t.state().state).toBe('Faulted');
    await t.charger.simulate.clearFault();
    await t.charger.localStart();
    await t.charger.simulate.evDisconnects();

    expect(t.sent('StopTransaction').map(p => p.reason)).toEqual(['EmergencyStop', 'EVDisconnected']);
    expect(t.state().state).toBe('Available');
    await expect(t.charger.simulate.evPauses()).rejects.toThrow('no_active_transaction');
  });

  it('EV disconnect keeps the transaction when configured that way', async () => {
    const t = await setup();
    await t.request('ChangeConfiguration', { key: 'StopTransactionOnEVSideDisconnect', value: 'false' });
    await t.charger.localStart();
    await t.charger.simulate.evDisconnects();
    expect(t.state()).toMatchObject({ state: 'SuspendedEV', transactionId: 100 });
  });
});

describe('OCPP 1.6 corrections', () => {
  it('reports Reserved and passes the reservationId on start', async () => {
    const t = await setup();
    const reservation = { connectorId: 1, expiryDate: new Date(Date.now() + minute).toISOString(), idTag: 'A', reservationId: 5 };
    expect((await t.request('ReserveNow', reservation))[2]).toEqual({ status: 'Accepted' });
    expect(t.lastStatus()).toMatchObject({ status: 'Reserved' });
    expect(await t.charger.localStart(1, 'B')).toEqual({ ok: false, reason: 'reservation_conflict' });
    expect((await t.charger.localStart(1, 'A')).ok).toBe(true);
    expect(t.sent('StartTransaction')[0]).toMatchObject({ reservationId: 5 });
  });

  it('refuses a reservation on a faulted connector', async () => {
    const t = await setup();
    await t.charger.simulate.fault('ReaderFailure');
    const reservation = { connectorId: 1, expiryDate: new Date(Date.now() + minute).toISOString(), idTag: 'A', reservationId: 5 };
    expect((await t.request('ReserveNow', reservation))[2]).toEqual({ status: 'Faulted' });
  });

  it('stops a transaction whose idTag is refused by StartTransaction', async () => {
    const t = await setup({}, { idTagInfo: { status: 'Blocked' } });
    expect(await t.charger.localStart()).toEqual({ ok: false, reason: 'authorize_rejected' });
    expect(t.sent('StopTransaction')[0]).toMatchObject({ transactionId: 100, reason: 'DeAuthorized' });
    expect(t.state().state).toBe('Available');
  });

  it('suspends it instead when StopTransactionOnInvalidId is false', async () => {
    const t = await setup({}, { idTagInfo: { status: 'Expired' } });
    await t.request('ChangeConfiguration', { key: 'StopTransactionOnInvalidId', value: 'false' });
    await t.charger.localStart();
    expect(t.state()).toMatchObject({ state: 'SuspendedEVSE', transactionId: 100 });
  });
});

describe('POST /control/simulate', () => {
  it('runs scenarios over HTTP', async () => {
    process.env.NODE_ENV = 'test';
    const { app, setTestClients } = await import('../index.js');
    const t = await setup();
    setTestClients([{ evseId: 'EVSE-QA', client: t.charger.getClient() } as any]);
    const post = (scenario: string, body: object = {}) =>
      request(app).post(`/control/simulate/${scenario}`).send({ evseId: 'EVSE-QA', ...body });

    await post('ev-pause').expect(422, { ok: false, reason: 'no_active_transaction' });
    await post('fault').expect(400);
    await post('fault', { errorCode: 'Nonsense' }).expect(400);
    await post('meteor-strike').expect(404);
    await post('fault', { errorCode: 'OverVoltage' }).expect(200);
    expect(t.lastStatus()).toMatchObject({ status: 'Faulted', errorCode: 'OverVoltage' });
    await post('clear-fault').expect(200);
    await post('phase-loss').expect(400);
    const car = (path: string, body: object = {}) =>
      request(app).post(`/control/${path}`).send({ evseId: 'EVSE-QA', ...body });
    await car('plug-in', { soc: 200 }).expect(400);
    await car('plug-in', { soc: 50 }).expect(200);
    await car('plug-in').expect(422, { ok: false, reason: 'ev_already_connected' });
    const meters = await request(app).get('/meters').query({ evseId: 'EVSE-QA' }).expect(200);
    expect(meters.body.meters[0]).toMatchObject({ state: 'Preparing', soc: 50, currentPower: 0 });
    await car('power', { shared: true, amps: 20 }).expect(200);
    const limited = await car('power', { connectorId: 1, amps: 10 }).expect(200);
    expect(limited.body.power).toMatchObject({ amps: 10, watts: 2300 });
    await car('power', { connectorId: 1, volts: 400 }).expect(400);
    await car('power', { connectorId: 1, amps: 0 }).expect(400);
    await car('power', { connectorId: 9, amps: 10 }).expect(422);
    await car('unplug', { connectorId: 9 }).expect(422);
    await car('fast-forward', { minutes: 60 }).expect(422);
    await car('fast-forward').expect(400);
    await car('fast-forward', { minutes: 0 }).expect(400);
    await car('fast-forward', { minutes: 1e9 }).expect(400);
    await car('start').expect(200);
    const forwarded = await car('fast-forward', { minutes: 60 }).expect(200);
    expect(forwarded.body.connectors[0].soc).toBeGreaterThan(50);
    await car('stop').expect(200);
    await car('unplug').expect(200);

    await post('power-loss', { forMs: 600 }).expect(202);
    expect(t.charger.isConnected()).toBe(false);
    await vi.waitFor(() => expect(t.charger.isConnected()).toBe(true), 3000);
  });
});
