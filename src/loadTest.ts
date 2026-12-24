import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Charger } from './charger.js';
import { runNative } from './nativeEngine.js';
import { createPool, type PoolList, type PoolOptions } from './pool.js';
import { logger } from './utils/logger.js';

export type LoadSession = {
  /** How long a session takes, in real time. Default 5. */
  minutes?: number;
  /** Seconds between MeterValues. Default 10. */
  meterInterval?: number;
  /** Seconds between two sessions, spread randomly by half of it either way. Default 5. */
  pause?: number;
  /** Divided over the connectors. A CSMS may refuse a card that is already charging somewhere. */
  idTags?: string[];
};

export type LoadThresholds = {
  /** Response times over all requests, in milliseconds. */
  p50?: number;
  p95?: number;
  p99?: number;
  /** Part of the requests, connections and sessions that may fail: 0.01 is 1%. */
  errors?: number;
  /** How often the CSMS may break the rules of OCPP 1.6. */
  violations?: number;
};

export type LoadContext = {
  /** Waits, but no longer than the test lasts. */
  wait(ms: number): Promise<void>;
  /** The number of this charger, starting at 1. */
  index: number;
  /** True once the time is up: finish what you are doing. */
  readonly ended: boolean;
};

export type LoadTestConfig = {
  /** A number, a list or a config file. In a JSON test, the path is relative to that test. */
  chargers: PoolList;
  csmsUrl?: string;
  /** Properties for all chargers. */
  defaults?: PoolOptions['defaults'];
  /** New chargers per second. Default 50. */
  rampUp?: number;
  /** How long to go on once all chargers have started, e.g. '90s', '10m' or '1h'. */
  duration: string;
  /** What every connector does, over and over. */
  session?: LoadSession;
  /** Your own behaviour per charger instead of `session`, over and over. Only in code. */
  scenario?: (charger: Charger, context: LoadContext) => Promise<unknown>;
  thresholds?: LoadThresholds;
  /** IP addresses of this computer to divide the chargers over. Only for the native engine. */
  localAddresses?: string[];
};

/** 'node' can do everything. 'native' is a program in Rust: less memory and processor time, but only fixed sessions. */
export type LoadEngine = 'node' | 'native';

export type LoadTestOptions = {
  /** Default 'node'. */
  engine?: LoadEngine;
  /** Show the progress of the native engine on stderr. Default false. */
  progress?: boolean;
};

export type LoadTimings = { count: number; failed: number; p50: number; p95: number; p99: number; max: number };
export type Occurrence = { problem: string; count: number };

export type LoadReport = {
  passed: boolean;
  /** The thresholds that were exceeded. */
  exceeded: string[];
  chargers: number;
  /** The most chargers that were connected at the same time. */
  connected: number;
  seconds: number;
  requestsPerSecond: number;
  errorRate: number;
  sessions: { completed: number; failed: number };
  /** Response times of the CSMS in milliseconds. */
  requests: LoadTimings;
  /** Until the CSMS accepted the BootNotification. */
  connections: LoadTimings;
  actions: Record<string, LoadTimings>;
  /** What went wrong, most frequent first. */
  errors: Occurrence[];
  violations: Occurrence[];
  /** How far this computer fell behind. When high, the response times say more about it than about the CSMS. */
  simulatorDelayMs: number;
};

const KEYS = {
  config: ['chargers', 'csmsUrl', 'defaults', 'rampUp', 'duration', 'session', 'scenario', 'thresholds', 'localAddresses'],
  session: ['minutes', 'meterInterval', 'pause', 'idTags'],
  thresholds: ['p50', 'p95', 'p99', 'errors', 'violations'],
};
const UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
const FINISH_MS = 15_000;
const BUSY_MS = 100;

/** Response times in buckets of 2%, so a long test does not need more memory. */
class Timings {
  private readonly buckets = new Map<number, number>();
  private count = 0;
  private failed = 0;
  private max = 0;

