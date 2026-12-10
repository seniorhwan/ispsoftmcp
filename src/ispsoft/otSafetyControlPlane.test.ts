import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildProjectFromBundle } from './authoring.js';
import { matchesAllowlistEntry, matchesIpv4Cidr, validatePlcTargetHost } from './modbusTcp.js';
import {
  PlcTargetDriver,
  _resetOtSafetyRuntimeCacheForTests,
  approveChangeProposalByHuman,
  createDefaultSafetyPolicy,
  createLiveChangeProposal,
  executeGatedLiveWrite,
  expandDeviceSequence,
  getChangeProposal,
  getKillSwitchState,
  getOtSafetyStorageDir,
  matchesDevicePattern,
  runShadowTwinPreflight,
  updatePlantSafetyPolicy,
  verifyOtAuditChain,
} from './otSafetyControlPlane.js';
import { controlSimulator, forceAndWriteSimulator, startSimulatorSession } from './simulator.js';
import { MCP_TOOLS, executeMcpTool, executeMcpToolAsync } from './tools.js';
import { hasFile, resetWorkspaceMemoryCacheForTests, seedDefaultWorkspace, writeFileBuffer } from './workspace.js';

const VALID_SIGNING_SECRET = 'test-ot-permit-signing-secret-256bit-key-0123456789';

interface SafetyHarness {
  baseUrl: string;
  mbPort: number;
  simId: string;
  projPath: string;
  safetyDir: string;
  cleanup: () => Promise<void>;
}

function buildSafetyTestProject(pathStr: string): string {
  const res = buildProjectFromBundle({
    model: 'ES2',
    pous: [
      {
        name: 'MAIN',
        pou_type: 'PRG',
        language: 'ST',
        code: ['IF M500 THEN', '  D205 := D202;', 'END_IF;'].join('\n'),
      },
    ],
    device_comments: {
      D202: 'Pump_Speed_Setpoint_RPM',
      D203: 'Aux_Flow_Setpoint',
      D205: 'Active_Command_RPM',
      M10: 'EStop_Safety_Relay_Latch',
      M12: 'Aux_Pump_Enable_Bit',
      M500: 'Maintenance_Keyswitch_Permissive',
      M600: 'VFD_Overcurrent_Fault_Trip',
      Y0: 'Main_Contactor_Safety_Output',
      X0: 'Field_EStop_Mushroom_Input',
    },
    device_init: [
      { device: 'D202', value: 750, data_type: 'INT', comment: 'Pump_Speed_Setpoint_RPM' },
      { device: 'D203', value: 400, data_type: 'INT', comment: 'Aux_Flow_Setpoint' },
    ],
  });
  writeFileBuffer(pathStr, res.ispBytes, true);
  return pathStr;
}

const ENV_KEYS = [
  'ISPSOFT_WORK_DIR',
  'ISPSOFT_OT_SAFETY_DIR',
  'ISPSOFT_LIVE_PLC_WRITES_ENABLED',
  'ISPSOFT_HUMAN_APPROVER_SECRET',
  'ISPSOFT_HUMAN_APPROVER_KEYS',
  'ISPSOFT_MCP_AUTH_TOKEN',
  'ISPSOFT_PERMIT_SIGNING_SECRET',
  'ISPSOFT_ALLOWED_PLC_HOSTS',
  'ISPSOFT_CORS_ALLOWED_ORIGINS',
  'ISPSOFT_SAFETY_ADMIN_ORIGIN',
] as const;

