import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { app } from '../../server.js';
import { handleSingleRpc, handleSingleRpcAsync } from './mcpServer.js';
import { executeMcpTool, executeMcpToolAsync, getFullCatalogBaselineTokens } from './tools.js';
import { estimateTokens, projectFields } from './tokenOptimizer.js';
import { resetWorkspaceMemoryCacheForTests, seedDefaultWorkspace } from './workspace.js';

const prevWorkDir = process.env.ISPSOFT_WORK_DIR;
const tokenOptWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-tokenopt-ws-'));

test.before(() => {
  process.env.ISPSOFT_WORK_DIR = tokenOptWorkDir;
  resetWorkspaceMemoryCacheForTests();
  seedDefaultWorkspace();
});

test.after(() => {
  resetWorkspaceMemoryCacheForTests();
  if (prevWorkDir === undefined) delete process.env.ISPSOFT_WORK_DIR;
  else process.env.ISPSOFT_WORK_DIR = prevWorkDir;
  fs.rmSync(tokenOptWorkDir, { recursive: true, force: true });
});

function startTestServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('Progressive 5-tool gateway cuts upfront schema tokens by >92% while supporting profile and full modes', () => {
  const gwRes = handleSingleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const gwTools = ((gwRes.body as Record<string, unknown>).result as { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }).tools;
  assert.equal(gwTools.length, 5);
  assert.deepEqual(
    gwTools.map((t) => t.name).sort(),
    [
      'ispsoft_discover_tools',
      'ispsoft_execute_code',
      'ispsoft_invoke',
      'ispsoft_read_artifact',
      'ispsoft_run_batch',
    ],
  );

  const gwTokens = estimateTokens({ tools: gwTools });
  const baselineTokens = getFullCatalogBaselineTokens();
  const savingsPct = ((baselineTokens - gwTokens) / baselineTokens) * 100;
  assert.ok(gwTokens < 1600, `Gateway schema tokens (${gwTokens}) should stay under 1600`);
  assert.ok(savingsPct >= 92, `Expected >= 92% upfront schema token savings, got ${savingsPct.toFixed(1)}%`);

  // Profile mode: 5 gateway + verification domain tools
  const profRes = handleSingleRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: { mode: 'profile', toolsets: ['verification'] },
  });
  const profTools = ((profRes.body as Record<string, unknown>).result as { tools: Array<{ name: string }> }).tools;
  assert.ok(profTools.length > 5 && profTools.length < 25, `Expected compact verification profile, got ${profTools.length}`);
  assert.ok(profTools.some((t) => t.name === 'ispsoft_autonomous_verify_loop'));

  // Full mode: all 102 tools with compressed schemas strictly smaller than uncompressed baseline
  const fullRes = handleSingleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: { mode: 'full' } });
  const fullTools = ((fullRes.body as Record<string, unknown>).result as { tools: Array<{ name: string }> }).tools;
  assert.equal(fullTools.length, 102);
  const compressedFullTokens = estimateTokens({ tools: fullTools });
  assert.ok(compressedFullTokens < baselineTokens, `Compressed full catalog (${compressedFullTokens}) should be smaller than raw baseline (${baselineTokens})`);

  // Direct tools/call on underlying tools works seamlessly even in default gateway mode
  const directCall = handleSingleRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'ispsoft_doctor', arguments: {} },
  });
  const directRes = (directCall.body as Record<string, unknown>).result as {
    content: Array<{ text: string }>;
    structuredContent?: unknown;
    _meta: { tokens_est: number };
  };
  assert.equal(directRes.structuredContent, undefined, 'structuredContent should be omitted by default to prevent 2x duplication');
  assert.ok(!directRes.content[0].text.includes('\n  '), 'tools/call response must be minified JSON');
  assert.ok(directRes._meta.tokens_est > 0);
  const parsedDoctor = JSON.parse(directRes.content[0].text) as { success?: boolean; health?: string };
  assert.equal(parsedDoctor.success, true);
});