  public add(ms: number, ok: boolean): void {
    this.count += 1;
    if (!ok) this.failed += 1;
    this.max = Math.max(this.max, ms);
    const bucket = Math.round(Math.log(Math.max(ms, 0.01)) / Math.log(1.02));
    this.buckets.set(bucket, (this.buckets.get(bucket) ?? 0) + 1);
  }

  public summary(): LoadTimings {
    const sorted = [...this.buckets].sort(([a], [b]) => a - b);
    const percentile = (part: number) => {
      let left = Math.ceil(this.count * part);
      for (const [bucket, count] of sorted) {
        left -= count;
        if (left <= 0) return round(Math.min(this.max, 1.02 ** bucket));
      }
      return 0;
    };
    return { count: this.count, failed: this.failed, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: round(this.max) };
  }
}

class Tally {
  private readonly counts = new Map<string, number>();

  public add(problem: string): void {
    this.counts.set(problem, (this.counts.get(problem) ?? 0) + 1);
  }

  public list(): Occurrence[] {
    return [...this.counts].map(([problem, count]) => ({ problem, count })).sort((a, b) => b.count - a.count);
  }
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function parseDuration(value: string): number {
  const [, amount, unit] = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(value)) ?? [];
  const ms = Number(amount) * UNITS[unit];
  if (!(ms > 0)) throw new Error(`Invalid duration "${value}". Use for example "90s", "10m" or "1h"`);
  return ms;
}

/** A typo would otherwise silently switch off a threshold. */
function checkKeys(name: keyof typeof KEYS, value: object | undefined): void {
  const unknown = Object.keys(value ?? {}).find(key => !KEYS[name].includes(key));
  if (unknown) throw new Error(`Unknown setting "${unknown}" in the load test ${name}. Known: ${KEYS[name].join(', ')}`);
}

function checkNumber(name: string, value: number | undefined, minimum: number, exclusive = false): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || (exclusive && value === minimum)) {
    throw new RangeError(`${name} must be a number ${exclusive ? 'greater than' : 'of at least'} ${minimum}`);
  }
}

async function readConfig(source: string | LoadTestConfig): Promise<LoadTestConfig> {
  let config = source as LoadTestConfig;
  if (typeof source === 'string') {
    config = JSON.parse(await readFile(source, 'utf8')) as LoadTestConfig;
    if (typeof config.chargers === 'string') config.chargers = resolve(dirname(source), config.chargers);
  }
  checkKeys('config', config);
  checkKeys('session', config.session);
  checkKeys('thresholds', config.thresholds);
  if ('localAddresses' in config) throw new Error('localAddresses only works with the native engine');
  if (config.chargers === undefined) throw new Error('A load test needs chargers');
  if (config.session && config.scenario) throw new Error('Use either session or scenario');
  checkNumber('rampUp', config.rampUp, 0, true);
  checkNumber('session.minutes', config.session?.minutes, 0, true);
  checkNumber('session.meterInterval', config.session?.meterInterval, 0, true);
  checkNumber('session.pause', config.session?.pause, 0);
  for (const [name, value] of Object.entries(config.thresholds ?? {})) checkNumber(`thresholds.${name}`, value, 0);
  return config;
}

/**
 * Lets many chargers use the CSMS at the same time and measures how it responds.
 * Takes a config or the path of a JSON file. Only for a test environment that is meant for this.
 */
export async function loadTest(source: string | LoadTestConfig, { engine = 'node', progress }: LoadTestOptions = {}): Promise<LoadReport> {
  if (engine === 'native') return runNative(source, { progress });
  const config = await readConfig(source);
  // Thousands of chargers each logging their connection would slow down the test itself
  if (quietTests++ === 0) normalLevel = logger.level;
  if (!process.env.LOG_LEVEL) logger.level = 'silent';
  try {
    return await runInNode(config);
  } finally {
    if (--quietTests === 0) logger.level = normalLevel;
  }
}

let quietTests = 0;
let normalLevel = logger.level;

