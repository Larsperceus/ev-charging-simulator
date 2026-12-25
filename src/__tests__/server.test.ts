import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

const discovery = vi.hoisted(() => ({ mdns: vi.fn(), ssdp: vi.fn(), stop: vi.fn() }));
vi.mock('../discovery/alfenMdns.js', () => ({ startMdns: discovery.mdns }));
vi.mock('../discovery/alfenSsdp.js', () => ({ startAlfenSsdp: discovery.ssdp }));

/** What someone types in the terminal, in this order. */
const typed = vi.hoisted(() => ({ answers: [] as string[], questions: [] as string[] }));
vi.mock('node:readline/promises', () => ({
  createInterface: () => ({
    question: async (text: string) => {
      typed.questions.push(text);
      if (typed.answers.length === 0) throw new Error(`No answer for: ${text}`);
      return typed.answers.shift()!;
    },
    close: () => undefined,
  }),
}));

const projectDir = process.cwd();
const argv = [...process.argv];
const cleanups: Array<() => unknown> = [];
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'server-'));
  process.chdir(dir);
  vi.resetModules();
  vi.stubEnv('NODE_ENV', 'test');
  for (const mock of [discovery.mdns, discovery.ssdp]) mock.mockReset().mockReturnValue({ stop: discovery.stop });
  discovery.stop.mockReset();
  typed.answers = [];
  typed.questions = [];
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.argv = [...argv];
  process.chdir(projectDir);
  await rm(dir, { recursive: true, force: true });
});

const freePort = () => new Promise<number>(resolve => {
  const server = createServer().listen(0, () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});

async function csms() {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise(resolve => wss.on('listening', resolve));
  const calls: Array<{ url: string; authorization?: string; action: string; payload: any }> = [];
  wss.on('connection', (ws, req) => ws.on('message', raw => {
    const [type, id, action, payload] = JSON.parse(raw.toString());
    if (type !== 2) return;
    calls.push({ url: req.url!, authorization: req.headers.authorization, action, payload });
    ws.send(JSON.stringify([3, id, action === 'BootNotification' ? { status: 'Accepted', interval: 60, currentTime: new Date().toISOString() }
      : action === 'Authorize' || action === 'StartTransaction' ? { idTagInfo: { status: 'Accepted' }, transactionId: 1 } : {}]));
  }));
  cleanups.push(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); });
  return { calls, url: `ws://localhost:${(wss.address() as { port: number }).port}` };
}

/** Starts the server like `ev-charging-simulator start` does. */
async function start(config: object | null, env: Record<string, string> = {}) {
  if (config) await writeFile('evse-config.json', JSON.stringify(config));
  const port = await freePort();
  for (const [key, value] of Object.entries({ PORT: String(port), HOST: '127.0.0.1', ...env })) vi.stubEnv(key, value);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const known = new Set([...process.listeners('SIGTERM'), ...process.listeners('SIGINT')]);
  const server = await import('../index.js');
  const signal = process.listeners('SIGTERM').find(listener => !known.has(listener)) as () => Promise<void>;
  let stopped = false;
  const stop = async () => { stopped = true; await signal(); };
  cleanups.push(async () => {
    if (!stopped) await stop();
    for (const name of ['SIGTERM', 'SIGINT'] as const) {
      for (const listener of process.listeners(name)) if (!known.has(listener)) process.removeListener(name, listener);
    }
  });
  await server.startServer();
  const url = `http://127.0.0.1:${port}`;
  return { url, exit, stop, post: (path: string, body: object = {}, headers = {}) => fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } }) };
}

