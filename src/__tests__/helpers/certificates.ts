import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { ECDSA_WITH_SHA256, bitString, der, distinguishedName, oid, sequence, toPem } from '../../certificates.js';

export type Issued = { pem: string; key: KeyObject; keyPem: string; commonName: string };
type Options = { issuer?: Issued; ca?: boolean; key?: KeyObject; publicKey?: KeyObject; from?: string; to?: string; dns?: string };

let serial = 0x1000;

export const newKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
const time = (date: string) => der(0x18, Buffer.from(new Date(date).toISOString().replace(/[-:T]|\.\d+/g, '')));
const name = (commonName: string) => distinguishedName({ organization: 'Test', commonName });

/** Signs itself unless an issuer is given. */
export function issue(commonName: string, { issuer, ca = false, key = newKey(), publicKey, from = '2020-01-01', to = '2040-01-01', dns }: Options = {}): Issued {
  serial += 1;
  const extensions = [
    sequence(oid('2.5.29.19'), der(0x01, Buffer.from([0xff])), der(0x04, ca ? sequence(der(0x01, Buffer.from([0xff]))) : sequence())),
    ...(dns ? [sequence(oid('2.5.29.17'), der(0x04, sequence(der(0x82, Buffer.from(dns)))))] : []),
  ];
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([serial >> 8, serial & 0xff])),
    ECDSA_WITH_SHA256,
    name(issuer?.commonName ?? commonName),
    sequence(time(from), time(to)),
    name(commonName),
    (publicKey ?? createPublicKey(key)).export({ type: 'spki', format: 'der' }),
    der(0xa3, sequence(...extensions)),
  );
  const pem = toPem('CERTIFICATE', sequence(body, ECDSA_WITH_SHA256, bitString(sign('sha256', body, issuer?.key ?? key))));
  return { pem, key, keyPem: key.export({ type: 'pkcs8', format: 'pem' }) as string, commonName };
}

/** What a certificate authority does: a certificate for the public key in the request. */
export function signRequest(csr: string, commonName: string, options: Options & { issuer: Issued }): string {
  const bytes = Buffer.from(csr.replace(/-----[^-]+-----/g, ''), 'base64');
  // The public key is the only part that starts with the identifier of an EC key
  const start = bytes.indexOf(Buffer.from('3059301306072a8648ce3d0201', 'hex'));
  const publicKey = createPublicKey({ key: bytes.subarray(start, start + 91), format: 'der', type: 'spki' });
  return issue(commonName, { ...options, publicKey }).pem;
}

