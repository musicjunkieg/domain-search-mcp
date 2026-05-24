/**
 * Caching (Workers edition).
 *
 * L1: in-memory TTL cache (per isolate, survives between requests while the
 *     isolate is warm). No background timer — expiry is checked lazily on read
 *     (Workers don't allow long-lived setInterval outside a request).
 * L2: Workers KV (shared across isolates/instances), used when the DOMAIN_CACHE
 *     binding is present. Writes are flushed via waitUntil so they don't block
 *     the response.
 */

import type { DomainResult, TLDInfo } from '../types.js';
import { getConfig } from '../config.js';
import { getKv, waitUntil } from '../runtime.js';
import { logger } from './logger.js';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_MAX_CACHE_SIZE = 10000;

/** In-memory TTL cache with LRU eviction (insertion-order based). */
export class TtlCache<T> {
  private cache = new Map<string, CacheEntry<T>>();
  private readonly defaultTtlMs: number;
  private readonly maxSize: number;

  constructor(defaultTtlSeconds: number = 300, maxSize: number = DEFAULT_MAX_CACHE_SIZE) {
    this.defaultTtlMs = defaultTtlSeconds * 1000;
    this.maxSize = maxSize;
  }

  get(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;

    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }

    // LRU touch: re-insert to move to end.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, ttlMs?: number): void {
    const expiresAt = Date.now() + (ttlMs ?? this.defaultTtlMs);

    if (this.cache.has(key)) {
      this.cache.set(key, { value, expiresAt });
      return;
    }

    while (this.cache.size >= this.maxSize) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey === undefined) break;
      this.cache.delete(firstKey);
    }

    this.cache.set(key, { value, expiresAt });
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  delete(key: string): boolean {
    return this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

/**
 * Two-tier cache: in-memory L1 + Workers KV L2. KV is optional; without the
 * binding this behaves as a plain in-memory cache.
 */
export class HybridKvCache<T> {
  private readonly l1: TtlCache<T>;
  private readonly kvPrefix: string;
  private readonly defaultTtlSeconds: number;

  constructor(namespace: string, defaultTtlSeconds: number) {
    this.defaultTtlSeconds = defaultTtlSeconds;
    this.l1 = new TtlCache<T>(defaultTtlSeconds);
    this.kvPrefix = `dsmcp:${namespace}:`;
  }

  async get(key: string): Promise<T | undefined> {
    const local = this.l1.get(key);
    if (local !== undefined) return local;

    const kv = getKv();
    if (!kv) return undefined;

    try {
      const raw = await kv.get(this.kvPrefix + key);
      if (raw == null) return undefined;
      const value = JSON.parse(raw) as T;
      this.l1.set(key, value);
      return value;
    } catch (error) {
      logger.debug('KV get failed', { key, error: error instanceof Error ? error.message : 'unknown' });
      return undefined;
    }
  }

  set(key: string, value: T, ttlSeconds?: number): void {
    const ttl = ttlSeconds ?? this.defaultTtlSeconds;
    this.l1.set(key, value, ttl * 1000);

    const kv = getKv();
    if (kv) {
      // KV enforces a 60s minimum expiration TTL.
      const expirationTtl = Math.max(60, Math.floor(ttl));
      waitUntil(kv.put(this.kvPrefix + key, JSON.stringify(value), { expirationTtl }));
    }
  }
}

export function domainCacheKey(domain: string, source: string): string {
  return `domain:${domain.toLowerCase()}:${source}`;
}

export function tldCacheKey(tld: string): string {
  return `tld:${tld.toLowerCase()}`;
}

let domainCacheInstance: HybridKvCache<DomainResult> | undefined;
let tldCacheInstance: TtlCache<TLDInfo> | undefined;

/** Shared availability cache (in-memory L1 + KV L2). */
export function getDomainCache(): HybridKvCache<DomainResult> {
  if (!domainCacheInstance) {
    domainCacheInstance = new HybridKvCache<DomainResult>('domain', getConfig().cache.availabilityTtl);
  }
  return domainCacheInstance;
}

/** TLD metadata cache (in-memory only — small, static). */
export function getTldCache(): TtlCache<TLDInfo> {
  if (!tldCacheInstance) {
    tldCacheInstance = new TtlCache<TLDInfo>(86400);
  }
  return tldCacheInstance;
}
