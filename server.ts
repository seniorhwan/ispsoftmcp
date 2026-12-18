import crypto from 'node:crypto';
import express, { NextFunction, Request, Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ISPSOFT_ERROR_JSON_SCHEMA,
  buildStandardizedError,
  classifyToolError,
  mcpIdempotency,
  mcpTelemetry,
} from './src/ispsoft/mcpProtocol.js';
import {
  MAX_RPC_BATCH_SIZE,
  MCP_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  buildServerCapabilities,
  buildServerInfo,
  buildServerInstructions,
  handleSingleRpcAsync,
  mcpSessions,
  pruneMcpSessions,
  readLlmsIndexText,
} from './src/ispsoft/mcpServer.js';
import {
  executeEmergencyRollbackLastWrite,
  shutdownAllModbusTcpServers,
} from './src/ispsoft/modbusTcp.js';
import {
  PlantSafetyPolicy,
  approveChangeProposalByHuman,
  authenticateHumanOperator,
  engagePlantKillSwitch,
  exportMocComplianceDossier,
  getChangeProposal,
  getOtSafetyStatusSnapshot,
  listChangeProposals,
  listOtAuditEntries,
  loadPlantSafetyPolicy,
  rejectChangeProposalByHuman,
  releasePlantKillSwitch,
  updatePlantSafetyPolicy,
  verifyOtAuditChain,
} from './src/ispsoft/otSafetyControlPlane.js';
import { generateProjectPdfBuffer } from './src/ispsoft/projectPdfExporter.js';
import { subscribeSimEvents } from './src/ispsoft/simEvents.js';
import {
  listSimulatorSessions,
  shutdownAllSimulators,
} from './src/ispsoft/simulator.js';
import {
  MCP_TOOLS,
  executeMcpTool,
  executeMcpToolAsync,
  getAnnotatedTools,
  getFullCatalogBaselineTokens,
  getToolDef,
  getToolsForMode,
  isToolResultError,
  resolveToolMode,
} from './src/ispsoft/tools.js';
import { estimateTokens } from './src/ispsoft/tokenOptimizer.js';
import {
  decodeStrictBase64,
  getWorkspaceStorageStats,
  listAllFiles,
  normalizeVirtualPath,
  readFileBuffer,
  seedDefaultWorkspace,
  writeFileBuffer,
} from './src/ispsoft/workspace.js';

const __filename = fileURLToPath(import.meta.url);

seedDefaultWorkspace();

export const app = express();

// Request ID, CORS, and MCP HTTP headers (pure headless API server, no UI)
app.use((req: Request, res: Response, next: NextFunction) => {
  const reqId = (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()) || crypto.randomUUID();
  res.locals.requestId = reqId;
  res.setHeader('X-Request-Id', reqId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const isSafetyAdminPath = req.path.startsWith('/api/safety');
  const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (reqOrigin) {
    const rawAllowed = isSafetyAdminPath
      ? (process.env.ISPSOFT_SAFETY_ADMIN_ORIGIN ?? '')
      : (process.env.ISPSOFT_CORS_ALLOWED_ORIGINS ?? '');
    const allowedOrigins = rawAllowed
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== '*');
    if (allowedOrigins.includes(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, Idempotency-Key, X-Request-Id, X-Operator-Id, X-MCP-Tool-Mode, X-MCP-Toolsets, X-MCP-Compact, X-MCP-Max-Tokens, X-MCP-Structured-Content',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, Mcp-Protocol-Version, X-Request-Id');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

// Optional Bearer authentication guard when ISPSOFT_MCP_AUTH_TOKEN is configured
// Note: /api/safety/* uses its own dedicated out-of-band human operator credential (never shared with AI agents!)
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path.startsWith('/api/safety')) {
    next();
    return;
  }
  const token = process.env.ISPSOFT_MCP_AUTH_TOKEN?.trim();
  if (!token) {
    next();
    return;
  }
  if (
    req.path === '/' ||
    req.path === '/llms.txt' ||
    req.path === '/.well-known/mcp.json' ||
    req.path === '/.well-known/mcp/server-card.json' ||
    req.path === '/api/health' ||
    req.path === '/api/ready' ||
    (!req.path.startsWith('/mcp') && !req.path.startsWith('/api/'))
  ) {
    next();
    return;
  }
  const authHeader = req.headers.authorization ?? '';
  const expectedBuf = Buffer.from(`Bearer ${token}`, 'utf8');
  const receivedBuf = Buffer.from(authHeader, 'utf8');
  const authed =
    receivedBuf.length === expectedBuf.length && crypto.timingSafeEqual(receivedBuf, expectedBuf);
  if (!authed) {
    const reqId = String(res.locals.requestId ?? '');
    const msg = 'Unauthorized: missing or invalid Bearer token';
    const detail = buildStandardizedError({
      error_code: 'AUTH_UNAUTHORIZED',
      domain: 'AUTH',
      severity: 'ERROR',
      message: msg,
      retryable: false,
      remediation: 'Include a valid Authorization: Bearer <ISPSOFT_MCP_AUTH_TOKEN> header.',
      recovery_actions: [
        {
          action: 'AUTHENTICATE',
          description: 'Supply Authorization: Bearer <token> matching server ISPSOFT_MCP_AUTH_TOKEN and retry.',
          automated: false,
          priority: 1,
        },
      ],
      context: { http_status: 401, path: req.path },
      request_id: reqId,
    });
    res.status(401).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: msg, data: detail },
      error_detail: detail,
    });
    return;
  }
  next();
});

