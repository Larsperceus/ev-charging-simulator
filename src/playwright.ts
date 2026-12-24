import type { TestType } from '@playwright/test';
import type { Charger } from './charger.js';
import { chargerFixtures, type FixtureOptions, type NamedChargers, type PoolWorker } from './pool.js';

/**
 * Adds chargers to a Playwright test, each under its own name:
 *
 *   const test = withChargers(base, { left: 'EV-001', right: { evseId: 'EV-002', connectors: 2 } });
 *   test('...', async ({ page, left }) => { await left.localStart(); });
 *
 * Only the chargers a test asks for connect, and they are shut down afterwards.
 */
export function withChargers<TestArgs extends {}, WorkerArgs extends {}, Name extends string>(
  test: TestType<TestArgs, WorkerArgs>,
  chargers: NamedChargers<Name> | ((worker: PoolWorker) => NamedChargers<Name>),
  options: FixtureOptions = {},
): TestType<TestArgs & Record<Name, Charger>, WorkerArgs> {
  type Extend = (fixtures: object) => TestType<TestArgs & Record<Name, Charger>, WorkerArgs>;
  return (test.extend as unknown as Extend)(chargerFixtures(chargers, options));
}