test('BM25 tool discovery, on-demand schema hydration, field projection, and pagination work accurately', async () => {
  const search = executeMcpTool('ispsoft_discover_tools', {
    query: 'modbus tcp live write',
    limit: 5,
  }) as { success: boolean; tools: Array<{ name: string; domain: string; desc: string }> };
  assert.equal(search.success, true);
  assert.ok(search.tools.length >= 1 && search.tools.length <= 5);
  assert.ok(search.tools.some((t) => t.name === 'ispsoft_modbus_tcp_client'));

  // Hydrate only 1 requested schema on demand
  const hydrated = executeMcpTool('ispsoft_discover_tools', {
    hydrate: ['ispsoft_compile_machine_spec'],
  }) as { success: boolean; hydrated: Array<{ name: string; inputSchema: Record<string, unknown> }> };
  assert.equal(hydrated.success, true);
  assert.equal(hydrated.hydrated.length, 1);
  assert.equal(hydrated.hydrated[0].name, 'ispsoft_compile_machine_spec');
  assert.ok(hydrated.hydrated[0].inputSchema.properties);

  // Nested dot-path + array wildcard projection
  const projected = projectFields(
    {
      verdict: 'FAIL',
      huge_blob: 'x'.repeat(1000),
      defects: [
        { rule: 'DOUBLE_COIL', severity: 'CRITICAL', extra: 'ignore' },
        { rule: 'OCTAL_ERR', severity: 'HIGH', extra: 'ignore' },
      ],
    },
    ['verdict', 'defects[].rule', 'defects[].severity'],
  );
  assert.deepEqual(projected, {
    verdict: 'FAIL',
    defects: [
      { rule: 'DOUBLE_COIL', severity: 'CRITICAL' },
      { rule: 'OCTAL_ERR', severity: 'HIGH' },
    ],
  });

  // ispsoft_invoke with projection & pagination
  const invoked = (await executeMcpToolAsync('ispsoft_invoke', {
    tool: 'ispsoft_list_supported_plc_types',
    args: {},
    fields: ['model_aliases'],
  })) as Record<string, unknown>;
  assert.ok(invoked.model_aliases !== undefined);
  assert.equal(invoked.profiles, undefined);
});

test('Soft response token cap spills oversized payloads to workspace artifact store and ispsoft_read_artifact paginates safely', async () => {
  const rpc = await handleSingleRpcAsync(
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'ispsoft_lookup_reference',
        arguments: { topic: 'instructions', limit: 150 },
      },
    },
    { requestId: 'spill-test', maxResponseTokens: 250 },
  );

  const result = (rpc.body as Record<string, unknown>).result as {
    content: Array<{ text: string }>;
    _meta: { spilled?: boolean; artifact_id?: string; raw_tokens_est?: number; tokens_est: number };
  };
  assert.equal(result._meta.spilled, true);
  assert.match(String(result._meta.artifact_id), /^art_[a-f0-9]{16}$/);
  assert.ok((result._meta.raw_tokens_est ?? 0) > result._meta.tokens_est);

  const envelope = JSON.parse(result.content[0].text) as { _spilled: boolean; artifact_id: string };
  assert.equal(envelope._spilled, true);

  // Read slice from spilled artifact
  const slice = executeMcpTool('ispsoft_read_artifact', {
    artifact_id: envelope.artifact_id,
    json_path: 'instructions',
    offset: 0,
    limit: 3,
    fields: ['mnemonic', 'category'],
  }) as { success: boolean; returned: number; has_more: boolean; items: Array<Record<string, unknown>> };
  assert.equal(slice.success, true);
  assert.equal(slice.returned, 3);
  assert.equal(slice.has_more, true);

  // Path traversal in artifact_id must be strictly rejected
  const badId = executeMcpTool('ispsoft_read_artifact', {
    artifact_id: '../../../etc/passwd',
  }) as { success: boolean; error_code: string };
  assert.equal(badId.success, false);
});

test('Declarative batch pipeline chains steps with $step refs, conditional when guards, and blocks recursion', async () => {
  const batchOut = (await executeMcpToolAsync('ispsoft_run_batch', {
    steps: [
      {
        id: 'inspect',
        tool: 'ispsoft_inspect_project',
        args: { project_path: '/workspace/sample_es2.isp' },
      },
      {
        id: 'sim_start',
        tool: 'ispsoft_sim_start',
        args: { project_path: '$steps.inspect.path' },
      },
      {
        id: 'skipped_step',
        tool: 'ispsoft_doctor',
        when: { ref: '$steps.sim_start.success', equals: false },
      },
      {
        id: 'sim_close',
        tool: 'ispsoft_sim_control',
        args: { session_id: '$step[1].session_id', command: 'CLOSE' },
      },
    ],
    return_mode: 'summary',
  })) as {
    success: boolean;
    steps_executed: number;
    roundtrips_avoided: number;
    steps: Array<{ id: string; skipped?: boolean; ok?: boolean }>;
  };

  assert.equal(batchOut.success, true);
  assert.equal(batchOut.steps_executed, 3);
  assert.equal(batchOut.roundtrips_avoided, 2);
  assert.equal(batchOut.steps.find((s) => s.id === 'skipped_step')?.skipped, true);

  // Recursion must be blocked
  const recursive = (await executeMcpToolAsync('ispsoft_run_batch', {
    steps: [{ tool: 'ispsoft_run_batch', args: { steps: [] } }],
  })) as { success: boolean };
  assert.equal(recursive.success, false);
});

