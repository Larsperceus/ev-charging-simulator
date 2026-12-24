import { loadChargersFromConfig, type Charger, type ChargerFleetLoadOptions, type ChargerProperties } from './charger.js';
import { loadEvseConfig } from './evseConfig.js';
import { formatViolation } from './ocppCompliance.js';

/**
 * - `3`: that many chargers, EVSE-001 and up
 * - `['EV-1', { evseId: 'EV-2', connectors: 2 }]`: by evseId or with properties
 * - `'./evse-config.json'`: from a config file, where an entry can have a `name`
 */
export type PoolList = number | string | ReadonlyArray<string | ChargerProperties>;

/** `{ left: 'EV-1', right: { connectors: 2 } }`: an evseId or properties by name. Without an evseId the name is used. */
export type NamedChargers<Name extends string> = Readonly<Record<Name, string | Partial<ChargerProperties>>>;

/** Which charger: its number in the pool starting at 1, its name or evseId, or the charger itself. */
export type ChargerSelector = number | string | Charger;

export type PoolOptions = Omit<ChargerFleetLoadOptions, 'connectors'> & {
  /** Properties for every charger that does not set them itself. */
  defaults?: Partial<Omit<ChargerProperties, 'evseId' | 'name'>>;
};

type Member = { name: string; charger: Charger };

function mergeDefaults(entry: ChargerProperties, defaults: PoolOptions['defaults'] = {}): ChargerProperties {
  const own = Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)) as ChargerProperties;
  return {
    ...defaults,
    ...own,
    ...(defaults.power || own.power ? { power: { ...defaults.power, ...own.power } } : {}),
    ...(defaults.meter || own.meter ? { meter: { ...defaults.meter, ...own.meter } } : {}),
    ...(defaults.boot || own.boot ? { boot: { ...defaults.boot, ...own.boot } } : {}),
  };
}

async function readList(source: PoolList): Promise<ChargerProperties[]> {
  if (typeof source === 'number') {
    if (!Number.isInteger(source) || source < 1) throw new RangeError('A pool needs at least 1 charger');
    return Array.from({ length: source }, (_, i) => ({ evseId: `EVSE-${String(i + 1).padStart(3, '0')}` }));
  }
  if (typeof source === 'string') {
    const { entries } = await loadEvseConfig(source);
    if (entries.length === 0) throw new Error(`No chargers found in ${source}`);
    return entries;
  }
  return source.map(entry => (typeof entry === 'string' ? { evseId: entry } : entry));
}

function namedEntry(name: string, entry: string | Partial<ChargerProperties>): ChargerProperties {
  return { evseId: name, ...(typeof entry === 'string' ? { evseId: entry } : entry), name };
}

/**
 * Creates chargers as a group. They are not connected yet.
 * With names, every charger is a property: `const pool = await createPool({ left: 'EV-1' }); pool.left`.
 */
export async function createPool(source: PoolList, options?: PoolOptions): Promise<ChargerPool>;
export async function createPool<Name extends string>(
  source: NamedChargers<Name>, options?: PoolOptions): Promise<ChargerPool & Readonly<Record<Name, Charger>>>;
export async function createPool(
  source: PoolList | NamedChargers<string>,
  { defaults, ...options }: PoolOptions = {},
): Promise<ChargerPool> {
  const isNamed = typeof source === 'object' && !Array.isArray(source);
  const entries = (isNamed
    ? Object.entries(source as NamedChargers<string>).map(([name, entry]) => namedEntry(name, entry))
    : await readList(source as PoolList)).map(entry => mergeDefaults(entry, defaults));
  if (entries.length === 0) throw new RangeError('A pool needs at least 1 charger');

  const chargers = await loadChargersFromConfig(entries, options);
  const pool = new ChargerPool(chargers.map((charger, i) => ({ name: entries[i].name ?? charger.evseId, charger })));
  if (!isNamed) return pool;
  const taken = pool.names.find(name => name in pool || name === 'then');
  if (taken !== undefined) throw new Error(`A charger cannot be called "${taken}": the pool uses that name itself`);
  return Object.assign(pool, Object.fromEntries(pool.names.map((name, i) => [name, chargers[i]])));
}

/** A group of chargers. Looping over it gives the chargers in order. */
export class ChargerPool implements Iterable<Charger> {
  public constructor(private readonly members: readonly Member[]) {
    const labels = members.flatMap(({ name, charger }) => [...new Set([name, charger.evseId])]);
    const duplicate = labels.find((label, i) => labels.indexOf(label) !== i);
    if (duplicate !== undefined) throw new Error(`"${duplicate}" occurs more than once in the pool`);
  }

  public get size(): number {
    return this.members.length;
  }

  public get names(): string[] {
    return this.members.map(({ name }) => name);
  }

  public [Symbol.iterator](): Iterator<Charger> {
    return this.members.map(({ charger }) => charger)[Symbol.iterator]();
  }

  /** `pool.get(1)` is the first charger. Also takes a name or evseId, e.g. from a config file. */
  public get(which: ChargerSelector): Charger {
    return this.member(which).charger;
  }

  /** A smaller pool with the same chargers: `pool.pick(1, 3)` or `pool.pick(pool.left, pool.right)`. */
  public pick(...which: ChargerSelector[]): ChargerPool {
    return new ChargerPool(which.map(selector => this.member(selector)));
  }

  public filter(matches: (charger: Charger, name: string) => boolean): ChargerPool {
    return new ChargerPool(this.members.filter(({ charger, name }) => matches(charger, name)));
  }

