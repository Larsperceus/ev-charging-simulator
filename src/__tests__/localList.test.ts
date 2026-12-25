import { describe, expect, it, vi } from 'vitest';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

type Context = Awaited<ReturnType<typeof setup>>;
const accepted = { status: 'Accepted' };
const card = (idTag: string, idTagInfo?: object) => ({ idTag, ...(idTagInfo ? { idTagInfo } : {}) });
const send = (t: Context, listVersion: number, updateType: string, localAuthorizationList?: object[]) =>
  t.request('SendLocalList', { listVersion, updateType, ...(localAuthorizationList ? { localAuthorizationList } : {}) });
const version = async (t: Context) => (await t.request('GetLocalListVersion')).listVersion;
const configure = (t: Context, key: string, value: string) => t.request('ChangeConfiguration', { key, value });
const conflicts = (t: Context) => t.of('StatusNotification').filter(s => s.errorCode === 'LocalListConflict');
async function startsOffline(t: Context, idTag: string): Promise<boolean> {
  const outage = t.charger.simulate.networkLoss({ forMs: 20 });
  const { ok } = await t.charger.localStart(1, idTag);
  if (ok) await t.charger.stopConnector();
  await outage;
  return ok;
}

describe('updating the list', () => {
  it('replaces, adds, changes and removes cards', async () => {
    const t = await setup();
    expect(await version(t)).toBe(0);
    expect(await send(t, 5, 'Full', [card('A', accepted), card('B', accepted)])).toEqual({ status: 'Accepted' });
    expect(await send(t, 6, 'Differential', [card('a'), card('B', { status: 'Blocked' }), card('C', accepted)])).toEqual({ status: 'Accepted' });
    expect(t.charger.getLocalList()).toEqual({ version: 6, entries: [card('B', { status: 'Blocked' }), card('C', accepted)] });
    expect(await send(t, 2, 'Full', [card('D', accepted)])).toEqual({ status: 'Accepted' });
    expect(await version(t)).toBe(2);
    expect(await send(t, 7, 'Full')).toEqual({ status: 'Accepted' });
    expect(await version(t)).toBe(0);
  });

  it('changes nothing when it refuses an update', async () => {
    const t = await setup();
    await send(t, 5, 'Full', [card('A', accepted)]);
    expect(await send(t, 5, 'Differential', [card('A')])).toEqual({ status: 'VersionMismatch' });
    expect(await send(t, 6, 'Full', [card('B', accepted), card('C')])).toEqual({ status: 'Failed' });
    expect(await send(t, 6, 'Full', Array.from({ length: 1_001 }, (_, i) => card(`T${i}`, accepted)))).toEqual({ status: 'Failed' });
    expect(await send(t, 6, 'Replace', [])).toEqual({ error: 'PropertyConstraintViolation' });
    expect(t.charger.getLocalList()).toEqual({ version: 5, entries: [card('A', accepted)] });

    await configure(t, 'LocalAuthListEnabled', 'false');
    expect(await version(t)).toBe(-1);
    expect(await send(t, 6, 'Full', [])).toEqual({ status: 'NotSupported' });
  });
});

describe('using the list', () => {
  it('decides offline, before the cache and before AllowOfflineTxForUnknownId', async () => {
    const t = await setup();
    t.charger.setClock(new Date('2030-01-01T12:00:00Z'));
    await t.charger.localStart(1, 'CACHED');
    await t.charger.stopConnector();
    await send(t, 1, 'Full', [
      card('GOOD', accepted), card('CACHED', { status: 'Blocked' }), card('OLD', { ...accepted, expiryDate: '2030-01-01T11:00:00Z' }),
    ]);
    await configure(t, 'AllowOfflineTxForUnknownId', 'true');
    expect(await startsOffline(t, 'good')).toBe(true);
    expect(await startsOffline(t, 'CACHED')).toBe(false);
    expect(await startsOffline(t, 'OLD')).toBe(false);
    expect(await startsOffline(t, 'UNKNOWN')).toBe(true);
    await configure(t, 'LocalAuthListEnabled', 'false');
    expect(await startsOffline(t, 'CACHED')).toBe(true);
  });

  it('starts without Authorize when LocalPreAuthorize is on', async () => {
    const t = await setup();
    await configure(t, 'LocalPreAuthorize', 'true');
    await send(t, 1, 'Full', [card('GOOD', accepted), card('BAD', { status: 'Invalid' })]);
    await t.charger.localStart(1, 'GOOD');
    await t.charger.stopConnector();
    expect(t.of('Authorize')).toEqual([]);
    await t.charger.localStart(1, 'BAD');
    expect(t.of('Authorize')).toEqual([{ idTag: 'BAD' }]);
  });

  it('survives a power loss, and reports when the CSMS contradicts it', async () => {
    const t = await setup();
    await send(t, 1, 'Full', [card('A', accepted), card('B', accepted)]);
    await t.charger.simulate.powerLoss({ forMs: 10 });
    expect(await version(t)).toBe(1);
    await t.charger.localStart(1, 'A');
    await t.charger.stopConnector();
    expect(conflicts(t)).toEqual([]);
    t.replies.Authorize = { idTagInfo: { status: 'Blocked' } };
    expect((await t.charger.localStart(1, 'B')).ok).toBe(false);
    await vi.waitFor(() => expect(conflicts(t)).toMatchObject([{ connectorId: 0, status: 'Available' }]));
    // Only the CSMS changes the list
    expect(t.charger.getLocalList().entries).toEqual([card('A', accepted), card('B', accepted)]);
  });
});
