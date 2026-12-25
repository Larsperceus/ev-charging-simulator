import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, unlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { loadEvseConfig } from '../evseConfig.js';
import { loadChargersFromConfig, createChargers, type Charger } from '../charger.js';
import { ConnectorState } from '../ocppClient.js';

// Other test files read the real one at the same time
const projectDir = process.cwd();
let configPath: string;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'config-'));
  await mkdir(join(dir, 'evse-config'));
  process.chdir(dir);
  configPath = resolve('evse-config.json');
});

afterAll(async () => {
  const dir = process.cwd();
  process.chdir(projectDir);
  await rm(dir, { recursive: true, force: true });
});

describe('evse-config.json', () => {
  it('loads detailed evse entries', async () => {
    const config = {
      envs: {
        prod: {
          name: 'Production',
          companies: {
            acme: {
              name: 'Acme Corp',
              locations: {
                'LOC-1': {
                  name: 'HQ',
                  evses: [
                    {
                      evseId: 'EVSE-A',
                      connectors: 2,
                      csmsUrl: 'ws://example.com/ocpp',
                      brand: 'alfen',
                      power: { amps: 20, volts: 200 },
                      boot: {
                        chargePointModel: 'MODEL-A',
                        chargePointVendor: 'VendorA',
                        firmwareVersion: '9.9.9'
                      }
                    },
                    {
                      evseId: 'EVSE-B',
                      connectors: 1,
                      brand: 'peblar',
                      power: { amps: 10, volts: 230 }
                    }
                  ]
                }
              }
            }
          }
        }
      }
    };

    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');
    const result = await loadEvseConfig();

    expect(result.source).toBe('hierarchical');
    expect(result.entries.length).toBe(2);
    expect(result.entries[0].evseId).toBe('EVSE-A');
    expect(result.entries[0].connectors).toBe(2);
    expect(result.entries[0].csmsUrl).toBe('ws://example.com/ocpp');
    expect(result.entries[0].brand).toBe('alfen');
    expect(result.entries[0].environment?.id).toBe('prod');
    expect(result.entries[0].environment?.name).toBe('Production');
    expect(result.entries[0].company?.id).toBe('acme');
    expect(result.entries[0].company?.name).toBe('Acme Corp');
    expect(result.entries[0].location?.id).toBe('LOC-1');
    expect(result.entries[0].location?.name).toBe('HQ');
    expect(result.entries[0].power?.amps).toBe(20);
    expect(result.entries[0].boot?.chargePointModel).toBe('MODEL-A');
    expect(result.entries[1].evseId).toBe('EVSE-B');
    expect(result.entries[1].brand).toBe('peblar');
  });

  it('loads simple evseIds list', async () => {
    const config = { evseIds: ['EVSE-1', 'EVSE-2'] };
    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');
    const result = await loadEvseConfig();

    expect(result.source).toBe('simple');
    expect(result.entries.length).toBe(2);
    expect(result.entries[0].evseId).toBe('EVSE-1');
    expect(result.entries[1].evseId).toBe('EVSE-2');
  });

  it('loads includes and merges env/company/location maps', async () => {
    const includePath = resolve(process.cwd(), 'evse-config', 'test-merge-include.json');
    const base = {
      envs: {
        shared: {
          name: 'Shared Base',
          companies: {
            compA: {
              name: 'Company A',
              locations: {
                L1: {
                  name: 'Base Location',
                  evses: [{ evseId: 'EVSE-BASE' }]
                }
              }
            }
          }
        }
      },
      includes: ['evse-config/test-merge-include.json']
    };

    const include = {
      envs: {
        shared: {
          name: 'Shared Include',
          companies: {
            compA: {
              locations: {
                L1: {
                  name: 'Include Location',
                  evses: [{ evseId: 'EVSE-INCLUDE' }]
                }
              }
            }
          }
        }
      }
    };

    await writeFile(includePath, JSON.stringify(include, null, 2), 'utf8');
    await writeFile(configPath, JSON.stringify(base, null, 2), 'utf8');

    const result = await loadEvseConfig();

    expect(result.source).toBe('hierarchical');
    expect(result.entries.map(e => e.evseId)).toEqual(['EVSE-BASE', 'EVSE-INCLUDE']);
    expect(result.entries[0].location?.name).toBe('Include Location');
    expect(result.entries[0].environment?.name).toBe('Shared Include');

    await unlink(includePath);
  });

  it('returns none for malformed json', async () => {
    await writeFile(configPath, '{"evses": [', 'utf8');
    const result = await loadEvseConfig();

    expect(result.source).toBe('none');
    expect(result.entries).toEqual([]);
  });

  it('returns none when required arrays are missing', async () => {
    await writeFile(configPath, JSON.stringify({ foo: 'bar' }, null, 2), 'utf8');
    const result = await loadEvseConfig();

    expect(result.source).toBe('none');
    expect(result.entries).toEqual([]);
  });

  it('returns none when config file is missing', async () => {
    try {
      await unlink(configPath);
    } catch {
      // ignore
    }

    const result = await loadEvseConfig();
    expect(result.source).toBe('none');
    expect(result.entries).toEqual([]);
  });

  it('loads detailed evses array with location map fallback', async () => {
    const config = {
      locations: {
        LOCX: { name: 'Mapped Location' }
      },
      evses: [
        {
          evseId: 'EVSE-D1',
          connectors: 2,
          csmsUrl: 'ws://detailed/ocpp',
          brand: 'alfen',
          locationId: 'LOCX'
        },
        {
          evseId: '   ',
          connectors: 1
        },
        {
          evseId: 'EVSE-D2',
          environment: { id: 'test', name: 'Test' },
          company: { id: 'comp', name: 'Comp' },
          location: { id: 'L2', name: 'Inline Location' }
        }
      ]
    };

    await writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');
    const result = await loadEvseConfig();

    expect(result.source).toBe('detailed');
    expect(result.entries.length).toBe(2);
    expect(result.entries[0].evseId).toBe('EVSE-D1');
    expect(result.entries[0].location?.name).toBe('Mapped Location');
    expect(result.entries[1].evseId).toBe('EVSE-D2');
    expect(result.entries[1].location?.name).toBe('Inline Location');
  });

  it('loadChargersFromConfig accepts array input', async () => {
    const chargers = await loadChargersFromConfig([
      { evseId: 'A' },
      { evseId: 'B', connectors: 2, boot: { chargePointModel: 'M', chargePointVendor: 'V', firmwareVersion: '1.0.0' } }
    ]);

    expect(chargers.length).toBe(2);
    expect(chargers[0].snapshot().evseId).toBe('A');
    expect(chargers[1].snapshot().connectors).toBe(2);
  });

  it('loadChargersFromConfig accepts object input and createChargers works', async () => {
    const chargers = await loadChargersFromConfig({ evses: [{ evseId: 'C' }] });

    expect(chargers.length).toBe(1);
    expect(chargers[0].snapshot().evseId).toBe('C');

    const arrayCreated = createChargers([{ evseId: 'D' }]);
    expect(arrayCreated.length).toBe(1);
    expect(arrayCreated[0].snapshot().evseId).toBe('D');
  });

  it('Charger supports setStatus for OCPP state changes', async () => {
    const chargers = await loadChargersFromConfig([{ evseId: 'E' }]);
    expect(chargers[0].getState()).toBe('Unavailable');

    await chargers[0].setStatus(ConnectorState.Available);
    expect(chargers[0].getState()).toBe(ConnectorState.Available);

    await chargers[0].setStatus(ConnectorState.Faulted);
    expect(chargers[0].getState()).toBe('Faulted');
  });
});
describe('config files with includes and lists', () => {
  const write = (name: string, content: unknown) => writeFile(resolve(name), JSON.stringify(content), 'utf8');

  it('reads a plain list with all settings of a charger', async () => {
    await write('list.json', ['EV-1', { evseId: ' EV-2 ', name: ' garage ', requirePlugIn: true, fixedCable: true, auth: { password: 'p' }, meter: { startWh: 5 } }, { evseId: '' }]);
    const { entries, source } = await loadEvseConfig('list.json');
    expect(source).toBe('detailed');
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({ evseId: 'EV-2', name: 'garage', requirePlugIn: true, fixedCable: true, auth: { password: 'p' }, meter: { startWh: 5 } });
  });

  it('adds the chargers of included files, and skips files that are missing or broken', async () => {
    await write('more.json', { evses: [{ evseId: 'EV-2', locationId: 'L2' }], locations: { L2: { name: 'Two' } } });
    await writeFile(resolve('broken.json'), '{', 'utf8');
    await write('main.json', { evses: [{ evseId: 'EV-1', locationId: 'L1' }], locations: { L1: { name: 'One' } }, includes: ['more.json', 'missing.json', 'broken.json', ''] });
    const { entries } = await loadEvseConfig('main.json');
    expect(entries.map(e => [e.evseId, e.location?.name])).toEqual([['EV-1', 'One'], ['EV-2', 'Two']]);

    await write('ids.json', { evseIds: ['B'] });
    await write('main.json', { evseIds: ['A'], includes: ['ids.json'] });
    expect((await loadEvseConfig('main.json')).entries.map(e => e.evseId)).toEqual(['A', 'B']);
    await write('main.json', { includes: ['ids.json', 'more.json'] });
    expect((await loadEvseConfig('main.json')).entries.map(e => e.evseId)).toEqual(['EV-2']);
  });

  it('merges environments, companies and locations that a file does not have yet', async () => {
    const at = (env: string, company: string, location: string, evseId: string) =>
      ({ envs: { [env]: { companies: { [company]: { name: `Company ${evseId}`, locations: { [location]: { evses: [{ evseId, name: 'n', auth: { password: 'p' }, meter: { startWh: 1 }, requirePlugIn: true, fixedCable: true }, { evseId: ' ' }] } } } } } } });
    await write('b.json', at('E1', 'C1', 'L2', 'B'));
    await write('c.json', at('E1', 'C2', 'L1', 'C'));
    await write('d.json', at('E2', 'C1', 'L1', 'D'));
    await write('main.json', { ...at('E1', 'C1', 'L1', 'A'), includes: ['b.json', 'c.json', 'd.json'] });
    const { entries } = await loadEvseConfig('main.json');
    expect(entries.map(e => [e.evseId, e.environment?.id, e.company?.id, e.location?.id])).toEqual([
      ['A', 'E1', 'C1', 'L1'], ['B', 'E1', 'C1', 'L2'], ['C', 'E1', 'C2', 'L1'], ['D', 'E2', 'C1', 'L1'],
    ]);
    expect(entries[0]).toMatchObject({ name: 'n', auth: { password: 'p' }, meter: { startWh: 1 }, requirePlugIn: true, fixedCable: true, company: { name: 'Company B' } });
  });
});
