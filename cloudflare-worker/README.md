# domain-search-mcp-worker

A remote, **token-efficient** Cloudflare Workers deployment of
[`domain-search-mcp`](https://github.com/dorukardahan/domain-search-mcp).

It hosts the same 11 domain tools over the MCP **Streamable HTTP** transport and
wraps them in Cloudflare **Code Mode**, so an MCP client/agent sees a single
`code` tool (a compact TypeScript API) instead of 11 separate tool schemas. The
model writes a short program against that API; the program runs in an isolated
Dynamic Worker sandbox and dispatches each call back to this Worker via RPC.
Tool-related context stays roughly fixed no matter how many tools exist.

## How it differs from the stdio/Node server

This is a standalone project (its own `package.json`/`wrangler.jsonc`). The
business logic is ported 1:1; only the platform plumbing changed:

| Concern | Node server | This Worker |
|---|---|---|
| Transport | stdio + Express HTTP | `createMcpHandler` (Streamable HTTP), stateless |
| Token usage | one schema per tool | **Code Mode**: one `code` tool |
| HTTP client | `axios` | global `fetch` |
| WHOIS (port 43) | `net` raw TCP | `cloudflare:sockets` `connect()` |
| Nameserver lookups | `node:dns` | DNS-over-HTTPS (`cloudflare-dns.com`) |
| Cache | in-memory / Redis (`ioredis`) | in-memory L1 + **Workers KV** L2 |
| Config | `process.env` (dotenv) | Worker `env` (vars + secrets), read lazily |
| `analyze_project` | local filesystem scan | **GitHub repo only** (REST API) |
| Negative-cache reporting | debounced timer batches | fire-and-forget via `waitUntil` |

## Endpoints

| Route | Purpose |
|---|---|
| `POST/GET /mcp` | **Code Mode** MCP endpoint (token-efficient; default) |
| `POST/GET /mcp/raw` | Raw MCP endpoint exposing all 11 tools directly |
| `GET /health` | Health + configured data sources + whether KV is bound |
| `GET /` | Server info |

## Prerequisites

- A Cloudflare account with **Workers** and **Workers KV**.
- **Worker Loaders** enabled for your account — this powers the Code Mode
  sandbox (`worker_loaders` binding). It is a newer platform feature; if
  `wrangler deploy` rejects the binding, request access / enable it for the
  account, or run only the `/mcp/raw` endpoint until it's available.
- `wrangler` (installed as a dev dependency here).

## Setup & deploy

```bash
npm install

# 1. Create the KV namespace and paste the returned ids into wrangler.jsonc
npx wrangler kv namespace create DOMAIN_CACHE
npx wrangler kv namespace create DOMAIN_CACHE --preview

# 2. (Optional) set secrets — the server works with NONE of these
npx wrangler secret put PRICING_API_BASE_URL
npx wrangler secret put PRICING_API_TOKEN
npx wrangler secret put PORKBUN_API_KEY
npx wrangler secret put PORKBUN_API_SECRET
npx wrangler secret put GITHUB_TOKEN        # raises analyze_project rate limits

# 3. Typecheck and deploy
npm run typecheck
npm run deploy
```

The server is then available at
`https://domain-search-mcp-worker.<your-subdomain>.workers.dev/mcp`.

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in any secrets you want locally
npm run dev                      # wrangler dev (defaults to http://localhost:8787)
```

Inspect it with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector@latest
# connect (Streamable HTTP) to http://localhost:8787/mcp
```

## Connecting a client

Streamable-HTTP MCP client config:

```json
{
  "mcpServers": {
    "domain-search": {
      "type": "http",
      "url": "https://domain-search-mcp-worker.<your-subdomain>.workers.dev/mcp"
    }
  }
}
```

Use `/mcp/raw` instead if your client doesn't support Code Mode or you want the
tools exposed individually.

## Configuration

All configuration is via Worker vars (`wrangler.jsonc` `vars`) and secrets
(`wrangler secret put`). The variable names match the upstream project's env
vars (e.g. `PRICING_API_BASE_URL`, `PORKBUN_API_KEY`, `NAMECHEAP_*`,
`QWEN_INFERENCE_ENDPOINT`, `NEGATIVE_CACHE_*`, `CACHE_TTL_*`, `OUTPUT_FORMAT`,
`LOG_LEVEL`). See `.dev.vars.example` and the upstream `docs/CONFIGURATION.md`.

## Notes / limitations

- **Worker Loaders** is required for `/mcp` (Code Mode). `/mcp/raw` works without it.
- `analyze_project` only supports public GitHub repos (no local filesystem on Workers).
- WHOIS uses outbound TCP on port 43 via `cloudflare:sockets`; ensure your
  account/plan permits outbound sockets.
- KV enforces a 60s minimum entry TTL, so very short availability TTLs are
  clamped up to 60s for the shared (L2) cache.