app.use(express.json({ limit: '16mb' }));

// JSON syntax error handler -> standardized JSON-RPC -32700 on /mcp instead of HTML 400
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof SyntaxError && 'body' in err) {
    const reqId = String(res.locals.requestId ?? '');
    const msg = req.path === '/mcp' ? 'Parse error: malformed JSON request body' : 'Malformed JSON request body';
    const detail = buildStandardizedError({
      error_code: req.path === '/mcp' ? 'PROTOCOL_PARSE_ERROR' : 'VALIDATION_ERROR',
      domain: req.path === '/mcp' ? 'MCP_PROTOCOL' : 'VALIDATION',
      severity: 'ERROR',
      message: msg,
      retryable: false,
      remediation: 'Ensure Content-Type: application/json and send a syntactically valid JSON body.',
      recovery_actions: [
        {
          action: 'FIX_INPUT_PARAMETERS',
          description: 'Fix JSON syntax errors in the HTTP request body and retry.',
          automated: true,
          priority: 1,
        },
      ],
      context: { http_status: 400, path: req.path, ...(req.path === '/mcp' ? { rpc_code: -32700 } : {}) },
      request_id: reqId,
    });
    if (req.path === '/mcp') {
      res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: msg, data: detail },
        error_detail: detail,
      });
      return;
    }
    res.status(400).json({
      success: false,
      error_code: detail.error_code,
      retryable: false,
      error: msg,
      remediation: detail.remediation,
      recovery_actions: detail.recovery_actions,
      error_detail: detail,
    });
    return;
  }
  next(err);
});

// ===========================================================================
// Pure JSON Agent Entrypoint & MCP Streamable HTTP Transport (/mcp)
// ===========================================================================
function extractRpcTokenOptions(req: Request) {
  const modeHeader = typeof req.headers['x-mcp-tool-mode'] === 'string' ? req.headers['x-mcp-tool-mode'].trim() : '';
  const modeQuery = typeof req.query.mode === 'string' ? req.query.mode.trim() : '';
  const toolsetsHeader = typeof req.headers['x-mcp-toolsets'] === 'string' ? req.headers['x-mcp-toolsets'].trim() : '';
  const toolsetsQuery = typeof req.query.toolsets === 'string' ? req.query.toolsets.trim() : '';
  const compactHeader = typeof req.headers['x-mcp-compact'] === 'string' ? req.headers['x-mcp-compact'].trim().toLowerCase() : '';
  const maxTokensRaw =
    typeof req.headers['x-mcp-max-tokens'] === 'string'
      ? Number(req.headers['x-mcp-max-tokens'])
      : typeof req.query.max_tokens === 'string'
        ? Number(req.query.max_tokens)
        : undefined;
  const structuredHeader =
    typeof req.headers['x-mcp-structured-content'] === 'string'
      ? req.headers['x-mcp-structured-content'].trim().toLowerCase()
      : '';

  return {
    toolMode: modeQuery || modeHeader || undefined,
    toolsets: toolsetsQuery || toolsetsHeader || undefined,
    compact: compactHeader === 'false' || compactHeader === '0' ? false : undefined,
    maxResponseTokens: typeof maxTokensRaw === 'number' && Number.isFinite(maxTokensRaw) ? maxTokensRaw : undefined,
    includeStructuredContent:
      structuredHeader === 'true' || structuredHeader === '1'
        ? true
        : structuredHeader === 'false' || structuredHeader === '0'
          ? false
          : undefined,
  };
}

