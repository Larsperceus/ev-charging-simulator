import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, test } from 'vitest';
import { WebSocketServer } from 'ws';
import { chargerFixtures, createPool, poolFixture, type Charger, type ChargerPool, type PoolList, type PoolOptions } from '../public.js';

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

async function connected(source: PoolList, options: PoolOptions = {}, refuse?: string[]) {
  const server = await csms(refuse);
  const pool = await createPool(source, { csmsUrl: server.url, ...options });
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

  it('makes every named charger a property that TypeScript knows', async () => {
    const pool = await createPool({ left: 'EV-1', right: { connectors: 2 } });
    expect([pool.left.evseId, pool.right.evseId, pool.names]).toEqual(['EV-1', 'right', ['left', 'right']]);
    expect(pool.pick(pool.right).names).toEqual(['right']);
    // @ts-expect-error a typo in a name does not compile
    expect(pool.lfet).toBeUndefined();
    await expect(createPool({ each: 'EV-1' })).rejects.toThrow('cannot be called "each"');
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
    const { pool, by } = await connected(['EV-1', { evseId: 'EV-2', name: 'right' }]);
    await pool.get(1).localStart();
    expect(by('StartTransaction')).toEqual(['EV-1']);
    await pool.get('right').localStart();
    expect(by('StartTransaction')).toEqual(['EV-1', 'EV-2']);
    expect(pool.get('EV-2')).toBe(pool.get('right'));
    expect(() => pool.get(0)).toThrow('No charger 0 in the pool. Available: 1 (EV-1), 2 (right)');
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

  const minutesFromNow = (time: string | Date) => Math.round((new Date(time).getTime() - Date.now()) / 60_000) + 0; // no -0
  const times = (calls: Array<{ action: string; payload: any }>, action: string) =>
    calls.filter(c => c.action === action).map(c => minutesFromNow(c.payload.timestamp));

  it('ends the session now, because a CSMS may refuse times in the future', async () => {
    const { pool, calls } = await connected(1);
    const charger = pool.get(1);
    await charger.charge({ minutes: 60 });
    await charger.charge({ minutes: 60 });
    expect(times(calls, 'StartTransaction')).toEqual([-60, -60]);
    expect(times(calls, 'StopTransaction')).toEqual([0, 0]);
    const metered = calls.filter(c => c.action === 'MeterValues').map(c => minutesFromNow(c.payload.meterValue[0].timestamp));
    expect(metered.slice(0, 4)).toEqual([-45, -30, -15, 0]);
    expect(minutesFromNow(charger.getClient().now())).toBe(0);
  });

  it('does so for sessions at the same time too', async () => {
    const { pool, calls } = await connected([{ evseId: 'EV-1', connectors: 2 }]);
    const charger = pool.get(1);
    await Promise.all([charger.charge({ minutes: 60 }), charger.charge({ minutes: 60, connectorId: 2 })]);
    expect(times(calls, 'StopTransaction')).toHaveLength(2);
    expect(Math.max(...times(calls, 'StopTransaction'))).toBeLessThanOrEqual(0);
    expect(minutesFromNow(charger.getClient().now())).toBe(0);
  });

  it('keeps the messages of such sessions in the order of time', async () => {
    const { pool, calls } = await connected([{ evseId: 'EV-1', connectors: 2 }]);
    const charger = pool.get(1);
    calls.length = 0;
    await Promise.all([charger.charge({ minutes: 30, ev: {} }), charger.charge({ minutes: 30, connectorId: 2, ev: {} })]);
    const statuses = calls.filter(c => c.action === 'StatusNotification' && c.payload.connectorId === 1);
    expect(statuses[0].payload.status).toBe('Preparing');
    const start = calls.find(c => c.action === 'StartTransaction' && c.payload.connectorId === 1)!;
    expect(Date.parse(statuses[0].payload.timestamp)).toBeLessThanOrEqual(Date.parse(start.payload.timestamp));
  });

  it('puts the clock back when the session does not start', async () => {
    const { pool } = await connected(1);
    await expect(pool.get(1).charge({ connectorId: 9 })).rejects.toThrow('connector_not_found');
    expect(minutesFromNow(pool.get(1).getClient().now())).toBe(0);
  });

  it('starts at the time that was set by hand', async () => {
    const { pool, calls } = await connected(1);
    pool.get(1).setClock(new Date(Date.now() - 600 * 60_000));
    await pool.get(1).charge({ minutes: 60 });
    expect([times(calls, 'StartTransaction'), times(calls, 'StopTransaction')]).toEqual([[-600], [-540]]);
  });
});

describe('fixtures', () => {
  it('connects, gives other chargers per worker, and always shuts down', async () => {
    const { url, by } = await csms();
    const { left } = chargerFixtures(
      ({ parallelIndex }) => ({ left: `W${parallelIndex}-L`, right: `W${parallelIndex}-R` }), { csmsUrl: url });
    let seen: Charger | undefined;
    await expect(left({}, async charger => {
      seen = charger;
      expect([charger.evseId, charger.isConnected()]).toEqual(['W2-L', true]);
      throw new Error('test failed');
    }, { parallelIndex: 2 })).rejects.toThrow('test failed');
    expect(seen?.isConnected()).toBe(false);
    expect(by('BootNotification')).toEqual(['W2-L']); // the charger that was not asked for stays offline
  });

  it('attaches the traffic when a test failed', async () => {
    const { url } = await csms();
    const run = async (info: object, options = {}) => {
      const attached: Array<{ name: string; body: string }> = [];
      const { left } = chargerFixtures({ left: 'EV-1' }, { csmsUrl: url, ...options });
      await left({}, async charger => {
        await charger.localStart();
        charger.clearMessages();
        charger.getClient().messages.add({
          ts: '', evseId: 'EV-1', dir: 'recv', msgType: 2, msgId: 'x', action: 'ChangeConfiguration', payload: { key: 'AuthorizationKey', value: 'top-secret' },
        });
      }, { parallelIndex: 0, attach: async (name, { body }) => { attached.push({ name, body }); }, ...info });
      return attached;
    };
    const [{ name, body }] = await run({ status: 'failed', expectedStatus: 'passed' });
    expect(name).toBe('OCPP traffic left');
    expect(body).toMatch(/-> StartTransaction \{.*\n.*<- StartTransaction answer \{.*"transactionId":\d+/);
    expect(body).not.toContain('top-secret');
    expect(await run({ status: 'passed', expectedStatus: 'passed' })).toEqual([]);
    expect(await run({ status: 'failed', expectedStatus: 'failed' })).toEqual([]); // test.fail()
    expect(await run({ status: 'passed', expectedStatus: 'passed' }, { attachTraffic: 'always' })).toHaveLength(1);
    expect(await run({ status: 'failed', expectedStatus: 'passed' }, { attachTraffic: 'never' })).toEqual([]);
  });

  it('fails a strict test when the CSMS breaks the rules', async () => {
    const { url } = await csms(); // answers BootNotification without currentTime
    const run = (strict: boolean, body = async () => {}) =>
      chargerFixtures({ left: 'EV-1' }, { csmsUrl: url, strict }).left({}, body);
    await run(false);
    await expect(run(true)).rejects.toThrow(
      'The CSMS does not follow OCPP 1.6:\n- EV-1 BootNotification answer: currentTime is missing. Received {"status":"Accepted","interval":60}');
    await expect(run(true, async () => { throw new Error('the test itself'); })).rejects.toThrow('the test itself');
  });

  const extended = test.extend<{ left: Charger; right: Charger; pool: ChargerPool }>({
    ...chargerFixtures({ left: 'A', right: 'B' }, { connect: false }),
    pool: poolFixture(3, { connect: false }),
  });
  extended('work with test.extend of Vitest', ({ right, pool }) => {
    expect([right.evseId, pool.size]).toEqual(['B', 3]);
  });
});
