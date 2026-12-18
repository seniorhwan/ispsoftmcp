import { getQuickJS, type QuickJSWASMModule } from 'quickjs-emscripten';
import {
  compactPayload,
  compressDescription,
  compressSchema,
  estimateTokens,
  projectFields,
} from './tokenOptimizer.js';

export type ToolMode = 'gateway' | 'profile' | 'full';

export type ToolsetDomain =
  | 'core'
  | 'authoring'
  | 'simulation'
  | 'verification'
  | 'field_modbus'
  | 'safety_governance'
  | 'commissioning';

export const ALL_TOOLSET_DOMAINS: readonly ToolsetDomain[] = [
  'core',
  'authoring',
  'simulation',
  'verification',
  'field_modbus',
  'safety_governance',
  'commissioning',
];

export const GATEWAY_TOOL_NAMES = new Set<string>([
  'ispsoft_discover_tools',
  'ispsoft_invoke',
  'ispsoft_run_batch',
  'ispsoft_execute_code',
  'ispsoft_read_artifact',
]);

export interface CatalogToolSummary {
  name: string;
  description: string;
  category: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export function classifyToolDomain(tool: { name: string; category?: string }): ToolsetDomain {
  const n = tool.name.toLowerCase();
  if (
    n.includes('propose_live_change') ||
    n.includes('safety_status') ||
    n.includes('moc_dossier')
  ) {
    return 'safety_governance';
  }
  if (
    n.includes('modbus') ||
    n.includes('hwconfig') ||
    n.includes('data_exchange') ||
    n.includes('device_usage')
  ) {
    return 'field_modbus';
  }
  if (
    n.includes('commissioning') ||
    n.includes('project_pdf') ||
    n.includes('hmi_tags') ||
    n.includes('plcopen') ||
    n.includes('iec_st') ||
    n.includes('csv') ||
    n.includes('retain_ranges') ||
    n.includes('device_init') ||
    n.includes('lookup_reference')
  ) {
    return 'commissioning';
  }
  if (
    n.includes('formal_static_proof') ||
    n.includes('adversarial_fault_fuzzer') ||
    n.includes('autonomous_verify_loop') ||
    n.includes('static_check') ||
    n.includes('compile_and_check') ||
    n.includes('audit_project') ||
    n.includes('diff_projects') ||
    n.includes('cross_ref') ||
    n.includes('analyze_source')
  ) {
    return 'verification';
  }
  if (n.startsWith('ispsoft_sim_')) {
    return 'simulation';
  }
  if (
    n.includes('compile_machine_spec') ||
    n.includes('standard_fb_library') ||
    n.includes('pou') ||
    n.includes('rung') ||
    n.includes('var') ||
    n.includes('task') ||
    n.includes('dut') ||
    n.includes('bundle') ||
    n.includes('transaction') ||
    n.includes('mpu') ||
    n.includes('il') ||
    n.includes('comment') ||
    n.includes('refactor') ||
    n.includes('migrate') ||
    n.includes('create_project') ||
    n.includes('convert_')
  ) {
    return 'authoring';
  }
  return 'core';
}

function tokenizeText(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

export function discoverTools(
  allTools: CatalogToolSummary[],
  opts: {
    query?: string;
    domain?: string;
    read_only?: boolean;
    hydrate?: string[];
    limit?: number;
    cursor?: string;
  },
): Record<string, unknown> {
  const underlying = allTools.filter((t) => !GATEWAY_TOOL_NAMES.has(t.name));
  const domainFilter = typeof opts.domain === 'string' && opts.domain.trim() ? opts.domain.trim().toLowerCase() : '';
  const queryText = typeof opts.query === 'string' ? opts.query.trim() : '';
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.max(1, Math.min(30, Math.floor(opts.limit)))
      : 12;
  let offset = 0;
  if (typeof opts.cursor === 'string' && opts.cursor.trim()) {
    const parsed = Number.parseInt(opts.cursor.replace(/^off_/, ''), 10);
    if (Number.isInteger(parsed) && parsed >= 0) offset = parsed;
  }

  // Hydrate full (compressed) schemas only for explicitly requested tools (max 10)
  const hydrateNames = Array.isArray(opts.hydrate)
    ? opts.hydrate
        .map((s) => String(s ?? '').trim())
        .filter(Boolean)
        .slice(0, 10)
    : [];
  const hydratedSchemas: Array<{
    name: string;
    domain: ToolsetDomain;
    description: string;
    inputSchema: Record<string, unknown>;
    read_only: boolean;
  }> = [];
  const notFoundHydrate: string[] = [];
  if (hydrateNames.length > 0) {
    const byName = new Map(allTools.map((t) => [t.name, t]));
    for (const hName of hydrateNames) {
      const match = byName.get(hName);
      if (match) {
        hydratedSchemas.push({
          name: match.name,
          domain: classifyToolDomain(match),
          description: compressDescription(match.description, 120),
          inputSchema: compressSchema(match.inputSchema),
          read_only: Boolean(match.annotations?.readOnlyHint),
        });
      } else {
        notFoundHydrate.push(hName);
      }
    }
  }

  // Domain counts summary
  const domainCounts: Record<ToolsetDomain, number> = {
    core: 0,
    authoring: 0,
    simulation: 0,
    verification: 0,
    field_modbus: 0,
    commissioning: 0,
    safety_governance: 0,
  };
  for (const t of underlying) {
    domainCounts[classifyToolDomain(t)] += 1;
  }

  // If caller ONLY wanted to hydrate specific tools without searching, return ultra-compact hydration payload
  if (hydrateNames.length > 0 && !queryText && !domainFilter && opts.read_only === undefined) {
    return {
      success: true,
      hydrated: hydratedSchemas,
      ...(notFoundHydrate.length > 0 ? { not_found: notFoundHydrate } : {}),
    };
  }

  let filtered = underlying.filter((t) => {
    const dom = classifyToolDomain(t);
    if (domainFilter && dom !== domainFilter) return false;
    if (typeof opts.read_only === 'boolean' && Boolean(t.annotations?.readOnlyHint) !== opts.read_only) {
      return false;
    }
    return true;
  });

  const qTerms = tokenizeText(queryText);
  let ranked: Array<{ tool: CatalogToolSummary; domain: ToolsetDomain; score: number }>;

  if (qTerms.length === 0) {
    ranked = filtered.map((tool) => ({
      tool,
      domain: classifyToolDomain(tool),
      score: 1,
    }));
  } else {
    // Lightweight BM25-like IDF + exact name/param weighting
    const docTokens = filtered.map((tool) => {
      const dom = classifyToolDomain(tool);
      const propNames =
        tool.inputSchema &&
        typeof tool.inputSchema.properties === 'object' &&
        tool.inputSchema.properties !== null
          ? Object.keys(tool.inputSchema.properties as Record<string, unknown>)
          : [];
      const nameToks = tokenizeText(tool.name.replace(/^ispsoft_/, ''));
      const descToks = tokenizeText(`${tool.description} ${tool.category} ${dom} ${propNames.join(' ')}`);
      return { tool, dom, nameToks, descToks, allSet: new Set([...nameToks, ...descToks]) };
    });

    const N = Math.max(1, docTokens.length);
    const df = new Map<string, number>();
    for (const term of qTerms) {
      let c = 0;
      for (const d of docTokens) {
        for (const tok of d.allSet) {
          if (tok === term || tok.startsWith(term) || term.startsWith(tok)) {
            c += 1;
            break;
          }
        }
      }
      df.set(term, c);
    }

    ranked = docTokens
      .map((d) => {
        let score = 0;
        const lowerName = d.tool.name.toLowerCase();
        if (lowerName === queryText.toLowerCase()) score += 50;
        else if (lowerName.includes(queryText.toLowerCase())) score += 15;

        for (const term of qTerms) {
          const idf = Math.log((N + 1) / ((df.get(term) ?? 0) + 1)) + 1;
          let tfName = 0;
          let tfDesc = 0;
          for (const nt of d.nameToks) {
            if (nt === term) tfName += 3.5;
            else if (nt.includes(term)) tfName += 1.8;
          }
          for (const dt of d.descToks) {
            if (dt === term) tfDesc += 1.2;
            else if (dt.startsWith(term)) tfDesc += 0.7;
          }
          score += idf * (tfName + tfDesc);
        }
        return { tool: d.tool, domain: d.dom, score };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
  }

  const totalMatches = ranked.length;
  const slice = ranked.slice(offset, offset + limit);
  const hasMore = offset + slice.length < totalMatches;

  return {
    success: true,
    total_underlying_tools: underlying.length,
    total_matches: totalMatches,
    returned: slice.length,
    ...(hasMore ? { next_cursor: `off_${offset + slice.length}` } : {}),
    ...(!queryText && !domainFilter ? { domains: domainCounts } : {}),
    tools: slice.map(({ tool, domain }) => ({
      name: tool.name,
      domain,
      ro: Boolean(tool.annotations?.readOnlyHint),
      desc: compressDescription(tool.description, 100),
      req: Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : [],
    })),
    ...(hydratedSchemas.length > 0 ? { hydrated: hydratedSchemas } : {}),
    ...(notFoundHydrate.length > 0 ? { not_found: notFoundHydrate } : {}),
  };
}

// ===========================================================================
// Declarative Multi-Step Batch Pipeline Runner (Zero N+1 LLM Round-Trips)
// ===========================================================================

export interface BatchStepSpec {
  id?: string;
  tool: string;
  args?: Record<string, unknown>;
  when?: {
    ref: string;
    equals?: unknown;
    not_equals?: unknown;
    exists?: boolean;
  };
  continue_on_error?: boolean;
  fields?: string[];
}

export type ToolInvokerFn = (
  toolName: string,
  args: Record<string, unknown>,
  requestId?: string,
) => Promise<Record<string, unknown>>;

function resolveRefPath(
  expr: string,
  stepResultsByIndex: Record<string, unknown>[],
  stepResultsById: Map<string, Record<string, unknown>>,
): unknown {
  const mIdx = /^\$step\[(\d+)\](?:\.(.*))?$/.exec(expr);
  let root: unknown;
  let rest = '';
  if (mIdx) {
    const idx = Number(mIdx[1]);
    root = stepResultsByIndex[idx];
    rest = mIdx[2] ?? '';
  } else {
    const mId = /^\$steps\.([A-Za-z0-9_-]+)(?:\.(.*))?$/.exec(expr);
    if (!mId) return undefined;
    root = stepResultsById.get(mId[1]);
    rest = mId[2] ?? '';
  }
  if (!rest) return root;

  const tokens: string[] = [];
  const re = /([^.[\]]+)|\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    tokens.push(m[1] ?? m[2]);
  }
  let cur: unknown = root;
  for (const tok of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (tok === '__proto__' || tok === 'constructor' || tok === 'prototype') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(tok);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[tok];
    } else {
      return undefined;
    }
  }
  return cur;
}

function interpolateValue(
  value: unknown,
  byIndex: Record<string, unknown>[],
  byId: Map<string, Record<string, unknown>>,
  depth = 0,
): unknown {
  if (depth > 16 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (/^\$(?:step\[\d+\]|steps\.[A-Za-z0-9_-]+)(?:\.[^ ]+)?$/.test(value.trim())) {
      const resolved = resolveRefPath(value.trim(), byIndex, byId);
      return resolved !== undefined ? resolved : value;
    }
    if (value.includes('{{$step')) {
      return value.replace(/\{\{(\$(?:step\[\d+\]|steps\.[A-Za-z0-9_-]+)(?:\.[^}]+)?)\}\}/g, (_all, ref) => {
        const v = resolveRefPath(String(ref).trim(), byIndex, byId);
        return v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
      });
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateValue(item, byIndex, byId, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = interpolateValue(v, byIndex, byId, depth + 1);
    }
    return out;
  }
  return value;
}

const DISALLOWED_NESTED_TOOLS = new Set(['ispsoft_run_batch', 'ispsoft_execute_code']);

export async function runBatchPipeline(
  opts: {
    steps: BatchStepSpec[];
    stop_on_error?: boolean;
    return_mode?: 'last' | 'summary' | 'all';
    final_fields?: string[];
  },
  invokeTool: ToolInvokerFn,
  isToolErr: (output: Record<string, unknown>) => boolean,
  requestId?: string,
): Promise<{ result: Record<string, unknown>; executedSteps: number }> {
  const steps = Array.isArray(opts.steps) ? opts.steps : [];
  if (steps.length === 0 || steps.length > 25) {
    return {
      executedSteps: 0,
      result: {
        success: false,
        error_code: 'VALIDATION_ERROR',
        error: 'steps must contain between 1 and 25 pipeline step definitions',
      },
    };
  }

  const stopOnError = opts.stop_on_error !== false;
  const returnMode = opts.return_mode ?? 'summary';
  const resultsByIndex: Record<string, unknown>[] = [];
  const resultsById = new Map<string, Record<string, unknown>>();
  const stepSummaries: Array<Record<string, unknown>> = [];

  let executedSteps = 0;
  let failedStepIndex: number | null = null;
  let lastResult: Record<string, unknown> | null = null;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stepId = step.id?.trim() || `step_${i}`;

    if (DISALLOWED_NESTED_TOOLS.has(step.tool)) {
      const errOut = {
        success: false,
        error_code: 'VALIDATION_ERROR',
        error: `Nested recursive call to '${step.tool}' is forbidden inside ispsoft_run_batch`,
      };
      resultsByIndex.push(errOut);
      resultsById.set(stepId, errOut);
      stepSummaries.push({ index: i, id: stepId, tool: step.tool, ok: false, error: errOut.error });
      failedStepIndex = i;
      lastResult = errOut;
      break;
    }

    if (step.when && typeof step.when.ref === 'string') {
      const refVal = resolveRefPath(step.when.ref.trim(), resultsByIndex, resultsById);
      let shouldRun = true;
      if (step.when.exists === true && (refVal === undefined || refVal === null)) shouldRun = false;
      if (step.when.exists === false && refVal !== undefined && refVal !== null) shouldRun = false;
      if ('equals' in step.when && refVal !== step.when.equals) shouldRun = false;
      if ('not_equals' in step.when && refVal === step.when.not_equals) shouldRun = false;
      if (!shouldRun) {
        const skipped = { skipped: true, reason: 'when_condition_false' };
        resultsByIndex.push(skipped);
        resultsById.set(stepId, skipped);
        stepSummaries.push({ index: i, id: stepId, tool: step.tool, skipped: true });
        continue;
      }
    }

    const interpolatedArgs = interpolateValue(step.args ?? {}, resultsByIndex, resultsById) as Record<string, unknown>;
    const rawOut = await invokeTool(step.tool, interpolatedArgs, requestId);
    executedSteps += 1;
    const isErr = isToolErr(rawOut);

    resultsByIndex.push(rawOut);
    resultsById.set(stepId, rawOut);
    lastResult = rawOut;

    const projectedStep =
      Array.isArray(step.fields) && step.fields.length > 0
        ? projectFields(rawOut, step.fields)
        : (compactPayload(rawOut) as Record<string, unknown>);

    if (returnMode === 'all') {
      stepSummaries.push({ index: i, id: stepId, tool: step.tool, ok: !isErr, result: projectedStep });
    } else {
      const brief: Record<string, unknown> = {
        index: i,
        id: stepId,
        tool: step.tool,
        ok: !isErr,
      };
      if (Array.isArray(step.fields) && step.fields.length > 0) {
        brief.data = projectedStep;
      } else if (isErr) {
        brief.error_code = rawOut.error_code;
        brief.error = rawOut.error;
      } else {
        // Keep a few helpful top-level identifiers without dumping full intermediate JSON
        for (const k of ['status', 'verdict', 'session_id', 'project_path', 'ready_for_field_commissioning', 'content_hash']) {
          if (rawOut[k] !== undefined) brief[k] = rawOut[k];
        }
      }
      stepSummaries.push(brief);
    }

    if (isErr && stopOnError && !step.continue_on_error) {
      failedStepIndex = i;
      break;
    }
  }

  let finalOut: unknown = lastResult ? compactPayload(lastResult) : null;
  if (finalOut && typeof finalOut === 'object' && !Array.isArray(finalOut) && Array.isArray(opts.final_fields) && opts.final_fields.length > 0) {
    finalOut = projectFields(finalOut as Record<string, unknown>, opts.final_fields);
  }

  return {
    executedSteps,
    result: {
      success: failedStepIndex === null,
      steps_total: steps.length,
      steps_executed: executedSteps,
      roundtrips_avoided: Math.max(0, executedSteps - 1),
      ...(failedStepIndex !== null ? { failed_step_index: failedStepIndex } : {}),
      ...(returnMode !== 'last' ? { steps: stepSummaries } : {}),
      last_result: finalOut,
    },
  };
}

// ===========================================================================
// Frontier Code Mode Executor (QuickJS WebAssembly Sandbox — Zero Node Access)
// ===========================================================================

let cachedQuickJsModulePromise: Promise<QuickJSWASMModule> | null = null;

async function getQuickJsModule(): Promise<QuickJSWASMModule> {
  if (!cachedQuickJsModulePromise) {
    cachedQuickJsModulePromise = getQuickJS();
  }
  return cachedQuickJsModulePromise;
}

export async function executeCodeMode(
  opts: {
    code: string;
    timeout_ms?: number;
    max_tool_calls?: number;
    fields?: string[];
  },
  invokeTool: ToolInvokerFn,
  discoverFn: (query?: string, domain?: string) => Record<string, unknown>,
  requestId?: string,
): Promise<{ result: Record<string, unknown>; toolCallsMade: number }> {
  const code = String(opts.code ?? '').trim();
  if (!code) {
    return {
      toolCallsMade: 0,
      result: { success: false, error_code: 'VALIDATION_ERROR', error: 'code must be a non-empty JavaScript body' },
    };
  }
  if (code.length > 24_000) {
    return {
      toolCallsMade: 0,
      result: { success: false, error_code: 'VALIDATION_ERROR', error: 'code exceeds maximum length of 24,000 characters' },
    };
  }

  const timeoutMs =
    typeof opts.timeout_ms === 'number' && Number.isFinite(opts.timeout_ms)
      ? Math.max(250, Math.min(15_000, Math.round(opts.timeout_ms)))
      : 5_000;
  const maxToolCalls =
    typeof opts.max_tool_calls === 'number' && Number.isFinite(opts.max_tool_calls)
      ? Math.max(1, Math.min(40, Math.round(opts.max_tool_calls)))
      : 25;

  const qjs = await getQuickJsModule();
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(32 * 1024 * 1024); // 32 MB isolated WASM heap
  runtime.setMaxStackSize(512 * 1024); // 512 KB stack

  const deadline = Date.now() + timeoutMs;
  let timedOut = false;
  let disposed = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() > deadline) {
      timedOut = true;
      return true;
    }
    return false;
  });

  const vm = runtime.newContext();
  const logs: string[] = [];
  let logBytes = 0;
  let toolCallsMade = 0;
  const pendingHostCalls = new Set<Promise<void>>();
  const createdDeferreds: Array<ReturnType<typeof vm.newPromise>> = [];

  const pumpJobs = (): void => {
    if (disposed) return;
    while (!disposed && runtime.hasPendingJob()) {
      const jobRes = runtime.executePendingJobs();
      if (jobRes.error) {
        jobRes.error.dispose();
        break;
      }
      if (Date.now() > deadline) {
        timedOut = true;
        break;
      }
    }
  };

  try {
    // 1. Bounded console.log bridge (no stdout pollution, max 2KB logs)
    const logFn = vm.newFunction('__host_log', (msgHandle) => {
      const msg = vm.getString(msgHandle);
      if (logs.length < 20 && logBytes < 2048) {
        const clipped = msg.length > 200 ? `${msg.slice(0, 197)}...` : msg;
        logs.push(clipped);
        logBytes += clipped.length;
      }
    });
    vm.setProp(vm.global, '__host_log', logFn);
    logFn.dispose();

    // 2. Strict JSON-serialized async tool call bridge using vm.newPromise() (zero Asyncify, zero host object sharing)
    const callToolFn = vm.newFunction('__host_plc_call', (toolHandle, argsJsonHandle) => {
      const toolName = vm.getString(toolHandle);
      const argsJson = vm.getString(argsJsonHandle);
      const deferred = vm.newPromise();
      createdDeferreds.push(deferred);

      const resolveWithJson = (payload: Record<string, unknown>) => {
        if (disposed) return;
        const h = vm.newString(JSON.stringify(payload));
        deferred.resolve(h);
        h.dispose();
        pumpJobs();
      };

      if (toolName === 'ispsoft_execute_code') {
        const p = Promise.resolve().then(() => {
          resolveWithJson({
            success: false,
            error_code: 'SECURITY_BLOCKED',
            error: 'Recursive ispsoft_execute_code calls are forbidden inside the sandbox.',
          });
        });
        pendingHostCalls.add(p);
        p.finally(() => pendingHostCalls.delete(p));
        return deferred.handle;
      }

      if (toolCallsMade >= maxToolCalls) {
        const p = Promise.resolve().then(() => {
          resolveWithJson({
            success: false,
            error_code: 'RESOURCE_LIMIT',
            error: `Code Mode exceeded maximum tool calls per script (${maxToolCalls}).`,
          });
        });
        pendingHostCalls.add(p);
        p.finally(() => pendingHostCalls.delete(p));
        return deferred.handle;
      }

      if (Date.now() > deadline) {
        timedOut = true;
        const p = Promise.resolve().then(() => {
          resolveWithJson({
            success: false,
            error_code: 'RESOURCE_LIMIT',
            error: `Code Mode script exceeded timeout (${timeoutMs}ms).`,
          });
        });
        pendingHostCalls.add(p);
        p.finally(() => pendingHostCalls.delete(p));
        return deferred.handle;
      }

      let parsedArgs: Record<string, unknown> = {};
      if (argsJson && argsJson.trim()) {
        try {
          const v = JSON.parse(argsJson);
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            parsedArgs = v as Record<string, unknown>;
          }
        } catch {
          const p = Promise.resolve().then(() => {
            resolveWithJson({
              success: false,
              error_code: 'VALIDATION_ERROR',
              error: `Invalid JSON arguments passed to plc.call('${toolName}')`,
            });
          });
          pendingHostCalls.add(p);
          p.finally(() => pendingHostCalls.delete(p));
          return deferred.handle;
        }
      }

      toolCallsMade += 1;
      const hostOp = (async () => {
        try {
          const out = await invokeTool(toolName, parsedArgs, requestId);
          resolveWithJson(out);
        } catch (err) {
          resolveWithJson({
            success: false,
            error_code: 'INTERNAL_ERROR',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      pendingHostCalls.add(hostOp);
      hostOp.finally(() => pendingHostCalls.delete(hostOp));
      return deferred.handle;
    });
    vm.setProp(vm.global, '__host_plc_call', callToolFn);
    callToolFn.dispose();

    // 3. Synchronous catalog discovery bridge
    const searchFn = vm.newFunction('__host_plc_search', (queryHandle, domainHandle) => {
      const q = vm.typeof(queryHandle) === 'string' ? vm.getString(queryHandle) : '';
      const d = vm.typeof(domainHandle) === 'string' ? vm.getString(domainHandle) : '';
      return vm.newString(JSON.stringify(discoverFn(q, d)));
    });
    vm.setProp(vm.global, '__host_plc_search', searchFn);
    searchFn.dispose();

    // 4. Bootstrap clean `plc` and `console` API inside isolated QuickJS context
    const bootstrapRes = vm.evalCode(`
      const console = Object.freeze({
        log: (...args) => __host_log(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')),
        warn: (...args) => __host_log('[warn] ' + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')),
        error: (...args) => __host_log('[error] ' + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')),
      });
      const plc = Object.freeze({
        call: async (toolName, args) => {
          const raw = await __host_plc_call(String(toolName || ''), JSON.stringify(args || {}));
          return JSON.parse(raw);
        },
        search: (query, domain) => {
          const raw = __host_plc_search(query ? String(query) : '', domain ? String(domain) : '');
          return JSON.parse(raw);
        },
      });
      globalThis.console = console;
      globalThis.plc = plc;
    `);
    if (bootstrapRes.error) {
      const errDump = vm.dump(bootstrapRes.error);
      bootstrapRes.error.dispose();
      return {
        toolCallsMade,
        result: { success: false, error_code: 'INTERNAL_ERROR', error: `Sandbox bootstrap failed: ${String(errDump)}` },
      };
    }
    bootstrapRes.value.dispose();

    // 5. Execute user script inside an async IIFE and serialize return value inside QuickJS
    const wrappedScript = `
      (async () => {
        const __userResult = await (async () => {
          ${code}
        })();
        return JSON.stringify(__userResult === undefined ? null : __userResult);
      })()
    `;

    const evalRes = vm.evalCode(wrappedScript, 'codemode.js');
    if (evalRes.error) {
      const errObj = vm.dump(evalRes.error);
      evalRes.error.dispose();
      const errText =
        typeof errObj === 'object' && errObj !== null && 'message' in errObj
          ? String((errObj as Record<string, unknown>).message)
          : String(errObj);
      return {
        toolCallsMade,
        result: {
          success: false,
          error_code: timedOut ? 'RESOURCE_LIMIT' : 'VALIDATION_ERROR',
          error: timedOut ? `Code Mode script interrupted after ${timeoutMs}ms timeout` : `Sandbox execution error: ${errText}`,
          tool_calls_made: toolCallsMade,
          ...(logs.length > 0 ? { logs } : {}),
        },
      };
    }

    const promiseHandle = evalRes.value;
    if (timedOut) {
      promiseHandle.dispose();
      return {
        toolCallsMade,
        result: {
          success: false,
          error_code: 'RESOURCE_LIMIT',
          error: `Code Mode script interrupted after ${timeoutMs}ms timeout`,
          tool_calls_made: toolCallsMade,
          ...(logs.length > 0 ? { logs } : {}),
        },
      };
    }

    let settled = false;
    let resolvedState: Awaited<ReturnType<typeof vm.resolvePromise>> | null = null;
    const resolvedPromise = vm.resolvePromise(promiseHandle).then((st) => {
      settled = true;
      resolvedState = st;
      return st;
    });
    promiseHandle.dispose();

    // Pump microtasks & wait for host tool calls until the top-level promise settles or deadline expires
    while (!settled) {
      pumpJobs();
      if (settled) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      if (pendingHostCalls.size > 0) {
        await Promise.race([
          resolvedPromise,
          ...pendingHostCalls,
          new Promise<void>((r) => setTimeout(r, Math.min(remaining, 25))),
        ]);
      } else {
        await Promise.race([
          resolvedPromise,
          new Promise<void>((r) => setTimeout(r, Math.min(remaining, 15))),
        ]);
      }
    }

    if (timedOut && !settled) {
      return {
        toolCallsMade,
        result: {
          success: false,
          error_code: 'RESOURCE_LIMIT',
          error: `Code Mode script timed out after ${timeoutMs}ms`,
          tool_calls_made: toolCallsMade,
          ...(logs.length > 0 ? { logs } : {}),
        },
      };
    }

    if (!resolvedState) {
      resolvedState = await resolvedPromise;
    }

    if (resolvedState.error) {
      const errObj = vm.dump(resolvedState.error);
      resolvedState.error.dispose();
      const errText =
        typeof errObj === 'object' && errObj !== null && 'message' in errObj
          ? String((errObj as Record<string, unknown>).message)
          : String(errObj);
      return {
        toolCallsMade,
        result: {
          success: false,
          error_code: timedOut ? 'RESOURCE_LIMIT' : 'VALIDATION_ERROR',
          error: timedOut ? `Code Mode script interrupted after ${timeoutMs}ms timeout` : `Sandbox runtime error: ${errText}`,
          tool_calls_made: toolCallsMade,
          ...(logs.length > 0 ? { logs } : {}),
        },
      };
    }

    const jsonStr = vm.typeof(resolvedState.value) === 'string' ? vm.getString(resolvedState.value) : 'null';
    resolvedState.value.dispose();

    let parsedResult: unknown = null;
    try {
      parsedResult = JSON.parse(jsonStr);
    } catch {
      parsedResult = jsonStr;
    }

    if (
      parsedResult &&
      typeof parsedResult === 'object' &&
      !Array.isArray(parsedResult) &&
      Array.isArray(opts.fields) &&
      opts.fields.length > 0
    ) {
      parsedResult = projectFields(parsedResult as Record<string, unknown>, opts.fields);
    }

    return {
      toolCallsMade,
      result: {
        success: true,
        sandbox: 'quickjs-wasm',
        tool_calls_made: toolCallsMade,
        roundtrips_avoided: Math.max(0, toolCallsMade - 1),
        result: parsedResult,
        ...(logs.length > 0 ? { logs } : {}),
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      toolCallsMade,
      result: {
        success: false,
        error_code: timedOut ? 'RESOURCE_LIMIT' : 'INTERNAL_ERROR',
        error: timedOut ? `Code Mode script timed out after ${timeoutMs}ms` : msg,
        tool_calls_made: toolCallsMade,
        ...(logs.length > 0 ? { logs } : {}),
      },
    };
  } finally {
    disposed = true;
    for (const d of createdDeferreds) {
      try {
        d.dispose();
      } catch {
        // already disposed
      }
    }
    try {
      vm.dispose();
    } catch {
      // ignore dispose race
    }
    try {
      runtime.dispose();
    } catch {
      // ignore dispose race
    }
  }
}

export function estimateToolListTokens(tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; annotations?: unknown }>): number {
  return estimateTokens({ tools });
}
