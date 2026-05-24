/**
 * Domain Search MCP — Cloudflare Worker entry point.
 *
 * Hosts the domain-availability MCP server remotely (Streamable HTTP) and, by
 * default, exposes it through Cloudflare **Code Mode**: instead of advertising
 * 11 tool schemas to the model, the wrapped server exposes a single `code` tool
 * whose description is a compact TypeScript API. The model writes a short
 * program that calls those typed methods; that program runs in an isolated
 * Dynamic Worker sandbox and dispatches each tool call back to this Worker via
 * RPC. This keeps tool-related token usage roughly fixed regardless of how many
 * tools exist.
 *
 * Routes:
 *   POST/GET /mcp       — Code Mode MCP endpoint (token-efficient; default)
 *   POST/GET /mcp/raw   — Raw MCP endpoint exposing all 11 tools directly
 *   GET      /health    — health + configured data sources
 *   GET      /          — server info
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpHandler } from 'agents/mcp';
import { DynamicWorkerExecutor } from '@cloudflare/codemode';
import { codeMcpServer } from '@cloudflare/codemode/mcp';

import { setRuntime, type Env } from './runtime.js';
import { getConfig, getAvailableSources } from './config.js';
import { generateRequestId, setRequestId, clearRequestId, logger } from './utils/logger.js';
import { wrapError } from './utils/errors.js';
import { formatToolResult, formatToolError } from './utils/format.js';
import {
  searchDomainTool, searchDomainSchema, executeSearchDomain,
  bulkSearchTool, bulkSearchSchema, executeBulkSearch,
  compareRegistrarsTool, compareRegistrarsSchema, executeCompareRegistrars,
  suggestDomainsTool, suggestDomainsSchema, executeSuggestDomains,
  suggestDomainsSmartTool, suggestDomainsSmartSchema, executeSuggestDomainsSmart,
  tldInfoTool, tldInfoSchema, executeTldInfo,
  checkSocialsTool, checkSocialsSchema, executeCheckSocials,
  analyzeProjectTool, analyzeProjectSchema, executeAnalyzeProject,
  huntDomainsTool, huntDomainsSchema, executeHuntDomains,
  expiringDomainsTool, expiringDomainsSchema, executeExpiringDomains,
  aiHealthTool, aiHealthSchema, executeAiHealth,
} from './tools/index.js';

const SERVER_NAME = 'domain-search-mcp';
const SERVER_VERSION = '1.0.0-cf';

interface ToolRegistration {
  def: { name: string; description: string };
  // Raw zod shape of the tool's input object (drives both MCP tools/list and
  // the Code Mode TypeScript types).
  shape: Record<string, unknown>;
  execute: (input: any) => Promise<unknown>;
}

const TOOLS: ToolRegistration[] = [
  { def: searchDomainTool, shape: searchDomainSchema.shape, execute: executeSearchDomain },
  { def: bulkSearchTool, shape: bulkSearchSchema.shape, execute: executeBulkSearch },
  { def: compareRegistrarsTool, shape: compareRegistrarsSchema.shape, execute: executeCompareRegistrars },
  { def: suggestDomainsTool, shape: suggestDomainsSchema.shape, execute: executeSuggestDomains },
  { def: suggestDomainsSmartTool, shape: suggestDomainsSmartSchema.shape, execute: executeSuggestDomainsSmart },
  { def: tldInfoTool, shape: tldInfoSchema.shape, execute: executeTldInfo },
  { def: checkSocialsTool, shape: checkSocialsSchema.shape, execute: executeCheckSocials },
  { def: analyzeProjectTool, shape: analyzeProjectSchema.shape, execute: executeAnalyzeProject },
  { def: huntDomainsTool, shape: huntDomainsSchema.shape, execute: executeHuntDomains },
  { def: expiringDomainsTool, shape: expiringDomainsSchema.shape, execute: executeExpiringDomains },
  { def: aiHealthTool, shape: aiHealthSchema.shape, execute: executeAiHealth },
];

/** Build a fresh MCP server with all tools registered. */
function buildRawServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  // The SDK's registerTool generics infer the callback arg type from the
  // input schema; with a heterogeneous loop we register against a permissive
  // signature. At runtime `tool.shape` is a real Zod raw shape, so the SDK
  // still validates input and generates correct JSON Schema / Code Mode types.
  const registerTool = server.registerTool.bind(server) as (
    name: string,
    config: { description: string; inputSchema: Record<string, unknown> },
    cb: (args: unknown) => Promise<{
      content: Array<{ type: 'text'; text: string }>;
      isError?: boolean;
    }>,
  ) => void;

  for (const tool of TOOLS) {
    registerTool(
      tool.def.name,
      {
        description: tool.def.description,
        inputSchema: tool.shape,
      },
      async (args: unknown) => {
        const requestId = generateRequestId();
        setRequestId(requestId);
        try {
          const result = await tool.execute(args);
          return {
            content: [
              { type: 'text' as const, text: formatToolResult(tool.def.name, result, getConfig().outputFormat) },
            ],
          };
        } catch (error) {
          const wrapped = wrapError(error);
          logger.error('Tool call failed', { tool: tool.def.name, request_id: requestId, code: wrapped.code });
          return {
            content: [
              {
                type: 'text' as const,
                text: formatToolError(
                  {
                    code: wrapped.code,
                    userMessage: wrapped.userMessage,
                    retryable: wrapped.retryable,
                    suggestedAction: wrapped.suggestedAction,
                  },
                  getConfig().outputFormat,
                ),
              },
            ],
            isError: true,
          };
        } finally {
          clearRequestId();
        }
      },
    );
  }

  return server;
}

