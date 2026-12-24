import { describe, expect, it, vi } from 'vitest';
import type { ChargingProfile } from '../public.js';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

const three = { amps: 32, volts: 230, phases: 3 as const };
const NOON = new Date('2030-01-01T12:00:00Z');
type Context = Awaited<ReturnType<typeof setup>>;
type Period = [startPeriod: number, limit: number, numberPhases?: number];

let nextId = 1;
/** An absolute TxDefaultProfile in amps, unless told otherwise. */
function profile(periods: Period[], { schedule = {}, ...rest }: Partial<ChargingProfile> & { schedule?: object } = {}): ChargingProfile {
  return {
    chargingProfileId: nextId++,
    stackLevel: 0,
    chargingProfilePurpose: 'TxDefaultProfile',
    chargingProfileKind: 'Absolute',
    chargingSchedule: {
      chargingRateUnit: 'A',
      chargingSchedulePeriod: periods.map(([startPeriod, limit, numberPhases]) => ({
        startPeriod, limit, ...(numberPhases ? { numberPhases } : {}),
      })),
      ...schedule,
    },
    ...rest,
  };
}
const max = { chargingProfilePurpose: 'ChargePointMaxProfile' } as const;
const tx = { chargingProfilePurpose: 'TxProfile' } as const;
const set = (t: Context, connectorId: number, csChargingProfiles: ChargingProfile) =>
  t.request('SetChargingProfile', { connectorId, csChargingProfiles });
const amps = (t: Context) => t.charger.getClient().getStateAll().map(c => c.amps);
const composite = async (t: Context, connectorId: number, duration: number, chargingRateUnit?: string) => {
  const answer = await t.request('GetCompositeSchedule', { connectorId, duration, ...(chargingRateUnit ? { chargingRateUnit } : {}) });
  return answer.chargingSchedule.chargingSchedulePeriod.map((p: any) => [p.startPeriod, p.limit, p.numberPhases]);
};

describe('limits', () => {
  it('applies a default to all connectors, and one connector can have its own', async () => {
    const t = await setup({ connectors: 2, power: three });
    await t.charger.localStart(1);
    await t.charger.localStart(2);
    expect(await set(t, 0, profile([[0, 10]]))).toEqual({ status: 'Accepted' });
    expect(amps(t)).toEqual([10, 10]);
    await set(t, 2, profile([[0, 20]]));
    expect(amps(t)).toEqual([10, 20]);
    expect(t.charger.getPower(2)).toMatchObject({ amps: 20, watts: 13_800 });
  });

  it('lets a TxProfile replace the default until the transaction ends', async () => {
    const t = await setup({ power: three });
    await set(t, 0, profile([[0, 10]]));
    expect(await set(t, 1, profile([[0, 25]], tx))).toEqual({ status: 'Rejected' }); // no transaction
    await t.charger.localStart();
    expect(await set(t, 1, profile([[0, 25]], { ...tx, transactionId: 1 }))).toEqual({ status: 'Rejected' });
    expect(await set(t, 1, profile([[0, 25]], { ...tx, transactionId: t.state().transactionId! }))).toEqual({ status: 'Accepted' });
    expect(amps(t)).toEqual([25]);
    await t.charger.stopConnector();
    expect(t.charger.getChargingProfiles().map(p => p.profile.chargingProfilePurpose)).toEqual(['TxDefaultProfile']);
    await t.charger.localStart();
    expect(amps(t)).toEqual([10]);
  });

  it('divides the maximum of the station over the connectors, in amps or watts', async () => {
    const t = await setup({ connectors: 2, power: three });
    await t.charger.localStart(1);
    expect(await set(t, 1, profile([[0, 20]], max))).toEqual({ status: 'Rejected' }); // only for the station
    await set(t, 0, profile([[0, 20]], max));
    expect(amps(t)).toEqual([20, 0]);
    await t.charger.localStart(2);
    expect(amps(t)).toEqual([10, 10]);
    await set(t, 2, profile([[0, 6]]));
    expect(amps(t)).toEqual([14, 6]);

    await set(t, 0, profile([[0, 11_040]], { ...max, schedule: { chargingRateUnit: 'W' } }));
    expect(t.state(1).watts! + t.state(2).watts!).toBeCloseTo(11_040);
    expect(amps(t)[1]).toBe(6);
  });

  it('handles watts and fewer phases', async () => {
    const t = await setup({ power: three });
    await t.charger.plugIn({ phases: 1, maxKw: 7.4 });
    await t.charger.localStart();
    await set(t, 1, profile([[0, 3_680]], { schedule: { chargingRateUnit: 'W' } }));
    expect(t.state()).toMatchObject({ amps: 16, watts: 3_680 });
    expect(t.charger.getPower(1).watts).toBe(3_680);

    const u = await setup({ power: three });
    await u.charger.localStart();
    await set(u, 1, profile([[0, 16, 1]]));
    expect(u.state().watts).toBe(3_680);
  });

  it('uses the highest stack level that covers this moment', async () => {
    const t = await setup({ power: three });
    t.charger.setClock(NOON);
    await t.charger.localStart();
    await set(t, 1, profile([[0, 16]]));
    await set(t, 1, profile([[0, 8]], { stackLevel: 1, schedule: { startSchedule: NOON.toISOString(), duration: 600 } }));
    await set(t, 1, profile([[0, 4]], { stackLevel: 2, validTo: '2029-01-01T00:00:00Z' }));
    expect(amps(t)).toEqual([8]);
    t.charger.setClock(new Date(NOON.getTime() + 601_000));
    expect(amps(t)).toEqual([16]);
  });
});

