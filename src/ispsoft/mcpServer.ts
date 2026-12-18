import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  executeMcpTool,
  executeMcpToolAsync,
  getAnnotatedTools,
  getFullCatalogBaselineTokens,
  getToolDef,
  getToolsForMode,
  isToolResultError,
  resolveToolMode,
} from './tools.js';
import {
  ISPSOFT_ERROR_JSON_SCHEMA,
  buildStandardizedError,
  classifyToolError,
  mcpIdempotency,
  mcpTelemetry,
} from './mcpProtocol.js';
import {
  compactPayload,
  estimateTokens,
  resolveSoftMaxResponseTokens,
  spillPayloadIfOversized,
} from './tokenOptimizer.js';
import { generateProjectPdfBuffer } from './projectPdfExporter.js';
import { listSimulatorSessions, monitorSimulator } from './simulator.js';
import { getWorkspaceStorageStats, listAllFiles, seedDefaultWorkspace } from './workspace.js';

export interface RpcContext {
  requestId: string;
  idempotencyKeyHeader?: string;
  mcpSessionId?: string;
  toolMode?: string;
  toolsets?: string | string[];
  compact?: boolean;
  maxResponseTokens?: number;
  includeStructuredContent?: boolean;
}

function shouldIncludeStructuredContent(override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  const env = (process.env.ISPSOFT_MCP_STRUCTURED_CONTENT || '').trim().toLowerCase();
  return env === 'true' || env === '1';
}

function finalizeToolCallEnvelope(
  toolName: string,
  output: Record<string, unknown>,
  ctx: RpcContext,
  durationMs: number,
  isError: boolean,
  idempotentReplay: boolean,
): Record<string, unknown> {
  const rawTokens = estimateTokens(output);
  const compactEnabled = ctx.compact !== false;
  const prepared =
    compactEnabled && toolName !== 'ispsoft_read_artifact'
      ? (compactPayload(output, {
          stripNulls: true,
          stripEmptyObjects: true,
          compressErrors: false, // preserve error_detail compatibility when compacting direct calls
        }) as Record<string, unknown>)
      : output;

  const enrichedPayload =
    isError && typeof prepared.summary !== 'string'
      ? {
          summary: [
            typeof prepared.error_code === 'string' ? `[${prepared.error_code}]` : '[TOOL_ERROR]',
            typeof prepared.error === 'string' ? prepared.error : 'Tool execution failed',
            typeof prepared.remediation === 'string' ? `Next step: ${prepared.remediation}` : '',
          ]
            .filter(Boolean)
            .join(' '),
          ...prepared,
        }
      : prepared;

  // Do not recursively spill ispsoft_read_artifact itself
  const maxTokens = resolveSoftMaxResponseTokens(ctx.maxResponseTokens);
  const spillover =
    toolName === 'ispsoft_read_artifact'
      ? {
          spilled: false,
          payload: enrichedPayload,
          rawTokens,
          emittedTokens: estimateTokens(enrichedPayload),
        }
      : spillPayloadIfOversized(enrichedPayload, { maxTokens, toolName });

  mcpTelemetry.recordResponseTokens(rawTokens, spillover.emittedTokens, spillover.spilled);

  const minifiedText = JSON.stringify(spillover.payload);
  const includeStructured = shouldIncludeStructuredContent(ctx.includeStructuredContent);

  return {
    content: [
      {
        type: 'text',
        text: minifiedText,
      },
    ],
    ...(includeStructured ? { structuredContent: spillover.payload } : {}),
    isError,
    _meta: {
      request_id: ctx.requestId,
      duration_ms: durationMs,
      idempotent_replay: idempotentReplay,
      tokens_est: spillover.emittedTokens,
      ...(spillover.spilled ? { spilled: true, artifact_id: spillover.artifactId, raw_tokens_est: rawTokens } : {}),
    },
  };
}

export const SERVER_NAME = 'ispsoft';
export const SERVER_TITLE = 'Delta ISPSoft Zero-Trust OT MCP Server';
export const SERVER_DESCRIPTION =
  'Zero-Trust OT MCP server for Delta ISPSoft PLCs (DVP/AS/AH): 5-tool progressive gateway, Soft-PLC simulator, formal verification, and human-permit-gated Modbus TCP safety control plane.';
export const SERVER_VERSION = '1.2.0';
export const MCP_PROTOCOL_VERSION = '2026-07-28';
export const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const MAX_RPC_BATCH_SIZE = 50;

export function buildServerInfo() {
  return {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version: SERVER_VERSION,
    description: SERVER_DESCRIPTION,
  };
}

export function buildServerCapabilities() {
  return {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    prompts: { listChanged: false },
    logging: {},
  };
}

export function buildServerInstructions(): string {
  const toolCount = getAnnotatedTools().length;
  return [
    `Zero-Trust OT headless Delta ISPSoft PLC MCP server (${toolCount} underlying PLC tools exposed through 5 progressive gateway tools, ~96% schema token reduction).`,
    'Start with ispsoft_discover_tools to search and hydrate schemas on demand, call ispsoft_invoke (with fields/limit/compact) for single operations, chain compile/simulate/verify loops in one turn via ispsoft_run_batch or ispsoft_execute_code (QuickJS-WASM), and inspect spilled payloads with ispsoft_read_artifact.',
    'Generate software-rendered PLC PDF dossiers (vector Ladder Diagrams, variables, HWCONFIG, Modbus map, audit) via ispsoft_export_project_pdf or download them directly as binary MCP resources at ispsoft://projects/{name}/documentation.pdf.',
    'Read ispsoft://llms.txt or ispsoft://workspace/files for orientation.',
    'OT SAFETY RULE: Live PLC writes are read-only and deny-by-default. Never attempt to bypass human approval—always create a shadow-twin-verified proposal via ispsoft_propose_live_change and wait for an out-of-band human-signed permit_token before executing any live write.',
  ].join(' ');
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const LLMS_TXT_CANDIDATES = [
  path.resolve(process.cwd(), 'llms.txt'),
  path.resolve(MODULE_DIR, '../../llms.txt'),
  path.resolve(MODULE_DIR, '../../../llms.txt'),
];

export function readLlmsIndexText(): string {
  for (const candidate of LLMS_TXT_CANDIDATES) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return fs.readFileSync(candidate, 'utf8');
      }
    } catch {
      // fall through to next candidate
    }
  }
  return `# ${SERVER_TITLE} (v${SERVER_VERSION})\n\n${buildServerInstructions()}\n`;
}

