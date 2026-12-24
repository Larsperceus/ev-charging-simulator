import { describe, expect, it } from 'vitest';
import { checkAnswer, checkErrorCode, checkRequest } from '../ocppCompliance.js';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

const now = '2030-01-01T12:00:00Z';
const good = {
  BootNotification: { status: 'Accepted', currentTime: now, interval: 60 },
  Authorize: { idTagInfo: { status: 'Accepted', expiryDate: '2030-01-01T12:00:00.123+01:00', parentIdTag: 'GROUP' } },
};

describe('checks', () => {
  it('describes what is wrong with an answer', () => {
    expect(checkAnswer('BootNotification', good.BootNotification)).toEqual([]);
    expect(checkAnswer('BootNotification', { status: 'OK', currentTime: '2030-01-01 12:00', interval: '60' })).toEqual([
      'status must be one of Accepted, Pending, Rejected',
      'currentTime must be a valid date and time with a time zone',
      'interval must be integer',
    ]);
    expect(checkAnswer('Authorize', good.Authorize)).toEqual([]);
    expect(checkAnswer('Authorize', { idTagInfo: { parentIdTag: 'x'.repeat(21) } })).toEqual([
      'idTagInfo.status is missing', 'idTagInfo.parentIdTag must NOT have more than 20 characters',
    ]);
    expect(checkAnswer('StatusNotification', { status: 'Accepted' })).toEqual(['status is not part of OCPP 1.6']);
    expect(checkAnswer('Heartbeat', undefined)).toEqual(['the payload must be object']);
  });

  it('describes what is wrong with a request', () => {
    expect(checkRequest('RemoteStartTransaction', { idTag: 'A', connectorId: 1 })).toEqual([]);
    expect(checkRequest('RemoteStopTransaction', { connectorId: 1 })).toEqual([
      'transactionId is missing', 'connectorId is not part of OCPP 1.6']);
    expect(checkRequest('UpdateFirmware', { location: 'firmware.bin', retrieveDate: now })).toEqual(['location must be a valid URI']);
    expect(checkRequest('SetChargingProfile', {
      connectorId: 1,
      csChargingProfiles: {
        chargingProfileId: 1, stackLevel: 0, chargingProfilePurpose: 'TxProfile', chargingProfileKind: 'Relative',
        chargingSchedule: { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: 6.5 }, { limit: 6 }] },
      },
    })).toEqual(['csChargingProfiles.chargingSchedule.chargingSchedulePeriod[1].startPeriod is missing']);
    expect(checkRequest('VendorAction', { anything: true })).toEqual([]);
  });

  it('knows the error codes', () => {
    expect(checkErrorCode('OccurenceConstraintViolation')).toEqual([]);
    expect(checkErrorCode('Oops')).toEqual(['"Oops" is not an OCPP error code']);
  });
});

describe('a charger', () => {
  it('remembers what the CSMS did wrong and carries on', async () => {
    const t = await setup({}, { replies: { ...good, StartTransaction: { transactionId: 7 } } });
    expect(t.charger.getProtocolViolations()).toEqual([]);

    await t.charger.localStart();
    await t.request('Reset', { type: 'Later' });
    t.sendRaw('{oops');
    t.sendRaw('{"no":"frame"}');
    await t.request('GetConfiguration', {}); // so that the previous messages were handled
    const found = t.charger.getProtocolViolations().map(v => [v.kind, v.action, v.problem]);
    expect(found).toEqual([
      ['answer', 'StartTransaction', 'idTagInfo is missing'],
      ['request', 'Reset', 'type must be one of Hard, Soft'],
      ['message', undefined, 'not valid JSON'],
      ['message', undefined, 'not an OCPP message'],
    ]);
    expect(t.state().transactionId).toBe(7);
  });
});
