import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { formatLoadReport, loadTest, type LoadTestConfig } from '../public.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Behaviour = { delayMs?: Record<string, number>; replies?: Record<string, object | 'error'>; refuse?: string | (() => boolean) };

/** A CSMS that follows OCPP 1.6, unless told otherwise. */
async function csms({ delayMs = {}, replies = {}, refuse }: Behaviour = {}) {
  const wss = new WebSocketServer({ port: 0, verifyClient: ({ req }: any) => !(typeof refuse === 'function' ? refuse() : refuse && req.url.includes(refuse)) });
  await new Promise(resolve => wss.on('listening', resolve));
  const calls: Array<{ id: string; action: string; payload: any; at: number }> = [];
  let transactionId = 1;
  wss.on('connection', (ws, req) => ws.on('message', raw => {
    const [type, id, action, payload] = JSON.parse(raw.toString());
    if (type !== 2) return;
    calls.push({ id: req.url!.slice(1), action, payload, at: Date.now() });
    const idTagInfo = { status: 'Accepted' };
    const currentTime = new Date().toISOString();
    const reply = replies[action] ?? ({
      BootNotification: { status: 'Accepted', currentTime, interval: 60 }, Heartbeat: { currentTime },
      Authorize: { idTagInfo }, StartTransaction: { idTagInfo, transactionId: transactionId++ },
    } as Record<string, object>)[action] ?? {};
    const answer = JSON.stringify(reply === 'error' ? [4, id, 'InternalError', 'broken', {}] : [3, id, reply]);
    setTimeout(() => ws.send(answer), delayMs[action] ?? 0);
  }));
  cleanups.push(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); });
  return { url: `ws://localhost:${(wss.address() as { port: number }).port}`, calls, of: (action: string) => calls.filter(c => c.action === action) };
}

const quick = { rampUp: 1_000, duration: '1s', session: { minutes: 0.005, pause: 0.1, meterInterval: 0.1 } } satisfies Partial<LoadTestConfig>;