const MAX_MCP_SESSIONS = 1000;
const MCP_SESSION_IDLE_TTL_MS = 60 * 60 * 1000;

export const mcpSessions = new Map<string, { createdAt: string; lastSeenAt: number; logLevel: string }>();

export function pruneMcpSessions(now = Date.now()): void {
  for (const [sid, info] of mcpSessions.entries()) {
    if (now - info.lastSeenAt > MCP_SESSION_IDLE_TTL_MS) {
      mcpSessions.delete(sid);
    }
  }
  while (mcpSessions.size >= MAX_MCP_SESSIONS) {
    const oldest = mcpSessions.keys().next().value;
    if (oldest === undefined) break;
    mcpSessions.delete(oldest);
  }
}

export interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

export const MCP_PROMPTS = [
  {
    name: 'audit_and_optimize_plc',
    description: 'Audit an ISPSoft PLC project for logic defects, simulate it, and eliminate scan bottlenecks.',
    arguments: [
      { name: 'project_path', description: 'Workspace .isp path (e.g. /workspace/sample_es2.isp)', required: true },
    ],
  },
  {
    name: 'author_ld_interlock_safe',
    description: 'Safely add or edit Ladder rungs with IL round-trip validation, static checks, and Soft-PLC verification.',
    arguments: [
      { name: 'project_path', description: 'Workspace .isp path', required: true },
      { name: 'pou_name', description: 'Target LD POU name', required: true },
    ],
  },
  {
    name: 'commission_and_test_sequence',
    description: 'Run deterministic Soft-PLC commissioning scenarios with forced I/O, timers, assertions, and trace capture.',
    arguments: [
      { name: 'project_path', description: 'Workspace .isp path', required: true },
    ],
  },
  {
    name: 'diagnose_sluggish_scan',
    description: 'Profile PLC scan execution speed, loop-cap hits, hot LD networks, and array memory bloat.',
    arguments: [
      { name: 'session_id', description: 'Active simulator session ID (e.g. sim-1)', required: true },
    ],
  },
  {
    name: 'design_sfc_state_machine',
    description: 'Design, author, validate, and Soft-PLC simulate an IEC 61131-3 SFC sequential state machine.',
    arguments: [
      { name: 'project_path', description: 'Workspace .isp path', required: true },
      { name: 'pou_name', description: 'Target SFC POU name', required: true },
    ],
  },
  {
    name: 'configure_hw_and_analog_pid',
    description: 'Configure HWCONFIG extension modules (AD/DA), BFM CR registers, PID closed-loop control, and verify in Soft-PLC simulation.',
    arguments: [
      { name: 'project_path', description: 'Workspace .isp path', required: true },
    ],
  },
  {
    name: 'autonomous_spec_to_commissioning',
    description: 'End-to-end autonomous PLC engineering playbook: Spec -> Deterministic Compile -> Formal Proof & Adversarial Fuzz Heal Loop -> Virtual HMI Modbus TCP HIL -> Commissioning Handover Pack.',
    arguments: [
      { name: 'project_name', description: 'New machine project slug (e.g. PumpSkid_01)', required: true },
      { name: 'model', description: 'Target Delta PLC model (e.g. ES2, AS228T)', required: true },
    ],
  },
];