async function runInNode(config: LoadTestConfig): Promise<LoadReport> {
  const { chargers, csmsUrl, defaults, rampUp = 50, duration, session = {}, scenario, thresholds = {} } = config;
  const durationMs = parseDuration(duration);
  const { minutes = 5, meterInterval = 10, pause = 5, idTags = [] } = session;

  const pool = await createPool(chargers, {
    csmsUrl,
    defaults: { keepMessages: 100, ...defaults, meter: { interval: meterInterval, ...defaults?.meter } },
  });

  const requests = new Timings();
  const connections = new Timings();
  const actions = new Map<string, Timings>();
  const errors = new Tally();
  const violations = new Tally();
  const sessions = { completed: 0, failed: 0 };
  let endedAt = Infinity;
  let mostConnected = 0;

  const wakeUps = new Set<() => void>();
  let ended = false;
  const wait = (ms: number) => new Promise<void>(done => {
    if (ended) return done();
    const finish = () => { clearTimeout(timer); wakeUps.delete(finish); done(); };
    const timer = setTimeout(finish, ms);
    wakeUps.add(finish);
  });

  const connect = async (charger: Charger): Promise<void> => {
    const start = performance.now();
    let problem: string | undefined;
    const connecting = charger.connect().catch(error => { problem = messageOf(error); });
    await Promise.race([connecting, wait(durationMs * 2 + pool.size / rampUp * 1_000)]);
    if (!charger.isConnected()) problem ??= 'no connection before the end of the test';
    connections.add(performance.now() - start, problem === undefined);
    if (problem !== undefined) errors.add(`connect: ${problem}`);
    while (!charger.isConnected() && !ended) await wait(500); // the charger keeps trying by itself
  };

  const repeat = async (run: () => Promise<unknown>): Promise<void> => {
    while (!ended) {
      const start = performance.now();
      try {
        await run();
        sessions.completed += 1;
      } catch (error) {
        sessions.failed += 1;
        errors.add(`session: ${messageOf(error)}`);
      }
      // Not a tight loop when everything fails at once
      if (performance.now() - start < 1_000) await wait(scenario ? 100 : 1_000);
    }
  };

  let connectorCount = 0;
  const chargeOn = (charger: Charger, connectorId: number) => {
    const idTag = idTags.length > 0 ? idTags[connectorCount++ % idTags.length] : undefined;
    return repeat(async () => {
      const started = await charger.localStart(connectorId, idTag);
      if (!started.ok) throw new Error(`not started: ${started.reason}`);
      await wait(minutes * 60_000);
      const stopped = await charger.stopConnector(connectorId);
      if (!stopped.ok) throw new Error('stopped before its time');
      await wait(pause * 1_000 * (0.5 + Math.random()));
    });
  };

  const members = [...pool];
  for (const charger of members) {
    charger.getClient().onRequestDone = ({ action, ms, outcome }) => {
      // Everything sent before the end counts, also when the answer comes later. All chargers stopping at once does not.
      if (performance.now() - ms > endedAt) return;
      const ok = outcome === 'ok';
      requests.add(ms, ok);
      if (!actions.has(action)) actions.set(action, new Timings());
      actions.get(action)!.add(ms, ok);
      if (!ok) errors.add(`${action}: ${{ error: 'the CSMS answered with an error', timeout: 'no answer in time', lost: 'connection lost before the answer' }[outcome]}`);
    };
  }

  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const count = setInterval(() => {
    mostConnected = Math.max(mostConnected, members.filter(charger => charger.isConnected()).length);
  }, 250);
  const begin = performance.now();

  const running = members.map(async (charger, i) => {
    await wait(i / rampUp * 1_000);
    if (ended) return;
    await connect(charger);
    if (ended) return;
    const context: LoadContext = { wait, index: i + 1, get ended() { return ended; } };
    if (scenario) await repeat(() => scenario(charger, context));
    else await Promise.all(Array.from({ length: charger.connectors }, (_, c) => chargeOn(charger, c + 1)));
  });

  await wait((pool.size - 1) / rampUp * 1_000 + durationMs);
  mostConnected = Math.max(mostConnected, members.filter(charger => charger.isConnected()).length);
  delay.disable();
  ended = true;
  endedAt = performance.now();
  for (const wakeUp of [...wakeUps]) wakeUp();
  // Leave no open transactions behind in the CSMS
  let finishTimer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(running), new Promise(done => { finishTimer = setTimeout(done, FINISH_MS); })]);
  clearTimeout(finishTimer);
  clearInterval(count);
  const seconds = (endedAt - begin) / 1_000;

  for (const charger of members) {
    for (const { action, kind, problem } of charger.getProtocolViolations()) violations.add(`${[action, kind].filter(Boolean).join(' ')}: ${problem}`);
  }
  await pool.shutdown();

  const total = requests.summary();
  const connectionTotals = connections.summary();
  const attempts = total.count + connectionTotals.count + sessions.completed + sessions.failed;
  const errorRate = attempts === 0 ? 1 : (total.failed + connectionTotals.failed + sessions.failed) / attempts;
  const violationCount = violations.list().reduce((sum, { count: times }) => sum + times, 0);

  const exceeded: string[] = [];
  if (total.count === 0) exceeded.push('not a single request reached the CSMS');
  const limits: Array<[string, number | undefined, number, string]> = [
    ['p50', thresholds.p50, total.p50, ' ms'],
    ['p95', thresholds.p95, total.p95, ' ms'],
    ['p99', thresholds.p99, total.p99, ' ms'],
    ['errors', thresholds.errors, errorRate, ''],
    ['violations', thresholds.violations, violationCount, ''],
  ];
  for (const [name, limit, actual, unit] of limits) {
    if (limit !== undefined && actual > limit) exceeded.push(`${name} is ${round(actual, 4)}${unit}, the limit is ${limit}${unit}`);
  }

  return {
    passed: exceeded.length === 0,
    exceeded,
    chargers: pool.size,
    connected: mostConnected,
    seconds: round(seconds),
    requestsPerSecond: round(total.count / seconds),
    errorRate: round(errorRate, 4),
    sessions,
    requests: total,
    connections: connectionTotals,
    actions: Object.fromEntries([...actions].map(([action, timings]) => [action, timings.summary()])),
    errors: errors.list(),
    violations: violations.list(),
    simulatorDelayMs: round(Math.max(0, delay.percentile(99) / 1e6 - 20)), // about 20 is the timer itself
  };
}

