import type { Charger } from './charger.js';
import { waitUntil } from './messageLog.js';
import type { ConnectorState } from './ocppClient.js';
import type { TrafficEvent } from './trafficBus.js';

export type MatcherOptions = {
  /** How long to wait for it, in milliseconds. Default 5000. */
  timeout?: number;
};
export type ConnectorMatcherOptions = MatcherOptions & {
  /** Default 1; 0 is the station. */
  connectorId?: number;
};

type Context = { isNot?: boolean };
type Result = { pass: boolean; message: () => string };

const DEFAULT_TIMEOUT_MS = 5_000;

/** Waits until the condition is as the test expects it, or the time is up. */
async function settle(isTrue: () => boolean, expected: boolean, timeout: number): Promise<boolean> {
  await waitUntil(() => (isTrue() === expected ? true : undefined), timeout, () => '').catch(() => undefined);
  return isTrue();
}

/** Whether `actual` contains everything in `expected`. Accepts expect.any() and the like. */
export function contains(actual: unknown, expected: unknown): boolean {
  if (typeof expected !== 'object' || expected === null) return Object.is(actual, expected);
  if ('asymmetricMatch' in expected && typeof expected.asymmetricMatch === 'function') return expected.asymmetricMatch(actual) === true;
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual) !== Array.isArray(expected)) return false;
  if (Array.isArray(expected) && (actual as unknown[]).length !== expected.length) return false;
  return Object.entries(expected).every(([key, value]) => contains((actual as Record<string, unknown>)[key], value));
}

async function checkStatus(
  { isNot = false }: Context, charger: Charger, status: string, { connectorId = 1, timeout = DEFAULT_TIMEOUT_MS }: ConnectorMatcherOptions = {},
): Promise<Result> {
  const client = charger.getClient();
  const connector = () => client.getStateAll().find(c => c.id === connectorId);
  if (connectorId !== 0 && !connector()) throw new Error(`${charger.evseId} has no connector ${connectorId}`);
  const current = () => (connectorId === 0 ? client.getStationStatus() : connector()!.state);
  const pass = await settle(() => current() === status, !isNot, timeout);
  const last = current();
  return {
    pass,
    message: () => `Expected ${charger.evseId} connector ${connectorId} ${isNot ? 'not ' : ''}to be ${status} within ${timeout} ms, but it is ${last}.\n`
      + client.messages.describe(),
  };
}

async function checkMessage(
  { isNot = false }: Context, charger: Charger, dir: TrafficEvent['dir'], action: string, payload: object | undefined,
  { timeout = DEFAULT_TIMEOUT_MS }: MatcherOptions = {},
): Promise<Result> {
  const all = () => charger.messages({ dir, action });
  const arrived = () => all().some(message => payload === undefined || contains(message.payload, payload));
  // With .not there is nothing to wait for: it looks at what was exchanged so far
  const pass = isNot ? arrived() : await settle(arrived, true, timeout);
  const others = all();
  return {
    pass,
    message: () => {
      const what = `${charger.evseId} ${isNot ? 'not ' : ''}to have ${dir === 'recv' ? 'received' : 'sent'} ${action}`;
      const lines = [`Expected ${what}${payload ? ` with ${JSON.stringify(payload)}` : ''}${isNot ? '' : ` within ${timeout} ms`}.`];
      if (others.length > 0) lines.push(`${action} messages:`, ...others.slice(-5).map(m => `  ${JSON.stringify(m.payload)}`));
      else lines.push(charger.getClient().messages.describe());
      return lines.join('\n');
    },
  };
}

/**
 * Checks for `expect.extend()` of Playwright, Vitest and Jest. They wait until it is true, so use `await`.
 *
 *   export const expect = baseExpect.extend(chargerMatchers);
 *   await expect(charger).toBeCharging();
 */
export const chargerMatchers = {
  toHaveStatus(this: Context, charger: Charger, status: `${ConnectorState}`, options?: ConnectorMatcherOptions): Promise<Result> {
    return checkStatus(this, charger, status, options);
  },
  toBeCharging(this: Context, charger: Charger, options?: ConnectorMatcherOptions): Promise<Result> {
    return checkStatus(this, charger, 'Charging', options);
  },
  /** A request from the CSMS, with at least these fields. */
  toHaveReceived(this: Context, charger: Charger, action: string, payload?: object, options?: MatcherOptions): Promise<Result> {
    return checkMessage(this, charger, 'recv', action, payload, options);
  },
  /** A request to the CSMS, with at least these fields. */
  toHaveSent(this: Context, charger: Charger, action: string, payload?: object, options?: MatcherOptions): Promise<Result> {
    return checkMessage(this, charger, 'send', action, payload, options);
  },
};

/** For the types of Vitest and Jest, see the README. Playwright does not need it. */
export interface ChargerMatchers<R = unknown> {
  toHaveStatus(status: `${ConnectorState}`, options?: ConnectorMatcherOptions): Promise<R>;
  toBeCharging(options?: ConnectorMatcherOptions): Promise<R>;
  toHaveReceived(action: string, payload?: object, options?: MatcherOptions): Promise<R>;
  toHaveSent(action: string, payload?: object, options?: MatcherOptions): Promise<R>;
}
