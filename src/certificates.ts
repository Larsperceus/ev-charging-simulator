import { X509Certificate, createHash, createPublicKey, sign, type KeyObject } from 'node:crypto';

/* The few parts of ASN.1 DER that a signing request and the hashes of OCPP need. */

export function der(tag: number, ...content: Uint8Array[]): Buffer {
  const body = Buffer.concat(content);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  const hex = body.length.toString(16);
  const length = Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex');
  return Buffer.concat([Buffer.from([tag, 0x80 | length.length]), length, body]);
}

export const sequence = (...items: Uint8Array[]) => der(0x30, ...items);
export const bitString = (bytes: Uint8Array) => der(0x03, Buffer.from([0]), bytes);

export function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const groups = [part & 0x7f];
    for (let value = part >>> 7; value > 0; value >>>= 7) groups.unshift((value & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

export const ECDSA_WITH_SHA256 = sequence(oid('1.2.840.10045.4.3.2'));

export function distinguishedName({ organization, commonName }: { organization: string; commonName: string }): Buffer {
  const attribute = (type: string, value: string) => der(0x31, sequence(oid(type), der(0x0c, Buffer.from(value))));
  return sequence(attribute('2.5.4.10', organization), attribute('2.5.4.3', commonName));
}

export function toPem(label: string, bytes: Buffer): string {
  return `-----BEGIN ${label}-----\n${bytes.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;
}

/** Splits a value into the values directly inside it. */
function children(bytes: Buffer): Array<{ tag: number; whole: Buffer; content: Buffer }> {
  const result = [];
  for (let at = 0; at < bytes.length;) {
    let length = bytes[at + 1];
    let start = at + 2;
    if (length > 0x80) {
      const size = length & 0x7f;
      length = bytes.readUIntBE(start, size);
      start += size;
    }
    result.push({ tag: bytes[at], whole: bytes.subarray(at, start + length), content: bytes.subarray(start, start + length) });
    at = start + length;
  }
  return result;
}

/** A certificate signing request (PKCS#10) for an EC key. */
export function createSigningRequest(subject: { organization: string; commonName: string }, privateKey: KeyObject): string {
  const info = sequence(
    der(0x02, Buffer.from([0])),
    distinguishedName(subject),
    createPublicKey(privateKey).export({ type: 'spki', format: 'der' }),
    der(0xa0),
  );
  return toPem('CERTIFICATE REQUEST', sequence(info, ECDSA_WITH_SHA256, bitString(sign('sha256', info, privateKey))));
}

/** Throws when the text holds no certificate or one that cannot be read. */
export function parseCertificates(pem: string): X509Certificate[] {
  const blocks = pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g);
  if (!blocks) throw new Error('not a PEM certificate');
  return blocks.map(block => {
    try {
      return new X509Certificate(block);
    } catch {
      throw new Error('the certificate cannot be read');
    }
  });
}

export type CertificateHashData = {
  hashAlgorithm: 'SHA256' | 'SHA384' | 'SHA512';
  issuerNameHash: string;
  issuerKeyHash: string;
  serialNumber: string;
};

export const plainSerial = (serial: string) => serial.replace(/^0+(?=.)/, '').toUpperCase();

/** How OCPP refers to a certificate. `known` holds the certificates among which the issuer is looked up. */
export function hashData(
  certificate: X509Certificate, known: X509Certificate[], hashAlgorithm: CertificateHashData['hashAlgorithm'] = 'SHA256',
): CertificateHashData {
  const hash = (bytes: Buffer) => createHash(hashAlgorithm).update(bytes).digest('hex');
  const fields = children(children(children(certificate.raw)[0].content)[0].content);
  // version (optional), serial number, signature algorithm, issuer
  const issuerName = fields[fields[0].tag === 0xa0 ? 3 : 2].whole;
  const issuer = known.find(other => certificate.checkIssued(other)) ?? certificate;
  const [, publicKey] = children(children(issuer.publicKey.export({ type: 'spki', format: 'der' }))[0].content);
  return {
    hashAlgorithm,
    issuerNameHash: hash(issuerName),
    issuerKeyHash: hash(publicKey.content.subarray(1)), // without the count of unused bits
    serialNumber: plainSerial(certificate.serialNumber),
  };
}

export function commonNameOf(certificate: X509Certificate): string | undefined {
  return certificate.subject?.split('\n').find(line => line.startsWith('CN='))?.slice(3);
}

/** What is wrong with the certificate by itself, or undefined. */
export function certificateProblem(certificate: X509Certificate, at: Date): string | undefined {
  if (at < new Date(certificate.validFrom)) return `the certificate is not valid before ${certificate.validFrom}`;
  if (at > new Date(certificate.validTo)) return `the certificate expired on ${certificate.validTo}`;
  const { asymmetricKeyType, asymmetricKeyDetails } = certificate.publicKey;
  if (asymmetricKeyType?.startsWith('rsa') && (asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    return 'the RSA key is shorter than 2048 bits';
  }
  return undefined;
}

/** Follows the signatures from the first certificate to one of the roots. Returns what is wrong, or undefined. */
export function chainProblem(chain: X509Certificate[], roots: X509Certificate[], at: Date): string | undefined {
  const isIssuedBy = (child: X509Certificate, parent: X509Certificate) => child.checkIssued(parent) && child.verify(parent.publicKey);
  let current = chain[0];
  const between = chain.slice(1);
  for (;;) {
    const problem = certificateProblem(current, at);
    if (problem) return problem;
    const issuers = roots.filter(candidate => isIssuedBy(current, candidate));
    if (issuers.length > 0) {
      const problems = issuers.map(issuer => certificateProblem(issuer, at));
      return problems.includes(undefined) ? undefined : `of the root: ${problems[0]}`;
    }
    const next = between.findIndex(candidate => candidate.ca && isIssuedBy(current, candidate));
    if (next < 0) return 'the certificate is not signed by an installed root certificate';
    [current] = between.splice(next, 1);
  }
}
