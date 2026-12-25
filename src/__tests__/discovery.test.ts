import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Nothing goes over the real network, where other devices listen. */
const network = vi.hoisted(() => ({ mdns: undefined as any, socket: undefined as any }));
vi.mock('multicast-dns', () => ({ default: () => network.mdns }));
vi.mock('node:dgram', () => ({ default: { createSocket: () => network.socket } }));

const { startMdns } = await import('../discovery/alfenMdns.js');
const { startAlfenSsdp } = await import('../discovery/alfenSsdp.js');

const getLanIps = () => ['192.0.2.7'];

beforeEach(() => {
  vi.useFakeTimers();
  network.mdns = Object.assign(new EventEmitter(), { respond: vi.fn(), destroy: vi.fn() });
  network.socket = Object.assign(new EventEmitter(), {
    send: vi.fn(), close: vi.fn(), addMembership: vi.fn(), bind: vi.fn((_port: number, ready: () => void) => ready()),
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('mDNS', () => {
  const answers = () => network.mdns.respond.mock.calls.at(-1)[0].answers as Array<{ name: string; type: string; data: any }>;
  const ask = (name: string) => {
    network.mdns.respond.mockClear();
    network.mdns.emit('query', { questions: [{ name, type: 'PTR' }] });
    return network.mdns.respond.mock.calls.length;
  };

  it('announces every charger with its address', () => {
    const { stop } = startMdns({ chargerId: 'x', chargerIds: ['EV 1', 'EV_2'], port: 3000, model: 'M', firmwareVersion: '1.2', getLanIps });
    expect(answers().filter(a => a.type === 'PTR').map(a => a.data)).toEqual(['ev-1._alfen._tcp.local', 'ev-2._alfen._tcp.local']);
    expect(answers().find(a => a.type === 'SRV')!.data).toMatchObject({ port: 3000, target: 'ev-1.local' });
    expect(answers().find(a => a.type === 'TXT')!.data).toEqual(['id=EV 1', 'vendor=Alfen', 'model=M', 'firmware=1.2', 'device=/device.xml?evseId=EV%201']);
    expect(answers().find(a => a.type === 'A')).toMatchObject({ name: 'ev-1.local', data: '192.0.2.7' });
    stop();
  });

  it('answers questions about itself only, whatever the case', () => {
    const { stop } = startMdns({ chargerId: 'EV-1', port: 3000, getLanIps, serviceType: '_Brand._tcp.local', instancePrefix: 'BR-' });
    for (const name of ['_brand._tcp.local', '_Brand._TCP.local', 'br-ev-1._brand._tcp.local', 'BR-ev-1.local']) expect(ask(name), name).toBe(1);
    expect(ask('_printer._tcp.local')).toBe(0);
    network.mdns.emit('query', {});
    expect(network.mdns.respond).not.toHaveBeenCalled();
    stop();
  });

  it('repeats itself until it is stopped, also after an error or without a network', () => {
    const { stop } = startMdns({ chargerId: '***', port: 3000, getLanIps: () => [] });
    expect(answers().some(a => a.type === 'A')).toBe(false);
    network.mdns.respond.mockImplementationOnce(() => { throw new Error('no network'); });
    vi.advanceTimersByTime(20_000);
    expect(network.mdns.respond).toHaveBeenCalledTimes(3);
    network.mdns.destroy.mockImplementation(() => { throw new Error('already closed'); });
    stop();
    vi.advanceTimersByTime(60_000);
    expect(network.mdns.respond).toHaveBeenCalledTimes(3);
  });
});

describe('SSDP', () => {
  const start = (properties = {}) => startAlfenSsdp({ chargerId: 'EV-1', port: 3000, scheme: 'http', getLanIps, ...properties });
  const search = (st?: string, first = 'M-SEARCH * HTTP/1.1') => {
    network.socket.send.mockClear();
    network.socket.emit('message', Buffer.from([first, ...(st ? [`ST: ${st}`] : []), '', ''].join('\r\n')), { address: '192.0.2.9', port: 5000 });
    return network.socket.send.mock.calls.map(([text, port, address]: [Buffer, number, string]) => ({ text: text.toString(), port, address }));
  };

  it('announces itself on the multicast address, and again every 30 seconds', () => {
    const { stop } = start({ chargerIds: ['EV-1', 'EV-2'] });
    expect(network.socket.addMembership).toHaveBeenCalledWith('239.255.255.250');
    expect(network.socket.send).toHaveBeenCalledTimes(6);
    const [text, port, address] = network.socket.send.mock.calls[0];
    expect([port, address]).toEqual([1900, '239.255.255.250']);
    expect(text.toString()).toMatch(/^NOTIFY \* HTTP\/1.1\r\n[^]*LOCATION: http:\/\/192.0.2.7:3000\/device.xml\?evseId=EV-1\r\n/);
    vi.advanceTimersByTime(30_000);
    expect(network.socket.send).toHaveBeenCalledTimes(12);
    stop();
    vi.advanceTimersByTime(30_000);
    expect(network.socket.send).toHaveBeenCalledTimes(12);
    expect(network.socket.close).toHaveBeenCalled();
  });

  it('answers whoever searches for it', () => {
    const { stop } = start();
    const [answer, ...more] = search('urn:alfen:device:chargepoint:1');
    expect(more).toEqual([]);
    expect(answer).toMatchObject({ port: 5000, address: '192.0.2.9' });
    expect(answer.text).toMatch(/^HTTP\/1.1 200 OK\r\n[^]*USN: uuid:ev100000-0000-0000-0000-000000000000::urn:alfen:device:chargepoint:1\r\n/);
    expect(search('ssdp:all')).toHaveLength(3);
    expect(search('urn:schemas-upnp-org:device:Printer:1')).toEqual([]);
    stop();
  });

  it('does not answer announcements of other devices', () => {
    const { stop } = start();
    expect(search(undefined, 'NOTIFY * HTTP/1.1')).toEqual([]);
    stop();
  });

  it('survives errors of the network', () => {
    network.socket.addMembership.mockImplementation(() => { throw new Error('no multicast'); });
    network.socket.close.mockImplementation(() => { throw new Error('not running'); });
    const { stop } = start({ getLanIps: () => [] });
    expect(network.socket.send.mock.calls[0][0].toString()).toContain('LOCATION: http://127.0.0.1:3000/');
    expect(() => network.socket.emit('error', new Error('in use'))).not.toThrow();
    expect(stop).not.toThrow();
  });
});