async function createSafetyHarness(tag: string): Promise<SafetyHarness> {
  const savedEnv: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `ispsoft-safety-ws-${tag}-`));
  const safetyDir = fs.mkdtempSync(path.join(os.tmpdir(), `ispsoft-safety-${tag}-`));
  process.env.ISPSOFT_WORK_DIR = workDir;
  process.env.ISPSOFT_OT_SAFETY_DIR = safetyDir;
  process.env.ISPSOFT_PERMIT_SIGNING_SECRET = VALID_SIGNING_SECRET;
  process.env.ISPSOFT_HUMAN_APPROVER_SECRET = 'human-secret-default';
  delete process.env.ISPSOFT_HUMAN_APPROVER_KEYS;
  delete process.env.ISPSOFT_MCP_AUTH_TOKEN;
  delete process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED;
  delete process.env.ISPSOFT_CORS_ALLOWED_ORIGINS;
  delete process.env.ISPSOFT_SAFETY_ADMIN_ORIGIN;
  resetWorkspaceMemoryCacheForTests();
  seedDefaultWorkspace();
  _resetOtSafetyRuntimeCacheForTests();

  const projPath = buildSafetyTestProject(`/workspace/OT_Safety_${tag}.isp`);
  const sim = startSimulatorSession(projPath, 50);
  const mbStarted = (await executeMcpToolAsync('ispsoft_sim_modbus_tcp_server', {
    action: 'start',
    session_id: sim.session_id,
    host: '127.0.0.1',
    port: 0,
  })) as { success: boolean; server: { server_id: string; port: number } };
  assert.equal(mbStarted.success, true);

  const { app } = await import('../../server.js');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    mbPort: mbStarted.server.port,
    simId: sim.session_id,
    projPath,
    safetyDir,
    async cleanup() {
      _resetOtSafetyRuntimeCacheForTests();
      await executeMcpToolAsync('ispsoft_sim_modbus_tcp_server', {
        action: 'stop',
        server_id: mbStarted.server.server_id,
      });
      controlSimulator(sim.session_id, 'CLOSE');
      await new Promise<void>((resolve) => server.close(() => resolve()));
      resetWorkspaceMemoryCacheForTests();
      fs.rmSync(safetyDir, { recursive: true, force: true });
      fs.rmSync(workDir, { recursive: true, force: true });
      for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    },
  };
}

// =============================================================================
// 1. Privilege Separation, Workspace Isolation & Fail-Closed Configuration
// =============================================================================

