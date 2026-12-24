import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { nativeEngine } from '../nativeEngine.js';
import { loadTest, type LoadTestConfig } from '../public.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function csms() {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise(resolve => wss.on('listening', resolve));
  const ids = new Set<string>();
  wss.on('connection', (ws, req) => ws.on('message', raw => {
    ids.add(req.url!.slice(1));
    const [, id, action] = JSON.parse(raw.toString());
    const idTagInfo = { status: 'Accepted' };
    const reply = { BootNotification: { status: 'Accepted', currentTime: new Date().toISOString(), interval: 60 }, Authorize: { idTagInfo }, StartTransaction: { idTagInfo, transactionId: 1 } };
    ws.send(JSON.stringify([3, id, reply[action as keyof typeof reply] ?? {}]));
  }));
  cleanups.push(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); });
  return { url: `ws://localhost:${(wss.address() as { port: number }).port}`, ids };
}

const quick = { rampUp: 1_000, duration: '1s', session: { minutes: 0.005, pause: 0.1, meterInterval: 0.1 } } satisfies Partial<LoadTestConfig>;

it('has the version of the package', async () => {
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  expect(await readFile('native/Cargo.toml', 'utf8')).toContain(`\nversion = "${version}"`);
});

it('refuses what an engine cannot do', async () => {
  await expect(loadTest({ ...quick, chargers: 1, localAddresses: ['127.0.0.1'] })).rejects.toThrow('localAddresses only works with the native engine');
});

// Needs "npm run build:native"
describe.skipIf(!nativeEngine())('the native engine', () => {
  const native = { engine: 'native' } as const;

  it('runs a config from code and gives the report of the Node.js engine', async () => {
    const { url, ids } = await csms();
    const config: LoadTestConfig = { ...quick, chargers: ['EV-1', { evseId: 'EV-2', connectors: 2 }], csmsUrl: url, thresholds: { errors: 0 } };
    const report = await loadTest(config, native);
    expect(report).toMatchObject({ passed: true, chargers: 2, connected: 2, errorRate: 0 });
    expect(ids).toEqual(new Set(['EV-1', 'EV-2']));
    expect(Object.keys(report).sort()).toEqual(Object.keys(await loadTest(config)).sort());
  });

  it('resolves with a report when the test did not pass, and rejects when it could not run', async () => {
    expect((await loadTest({ ...quick, chargers: 1, csmsUrl: 'ws://127.0.0.1:1' }, native)).passed).toBe(false);
    await expect(loadTest({ ...quick, chargers: 1, duration: '10' }, native)).rejects.toThrow('Invalid duration "10"');
    await expect(loadTest({ ...quick, chargers: 1, thresholds: { violations: 0 } }, native)).rejects.toThrow('Use the engine "node"');
    await expect(loadTest({ chargers: 1, duration: '1s', scenario: async () => {} }, native)).rejects.toThrow('scenario');
    await expect(loadTest('does-not-exist.json', native)).rejects.toThrow('Cannot read does-not-exist.json');
  });
});

// Runs dist/, so after "npm run build"
describe('the command line', () => {
  const cli = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, ['dist/cli.js', ...args], (error, stdout, stderr) => resolve({ code: Number(error?.code ?? 0), stdout, stderr }));
  });

  it('explains itself', async () => {
    expect(await cli('--help')).toMatchObject({ code: 0, stdout: expect.stringContaining('load <load-test.json>') });
    for (const args of [[], ['load'], ['nonsense'], ['load', 'a.json', 'b.json']]) {
      expect(await cli(...args)).toMatchObject({ code: 2, stderr: expect.stringContaining('Usage:') });
    }
    expect(await cli('load', 'a.json', '--engine=fast')).toMatchObject({ code: 2, stderr: expect.stringContaining('Unknown engine "fast"') });
  });

  it.each(nativeEngine() ? ['node', 'native'] : ['node'])('runs a load test with the engine %s', async engine => {
    const { url } = await csms();
    const dir = await mkdtemp(join(tmpdir(), 'cli-'));
    cleanups.push(() => rm(dir, { recursive: true }));
    await writeFile(join(dir, 'chargers.json'), '["EV-1", "EV-2"]');
    await writeFile(join(dir, 'test.json'), JSON.stringify({ ...quick, chargers: './chargers.json', csmsUrl: url }));
    const text = await cli('load', join(dir, 'test.json'), `--engine=${engine}`);
    expect(text).toMatchObject({ code: 0, stdout: expect.stringContaining('Load test PASSED\n\n2 of 2 chargers connected') });
    await writeFile(join(dir, 'test.json'), JSON.stringify({ ...quick, chargers: 1, csmsUrl: url, thresholds: { p50: 0 } }));
    const json = await cli('load', join(dir, 'test.json'), `--engine=${engine}`, '--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout).passed).toBe(false);
  });
});
