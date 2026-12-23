import { describe, expect, it } from 'vitest';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

const three = { amps: 32, volts: 230, phases: 3 as const };
type Context = Awaited<ReturnType<typeof setup>>;
const amps = (t: Context) => t.charger.getClient().getStateAll().map(c => c.amps);
const startAll = async (t: Context) => {
  for (const { id } of t.charger.getClient().getStateAll()) await t.charger.localStart(id);
};

describe('power per connector', () => {
  it('gives every connector the full power by default', async () => {
    const t = await setup({ connectors: 2 });
    await startAll(t);
    expect(amps(t)).toEqual([16, 16]);
  });

  it('honours the limits of a connector', async () => {
    const t = await setup({ connectors: 2, power: { ...three, connectors: { 2: { amps: 10, phases: 1 } } } });
    await startAll(t);
    expect(t.state(1).watts).toBe(22_080);
    expect(t.state(2).watts).toBe(2_300);
    expect(t.charger.getPower(2)).toEqual({ amps: 10, volts: 230, phases: 1, watts: 2_300 });
    t.charger.setConnectorPower(2, {});
    expect(t.state(2).watts).toBe(22_080);
    expect(() => t.charger.setConnectorPower(2, { amps: 0 })).toThrow(RangeError);
    expect(() => t.charger.setConnectorPower(9, {})).toThrow('connector_not_found');
  });

  it('derates and loses a phase on one connector or on the whole station', async () => {
    const t = await setup({ connectors: 2, power: three });
    await startAll(t);
    await t.charger.simulate.overheating({ reduceToAmps: 8, connectorId: 2 });
    await t.charger.simulate.phaseLoss('L3', { connectorId: 1 });
    expect([t.state(1).watts, t.state(2).watts]).toEqual([14_720, 5_520]);
    await t.charger.simulate.clearFault(1);
    expect([t.state(1).watts, t.state(2).watts]).toEqual([22_080, 5_520]);
    await t.charger.simulate.clearFault(2);

    await t.charger.simulate.phaseLoss('L3', { connectorId: 0 });
    await t.charger.simulate.overheating({ reduceToAmps: 10, connectorId: 0 });
    expect([t.state(1).watts, t.state(2).watts]).toEqual([4_600, 4_600]);
    await t.charger.simulate.clearFault(0);
    expect(amps(t)).toEqual([32, 32]);
  });
});

describe('shared power', () => {
  it('is divided over the charging connectors only', async () => {
    const t = await setup({ connectors: 2, power: { ...three, shared: true } });
    await t.charger.localStart(1);
    expect(amps(t)).toEqual([32, 0]);
    expect(t.charger.getPower(2).amps).toBe(16); // what it would get
    await t.charger.localStart(2);
    expect(amps(t)).toEqual([16, 16]);
    await t.charger.simulate.evPauses(1);
    expect(amps(t)).toEqual([0, 32]);
  });

  it('passes on what a car or connector cannot use', async () => {
    const t = await setup({ connectors: 3, power: { ...three, shared: true, connectors: { 3: { amps: 6 } } } });
    await t.charger.plugIn({ maxKw: 5.52 }, 1); // 8 A
    await startAll(t);
    expect(amps(t)).toEqual([8, 18, 6]);
  });

  it('counts per phase: a single-phase car leaves L2 and L3 alone', async () => {
    const t = await setup({ connectors: 2, power: { ...three, shared: true } });
    await t.charger.plugIn({ phases: 1, maxKw: 2.3 }, 1); // 10 A on L1
    await startAll(t);
    expect(amps(t)).toEqual([10, 22]);
  });

  it('gives more to the other car once one is full, during fastForward', async () => {
    const t = await setup({ connectors: 2, power: { amps: 32, volts: 230, shared: true } });
    await t.charger.plugIn({ batteryKwh: 46, soc: 20, targetSoc: 24, maxKw: 50 }, 1); // needs 1840 Wh
    await startAll(t);
    await t.charger.fastForward(60);
    // half an hour at 16 A each, then connector 2 alone at 32 A
    expect(t.charger.getMeterValue(1)).toBe(1_840);
    expect(t.charger.getMeterValue(2)).toBe(1_840 + 3_680);
    expect(t.state(1).state).toBe('SuspendedEV');
    expect(t.of('MeterValues').map(m => m.connectorId)).toEqual([1, 2, 1, 2, 1, 2, 1, 2]);
  });
});