test('QuickJS WebAssembly Code Mode executes multi-step PLC logic and blocks host escapes & infinite loops', async () => {
  // 1. Multi-step PLC workflow inside isolated QuickJS-WASM
  const codeRun = (await executeMcpToolAsync('ispsoft_execute_code', {
    code: `
      const found = plc.search('standard_fb');
      const libs = await plc.call('ispsoft_standard_fb_library', { action: 'list' });
      const doctor = await plc.call('ispsoft_doctor', {});
      console.log('checked', libs.count);
      return {
        discovered_count: found.returned,
        fb_names: (libs.function_blocks || []).map(f => f.id),
        server_ok: Boolean(doctor.success)
      };
    `,
  })) as {
    success: boolean;
    sandbox: string;
    tool_calls_made: number;
    roundtrips_avoided: number;
    result: { discovered_count: number; fb_names: string[]; server_ok: boolean };
    logs?: string[];
  };

  assert.equal(codeRun.success, true);
  assert.equal(codeRun.sandbox, 'quickjs-wasm');
  assert.equal(codeRun.tool_calls_made, 2);
  assert.equal(codeRun.roundtrips_avoided, 1);
  assert.ok(codeRun.result.fb_names.includes('FB_Motor_DOL'));
  assert.equal(codeRun.result.server_ok, true);
  assert.ok((codeRun.logs ?? []).some((l) => l.includes('checked')));

  // 2. Host sandbox escape attempt must have ZERO access to Node process / require / fs
  const escapeAttempt = (await executeMcpToolAsync('ispsoft_execute_code', {
    code: `
      let leakedProcess = false;
      try {
        const g = this.constructor.constructor('return typeof process !== "undefined" && process.env')();
        leakedProcess = Boolean(g);
      } catch (e) {
        leakedProcess = false;
      }
      return {
        hasProcess: typeof process !== 'undefined',
        hasRequire: typeof require !== 'undefined',
        leakedProcess
      };
    `,
  })) as { success: boolean; result: { hasProcess: boolean; hasRequire: boolean; leakedProcess: boolean } };

  assert.equal(escapeAttempt.success, true);
  assert.equal(escapeAttempt.result.hasProcess, false);
  assert.equal(escapeAttempt.result.hasRequire, false);
  assert.equal(escapeAttempt.result.leakedProcess, false);

  // 3. Infinite loop is terminated cleanly by QuickJS interrupt handler
  const loopKill = (await executeMcpToolAsync('ispsoft_execute_code', {
    code: 'while (true) {}',
    timeout_ms: 300,
  })) as { success: boolean; error_code: string };
  assert.equal(loopKill.success, false);
  assert.equal(loopKill.error_code, 'RESOURCE_LIMIT');

  // 4. Recursive Code Mode call is blocked inside bridge
  const recurse = (await executeMcpToolAsync('ispsoft_execute_code', {
    code: `return await plc.call('ispsoft_execute_code', { code: 'return 1;' });`,
  })) as { success: boolean; result: { success: boolean; error_code: string } };
  assert.equal(recurse.success, true);
  assert.equal(recurse.result.success, false);
  assert.equal(recurse.result.error_code, 'SECURITY_BLOCKED');
});

test('HTTP /mcp mode toggles, structuredContent opt-in header, and token_economics metrics work end-to-end', async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    // Manifest reports default gateway mode + >92% schema token savings
    const manifestRes = await fetch(`${baseUrl}/`);
    assert.equal(manifestRes.status, 200);
    const manifest = (await manifestRes.json()) as {
      toolMode: string;
      exposedToolCount: number;
      toolCount: number;
      tokenOptimization: { schemaTokenSavingsPct: number };
    };
    assert.equal(manifest.toolMode, 'gateway');
    assert.equal(manifest.exposedToolCount, 5);
    assert.equal(manifest.toolCount, 102);
    assert.ok(manifest.tokenOptimization.schemaTokenSavingsPct >= 92);

    // POST /mcp tools/list defaults to 5 tools; ?mode=full returns 102 tools
    const rGw = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const bodyGw = (await rGw.json()) as { result: { tools: unknown[] } };
    assert.equal(bodyGw.result.tools.length, 5);

    const rFull = await fetch(`${baseUrl}/mcp?mode=full`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const bodyFull = (await rFull.json()) as { result: { tools: unknown[] } };
    assert.equal(bodyFull.result.tools.length, 102);

    // Opt-in structuredContent header
    const rStruct = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MCP-Structured-Content': 'true' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ispsoft_doctor', arguments: {} } }),
    });
    const bodyStruct = (await rStruct.json()) as { result: { structuredContent?: Record<string, unknown> } };
    assert.ok(bodyStruct.result.structuredContent && typeof bodyStruct.result.structuredContent === 'object');

    // /api/metrics JSON & Prometheus expose token_economics
    const metricsRes = await fetch(`${baseUrl}/api/metrics`);
    const metrics = (await metricsRes.json()) as {
      token_economics: { schema_tokens_saved: number; roundtrips_avoided: number; artifact_spillovers: number };
    };
    assert.ok(metrics.token_economics.schema_tokens_saved > 0);
    assert.ok(metrics.token_economics.roundtrips_avoided >= 2);
    assert.ok(metrics.token_economics.artifact_spillovers >= 1);

    const promRes = await fetch(`${baseUrl}/api/metrics?format=prometheus`);
    const promText = await promRes.text();
    assert.match(promText, /ispsoft_mcp_schema_tokens_saved_total/);
    assert.match(promText, /ispsoft_mcp_roundtrips_avoided_total/);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});