export function buildPromptMessages(name: string, args: Record<string, unknown>) {
  const proj = String(args.project_path ?? '/workspace/sample_es2.isp');
  const pou = String(args.pou_name ?? 'Prog0');
  const simId = String(args.session_id ?? 'sim-1');
  if (name === 'audit_and_optimize_plc') {
    return {
      description: 'End-to-end engineering audit and Soft-PLC optimization workflow',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Audit and optimize ${proj}:`,
              `1. Call ispsoft_audit_project on ${proj}.`,
              `2. Start Soft-PLC simulation with ispsoft_sim_start and run ispsoft_sim_diagnostics (sample_cycles=20).`,
              `3. Apply atomic fixes with ispsoft_apply_project_transaction (dry_run=true first, then in_place=true with reload_simulator_session_id).`,
              `4. Re-run ispsoft_sim_diagnostics and ispsoft_static_check_and_compile to verify OPTIMAL health.`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'author_ld_interlock_safe') {
    return {
      description: 'Safe Ladder Logic editing with validation and readback verification',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Safely update LD POU ${pou} in ${proj}:`,
              `1. Inspect current rungs with ispsoft_render_ld_ascii and read content_hash.`,
              `2. Validate new IL via ispsoft_validate_il.`,
              `3. Apply edit via ispsoft_edit_ld_rungs (dry_run=true, expected_content_hash), then commit.`,
              `4. Run ispsoft_static_check_and_compile and test the interlock in ispsoft_sim_run_sequence.`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'commission_and_test_sequence') {
    return {
      description: 'Deterministic multi-step PLC commissioning testbench workflow',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Commission ${proj} in Soft-PLC simulator:`,
              `1. Call ispsoft_sim_start on ${proj}.`,
              `2. Configure watch list with ispsoft_sim_watch_table.`,
              `3. Execute test steps (inputs, step_until timer/counter conditions, expect assertions) via ispsoft_sim_run_sequence.`,
              `4. Inspect trace via ispsoft_sim_watch_table (action="trace") and close session when finished.`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'diagnose_sluggish_scan') {
    return {
      description: 'Profile and optimize sluggish PLC simulation cycles',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Diagnose simulation session ${simId}:`,
              `1. Call ispsoft_sim_diagnostics with session_id="${simId}", sample_cycles=10, include_recent_scans=true.`,
              `2. Inspect pou_breakdown (loop_cap_hits, jump_cap_hits, share_of_scan_pct), hot_networks, and memory.array_collections.`,
              `3. Follow recommendations[] to refactor the slowest POU/network and reload the simulator to verify speedup.`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'design_sfc_state_machine') {
    return {
      description: 'End-to-end IEC 61131-3 SFC authoring and simulation workflow',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Design and verify SFC state machine ${pou} in ${proj}:`,
              `1. Create the SFC POU via ispsoft_create_pou (language="SFC") or update it with ispsoft_write_sfc_pou.`,
              `2. Define steps (initial=true on start step), actions (N/S/R/P/P1/P0/L/D qualifiers), and transitions (from/to/condition/priority).`,
              `3. Validate with ispsoft_static_check_and_compile and read ASCII view via ispsoft_read_pou.`,
              `4. Start Soft-PLC simulation (ispsoft_sim_start) and verify step transitions & elapsed step timers (Step.X / Step.T) using ispsoft_sim_run_sequence.`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'configure_hw_and_analog_pid') {
    return {
      description: 'HWCONFIG analog/temperature extension module + PID loop engineering workflow',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Configure extension modules and PID control in ${proj}:`,
              `1. Look up module CR/BFM specs via ispsoft_lookup_reference (topic="extension_modules").`,
              `2. Configure CPU, COM/Ethernet, and extension module slots via ispsoft_configure_hwconfig.`,
              `3. Configure retentive ranges (ispsoft_configure_retain_ranges) and initial setpoints (ispsoft_configure_device_init).`,
              `4. Author FROM/TO + SCL/PID logic, start Soft-PLC simulation, inject analog CR values with ispsoft_sim_io_modules, and analyze response via ispsoft_sim_trace_analytics.`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'autonomous_spec_to_commissioning') {
    const projectName = String(args.project_name ?? 'ProcessSkid_01');
    const model = String(args.model ?? 'ES2');
    return {
      description: 'End-to-end autonomous Delta PLC engineering and commissioning workflow',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Deliver end-to-end PLC automation for ${projectName} (${model}):`,
              `1. Inspect standard verified Function Blocks via ispsoft_standard_fb_library.`,
              `2. Compile the I/O list, retain variables, equipment FB instances, and Cause & Effect interlock matrix via ispsoft_compile_machine_spec.`,
              `3. Run ispsoft_autonomous_verify_loop (with run_adversarial_fuzz=true, run_power_cycle_retain_audit=true). Patch any CRITICAL/HIGH defects and repeat until ready_for_field_commissioning=true.`,
              `4. Optionally expose the verified Soft-PLC via ispsoft_sim_modbus_tcp_server for HMI/SCADA testing or audit a live Ethernet PLC in read-only mode via ispsoft_modbus_tcp_client.`,
              `5. Export DOPSoft/OPC-UA tags, I/O loop-check sheet, alarm matrix, retain recipe, and hash-bound commissioning certificate via ispsoft_generate_commissioning_pack.`,
            ].join('\n'),
          },
        },
      ],
    };
  }
  return null;
}

export function listStaticAndDynamicResources() {
  seedDefaultWorkspace();
  const baseResources: Array<{ uri: string; name: string; description: string; mimeType: string }> = [
    {
      uri: 'ispsoft://models',
      name: 'Supported Delta PLC Models & Qualification Matrix',
      description: 'Canonical AS/DVP PLC profiles and offline/simulator capabilities.',
      mimeType: 'application/json',
    },
    {
      uri: 'ispsoft://workspace/files',
      name: 'Workspace Files & Storage Quota',
      description: 'All .isp/.mpu/.ini files in /workspace plus disk quota utilization.',
      mimeType: 'application/json',
    },
    {
      uri: 'ispsoft://llms.txt',
      name: 'Agent-Native Documentation Index (llms.txt)',
      description: 'Concise machine-readable guide to the 5-tool progressive gateway, 103 PLC tools, PDF documentation export, Zero-Trust OT safety rules, and common workflows.',
      mimeType: 'text/markdown',
    },
    {
      uri: 'ispsoft://telemetry',
      name: 'MCP Server Telemetry & Quota Summary',
      description: 'Live call counts, error rate, latency stats, active simulator sessions, and storage quota.',
      mimeType: 'application/json',
    },
    {
      uri: 'ispsoft://schemas/error',
      name: 'ISPSoft Standardized Error JSON Schema (Draft-07)',
      description: 'Machine-readable JSON Schema defining error_code, domain, severity, context, and prioritized recovery_actions for AI agents.',
      mimeType: 'application/schema+json',
    },
    {
      uri: 'ispsoft://reference/instructions',
      name: 'Delta PLC Instruction Set Reference Catalog',
      description: 'Searchable reference of DVP/AS/AH instructions, API numbers, operand syntax, and examples.',
      mimeType: 'application/json',
    },
    {
      uri: 'ispsoft://reference/special-devices',
      name: 'Delta PLC Special Relays & Registers Catalog',
      description: 'Reference for DVP M1000+/D1000+ and AS SM*/SR* special relays and registers.',
      mimeType: 'application/json',
    },
    {
      uri: 'ispsoft://reference/extension-modules',
      name: 'Delta Extension Modules & CR/BFM Register Map',
      description: 'Catalog of DVP & AS digital, analog (AD/DA/XA), temperature (PT/TC), and Ethernet extension modules with CR maps.',
      mimeType: 'application/json',
    },
    {
      uri: 'ispsoft://library/standard-fbs',
      name: 'Verified Standard Industrial Function Blocks Library',
      description: 'Catalog of 7 verified IEC 61131-3 Function Blocks (Motor DOL, Valve 2-Pos, Analog Scale/Alarm, PID, Pump Lead/Lag, ISA-18.2 Alarm, Totalizer).',
      mimeType: 'application/json',
    },
  ];
  for (const filePath of listAllFiles()) {
    if (/\.isp$/i.test(filePath)) {
      const relPath = filePath.startsWith('/workspace/') ? filePath.slice('/workspace/'.length) : path.posix.basename(filePath);
      const encodedName = encodeURIComponent(relPath);
      baseResources.push({
        uri: `ispsoft://projects/${encodedName}/overview`,
        name: `Project Overview: ${relPath}`,
        description: `Structural overview (POUs, tasks, globals, DUTs) for ${filePath}.`,
        mimeType: 'application/json',
      });
      baseResources.push({
        uri: `ispsoft://projects/${encodedName}/bundle`,
        name: `Project JSON Bundle: ${relPath}`,
        description: `Complete structured JSON bundle (LD/ST/IL/SFC/FBD code, variables, tasks, DUTs, HWCONFIG, comments) for ${filePath}.`,
        mimeType: 'application/json',
      });
      baseResources.push({
        uri: `ispsoft://projects/${encodedName}/hwconfig`,
        name: `Project HWCONFIG: ${relPath}`,
        description: `CPU parameters, COM/Ethernet settings, and extension module I/O slots for ${filePath}.`,
        mimeType: 'application/json',
      });
      baseResources.push({
        uri: `ispsoft://projects/${encodedName}/device-usage`,
        name: `Project Device Usage Map: ${relPath}`,
        description: `Allocated and next-free X/Y/M/S/T/C/D device map for ${filePath}.`,
        mimeType: 'application/json',
      });
      baseResources.push({
        uri: `ispsoft://projects/${encodedName}/documentation.pdf`,
        name: `PLC Engineering Documentation PDF: ${relPath}`,
        description: `Software-rendered PDF dossier (vector IEC 61131-3 Ladder Diagrams, ST/IL/SFC/FBD code, variables, DUTs, comments, cross-ref, HWCONFIG, Modbus map, static audit) for ${filePath}.`,
        mimeType: 'application/pdf',
      });
    }
  }
  for (const sim of listSimulatorSessions()) {
    baseResources.push({
      uri: `ispsoft://simulator/${encodeURIComponent(sim.session_id)}/status`,
      name: `Simulator Session: ${sim.session_id} (${sim.mode})`,
      description: `Compact online monitor snapshot for ${sim.project_path}.`,
      mimeType: 'application/json',
    });
  }
  return baseResources;
}

export type McpResourceContentItem =
  | { uri: string; mimeType: string; text: string }
  | { uri: string; mimeType: string; blob: string };

export function readMcpResource(uri: string): { contents: McpResourceContentItem[] } | null {
  if (uri === 'ispsoft://models') {
    const data = executeMcpTool('ispsoft_list_supported_plc_types', {});
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  if (uri === 'ispsoft://workspace/files') {
    const data = { storage: getWorkspaceStorageStats(), files: listAllFiles() };
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  if (uri === 'ispsoft://llms.txt') {
    return { contents: [{ uri, mimeType: 'text/markdown', text: readLlmsIndexText() }] };
  }
  if (uri === 'ispsoft://telemetry') {
    const data = executeMcpTool('ispsoft_server_telemetry', {});
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  if (uri === 'ispsoft://schemas/error') {
    return {
      contents: [
        {
          uri,
          mimeType: 'application/schema+json',
          text: JSON.stringify(ISPSOFT_ERROR_JSON_SCHEMA),
        },
      ],
    };
  }
  if (uri === 'ispsoft://reference/instructions') {
    const data = executeMcpTool('ispsoft_lookup_reference', { topic: 'instructions', limit: 200 });
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  if (uri === 'ispsoft://reference/special-devices') {
    const data = executeMcpTool('ispsoft_lookup_reference', { topic: 'special_devices', limit: 200 });
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  if (uri === 'ispsoft://reference/extension-modules') {
    const data = executeMcpTool('ispsoft_lookup_reference', { topic: 'extension_modules', limit: 200 });
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  if (uri === 'ispsoft://library/standard-fbs') {
    const data = executeMcpTool('ispsoft_standard_fb_library', { action: 'list' });
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  const pdfMatch = /^ispsoft:\/\/projects\/([^/]+)\/documentation\.pdf$/.exec(uri);
  if (pdfMatch) {
    let fileName: string;
    try {
      fileName = decodeURIComponent(pdfMatch[1]);
    } catch {
      return null;
    }
    try {
      const generated = generateProjectPdfBuffer(`/workspace/${fileName}`);
      return {
        contents: [
          {
            uri,
            mimeType: 'application/pdf',
            blob: generated.bytes.toString('base64'),
          },
        ],
      };
    } catch {
      return null;
    }
  }
  const projMatch = /^ispsoft:\/\/projects\/([^/]+)\/(overview|bundle|source|hwconfig|device-usage)$/.exec(uri);
  if (projMatch) {
    let fileName: string;
    try {
      fileName = decodeURIComponent(projMatch[1]);
    } catch {
      return null;
    }
    const kind = projMatch[2];
    let data: Record<string, unknown>;
    if (kind === 'hwconfig') {
      data = executeMcpTool('ispsoft_configure_hwconfig', { project_path: `/workspace/${fileName}` });
    } else if (kind === 'device-usage') {
      data = executeMcpTool('ispsoft_device_usage_and_allocate', { project_path: `/workspace/${fileName}`, action: 'usage_map' });
    } else {
      const toolName =
        kind === 'bundle'
          ? 'ispsoft_export_project_bundle'
          : kind === 'source'
            ? 'ispsoft_read_project_source'
            : 'ispsoft_get_project_overview';
      data = executeMcpTool(toolName, { project_path: `/workspace/${fileName}` });
    }
    if (data.success === false) return null;
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  const simMatch = /^ispsoft:\/\/simulator\/([^/]+)\/status$/.exec(uri);
  if (simMatch) {
    let sid: string;
    try {
      sid = decodeURIComponent(simMatch[1]);
    } catch {
      return null;
    }
    try {
      const snap = monitorSimulator(sid, undefined, true);
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(snap) }] };
    } catch {
      return null;
    }
  }
  return null;
}

export function handleSingleRpc(
  msg: RpcMessage,
  ctx: RpcContext = {
    requestId: crypto.randomUUID(),
  },
): { status: number; body: Record<string, unknown> | null; newSessionId?: string } {
  const safeCtx: RpcContext = ctx && typeof ctx.requestId === 'string' ? ctx : { requestId: crypto.randomUUID() };
  try {
    return handleSingleRpcInner(msg, safeCtx);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? (msg.id ?? null) : null;
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: `Internal JSON-RPC error: ${message}`,
          data: buildStandardizedError({
            error_code: 'INTERNAL_ERROR',
            domain: 'INTERNAL',
            severity: 'CRITICAL',
            message,
            retryable: false,
            remediation: 'Inspect error_detail.message and run ispsoft_doctor to verify server health.',
            recovery_actions: [
              {
                action: 'RUN_DIAGNOSTIC_OR_CHECK',
                description: 'Run server and workspace diagnostics.',
                suggested_tool: 'ispsoft_doctor',
                suggested_arguments: {},
                automated: true,
                priority: 1,
              },
            ],
            context: { rpc_code: -32603 },
            request_id: safeCtx.requestId,
          }),
        },
      },
    };
  }
}

function handleSingleRpcInner(
  msg: RpcMessage,
  ctx: RpcContext,
): { status: number; body: Record<string, unknown> | null; newSessionId?: string } {
  const id = msg?.id ?? null;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string' || !msg.method.trim()) {
    const message = 'Invalid Request: method is required';
    return {
      status: 400,
      body: {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message,
          data: buildStandardizedError({
            error_code: 'PROTOCOL_INVALID_REQUEST',
            domain: 'MCP_PROTOCOL',
            severity: 'ERROR',
            message,
            retryable: false,
            remediation: 'Send a valid JSON-RPC 2.0 request object with a non-empty string "method".',
            recovery_actions: [
              {
                action: 'FIX_INPUT_PARAMETERS',
                description: 'Provide {"jsonrpc":"2.0","id":1,"method":"initialize"|"tools/list"|"tools/call",...}.',
                automated: true,
                priority: 1,
              },
            ],
            context: { rpc_code: -32600 },
            request_id: ctx.requestId,
          }),
        },
      },
    };
  }
  if (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') {
    const message = 'Invalid Request: jsonrpc must be "2.0"';
    return {
      status: 400,
      body: {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32600,
          message,
          data: buildStandardizedError({
            error_code: 'PROTOCOL_INVALID_REQUEST',
            domain: 'MCP_PROTOCOL',
            severity: 'ERROR',
            message,
            retryable: false,
            remediation: 'Set "jsonrpc": "2.0" on all MCP messages.',
            recovery_actions: [
              {
                action: 'FIX_INPUT_PARAMETERS',
                description: 'Include "jsonrpc": "2.0" in the request payload and retry.',
                automated: true,
                priority: 1,
              },
            ],
            context: { rpc_code: -32600, received_jsonrpc: msg.jsonrpc },
            request_id: ctx.requestId,
          }),
        },
      },
    };
  }

  if (
    msg.params !== undefined &&
    (msg.params === null || typeof msg.params !== 'object' || Array.isArray(msg.params))
  ) {
    const message = 'Invalid params: expected JSON object';
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message,
          data: buildStandardizedError({
            error_code: 'PROTOCOL_INVALID_PARAMS',
            domain: 'MCP_PROTOCOL',
            severity: 'ERROR',
            message,
            retryable: false,
            remediation: 'Pass MCP method parameters as a JSON object ({}), not an array or primitive.',
            recovery_actions: [
              {
                action: 'FIX_INPUT_PARAMETERS',
                description: 'Wrap method arguments inside a JSON object in "params".',
                automated: true,
                priority: 1,
              },
            ],
            context: { rpc_code: -32602, method: msg.method },
            request_id: ctx.requestId,
          }),
        },
      },
    };
  }
  const paramsObj = (msg.params ?? {}) as Record<string, unknown>;

  mcpTelemetry.recordRpcRequest();

  if (msg.method.startsWith('notifications/')) {
    return { status: 204, body: null };
  }
  if (msg.method === 'ping') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };
  }
  const reqMeta = (paramsObj._meta && typeof paramsObj._meta === 'object' && !Array.isArray(paramsObj._meta)
    ? paramsObj._meta
    : {}) as Record<string, unknown>;
  const rawMetaProto = reqMeta['io.modelcontextprotocol/protocolVersion'];
  if (rawMetaProto !== undefined && (typeof rawMetaProto !== 'string' || !rawMetaProto.trim())) {
    const message = 'Invalid params._meta["io.modelcontextprotocol/protocolVersion"]: expected non-empty string';
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message,
          data: buildStandardizedError({
            error_code: 'PROTOCOL_INVALID_PARAMS',
            domain: 'MCP_PROTOCOL',
            severity: 'ERROR',
            message,
            retryable: false,
            remediation: `Pass a valid MCP protocol version string such as "${MCP_PROTOCOL_VERSION}".`,
            recovery_actions: [
              {
                action: 'FIX_INPUT_PARAMETERS',
                description: `Set params._meta["io.modelcontextprotocol/protocolVersion"] to "${MCP_PROTOCOL_VERSION}".`,
                automated: true,
                priority: 1,
              },
            ],
            context: { rpc_code: -32602, method: msg.method },
            request_id: ctx.requestId,
          }),
        },
      },
    };
  }
  const statelessRequestedVersion = typeof rawMetaProto === 'string' ? rawMetaProto.trim() : '';

  if (msg.method === 'server/discover') {
    const requestedVersion =
      (typeof paramsObj.protocolVersion === 'string' && paramsObj.protocolVersion.trim()) ||
      statelessRequestedVersion;
    const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : MCP_PROTOCOL_VERSION;
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVersion,
          supportedProtocolVersions: Array.from(SUPPORTED_PROTOCOL_VERSIONS),
          serverInfo: buildServerInfo(),
          capabilities: buildServerCapabilities(),
          instructions: buildServerInstructions(),
          cache: {
            ttlMs: 300_000,
            scope: 'server',
          },
        },
      },
    };
  }
  if (msg.method === 'initialize') {
    pruneMcpSessions();
    const requestedVersion =
      (typeof paramsObj.protocolVersion === 'string' && paramsObj.protocolVersion.trim()) ||
      statelessRequestedVersion;
    const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion) ? requestedVersion : MCP_PROTOCOL_VERSION;
    const newSid = ctx.mcpSessionId && mcpSessions.has(ctx.mcpSessionId) ? ctx.mcpSessionId : `mcp-${crypto.randomUUID()}`;
    mcpSessions.set(newSid, { createdAt: new Date().toISOString(), lastSeenAt: Date.now(), logLevel: 'info' });
    return {
      status: 200,
      newSessionId: newSid,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: buildServerCapabilities(),
          serverInfo: buildServerInfo(),
          instructions: buildServerInstructions(),
        },
      },
    };
  }
  if (msg.method === 'logging/setLevel') {
    const level = String(paramsObj.level ?? 'info');
    if (ctx.mcpSessionId && mcpSessions.has(ctx.mcpSessionId)) {
      mcpSessions.get(ctx.mcpSessionId)!.logLevel = level;
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };
  }
  if (msg.method === 'tools/list') {
    const requestedMode = typeof paramsObj.mode === 'string' ? paramsObj.mode : ctx.toolMode;
    const requestedToolsets =
      Array.isArray(paramsObj.toolsets) || typeof paramsObj.toolsets === 'string'
        ? (paramsObj.toolsets as string | string[])
        : ctx.toolsets;
    const activeMode = resolveToolMode(requestedMode);
    const tools = getToolsForMode(activeMode, requestedToolsets);
    const servedTokens = estimateTokens({ tools });
    const baselineTokens = getFullCatalogBaselineTokens();
    mcpTelemetry.recordSchemaServed(servedTokens, baselineTokens);
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          tools,
        },
      },
    };
  }
  if (msg.method === 'resources/list') {
    return {
      status: 200,
      body: { jsonrpc: '2.0', id, result: { resources: listStaticAndDynamicResources() } },
    };
  }
  if (msg.method === 'resources/templates/list') {
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          resourceTemplates: [
            {
              uriTemplate: 'ispsoft://projects/{name}/overview',
              name: 'Project Overview',
              description: 'Inspect POUs, tasks, global variables, and DUTs for a workspace .isp file',
              mimeType: 'application/json',
            },
            {
              uriTemplate: 'ispsoft://projects/{name}/bundle',
              name: 'Project Bundle',
              description: 'Read complete structured JSON bundle (IL/ST code, variables, tasks, DUTs, comments)',
              mimeType: 'application/json',
            },
            {
              uriTemplate: 'ispsoft://projects/{name}/source',
              name: 'Project Source',
              description: 'Read raw decoded project source text for a workspace .isp file',
              mimeType: 'application/json',
            },
            {
              uriTemplate: 'ispsoft://projects/{name}/hwconfig',
              name: 'Project HWCONFIG',
              description: 'Read CPU parameters, COM/Ethernet settings, and extension module slots for a workspace .isp file',
              mimeType: 'application/json',
            },
            {
              uriTemplate: 'ispsoft://projects/{name}/device-usage',
              name: 'Project Device Usage Map',
              description: 'Read allocated and next-free X/Y/M/S/T/C/D device usage map for a workspace .isp file',
              mimeType: 'application/json',
            },
            {
              uriTemplate: 'ispsoft://projects/{name}/documentation.pdf',
              name: 'Project Engineering Documentation PDF',
              description: 'Download complete software-rendered PLC documentation PDF (vector Ladder Diagrams, variables, HWCONFIG, Modbus map, audit) as a binary MCP blob',
              mimeType: 'application/pdf',
            },
            {
              uriTemplate: 'ispsoft://simulator/{session_id}/status',
              name: 'Simulator Status',
              description: 'Read compact live monitor snapshot for an active Soft-PLC simulator session',
              mimeType: 'application/json',
            },
          ],
        },
      },
    };
  }
  if (msg.method === 'resources/read') {
    const uri = String(paramsObj.uri ?? '');
    if (!uri) {
      const message = 'Invalid params: uri is required';
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message,
            data: buildStandardizedError({
              error_code: 'PROTOCOL_INVALID_PARAMS',
              domain: 'MCP_PROTOCOL',
              severity: 'ERROR',
              message,
              retryable: false,
              remediation: 'Provide params.uri from resources/list or resources/templates/list.',
              recovery_actions: [
                {
                  action: 'CREATE_OR_LIST_RESOURCE',
                  description: 'Call resources/list or resources/templates/list to obtain valid ispsoft:// URIs.',
                  automated: true,
                  priority: 1,
                },
              ],
              context: { rpc_code: -32602, method: 'resources/read' },
              request_id: ctx.requestId,
            }),
          },
        },
      };
    }
    const content = readMcpResource(uri);
    if (!content) {
      const message = `Resource not found: ${uri}`;
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32002,
            message,
            data: buildStandardizedError({
              error_code: 'PROTOCOL_RESOURCE_NOT_FOUND',
              domain: 'MCP_PROTOCOL',
              severity: 'ERROR',
              message,
              retryable: false,
              remediation: 'Verify the resource URI against resources/list or check /workspace files.',
              recovery_actions: [
                {
                  action: 'CREATE_OR_LIST_RESOURCE',
                  description: 'Call resources/list to inspect available static and dynamic ispsoft:// resources.',
                  automated: true,
                  priority: 1,
                },
              ],
              context: { rpc_code: -32002, uri },
              request_id: ctx.requestId,
            }),
          },
        },
      };
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result: content } };
  }
  if (msg.method === 'prompts/list') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: { prompts: MCP_PROMPTS } } };
  }
  if (msg.method === 'prompts/get') {
    const name = String(paramsObj.name ?? '');
    const prompt = buildPromptMessages(name, (paramsObj.arguments as Record<string, unknown>) ?? {});
    if (!prompt) {
      const message = `Unknown prompt: ${name}`;
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message,
            data: buildStandardizedError({
              error_code: 'PROTOCOL_INVALID_PARAMS',
              domain: 'MCP_PROTOCOL',
              severity: 'ERROR',
              message,
              retryable: false,
              remediation: 'Call prompts/list to retrieve valid prompt names.',
              recovery_actions: [
                {
                  action: 'CREATE_OR_LIST_RESOURCE',
                  description: 'Invoke prompts/list to discover available workflow prompt templates.',
                  automated: true,
                  priority: 1,
                },
              ],
              context: { rpc_code: -32602, prompt: name },
              request_id: ctx.requestId,
            }),
          },
        },
      };
    }
    return { status: 200, body: { jsonrpc: '2.0', id, result: prompt } };
  }
  if (msg.method === 'completion/complete') {
    const ref = (paramsObj.ref && typeof paramsObj.ref === 'object' ? paramsObj.ref : {}) as Record<string, unknown>;
    const arg = (paramsObj.argument && typeof paramsObj.argument === 'object' ? paramsObj.argument : {}) as Record<string, unknown>;
    const argName = String(arg.name ?? '');
    const partial = String(arg.value ?? '').toLowerCase();
    let values: string[] = [];
    if (ref.type === 'ref/prompt' || ref.type === 'ref/resource') {
      if (argName === 'project_path' || argName === 'name') {
        values = listAllFiles()
          .filter((f) => /\.isp$/i.test(f))
          .filter((f) => f.toLowerCase().includes(partial))
          .slice(0, 25);
      } else if (argName === 'session_id') {
        values = listSimulatorSessions()
          .map((s) => s.session_id)
          .filter((s) => s.toLowerCase().includes(partial))
          .slice(0, 25);
      }
    }
    return {
      status: 200,
      body: { jsonrpc: '2.0', id, result: { completion: { values, total: values.length, hasMore: false } } },
    };
  }
  if (msg.method === 'tools/call') {
    const toolName = String(paramsObj.name ?? '');
    const rawArgs = paramsObj.arguments == null ? {} : paramsObj.arguments;
    const found = getToolDef(toolName);
    if (!found) {
      const classified = classifyToolError(
        {
          error_code: 'NOT_FOUND',
          error: `Unknown MCP tool: ${toolName}`,
        },
        { tool: toolName, request_id: ctx.requestId },
      );
      // If it matches a legacy hardware tool stub, emit HARDWARE_NOT_QUALIFIED guidance in error.data
      const stubCheck = executeMcpTool(toolName, {}, ctx.requestId);
      const errDetail =
        stubCheck.error_code === 'HARDWARE_NOT_QUALIFIED' && stubCheck.error_detail
          ? stubCheck.error_detail
          : buildStandardizedError({
              error_code: 'PROTOCOL_INVALID_PARAMS',
              domain: 'MCP_PROTOCOL',
              severity: 'ERROR',
              message: `Unknown MCP tool: ${toolName}`,
              retryable: false,
              remediation: `Call tools/list to inspect the ${getAnnotatedTools().length} active headless ISPSoft MCP tools.`,
              recovery_actions: [
                {
                  action: 'FALLBACK_TO_TOOL',
                  description: 'Inspect capabilities or call tools/list for valid tool names.',
                  suggested_tool: 'ispsoft_get_capabilities',
                  suggested_arguments: {},
                  automated: true,
                  priority: 1,
                },
              ],
              context: { rpc_code: -32602, requested_tool: toolName, fallback_code: classified.error_code },
              request_id: ctx.requestId,
              tool: toolName,
            });
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: `Unknown MCP tool: ${toolName}`,
            data: errDetail,
          },
        },
      };
    }

    const meta = (paramsObj._meta && typeof paramsObj._meta === 'object' ? paramsObj._meta : {}) as Record<string, unknown>;
    const idempotencyKey =
      (typeof meta.idempotency_key === 'string' && meta.idempotency_key.trim()) ||
      ctx.idempotencyKeyHeader ||
      '';

    const t0 = process.hrtime.bigint();
    let output: Record<string, unknown>;
    let idempotentReplay = false;

    if (idempotencyKey && rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      const cached = mcpIdempotency.get(toolName, idempotencyKey, rawArgs as Record<string, unknown>);
      if (cached.hit) {
        if (cached.conflict) {
          const baseErr = {
            success: false,
            status: 'IDEMPOTENCY_CONFLICT',
            error_code: 'IDEMPOTENCY_CONFLICT',
            error: `Idempotency-Key "${idempotencyKey}" was already used with different arguments for ${toolName}.`,
          };
          const classified = classifyToolError(baseErr, { tool: toolName, args: rawArgs as Record<string, unknown>, request_id: ctx.requestId });
          output = {
            ...baseErr,
            retryable: classified.retryable,
            remediation: classified.remediation,
            recovery_actions: classified.recovery_actions,
            error_detail: classified.error_detail,
          };
        } else {
          output = cached.response!;
          idempotentReplay = true;
        }
      } else {
        output = executeMcpTool(toolName, rawArgs as Record<string, unknown>, ctx.requestId);
        if (!isToolResultError(output)) {
          mcpIdempotency.set(toolName, idempotencyKey, rawArgs as Record<string, unknown>, output);
        }
      }
    } else {
      output = executeMcpTool(toolName, rawArgs as Record<string, unknown>, ctx.requestId);
    }

    const durationMs = Math.round((Number(process.hrtime.bigint() - t0) / 1_000_000) * 1000) / 1000;
    const isError = isToolResultError(output);
    const errorCode = isError
      ? ((output.error_code as ReturnType<typeof classifyToolError>['error_code']) ?? classifyToolError(output).error_code)
      : undefined;

    mcpTelemetry.recordToolCall({
      timestamp: new Date().toISOString(),
      request_id: ctx.requestId,
      tool: toolName,
      duration_ms: durationMs,
      is_error: isError,
      error_code: errorCode,
      idempotent_replay: idempotentReplay,
    });

    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: finalizeToolCallEnvelope(toolName, output, ctx, durationMs, isError, idempotentReplay),
      },
    };
  }
  const methodMsg = `Method not found: ${msg.method}`;
  return {
    status: 200,
    body: {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: methodMsg,
        data: buildStandardizedError({
          error_code: 'PROTOCOL_METHOD_NOT_FOUND',
          domain: 'MCP_PROTOCOL',
          severity: 'ERROR',
          message: methodMsg,
          retryable: false,
          remediation: 'Use supported MCP JSON-RPC methods: initialize, server/discover, ping, tools/list, tools/call, resources/list, resources/templates/list, resources/read, prompts/list, prompts/get, completion/complete, logging/setLevel.',
          recovery_actions: [
            {
              action: 'FIX_INPUT_PARAMETERS',
              description: 'Retry using a supported MCP method name such as tools/list or tools/call.',
              automated: true,
              priority: 1,
            },
          ],
          context: { rpc_code: -32601, method: msg.method },
          request_id: ctx.requestId,
        }),
      },
    },
  };
}

