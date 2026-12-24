import { loadChargersFromConfig, type Charger, type ChargerFleetLoadOptions, type ChargerProperties } from './charger.js';
import { loadEvseConfig } from './evseConfig.js';

/** Which charger: its number in the pool, starting at 1, or its name or evseId. */
export type ChargerSelector<Name extends string = string> = number | Name;

/**
 * - `3`: that many chargers, EVSE-001 and up
 * - `['EV-1', { evseId: 'EV-2', connectors: 2 }]`: by evseId or with properties
 * - `{ left: 'EV-1', right: { connectors: 2 } }`: by name; without an evseId the name is used
 * - `'./evse-config.json'`: from a config file, where an entry can have a `name`
 */
export type PoolSource<Name extends string = string> = PoolList | PoolNames<Name>;
type PoolList = number | string | ReadonlyArray<string | ChargerProperties>;
type PoolNames<Name extends string> = Readonly<Record<Name, string | Partial<ChargerProperties>>>;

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

async function readSource(source: PoolSource): Promise<ChargerProperties[]> {
  if (typeof source === 'number') {
    if (!Number.isInteger(source) || source < 1) throw new RangeError('A pool needs at least 1 charger');
    return Array.from({ length: source }, (_, i) => ({ evseId: `EVSE-${String(i + 1).padStart(3, '0')}` }));
  }
  if (typeof source === 'string') {
    const { entries } = await loadEvseConfig(source);
    if (entries.length === 0) throw new Error(`No chargers found in ${source}`);
    return entries;
  }
  const entries = Array.isArray(source)
    ? source.map(entry => (typeof entry === 'string' ? { evseId: entry } : entry))
    : Object.entries(source).map(([name, entry]) => ({ evseId: name, ...(typeof entry === 'string' ? { evseId: entry } : entry), name }));
  if (entries.length === 0) throw new RangeError('A pool needs at least 1 charger');
  return entries;
}

/** Creates chargers that you can address by number or name. They are not connected yet. */
export async function createPool(source: PoolList, options?: PoolOptions): Promise<ChargerPool>;
export async function createPool<Name extends string>(source: PoolSource<Name>, options?: PoolOptions): Promise<ChargerPool<Name>>;
export async function createPool<Name extends string>(
  source: PoolSource<Name>,
  { defaults, ...options }: PoolOptions = {},
): Promise<ChargerPool<Name>> {
  const entries = (await readSource(source)).map(entry => mergeDefaults(entry, defaults));
  const chargers = await loadChargersFromConfig(entries, options);
  return new ChargerPool<Name>(chargers.map((charger, i) => ({ name: entries[i].name ?? charger.evseId, charger })));
}

/** A group of chargers. Looping over it gives the chargers in order. */
export class ChargerPool<Name extends string = string> implements Iterable<Charger> {
  public constructor(private readonly members: readonly Member[]) {
    const labels = members.flatMap(({ name, charger }) => [...new Set([name, charger.evseId])]);
    const duplicate = labels.find((label, i) => labels.indexOf(label) !== i);
    if (duplicate !== undefined) throw new Error(`"${duplicate}" occurs more than once in the pool`);
  }

  public get size(): number {
    return this.members.length;
  }

  public get names(): Name[] {
    return this.members.map(({ name }) => name as Name);
  }

  /** For destructuring: `const { left, right } = pool.byName`. */
  public get byName(): Record<Name, Charger> {
    return Object.fromEntries(this.members.map(({ name, charger }) => [name, charger])) as Record<Name, Charger>;
  }

  public [Symbol.iterator](): Iterator<Charger> {
    return this.members.map(({ charger }) => charger)[Symbol.iterator]();
  }

  /** `pool.get(1)` is the first charger, `pool.get('left')` the one with that name or evseId. */
  public get(which: ChargerSelector<Name>): Charger {
    return this.member(which).charger;
  }

  /** A smaller pool with the same chargers: `pool.pick(1, 3)`. */
  public pick(...which: ChargerSelector<Name>[]): ChargerPool<Name> {
    return new ChargerPool<Name>(which.map(selector => this.member(selector)));
  }

  public filter(matches: (charger: Charger, name: Name) => boolean): ChargerPool<Name> {
    return new ChargerPool<Name>(this.members.filter(({ charger, name }) => matches(charger, name as Name)));
  }

  /**
   * Lets all chargers do something at the same time and returns the results in order.
   * Waits for all of them, and then throws one error that tells which chargers failed.
   */
  public async each<Result>(action: (charger: Charger, name: Name) => Result | Promise<Result>): Promise<Result[]> {
    const outcomes = await Promise.allSettled(
      this.members.map(async ({ charger, name }) => action(charger, name as Name)));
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

  private member(which: ChargerSelector<Name>): Member {
    const found = typeof which === 'number'
      ? this.members[which - 1]
      : this.members.find(({ name, charger }) => name === which || charger.evseId === which);
    if (!found) {
      const available = this.members.map(({ name }, i) => `${i + 1} (${name})`).join(', ');
      throw new Error(`No charger ${JSON.stringify(which)} in the pool. Available: ${available || 'none'}`);
    }
    return found;
  }
}

/** What Playwright tells about the worker that runs the test. */
export type PoolWorker = { parallelIndex: number };

export type PoolFixtureOptions = PoolOptions & {
  /** Set to false to connect in the test itself. Default true. */
  connect?: boolean;
};

export type PoolFixture<Name extends string> =
  (context: {}, use: (pool: ChargerPool<Name>) => Promise<void>, worker?: PoolWorker) => Promise<void>;

/**
 * A fixture for `test.extend()` of Playwright and Vitest: a connected pool that is shut down after the test.
 * Give a function to use other chargers in every parallel Playwright worker.
 */
export function poolFixture(source: PoolList | ((worker: PoolWorker) => PoolList), options?: PoolFixtureOptions): PoolFixture<string>;
export function poolFixture<Name extends string>(
  source: PoolNames<Name> | ((worker: PoolWorker) => PoolNames<Name>), options?: PoolFixtureOptions): PoolFixture<Name>;
export function poolFixture<Name extends string>(
  source: PoolSource<Name> | ((worker: PoolWorker) => PoolSource<Name>),
  { connect = true, ...options }: PoolFixtureOptions = {},
): PoolFixture<Name> {
  // Both frameworks read the parameters from the source text and require the first to be destructured
  // eslint-disable-next-line no-empty-pattern
  return async ({}, use, worker) => {
    const pool = await createPool<Name>(
      typeof source === 'function' ? source({ parallelIndex: worker?.parallelIndex ?? 0 }) : source, options);
    try {
      if (connect) await pool.connect();
      await use(pool);
    } finally {
      await pool.shutdown();
    }
  };
}