describe('schedules over time', () => {
  it('follows the periods during fastForward', async () => {
    const t = await setup({ power: { amps: 32, volts: 230 } });
    t.charger.setClock(NOON);
    await t.charger.localStart();
    await set(t, 1, profile([[0, 10], [1800, 20]], { chargingProfileKind: 'Relative' }));
    await t.charger.fastForward(60, { intervalMinutes: 60 });
    expect(t.charger.getMeterValue()).toBeCloseTo(1_150 + 2_300, -1);
  });

  it('suspends at 0 A and resumes by itself', async () => {
    const t = await setup({ power: { amps: 16, volts: 230 } });
    t.charger.setClock(NOON);
    await t.charger.localStart();
    t.forget();
    await set(t, 1, profile([[0, 16], [900, 0], [1800, 16]], { schedule: { startSchedule: NOON.toISOString() } }));
    await t.charger.fastForward(45);
    expect(t.statuses()).toEqual(['1:SuspendedEVSE', '1:Charging']);
    expect(t.charger.getMeterValue()).toBeCloseTo(1_840, -1);
  });

  it('does the same in real time', async () => {
    const t = await setup();
    await t.charger.localStart();
    await set(t, 1, profile([[0, 0], [1, 16]], { schedule: { startSchedule: new Date().toISOString() } }));
    await t.charger.waitForStatus('SuspendedEVSE');
    expect(t.charger.getPower(1).amps).toBe(0);
    await t.charger.waitForStatus('Charging', { timeout: 3_000 });
  });

  it('starts suspended when nothing is allowed, and resumes after ClearChargingProfile', async () => {
    const t = await setup();
    await set(t, 0, profile([[0, 0]], max));
    t.forget();
    await t.charger.localStart();
    expect(t.statuses()).toEqual(['1:Preparing', '1:SuspendedEVSE']);
    await t.charger.simulate.evPauses();
    await t.charger.simulate.evResumes(); // the car wants to, but the profile still forbids it
    expect(t.state().state).toBe('SuspendedEVSE');
    expect(await t.request('ClearChargingProfile', {})).toEqual({ status: 'Accepted' });
    await t.charger.waitForStatus('Charging');
  });

  it('does not resume what another cause suspended', async () => {
    const t = await setup();
    await t.charger.localStart();
    await t.charger.setStatus('SuspendedEVSE');
    await set(t, 1, profile([[0, 10]]));
    await t.request('ClearChargingProfile', {});
    await t.request('GetConfiguration');
    expect(t.state().state).toBe('SuspendedEVSE');
  });

  it('repeats a recurring schedule', async () => {
    const t = await setup({ power: { amps: 32, volts: 230 } });
    t.charger.setClock(NOON);
    // every night from 22:00 to 06:00, 6 A for the first two hours; started weeks ago
    await set(t, 1, profile([[0, 6], [7200, 16]], {
      chargingProfileKind: 'Recurring', recurrencyKind: 'Daily',
      schedule: { startSchedule: '2029-12-01T22:00:00Z', duration: 8 * 3600 },
    }));
    const hour = 3600;
    expect(await composite(t, 1, 36 * hour)).toEqual([
      [0, 32, 1], [10 * hour, 6, 1], [12 * hour, 16, 1], [18 * hour, 32, 1], [34 * hour, 6, 1],
    ]);
  });
});

