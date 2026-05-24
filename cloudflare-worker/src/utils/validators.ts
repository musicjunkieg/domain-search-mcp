/**
 * Domain name validators. Ported verbatim except config is read lazily via
 * getConfig() instead of a module-level singleton.
 */

import { getConfig } from '../config.js';
import { InvalidDomainError, UnsupportedTldError } from './errors.js';

const DOMAIN_LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const TLD_PATTERN = /^[a-z]{2,63}$/i;
const INVALID_CHARS = /[^a-z0-9.-]/i;

export function validateDomainName(name: string): string {
  const normalized = name.trim().toLowerCase();

  if (!normalized) {
    throw new InvalidDomainError(name, 'Domain name cannot be empty');
  }

  if (normalized.length > 63) {
    throw new InvalidDomainError(name, `Domain name too long (${normalized.length} chars, max 63)`);
  }

  if (INVALID_CHARS.test(normalized)) {
    const invalidChar = normalized.match(INVALID_CHARS)?.[0];
    throw new InvalidDomainError(name, `Contains invalid character: "${invalidChar}"`);
  }

  if (!DOMAIN_LABEL_PATTERN.test(normalized)) {
    if (normalized.startsWith('-')) {
      throw new InvalidDomainError(name, 'Cannot start with a hyphen');
    }
    if (normalized.endsWith('-')) {
      throw new InvalidDomainError(name, 'Cannot end with a hyphen');
    }
    throw new InvalidDomainError(name, 'Invalid format. Use only letters, numbers, and hyphens.');
  }

  return normalized;
}

export function validateTld(tld: string): string {
  const config = getConfig();
  const normalized = tld.replace(/^\./, '').trim().toLowerCase();

  if (!normalized) {
    throw new UnsupportedTldError(tld, config.allowedTlds);
  }
  if (!TLD_PATTERN.test(normalized)) {
    throw new UnsupportedTldError(normalized, config.allowedTlds);
  }
  if (config.denyTlds.includes(normalized)) {
    throw new UnsupportedTldError(normalized, config.allowedTlds);
  }
  if (config.allowedTlds.length > 0 && !config.allowedTlds.includes(normalized)) {
    throw new UnsupportedTldError(normalized, config.allowedTlds);
  }

  return normalized;
}

export function parseDomain(fullDomain: string): { name: string; tld: string } {
  const normalized = fullDomain.trim().toLowerCase();
  const lastDot = normalized.lastIndexOf('.');
  if (lastDot === -1) {
    throw new InvalidDomainError(fullDomain, 'No TLD found. Include the extension (e.g., "example.com")');
  }
  const name = normalized.slice(0, lastDot);
  const tld = normalized.slice(lastDot + 1);
  return { name: validateDomainName(name), tld: validateTld(tld) };
}

export function validateTlds(tlds: string[]): string[] {
  if (!tlds || tlds.length === 0) {
    return ['com', 'io', 'dev'];
  }
  return tlds.map(validateTld);
}

export function isFullDomain(input: string): boolean {
  return input.includes('.');
}

export function buildDomain(name: string, tld: string): string {
  return `${validateDomainName(name)}.${validateTld(tld)}`;
}

export function validateRegistrar(registrar: string): string {
  const normalized = registrar.trim().toLowerCase();
  const validRegistrars = ['porkbun', 'namecheap'];
  if (!validRegistrars.includes(normalized)) {
    throw new Error(`Invalid registrar: "${registrar}". Valid options: ${validRegistrars.join(', ')}`);
  }
  return normalized;
}