function buildServerManifest(req: Request) {
  const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol ?? 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost:3000').split(',')[0].trim();
  const mcpUrl = `${proto}://${host}/mcp`;
  const opts = extractRpcTokenOptions(req);
  const activeMode = resolveToolMode(opts.toolMode);
  const exposedTools = getToolsForMode(activeMode, opts.toolsets);
  const exposedTokens = estimateTokens({ tools: exposedTools });
  const baselineTokens = getFullCatalogBaselineTokens();
  const savingsPct =
    baselineTokens > 0 ? Math.round(((baselineTokens - exposedTokens) / baselineTokens) * 10000) / 100 : 0;

  return {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    mode: 'headless-agent-only',
    protocol: 'mcp',
    protocolVersion: MCP_PROTOCOL_VERSION,
    transports: ['streamable-http', 'sse', 'stdio'],
    endpoint: '/mcp',
    endpoints: {
      mcp_http: mcpUrl,
      mcp_http_full_catalog: `${mcpUrl}?mode=full`,
      mcp_discovery: '/.well-known/mcp.json',
      mcp_server_card: '/.well-known/mcp/server-card.json',
      llms_txt: '/llms.txt',
      health: '/api/health',
      ready: '/api/ready',
      metrics: '/api/metrics',
      tools: '/api/tools',
      project_pdf: '/api/projects/pdf?path=/workspace/sample_es2.isp',
      project_download: '/api/projects/download?path=/workspace/sample_es2.isp',
      error_schema: '/api/schemas/error',
      safety_status: '/api/safety/status',
      safety_proposals: '/api/safety/proposals',
      safety_kill_switch: '/api/safety/kill-switch',
      safety_policy: '/api/safety/policy',
      safety_audit_verify: '/api/safety/audit/verify',
    },
    client_configs: {
      vscode_mcp_json: {
        servers: {
          ispsoft: {
            type: 'http',
            url: mcpUrl,
          },
        },
      },
      google_antigravity_mcp_config: {
        mcpServers: {
          ispsoft: {
            serverUrl: mcpUrl,
          },
        },
      },
      local_stdio: {
        command: 'npx',
        args: ['-y', 'ispsoft-mcp'],
      },
    },
    capabilities: buildServerCapabilities(),
    supportedProtocolVersions: Array.from(SUPPORTED_PROTOCOL_VERSIONS),
    toolMode: activeMode,
    exposedToolCount: exposedTools.length,
    toolCount: MCP_TOOLS.length,
    tokenOptimization: {
      exposedSchemaTokensEst: exposedTokens,
      fullCatalogBaselineTokensEst: baselineTokens,
      schemaTokenSavingsPct: savingsPct,
    },
  };
}

app.get('/', (req: Request, res: Response) => {
  res.json(buildServerManifest(req));
});

app.get('/llms.txt', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.send(readLlmsIndexText());
});

app.get('/.well-known/mcp/server-card.json', (req: Request, res: Response) => {
  const manifest = buildServerManifest(req);
  res.json({
    protocolVersion: MCP_PROTOCOL_VERSION,
    supportedProtocolVersions: Array.from(SUPPORTED_PROTOCOL_VERSIONS),
    serverInfo: buildServerInfo(),
    capabilities: buildServerCapabilities(),
    instructions: buildServerInstructions(),
    transports: manifest.transports,
    endpoints: manifest.endpoints,
    tokenOptimization: manifest.tokenOptimization,
  });
});

const MAX_SSE_CLIENTS = 64;
let activeSseClients = 0;

app.get(['/mcp', '/.well-known/mcp.json'], (req: Request, res: Response) => {
  const accept = String(req.headers.accept ?? '');
  if (req.path === '/mcp' && accept.includes('text/event-stream')) {
    if (activeSseClients >= MAX_SSE_CLIENTS) {
      res.status(503).json({
        success: false,
        error_code: 'RESOURCE_LIMIT',
        error: `Maximum concurrent SSE connections (${MAX_SSE_CLIENTS}) reached`,
      });
      return;
    }
    activeSseClients += 1;
    let cleaned = false;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Mcp-Protocol-Version', MCP_PROTOCOL_VERSION);
    res.flushHeaders?.();
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      activeSseClients = Math.max(0, activeSseClients - 1);
    };
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        cleanup();
      }
    }, 15_000);
    try {
      res.write(`event: endpoint\ndata: ${JSON.stringify({ endpoint: '/mcp', protocolVersion: MCP_PROTOCOL_VERSION })}\n\n`);
    } catch {
      cleanup();
      return;
    }
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
    return;
  }

  const opts = extractRpcTokenOptions(req);
  res.json({
    ...buildServerManifest(req),
    tools: getToolsForMode(opts.toolMode, opts.toolsets),
  });
});

app.delete('/mcp', (req: Request, res: Response) => {
  const sid = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
  if (sid && mcpSessions.has(sid)) {
    mcpSessions.delete(sid);
    res.status(204).end();
    return;
  }
  const reqId = String(res.locals.requestId ?? '');
  const msg = 'Unknown or missing Mcp-Session-Id';
  const detail = buildStandardizedError({
    error_code: 'NOT_FOUND',
    domain: 'MCP_PROTOCOL',
    severity: 'WARNING',
    message: msg,
    retryable: false,
    remediation: 'Call POST /mcp with method="initialize" to obtain a fresh Mcp-Session-Id.',
    recovery_actions: [
      {
        action: 'CREATE_OR_LIST_RESOURCE',
        description: 'Initialize a new MCP session via POST /mcp initialize.',
        automated: true,
        priority: 1,
      },
    ],
    context: { http_status: 404, session_id: sid || null },
    request_id: reqId,
  });
  res.status(404).json({
    success: false,
    error_code: 'NOT_FOUND',
    error: msg,
    remediation: detail.remediation,
    recovery_actions: detail.recovery_actions,
    error_detail: detail,
  });
});