describe('loadTest', () => {
  it('lets every connector run sessions and measures the CSMS', async () => {
    const { url, of } = await csms({ delayMs: { Authorize: 100 } });
    const report = await loadTest({
      ...quick, chargers: 5, csmsUrl: url, defaults: { connectors: 2 },
      session: { ...quick.session, idTags: ['A', 'B'] }, thresholds: { p99: 1_000, errors: 0, violations: 0 },
    });
    expect(report).toMatchObject({ passed: true, exceeded: [], chargers: 5, connected: 5, errorRate: 0, errors: [], violations: [] });
    expect(report.sessions.completed).toBeGreaterThanOrEqual(10);
    expect(report.actions.Authorize.p50).toBeGreaterThanOrEqual(95);
    expect(report.actions.Authorize.p50).toBeLessThan(200);
    expect(report.actions.StatusNotification.p50).toBeLessThan(80);
    expect(report.actions.MeterValues.count).toBeGreaterThan(10);
    expect(report.connections).toMatchObject({ count: 5, failed: 0 });
    // Nothing is left open, and both cards and connectors were used
    expect(of('StopTransaction')).toHaveLength(of('StartTransaction').length);
    expect(new Set(of('StartTransaction').map(c => c.payload.idTag))).toEqual(new Set(['A', 'B']));
    expect(new Set(of('StartTransaction').map(c => c.payload.connectorId))).toEqual(new Set([1, 2]));
    expect(formatLoadReport(report)).toMatch(/^Load test PASSED\n\n5 of 5 chargers connected/);
  });

  it('starts the chargers gradually', async () => {
    const { url, of } = await csms();
    await loadTest({ ...quick, chargers: 6, rampUp: 10, duration: '200ms', csmsUrl: url });
    const boots = of('BootNotification');
    expect(boots).toHaveLength(6);
    expect(boots[5].at - boots[0].at).toBeGreaterThan(400);
  });

  it('fails when a threshold is exceeded, and tells why', async () => {
    const { url } = await csms({
      refuse: 'BAD', delayMs: { StatusNotification: 60 }, replies: { StartTransaction: 'error', Heartbeat: {}, Authorize: { idTagInfo: {  status: 'Accepted', extra: 1 } } },
    });
    const report = await loadTest({
      ...quick, chargers: ['OK-1', 'BAD-1'], csmsUrl: url, thresholds: { p95: 20, errors: 0.01, violations: 0, p50: 5_000 },
    });
    expect(report.passed).toBe(false);
    expect(report.exceeded.map(line => line.split(' ')[0])).toEqual(['p95', 'errors', 'violations']);
    expect(report).toMatchObject({ connected: 1, sessions: { completed: 0 }, connections: { count: 2, failed: 1 } });
    const problems = report.errors.map(e => e.problem);
    expect(problems).toContain('StartTransaction: the CSMS answered with an error');
    expect(problems.some(p => p.startsWith('connect: '))).toBe(true);
    expect(problems.some(p => p.startsWith('session: '))).toBe(true);
    expect(report.violations[0].problem).toBe('Authorize answer: idTagInfo.extra is not part of OCPP 1.6');
    expect(formatLoadReport(report)).toContain('Load test FAILED\n  p95 is ');
  });

  it.each([
    ['networkLoss', []], ['powerLoss', ['PowerLoss']], ['reboot', ['Reboot']],
  ] as const)('takes chargers away with a %s and measures their return', async (type, reasons) => {
    const { url, of } = await csms({ delayMs: { BootNotification: 60 } });
    const report = await loadTest({
      ...quick, chargers: 10, csmsUrl: url, duration: '2s', session: { minutes: 1, meterInterval: 0.1 },
      events: [{ at: '500ms', type, share: 0.4, for: '300ms' }], thresholds: { errors: 0, recovery: 1_000 },
    });
    expect(report).toMatchObject({ passed: true, exceeded: [], errors: [], sessions: { failed: 0 } });
    expect(report.events).toMatchObject([{ type, at: '500ms', recovery: { count: 4, failed: 0 } }]);
    if (type !== 'networkLoss') expect(report.events[0].recovery.p50).toBeGreaterThan(50);
    expect(report.events[0].recovery.max).toBeLessThan(290); // without the time they were away
    expect(of('BootNotification')).toHaveLength(type === 'networkLoss' ? 10 : 14);
    // Cut off sessions start again; without that, charging goes on
    expect(of('StartTransaction')).toHaveLength(type === 'networkLoss' ? 10 : 14);
    expect(of('StopTransaction')).toHaveLength(of('StartTransaction').length);
    expect(new Set(of('StopTransaction').map(c => c.payload.reason))).toEqual(new Set(['Local', ...reasons]));
    expect(formatLoadReport(report)).toMatch(new RegExp(`back after ${type} at 500ms +4 +0 `));
  });

  it('fails when chargers do not come back, or not fast enough', async () => {
    let connections = 0;
    const { url } = await csms({ delayMs: { BootNotification: 100 }, refuse: () => (connections += 1) === 5 });
    const report = await loadTest({
      ...quick, chargers: 2, csmsUrl: url, duration: '2s', thresholds: { recovery: 20 },
      events: [{ at: '1s', type: 'powerLoss', for: '100ms' }, { at: '300ms', type: 'reboot', for: '50ms', share: 0.5 }],
    });
    expect(report.events.map(e => [e.at, e.recovery.failed])).toEqual([['300ms', 0], ['1s', 1]]);
    expect(report.exceeded[0]).toMatch(/^recovery from the reboot at 300ms took .* ms, the limit is 20 ms$/);
    expect(report.exceeded[1]).toBe('1 of 2 chargers did not come back after the powerLoss at 1s');
    expect(report.errors.some(e => e.problem.startsWith('connect again: '))).toBe(true);
  });

  it('never passes without a CSMS', async () => {
    const report = await loadTest({ ...quick, chargers: 1, duration: '100ms', csmsUrl: 'ws://localhost:1' });
    expect(report.passed).toBe(false);
    expect(report.exceeded).toEqual(['not a single request reached the CSMS']);
    expect(report.errorRate).toBe(1);
  });

  it('runs your own scenario, and stops waiting at the end', async () => {
    const { url, of } = await csms();
    const seen = new Set<number>();
    const start = Date.now();
    const report = await loadTest({
      chargers: 3, rampUp: 1_000, duration: '500ms', csmsUrl: url,
      scenario: async (charger, { wait, index }) => {
        seen.add(index);
        await charger.localStart();
        await wait(60_000);
        await charger.stopConnector();
      },
    });
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(seen).toEqual(new Set([1, 2, 3]));
    expect(report.sessions).toEqual({ completed: 3, failed: 0 });
    expect(of('StopTransaction')).toHaveLength(3);
  });

  it('reads the test and a plain list of chargers from JSON', async () => {
    const { url, of } = await csms();
    const dir = await mkdtemp(join(tmpdir(), 'load-'));
    cleanups.push(() => rm(dir, { recursive: true }));
    await writeFile(join(dir, 'chargers.json'), JSON.stringify(['EV-1', { evseId: 'EV-2', connectors: 2 }]));
    const file = join(dir, 'load-test.json');
    await writeFile(file, JSON.stringify({ ...quick, chargers: './chargers.json', csmsUrl: url }));
    expect((await loadTest(file)).passed).toBe(true);
    expect(new Set(of('BootNotification').map(c => c.id))).toEqual(new Set(['EV-1', 'EV-2']));
  });

  it('refuses settings that would silently do nothing', async () => {
    const run = (config: object) => loadTest({ chargers: 1, duration: '1s', ...config } as LoadTestConfig);
    await expect(run({ treshold: {} })).rejects.toThrow('Unknown setting "treshold" in the load test config');
    await expect(run({ thresholds: { P95: 1 } })).rejects.toThrow('Unknown setting "P95" in the load test thresholds');
    await expect(run({ thresholds: { p95: '500' } })).rejects.toThrow('thresholds.p95 must be a number');
    await expect(run({ duration: '10' })).rejects.toThrow('Invalid duration "10"');
    await expect(run({ rampUp: 0 })).rejects.toThrow('rampUp must be a number greater than 0');
    await expect(run({ thresholds: { recovery: 1 } })).rejects.toThrow('thresholds.recovery needs events');
    for (const [events, problem] of [
      [[{ at: '1ms', type: 'fire' }], 'events[0].type must be one of networkLoss, powerLoss, reboot'],
      [[{ at: '1ms', type: 'reboot', share: 20 }], 'events[0].share must be at most 1'],
      [[{ at: '1ms', type: 'reboot', until: '1s' }], 'Unknown setting "until" in the load test event'],
      [[{ at: '1ms', type: 'reboot' }], 'The reboot at 1ms must be over before the end'],
      [[{ at: '2ms', type: 'reboot', for: '1ms' }, { at: '1ms', type: 'powerLoss', for: '5ms' }], 'The powerLoss at 1ms is not over when the next event starts'],
    ] as const) await expect(run({ events })).rejects.toThrow(problem);
    await expect(run({ session: {}, scenario: async () => {} })).rejects.toThrow('either session or scenario');
  });
});
