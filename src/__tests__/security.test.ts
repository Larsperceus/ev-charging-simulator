import { describe, expect, it, vi } from 'vitest';
import { registerCleanup, setup } from './helpers/mockCsms.js';

registerCleanup();

const credentials = (t: Awaited<ReturnType<typeof setup>>, index = -1) => {
  const header = t.requests.at(index)?.headers.authorization;
  return header && Buffer.from(header.replace('Basic ', ''), 'base64').toString();
};

describe('Basic Auth', () => {
  it('is only sent when configured, with the charge point identity as username', async () => {
    expect(credentials(await setup())).toBeUndefined();
    expect(credentials(await setup({ auth: { password: 'secret:1' } }))).toBe('EVSE-T:secret:1');
    expect(credentials(await setup({ auth: { password: 'x', username: 'other' } }))).toBe('other:x');
  });

  it('reconnects with a new password after AuthorizationKey changed', async () => {
    const t = await setup({ auth: { password: 'old-password' } });
    const change = (value: string) => t.request('ChangeConfiguration', { key: 'AuthorizationKey', value });
    expect(await change('too-short')).toEqual({ status: 'Rejected' });
    expect(await change('new-password-0123')).toEqual({ status: 'Accepted' });
    await vi.waitFor(() => expect(t.requests).toHaveLength(2), 3000);
    expect(credentials(t)).toBe('EVSE-T:new-password-0123');
    await vi.waitFor(() => expect(t.charger.isConnected()).toBe(true));

    expect(await t.request('GetConfiguration', { key: ['AuthorizationKey'] }))
      .toEqual({ configurationKey: [{ key: 'AuthorizationKey', readonly: false }], unknownKey: [] });
  });
});
