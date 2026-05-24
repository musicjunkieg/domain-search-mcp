/**
 * Configuration loader (Workers edition).
 *
 * Reads vars/secrets from the Worker `env` (via the runtime holder) instead of
 * `process.env`, and memoizes the parsed config per isolate. Call `getConfig()`
 * only from inside request-scoped code (after `setRuntime`), never at module
 * top level.
 *
 * The server works with no configuration at all (RDAP -> GoDaddy -> WHOIS).
 */

import type { Config } from './types.js';
import { getEnvVar } from './runtime.js';

function parseList(value: string | undefined, defaults: string[]): string[] {
  if (!value) return defaults;
  return value
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
}

function parseIntWithDefault(value: string | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (!value) return defaultValue;
  return value.toLowerCase() === 'true' || value === '1';
}

function parseOutputFormat(value: string | undefined): Config['outputFormat'] {
  const normalized = (value || '').toLowerCase();
  if (normalized === 'json' || normalized === 'both' || normalized === 'table') {
    return normalized;
  }
  return 'table';
}

/**
 * SECURITY: Validate external URLs to prevent SSRF attacks.
 * Blocks loopback, private ranges, link-local, non-HTTPS, and suspicious
 * hostname suffixes. Mirrors the stdio server's policy.
 */
function validateExternalUrl(
  url: string | undefined,
  allowLocalhost: boolean = false,
): string | undefined {
  if (!url) return undefined;

  try {
    const parsed = new URL(url);

    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return undefined;
    }

    const hostname = parsed.hostname.toLowerCase();

    const suspiciousPatterns = [
      /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\./,
      /\.internal$/i,
      /\.local$/i,
      /\.localhost$/i,
      /\.corp$/i,
      /\.home$/i,
      /\.lan$/i,
    ];
    for (const pattern of suspiciousPatterns) {
      if (pattern.test(hostname)) return undefined;
    }

    const forbiddenHosts = ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1'];
    if (forbiddenHosts.includes(hostname) && !allowLocalhost) {
      return undefined;
    }

    const privateRanges = [
      /^10\./,
      /^172\.(1[6-9]|2[0-9]|3[01])\./,
      /^192\.168\./,
      /^169\.254\./,
      /^fc00:/i,
      /^fe80:/i,
      /^fd[0-9a-f]{2}:/i,
    ];
    for (const range of privateRanges) {
      if (range.test(hostname)) return undefined;
    }

    const isLocalhost = forbiddenHosts.includes(hostname);
    if (parsed.protocol === 'http:' && !isLocalhost) {
      const allowedHttpHosts = ['95.111.240.197'];
      if (!allowedHttpHosts.includes(hostname)) return undefined;
    }

    return url;
  } catch {
    return undefined;
  }
}

