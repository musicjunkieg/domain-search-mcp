/**
 * Per-isolate runtime holder.
 *
 * Cloudflare Workers expose bindings (KV, the Worker Loader, vars, and secrets)
 * through the `env` argument of the fetch handler rather than through
 * `process.env`. The rest of the codebase is structured around module-level
 * helpers (config, caches, adapters), so we stash the current request's `env`
 * and `ExecutionContext` here and read them lazily from inside request-scoped
 * functions. `setRuntime` MUST be called at the top of every `fetch` invocation
 * before any config/cache/adapter code runs.
 */

export interface Env {
  /** Dynamic Worker Loader binding used by Code Mode's sandbox executor. */
  LOADER: WorkerLoader;
  /** Shared availability/pricing cache (optional — falls back to in-memory). */
  DOMAIN_CACHE?: KVNamespace;
  /** vars + secrets are surfaced as string properties. */
  [key: string]: unknown;
}

let currentEnv: Env | undefined;
let currentCtx: ExecutionContext | undefined;

export function setRuntime(env: Env, ctx: ExecutionContext): void {
  currentEnv = env;
  currentCtx = ctx;
}

export function getEnv(): Env {
  if (!currentEnv) {
    throw new Error('Runtime env not initialized — setRuntime() must run first.');
  }
  return currentEnv;
}

/** Read a string var/secret from the Worker env. */
export function getEnvVar(name: string): string | undefined {
  const value = currentEnv?.[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The KV namespace used for the shared cache, if bound. */
export function getKv(): KVNamespace | undefined {
  return currentEnv?.DOMAIN_CACHE;
}

/** The Worker Loader binding used by the Code Mode executor. */
export function getLoader(): WorkerLoader {
  return getEnv().LOADER;
}

/**
 * Extend the request lifetime for background work (cache writes, negative-cache
 * reporting). No-ops if called outside a request.
 */
export function waitUntil(promise: Promise<unknown>): void {
  try {
    currentCtx?.waitUntil(promise.catch(() => undefined));
  } catch {
    /* not in a request context — ignore */
  }
}
