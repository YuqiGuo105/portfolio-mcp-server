/**
 * Portfolio MCP Server — Streamable HTTP transport.
 *
 * Exposes /mcp as the MCP endpoint for ChatGPT, Copilot, Claude, and Cursor.
 * All tools are read-only, no-auth, non-destructive.
 *
 * Exposes /mcp/admin as the authenticated admin MCP endpoint.
 * Requires Supabase JWT with admin email. Tools include write operations.
 *
 * Env:
 *   PORT                         (default 8080)
 *   MCP_GATEWAY_URL              (existing MCP Gateway)
 *   MCP_GATEWAY_INTERNAL_TOKEN   (shared secret for gateway auth)
 *   SUPABASE_JWT_SECRET          (for admin auth)
 *   ADMIN_ALLOWED_EMAILS         (comma-separated admin emails)
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { tools } from './tools.js';
import { adminTools } from './admin-tools.js';
import { verifyAdminAuth, AuthError } from './admin-auth.js';
import http from 'node:http';
import { handleSearch } from './search/http.js';
import { pathToFileURL } from 'node:url';
import { operationContext, recordToolCall } from './operation-events.js';
import { withToolTimings } from './tool-timings.js';
import { analyzeVisitorTraffic } from './visitor-traffic-analysis.js';
import { registerWorkspace } from './workspace.js';
import { createToolRegistry } from './tool-registry.js';
import { createDiscoveryTools, registeredToolEntries } from './tool-discovery.js';
import {
  isWriteTool,
  operationAwaitingConfirmation,
  operationFailed,
  operationIsError,
  operationSucceeded,
} from './operation-status.js';
import { registerConnectionCheck, handleConnectionDiagnostics } from './connection-diagnostics.js';
import {
  annotationsForTool,
  inputSchemaForTool,
  loadToolCatalog,
  requiresExplicitConfirmation,
  toolsForPrincipal,
} from './catalog-client.js';
import { invocationForTool, invokeGatewayTool, invokeOwnerWrite } from './gateway-client.js';
import { invokeOwnerAdminTool, isOwnerAdminTool } from './owner-admin-client.js';
import {
  bearerChallenge,
  protectedResourceMetadata,
} from './oauth-resource.js';

const PORT = Number(process.env.PORT) || 8080;
const SERVER_VERSION = '1.3.0';

const TOOL_INVOCATION_INSTRUCTIONS = [
  'Invoke tools only through the callable returned by the client\'s current tool registry.',
  'Never infer, prefix, namespace, or otherwise construct a callable name from a UI label.',
  'For example, "Portfolio:search_portfolio" is a display label, not a callable tool name.',
  'The protocol-level portfolio-wide search tool is named "search_portfolio"; clients may expose it through a generated namespaced callable.',
  'If a callable is unavailable, refresh tool discovery and use the newly registered callable instead of retrying a guessed name.',
  'Prefer one search_portfolio call for cross-content discovery; search_projects and search_articles are compatible filtered alternatives, not mandatory additional steps.',
  'Use get_overview for a quick introduction, get_profile for live public education and work history, and match_role for source-linked evidence against job requirements.',
  'Use get_architecture_evolution for dated design decisions, trade-offs and documented incidents. Cite its commit evidence; it is not a live operations check.',
  'Use get_site_guide to say where on the site something is, with a direct link to that section. It is a map, not the content.',
  'Search includes short public excerpts; read a detail record only when the returned excerpt or approved evidence is insufficient. Related evidence does not establish every requirement. Never infer skills or years from a match alone.',
].join(' ');

// ── Create MCP Server ────────────────────────────────────────────────────

// ── Factory: create a fresh MCP server per request (stateless) ───────────

export function createServer(requestContext) {
  const srv = new McpServer({
    name: 'yuqi-portfolio',
    version: SERVER_VERSION,
    description: "Yuqi Guo's Portfolio — search projects, articles, and professional profile",
  }, {
    instructions: TOOL_INVOCATION_INSTRUCTIONS,
  });
  const registry = createToolRegistry(srv);

  for (const tool of tools) {
    registry.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.zodSchema,
        annotations: tool.annotations,
      },
      async (args) => withToolTimings(async () => {
        const startedAt = Date.now();
        try {
          const result = await tool.handler(args);
          const text = JSON.stringify(result);
          await recordToolCall({ context: requestContext, toolName: tool.name, status: 'completed',
            durationMs: Date.now() - startedAt, responseBytes: Buffer.byteLength(text) });
          return {
            content: [{ type: 'text', text }],
          };
        } catch (err) {
          await recordToolCall({ context: requestContext, toolName: tool.name, status: 'failed', durationMs: Date.now() - startedAt, errorCode: err.name || 'ToolError' });
          return publicToolError(err);
        }
      })
    );
  }

  registerConnectionCheck(registry, { surface: 'public', requestContext });
  return srv;
}

// ── Factory: admin MCP server (authenticated, includes write tools) ──────

export async function createAdminServer(authContext, catalogLoader = loadToolCatalog, { diagnosticsProbe } = {}) {
  authContext.actor = authContext.actor || `mcp-server:admin:${authContext.email}`;
  const requestContext = authContext.operationContext;
  const srv = new McpServer({
    name: 'yuqi-portfolio-admin',
    version: SERVER_VERSION,
    description: "Yuqi Guo's Portfolio Admin — manage content, media and operations (authenticated)",
  }, {
    instructions: TOOL_INVOCATION_INSTRUCTIONS,
  });
  const registry = createToolRegistry(srv);

  // Include public read tools
  for (const tool of tools) {
    registry.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.zodSchema,
        annotations: tool.annotations,
      },
      async (args) => {
        const startedAt = Date.now();
        try {
          const result = await tool.handler(args, authContext);
          await recordToolCall({ context: requestContext, toolName: tool.name, status: 'completed', durationMs: Date.now() - startedAt });
          return toolResult(result);
        } catch (err) {
          await recordToolCall({ context: requestContext, toolName: tool.name, status: 'failed', durationMs: Date.now() - startedAt, errorCode: err.name || 'ToolError' });
          return toolError(err);
        }
      }
    );
  }

  // Admin-only tools
  for (const tool of adminTools) {
    registry.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.zodSchema,
        annotations: tool.annotations,
      },
      async (args) => {
        const startedAt = Date.now();
        const write = isWriteTool(tool);
        const operationId = operationIdFor(args);
        try {
          const result = await tool.handler(args, authContext);
          await recordToolCall({ context: requestContext, toolName: tool.name, status: 'completed', durationMs: Date.now() - startedAt });
          if (!write) return toolResult(result);
          const receipt = operationSucceeded({ tool, operationId, result });
          return toolResult(receipt, { isError: operationIsError(receipt) });
        } catch (err) {
          await recordToolCall({ context: requestContext, toolName: tool.name, status: 'failed', durationMs: Date.now() - startedAt, errorCode: err.name || 'ToolError' });
          return write
            ? toolResult(operationFailed({ tool, operationId, error: err }), { isError: true })
            : toolError(err);
        }
      }
    );
  }

  const catalog = toolsForPrincipal(await catalogLoader(), authContext);
  registerWorkspace(registry, authContext, catalog,
    (tool, args) => executeCatalogTool(tool, args, authContext, requestContext));
  for (const tool of catalog) {
    registry.registerTool(
      tool.name,
      {
        description: `${tool.description} [${tool.mode}; risk=${tool.riskLevel}; role=${tool.requiredRole}]`,
        inputSchema: inputSchemaForTool(tool),
        annotations: annotationsForTool(tool),
      },
      async (rawArgs) => executeCatalogTool(tool, rawArgs, authContext, requestContext)
    );
  }

  registerConnectionCheck(registry, { surface: 'admin', principal: authContext, requestContext, probe: diagnosticsProbe });
  const discoveryEntries = registeredToolEntries(registry.entries(), catalog);
  for (const discovery of createDiscoveryTools(discoveryEntries)) {
    registry.registerTool(discovery.name, {
      description: discovery.description,
      inputSchema: discovery.zodSchema,
      annotations: discovery.annotations,
    }, async (args) => toolResult(await discovery.handler(args)));
  }
  return srv;
}

async function executeCatalogTool(tool, rawArgs, authContext, requestContext) {
  const startedAt = Date.now();
  let operationId = operationIdFor(rawArgs);
  try {
    const { args, context } = invocationForTool(tool, rawArgs, authContext);
    operationId = context.idempotencyKey || operationId;
    if (requiresExplicitConfirmation(tool, rawArgs)) {
      await recordToolCall({
        context: requestContext,
        toolName: tool.name,
        status: 'waiting_confirmation',
        durationMs: Date.now() - startedAt,
      });
      return toolResult(operationAwaitingConfirmation({ tool, operationId }), { isError: true });
    }
    const result = isOwnerAdminTool(tool.name)
      ? tool.mode === 'WRITE'
        ? await invokeOwnerWrite(tool.name,args,context,() => invokeOwnerAdminTool(tool.name,stripControlArguments(args),authContext))
        : await invokeOwnerAdminTool(tool.name, stripControlArguments(args), authContext)
      : await invokeGatewayTool(tool.name, args, context);
    const response = analyzeVisitorTraffic(tool.name, result, authContext);
    await recordToolCall({
      context: requestContext,
      toolName: tool.name,
      status: 'completed',
      durationMs: Date.now() - startedAt,
    });
    if (tool.mode !== 'WRITE') return toolResult(response);
    const receipt = operationSucceeded({ tool, operationId, result: response });
    return toolResult(receipt, { isError: operationIsError(receipt) });
  } catch (error) {
    await recordToolCall({
      context: requestContext,
      toolName: tool.name,
      status: 'failed',
      durationMs: Date.now() - startedAt,
      errorCode: error.name || 'ToolError',
    });
    return tool.mode === 'WRITE'
      ? toolResult(operationFailed({ tool, operationId, error }), { isError: true })
      : toolError(error);
  }
}

function operationIdFor(args = {}) {
  return args._idempotencyKey || args.idempotencyKey || null;
}

function stripControlArguments(args) {
  const result = { ...args };
  delete result._confirmed;
  delete result._confirmedTimeRange;
  return result;
}

function toolResult(result, { isError = false } = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    ...(result && typeof result === 'object' && !Array.isArray(result)
      ? { structuredContent: result }
      : {}),
    ...(isError ? { isError: true } : {}),
  };
}

// Anonymous callers get no internal tool names, downstream statuses or payloads.
function publicToolError(error) {
  const message = error?.name === 'GatewayError' || !error?.message
    ? 'The portfolio service is temporarily unavailable. Please try again later.'
    : error.message;
  return toolError({ message });
}

function toolError(error) {
  const details = { error: error.message, ...(error.details || {}) };
  return {
    content: [{ type: 'text', text: JSON.stringify(details) }],
    structuredContent: details,
    isError: true,
  };
}

// ── HTTP Server with Streamable HTTP Transport ───────────────────────────

export function createHttpServer({ diagnosticsProbe, search } = {}) {
  return http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/api/search') {
    await handleSearch(req, res, url, search);
    return;
  }

  if (url.pathname === '/mcp/diagnostics') {
    await handleConnectionDiagnostics(req, res, { createPublic: createServer, createAdmin: principal => createAdminServer(principal, undefined, { diagnosticsProbe }),
      verifyAuth: verifyAdminAuth, probe: diagnosticsProbe });
    return;
  }

  // Health check
  if (url.pathname === '/health' || url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', server: 'yuqi-portfolio-mcp', version: SERVER_VERSION }));
    return;
  }

  if (
    url.pathname === '/.well-known/oauth-protected-resource' ||
    url.pathname === '/.well-known/oauth-protected-resource/mcp/admin'
  ) {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(JSON.stringify(protectedResourceMetadata()));
    return;
  }

  // MCP endpoint
  if (url.pathname === '/mcp') {
    try {
      const srv = createServer(operationContext(req));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // Stateless
      });
      await srv.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      console.error('MCP request error:', err.message);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    }
    return;
  }

  // Admin MCP endpoint (authenticated)
  if (url.pathname === '/mcp/admin') {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const authHeader = req.headers['authorization'] || null;
      const authContext = await verifyAdminAuth(authHeader);
      authContext.operationContext = operationContext(req, `mcp-server:admin:${authContext.email || 'unknown'}`);
      const srv = await createAdminServer(authContext, undefined, { diagnosticsProbe });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // Stateless
      });
      await srv.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (err instanceof AuthError) {
        const headers = { 'Content-Type': 'application/json' };
        if (err.statusCode === 401) {
          headers['WWW-Authenticate'] = bearerChallenge();
        }
        res.writeHead(err.statusCode, headers);
        res.end(JSON.stringify({ error: err.message, code: err.code }));
      } else {
        console.error('Admin MCP request error:', err.message);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal server error' }));
        }
      }
    }
    return;
  }

  // 404
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found. Use /mcp for MCP protocol.' }));
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const httpServer = createHttpServer();
  httpServer.listen(PORT, () => {
    console.log(`Portfolio MCP Server listening on port ${PORT}`);
    console.log(`MCP endpoint: http://localhost:${PORT}/mcp`);
    console.log(`Admin MCP endpoint: http://localhost:${PORT}/mcp/admin (OAuth bearer token required)`);
    console.log(`Health: http://localhost:${PORT}/health`);
    console.log(`Public tools: ${tools.map(t => t.name).join(', ')}`);
    console.log('Admin tools: canonical gateway catalog + compatibility aliases');
  });
}
