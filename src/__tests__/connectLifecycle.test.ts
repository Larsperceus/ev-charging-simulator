import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { Charger, ConnectorState } from '../public.js';

type Reply = Record<string, unknown> | 'error' | 'close';
type Frame = [number, string, ...any[]];

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startCsms(overrides: Record<string, (payload: any) => Reply> = {}) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise(resolve => wss.on('listening', resolve));
  const frames: Frame[] = [];
  const sockets: WebSocket[] = [];
  const defaults: Record<string, Reply> = {
    BootNotification: { status: 'Accepted', interval: 60 },
    Authorize: { idTagInfo: { status: 'Accepted' } },
    StartTransaction: { transactionId: 7, idTagInfo: { status: 'Accepted' } },
  };

  wss.on('connection', ws => {
    sockets.push(ws);
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as Frame;
      frames.push(frame);
      if (frame[0] !== 2) return;
      const reply = overrides[frame[2]]?.(frame[3]) ?? defaults[frame[2]] ?? {};
      if (reply === 'close') ws.terminate();
      else if (reply === 'error') ws.send(JSON.stringify([4, frame[1], 'InternalError', 'nope', {}]));
      else ws.send(JSON.stringify([3, frame[1], reply]));
    });
  });
  cleanups.push(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  const address = wss.address() as { port: number };
  return {
    url: `ws://localhost:${address.port}`,
    count: (action: string) => frames.filter(f => f[0] === 2 && f[2] === action).length,
    replyTo: (id: string) => frames.find(f => f[0] !== 2 && f[1] === id),
    call: (id: string, action: string, payload: object) =>
      sockets[sockets.length - 1].send(JSON.stringify([2, id, action, payload])),
  };
}

function createCharger(csmsUrl: string) {
  const charger = new Charger({ evseId: 'EVSE-LC', csmsUrl });
  cleanups.push(() => charger.shutdown());
  return charger;
}

describe('connect lifecycle', () => {
  it('resolves only once the boot is accepted', async () => {
    const csms = await startCsms();
    const charger = createCharger(csms.url);

    await charger.connect();

    expect(charger.isConnected()).toBe(true);
    expect(charger.getState()).toBe(ConnectorState.Available);
    expect(csms.count('BootNotification')).toBe(1);
  });

  it('rejects when the CSMS is unreachable', async () => {
    const charger = createCharger('ws://localhost:1');
    await expect(charger.connect()).rejects.toThrow(/WebSocket error/);
    expect(charger.isConnected()).toBe(false);
  });

  it('can reconnect right after disconnecting a socket that is still connecting', async () => {
    const csms = await startCsms();
    const charger = createCharger(csms.url);
    const first = charger.connect();
    await charger.disconnect();
    await expect(first).rejects.toThrow(/Disconnected/);

    await charger.reconnect();
    expect(charger.isConnected()).toBe(true);
  });

  it.each(['BootNotification', 'StatusNotification'])('rejects when the socket drops during %s', async action => {
    const csms = await startCsms({ [action]: () => 'close' });
    await expect(createCharger(csms.url).connect()).rejects.toThrow(/WebSocket closed/);
  });

  it('stays silent when the boot is rejected', async () => {
    const csms = await startCsms({ BootNotification: () => ({ status: 'Rejected', interval: 60 }) });
    const charger = createCharger(csms.url);

    await expect(charger.connect()).rejects.toThrow(/Rejected/);

    expect(charger.isConnected()).toBe(false);
    expect(await charger.localStart()).toEqual({ ok: false, reason: 'not_connected' });
    csms.call('rs', 'RemoteStartTransaction', { connectorId: 1, idTag: 'TAG' });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(csms.replyTo('rs')).toBeUndefined();
    expect(csms.count('StartTransaction')).toBe(0);
  });

  it('retries a pending boot after the interval', async () => {
    let boots = 0;
    const csms = await startCsms({
      BootNotification: () => (++boots === 1 ? { status: 'Pending', interval: 0.2 } : { status: 'Accepted', interval: 60 }),
    });
    const charger = createCharger(csms.url);

    await charger.connect();

    expect(boots).toBe(2);
    expect(charger.isConnected()).toBe(true);
  });

  // Vitest fails the run on unhandled rejections, which is what used to kill the process here.
  it('charges on after a CSMS error on StartTransaction, and reports it with transactionId -1', async () => {
    let fail = true;
    const stops: unknown[] = [];
    const csms = await startCsms({
      StartTransaction: () => (fail ? 'error' : { transactionId: 8 }),
      StopTransaction: payload => { stops.push(payload); return {}; },
    });
    const charger = createCharger(csms.url);
    await charger.connect();
    charger.getClient().applyChangeConfiguration({ key: 'TransactionMessageAttempts', value: '1' });

    csms.call('rs', 'RemoteStartTransaction', { connectorId: 1, idTag: 'TAG' });
    await vi.waitFor(() => {
      expect(csms.count('StartTransaction')).toBe(1);
      expect(charger.getState()).toBe(ConnectorState.Charging);
    });
    await charger.stopConnector();
    expect(stops).toMatchObject([{ transactionId: -1 }]);

    fail = false;
    expect(await charger.localStart()).toEqual({ ok: true, transactionId: 8 });
  });

  it('finishes a firmware update when the CSMS errors on status notifications', async () => {
    const csms = await startCsms({ FirmwareStatusNotification: () => 'error' });
    const charger = new Charger({ evseId: 'EVSE-FW', csmsUrl: csms.url, boot: { firmwareVersion: '7.0.0' } });
    cleanups.push(() => charger.shutdown());
    await charger.connect();
    charger.getClient().setFirmwareTimings({ downloadMs: 1, installMs: 1 });

    charger.getClient().applyUpdateFirmware({
      location: 'https://example.test/fw-7.1.0.bin',
      retrieveDate: new Date().toISOString(),
      checksum: 'abcdef123456',
    });

    await vi.waitFor(() => expect(charger.snapshot().firmwareVersion).toBe('7.1.0'));
  });
});