  /**
   * Lets all chargers do something at the same time and returns the results in order.
   * Waits for all of them, and then throws one error that tells which chargers failed.
   */
  public async each<Result>(action: (charger: Charger, name: string) => Result | Promise<Result>): Promise<Result[]> {
    const outcomes = await Promise.allSettled(
      this.members.map(async ({ charger, name }) => action(charger, name)));
    const failures = outcomes.flatMap((outcome, i) =>
      (outcome.status === 'rejected' ? [{ name: this.members[i].name, reason: outcome.reason as unknown }] : []));
    if (failures.length > 0) {
      const details = failures.map(({ name, reason }) => `${name}: ${reason instanceof Error ? reason.message : String(reason)}`);
      throw new AggregateError(
        failures.map(({ reason }) => reason), `${failures.length} of ${this.size} chargers failed. ${details.join('; ')}`);
    }
    return outcomes.map(outcome => (outcome as PromiseFulfilledResult<Result>).value);
  }

  public async connect(): Promise<void> {
    await this.each(charger => charger.connect());
  }

  public async disconnect(): Promise<void> {
    await this.each(charger => charger.disconnect());
  }

  public async shutdown(): Promise<void> {
    await this.each(charger => charger.shutdown());
  }

  private member(which: ChargerSelector): Member {
    const found = typeof which === 'number'
      ? this.members[which - 1]
      : this.members.find(({ name, charger }) => name === which || charger.evseId === which || charger === which);
    if (!found) {
      const available = this.members.map(({ name }, i) => `${i + 1} (${name})`).join(', ');
      throw new Error(`No charger ${typeof which === 'object' ? which.evseId : JSON.stringify(which)} in the pool. Available: ${available || 'none'}`);
    }
    return found;
  }
}

/** What Playwright tells about the worker that runs the test. */
export type PoolWorker = { parallelIndex: number };

/** The part of Playwright's TestInfo that is used here. Absent in Vitest, partly absent in a worker fixture. */
type FixtureInfo = PoolWorker & {
  status?: string;
  expectedStatus?: string;
  attach?(name: string, options: { body: string; contentType: string }): Promise<void>;
};

export type FixtureOptions = PoolOptions & {
  /** Set to false to connect in the test itself. Default true. */
  connect?: boolean;
  /** When to attach the OCPP traffic to the Playwright report. Default 'on-failure'. */
  attachTraffic?: 'on-failure' | 'always' | 'never';
  /** Fail the test when the CSMS sent something OCPP 1.6 does not allow. Default false. */
  strict?: boolean;
};

export type Fixture<Value> = (context: {}, use: (value: Value) => Promise<void>, info?: FixtureInfo) => Promise<void>;

/** Both frameworks read the parameters from the source text and require the first to be destructured. */
function fixture<Value>(
  create: (worker: PoolWorker) => Promise<Value & { connect(): Promise<void>; shutdown(): Promise<void> }>,
  chargersOf: (value: Value) => Iterable<Charger>,
  title: string,
  { connect = true, attachTraffic = 'on-failure', strict = false }: FixtureOptions,
): Fixture<Value> {
  // eslint-disable-next-line no-empty-pattern
  return async ({}, use, info) => {
    const value = await create({ parallelIndex: info?.parallelIndex ?? 0 });
    let completed = false;
    let violations: string[] = [];
    try {
      if (connect) await value.connect();
      await use(value);
      completed = true;
    } finally {
      await value.shutdown();
      if (strict) {
        violations = [...chargersOf(value)].flatMap(charger =>
          charger.getProtocolViolations().map(violation => `${charger.evseId} ${formatViolation(violation)}`));
      }
      const failed = !completed || violations.length > 0 || info?.status !== info?.expectedStatus;
      if (info?.attach && (attachTraffic === 'always' || (failed && attachTraffic === 'on-failure'))) {
        const body = [...chargersOf(value)]
          .map(charger => `${charger.evseId}\n${charger.transcript() || 'No messages were exchanged.'}`).join('\n\n');
        await info.attach(`OCPP traffic ${title}`, { body, contentType: 'text/plain' });
      }
    }
    // Not in finally, where it would hide the error of the test itself
    if (violations.length > 0) {
      throw new Error(`The CSMS does not follow OCPP 1.6:\n${[...new Set(violations)].map(line => `- ${line}`).join('\n')}`);
    }
  };
}

/**
 * A fixture for `test.extend()` of Playwright and Vitest: a connected pool that is shut down after the test.
 * Give a function to use other chargers in every parallel Playwright worker.
 */
export function poolFixture(
  source: PoolList | ((worker: PoolWorker) => PoolList),
  options: FixtureOptions = {},
): Fixture<ChargerPool> {
  return fixture(
    worker => createPool(typeof source === 'function' ? source(worker) : source, options), pool => pool, 'pool', options);
}

/**
 * A fixture per charger, so a test asks for the ones it needs: `async ({ left, right }) => ...`.
 * Only those connect. A function must return the same names for every worker.
 */
export function chargerFixtures<Name extends string>(
  source: NamedChargers<Name> | ((worker: PoolWorker) => NamedChargers<Name>),
  options: FixtureOptions = {},
): Record<Name, Fixture<Charger>> {
  const read = (worker: PoolWorker) => (typeof source === 'function' ? source(worker) : source);
  const names = Object.keys(read({ parallelIndex: 0 })) as Name[];
  return Object.fromEntries(names.map(name => [name, fixture(async worker => {
    const pool = await createPool([namedEntry(name, read(worker)[name])], options);
    return pool.get(1);
  }, charger => [charger], name, options)])) as Record<Name, Fixture<Charger>>;
}
