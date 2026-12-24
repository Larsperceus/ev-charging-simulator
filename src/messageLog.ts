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
  /** Everything up to this position was cleared: no longer found, but still in the transcript. */
  private start = 0;
  private entries: TrafficEvent[] = [];
  /** The oldest messages are dropped beyond this number. */
  public limit = MAX_MESSAGES;
  private claimed = new WeakSet<TrafficEvent>();

  public add(message: TrafficEvent): void {
    this.entries.push(message);
    if (this.entries.length > this.limit) {
      this.entries.shift();
      this.start = Math.max(0, this.start - 1);
    }
  }

  public clear(): void {
    this.start = this.entries.length;
  }

  public find(filter: MessageFilter = {}): TrafficEvent[] {
    return this.entries.slice(this.start).filter(m =>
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
    const entries = this.find();
    if (entries.length === 0) return 'No messages were exchanged.';
    const lines = entries.slice(-limit).map(m => {
      const kind = m.msgType === 2 ? m.action : m.msgType === 3 ? 'CALLRESULT' : 'CALLERROR';
      return `  ${m.dir === 'send' ? '->' : '<-'} ${kind} ${JSON.stringify(m.payload)}`;
    });
    return `Last ${lines.length} messages (-> charger to CSMS):\n${lines.join('\n')}`;
  }

  /** One line per message with its time, also those from before clear(). Passwords are left out. */
  public transcript(): string {
    const actions = new Map<string, string>();
    return this.entries.map(m => {
      const reply = (dir: string) => `${dir}:${m.msgId}`;
      let what = m.action ?? '';
      if (m.msgType === 2) actions.set(reply(m.dir), what);
      else {
        what = actions.get(reply(m.dir === 'send' ? 'recv' : 'send')) ?? `#${m.msgId}`;
        what = m.msgType === 3 ? `${what} answer` : `${what} ERROR ${m.error ?? ''}`;
      }
      return `${m.ts} ${m.dir === 'send' ? '->' : '<-'} ${what} ${JSON.stringify(withoutSecrets(m.payload))}`;
    }).join('\n');
  }
}

function withoutSecrets(payload: TrafficEvent['payload']): TrafficEvent['payload'] {
  const isSecret = typeof payload?.key === 'string' && /authorizationkey|password/i.test(payload.key);
  return isSecret && 'value' in payload ? { ...payload, value: '***' } : payload;
}

function describeFilter(filter: MessageFilter): string {
  const parts = [filter.action ?? 'any message'];
  if (filter.dir) parts.push(filter.dir === 'recv' ? 'from the CSMS' : 'from the charger');
  if (filter.where) parts.push('matching the given condition');
  return parts.join(' ');
}