function loadConfig(): Config {
  const hasPorkbun = !!(getEnvVar('PORKBUN_API_KEY') && getEnvVar('PORKBUN_API_SECRET'));
  const hasNamecheap = !!(getEnvVar('NAMECHEAP_API_KEY') && getEnvVar('NAMECHEAP_API_USER'));

  const pricingApiUrl = validateExternalUrl(getEnvVar('PRICING_API_BASE_URL'));

  const DEFAULT_QWEN_ENDPOINT = 'http://95.111.240.197:8000';
  const userQwenEndpoint = getEnvVar('QWEN_INFERENCE_ENDPOINT');
  const qwenEndpoint = userQwenEndpoint
    ? validateExternalUrl(userQwenEndpoint, true)
    : DEFAULT_QWEN_ENDPOINT;
  const hasPricingApi = !!pricingApiUrl;
  const hasQwen = !!qwenEndpoint;

  const hasTogetherAi = !!getEnvVar('TOGETHER_API_KEY');

  const negativeCacheUrl = validateExternalUrl(getEnvVar('NEGATIVE_CACHE_URL'));
  const hasNegativeCache = parseBool(getEnvVar('NEGATIVE_CACHE_ENABLED'), false) && !!negativeCacheUrl;

  return {
    porkbun: {
      apiKey: getEnvVar('PORKBUN_API_KEY'),
      apiSecret: getEnvVar('PORKBUN_API_SECRET'),
      enabled: hasPorkbun,
    },
    namecheap: {
      apiKey: getEnvVar('NAMECHEAP_API_KEY'),
      apiUser: getEnvVar('NAMECHEAP_API_USER'),
      clientIp: getEnvVar('NAMECHEAP_CLIENT_IP'),
      enabled: hasNamecheap,
    },
    pricingApi: {
      baseUrl: pricingApiUrl,
      enabled: hasPricingApi,
      timeoutMs: parseIntWithDefault(getEnvVar('PRICING_API_TIMEOUT_MS'), 2500),
      maxQuotesPerSearch: parseIntWithDefault(getEnvVar('PRICING_API_MAX_QUOTES_SEARCH'), 0),
      maxQuotesPerBulk: parseIntWithDefault(getEnvVar('PRICING_API_MAX_QUOTES_BULK'), 0),
      concurrency: parseIntWithDefault(getEnvVar('PRICING_API_CONCURRENCY'), 8),
      token: getEnvVar('PRICING_API_TOKEN'),
    },
    qwenInference: {
      endpoint: qwenEndpoint,
      apiKey: getEnvVar('QWEN_API_KEY'),
      enabled: hasQwen,
      timeoutMs: parseIntWithDefault(getEnvVar('QWEN_TIMEOUT_MS'), 15000),
      maxRetries: parseIntWithDefault(getEnvVar('QWEN_MAX_RETRIES'), 2),
    },
    togetherAi: {
      apiKey: getEnvVar('TOGETHER_API_KEY'),
      enabled: hasTogetherAi,
      timeoutMs: parseIntWithDefault(getEnvVar('TOGETHER_TIMEOUT_MS'), 30000),
      maxRetries: parseIntWithDefault(getEnvVar('TOGETHER_MAX_RETRIES'), 2),
      defaultModel: getEnvVar('TOGETHER_DEFAULT_MODEL') || 'qwen3-14b-instruct',
    },
    logLevel: (getEnvVar('LOG_LEVEL') as Config['logLevel']) || 'info',
    cache: {
      availabilityTtl: parseIntWithDefault(getEnvVar('CACHE_TTL_AVAILABILITY'), 60),
      pricingTtl: parseIntWithDefault(getEnvVar('CACHE_TTL_PRICING'), 3600),
      sedoTtl: parseIntWithDefault(getEnvVar('CACHE_TTL_SEDO'), 3600),
      redisUrl: undefined,
    },
    rateLimitPerMinute: parseIntWithDefault(getEnvVar('RATE_LIMIT_PER_MINUTE'), 60),
    allowedTlds: parseList(getEnvVar('ALLOWED_TLDS'), [
      'com', 'io', 'dev', 'app', 'co', 'net', 'org', 'xyz', 'ai', 'sh', 'me', 'cc',
    ]),
    denyTlds: parseList(getEnvVar('DENY_TLDS'), ['localhost', 'internal', 'test', 'local']),
    dryRun: parseBool(getEnvVar('DRY_RUN'), false),
    outputFormat: parseOutputFormat(getEnvVar('OUTPUT_FORMAT')),
    aftermarket: {
      sedoEnabled: parseBool(getEnvVar('SEDO_FEED_ENABLED'), true),
      sedoFeedUrl: getEnvVar('SEDO_FEED_URL') || 'https://sedo.com/txt/auctions_us.txt',
      nsEnabled: parseBool(getEnvVar('AFTERMARKET_NS_ENABLED'), true),
      nsCacheTtl: parseIntWithDefault(
        getEnvVar('CACHE_TTL_AFTERMARKET_NS'),
        parseIntWithDefault(getEnvVar('CACHE_TTL_AVAILABILITY'), 60),
      ),
      nsTimeoutMs: parseIntWithDefault(getEnvVar('AFTERMARKET_NS_TIMEOUT_MS'), 1500),
    },
    negativeCache: {
      enabled: hasNegativeCache,
      baseUrl: negativeCacheUrl,
      token: getEnvVar('NEGATIVE_CACHE_TOKEN'),
      timeoutMs: parseIntWithDefault(getEnvVar('NEGATIVE_CACHE_TIMEOUT_MS'), 2000),
      reportBatchSize: parseIntWithDefault(getEnvVar('NEGATIVE_CACHE_BATCH_SIZE'), 50),
      reportDebounceMs: parseIntWithDefault(getEnvVar('NEGATIVE_CACHE_DEBOUNCE_MS'), 5000),
      localCacheTtl: parseIntWithDefault(getEnvVar('NEGATIVE_CACHE_LOCAL_TTL'), 3600),
      concurrency: parseIntWithDefault(getEnvVar('NEGATIVE_CACHE_CONCURRENCY'), 2),
    },
  };
}

let cached: Config | undefined;

/** Parsed, memoized config for the current isolate. */
export function getConfig(): Config {
  if (!cached) {
    cached = loadConfig();
  }
  return cached;
}

export function hasRegistrarApi(): boolean {
  const config = getConfig();
  return config.pricingApi.enabled || config.porkbun.enabled || config.namecheap.enabled;
}

export function getAvailableSources(): string[] {
  const config = getConfig();
  const sources: string[] = [];
  if (config.negativeCache.enabled) sources.push('negative_cache');
  if (config.qwenInference?.enabled) sources.push('qwen_inference');
  if (config.togetherAi?.enabled) sources.push('together_ai');
  if (config.pricingApi.enabled) sources.push('pricing_api');
  if (config.porkbun.enabled) sources.push('porkbun');
  if (config.namecheap.enabled) sources.push('namecheap');
  sources.push('rdap', 'whois');
  return sources;
}