/** The report as a table for a console or a build log. */
export function formatLoadReport(report: LoadReport): string {
  const row = (name: string, t: LoadTimings) =>
    name.padEnd(32) + [t.count, t.failed, t.p50, t.p95, t.p99, t.max].map(value => String(value).padStart(10)).join('');
  const occurrences = (title: string, items: Occurrence[]) =>
    (items.length > 0 ? ['', title, ...items.slice(0, 10).map(({ problem, count }) => `  ${count}x ${problem}`)] : []);
  return [
    `Load test ${report.passed ? 'PASSED' : 'FAILED'}`,
    ...report.exceeded.map(line => `  ${line}`),
    '',
    `${report.connected} of ${report.chargers} chargers connected, ${report.seconds} s, ${report.requestsPerSecond} requests/s, `
      + `${round(report.errorRate * 100, 2)}% errors`,
    `Sessions: ${report.sessions.completed} completed, ${report.sessions.failed} failed`,
    '',
    'Response times in ms'.padEnd(32) + ['count', 'failed', 'p50', 'p95', 'p99', 'max'].map(title => title.padStart(10)).join(''),
    row('all requests', report.requests),
    ...Object.entries(report.actions).map(([action, timings]) => row(`  ${action}`, timings)),
    row('connecting', report.connections),
    ...occurrences('Errors', report.errors),
    ...occurrences('Violations of OCPP 1.6', report.violations),
    ...(report.simulatorDelayMs > BUSY_MS
      ? ['', `Warning: this computer was too busy (${report.simulatorDelayMs} ms behind), so the response times are not reliable. Use fewer chargers.`]
      : []),
  ].join('\n');
}
