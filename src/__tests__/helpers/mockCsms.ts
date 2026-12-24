import type { IncomingMessage } from 'node:http';
import { afterEach, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { Charger, type ChargerProperties } from '../../public.js';

/** 'error' answers with a CALLERROR, 'silent' not at all, 'drop' cuts the connection. */
type Reply = object | 'error' | 'silent' | 'drop';
type Call = { action: string; payload: any };

const cleanups: Array<() => Promise<void> | void> = [];

export function registerCleanup(): void {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });
}

/** Starts a CSMS and a charger connected to it. `replies` can be changed during the test. */
export async function setup(
  properties: Partial<ChargerProperties> = {},
  { replies = {}, connect = true }: { replies?: Record<string, Reply | ((payload: any) => Reply)>; connect?: boolean } = {},
) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise(resolve => wss.on('listening', resolve));
  cleanups.push(() => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });

  let socket: WebSocket;
  let transactionId = 100;
  let callId = 1;
  let pings = 0;
  const requests: IncomingMessage[] = [];
  /** What the CSMS really received, in order. */
  const received: Call[] = [];
  const answers = new Map<string, any[]>();

  wss.on('connection', (ws, request) => {
    socket = ws;
    requests.push(request);
    ws.on('ping', () => { pings += 1; });
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      const [type, id, action, payload] = frame;
      if (type !== 2) return void answers.set(id, frame);
      received.push({ action, payload });
      const override = replies[action];
      let reply = typeof override === 'function' ? (override as (p: any) => Reply)(payload) : override;
      if (reply === undefined) {
        reply = {};
        if (action === 'BootNotification') reply = { status: 'Accepted', interval: 60 };
        if (action === 'Authorize') reply = { idTagInfo: { status: 'Accepted' } };
        if (action === 'StartTransaction') reply = { transactionId: transactionId++, idTagInfo: { status: 'Accepted' } };
      }
      if (reply === 'silent') return;
      if (reply === 'drop') ws.terminate();
      else if (reply === 'error') ws.send(JSON.stringify([4, id, 'InternalError', 'nope', {}]));
      else ws.send(JSON.stringify([3, id, reply]));
    });
  });

  const { port } = wss.address() as { port: number };
  const charger = new Charger({
    evseId: 'EVSE-T',
    csmsUrl: `ws://localhost:${port}`,
    meter: { startWh: 0, auto: false },
    ...properties,
  });
  cleanups.push(() => charger.shutdown());
  (charger.getClient() as any).reconnectInterval = 100;
  (charger.getClient() as any).rebootDelayMs = 50;
  if (connect) await charger.connect();

  const of = (action: string): any[] => received.filter(c => c.action === action).map(c => c.payload);
  return {
    charger,
    replies,
    received,
    requests,
    of,
    pings: () => pings,
    drop: () => socket.terminate(),
    sendRaw: (text: string) => socket.send(text),
    /** All reported statuses as "connector:status". */
    statuses: () => of('StatusNotification').map(s => `${s.connectorId}:${s.status}`),
    forget: () => { received.length = 0; },
    state: (id = 1) => charger.getClient().getStateAll().find(c => c.id === id)!,
    async request(action: string, payload: object = {}) {
      const id = `cs-${callId++}`;
      socket.send(JSON.stringify([2, id, action, payload]));
      const frame = await vi.waitFor(() => {
        const answer = answers.get(id);
        if (!answer) throw new Error(`no answer to ${action}`);
        return answer;
      }, 2000);
      return frame[0] === 3 ? frame[2] : { error: frame[2] };
    },
  };
}
