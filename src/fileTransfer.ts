/** Transfers over HTTP and HTTPS, for chargers that really download firmware and upload logs. */
export const REAL_TRANSFER_PROTOCOLS = 'HTTP,HTTPS';
const TIMEOUT_MS = 120_000;

async function request(location: string, options: RequestInit): Promise<Response> {
  const url = new URL(location);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`cannot transfer files with ${url.protocol}//`);
  const headers = new Headers(options.headers);
  if (url.username || url.password) {
    // fetch() does not accept these in the address
    const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    headers.set('Authorization', `Basic ${Buffer.from(credentials).toString('base64')}`);
    url.username = url.password = '';
  }
  const response = await fetch(url, { ...options, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  return response;
}

export async function download(location: string): Promise<Buffer> {
  return Buffer.from(await (await request(location, {})).arrayBuffer());
}

/** Puts the file in a directory, which is what `location` means in OCPP. */
export async function upload(directory: string, fileName: string, text: string): Promise<void> {
  const url = new URL(directory);
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(fileName)}`;
  const response = await request(url.href, { method: 'PUT', body: text, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  await response.body?.cancel();
}