describe('the server', () => {
  it('starts the chargers of evse-config.json with all their settings', async () => {
    const { url: csmsUrl, calls } = await csms();
    const t = await start({ evses: [
      { evseId: 'EV-1', csmsUrl, connectors: 2, power: { amps: 10, volts: 200 }, meter: { startWh: 5_000, auto: false }, fixedCable: true, auth: { password: 'secret' } },
      { evseId: 'EV-2', csmsUrl },
    ] }, { CSMS_PASSWORD: 'for-all' });
    await vi.waitFor(() => expect(calls.filter(c => c.action === 'BootNotification')).toHaveLength(2));
    const login = (id: string) => Buffer.from(calls.find(c => c.url.endsWith(id))!.authorization!.split(' ')[1], 'base64').toString();
    expect([login('EV-1'), login('EV-2')]).toEqual(['EV-1:secret', 'EV-2:for-all']);

    const unlock = await (await t.post('/ocpp/cs/unlock-connector', { evseId: 'EV-1', connectorId: 1 })).json();
    expect(unlock.result).toEqual({ status: 'NotSupported' });
    await t.post('/ocpp/cs/remote-start', { evseId: 'EV-1', connectorId: 1, idTag: 'CARD' });
    await vi.waitFor(() => expect(calls.find(c => c.action === 'StartTransaction')?.payload.meterStart).toBe(5_000));
    expect(discovery.mdns).not.toHaveBeenCalled(); // not on the network
    await t.stop();
    expect(t.exit).toHaveBeenCalledWith(0);
    await t.stop();
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it('wants the API_SECRET for everything that changes something', async () => {
    const { url: csmsUrl } = await csms();
    const t = await start({ evses: [{ evseId: 'EV-1', csmsUrl }] }, { API_SECRET: 'top-secret' });
    await vi.waitFor(async () => expect((await fetch(`${t.url}/status`)).status).toBe(200));
    expect((await t.post('/control/disconnect')).status).toBe(401);
    expect((await t.post('/control/disconnect', {}, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await t.post('/control/disconnect', {}, { authorization: 'Bearer top-secret' })).status).toBe(200);
  });

  it('announces itself when it is open to the network, and stops doing so', async () => {
    const { url: csmsUrl } = await csms();
    // Mocked, so that a test never opens a port to the network
    const { Server } = await import('node:net');
    const listen = Server.prototype.listen;
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: any, ...args: any[]) {
      return (listen as any).apply(this, args.map(arg => (arg === '0.0.0.0' ? '127.0.0.1' : arg)));
    } as any);
    const t = await start({ evses: [{ evseId: 'EV-1', csmsUrl }, { evseId: 'EV-2', csmsUrl }] }, { HOST: '0.0.0.0' });
    await vi.waitFor(() => expect(discovery.ssdp).toHaveBeenCalled());
    expect(discovery.mdns.mock.calls[0][0]).toMatchObject({ chargerIds: ['EV-1', 'EV-2'] });
    expect(discovery.ssdp.mock.calls[0][0]).toMatchObject({ chargerIds: ['EV-1', 'EV-2'], scheme: 'http' });
    await t.stop();
    expect(discovery.stop).toHaveBeenCalledTimes(2);
  });

  it('exits with an error without chargers', async () => {
    const t = await start(null);
    expect(t.exit).toHaveBeenCalledWith(1);
  });
});

describe('the setup of the packaged program', () => {
  beforeEach(() => {
    Object.assign(process, { pkg: {} });
    const tty = [process.stdin, process.stdout].map(stream => ({ stream, was: Object.getOwnPropertyDescriptor(stream, 'isTTY') }));
    for (const { stream } of tty) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    cleanups.push(() => {
      delete (process as { pkg?: unknown }).pkg;
      for (const { stream, was } of tty) {
        if (was) Object.defineProperty(stream, 'isTTY', was);
        else delete (stream as { isTTY?: boolean }).isTTY;
      }
    });
  });
  const run = async () => (await import('../bootstrap/initializeRuntime.js')).initializeRuntime();

  it('asks for everything, and again after a wrong answer', async () => {
    typed.answers = ['', 'CP', '0', '3', 'four', '1', '2', 'maybe', 'yes', 'pass-word'];
    const runtime = await run();
    expect(typed.answers).toEqual([]);
    expect(runtime.entries.map(e => [e.evseId, e.connectors])).toEqual([['CP_1', 1], ['CP_2', 1], ['CP_3', 1]]);
    expect(runtime).toMatchObject({
      containerId: 'CP', brandName: 'alfen', apiLoginPasswordProtected: true, apiLoginPassword: 'pass-word',
      bootOpts: { chargePointModel: 'NG910-60023', chargePointVendor: 'Alfen', firmwareVersion: '7.2.0-4362' },
    });
  });

  it('has defaults, and can think of a password', async () => {
    typed.answers = ['CP', '', '', '', 'y', ''];
    const runtime = await run();
    expect(runtime.entries.map(e => [e.evseId, e.connectors])).toEqual([['CP', 2]]);
    expect(runtime.bootOpts).toMatchObject({ chargePointModel: 'NG920-61002', firmwareVersion: '7.3.0-4377' });
    expect(runtime.apiLoginPassword).toMatch(/^[A-Za-z2-9]{14}$/);
  });

  it('offers the files of evse-config, and takes a firmware version that is not in the list', async () => {
    await mkdir('evse-config');
    await writeFile('evse-config/a.json', JSON.stringify({ evseIds: ['FILE-1', 'FILE-2'] }));
    await writeFile('evse-config/b.json', '{}');
    typed.answers = ['9', '1'];
    expect((await run()).entries.map(e => e.evseId)).toEqual(['FILE-1', 'FILE-2']);

    typed.answers = ['2', 'CP', '1', 'double', '9.9.9-custom', 'no'];
    expect(await run()).toMatchObject({ containerId: 'CP', connectors: 2, apiLoginPasswordProtected: false, bootOpts: { firmwareVersion: '9.9.9-custom' } });
    typed.answers = ['3', 'CP', '1', 's', '', 'n'];
    expect(await run()).toMatchObject({ containerId: 'CP', connectors: 1 });
  });

  it('needs a terminal', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    await expect(run()).rejects.toThrow('requires a terminal');
  });

  it('prefers the password from the environment', async () => {
    vi.stubEnv('ACE_LOGIN_PASSWORD', ' from-env ');
    typed.answers = ['CP', '', '', '', 'no'];
    expect(await run()).toMatchObject({ apiLoginPasswordProtected: true, apiLoginPassword: 'from-env' });
  });
});

describe('command line', () => {
  it('chooses the brand', async () => {
    await writeFile('evse-config.json', JSON.stringify(['EV-1']));
    const { initializeRuntime } = await import('../bootstrap/initializeRuntime.js');
    for (const args of [['--brand=peblar'], ['--brand', 'peblar']]) {
      process.argv = [...argv.slice(0, 2), ...args, '--evse-ids=IGNORED'];
      const runtime = await initializeRuntime();
      expect(runtime.brandProfile?.name.toLowerCase()).toContain('peblar');
      expect(runtime.entries.map(e => e.evseId)).toEqual(['EV-1']);
    }
  });

  it('reads a list of chargers', async () => {
    const { parseEvseIds } = await import('../bootstrap/cliArgs.js');
    expect(parseEvseIds(['--evse-ids=A, B,,C'])).toEqual(['A', 'B', 'C']);
    expect(parseEvseIds(['--evse-ids', 'A,B'])).toEqual(['A', 'B']);
    expect(parseEvseIds(['--evse-ids'])).toEqual([]);
  });
});
