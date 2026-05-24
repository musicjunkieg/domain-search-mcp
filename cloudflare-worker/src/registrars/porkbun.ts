/**
 * Porkbun Registrar Adapter.
 *
 * Porkbun offers competitive pricing and a JSON API.
 * API Docs: https://porkbun.com/api/json/v3/documentation
 */

import { z } from 'zod';
import { RegistrarAdapter } from './base.js';
import type { DomainResult, TLDInfo } from '../types.js';
import { getConfig } from '../config.js';
import { logger } from '../utils/logger.js';
import {
  AuthenticationError,
  RateLimitError,
  RegistrarApiError,
} from '../utils/errors.js';

const PORKBUN_API_BASE = 'https://api.porkbun.com/api/json/v3';

// ═══════════════════════════════════════════════════════════════════════════
// Zod Schemas for API Response Validation
// SECURITY: Validate all external API responses to prevent unexpected data
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Base response schema - all Porkbun responses have this structure.
 */
const PorkbunBaseResponseSchema = z.object({
  status: z.enum(['SUCCESS', 'ERROR']),
  message: z.string().optional(),
});

/**
 * Domain availability check response schema.
 */
const PorkbunCheckResponseSchema = PorkbunBaseResponseSchema.extend({
  avail: z.number().optional(),  // 1 = available, 0 = taken
  premium: z.number().optional(), // 1 = premium
  yourPrice: z.string().optional(),
  retailPrice: z.string().optional(),
});

/**
 * Pricing response schema for a single TLD.
 */
const PorkbunTldPricingSchema = z.object({
  registration: z.string(),
  renewal: z.string(),
  transfer: z.string(),
  coupons: z.object({
    registration: z.object({
      code: z.string(),
      max_per_user: z.number(),
      first_year_only: z.string(),
      type: z.string(),
      amount: z.number(),
    }).optional(),
  }).optional(),
});

/**
 * Full pricing response schema.
 */
const PorkbunPricingResponseSchema = PorkbunBaseResponseSchema.extend({
  pricing: z.record(z.string(), PorkbunTldPricingSchema).optional(),
});

// Type inference from schemas
type PorkbunBaseResponse = z.infer<typeof PorkbunBaseResponseSchema>;

/**
 * Porkbun adapter implementation.
 */
export class PorkbunAdapter extends RegistrarAdapter {
  readonly name = 'Porkbun';
  readonly id = 'porkbun';

  private pricingCache: Record<string, { registration: number; renewal: number; transfer: number }> = {};

  constructor() {
    // Porkbun has generous rate limits, ~60/min is safe
    super(60);
  }

  /**
   * Check if Porkbun API is enabled.
   */
  isEnabled(): boolean {
    return getConfig().porkbun.enabled;
  }

