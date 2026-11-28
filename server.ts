import crypto from 'node:crypto';
import fs from 'node:fs';
import express, { NextFunction, Request, Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProjectFromBundle } from './src/ispsoft/authoring.js';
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
  handleSingleRpc,
  mcpSessions,
  pruneMcpSessions,
} from './src/ispsoft/mcpServer.js';
import { subscribeSimEvents } from './src/ispsoft/simEvents.js';
import {
  clearAllSimForces,
  controlSimulator,
  forceAndWriteSimulator,
  getSimCoverageReport,
  getWorkbenchSnapshot,
  listSimulatorSessions,
  manageSimFatSuite,
  manageSimPlantTwin,
  manageSimSafetyInvariants,
  manageSimSnapshots,
  manageWatchTable,
  runSimModbusProbe,
  runSimPowerCycle,
  runSimSafetyAudit,
  shutdownAllSimulators,
  startSimulatorSession,
  triggerSimulatorInterrupt,
} from './src/ispsoft/simulator.js';
import {
  ActuatorFeedbackLoop,
  AnalogProcessLoop,
  FatSuiteDocument,
  InjectedFault,
  PlantTwinPresetId,
  listSavedFatSuites,
} from './src/ispsoft/simVerification.js';
import { MCP_TOOLS, executeMcpTool, getAnnotatedTools, getToolDef, isToolResultError } from './src/ispsoft/tools.js';
import {
  decodeStrictBase64,
  getWorkspaceStorageStats,
  hasFile,
  listAllFiles,
  normalizeVirtualPath,
  readFileBuffer,
  seedDefaultWorkspace,
  writeFileBuffer,
} from './src/ispsoft/workspace.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_WEB_DIR = path.resolve(__dirname, 'dist-web');
const DIST_WEB_INDEX = path.join(DIST_WEB_DIR, 'index.html');

seedDefaultWorkspace();

export const app = express();