export async function handleSingleRpcAsync(
  msg: RpcMessage,
  ctx: RpcContext = {
    requestId: crypto.randomUUID(),
  },
): Promise<{ status: number; body: Record<string, unknown> | null; newSessionId?: string }> {
  const safeCtx: RpcContext = ctx && typeof ctx.requestId === 'string' ? ctx : { requestId: crypto.randomUUID() };
  if (
    msg &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    (msg.jsonrpc === undefined || msg.jsonrpc === '2.0') &&
    msg.method === 'tools/call' &&
    msg.params &&
    typeof msg.params === 'object' &&
    !Array.isArray(msg.params)
  ) {
    const paramsObj = msg.params as Record<string, unknown>;
    const meta = (paramsObj._meta && typeof paramsObj._meta === 'object' && !Array.isArray(paramsObj._meta)
      ? paramsObj._meta
      : {}) as Record<string, unknown>;
    const rawMetaProto = meta['io.modelcontextprotocol/protocolVersion'];
    if (rawMetaProto !== undefined && (typeof rawMetaProto !== 'string' || !rawMetaProto.trim())) {
      return handleSingleRpc(msg, safeCtx);
    }
    const toolName = String(paramsObj.name ?? '');
    const found = getToolDef(toolName);
    if (found?.asyncHandler) {
      const id = msg.id ?? null;
      const rawArgs = paramsObj.arguments == null ? {} : paramsObj.arguments;
      const idempotencyKey =
        (typeof meta.idempotency_key === 'string' && meta.idempotency_key.trim()) ||
        safeCtx.idempotencyKeyHeader ||
        '';
      mcpTelemetry.recordRpcRequest();
      const t0 = process.hrtime.bigint();
      let output: Record<string, unknown>;
      let idempotentReplay = false;

      if (idempotencyKey && rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
        const cached = mcpIdempotency.get(toolName, idempotencyKey, rawArgs as Record<string, unknown>);
        if (cached.hit) {
          if (cached.conflict) {
            const baseErr = {
              success: false,
              status: 'IDEMPOTENCY_CONFLICT',
              error_code: 'IDEMPOTENCY_CONFLICT',
              error: `Idempotency-Key "${idempotencyKey}" was already used with different arguments for ${toolName}.`,
            };
            const classified = classifyToolError(baseErr, { tool: toolName, args: rawArgs as Record<string, unknown>, request_id: safeCtx.requestId });
            output = {
              ...baseErr,
              retryable: classified.retryable,
              remediation: classified.remediation,
              recovery_actions: classified.recovery_actions,
              error_detail: classified.error_detail,
            };
          } else {
            output = cached.response!;
            idempotentReplay = true;
          }
        } else {
          output = await executeMcpToolAsync(toolName, rawArgs as Record<string, unknown>, safeCtx.requestId);
          if (!isToolResultError(output)) {
            mcpIdempotency.set(toolName, idempotencyKey, rawArgs as Record<string, unknown>, output);
          }
        }
      } else {
        output = await executeMcpToolAsync(
          toolName,
          (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<string, unknown>,
          safeCtx.requestId,
        );
      }

      const durationMs = Math.round((Number(process.hrtime.bigint() - t0) / 1_000_000) * 1000) / 1000;
      const isError = isToolResultError(output);
      const errorCode = isError
        ? ((output.error_code as ReturnType<typeof classifyToolError>['error_code']) ?? classifyToolError(output).error_code)
        : undefined;
      mcpTelemetry.recordToolCall({
        timestamp: new Date().toISOString(),
        request_id: safeCtx.requestId,
        tool: toolName,
        duration_ms: durationMs,
        is_error: isError,
        error_code: errorCode,
        idempotent_replay: idempotentReplay,
      });

      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: finalizeToolCallEnvelope(toolName, output, safeCtx, durationMs, isError, idempotentReplay),
        },
      };
    }
  }
  return handleSingleRpc(msg, safeCtx);
}
