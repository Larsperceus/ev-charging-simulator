import type { TrafficEvent } from './trafficBus.js';

export type MessageFilter = {
  /** Only CALL frames carry an action, so filtering on it excludes replies. */
  action?: string;
  dir?: TrafficEvent['dir'];
  where?: (message: TrafficEvent) => boolean;
};

export type WaitOptions = { timeout?: number };

const DEFAULT_TIMEOUT_MS = 5_000;
const POLL_MS = 10;
const MAX_MESSAGES = 10_000;

export async function waitUntil<T>(
  probe: () => T | undefined,
  timeoutMs: number,
  describeFailure: () => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = probe();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) throw new Error(describeFailure());
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

/** OCPP frames of a single charger, oldest first. */
export class MessageLog {
  private entries: TrafficEvent[] = [];
  private claimed = new WeakSet<TrafficEvent>();

  public add(message: TrafficEvent): void {
    this.entries.push(message);
    if (this.entries.length > MAX_MESSAGES) this.entries.shift();
  }

  public clear(): void {
    this.entries = [];
  }

  public find(filter: MessageFilter = {}): TrafficEvent[] {
    return this.entries.filter(m =>
      (filter.action === undefined || m.action === filter.action)
      && (filter.dir === undefined || m.dir === filter.dir)
      && (filter.where === undefined || filter.where(m)));
  }

  /**
   * Also matches messages that already arrived, so there is no race between triggering
   * something in the CSMS and starting to wait. Each message is handed out only once.
   */
  public async waitFor(filter: MessageFilter, options: WaitOptions = {}): Promise<TrafficEvent> {
    const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    const message = await waitUntil(
      () => {
        const match = this.find(filter).find(m => !this.claimed.has(m));
        if (match) this.claimed.add(match);
        return match;
      },
      timeout,
      () => `Timed out after ${timeout}ms waiting for ${describeFilter(filter)}. ${this.describe()}`,
    );
    return message;
  }

  public describe(limit = 20): string {
    if (this.entries.length === 0) return 'No messages were exchanged.';
    const lines = this.entries.slice(-limit).map(m => {
      const kind = m.msgType === 2 ? m.action : m.msgType === 3 ? 'CALLRESULT' : 'CALLERROR';
      return `  ${m.dir === 'send' ? '->' : '<-'} ${kind} ${JSON.stringify(m.payload)}`;
    });
    return `Last ${lines.length} messages (-> charger to CSMS):\n${lines.join('\n')}`;
  }
}

function describeFilter(filter: MessageFilter): string {
  const parts = [filter.action ?? 'any message'];
  if (filter.dir) parts.push(filter.dir === 'recv' ? 'from the CSMS' : 'from the charger');
  if (filter.where) parts.push('matching the given condition');
  return parts.join(' ');
}
