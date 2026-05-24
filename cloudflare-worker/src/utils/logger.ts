/**
 * Structured JSON logger with secret masking (Workers edition).
 *
 * Writes JSON lines to the Worker log stream (console.log). Reads the active
 * log level lazily from config so it works before/after `setRuntime`.
 */

import { getConfig } from '../config.js';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
  request_id?: string;
  [key: string]: unknown;
}

const SECRET_PATTERNS = [
  /Bearer\s+[^\s"']+/gi,
  /\b[a-zA-Z0-9]{32,}\b/g,
  /(?:api[_-]?key|secret|password|token)[\s:="']+[^\s"']+/gi,
  /\b(?:sk|pk|api|key|secret|token)[_-][a-zA-Z0-9]{16,}\b/gi,
];

function maskSecrets(value: unknown): unknown {
  if (typeof value === 'string') {
    let masked = value;
    for (const pattern of SECRET_PATTERNS) {
      masked = masked.replace(pattern, '[REDACTED]');
    }
    return masked;
  }
  if (Array.isArray(value)) {
    return value.map(maskSecrets);
  }
  if (value && typeof value === 'object') {
    const maskedObj: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      const lowerKey = key.toLowerCase();
      if (
        lowerKey.includes('secret') ||
        lowerKey.includes('password') ||
        lowerKey.includes('apikey') ||
        lowerKey.includes('api_key') ||
        lowerKey.includes('token')
      ) {
        maskedObj[key] = '[REDACTED]';
      } else {
        maskedObj[key] = maskSecrets(val);
      }
    }
    return maskedObj;
  }
  return value;
}

const LOG_LEVELS: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function currentLevel(): LogLevel {
  try {
    return getConfig().logLevel;
  } catch {
    return 'info';
  }
}

function shouldLog(level: LogLevel): boolean {
  return LOG_LEVELS[level] >= LOG_LEVELS[currentLevel()];
}

export function generateRequestId(): string {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

let currentRequestId: string | undefined;

export function setRequestId(id: string): void {
  currentRequestId = id;
}

export function clearRequestId(): void {
  currentRequestId = undefined;
}

function log(level: LogLevel, message: string, data?: Record<string, unknown>): void {
  if (!shouldLog(level)) return;

  const entry: LogEntry = {
    timestamp: new Date().toISOString(),
    level,
    message,
  };

  if (currentRequestId) {
    entry.request_id = currentRequestId;
  }

  if (data) {
    Object.assign(entry, maskSecrets(data) as Record<string, unknown>);
  }

  console.log(JSON.stringify(entry));
}

export const logger = {
  debug: (message: string, data?: Record<string, unknown>) => log('debug', message, data),
  info: (message: string, data?: Record<string, unknown>) => log('info', message, data),
  warn: (message: string, data?: Record<string, unknown>) => log('warn', message, data),
  error: (message: string, data?: Record<string, unknown>) => log('error', message, data),
  logError: (message: string, error: Error, data?: Record<string, unknown>) => {
    log('error', message, {
      ...data,
      error_name: error.name,
      error_message: error.message,
      error_stack: error.stack,
    });
  },
};
