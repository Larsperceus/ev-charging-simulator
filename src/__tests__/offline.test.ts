import { describe, expect, it, vi } from 'vitest';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

const TRANSACTION = ['StartTransaction', 'MeterValues', 'StopTransaction'];
type Context = Awaited<ReturnType<typeof setup>>;
const transactionMessages = (t: Context) => t.received.filter(m => TRANSACTION.includes(m.action));
const summary = (t: Context) => transactionMessages(t).map(m => `${m.action}:${m.payload.transactionId ?? '-'}`);

describe('working offline', () => {
  it('delivers meter values and the stop afterwards, in order and with the original timestamps', async () => {
    const t = await setup();
    t.charger.setClock(new Date('2026-01-01T20:00:00Z'));
    await t.charger.localStart();
    t.forget();
    const outage = t.charger.simulate.networkLoss({ forMs: 50 });
    await t.charger.fastForward(30);
    await t.charger.stopConnector();
    expect(t.charger.getQueuedMessages()).toHaveLength(4);
    expect(t.received).toEqual([]);

    await outage;
    expect(t.of('BootNotification')).toEqual([]);
    expect(summary(t)).toEqual(['MeterValues:100', 'MeterValues:100', 'MeterValues:100', 'StopTransaction:100']);
    expect(t.of('MeterValues').map(m => m.meterValue[0].timestamp.slice(0, 16)))
      .toEqual(['2026-01-01T20:15', '2026-01-01T20:30', '2026-01-01T20:30']);
    expect(t.of('StopTransaction')[0]).toMatchObject({ meterStop: 1840, reason: 'Local' });
    expect(t.charger.getQueuedMessages()).toEqual([]);
  });

  it('starts offline with a known idTag and fills in the transactionId later', async () => {
    const t = await setup();
    await t.charger.localStart(1, 'KNOWN');
    await t.charger.stopConnector();
    t.forget();

    const outage = t.charger.simulate.networkLoss({ forMs: 50 });
    expect(await t.charger.localStart(1, 'UNKNOWN')).toEqual({ ok: false, reason: 'not_connected' });
    expect(await t.charger.localStart(1, 'KNOWN')).toEqual({ ok: true, transactionId: expect.any(Number) });
    expect(t.state().transactionId).toBeLessThan(0);
    await t.charger.fastForward(15);
    await t.charger.stopConnector();
    await t.charger.localStart(1, 'KNOWN');
    await outage;

    expect(summary(t)).toEqual([
      'StartTransaction:-', 'MeterValues:101', 'MeterValues:101', 'StopTransaction:101', 'StartTransaction:-',
    ]);
    expect(t.state()).toMatchObject({ state: 'Charging', transactionId: 102 });
    expect(await t.request('RemoteStopTransaction', { transactionId: 102 })).toEqual({ status: 'Accepted' });
  });

  it('honours the offline settings, ClearCache and an expired idTag', async () => {
    const t = await setup({}, { replies: {
      Authorize: p => ({ idTagInfo: { status: 'Accepted', ...(p.idTag === 'OLD' ? { expiryDate: '2020-01-01T00:00:00Z' } : {}) } }),
      StartTransaction: { transactionId: 1 },
    } });
    for (const tag of ['OLD', 'A']) {
      await t.charger.localStart(1, tag);
      await t.charger.stopConnector();
    }
    const offlineStart = async (tag: string) => {
      const outage = t.charger.simulate.networkLoss({ forMs: 20 });
      const { ok } = await t.charger.localStart(1, tag);
      if (ok) await t.charger.stopConnector();
      await outage;
      return ok;
    };
    expect(await offlineStart('OLD')).toBe(false);
    expect(await offlineStart('A')).toBe(true);
    await t.request('ChangeConfiguration', { key: 'LocalAuthorizeOffline', value: 'false' });
    expect(await offlineStart('A')).toBe(false);
    await t.request('ChangeConfiguration', { key: 'LocalAuthorizeOffline', value: 'true' });
    await t.request('ClearCache');
    expect(await offlineStart('A')).toBe(false);
    await t.request('ChangeConfiguration', { key: 'AllowOfflineTxForUnknownId', value: 'true' });
    expect(await offlineStart('NEW')).toBe(true);
  });

  it('stops an offline transaction the CSMS rejects afterwards', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.charger.stopConnector();
    t.replies.StartTransaction = { transactionId: 7, idTagInfo: { status: 'Blocked' } };
    const outage = t.charger.simulate.networkLoss({ forMs: 20 });
    await t.charger.localStart();
    t.forget();
    await outage;
    await vi.waitFor(() => expect(t.of('StopTransaction')).toMatchObject([{ transactionId: 7, reason: 'DeAuthorized' }]));
    await vi.waitFor(() => expect(t.state()).toMatchObject({ state: 'Available', transactionId: null }));
  });

  it('continues offline when the connection drops during StartTransaction', async () => {
    const t = await setup({}, { replies: { StartTransaction: 'drop' } });
    expect((await t.charger.localStart()).ok).toBe(true);
    expect(t.state().state).toBe('Charging');
    delete t.replies.StartTransaction;
    await vi.waitFor(() => expect(t.state().transactionId).toBe(100), 3000);
    expect(t.of('StartTransaction')).toHaveLength(2);
  });

  it('cannot start during a power loss, but keeps what was still queued', async () => {
    const t = await setup();
    await t.charger.localStart();
    t.forget();
    t.replies.MeterValues = 'silent';
    const interval = t.charger.fastForward(15); // still unanswered when the power fails
    await vi.waitFor(() => expect(t.of('MeterValues')).toHaveLength(1));
    delete t.replies.MeterValues;
    const outage = t.charger.simulate.powerLoss({ forMs: 30 });
    expect((await t.charger.localStart()).ok).toBe(false);
    await interval;
    t.forget();
    await outage;
    expect(summary(t)).toEqual(['MeterValues:100', 'StopTransaction:100']);
    expect(t.of('StopTransaction')[0].reason).toBe('PowerLoss');
  });
});

describe('retrying transaction messages', () => {
  it('sends StopTransaction again and keeps later messages behind it', async () => {
    const t = await setup();
    await t.request('ChangeConfiguration', { key: 'TransactionMessageRetryInterval', value: '0.05' });
    await t.charger.localStart();
    t.replies.StopTransaction = 'error';
    await t.charger.stopConnector();
    expect(t.state().state).toBe('Available');
    t.forget();
    await t.charger.localStart();
    delete t.replies.StopTransaction;
    await vi.waitFor(() => expect(t.state().transactionId).toBe(101));
    expect(summary(t)).toEqual(['StopTransaction:100', 'StartTransaction:-']);
  });

  it('gives up after TransactionMessageAttempts', async () => {
    const t = await setup({}, { replies: { StopTransaction: 'error' } });
    await t.request('ChangeConfiguration', { key: 'TransactionMessageRetryInterval', value: '0.01' });
    await t.charger.localStart();
    await t.charger.stopConnector();
    await vi.waitFor(() => expect(t.charger.getQueuedMessages()).toEqual([]));
    expect(t.of('StopTransaction')).toHaveLength(3);
  });
});