app.post('/mcp', async (req: Request, res: Response) => {
  const reqId = String(res.locals.requestId ?? crypto.randomUUID());
  const idemHeader = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
  const mcpSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';

  const reqProtoHeader = typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'].trim() : '';
  const negotiatedHeaderVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqProtoHeader) ? reqProtoHeader : MCP_PROTOCOL_VERSION;
  res.setHeader('Mcp-Protocol-Version', negotiatedHeaderVersion);
  if (mcpSessionId && mcpSessions.has(mcpSessionId)) {
    mcpSessions.get(mcpSessionId)!.lastSeenAt = Date.now();
    res.setHeader('Mcp-Session-Id', mcpSessionId);
  }

  const tokenOpts = extractRpcTokenOptions(req);
  const rpcCtx = { requestId: reqId, idempotencyKeyHeader: idemHeader, mcpSessionId, ...tokenOpts };

  if (Array.isArray(req.body)) {
    if (req.body.length === 0 || req.body.length > MAX_RPC_BATCH_SIZE) {
      const msg =
        req.body.length === 0
          ? 'Invalid empty JSON-RPC batch'
          : `JSON-RPC batch size (${req.body.length}) exceeds maximum allowed (${MAX_RPC_BATCH_SIZE})`;
      const detail = buildStandardizedError({
        error_code: req.body.length === 0 ? 'PROTOCOL_INVALID_REQUEST' : 'RESOURCE_LIMIT',
        domain: req.body.length === 0 ? 'MCP_PROTOCOL' : 'QUOTA_LIMIT',
        severity: 'ERROR',
        message: msg,
        retryable: false,
        remediation: `Send between 1 and ${MAX_RPC_BATCH_SIZE} JSON-RPC 2.0 request objects per batch.`,
        recovery_actions: [
          {
            action: 'FIX_INPUT_PARAMETERS',
            description: `Split batch requests into chunks of at most ${MAX_RPC_BATCH_SIZE} items.`,
            automated: true,
            priority: 1,
          },
        ],
        context: { http_status: 400, rpc_code: -32600, batch_size: req.body.length, max_batch_size: MAX_RPC_BATCH_SIZE },
        request_id: reqId,
      });
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: msg, data: detail }, error_detail: detail });
      return;
    }
    const outcomes = [];
    for (const item of req.body) {
      outcomes.push(await handleSingleRpcAsync(item, rpcCtx));
    }
    const createdSid = outcomes.find((o) => o.newSessionId)?.newSessionId;
    if (createdSid) res.setHeader('Mcp-Session-Id', createdSid);
    const responses = outcomes.filter((r) => r.status !== 204 && r.body !== null).map((r) => r.body);
    if (!responses.length) {
      res.status(204).end();
      return;
    }
    res.json(responses);
    return;
  }

  const outcome = await handleSingleRpcAsync(req.body, rpcCtx);
  if (outcome.newSessionId) {
    res.setHeader('Mcp-Session-Id', outcome.newSessionId);
  }
  if (outcome.status === 204 || outcome.body === null) {
    res.status(204).end();
    return;
  }
  res.status(outcome.status).json(outcome.body);
});

// ===========================================================================
// Headless REST API Routes for Agents, Probes & Metrics
// ===========================================================================
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    server: SERVER_NAME,
    version: SERVER_VERSION,
    protocolVersion: MCP_PROTOCOL_VERSION,
    tools: MCP_TOOLS.length,
    uptime_seconds: mcpTelemetry.getSummary().uptime_seconds,
  });
});