// Request ID, CORS, and MCP HTTP headers (pure headless API server, no UI)
app.use((req: Request, res: Response, next: NextFunction) => {
  const reqId = (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()) || crypto.randomUUID();
  res.locals.requestId = reqId;
  res.setHeader('X-Request-Id', reqId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, Idempotency-Key, X-Request-Id',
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
app.use((req: Request, res: Response, next: NextFunction) => {
  const token = process.env.ISPSOFT_MCP_AUTH_TOKEN?.trim();
  if (!token) {
    next();
    return;
  }
  if (
    req.path === '/' ||
    req.path === '/.well-known/mcp.json' ||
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
function buildServerManifest(req: Request) {
  const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol ?? 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost:3000').split(',')[0].trim();
  const mcpUrl = `${proto}://${host}/mcp`;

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
      mcp_discovery: '/.well-known/mcp.json',
      health: '/api/health',
      ready: '/api/ready',
      metrics: '/api/metrics',
      tools: '/api/tools',
      error_schema: '/api/schemas/error',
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
        args: ['--yes', 'tsx', 'stdio.ts'],
      },
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
      logging: {},
    },
    toolCount: MCP_TOOLS.length,
  };
}

if (fs.existsSync(path.join(DIST_WEB_DIR, 'assets'))) {
  app.use('/assets', express.static(path.join(DIST_WEB_DIR, 'assets'), { maxAge: '1h' }));
}

app.get('/', (req: Request, res: Response) => {
  const accept = String(req.headers.accept ?? '');
  if (accept.includes('text/html') && fs.existsSync(DIST_WEB_INDEX)) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.sendFile(DIST_WEB_INDEX);
    return;
  }
  res.json(buildServerManifest(req));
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

  res.json({
    ...buildServerManifest(req),
    tools: getAnnotatedTools(),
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

app.post('/mcp', (req: Request, res: Response) => {
  const reqId = String(res.locals.requestId ?? crypto.randomUUID());
  const idemHeader = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
  const mcpSessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';

  res.setHeader('Mcp-Protocol-Version', MCP_PROTOCOL_VERSION);
  if (mcpSessionId && mcpSessions.has(mcpSessionId)) {
    mcpSessions.get(mcpSessionId)!.lastSeenAt = Date.now();
    res.setHeader('Mcp-Session-Id', mcpSessionId);
  }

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
    const outcomes = req.body.map((item) =>
      handleSingleRpc(item, { requestId: reqId, idempotencyKeyHeader: idemHeader, mcpSessionId }),
    );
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

  const outcome = handleSingleRpc(req.body, { requestId: reqId, idempotencyKeyHeader: idemHeader, mcpSessionId });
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

app.get('/api/tools', (_req: Request, res: Response) => {
  res.json({
    count: MCP_TOOLS.length,
    tools: getAnnotatedTools(),
  });
});

app.get('/api/schemas/error', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/schema+json; charset=utf-8');
  res.json(ISPSOFT_ERROR_JSON_SCHEMA);
});

app.post('/api/tools/:toolName', (req: Request, res: Response) => {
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
  const output = executeMcpTool(toolName, args, reqId);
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

app.get('/api/projects/download', (req: Request, res: Response) => {
  const reqId = String(res.locals.requestId ?? '');
  try {
    const filePath = String(req.query.path ?? '');
    const norm = normalizeVirtualPath(filePath);
    const data = readFileBuffer(norm);
    const safeFilename = path.posix.basename(norm).replace(/["\r\n\\]/g, '_');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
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

// ===========================================================================
// Verification Workbench REST API & Shared Real-Time SSE Stream (/api/sim/*)
// ===========================================================================

function ensureCommissioningDemoProject(): string {
  const demoPath = '/workspace/BatchTank_Motor_Commissioning.isp';
  if (!hasFile(demoPath)) {
    const built = buildProjectFromBundle({
      model: 'ES2',
      device_comments: {
        X0: 'Start_Fill_PB',
        X1: 'Stop_PB',
        X2: 'Inlet_Valve_Open_FB',
        X3: 'Outlet_Valve_Open_FB',
        X4: 'Tank_Low_LS',
        X5: 'Tank_High_LS',
        X6: 'EStop_Trip',
        Y0: 'Fill_Pump_Valve_Cmd',
        Y1: 'Drain_Valve_Cmd',
        Y2: 'Alarm_Beacon',
        M0: 'Auto_Mode',
        M1: 'Drain_Req',
        M10: 'EStop_Alarm',
        M11: 'High_Level_Alarm',
        D20: 'Tank_Level_PV_Liters',
        D200: 'Level_Setpoint_Retain',
        D201: 'Batch_Count_Retain',
      },
      global_vars: [
        { identifier: 'START_PB', type: 'BOOL', address: 'X0', var_class: 'VAR_GLOBAL' },
        { identifier: 'STOP_PB', type: 'BOOL', address: 'X1', var_class: 'VAR_GLOBAL' },
        { identifier: 'INLET_VALVE_FB', type: 'BOOL', address: 'X2', var_class: 'VAR_GLOBAL' },
        { identifier: 'OUTLET_VALVE_FB', type: 'BOOL', address: 'X3', var_class: 'VAR_GLOBAL' },
        { identifier: 'TANK_LOW_LS', type: 'BOOL', address: 'X4', var_class: 'VAR_GLOBAL' },
        { identifier: 'TANK_HIGH_LS', type: 'BOOL', address: 'X5', var_class: 'VAR_GLOBAL' },
        { identifier: 'ESTOP_TRIP', type: 'BOOL', address: 'X6', var_class: 'VAR_GLOBAL' },
        { identifier: 'FILL_PUMP', type: 'BOOL', address: 'Y0', var_class: 'VAR_GLOBAL' },
        { identifier: 'DRAIN_VALVE', type: 'BOOL', address: 'Y1', var_class: 'VAR_GLOBAL' },
        { identifier: 'ALARM_BEACON', type: 'BOOL', address: 'Y2', var_class: 'VAR_GLOBAL' },
        { identifier: 'AUTO_MODE', type: 'BOOL', address: 'M0', var_class: 'VAR_GLOBAL' },
        { identifier: 'DRAIN_REQ', type: 'BOOL', address: 'M1', var_class: 'VAR_GLOBAL' },
        { identifier: 'TANK_LEVEL', type: 'INT', address: 'D20', var_class: 'VAR_GLOBAL' },
        { identifier: 'LEVEL_SETPOINT', type: 'INT', address: 'D200', var_class: 'VAR_GLOBAL', initial_value: 750 },
        { identifier: 'BATCH_COUNT', type: 'INT', address: 'D201', var_class: 'VAR_GLOBAL', initial_value: 0 },
      ],
      retain_config: {
        zones: [
          { area: 'D', start: 200, end: 299 },
          { area: 'M', start: 500, end: 599 },
        ],
      },
      device_init: [
        { device: 'D200', data_type: 'INT', value: 750, comment: 'Default tank fill setpoint (750 L)' },
        { device: 'D201', data_type: 'INT', value: 0, comment: 'Batch counter' },
      ],
      tasks: [
        { id: 0, name: 'Cyclic_LD', type: 0, interval_ms: 10, priority: 1, active: true, program: 'MotorInterlock_LD' },
        { id: 1, name: 'Cyclic_ST', type: 0, interval_ms: 10, priority: 2, active: true, program: 'TankControl_ST' },
        { id: 2, name: 'Cyclic_SFC', type: 0, interval_ms: 10, priority: 3, active: true, program: 'BatchSeq_SFC' },
      ],
      pous: [
        {
          name: 'MotorInterlock_LD',
          language: 'LD',
          pou_type: 'PRG',
          networks: [
            {
              il: ['LD X0', 'OR Y0', 'ANI X1', 'ANI X6', 'ANI X5', 'ANI Y1', 'OUT Y0'],
              label: 'NET_FILL_SEAL',
            },
            {
              il: ['LD M1', 'ANI Y0', 'ANI X6', 'ANI X4', 'OUT Y1'],
              label: 'NET_DRAIN_VALVE',
            },
            {
              il: ['LD Y0', 'ANI X2', 'TMR T0 K20'],
              label: 'NET_FB_TIMEOUT',
            },
            {
              il: ['LD T0', 'OR X6', 'OR M11', 'OUT Y2'],
              label: 'NET_ALARM_OUT',
            },
          ],
        },
        {
          name: 'TankControl_ST',
          language: 'ST',
          pou_type: 'PRG',
          code: [
            '(* Batch Tank Supervision & High-Level Interlock *)',
            'IF D200 <= 0 THEN',
            '  D200 := 750;',
            'END_IF;',
            'IF D20 >= D200 THEN',
            '  M11 := TRUE;',
            'ELSE',
            '  M11 := FALSE;',
            'END_IF;',
            'IF X6 THEN',
            '  M10 := TRUE;',
            'ELSE',
            '  M10 := FALSE;',
            'END_IF;',
            'IF Y0 AND NOT M20 THEN',
            '  D201 := D201 + 1;',
            'END_IF;',
            'M20 := Y0;',
          ].join('\n'),
        },
        {
          name: 'BatchSeq_SFC',
          language: 'SFC',
          pou_type: 'PRG',
          sfc: {
            steps: [
              { name: 'S0_IDLE', initial: true, actions: [] },
              { name: 'S1_FILLING', initial: false, actions: [{ qualifier: 'N', code: 'M50 := TRUE;' }] },
              { name: 'S2_HOLD', initial: false, actions: [{ qualifier: 'N', code: 'M51 := TRUE;' }] },
              { name: 'S3_DRAIN', initial: false, actions: [{ qualifier: 'N', code: 'M52 := TRUE;' }] },
            ],
            transitions: [
              { name: 'T0_START_FILL', from: ['S0_IDLE'], to: ['S1_FILLING'], condition: 'Y0' },
              { name: 'T1_FULL', from: ['S1_FILLING'], to: ['S2_HOLD'], condition: 'D20 >= 700 || X5' },
              { name: 'T2_START_DRAIN', from: ['S2_HOLD'], to: ['S3_DRAIN'], condition: 'Y1' },
              { name: 'T3_EMPTY', from: ['S3_DRAIN'], to: ['S0_IDLE'], condition: 'D20 <= 150 || X4' },
            ],
          },
        },
      ],
    });
    writeFileBuffer(demoPath, built.ispBytes, true);
    writeFileBuffer(demoPath.replace(/\.isp$/i, '.ini'), built.iniBytes, true);
  }
  return demoPath;
}

function sendSimError(res: Response, err: unknown, status = 400): void {
  const msg = err instanceof Error ? err.message : String(err);
  res.status(status).json({ success: false, error: msg });
}

app.get('/api/sim/events', (req: Request, res: Response) => {
  if (activeSseClients >= MAX_SSE_CLIENTS) {
    res.status(503).json({ success: false, error: `Maximum concurrent SSE connections (${MAX_SSE_CLIENTS}) reached` });
    return;
  }
  const filterSessionId = typeof req.query.session_id === 'string' && req.query.session_id.trim()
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

app.get('/api/sim/sessions', (_req: Request, res: Response) => {
  try {
    const demoPath = ensureCommissioningDemoProject();
    const files = listAllFiles();
    const projects = files.filter((f) => /\.isp$/i.test(f));
    res.json({
      success: true,
      sessions: listSimulatorSessions(),
      projects,
      demo_project_path: demoPath,
      saved_fat_suites: listSavedFatSuites(),
    });
  } catch (err) {
    sendSimError(res, err, 500);
  }
});

app.post('/api/sim/sessions', (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as { project_path?: string; scan_interval_ms?: number; load_preset?: PlantTwinPresetId };
    const projectPath = body.project_path && body.project_path.trim()
      ? normalizeVirtualPath(body.project_path)
      : ensureCommissioningDemoProject();
    const started = startSimulatorSession(projectPath, body.scan_interval_ms ?? 100);
    if (body.load_preset) {
      manageSimPlantTwin(started.session_id, {
        action: 'load_preset',
        preset_id: body.load_preset,
        apply_suggested_invariants: true,
        source: 'workbench',
      });
    }
    res.json({
      success: true,
      session: started,
      workbench: getWorkbenchSnapshot(started.session_id),
    });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/demo/create', (_req: Request, res: Response) => {
  try {
    const demoPath = ensureCommissioningDemoProject();
    const started = startSimulatorSession(demoPath, 100);
    manageSimPlantTwin(started.session_id, {
      action: 'load_preset',
      preset_id: 'batch_tank',
      apply_suggested_invariants: true,
      source: 'workbench',
    });
    controlSimulator(started.session_id, 'STEP', 1);
    res.json({
      success: true,
      project_path: demoPath,
      session_id: started.session_id,
      workbench: getWorkbenchSnapshot(started.session_id),
    });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.get('/api/sim/sessions/:id/workbench', (req: Request, res: Response) => {
  try {
    res.json(getWorkbenchSnapshot(String(req.params.id)));
  } catch (err) {
    sendSimError(res, err, 404);
  }
});

app.post('/api/sim/sessions/:id/control', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      action?: 'run' | 'pause' | 'stop' | 'step' | 'reset';
      steps?: number;
      preserve_retained?: boolean;
    };
    const act = String(body.action ?? 'step').toLowerCase();
    const cmd: 'RUN' | 'STOP' | 'STEP' | 'RESET' | 'COLD_RESET' | 'WARM_RESET' =
      act === 'run'
        ? 'RUN'
        : act === 'pause' || act === 'stop'
          ? 'STOP'
          : act === 'reset'
            ? body.preserve_retained
              ? 'WARM_RESET'
              : 'COLD_RESET'
            : 'STEP';
    const result = controlSimulator(id, cmd, body.steps ?? 1);
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/io', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      bits?: Record<string, boolean>;
      words?: Record<string, number>;
      force_bits?: Record<string, boolean | null>;
      force_words?: Record<string, number | null>;
    };
    const result = forceAndWriteSimulator(id, body);
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/unforce-all', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    clearAllSimForces(id, 'workbench');
    res.json({ success: true, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/watch', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as { action?: 'list' | 'set' | 'read' | 'trace' | 'add'; addresses?: string[] };
    const snap = getWorkbenchSnapshot(id);
    const existing = snap.watch_items.map((w) => w.address);
    const merged = [...new Set([...existing, ...(body.addresses ?? [])])];
    const act = body.action === 'add' || body.action === 'set' ? 'set' : (body.action ?? 'read');
    const result = manageWatchTable(id, act, 'default', act === 'set' ? merged : body.addresses);
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/plant', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      action?: Parameters<typeof manageSimPlantTwin>[1]['action'];
      preset_id?: PlantTwinPresetId;
      enabled?: boolean;
      actuator?: ActuatorFeedbackLoop;
      analog?: AnalogProcessLoop;
      loop_id?: string;
      fault?: Omit<InjectedFault, 'injected_at' | 'delay_queue'>;
      fault_id?: string;
      apply_suggested_invariants?: boolean;
    };
    const result = manageSimPlantTwin(id, { ...body, action: body.action ?? 'get', source: 'workbench' });
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/invariants', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      action?: 'list' | 'add' | 'toggle' | 'delete' | 'clear_violations';
      id?: string;
      name?: string;
      expression?: string;
      description?: string;
      severity?: 'critical' | 'warning';
      stop_on_violation?: boolean;
      enabled?: boolean;
    };
    const result = manageSimSafetyInvariants(id, { ...body, action: body.action ?? 'list', source: 'workbench' });
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.get('/api/sim/sessions/:id/audit', (req: Request, res: Response) => {
  try {
    res.json(runSimSafetyAudit(String(req.params.id)));
  } catch (err) {
    sendSimError(res, err, 404);
  }
});

app.post('/api/sim/sessions/:id/coverage/reset', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const coverage = getSimCoverageReport(id, true);
    res.json({ ...coverage, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/snapshots', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      action?: 'list' | 'capture' | 'restore' | 'delete' | 'diff';
      name?: string;
      note?: string;
      from_name?: string;
      to_name?: string;
    };
    const result = manageSimSnapshots(id, { ...body, action: body.action ?? 'list', source: 'workbench' });
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/power-cycle', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const mode = String((req.body as { mode?: string } | undefined)?.mode ?? 'WARM').toUpperCase() === 'COLD' ? 'COLD' : 'WARM';
    const result = runSimPowerCycle(id, mode, 'workbench');
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/modbus', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      action?: 'table' | 'probe';
      function_code?: number;
      device?: string;
      pdu_address?: number;
      count?: number;
      value?: number | boolean;
      values?: Array<number | boolean>;
      slave_id?: number;
    };
    const result = runSimModbusProbe(id, { ...body, source: 'workbench' });
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/interrupt', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as { task_name?: string; pou_name?: string; label?: string };
    const result = triggerSimulatorInterrupt(id, {
      taskName: body.task_name,
      pouName: body.pou_name,
      label: body.label,
    });
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.post('/api/sim/sessions/:id/fat', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as {
      action?: 'default' | 'list' | 'save' | 'run' | 'report';
      suite?: FatSuiteDocument;
      suite_path?: string;
      file_name?: string;
      engineer_name?: string;
      notes?: string;
      save_to_workspace?: boolean;
    };
    const result = manageSimFatSuite(id, { ...body, action: body.action ?? 'list', source: 'workbench' });
    res.json({ ...result, workbench: getWorkbenchSnapshot(id) });
  } catch (err) {
    sendSimError(res, err);
  }
});

app.get('/api/sim/sessions/:id/waveform.csv', (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const snap = getWorkbenchSnapshot(id);
    const headerKeys = [...new Set(snap.trace_buffer.flatMap((s) => Object.keys(s.values)))];
    const header = ['scan_count', 'elapsed_ms', ...headerKeys].join(',');
    const rows = snap.trace_buffer.map((s) =>
      [
        s.scan_count,
        s.elapsed_ms,
        ...headerKeys.map((k) => {
          const v = s.values[k];
          if (v === undefined) return '';
          return typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
        }),
      ].join(','),
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="waveform_${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.csv"`);
    res.send([header, ...rows].join('\n'));
  } catch (err) {
    sendSimError(res, err, 404);
  }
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
    const closedSims = shutdownAllSimulators();
    console.log(`Received ${signal}: closed ${closedSims} simulator session(s), shutting down HTTP server...`);
    httpServer.close(() => process.exit(0));
    httpServer.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}
