import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { Charger, ConnectorState, type ChargerProperties } from '../public.js';
import { loadBrandProfiles, selectBrandProfile, type BrandProfile } from '../brandProfiles.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(properties: Partial<ChargerProperties> = {}, brandProfile: BrandProfile | null = null) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise(resolve => wss.on('listening', resolve));
  cleanups.push(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  let socket: WebSocket;
  let nextTransactionId = 100;
  let nextCallId = 1;
  const calls: Array<{ action: string; payload: any }> = [];
  const replies = new Map<string, any[]>();
  wss.on('connection', ws => {
    socket = ws;
    ws.on('message', raw => {
      const [type, id, action, payload] = JSON.parse(raw.toString());
      if (type !== 2) {
        replies.set(id, JSON.parse(raw.toString()));
        return;
      }
      calls.push({ action, payload });
      let result: object = {};
      if (action === 'BootNotification') result = { status: 'Accepted', interval: 60 };
      if (action === 'Authorize') result = { idTagInfo: { status: 'Accepted' } };
      if (action === 'StartTransaction') result = { transactionId: nextTransactionId++ };
      ws.send(JSON.stringify([3, id, result]));
    });
  });

  const { port } = wss.address() as { port: number };
  const charger = new Charger(
    { evseId: 'EVSE-B', csmsUrl: `ws://localhost:${port}`, ...properties },
    { brandProfile },
  );
  cleanups.push(() => charger.shutdown());
  const client = charger.getClient() as any;
  client.reconnectInterval = 100;
  client.rebootDelayMs = 50;
  await charger.connect();

  return {
    charger,
    calls,
    of: (action: string) => calls.filter(c => c.action === action).map(c => c.payload),
    drop: () => socket.terminate(),
    states: () => charger.getClient().getStateAll().map(c => c.state),
    async request(action: string, payload: object) {
      const id = `cs-${nextCallId++}`;
      socket.send(JSON.stringify([2, id, action, payload]));
      return vi.waitFor(() => {
        const reply = replies.get(id);
        if (!reply) throw new Error(`no reply to ${action}`);
        return reply;
      });
    },
  };
}

describe('reconnect and reset', () => {
  it('reports real connector states and resumes meter values after a dropped connection', async () => {
    const t = await setup({ connectors: 2 });
    await t.request('ChangeConfiguration', { key: 'MeterValueSampleInterval', value: '0.05' });
    await t.charger.localStart(2);
    t.calls.length = 0;

    t.drop();
    await vi.waitFor(() => expect(t.charger.isConnected()).toBe(false));
    await t.charger.simulate.fault('WeakSignal', { connectorId: 1 });

    await vi.waitFor(() => expect(t.of('StatusNotification')).toHaveLength(1), 3000);
    // OCPP-J: no second boot, and only the status that changed in the meantime
    expect(t.of('BootNotification')).toEqual([]);
    expect(t.of('StatusNotification')).toMatchObject([{ connectorId: 1, errorCode: 'WeakSignal' }]);
    await vi.waitFor(() => expect(t.of('MeterValues')[0]).toMatchObject({ connectorId: 2, transactionId: 100 }));
  });

  it('comes back with the running transaction after disconnect() and reconnect()', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.charger.disconnect();
    expect(t.charger.isConnected()).toBe(false);

    await t.charger.reconnect();

    expect(t.of('BootNotification')).toHaveLength(1);
    expect(t.charger.getState()).toBe(ConnectorState.Charging);
    await t.charger.stopConnector();
    expect(t.of('StopTransaction')).toMatchObject([{ transactionId: 100 }]);
  });

  it('reports a transaction cut off by a hard reset after the restart', async () => {
    const t = await setup();
    await t.charger.localStart();
    t.calls.length = 0;

    await t.request('Reset', { type: 'Hard' });

    await vi.waitFor(() => expect(t.of('StopTransaction')).toMatchObject([{ transactionId: 100, reason: 'HardReset' }]), 3000);
    const boot = t.calls.findIndex(c => c.action === 'BootNotification');
    expect(boot).toBeGreaterThanOrEqual(0);
    expect(t.calls.findIndex(c => c.action === 'StopTransaction')).toBeGreaterThan(boot);
    expect(t.states()).toEqual(['Available']);
  });

  it('keeps an inoperative connector unavailable across a reset', async () => {
    const t = await setup({ connectors: 2 });
    await t.request('ChangeAvailability', { connectorId: 1, type: 'Inoperative' });

    await t.request('Reset', { type: 'Soft' });

    await vi.waitFor(() => expect(t.of('BootNotification')).toHaveLength(2), 3000);
    expect(t.states()).toEqual(['Unavailable', 'Available']);
  });

  it('stays offline when shut down during a reset', async () => {
    const t = await setup();
    const reset = t.charger.getClient().localReset('Hard');
    await vi.waitFor(() => expect(t.charger.isConnected()).toBe(false));
    await t.charger.shutdown();
    await reset;
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(t.of('BootNotification')).toHaveLength(1);
  });
});