describe('GetCompositeSchedule', () => {
  it('combines the profiles with the limits of the station and connector', async () => {
    const t = await setup({ connectors: 2, power: { ...three, connectors: { 2: { amps: 16 } } } });
    t.charger.setClock(NOON);
    await set(t, 0, profile([[0, 25], [600, 10]], { ...max, schedule: { startSchedule: NOON.toISOString(), duration: 1200 } }));
    await set(t, 1, profile([[0, 20, 1]]));
    expect(await composite(t, 0, 1800)).toEqual([[0, 25, 3], [600, 10, 3], [1200, 32, 3]]);
    expect(await composite(t, 1, 1800)).toEqual([[0, 20, 1], [600, 10, 1], [1200, 20, 1]]);
    expect(await composite(t, 2, 60, 'W')).toEqual([[0, 11_040, 3]]);
    expect(await t.request('GetCompositeSchedule', { connectorId: 9, duration: 60 })).toEqual({ status: 'Rejected' });
    expect(await t.request('GetCompositeSchedule', { connectorId: 1, duration: 60 })).toMatchObject({
      status: 'Accepted', connectorId: 1, chargingSchedule: { duration: 60, chargingRateUnit: 'A' },
    });
  });

  it('has one period per second, also right after a profile was set', async () => {
    const t = await setup({ power: three });
    t.charger.setClock(new Date(NOON.getTime() + 400)); // the schedule starts at the whole second before
    await set(t, 0, profile([[0, 10], [600, 0]], max));
    expect(await composite(t, 1, 900)).toEqual([[0, 10, 3], [600, 0, 3]]);
  });

  it('shortens an answer that would be endless', async () => {
    const t = await setup();
    await set(t, 1, profile([[0, 6], [3600, 10]], {
      chargingProfileKind: 'Recurring', recurrencyKind: 'Daily', schedule: { startSchedule: '2020-01-01T00:00:00Z' },
    }));
    const answer = await t.request('GetCompositeSchedule', { connectorId: 1, duration: 2_000_000_000 });
    expect(answer.chargingSchedule.chargingSchedulePeriod).toHaveLength(1_000);
    expect(answer.chargingSchedule.duration).toBeLessThan(2_000_000_000);
  });
});