  /**
   * Perform a POST request to the Porkbun API.
   *
   * Replicates axios error semantics: throws on non-2xx with status-aware
   * errors and maps timeouts/aborts to a RegistrarApiError timeout path.
   */
  private async post(path: string, body: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${PORKBUN_API_BASE}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      // Abort/timeout maps to the original ECONNABORTED path.
      if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw new RegistrarApiError(
          this.name,
          `Request timed out`,
          undefined,
          error,
        );
      }
      throw new RegistrarApiError(
        this.name,
        error instanceof Error ? error.message : 'Unknown error',
        undefined,
        error instanceof Error ? error : undefined,
      );
    }

    if (!response.ok) {
      const status = response.status;
      // Attempt to read a structured message from the body.
      let message: string | undefined;
      try {
        const data = (await response.json()) as PorkbunBaseResponse;
        message = data?.message;
      } catch {
        // Ignore body parse failures.
      }
      message = message || `HTTP ${status}`;

      if (status === 401 || status === 403) {
        throw new AuthenticationError('porkbun', message);
      }

      if (status === 429) {
        const retryAfter = response.headers.get('retry-after');
        throw new RateLimitError(
          'porkbun',
          retryAfter ? parseInt(retryAfter, 10) : undefined,
        );
      }

      throw new RegistrarApiError(this.name, message, status);
    }

    return response.json();
  }

  /**
   * Search for domain availability.
   */
  async search(domain: string, tld: string): Promise<DomainResult> {
    if (!this.isEnabled()) {
      throw new AuthenticationError(
        'porkbun',
        'API credentials not configured',
      );
    }

    const fullDomain = `${domain}.${tld}`;
    logger.debug('Porkbun search', { domain: fullDomain });

    try {
      // First, try to get pricing (this is cached)
      const pricing = await this.getPricing(tld);

      // Then check availability
      const availability = await this.checkAvailability(domain, tld);

      return this.createResult(domain, tld, {
        available: availability.available,
        premium: availability.premium,
        price_first_year: availability.price ?? pricing?.registration ?? null,
        price_renewal: pricing?.renewal ?? null,
        transfer_price: pricing?.transfer ?? null,
        privacy_included: true, // Porkbun includes WHOIS privacy
        source: 'porkbun_api',
        premium_reason: availability.premium ? 'Premium domain' : undefined,
      });
    } catch (error) {
      this.handleApiError(error, fullDomain);
      throw error; // Re-throw if not handled
    }
  }

  /**
   * Check domain availability.
   * SECURITY: Validates API response with Zod schema.
   */
  private async checkAvailability(
    domain: string,
    tld: string,
  ): Promise<{ available: boolean; premium: boolean; price?: number }> {
    const config = getConfig();
    const result = await this.retryWithBackoff(async () => {
      const data = await this.post('/domain/check', {
        apikey: config.porkbun.apiKey,
        secretapikey: config.porkbun.apiSecret,
        domain: `${domain}.${tld}`,
      });

      // Validate response with Zod schema
      const parseResult = PorkbunCheckResponseSchema.safeParse(data);
      if (!parseResult.success) {
        logger.warn('Porkbun API response validation failed', {
          domain: `${domain}.${tld}`,
          errors: parseResult.error.issues,
        });
        throw new RegistrarApiError(
          this.name,
          'Invalid API response format',
        );
      }

      const validated = parseResult.data;

      if (validated.status !== 'SUCCESS') {
        throw new RegistrarApiError(
          this.name,
          validated.message || 'Unknown error',
        );
      }

      return validated;
    }, `check ${domain}.${tld}`);

    return {
      available: result.avail === 1,
      premium: result.premium === 1,
      price: result.yourPrice ? parseFloat(result.yourPrice) : undefined,
    };
  }

  /**
   * Get pricing for a TLD.
   * SECURITY: Validates API response with Zod schema.
   */
  private async getPricing(
    tld: string,
  ): Promise<{ registration: number; renewal: number; transfer: number } | null> {
    // Check cache first
    if (this.pricingCache[tld]) {
      return this.pricingCache[tld];
    }

    const config = getConfig();
    try {
      const result = await this.retryWithBackoff(async () => {
        const data = await this.post('/pricing/get', {
          apikey: config.porkbun.apiKey,
          secretapikey: config.porkbun.apiSecret,
        });

        // Validate response with Zod schema
        const parseResult = PorkbunPricingResponseSchema.safeParse(data);
        if (!parseResult.success) {
          logger.warn('Porkbun pricing API response validation failed', {
            errors: parseResult.error.issues,
          });
          throw new RegistrarApiError(
            this.name,
            'Invalid pricing API response format',
          );
        }

        const validated = parseResult.data;

        if (validated.status !== 'SUCCESS') {
          throw new RegistrarApiError(
            this.name,
            validated.message || 'Failed to get pricing',
          );
        }

        return validated.pricing;
      }, 'get pricing');

      if (result) {
        // Cache all TLD pricing
        for (const [tldKey, prices] of Object.entries(result)) {
          this.pricingCache[tldKey] = {
            registration: parseFloat(prices.registration),
            renewal: parseFloat(prices.renewal),
            transfer: parseFloat(prices.transfer),
          };
        }
      }

      return this.pricingCache[tld] || null;
    } catch (error) {
      logger.warn('Failed to get Porkbun pricing', {
        tld,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Get TLD information.
   */
  async getTldInfo(tld: string): Promise<TLDInfo | null> {
    const pricing = await this.getPricing(tld);
    if (!pricing) return null;

    return {
      tld,
      description: `${tld.toUpperCase()} domain`,
      typical_use: this.getTldUseCase(tld),
      price_range: {
        min: pricing.registration,
        max: pricing.registration,
        currency: 'USD',
      },
      renewal_price_typical: pricing.renewal,
      restrictions: [],
      popularity: this.getTldPopularity(tld),
      category: this.getTldCategory(tld),
    };
  }

  /**
   * Handle API errors with user-friendly messages.
   *
   * With fetch, status-aware errors are already thrown by `post()`. This
   * handler preserves the original behavior of re-wrapping any other error
   * (and passing through our typed errors) into a RegistrarApiError.
   */
  private handleApiError(error: unknown, _domain: string): never {
    if (
      error instanceof AuthenticationError ||
      error instanceof RateLimitError ||
      error instanceof RegistrarApiError
    ) {
      throw error;
    }

    throw new RegistrarApiError(
      this.name,
      error instanceof Error ? error.message : 'Unknown error',
      undefined,
      error instanceof Error ? error : undefined,
    );
  }

  /**
   * Get typical use case for a TLD.
   */
  private getTldUseCase(tld: string): string {
    const useCases: Record<string, string> = {
      com: 'General commercial websites',
      io: 'Tech startups and SaaS products',
      dev: 'Developer tools and portfolios',
      app: 'Mobile and web applications',
      co: 'Companies and startups',
      net: 'Network services and utilities',
      org: 'Non-profit organizations',
      ai: 'AI and machine learning projects',
      xyz: 'Creative and unconventional projects',
    };
    return useCases[tld] || 'General purpose';
  }

  /**
   * Get TLD popularity rating.
   */
  private getTldPopularity(tld: string): 'high' | 'medium' | 'low' {
    const highPopularity = ['com', 'net', 'org', 'io', 'co'];
    const mediumPopularity = ['dev', 'app', 'ai', 'me'];

    if (highPopularity.includes(tld)) return 'high';
    if (mediumPopularity.includes(tld)) return 'medium';
    return 'low';
  }

  /**
   * Get TLD category.
   */
  private getTldCategory(tld: string): TLDInfo['category'] {
    const countryTlds = ['uk', 'de', 'fr', 'jp', 'cn', 'au', 'ca', 'us'];
    const sponsoredTlds = ['edu', 'gov', 'mil'];
    const newTlds = ['io', 'dev', 'app', 'ai', 'xyz', 'tech', 'cloud'];

    if (countryTlds.includes(tld)) return 'country';
    if (sponsoredTlds.includes(tld)) return 'sponsored';
    if (newTlds.includes(tld)) return 'new';
    return 'generic';
  }
}

/**
 * Singleton instance.
 */
export const porkbunAdapter = new PorkbunAdapter();
