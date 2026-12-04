import { lookup } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import { BlockList } from 'node:net';
import type { FetchLike } from './upstream-balance';

const reserved = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) reserved.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  reserved.addSubnet(address, bits, 'ipv6');
}
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

export function isPublicBalanceAddress(address: string, family: number): boolean {
  if (family === 4) return !reserved.check(address, 'ipv4');
  return family === 6 && globalIPv6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

export type BalanceProbeStatus = 'auth' | 'rate_limited' | 'unsupported' | 'timeout' | 'connection';

export function createBalanceHttpsFetch(
  baseUrl: string,
  budget: AbortSignal,
  report: (status: BalanceProbeStatus) => void,
  throttle: { until: number },
): FetchLike {
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password
      || url.origin !== new URL(baseUrl).origin || url.hostname.startsWith('[')
      || /^\d+(?:\.\d+){3}$/.test(url.hostname)) {
      report('connection');
      throw new Error('Invalid balance probe destination');
    }
    if (throttle.until > Date.now()) {
      report('rate_limited');
      return new Response(null, { status: 429 });
    }

    const signal = init?.signal ? AbortSignal.any([budget, init.signal]) : budget;
    try {
      return await new Promise<Response>((resolve, reject) => {
        const options: RequestOptions & { autoSelectFamily: false } = {
          agent: false,
          autoSelectFamily: false,
          rejectUnauthorized: true,
          headers: Object.fromEntries(new Headers(init?.headers)),
          signal,
          lookup(host, _options, callback) {
            lookup(host, { all: true }, (error, addresses) => {
              const verified = !error && addresses.length > 0
                && addresses.every(({ address, family }) => isPublicBalanceAddress(address, family));
              if (!verified) {
                callback(new Error('Balance probe DNS verification failed'), '', 4);
                return;
              }
              const { address, family } = addresses.find((item) => item.family === 4) ?? addresses[0];
              callback(null, address, family);
            });
          },
        };
        const req = request(url, options, (res) => {
          const status = res.statusCode ?? 502;
          if (status < 200 || status >= 300) {
            if (status === 429 || (status === 503 && res.headers['retry-after'])) {
              const retryAfter = res.headers['retry-after'];
              const retryAt = retryAfter && /^\d+$/.test(retryAfter)
                ? Date.now() + Number(retryAfter) * 1000
                : Date.parse(retryAfter ?? '');
              const fallback = Date.now() + 60_000;
              const until = Number.isFinite(retryAt) ? Math.min(retryAt, 8.64e15) : fallback;
              throttle.until = Math.max(throttle.until, fallback, until);
              report('rate_limited');
            } else {
              report(status === 401 || status === 403 ? 'auth' : 'unsupported');
            }
            res.destroy();
            resolve(new Response(null, { status: status < 200 ? 502 : status }));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > 64 * 1024) res.destroy(new Error('Balance response exceeded size limit'));
            else chunks.push(chunk);
          });
          res.on('error', reject);
          res.on('end', () => resolve(new Response(
            status === 204 || status === 205 ? null : Buffer.concat(chunks).toString('utf8'),
            { status },
          )));
        });
        req.on('error', reject);
        req.end();
      });
    } catch (error) {
      report(signal.aborted ? 'timeout' : 'connection');
      throw error;
    }
  };
}