describe('starting transactions', () => {
  it('rejects a remote start on a charging connector', async () => {
    const t = await setup();
    await t.charger.localStart();

    expect((await t.request('RemoteStartTransaction', { connectorId: 1, idTag: 'B' }))[2]).toEqual({ status: 'Rejected' });
    expect(t.of('StartTransaction')).toHaveLength(1);
  });

  it('allows only one of two simultaneous starts', async () => {
    const t = await setup();
    const results = await Promise.all([t.charger.localStart(1, 'A'), t.charger.localStart(1, 'B')]);

    expect(results).toEqual([{ ok: true, transactionId: 100 }, { ok: false, reason: 'already_charging' }]);
    expect(t.of('StartTransaction')).toHaveLength(1);
  });

  it('picks a free connector when none is given', async () => {
    const t = await setup({ connectors: 2 });
    await t.charger.localStart(1);

    expect((await t.request('RemoteStartTransaction', { idTag: 'B' }))[2]).toEqual({ status: 'Accepted' });
    await vi.waitFor(() => expect(t.of('StartTransaction')[1]).toMatchObject({ connectorId: 2 }));
  });
});

describe('ChangeAvailability during a transaction', () => {
  it('is scheduled and applied when the transaction ends', async () => {
    const t = await setup({ connectors: 2 });
    await t.charger.localStart(1);

    expect((await t.request('ChangeAvailability', { connectorId: 0, type: 'Inoperative' }))[2]).toEqual({ status: 'Scheduled' });
    expect(t.states()).toEqual(['Charging', 'Unavailable']);
    expect(t.of('StopTransaction')).toHaveLength(0);

    await t.charger.stopConnector(1);
    expect(t.states()).toEqual(['Unavailable', 'Unavailable']);
    expect(t.of('StatusNotification').slice(-2)).toMatchObject([
      { connectorId: 1, status: 'Unavailable' },
      { connectorId: 0, status: 'Unavailable' },
    ]);
  });

  it('can be cancelled with Operative', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.request('ChangeAvailability', { connectorId: 1, type: 'Inoperative' });

    expect((await t.request('ChangeAvailability', { connectorId: 1, type: 'Operative' }))[2]).toEqual({ status: 'Accepted' });
    await t.charger.stopConnector(1);
    expect(t.states()).toEqual(['Available']);
  });
});

describe('advertised capabilities', () => {
  it('accepts a standard UpdateFirmware on a non-Alfen charger', async () => {
    const t = await setup();
    t.charger.getClient().setFirmwareTimings({ downloadMs: 100, installMs: 1 });
    const update = { location: 'https://example.test/fw-2.0.0.bin', retrieveDate: new Date().toISOString() };

    expect((await t.request('UpdateFirmware', update)).slice(0, 1).concat((await t.request('UpdateFirmware', update))[0])).toEqual([3, 4]);
    await vi.waitFor(() => expect(t.charger.snapshot().firmwareVersion).toBe('2.0.0'));
  });

  it('advertises only what it implements', async () => {
    const t = await setup({ connectors: 2 });
    const [, , config] = await t.request('GetConfiguration', { key: ['SupportedFeatureProfiles', 'NumberOfConnectors'] });

    expect(config.configurationKey.map((k: any) => k.value)).toEqual(['Core,FirmwareManagement,LocalAuthListManagement,RemoteTrigger,Reservation,SmartCharging', '2']);
    expect((await t.request('DataTransfer', { vendorId: 'X' }))[2]).toEqual({ status: 'UnknownVendorId' });
  });

  it('exposes the same standard keys for the strict Alfen profile', async () => {
    const t = await setup({}, selectBrandProfile(await loadBrandProfiles(), 'alfen'));
    const [, , config] = await t.request('GetConfiguration', { key: ['SupportedFeatureProfiles', 'NumberOfConnectors'] });

    expect(config.unknownKey).toEqual([]);
    expect(config.configurationKey[0].value).toBe('Core,FirmwareManagement,LocalAuthListManagement,RemoteTrigger,Reservation,SmartCharging');
  });
});