describe('managing profiles', () => {
  it('replaces a profile with the same id, or the same purpose and stack level', async () => {
    const t = await setup({ connectors: 2 });
    const first = profile([[0, 10]]);
    await set(t, 1, first);
    await set(t, 1, profile([[0, 11]]));
    await set(t, 2, profile([[0, 12]]));
    await set(t, 1, profile([[0, 13]], { stackLevel: 1 }));
    const limits = () => t.charger.getChargingProfiles()
      .map(p => [p.connectorId, p.profile.chargingSchedule.chargingSchedulePeriod[0].limit]);
    expect(limits()).toEqual([[1, 11], [2, 12], [1, 13]]);
    const { chargingProfileId } = t.charger.getChargingProfiles()[1].profile;
    await set(t, 1, { ...profile([[0, 14]], { stackLevel: 2 }), chargingProfileId });
    expect(limits()).toEqual([[1, 11], [1, 13], [1, 14]]);
  });

  it('clears by id or by the other criteria', async () => {
    const t = await setup({ connectors: 2 });
    const a = profile([[0, 10]]);
    await set(t, 0, a);
    await set(t, 1, profile([[0, 10]]));
    await set(t, 2, profile([[0, 10]], { stackLevel: 3 }));
    const clear = (filter: object) => t.request('ClearChargingProfile', filter);
    expect(await clear({ id: 9999 })).toEqual({ status: 'Unknown' });
    expect(await clear({ connectorId: 1, stackLevel: 3 })).toEqual({ status: 'Unknown' });
    expect(await clear({ stackLevel: 3 })).toEqual({ status: 'Accepted' });
    expect(await clear({ id: a.chargingProfileId })).toEqual({ status: 'Accepted' });
    expect(t.charger.getChargingProfiles().map(p => p.connectorId)).toEqual([1]);
  });

  it('refuses profiles that make no sense or exceed the limits it reports', async () => {
    const t = await setup();
    const refused = [
      profile([[10, 16]]),
      profile([[0, 16], [0, 10]]),
      profile([[0, 16]], { stackLevel: 11 }),
      profile([[0, 16]], { validFrom: 'soon' }),
      profile([[0, 16]], { chargingProfileKind: 'Recurring' }),
      profile([[0, 16]], { ...max, chargingProfileKind: 'Relative' }),
      profile(Array.from({ length: 49 }, (_, i) => [i, 16] as Period)),
    ];
    for (const p of refused) expect(await set(t, 0, p)).toEqual({ status: 'Rejected' });
    expect(await set(t, 9, profile([[0, 16]]))).toEqual({ error: 'PropertyConstraintViolation' });
    expect(await set(t, 1, profile([]))).toEqual({ error: 'OccurenceConstraintViolation' });
    for (let stackLevel = 0; stackLevel <= 10; stackLevel++) {
      const status = stackLevel < 10 ? 'Accepted' : 'Rejected'; // 20 installed by then
      expect(await set(t, 1, profile([[0, 16]], { stackLevel }))).toEqual({ status });
      expect(await set(t, 0, profile([[0, 16]], { stackLevel }))).toEqual({ status });
    }
  });

  it('keeps defaults over a reset but not the TxProfile', async () => {
    const t = await setup();
    await t.charger.localStart();
    await set(t, 1, profile([[0, 10]]));
    await set(t, 1, profile([[0, 8]], tx));
    t.forget();
    await t.request('Reset', { type: 'Hard' });
    await vi.waitFor(() => expect(t.of('BootNotification')).toHaveLength(1), 3_000);
    expect(t.charger.getChargingProfiles().map(p => p.profile.chargingProfilePurpose)).toEqual(['TxDefaultProfile']);
  });
});

describe('RemoteStartTransaction with a profile', () => {
  it('uses it for that transaction', async () => {
    const t = await setup();
    const start = (chargingProfile: ChargingProfile) => t.request('RemoteStartTransaction', { connectorId: 1, idTag: 'A', chargingProfile });
    expect(await start(profile([[0, 9]]))).toEqual({ status: 'Rejected' }); // must be a TxProfile
    expect(await start(profile([[0, 9]], { ...tx, chargingProfileKind: 'Relative' }))).toEqual({ status: 'Accepted' });
    await t.charger.waitForStatus('Charging');
    expect(amps(t)).toEqual([9]);
  });

  it('is ignored by a charger without smart charging', async () => {
    const t = await setup();
    (t.charger.getClient() as any).brandProfile = {
      name: 'basic', allowedActions: ['RemoteStartTransaction'], config: { mode: 'lenient', allowedKeys: [] },
      firmware: { rebootAfterInstall: true }, supportedProfiles: ['Core'],
    };
    expect(await set(t, 1, profile([[0, 9]]))).toEqual({ error: 'NotSupported' });
    await t.request('RemoteStartTransaction', { connectorId: 1, idTag: 'A', chargingProfile: profile([[0, 9]], tx) });
    await t.charger.waitForStatus('Charging');
    expect(amps(t)).toEqual([16]);
  });
});
