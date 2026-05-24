/**
 * Aftermarket detection via nameserver fingerprints.
 *
 * Uses public DNS NS records to detect common parking/marketplace hosts.
 * This is ToS-safe and does not require API keys.
 *
 * On Cloudflare Workers there is no `node:dns` module, so NS resolution is
 * performed via DNS-over-HTTPS (Cloudflare's `cloudflare-dns.com` endpoint).
 */

import type { DomainResult } from '../types.js';
import { getConfig } from '../config.js';
import { logger } from '../utils/logger.js';
import { TtlCache } from '../utils/cache.js';

type AftermarketListing = DomainResult['aftermarket'];

type NsFingerprint = {
  source: string;
  type: 'aftermarket' | 'auction' | 'premium';
  nameservers: string[];
  url?: (domain: string) => string;
  note?: string;
};

let nsCacheInstance: TtlCache<AftermarketListing | null> | undefined;

function getNsCache(): TtlCache<AftermarketListing | null> {
  if (!nsCacheInstance) {
    nsCacheInstance = new TtlCache<AftermarketListing | null>(
      getConfig().aftermarket.nsCacheTtl,
    );
  }
  return nsCacheInstance;
}

const NS_FINGERPRINTS: NsFingerprint[] = [
  {
    source: 'sedo',
    type: 'aftermarket',
    nameservers: ['ns1.sedoparking.com', 'ns2.sedoparking.com'],
    url: (domain) =>
      `https://sedo.com/search/?keyword=${encodeURIComponent(domain)}`,
    note: 'Nameserver indicates Sedo parking. Verify listing on Sedo.',
  },
  {
    source: 'dan',
    type: 'aftermarket',
    nameservers: ['ns1.dan.com', 'ns2.dan.com'],
    url: (domain) => `https://dan.com/buy-domain/${encodeURIComponent(domain)}`,
    note: 'Nameserver indicates Dan parking. Verify listing on Dan.',
  },
  {
    source: 'afternic',
    type: 'aftermarket',
    nameservers: ['ns1.afternic.com', 'ns2.afternic.com'],
    url: (domain) =>
      `https://www.afternic.com/forsale/${encodeURIComponent(domain)}`,
    note: 'Nameserver indicates Afternic parking. Verify listing on Afternic.',
  },
];

/**
 * Resolve NS records via DNS-over-HTTPS (Cloudflare).
 * Returns lowercase nameserver hostnames (trailing dot stripped), or an empty
 * array on any failure/timeout.
 */
async function resolveNsDoH(domain: string, timeoutMs: number): Promise<string[]> {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=NS`;
  try {
    const res = await fetch(url, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    const data = await res.json() as { Answer?: Array<{ type: number; data: string }> };
    return (data.Answer || []).filter(a => a.type === 2).map(a => a.data.replace(/\.$/, '').toLowerCase());
  } catch { return []; }
}

export async function lookupAftermarketByNameserver(
  domain: string,
): Promise<AftermarketListing | null> {
  const config = getConfig();
  if (!config.aftermarket.nsEnabled) {
    return null;
  }

  const nsCache = getNsCache();
  const key = domain.toLowerCase();
  const cached = nsCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const nameservers = (await resolveNsDoH(domain, config.aftermarket.nsTimeoutMs)).map((ns) =>
      ns.toLowerCase(),
    );

    for (const fingerprint of NS_FINGERPRINTS) {
      const matches = fingerprint.nameservers.every((ns) =>
        nameservers.includes(ns),
      );
      if (!matches) {
        continue;
      }

      const listing: AftermarketListing = {
        type: fingerprint.type,
        price: null,
        currency: null,
        source: fingerprint.source,
        url: fingerprint.url ? fingerprint.url(domain) : undefined,
        note: fingerprint.note,
      };

      nsCache.set(key, listing);
      return listing;
    }
  } catch (error) {
    logger.debug('Nameserver aftermarket lookup failed', {
      domain,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  nsCache.set(key, null);
  return null;
}