app.get('/api/ready', (_req: Request, res: Response) => {
  try {
    seedDefaultWorkspace();
    const storage = getWorkspaceStorageStats();
    res.json({
      ready: true,
      tools: MCP_TOOLS.length,
      workspace_files: storage.file_count,
      active_simulators: listSimulatorSessions().length,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const detail = buildStandardizedError({
      error_code: 'INTERNAL_ERROR',
      domain: 'WORKSPACE_IO',
      severity: 'CRITICAL',
      message: msg,
      retryable: true,
      remediation: 'Check workspace directory permissions and retry readiness probe.',
      recovery_actions: [
        {
          action: 'RETRY_WITH_BACKOFF',
          description: 'Retry readiness check after verifying disk workspace health.',
          suggested_tool: 'ispsoft_doctor',
          automated: true,
          priority: 1,
        },
      ],
      context: { http_status: 503 },
      request_id: String(_req.headers['x-request-id'] ?? ''),
    });
    res.status(503).json({ ready: false, error: msg, error_code: detail.error_code, error_detail: detail });
  }
});

app.get('/api/metrics', (req: Request, res: Response) => {
  pruneMcpSessions();
  const storage = getWorkspaceStorageStats();
  const activeSims = listSimulatorSessions().length;
  const format = String(req.query.format ?? '').toLowerCase();
  const accept = String(req.headers.accept ?? '');
  if (format === 'prometheus' || accept.includes('text/plain')) {
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(
      mcpTelemetry.toPrometheusText({
        active_simulators: activeSims,
        workspace_files: storage.file_count,
        workspace_bytes: storage.total_bytes,
        mcp_sessions: mcpSessions.size,
      }),
    );
    return;
  }
  res.json(
    mcpTelemetry.getSummary({
      workspace_storage: storage,
      active_simulator_sessions: activeSims,
      active_mcp_sessions: mcpSessions.size,
      idempotency_cache_entries: mcpIdempotency.size,
      tool_catalog_count: MCP_TOOLS.length,
    }),
  );
});

app.get('/api/doctor', (_req: Request, res: Response) => {
  res.json(executeMcpTool('ispsoft_doctor', {}));
});

app.get('/api/capabilities', (_req: Request, res: Response) => {
  res.json(executeMcpTool('ispsoft_get_capabilities', {}));
});

app.get('/api/plc-types', (_req: Request, res: Response) => {
  res.json(executeMcpTool('ispsoft_list_supported_plc_types', {}));
});

app.get('/api/tools', (req: Request, res: Response) => {
  const modeParam = typeof req.query.mode === 'string' ? req.query.mode : 'full';
  const toolsetsParam = typeof req.query.toolsets === 'string' ? req.query.toolsets : undefined;
  const tools = modeParam === 'full' ? getAnnotatedTools() : getToolsForMode(modeParam, toolsetsParam);
  res.json({
    mode: modeParam,
    count: tools.length,
    totalCatalogCount: MCP_TOOLS.length,
    tools,
  });
});

app.get('/api/schemas/error', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/schema+json; charset=utf-8');
  res.json(ISPSOFT_ERROR_JSON_SCHEMA);
});

app.post('/api/tools/:toolName', async (req: Request, res: Response) => {
  const toolName = String(req.params.toolName);
  const reqId = String(res.locals.requestId ?? '');
  const exists = Boolean(getToolDef(toolName));
  if (!exists) {
    const msg = `Unknown tool: ${toolName}`;
    const detail = buildStandardizedError({
      error_code: 'NOT_FOUND',
      domain: 'MCP_PROTOCOL',
      severity: 'ERROR',
      message: msg,
      retryable: false,
      remediation: 'Fetch GET /api/tools or call tools/list to inspect available tool names.',
      recovery_actions: [
        {
          action: 'FALLBACK_TO_TOOL',
          description: 'Inspect capabilities and available tools before calling /api/tools/:toolName.',
          suggested_tool: 'ispsoft_get_capabilities',
          automated: true,
          priority: 1,
        },
      ],
      context: { http_status: 404, requested_tool: toolName },
      request_id: reqId,
      tool: toolName,
    });
    res.status(404).json({
      success: false,
      error_code: 'NOT_FOUND',
      retryable: false,
      error: msg,
      remediation: detail.remediation,
      recovery_actions: detail.recovery_actions,
      error_detail: detail,
    });
    return;
  }
  const args = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const t0 = process.hrtime.bigint();
  const output = await executeMcpToolAsync(toolName, args, reqId);
  const durationMs = Math.round((Number(process.hrtime.bigint() - t0) / 1_000_000) * 1000) / 1000;
  const isError = isToolResultError(output);
  mcpTelemetry.recordToolCall({
    timestamp: new Date().toISOString(),
    request_id: reqId,
    tool: toolName,
    duration_ms: durationMs,
    is_error: isError,
    error_code: isError ? ((output.error_code as ReturnType<typeof classifyToolError>['error_code']) ?? 'INTERNAL_ERROR') : undefined,
  });
  res.json(output);
});

app.get('/api/projects', (req: Request, res: Response) => {
  const searchPath = typeof req.query.search_path === 'string' ? req.query.search_path : '';
  res.json(executeMcpTool('ispsoft_list_projects', { search_path: searchPath }, String(res.locals.requestId ?? '')));
});

app.post('/api/projects/upload', (req: Request, res: Response) => {
  const reqId = String(res.locals.requestId ?? '');
  try {
    const body = req.body as { filename?: string; content_base64?: string; overwrite?: boolean };
    if (!body.filename || !body.content_base64) {
      const classified = classifyToolError(
        { status: 'VALIDATION_ERROR', error: 'filename and content_base64 are required' },
        { request_id: reqId },
      );
      res.status(400).json({
        success: false,
        error_code: classified.error_code,
        retryable: false,
        error: classified.error_detail.message,
        remediation: classified.remediation,
        recovery_actions: classified.recovery_actions,
        error_detail: classified.error_detail,
      });
      return;
    }
    const target = normalizeVirtualPath(body.filename);
    const data = decodeStrictBase64(body.content_base64);
    const saved = writeFileBuffer(target, data, Boolean(body.overwrite));
    res.json({ success: true, path: saved, bytes: data.length, files: listAllFiles() });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const classified = classifyToolError({ error: msg }, { request_id: reqId });
    res.status(400).json({
      success: false,
      error_code: classified.error_code,
      retryable: classified.retryable,
      error: msg,
      remediation: classified.remediation,
      recovery_actions: classified.recovery_actions,
      error_detail: classified.error_detail,
    });
  }
});

function inferDownloadContentType(filePath: string): string {
  const ext = path.posix.extname(filePath).toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.html' || ext === '.htm') return 'text/html; charset=utf-8';
  if (ext === '.csv') return 'text/csv; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.md') return 'text/markdown; charset=utf-8';
  if (ext === '.xml') return 'application/xml; charset=utf-8';
  if (ext === '.txt' || ext === '.st' || ext === '.il') return 'text/plain; charset=utf-8';
  return 'application/octet-stream';
}