test('OT Safety 01: Privilege separation, workspace escape block & fail-closed signing/auth config', async () => {
  const h = await createSafetyHarness('priv');
  try {
    const toolNames = MCP_TOOLS.map((t) => t.name);
    assert.equal(toolNames.length, 102);
    assert.ok(toolNames.includes('ispsoft_propose_live_change'));
    assert.ok(toolNames.includes('ispsoft_safety_status'));
    assert.ok(toolNames.includes('ispsoft_export_moc_dossier'));
    assert.ok(!toolNames.some((n) => /approve|reject|release_kill|update_policy|emergency_rollback/i.test(n)));

    // AI workspace tool cannot escape /workspace to touch server-only safety state
    const escapeDel = executeMcpTool('ispsoft_manage_workspace_files', {
      action: 'delete',
      path: '/workspace/../.ot_safety_state/kill_switch.json',
    });
    assert.equal(escapeDel.success, false);

    // Malformed ISPSOFT_HUMAN_APPROVER_KEYS fails closed with 503
    delete process.env.ISPSOFT_HUMAN_APPROVER_SECRET;
    process.env.ISPSOFT_HUMAN_APPROVER_KEYS = 'malformed_missing_colon_entry';
    const res503 = await fetch(`${h.baseUrl}/api/safety/status`, {
      headers: { Authorization: 'Bearer malformed_missing_colon_entry' },
    });
    assert.equal(res503.status, 503);

    // Missing or weak (<32 char) ISPSOFT_PERMIT_SIGNING_SECRET fails closed on live writes
    process.env.ISPSOFT_HUMAN_APPROVER_SECRET = 'human-secret-ok';
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    process.env.ISPSOFT_PERMIT_SIGNING_SECRET = 'too-short-secret';

    const status = executeMcpTool('ispsoft_safety_status', {}) as {
      effective_live_write_mode: string;
      permit_signing_configured: boolean;
    };
    assert.equal(status.permit_signing_configured, false);
    assert.equal(status.effective_live_write_mode, 'MISCONFIGURED_FAIL_CLOSED');

    const weakWrite = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 760,
      permit_token: 'otv1.fake.sig',
    });
    assert.equal(weakWrite.success, false);
    assert.match(String(weakWrite.error), /MISCONFIGURED_LIVE_WRITE_GATE/);
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 2. Strict IPv4 CIDR Math & Zero Wildcard CORS
// =============================================================================

test('OT Safety 02: Strict 32-bit IPv4 CIDR allowlist blocks hostname-prefix spoofing & zero wildcard CORS', async () => {
  const h = await createSafetyHarness('netcors');
  try {
    // Prefix-spoof hostname MUST NOT match /24 or /16 CIDR
    assert.equal(matchesIpv4Cidr('192.168.1.42', '192.168.1.0/24'), true);
    assert.equal(matchesIpv4Cidr('192.168.2.42', '192.168.1.0/24'), false);
    assert.equal(matchesIpv4Cidr('192.168.1.evil.com', '192.168.1.0/24'), false);
    assert.equal(matchesIpv4Cidr('192.168.1.999', '192.168.1.0/24'), false);
    assert.equal(matchesIpv4Cidr('10.0.0.5', '0.0.0.0/0'), false); // /0 rejected

    assert.equal(matchesAllowlistEntry('192.168.1.evil.com', '192.168.1.0/24'), false);
    assert.equal(matchesAllowlistEntry('192.168.1.50', '192.168.1.0/24'), true);

    process.env.ISPSOFT_ALLOWED_PLC_HOSTS = '192.168.1.0/24';
    assert.throws(() => validatePlcTargetHost('192.168.1.evil.com', 502), /ISPSOFT_ALLOWED_PLC_HOSTS/);
    assert.throws(() => validatePlcTargetHost('169.254.169.254', 502), /network safety policy/i);
    assert.equal(validatePlcTargetHost('192.168.1.50', 502).host, '192.168.1.50');

    // No wildcard CORS on /, /mcp, or /api/safety/status
    const rootRes = await fetch(`${h.baseUrl}/`, { headers: { Origin: 'https://evil.example.com' } });
    assert.equal(rootRes.headers.get('access-control-allow-origin'), null);

    const mcpRes = await fetch(`${h.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.com',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpRes.headers.get('access-control-allow-origin'), null);

    // Explicit allowlist grants exact origin only (never '*')
    process.env.ISPSOFT_CORS_ALLOWED_ORIGINS = 'https://trusted-scada.local,*';
    const trustedRes = await fetch(`${h.baseUrl}/`, { headers: { Origin: 'https://trusted-scada.local' } });
    assert.equal(trustedRes.headers.get('access-control-allow-origin'), 'https://trusted-scada.local');
    const stillBlockedRes = await fetch(`${h.baseUrl}/`, { headers: { Origin: 'https://evil.example.com' } });
    assert.equal(stillBlockedRes.headers.get('access-control-allow-origin'), null);
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 3. Deny-by-Default Allowlist & Octal (DVP) vs. Decimal (AS/AH) Addressing
// =============================================================================

test('OT Safety 03: Deny-by-default write allowlist & model-aware octal (DVP) vs. decimal (AS/AH) matching', async () => {
  const h = await createSafetyHarness('allowlist');
  try {
    // Model-aware octal vs decimal pattern matching & sequence expansion
    assert.deepEqual(expandDeviceSequence('Y6', 4, 'ES2'), ['Y6', 'Y7', 'Y10', 'Y11']);
    assert.deepEqual(expandDeviceSequence('Y0.14', 3, 'AS300'), ['Y0.14', 'Y0.15', 'Y1.0']);
    assert.equal(matchesDevicePattern('Y10', 'Y0-Y17', 'ES2'), true);
    assert.equal(matchesDevicePattern('Y8', 'Y0-Y17', 'ES2'), false); // invalid octal digit on DVP
    assert.equal(matchesDevicePattern('Y0.12', 'Y0.0-Y0.15', 'AS300'), true);
    assert.equal(matchesDevicePattern('Y1.0', 'Y0.0-Y0.15', 'AS300'), false);

    // Default policy has empty allowed_write_addresses -> blocks D202!
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    const defaultStatus = executeMcpTool('ispsoft_safety_status', {}) as { effective_live_write_mode: string };
    assert.equal(defaultStatus.effective_live_write_mode, 'DENY_ALL_EMPTY_ALLOWLIST');

    const deniedDefault = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 760,
      reason: 'Should fail under deny-by-default empty allowlist',
      project_path: h.projPath,
    });
    assert.equal(deniedDefault.success, false);
    assert.match(String(deniedDefault.error), /VOR_ADDRESS_NOT_ALLOWLISTED/);

    // Allowlist D200-D210 & M10..M12, but lock Y* and keep SIS comment protection on M10
    updatePlantSafetyPolicy(
      {
        ...createDefaultSafetyPolicy(),
        allowed_write_addresses: ['D200-D210', 'M10-M12', 'Y0-Y7', 'X0'],
        forbidden_addresses: ['Y0-Y7'],
      },
      'lead_eng',
    );

    // D250 is outside allowlist -> blocked
    const outsideAllow = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D250',
      value: 100,
      reason: 'Outside allowlist',
    });
    assert.equal(outsideAllow.success, false);
    assert.match(String(outsideAllow.error), /VOR_ADDRESS_NOT_ALLOWLISTED/);

    // X0 (physical input), Y0 (forbidden zone), and M10 (EStop comment) are STILL blocked even if allowlisted!
    for (const [dev, val, code] of [
      ['X0', true, /VOR_FORBIDDEN_PHYSICAL_INPUT/],
      ['Y0', true, /VOR_FORBIDDEN_SAFETY_ZONE/],
      ['M10', true, /VOR_SAFETY_TAG_BLOCKED/],
    ] as const) {
      const r = await executeMcpToolAsync('ispsoft_propose_live_change', {
        host: '127.0.0.1',
        port: h.mbPort,
        device: dev,
        value: val,
        reason: `Must block ${dev}`,
        project_path: h.projPath,
      });
      assert.equal(r.success, false);
      assert.match(String(r.error), code);
    }

    // D202 is allowlisted and clean -> allowed to propose
    const okProp = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 760,
      reason: 'Allowlisted pump setpoint update',
      project_path: h.projPath,
    });
    assert.equal(okProp.success, true);
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 4. Concurrent Single-Use Permit Double-Spend Race Test (Promise.all)
// =============================================================================

test('OT Safety 04: Concurrent Promise.all double-spend with identical permit succeeds at most once', async () => {
  const h = await createSafetyHarness('race');
  try {
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    updatePlantSafetyPolicy(
      { ...createDefaultSafetyPolicy(), allowed_write_addresses: ['D202'] },
      'lead_eng',
    );

    // Custom instrumented driver with artificial async delay to maximize concurrency overlap
    let writeCalls = 0;
    let liveD202 = 750;
    const slowDriver: PlcTargetDriver = {
      driverId: 'mock-slow-modbus',
      targetId: '127.0.0.1:50200/unit:1',
      host: '127.0.0.1',
      port: 50200,
      unitId: 1,
      model: 'ES2',
      async readDevice(device) {
        await new Promise((r) => setTimeout(r, 25));
        return { device: device.toUpperCase(), data_type: 'word', values: [liveD202] };
      },
      async writeDevice(_device, values) {
        writeCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        liveD202 = Number(values[0]);
        return { written_count: 1 };
      },
    };

    const created = await createLiveChangeProposal(slowDriver, {
      device: 'D202',
      values: [780],
      reason: 'Concurrent race test',
    });
    const approved = approveChangeProposalByHuman(created.proposal.proposal_id, 'alice', 'Approved');
    assert.ok(approved.permit_token);

    // Fire 3 concurrent executions with the exact same permit token!
    const results = await Promise.allSettled([
      executeGatedLiveWrite(slowDriver, { device: 'D202', values: [780], permitToken: approved.permit_token }),
      executeGatedLiveWrite(slowDriver, { device: 'D202', values: [780], permitToken: approved.permit_token }),
      executeGatedLiveWrite(slowDriver, { device: 'D202', values: [780], permitToken: approved.permit_token }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    assert.equal(fulfilled.length, 1, 'Exactly ONE concurrent request may consume a single-use permit');
    assert.equal(rejected.length, 2, 'All duplicate concurrent requests must be rejected');
    assert.equal(writeCalls, 1, 'PLC driver writeDevice must execute strictly ONCE');
    for (const rej of rejected) {
      assert.match(String(rej.reason), /PERMIT_IN_FLIGHT|PERMIT_REPLAYED/);
    }

    // Sequential replay after restart MUST also be blocked via persisted consumed_nonces.json
    _resetOtSafetyRuntimeCacheForTests();
    await assert.rejects(
      () => executeGatedLiveWrite(slowDriver, { device: 'D202', values: [780], permitToken: approved.permit_token }),
      /PERMIT_REPLAYED/,
    );
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 5. Full Restart Durability (Proposals, Dual-Key Anti-Spoof, Drift & Rate Limit)
// =============================================================================

test('OT Safety 05: Proposals, dual-key credential anti-spoofing, baseline drift & rate limits survive server restarts', async () => {
  const h = await createSafetyHarness('restart');
  try {
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    process.env.ISPSOFT_HUMAN_APPROVER_KEYS = 'alice:alice-key-111,bob:bob-key-222';
    delete process.env.ISPSOFT_HUMAN_APPROVER_SECRET;

    updatePlantSafetyPolicy(
      {
        ...createDefaultSafetyPolicy(),
        allowed_write_addresses: ['D202', 'D203'],
        dual_approval_addresses: ['D202'],
        blast_radius: {
          max_points_per_write: 16,
          max_writes_per_window: 1,
          window_ms: 60_000,
          permit_ttl_sec: 300,
        },
      },
      'alice',
    );

    const prop = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 790,
      reason: 'Dual-key restart persistence check',
      project_path: h.projPath,
    })) as { success: boolean; proposal: { proposal_id: string; required_approvals: number } };
    assert.equal(prop.success, true);
    assert.equal(prop.proposal.required_approvals, 2);

    // 1st signature by alice
    const sign1 = await fetch(`${h.baseUrl}/api/safety/proposals/${prop.proposal.proposal_id}/approve`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice-key-111', 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'First sign-off' }),
    });
    assert.equal(sign1.status, 200);
    const sign1Body = (await sign1.json()) as { fully_approved: boolean; remaining_approvals: number };
    assert.equal(sign1Body.fully_approved, false);
    assert.equal(sign1Body.remaining_approvals, 1);

    // SIMULATE FULL SERVER RESTART!
    _resetOtSafetyRuntimeCacheForTests();

    // Pending proposal & alice's signature survived disk reload
    const loaded = getChangeProposal(prop.proposal.proposal_id);
    assert.ok(loaded);
    assert.equal(loaded.approvals.length, 1);
    assert.equal(loaded.approvals[0].engineer_id, 'alice');

    // Alice trying to sign again after restart is STILL blocked by persisted credential fingerprint!
    const spoofRes = await fetch(`${h.baseUrl}/api/safety/proposals/${prop.proposal.proposal_id}/approve`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer alice-key-111',
        'X-Operator-Id': 'fake_bob',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ note: 'Spoof attempt after restart' }),
    });
    assert.equal(spoofRes.status, 400);
    const spoofBody = (await spoofRes.json()) as { error: string };
    assert.match(spoofBody.error, /DUAL_APPROVAL_SAME_ENGINEER/);

    // Bob signs 2nd -> mints permit
    const sign2 = await fetch(`${h.baseUrl}/api/safety/proposals/${prop.proposal.proposal_id}/approve`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bob-key-222', 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Second sign-off' }),
    });
    assert.equal(sign2.status, 200);
    const sign2Body = (await sign2.json()) as { fully_approved: boolean; permit_token: string };
    assert.equal(sign2Body.fully_approved, true);
    assert.ok(sign2Body.permit_token);

    // Execute write -> succeeds and consumes 1/1 rate limit window
    const exec1 = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 790,
      permit_token: sign2Body.permit_token,
      project_path: h.projPath,
    });
    assert.equal(exec1.success, true);

    // SIMULATE ANOTHER RESTART -> Persisted rate_limit.json MUST block 2nd write in window!
    _resetOtSafetyRuntimeCacheForTests();
    const rateBlocked = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D203',
      value: 410,
      reason: 'Should hit persisted rate limit after restart',
    });
    assert.equal(rateBlocked.success, false);
    assert.match(String(rateBlocked.error), /VOR_RATE_LIMIT_EXCEEDED/);
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 6. Coil Canonicalization (1 vs true), Numeric Bounds, Slew Rate & Permissive Gate
// =============================================================================

test('OT Safety 06: Coil 1/true canonicalization, numeric clamps, slew limits & live permissive gate', async () => {
  const h = await createSafetyHarness('vor');
  try {
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    updatePlantSafetyPolicy(
      {
        ...createDefaultSafetyPolicy(),
        allowed_write_addresses: ['D202', 'M12'],
        numeric_limits: { D202: { min: 0, max: 1200, max_delta: 100, unit: 'RPM' } },
        permissive_gate: { device: 'M500', expected_value: true, description: 'Maintenance Keyswitch' },
      },
      'lead_eng',
    );

    // M500 is false -> blocked by permissive gate
    const permBlocked = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 800,
      reason: 'While keyswitch is off',
    });
    assert.equal(permBlocked.success, false);
    assert.match(String(permBlocked.error), /LIVE_PERMISSIVE_NOT_MET/);

    // Flip M500 permissive ON
    forceAndWriteSimulator(h.simId, { bits: { M500: true } });

    // Exceed max bound (1500 > 1200) -> blocked
    const clampBlocked = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 1500,
      reason: 'Overspeed test',
    });
    assert.equal(clampBlocked.success, false);
    assert.match(String(clampBlocked.error), /VOR_NUMERIC_CLAMP_VIOLATION/);

    // Exceed slew rate (750 -> 950, delta 200 > 100) -> blocked
    const slewBlocked = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 950,
      reason: 'Steep ramp test',
    });
    assert.equal(slewBlocked.success, false);
    assert.match(String(slewBlocked.error), /VOR_SLEW_RATE_VIOLATION/);

    // Coil canonicalization: propose M12 with numeric 1, execute with boolean true -> canonical hash matches!
    const propCoil = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'M12',
      value: 1,
      reason: 'Enable aux pump coil',
    })) as { success: boolean; proposal: { proposal_id: string; proposed_values: boolean[] } };
    assert.equal(propCoil.success, true);
    assert.deepEqual(propCoil.proposal.proposed_values, [true]);

    const apprCoil = approveChangeProposalByHuman(propCoil.proposal.proposal_id, 'lead_eng', 'OK');
    const execCoil = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'M12',
      value: true,
      permit_token: apprCoil.permit_token,
    })) as { success: boolean; readback_values: boolean[] };
    assert.equal(execCoil.success, true);
    assert.deepEqual(execCoil.readback_values, [true]);
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 7. Honest Shadow-Twin Fidelity (LIVE_HYDRATED vs. ISOLATED_LOGIC_ONLY)
// =============================================================================

test('OT Safety 07: Shadow-Twin hydrates live PLC context (LIVE_HYDRATED) or honestly flags ISOLATED_LOGIC_ONLY', async () => {
  const h = await createSafetyHarness('twin');
  try {
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    updatePlantSafetyPolicy(
      { ...createDefaultSafetyPolicy(), allowed_write_addresses: ['D202'] },
      'lead_eng',
    );
    forceAndWriteSimulator(h.simId, { bits: { M500: true }, words: { D203: 444 } });

    // Proposal WITH project_path hydrates live registers from Modbus TCP -> LIVE_HYDRATED!
    const propHydrated = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 800,
      reason: 'Live hydrated twin check',
      project_path: h.projPath,
    })) as {
      success: boolean;
      proposal: {
        shadow_twin_proof: {
          executed: boolean;
          passed: boolean;
          simulation_fidelity: string;
          hydrated_points: number;
          hydrated_devices: string[];
        };
      };
    };
    assert.equal(propHydrated.success, true);
    assert.equal(propHydrated.proposal.shadow_twin_proof.executed, true);
    assert.equal(propHydrated.proposal.shadow_twin_proof.passed, true);
    assert.equal(propHydrated.proposal.shadow_twin_proof.simulation_fidelity, 'LIVE_HYDRATED');
    assert.ok(propHydrated.proposal.shadow_twin_proof.hydrated_points >= 3);
    assert.ok(propHydrated.proposal.shadow_twin_proof.hydrated_devices.includes('M500'));

    // Running without live driver explicitly stamps ISOLATED_LOGIC_ONLY + warning!
    const isolated = await runShadowTwinPreflight({
      projectPath: h.projPath,
      device: 'D202',
      values: [800],
      baselineValues: [750],
    });
    assert.equal(isolated.executed, true);
    assert.equal(isolated.simulation_fidelity, 'ISOLATED_LOGIC_ONLY');
    assert.equal(isolated.hydrated_points, 0);
    assert.match(String(isolated.hydration_warning), /NOT hydrated/i);
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 8. Watchdog Default FREEZE_AND_ALERT (No Blind Rollback)
// =============================================================================

test('OT Safety 08: Post-write watchdog defaults to FREEZE_AND_ALERT (engages kill-switch without blind overwrite)', async () => {
  const h = await createSafetyHarness('freeze');
  try {
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    updatePlantSafetyPolicy(
      {
        ...createDefaultSafetyPolicy(),
        allowed_write_addresses: ['D202'],
        // watchdog_action defaults to 'FREEZE_AND_ALERT'
        watchdog_fault_devices: [{ device: 'M600', trip_value: true, description: 'VFD Overcurrent Trip' }],
        watchdog_settle_ms: 10,
      },
      'lead_eng',
    );

    // Pre-trip fault bit M600 so watchdog triggers right after write
    forceAndWriteSimulator(h.simId, { bits: { M600: true } });

    const prop = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 810,
      reason: 'Watchdog freeze-first verification',
    })) as { success: boolean; proposal: { proposal_id: string } };
    assert.equal(prop.success, true);

    const appr = approveChangeProposalByHuman(prop.proposal.proposal_id, 'lead_eng', 'Approved');
    const execRes = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 810,
      permit_token: appr.permit_token,
    })) as {
      success: boolean;
      rolled_back: boolean;
      frozen_by_kill_switch: boolean;
      watchdog_action_taken: string;
    };

    assert.equal(execRes.success, false);
    assert.equal(execRes.rolled_back, false);
    assert.equal(execRes.frozen_by_kill_switch, true);
    assert.equal(execRes.watchdog_action_taken, 'FREEZE_AND_ALERT');
    assert.equal(getKillSwitchState().active, true);

    // Confirm D202 was NOT blindly written back (human must decide safe recovery!)
    const readAfter = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'read_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
    })) as { values: number[] };
    assert.deepEqual(readAfter.values, [810]);
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 9. Opt-In AUTO_ROLLBACK & Fail-Safe Rollback Guard
// =============================================================================

test('OT Safety 09: Opt-in AUTO_ROLLBACK restores baseline on fault and engages kill-switch if rollback fails', async () => {
  const h = await createSafetyHarness('rollback');
  try {
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    updatePlantSafetyPolicy(
      {
        ...createDefaultSafetyPolicy(),
        allowed_write_addresses: ['D202'],
        watchdog_action: 'AUTO_ROLLBACK',
        watchdog_fault_devices: [{ device: 'M600', trip_value: true, description: 'VFD Trip' }],
        watchdog_settle_ms: 10,
      },
      'lead_eng',
    );
    forceAndWriteSimulator(h.simId, { bits: { M600: true } });

    const prop = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 825,
      reason: 'Opt-in auto-rollback test',
    })) as { success: boolean; proposal: { proposal_id: string } };
    const appr = approveChangeProposalByHuman(prop.proposal.proposal_id, 'lead_eng', 'Approved');

    const execRes = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 825,
      permit_token: appr.permit_token,
    })) as { success: boolean; rolled_back: boolean; watchdog_action_taken: string };
    assert.equal(execRes.success, false);
    assert.equal(execRes.rolled_back, true);
    assert.equal(execRes.watchdog_action_taken, 'AUTO_ROLLBACK');

    // D202 restored back to 750!
    const readBack = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'read_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
    })) as { values: number[] };
    assert.deepEqual(readBack.values, [750]);

    // Now test failing rollback -> MUST fail closed into Plant Kill-Switch!
    let writeCount = 0;
    const flakyDriver: PlcTargetDriver = {
      driverId: 'flaky-rollback-driver',
      targetId: '127.0.0.1:50201/unit:1',
      host: '127.0.0.1',
      port: 50201,
      unitId: 1,
      model: 'ES2',
      async readDevice(dev) {
        if (dev === 'M600') return { device: 'M600', data_type: 'bit', values: [true] };
        return { device: 'D202', data_type: 'word', values: [writeCount === 0 ? 750 : 830] };
      },
      async writeDevice() {
        writeCount += 1;
        if (writeCount === 2) throw new Error('Simulated TCP link drop during rollback');
        return { written_count: 1 };
      },
    };
    const p2 = await createLiveChangeProposal(flakyDriver, { device: 'D202', values: [830], reason: 'Fail rollback' });
    const a2 = approveChangeProposalByHuman(p2.proposal.proposal_id, 'lead_eng', 'OK');
    await assert.rejects(
      () => executeGatedLiveWrite(flakyDriver, { device: 'D202', values: [830], permitToken: a2.permit_token }),
      /CRITICAL_ROLLBACK_FAILED/,
    );
    assert.equal(getKillSwitchState().active, true);
  } finally {
    await h.cleanup();
  }
});

// =============================================================================
// 10. Kill-Switch Epoch Revocation, Emergency Rollback, HTTP 404/400 & Audit Tamper
// =============================================================================

test('OT Safety 10: Kill-switch epoch revocation, emergency rollback, HTTP 404/400 validation & tamper-evident audit', async () => {
  const h = await createSafetyHarness('audit');
  try {
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    updatePlantSafetyPolicy(
      { ...createDefaultSafetyPolicy(), allowed_write_addresses: ['D202'] },
      'lead_eng',
    );

    // Unknown proposal ID returns HTTP 404
    const res404 = await fetch(`${h.baseUrl}/api/safety/proposals/CR-DOESNOTEXIST/approve`, {
      method: 'POST',
      headers: { Authorization: 'Bearer human-secret-default', 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'nope' }),
    });
    assert.equal(res404.status, 404);

    // Invalid policy (min > max or bad watchdog_action) returns HTTP 400
    const res400 = await fetch(`${h.baseUrl}/api/safety/policy`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer human-secret-default', 'Content-Type': 'application/json' },
      body: JSON.stringify({ numeric_limits: { D202: { min: 500, max: 100 } } }),
    });
    assert.equal(res400.status, 400);

    // Execute one clean live write (750 -> 815), then mint a 2nd permit and engage Kill-Switch with emergency rollback
    const p1 = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 815,
      reason: 'Baseline live write',
      project_path: h.projPath,
    })) as { proposal: { proposal_id: string } };
    const a1 = approveChangeProposalByHuman(p1.proposal.proposal_id, 'lead_eng', 'OK');
    const w1 = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 815,
      permit_token: a1.permit_token,
      project_path: h.projPath,
    });
    assert.equal(w1.success, true, JSON.stringify(w1));

    const p2 = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 820,
      reason: 'Will be revoked by kill-switch',
    })) as { proposal: { proposal_id: string } };
    const a2 = approveChangeProposalByHuman(p2.proposal.proposal_id, 'lead_eng', 'OK');

    // Engage Kill-Switch with rollback_last_write: true
    const ksRes = await fetch(`${h.baseUrl}/api/safety/kill-switch`, {
      method: 'POST',
      headers: { Authorization: 'Bearer human-secret-default', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'engage', reason: 'Emergency stop drill', rollback_last_write: true }),
    });
    assert.equal(ksRes.status, 200);
    const ksBody = (await ksRes.json()) as {
      revoked_proposals: number;
      emergency_rollback: { success: boolean; restored_values: number[] };
    };
    assert.equal(ksBody.revoked_proposals, 1);
    assert.equal(ksBody.emergency_rollback.success, true);
    assert.deepEqual(ksBody.emergency_rollback.restored_values, [750]);

    // Release Kill-Switch -> pre-kill-switch permit MUST STILL be rejected by epoch bump!
    const relRes = await fetch(`${h.baseUrl}/api/safety/kill-switch`, {
      method: 'POST',
      headers: { Authorization: 'Bearer human-secret-default', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'release', reason: 'All clear' }),
    });
    assert.equal(relRes.status, 200);

    const revokedExec = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: h.mbPort,
      device: 'D202',
      value: 820,
      permit_token: a2.permit_token,
    });
    assert.equal(revokedExec.success, false);
    assert.match(String(revokedExec.error), /PERMIT_REVOKED/);

    // MOC dossier & tamper detection on local hash-chained audit ledger
    const dossier = executeMcpTool('ispsoft_export_moc_dossier', {
      plant_name: 'Delta Pump Station #4',
      auditor_name: 'IEC 62443 Auditor',
      save_to_workspace: true,
    }) as {
      success: boolean;
      dossier_sha256: string;
      audit_chain_valid: boolean;
      saved_paths: { json: string; markdown: string };
    };
    assert.equal(dossier.success, true);
    assert.equal(dossier.audit_chain_valid, true);
    assert.equal(dossier.dossier_sha256.length, 64);
    assert.ok(hasFile(dossier.saved_paths.json));
    assert.ok(hasFile(dossier.saved_paths.markdown));

    const ledgerPath = path.join(getOtSafetyStorageDir(), 'audit_ledger.ndjson');
    const original = fs.readFileSync(ledgerPath, 'utf8');
    const tampered = original.replace('PROPOSAL_CREATED', 'PROPOSAL_TAMPERD');
    assert.notEqual(tampered, original);
    fs.writeFileSync(ledgerPath, tampered, 'utf8');

    const verifyTampered = verifyOtAuditChain();
    assert.equal(verifyTampered.valid, false);
    assert.ok(typeof verifyTampered.first_corrupted_seq === 'number');
  } finally {
    await h.cleanup();
  }
});