// Handlers are memoized per isolate. `env` (including the LOADER binding) is
// stable for the lifetime of an isolate, so building once is safe.
let codeHandler: ((request: Request, env: unknown, ctx: ExecutionContext) => Promise<Response>) | null = null;
let rawHandler: ((request: Request, env: unknown, ctx: ExecutionContext) => Promise<Response>) | null = null;

async function getCodeHandler(env: Env) {
  if (!codeHandler) {
    const upstream = buildRawServer();
    // globalOutbound defaults to null: the sandbox cannot make network calls.
    // Real I/O happens here in the host Worker when the sandbox dispatches a
    // tool call back over RPC.
    const executor = new DynamicWorkerExecutor({ loader: env.LOADER });
    const wrapped = await codeMcpServer({ server: upstream, executor });
    codeHandler = createMcpHandler(wrapped, { route: '/mcp' });
  }
  return codeHandler;
}

function getRawHandler() {
  if (!rawHandler) {
    rawHandler = createMcpHandler(buildRawServer(), { route: '/mcp/raw' });
  }
  return rawHandler;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    setRuntime(env, ctx);
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({
        status: 'ok',
        server: SERVER_NAME,
        version: SERVER_VERSION,
        transport: 'streamable-http',
        mode: 'code-mode',
        kv_cache: Boolean(env.DOMAIN_CACHE),
        sources: getAvailableSources(),
        endpoints: { mcp: '/mcp', raw_mcp: '/mcp/raw', health: '/health' },
      });
    }

    if (url.pathname === '/') {
      return Response.json({
        name: SERVER_NAME,
        version: SERVER_VERSION,
        transport: 'Streamable HTTP',
        endpoints: {
          mcp: '/mcp (Code Mode — token-efficient, single `code` tool)',
          raw_mcp: '/mcp/raw (all 11 tools exposed directly)',
          health: '/health',
        },
        docs: 'https://github.com/dorukardahan/domain-search-mcp',
      });
    }

    if (url.pathname === '/mcp/raw' || url.pathname.startsWith('/mcp/raw')) {
      return getRawHandler()(request, env, ctx);
    }

    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp')) {
      const handler = await getCodeHandler(env);
      return handler(request, env, ctx);
    }

    return new Response('Not found. Use /mcp (Code Mode) or /mcp/raw (all tools).', {
      status: 404,
    });
  },
};