app.get('/api/projects/download', (req: Request, res: Response) => {
  const reqId = String(res.locals.requestId ?? '');
  try {
    const filePath = String(req.query.path ?? '');
    const norm = normalizeVirtualPath(filePath);
    const data = readFileBuffer(norm);
    const safeFilename = path.posix.basename(norm).replace(/["\r\n\\]/g, '_');
    const inline = req.query.inline === '1' || req.query.inline === 'true';
    res.setHeader('Content-Type', inferDownloadContentType(norm));
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeFilename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(data);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const classified = classifyToolError({ error_code: 'NOT_FOUND', error: msg }, { request_id: reqId });
    res.status(404).json({
      success: false,
      error_code: classified.error_code,
      retryable: false,
      error: msg,
      remediation: classified.remediation,
      recovery_actions: classified.recovery_actions,
      error_detail: classified.error_detail,
    });
  }
});

app.get('/api/projects/pdf', (req: Request, res: Response) => {
  const reqId = String(res.locals.requestId ?? '');
  try {
    const filePath = String(req.query.path ?? '');
    if (!filePath.trim()) {
      const classified = classifyToolError(
        { status: 'VALIDATION_ERROR', error: 'Query parameter "path" (e.g. /workspace/sample_es2.isp) is required' },
        { request_id: reqId },
      );
      res.status(400).json({
        success: false,
        error_code: classified.error_code,
        retryable: false,
        error: classified.error_detail.message,
        remediation: classified.remediation,
        recovery_actions: classified.recovery_actions,
        error_detail: classified.error_detail,
      });
      return;
    }
    const generated = generateProjectPdfBuffer(filePath, {
      title: typeof req.query.title === 'string' ? req.query.title : undefined,
      author: typeof req.query.author === 'string' ? req.query.author : undefined,
      plant_area: typeof req.query.plant_area === 'string' ? req.query.plant_area : undefined,
      include_il_footer: req.query.include_il_footer !== '0' && req.query.include_il_footer !== 'false',
      include_static_audit: req.query.include_static_audit !== '0' && req.query.include_static_audit !== 'false',
    });
    const safeFilename = `${generated.project_name.replace(/[^A-Za-z0-9_.-]+/g, '_') || 'project'}_documentation.pdf`;
    const inline = req.query.inline === '1' || req.query.inline === 'true';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeFilename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-PDF-Page-Count', String(generated.page_count));
    res.setHeader('X-PDF-SHA256', generated.sha256);
    res.send(generated.bytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isNotFound = /not found|enoent/i.test(msg);
    const classified = classifyToolError(
      { error_code: isNotFound ? 'NOT_FOUND' : 'VALIDATION_ERROR', error: msg },
      { request_id: reqId },
    );
    res.status(isNotFound ? 404 : 400).json({
      success: false,
      error_code: classified.error_code,
      retryable: false,
      error: msg,
      remediation: classified.remediation,
      recovery_actions: classified.recovery_actions,
      error_detail: classified.error_detail,
    });
  }
});

// ===========================================================================
// Headless Real-Time Simulator Telemetry SSE Stream (/api/sim/events)
// ===========================================================================
app.get('/api/sim/events', (req: Request, res: Response) => {
  if (activeSseClients >= MAX_SSE_CLIENTS) {
    res.status(503).json({ success: false, error: `Maximum concurrent SSE connections (${MAX_SSE_CLIENTS}) reached` });
    return;
  }
  const filterSessionId =
    typeof req.query.session_id === 'string' && req.query.session_id.trim()
      ? req.query.session_id.trim()
      : null;

  activeSseClients += 1;
  let cleaned = false;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (unsubscribe) unsubscribe();
    if (heartbeat) clearInterval(heartbeat);
    activeSseClients = Math.max(0, activeSseClients - 1);
  };

  try {
    res.write(
      `event: connected\ndata: ${JSON.stringify({
        timestamp: new Date().toISOString(),
        sessions: listSimulatorSessions(),
      })}\n\n`,
    );
  } catch {
    cleanup();
    return;
  }

  unsubscribe = subscribeSimEvents((ev) => {
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    if (filterSessionId && ev.session_id !== filterSessionId) return;
    try {
      res.write(`id: ${ev.id}\nevent: sim_event\ndata: ${JSON.stringify(ev)}\n\n`);
    } catch {
      cleanup();
    }
  });

  heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, 15_000);

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
});

// ===========================================================================
// Out-of-Band Human Controls Engineer Safety Control Plane (/api/safety/*)
// Strictly isolated from AI agent MCP tools & ISPSOFT_MCP_AUTH_TOKEN
// ===========================================================================

function requireHumanOperatorAuth(req: Request, res: Response, next: NextFunction): void {
  const operatorHeader = typeof req.headers['x-operator-id'] === 'string' ? req.headers['x-operator-id'] : undefined;
  const auth = authenticateHumanOperator(req.headers.authorization, operatorHeader);
  if (!auth.authenticated) {
    const status = auth.configured ? 401 : 503;
    const reqId = String(res.locals.requestId ?? '');
    const msg = auth.error ?? 'Unauthorized human operator request';
    const detail = buildStandardizedError({
      error_code: 'AUTH_UNAUTHORIZED',
      domain: 'AUTH',
      severity: 'ERROR',
      message: msg,
      retryable: false,
      remediation:
        'Configure ISPSOFT_HUMAN_APPROVER_SECRET (or ISPSOFT_HUMAN_APPROVER_KEYS) on the server and pass Authorization: Bearer <human_secret>.',
      recovery_actions: [
        {
          action: 'AUTHENTICATE',
          description: 'Authenticate out-of-band as an authorized human controls engineer.',
          automated: false,
          priority: 1,
        },
      ],
      context: { http_status: status, path: req.path },
      request_id: reqId,
    });
    res.status(status).json({
      success: false,
      error_code: detail.error_code,
      error: msg,
      error_detail: detail,
    });
    return;
  }
  res.locals.humanEngineerId = auth.engineer_id ?? 'senior_engineer';
  res.locals.humanCredentialFingerprint = auth.credential_fingerprint ?? '';
  next();
}

app.use('/api/safety', requireHumanOperatorAuth);

app.get('/api/safety/status', (_req: Request, res: Response) => {
  res.json(getOtSafetyStatusSnapshot());
});

app.get('/api/safety/proposals', (req: Request, res: Response) => {
  const statusFilter = typeof req.query.status === 'string' ? req.query.status : undefined;
  const proposals = listChangeProposals(statusFilter);
  res.json({ success: true, count: proposals.length, proposals });
});

app.get('/api/safety/proposals/:id', (req: Request, res: Response) => {
  const prop = getChangeProposal(String(req.params.id ?? ''));
  if (!prop) {
    res.status(404).json({ success: false, error_code: 'NOT_FOUND', error: `Unknown proposal "${req.params.id}"` });
    return;
  }
  res.json({ success: true, proposal: prop });
});

app.post('/api/safety/proposals/:id/approve', (req: Request, res: Response) => {
  try {
    const engineerId = String(res.locals.humanEngineerId ?? 'senior_engineer');
    const credFp = String(res.locals.humanCredentialFingerprint ?? '') || undefined;
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    const out = approveChangeProposalByHuman(String(req.params.id ?? ''), engineerId, note, credFp);
    res.json({ success: true, engineer_id: engineerId, ...out });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isMissing = msg.startsWith('Unknown change proposal');
    res.status(isMissing ? 404 : 400).json({
      success: false,
      error_code: isMissing ? 'NOT_FOUND' : 'VALIDATION_ERROR',
      error: msg,
    });
  }
});

app.post('/api/safety/proposals/:id/reject', (req: Request, res: Response) => {
  try {
    const engineerId = String(res.locals.humanEngineerId ?? 'senior_engineer');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Rejected by controls engineer';
    const proposal = rejectChangeProposalByHuman(String(req.params.id ?? ''), engineerId, reason);
    res.json({ success: true, engineer_id: engineerId, proposal });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isMissing = msg.startsWith('Unknown change proposal');
    res.status(isMissing ? 404 : 400).json({
      success: false,
      error_code: isMissing ? 'NOT_FOUND' : 'VALIDATION_ERROR',
      error: msg,
    });
  }
});

app.get('/api/safety/policy', (_req: Request, res: Response) => {
  res.json({ success: true, policy: loadPlantSafetyPolicy() });
});

app.put('/api/safety/policy', (req: Request, res: Response) => {
  try {
    const engineerId = String(res.locals.humanEngineerId ?? 'senior_engineer');
    const body = req.body && typeof req.body === 'object' ? (req.body as Partial<PlantSafetyPolicy>) : {};
    const policy = updatePlantSafetyPolicy(body, engineerId);
    res.json({ success: true, updated_by: engineerId, policy });
  } catch (err) {
    res.status(400).json({
      success: false,
      error_code: 'VALIDATION_ERROR',
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post('/api/safety/kill-switch', async (req: Request, res: Response) => {
  try {
    const engineerId = String(res.locals.humanEngineerId ?? 'senior_engineer');
    const action = String(req.body?.action ?? 'engage').trim().toLowerCase();
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Operator kill-switch action';
    if (action === 'engage') {
      const engaged = engagePlantKillSwitch('human_engineer', engineerId, reason);
      let rollbackResult: Record<string, unknown> | undefined;
      if (req.body?.rollback_last_write === true) {
        rollbackResult = await executeEmergencyRollbackLastWrite(engineerId, reason);
      }
      res.json({
        success: true,
        action: 'engage',
        engineer_id: engineerId,
        ...engaged,
        ...(rollbackResult ? { emergency_rollback: rollbackResult } : {}),
      });
      return;
    }
    if (action === 'release') {
      const state = releasePlantKillSwitch(engineerId, reason);
      res.json({ success: true, action: 'release', engineer_id: engineerId, state });
      return;
    }
    res.status(400).json({ success: false, error_code: 'VALIDATION_ERROR', error: 'action must be "engage" or "release"' });
  } catch (err) {
    res.status(400).json({
      success: false,
      error_code: 'VALIDATION_ERROR',
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/api/safety/audit', (req: Request, res: Response) => {
  const limit = Number(req.query.limit ?? 50);
  const entries = listOtAuditEntries(Number.isFinite(limit) ? limit : 50);
  res.json({ success: true, count: entries.length, entries });
});

app.get('/api/safety/audit/verify', (_req: Request, res: Response) => {
  res.json({ success: true, ...verifyOtAuditChain() });
});

app.get('/api/safety/dossier', (req: Request, res: Response) => {
  const plantName = typeof req.query.plant_name === 'string' ? req.query.plant_name : undefined;
  const auditorName =
    typeof req.query.auditor_name === 'string' ? req.query.auditor_name : String(res.locals.humanEngineerId ?? '');
  const save = req.query.save !== 'false';
  res.json(exportMocComplianceDossier({ plant_name: plantName, auditor_name: auditorName, save_to_workspace: save }));
});

// Ensure unknown endpoints always return pure standardized JSON (never Express HTML 404/500 pages)
app.use((req: Request, res: Response) => {
  const msg = `Unknown endpoint: ${req.method} ${req.path}`;
  const detail = buildStandardizedError({
    error_code: 'NOT_FOUND',
    domain: 'MCP_PROTOCOL',
    severity: 'ERROR',
    message: msg,
    retryable: false,
    remediation: 'Query GET / for the headless MCP discovery manifest and valid endpoints.',
    recovery_actions: [
      {
        action: 'CREATE_OR_LIST_RESOURCE',
        description: 'Inspect GET / or GET /.well-known/mcp.json for supported HTTP and MCP endpoints.',
        automated: true,
        priority: 1,
      },
    ],
    context: { http_status: 404, method: req.method, path: req.path },
    request_id: String(res.locals.requestId ?? ''),
  });
  res.status(404).json({
    success: false,
    error_code: 'NOT_FOUND',
    retryable: false,
    error: msg,
    remediation: detail.remediation,
    recovery_actions: detail.recovery_actions,
    error_detail: detail,
    endpoints: { mcp: '/mcp', discovery: '/.well-known/mcp.json', health: '/api/health', error_schema: '/api/schemas/error', manifest: '/' },
  });
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const msg = err instanceof Error ? err.message : String(err);
  const detail = buildStandardizedError({
    error_code: 'INTERNAL_ERROR',
    domain: 'INTERNAL',
    severity: 'CRITICAL',
    message: msg,
    retryable: false,
    remediation: 'Run ispsoft_doctor to check server and workspace integrity.',
    recovery_actions: [
      {
        action: 'RUN_DIAGNOSTIC_OR_CHECK',
        description: 'Run environment and workspace diagnostics.',
        suggested_tool: 'ispsoft_doctor',
        suggested_arguments: {},
        automated: true,
        priority: 1,
      },
    ],
    context: { http_status: 500 },
    request_id: String(res.locals.requestId ?? ''),
  });
  res.status(500).json({
    success: false,
    error_code: 'INTERNAL_ERROR',
    retryable: false,
    error: msg,
    remediation: detail.remediation,
    recovery_actions: detail.recovery_actions,
    error_detail: detail,
  });
});

const port = Number(process.env.PORT || 3000);
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  const httpServer = app.listen(port, '0.0.0.0', () => {
    console.log(`ISPSoft Headless MCP Server listening on http://0.0.0.0:${port} (HTTP/SSE /mcp + stdio.ts)`);
  });

  const gracefulShutdown = (signal: string) => {
    const closedMb = shutdownAllModbusTcpServers();
    const closedSims = shutdownAllSimulators();
    console.log(
      `Received ${signal}: closed ${closedMb} Modbus TCP server(s) and ${closedSims} simulator session(s), shutting down HTTP server...`,
    );
    httpServer.close(() => process.exit(0));
    httpServer.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}
