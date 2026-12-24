import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, test } from 'vitest';
import { WebSocketServer } from 'ws';
import { createPool, poolFixture, type ChargerPool, type PoolOptions, type PoolSource } from '../public.js';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A CSMS for many chargers; refuses the connection of those in `refuse`. */
async function csms(refuse: string[] = []) {
  const wss = new WebSocketServer({ port: 0, verifyClient: ({ req }: any) => !refuse.some(id => req.url.includes(id)) });
  await new Promise(resolve => wss.on('listening', resolve));
  const calls: Array<{ id: string; action: string; payload: any }> = [];
  let transactionId = 1;
  wss.on('connection', (ws, req) => ws.on('message', raw => {
    const [type, id, action, payload] = JSON.parse(raw.toString());
    if (type !== 2) return;
    calls.push({ id: req.url!.slice(1), action, payload });
    const idTagInfo = { status: 'Accepted' };
    const replies: Record<string, object> = {
      BootNotification: { status: 'Accepted', interval: 60 }, Authorize: { idTagInfo }, StartTransaction: { idTagInfo, transactionId: transactionId++ },
    };
    ws.send(JSON.stringify([3, id, replies[action] ?? {}]));
  }));
  cleanups.push(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); });
  const url = `ws://localhost:${(wss.address() as { port: number }).port}`;
  return { url, calls, by: (action: string) => calls.filter(c => c.action === action).map(c => c.id).sort() };
}

async function connected<Name extends string>(source: PoolSource<Name>, options: PoolOptions = {}, refuse?: string[]) {
  const server = await csms(refuse);
  const pool = await createPool<Name>(source, { csmsUrl: server.url, ...options });
  cleanups.push(() => pool.shutdown());
  await pool.connect();
  return { pool, ...server };
}

describe('creating a pool', () => {
  it('makes a number of chargers', async () => {
    const pool = await createPool(3);
    expect([...pool].map(c => c.evseId)).toEqual(['EVSE-001', 'EVSE-002', 'EVSE-003']);
    await expect(createPool(0)).rejects.toThrow('at least 1');
  });

  it('takes ids and properties, with defaults', async () => {
    const pool = await createPool(['A', { evseId: 'B', connectors: 1, power: { amps: 10 } }], {
      defaults: { connectors: 2, power: { amps: 32, phases: 3 } },
    });
    expect([...pool].map(c => c.connectors)).toEqual([2, 1]);
    expect(pool.get('B').getPower()).toMatchObject({ amps: 10, phases: 3 });
  });

  it('takes names, which TypeScript knows', async () => {
    const pool = await createPool({ left: 'EV-1', right: { connectors: 2 } });
    const { left, right } = pool.byName;
    expect([left.evseId, right.evseId, pool.names]).toEqual(['EV-1', 'right', ['left', 'right']]);
    // @ts-expect-error a typo in a name does not compile
    expect(() => pool.get('lfet')).toThrow('No charger "lfet" in the pool. Available: 1 (left), 2 (right)');
  });

  it('reads a config file with names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pool-'));
    cleanups.push(() => rm(dir, { recursive: true }));
    const file = join(dir, 'chargers.json');
    await writeFile(file, JSON.stringify({ evses: [{ evseId: 'EV-1', name: 'garage', meter: { startWh: 500 } }, { evseId: 'EV-2', brand: 'alfen' }] }));
    const pool = await createPool(file, { defaults: { connectors: 2 } });
    expect(pool.names).toEqual(['garage', 'EV-2']);
    expect(pool.get('garage').getMeterValue()).toBe(500);
    expect(pool.get(2).brandProfile?.name).toBe('alfen');
    expect(pool.get(2).connectors).toBe(2);
    await expect(createPool(join(dir, 'missing.json'))).rejects.toThrow('No chargers found in');
  });

  it('refuses names and ids that are ambiguous', async () => {
    await expect(createPool(['A', 'A'])).rejects.toThrow('"A" occurs more than once');
    await expect(createPool({ a: 'b', b: 'c' })).rejects.toThrow('"b" occurs more than once');
  });
});

describe('using a pool', () => {
  it('addresses one charger by number, name or id', async () => {
    const { pool, by } = await connected({ left: 'EV-1', right: 'EV-2' });
    await pool.get(1).localStart();
    expect(by('StartTransaction')).toEqual(['EV-1']);
    await pool.get('right').localStart();
    expect(by('StartTransaction')).toEqual(['EV-1', 'EV-2']);
    expect((pool as ChargerPool).get('EV-2')).toBe(pool.get('right'));
    expect(() => pool.get(0)).toThrow('No charger 0');
  });

  it('lets a selection do something together', async () => {
    const { pool, by } = await connected(4);
    const results = await pool.pick(1, 3).each(c => c.localStart());
    expect(results.map(r => r.ok)).toEqual([true, true]);
    expect(by('StartTransaction')).toEqual(['EVSE-001', 'EVSE-003']);
    expect(pool.filter(c => c.getState() === 'Available').names).toEqual(['EVSE-002', 'EVSE-004']);
    expect(await pool.each((_, name) => name)).toEqual(pool.names);
  });

  it('tells which chargers failed, after all are done', async () => {
    const pool = await createPool(3);
    let done = 0;
    await expect(pool.each(async (_, name) => {
      if (name !== 'EVSE-002') { done += 1; return; }
      throw new Error('no power');
    })).rejects.toThrow('1 of 3 chargers failed. EVSE-002: no power');
    expect(done).toBe(2);
    await expect(connected(['OK-1', 'BAD-1'], {}, ['BAD'])).rejects.toThrow('1 of 2 chargers failed. BAD-1:');
  });
});

describe('charge()', () => {
  it('runs a whole session', async () => {
    const { pool, calls } = await connected(1);
    const { energyWh, transactionId } = await pool.get(1).charge({ idTag: 'CARD', ev: { soc: 50 }, minutes: 60 });
    expect(energyWh).toBeCloseTo(3_680);
    const session = calls.filter(c => c.action.endsWith('Transaction'));
    expect(session[0].payload.idTag).toBe('CARD');
    expect(session[1].payload).toMatchObject({ transactionId, reason: 'Local' });
    expect(pool.get(1).getState()).toBe('Available');
  });

  it('can leave the session running, and throws when it does not start', async () => {
    const { pool } = await connected(1);
    await pool.get(1).charge({ minutes: 0, stop: false });
    expect(pool.get(1).getState()).toBe('Charging');
    await expect(pool.get(1).charge()).rejects.toThrow('Charging on connector 1 of EVSE-001 did not start: already_charging');
  });
});

describe('poolFixture', () => {
  it('connects, gives other chargers per worker, and always shuts down', async () => {
    const { url } = await csms();
    const fixture = poolFixture(({ parallelIndex }) => ({ left: `W${parallelIndex}-L` }), { csmsUrl: url });
    let seen: ChargerPool<'left'> | undefined;
    await expect(fixture({}, async pool => {
      seen = pool;
      expect(pool.get('left').evseId).toBe('W2-L');
      expect(pool.get('left').isConnected()).toBe(true);
      throw new Error('test failed');
    }, { parallelIndex: 2 })).rejects.toThrow('test failed');
    expect(seen?.get('left').isConnected()).toBe(false);
  });

  const extended = test.extend<{ pool: ChargerPool<'left' | 'right'> }>({
    pool: poolFixture({ left: 'A', right: 'B' }, { connect: false }),
  });
  extended('works with test.extend of Vitest', ({ pool }) => {
    expect(pool.get('right').evseId).toBe('B');
  });
});
