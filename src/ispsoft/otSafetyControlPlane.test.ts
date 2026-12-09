import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildProjectFromBundle } from './authoring.js';
import { executeMcpTool, executeMcpToolAsync, MCP_TOOLS } from './tools.js';
import { controlSimulator, forceAndWriteSimulator, startSimulatorSession } from './simulator.js';
import {
  _resetOtSafetyRuntimeCacheForTests,
  createDefaultSafetyPolicy,
  getKillSwitchState,
  getOtSafetyStorageDir,
  releasePlantKillSwitch,
  updatePlantSafetyPolicy,
  verifyOtAuditChain,
} from './otSafetyControlPlane.js';
import { hasFile, seedDefaultWorkspace, writeFileBuffer } from './workspace.js';

seedDefaultWorkspace();

async function startHttpServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const { app } = await import('../../server.js');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

function buildSafetyTestProject(pathStr: string): string {
  const res = buildProjectFromBundle({
    model: 'ES2',
    pous: [
      {
        name: 'MAIN',
        pou_type: 'PRG',
        language: 'ST',
        code: [
          'IF M500 THEN',
          '  D205 := D202;',
          'END_IF;',
        ].join('\n'),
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

test('OT Safety Control Plane: Zero-Trust HitL, Dual-Key Anti-Spoofing, Persistent Nonces, Stateless Drift Lock, Workspace Isolation, NAMUR VoR, Watchdog Auto-Rollback, Kill-Switch & Tamper-Evident Audit', async () => {
  const prevWrites = process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED;
  const prevHumanSecret = process.env.ISPSOFT_HUMAN_APPROVER_SECRET;
  const prevHumanKeys = process.env.ISPSOFT_HUMAN_APPROVER_KEYS;
  const prevMcpToken = process.env.ISPSOFT_MCP_AUTH_TOKEN;
  const prevPermitSecret = process.env.ISPSOFT_PERMIT_SIGNING_SECRET;
  const prevSafetyDir = process.env.ISPSOFT_OT_SAFETY_DIR;
  const isolatedSafetyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-ot-safety-test-'));
  process.env.ISPSOFT_OT_SAFETY_DIR = isolatedSafetyDir;
  _resetOtSafetyRuntimeCacheForTests();

  const projPath = buildSafetyTestProject('/workspace/OT_Safety_Test.isp');
  const sim = startSimulatorSession(projPath, 50);
  const sid = sim.session_id;
  const mbStarted = (await executeMcpToolAsync('ispsoft_sim_modbus_tcp_server', {
    action: 'start',
    session_id: sid,
    host: '127.0.0.1',
    port: 0,
  })) as { success: boolean; server: { server_id: string; port: number } };
  assert.equal(mbStarted.success, true);
  const mbPort = mbStarted.server.port;

  const { server, baseUrl } = await startHttpServer();
  const ledgerDiskPath = path.join(getOtSafetyStorageDir(), 'audit_ledger.ndjson');

  try {
    if (getKillSwitchState().active) {
      releasePlantKillSwitch('test_setup', 'Reset before safety test suite');
    }
    updatePlantSafetyPolicy(createDefaultSafetyPolicy(), 'test_setup');
    process.env.ISPSOFT_PERMIT_SIGNING_SECRET = 'test-ot-permit-signing-secret-256bit-key';

    // -----------------------------------------------------------------------
    // 1. Privilege Separation & Strict Workspace Isolation
    // -----------------------------------------------------------------------
    const toolNames = MCP_TOOLS.map((t) => t.name);
    assert.equal(toolNames.length, 102);
    assert.ok(toolNames.includes('ispsoft_propose_live_change'));
    assert.ok(toolNames.includes('ispsoft_safety_status'));
    assert.ok(toolNames.includes('ispsoft_export_moc_dossier'));
    assert.ok(!toolNames.some((n) => /approve|reject|release_kill|update_policy|emergency_rollback/i.test(n)));

    // AI workspace file tool CANNOT escape /workspace to delete/overwrite OT safety state!
    const escapeDelete = executeMcpTool('ispsoft_manage_workspace_files', {
      action: 'delete',
      path: '/workspace/../.ot_safety_state/kill_switch.json',
    });
    assert.equal(escapeDelete.success, false);

    const discovered = executeMcpTool('ispsoft_discover_tools', {
      domain: 'safety_governance',
      limit: 10,
    }) as { success: boolean; tools: Array<{ name: string; domain: string }> };
    assert.equal(discovered.success, true);
    assert.ok(discovered.tools.some((t) => t.name === 'ispsoft_propose_live_change'));
    assert.ok(discovered.tools.some((t) => t.name === 'ispsoft_safety_status'));
    assert.ok(discovered.tools.some((t) => t.name === 'ispsoft_export_moc_dossier'));

    // Self-attested live write without human permit is unconditionally blocked
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    const selfApprovedAttempt = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 760,
      confirm_live_write: true,
    });
    assert.equal(selfApprovedAttempt.success, false);
    assert.match(String(selfApprovedAttempt.error), /HUMAN_PERMIT_REQUIRED/);

    // -----------------------------------------------------------------------
    // 2. Out-of-Band Human Auth Isolation, Policy Validation & Zero Wildcard CORS
    // -----------------------------------------------------------------------
    delete process.env.ISPSOFT_HUMAN_APPROVER_SECRET;
    delete process.env.ISPSOFT_HUMAN_APPROVER_KEYS;
    process.env.ISPSOFT_MCP_AUTH_TOKEN = 'mcp-agent-only-token';

    const unconfiguredRes = await fetch(`${baseUrl}/api/safety/status`, {
      headers: { Origin: 'https://untrusted.example.com' },
    });
    assert.equal(unconfiguredRes.status, 503);
    assert.equal(unconfiguredRes.headers.get('access-control-allow-origin'), null);

    // Malformed ISPSOFT_HUMAN_APPROVER_KEYS (no colon) must also fail-closed with 503
    process.env.ISPSOFT_HUMAN_APPROVER_KEYS = 'broken_entry_without_colon';
    const malformedKeyRes = await fetch(`${baseUrl}/api/safety/status`);
    assert.equal(malformedKeyRes.status, 503);
    delete process.env.ISPSOFT_HUMAN_APPROVER_KEYS;

    process.env.ISPSOFT_HUMAN_APPROVER_SECRET = 'human-lead-secret-xyz';

    // MCP agent token must NOT be accepted on /api/safety/*
    const wrongTokenRes = await fetch(`${baseUrl}/api/safety/status`, {
      headers: { Authorization: 'Bearer mcp-agent-only-token' },
    });
    assert.equal(wrongTokenRes.status, 401);

    const humanStatusRes = await fetch(`${baseUrl}/api/safety/status`, {
      headers: {
        Authorization: 'Bearer human-lead-secret-xyz',
        'X-Operator-Id': 'chief_eng_sara',
        Origin: 'https://untrusted.example.com',
      },
    });
    assert.equal(humanStatusRes.status, 200);
    assert.equal(humanStatusRes.headers.get('access-control-allow-origin'), null);
    const humanStatus = (await humanStatusRes.json()) as {
      success: boolean;
      effective_live_write_mode: string;
      human_approval_configured: boolean;
    };
    assert.equal(humanStatus.success, true);
    assert.equal(humanStatus.effective_live_write_mode, 'HUMAN_PERMIT_GATED');
    assert.equal(humanStatus.human_approval_configured, true);

    // Unknown proposal returns 404; invalid policy min > max returns 400
    const missingPropRes = await fetch(`${baseUrl}/api/safety/proposals/CR-DOESNOTEXIST/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer human-lead-secret-xyz' },
      body: JSON.stringify({}),
    });
    assert.equal(missingPropRes.status, 404);

    const badPolicyRes = await fetch(`${baseUrl}/api/safety/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer human-lead-secret-xyz' },
      body: JSON.stringify({ numeric_limits: { D202: { min: 900, max: 100 } } }),
    });
    assert.equal(badPolicyRes.status, 400);

    // -----------------------------------------------------------------------
    // 3. Single-Use Permit Security, Coil Canonicalization & Persistent Nonce Replay Block
    // -----------------------------------------------------------------------
    // 3a. Coil boolean/number canonicalization: propose M12 with 1, execute with true!
    const propCoil = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'M12',
      value: 1,
      reason: 'Enable Aux Pump bit M12',
      project_path: projPath,
    })) as { success: boolean; proposal: { proposal_id: string; proposed_values: boolean[] } };
    assert.equal(propCoil.success, true);
    assert.deepEqual(propCoil.proposal.proposed_values, [true]);

    const coilApprove = (await (
      await fetch(`${baseUrl}/api/safety/proposals/${propCoil.proposal.proposal_id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer human-lead-secret-xyz' },
        body: JSON.stringify({}),
      })
    ).json()) as { permit_token: string };

    const coilExec = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'M12',
      value: true,
      permit_token: coilApprove.permit_token,
    })) as { success: boolean; readback_values: boolean[] };
    assert.equal(coilExec.success, true);
    assert.deepEqual(coilExec.readback_values, [true]);

    // 3b. Register write with Shadow-Twin proof + tampering + scope/payload checks + persistent nonce replay
    const prop1 = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 780,
      reason: 'Trim pump speed from 750 to 780 RPM',
      project_path: projPath,
    })) as {
      success: boolean;
      proposal: {
        proposal_id: string;
        shadow_twin_proof: { executed: boolean; passed: boolean; proof_receipt_hash: string };
      };
    };
    assert.equal(prop1.success, true);
    assert.equal(prop1.proposal.shadow_twin_proof.executed, true);
    assert.equal(prop1.proposal.shadow_twin_proof.passed, true);
    assert.ok(prop1.proposal.shadow_twin_proof.proof_receipt_hash.length === 64);

    const approve1Res = await fetch(`${baseUrl}/api/safety/proposals/${prop1.proposal.proposal_id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer human-lead-secret-xyz',
        'X-Operator-Id': 'chief_eng_sara',
      },
      body: JSON.stringify({ note: 'Checked P&ID and Shadow Twin output' }),
    });
    assert.equal(approve1Res.status, 200);
    const approve1 = (await approve1Res.json()) as {
      success: boolean;
      fully_approved: boolean;
      permit_token: string;
    };
    const permit1 = approve1.permit_token;
    assert.ok(permit1.startsWith('otv1.'));

    // Forged signature -> rejected
    const forgedPermit = permit1.slice(0, -2) + (permit1.endsWith('AA') ? 'BB' : 'AA');
    const forgedRes = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 780,
      permit_token: forgedPermit,
    });
    assert.equal(forgedRes.success, false);
    assert.match(String(forgedRes.error), /PERMIT_FORGED/);

    // Altered value -> PERMIT_PAYLOAD_MISMATCH
    const valueMismatchRes = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 781,
      permit_token: permit1,
    });
    assert.equal(valueMismatchRes.success, false);
    assert.match(String(valueMismatchRes.error), /PERMIT_PAYLOAD_MISMATCH/);

    // Altered device -> PERMIT_SCOPE_MISMATCH
    const scopeMismatchRes = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D203',
      value: 780,
      permit_token: permit1,
    });
    assert.equal(scopeMismatchRes.success, false);
    assert.match(String(scopeMismatchRes.error), /PERMIT_SCOPE_MISMATCH/);

    // Exact match succeeds
    const exec1 = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 780,
      permit_token: permit1,
      project_path: projPath,
    })) as { success: boolean; rolled_back: boolean; readback_values: number[]; approvers: string[] };
    assert.equal(exec1.success, true);
    assert.equal(exec1.rolled_back, false);
    assert.deepEqual(exec1.readback_values, [780]);
    assert.deepEqual(exec1.approvers, ['chief_eng_sara']);

    // Simulate server restart -> replaying consumed permit MUST STILL be blocked from persistent disk nonce store!
    _resetOtSafetyRuntimeCacheForTests();
    const replayAfterRestartRes = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 780,
      permit_token: permit1,
    });
    assert.equal(replayAfterRestartRes.success, false);
    assert.match(String(replayAfterRestartRes.error), /PERMIT_REPLAYED/);

    // -----------------------------------------------------------------------
    // 4. Two-Person Dual-Key Sign-Off (Anti-Spoofing Credential Fingerprint Check)
    // -----------------------------------------------------------------------
    // 4a. Verify same shared secret with spoofed X-Operator-Id CANNOT satisfy dual-key approval!
    await fetch(`${baseUrl}/api/safety/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer human-lead-secret-xyz' },
      body: JSON.stringify({
        dual_approval_addresses: ['D202'],
        forbidden_addresses: ['Y0-Y7'],
        numeric_limits: {
          D202: { min: 500, max: 1000, max_delta: 50, unit: 'RPM' },
        },
      }),
    });

    const propSpoof = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 785,
      reason: 'Anti-spoof dual-key test',
    })) as { success: boolean; proposal: { proposal_id: string; required_approvals: number } };
    assert.equal(propSpoof.proposal.required_approvals, 2);

    const spoof1 = await fetch(`${baseUrl}/api/safety/proposals/${propSpoof.proposal.proposal_id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer human-lead-secret-xyz',
        'X-Operator-Id': 'spoof_eng_1',
      },
      body: JSON.stringify({}),
    });
    assert.equal(spoof1.status, 200);

    const spoof2 = await fetch(`${baseUrl}/api/safety/proposals/${propSpoof.proposal.proposal_id}/approve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer human-lead-secret-xyz',
        'X-Operator-Id': 'spoof_eng_2',
      },
      body: JSON.stringify({}),
    });
    assert.equal(spoof2.status, 400);
    const spoof2Body = (await spoof2.json()) as { error: string };
    assert.match(spoof2Body.error, /DUAL_APPROVAL_SAME_ENGINEER/);

    // 4b. Real two-person dual-key with distinct ISPSOFT_HUMAN_APPROVER_KEYS succeeds!
    delete process.env.ISPSOFT_HUMAN_APPROVER_SECRET;
    process.env.ISPSOFT_HUMAN_APPROVER_KEYS = 'alice:sec-alice-111,bob:sec-bob-222';

    const propDual = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 790,
      reason: 'Dual-key controlled setpoint increment (+10 RPM)',
      project_path: projPath,
    })) as { success: boolean; proposal: { proposal_id: string; required_approvals: number } };
    assert.equal(propDual.success, true);
    assert.equal(propDual.proposal.required_approvals, 2);

    const alice1 = (await (
      await fetch(`${baseUrl}/api/safety/proposals/${propDual.proposal.proposal_id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
        body: JSON.stringify({ note: 'Alice sign-off 1/2' }),
      })
    ).json()) as { success: boolean; fully_approved: boolean; remaining_approvals: number; permit_token?: string };
    assert.equal(alice1.fully_approved, false);
    assert.equal(alice1.remaining_approvals, 1);
    assert.equal(alice1.permit_token, undefined);

    const alice2Res = await fetch(`${baseUrl}/api/safety/proposals/${propDual.proposal.proposal_id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
      body: JSON.stringify({}),
    });
    assert.equal(alice2Res.status, 400);

    const bob = (await (
      await fetch(`${baseUrl}/api/safety/proposals/${propDual.proposal.proposal_id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-bob-222' },
        body: JSON.stringify({ note: 'Bob counter-signature 2/2' }),
      })
    ).json()) as { success: boolean; fully_approved: boolean; permit_token: string };
    assert.equal(bob.fully_approved, true);
    assert.ok(bob.permit_token);

    const execDual = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 790,
      permit_token: bob.permit_token,
    })) as { success: boolean; approvers: string[]; readback_values: number[] };
    assert.equal(execDual.success, true);
    assert.deepEqual(execDual.approvers, ['alice', 'bob']);
    assert.deepEqual(execDual.readback_values, [790]);

    // -----------------------------------------------------------------------
    // 5. NAMUR VoR Non-Overridable Safety Envelope Blocks
    // -----------------------------------------------------------------------
    const blockX0 = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'X0',
      value: true,
      reason: 'Illegal physical input write',
    });
    assert.equal(blockX0.success, false);
    assert.match(String(blockX0.error), /VOR_FORBIDDEN_PHYSICAL_INPUT/);

    const blockY0 = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'Y0',
      value: true,
      reason: 'Illegal safety contactor force',
    });
    assert.equal(blockY0.success, false);
    assert.match(String(blockY0.error), /VOR_FORBIDDEN_SAFETY_ZONE/);

    const blockSisTag = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'M10',
      value: false,
      reason: 'Attempt to clear E-Stop latch',
      project_path: projPath,
    });
    assert.equal(blockSisTag.success, false);
    assert.match(String(blockSisTag.error), /VOR_SAFETY_TAG_BLOCKED/);

    const blockClamp = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 32767,
      reason: 'Hallucinated extreme RPM',
    });
    assert.equal(blockClamp.success, false);
    assert.match(String(blockClamp.error), /VOR_NUMERIC_CLAMP_VIOLATION/);

    const blockSlew = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 900,
      reason: 'Step too large for pump ramp',
    });
    assert.equal(blockSlew.success, false);
    assert.match(String(blockSlew.error), /VOR_SLEW_RATE_VIOLATION/);

    // -----------------------------------------------------------------------
    // 6. Live PLC Maintenance-Mode Permissive Gate (M500 must be TRUE)
    // -----------------------------------------------------------------------
    await fetch(`${baseUrl}/api/safety/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
      body: JSON.stringify({
        dual_approval_addresses: [],
        permissive_gate: { device: 'M500', expected_value: true, description: 'Maintenance Keyswitch' },
      }),
    });

    forceAndWriteSimulator(sid, { bits: { M500: false } });
    const permBlockedProp = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 795,
      reason: 'Write while keyswitch OFF',
    });
    assert.equal(permBlockedProp.success, false);
    assert.match(String(permBlockedProp.error), /LIVE_PERMISSIVE_NOT_MET/);

    forceAndWriteSimulator(sid, { bits: { M500: true } });
    const propPerm = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 795,
      reason: 'Write with keyswitch ON',
    })) as { success: boolean; proposal: { proposal_id: string } };
    assert.equal(propPerm.success, true);

    const permApprove = (await (
      await fetch(`${baseUrl}/api/safety/proposals/${propPerm.proposal.proposal_id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
        body: JSON.stringify({}),
      })
    ).json()) as { permit_token: string };

    forceAndWriteSimulator(sid, { bits: { M500: false } });
    const permBlockedExec = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 795,
      permit_token: permApprove.permit_token,
    });
    assert.equal(permBlockedExec.success, false);
    assert.match(String(permBlockedExec.error), /LIVE_PERMISSIVE_NOT_MET/);

    forceAndWriteSimulator(sid, { bits: { M500: true } });
    const permExecOk = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 795,
      permit_token: permApprove.permit_token,
    })) as { success: boolean; readback_values: number[] };
    assert.equal(permExecOk.success, true);
    assert.deepEqual(permExecOk.readback_values, [795]);

    // -----------------------------------------------------------------------
    // 7. Stateless Signed Pre-Write Live Baseline Drift Lock (Even Across Server Restart!)
    // -----------------------------------------------------------------------
    const propDrift = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 805,
      reason: 'Adjust D202 from 795 to 805',
    })) as { success: boolean; proposal: { proposal_id: string } };
    const driftApprove = (await (
      await fetch(`${baseUrl}/api/safety/proposals/${propDrift.proposal.proposal_id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
        body: JSON.stringify({}),
      })
    ).json()) as { permit_token: string };

    // Simulate server restart wiping in-memory proposalsStore + external HMI mutates D202 from 795 -> 799
    _resetOtSafetyRuntimeCacheForTests();
    forceAndWriteSimulator(sid, { words: { D202: 799 } });
    const driftExec = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 805,
      permit_token: driftApprove.permit_token,
    });
    assert.equal(driftExec.success, false);
    assert.match(String(driftExec.error), /LIVE_BASELINE_DRIFT_DETECTED/);

    // -----------------------------------------------------------------------
    // 8. Post-Write Safety Watchdog Fault -> Instant Automatic Rollback!
    // -----------------------------------------------------------------------
    await fetch(`${baseUrl}/api/safety/policy`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
      body: JSON.stringify({
        watchdog_fault_devices: [{ device: 'M600', trip_value: true, description: 'VFD Overcurrent Fault' }],
        watchdog_settle_ms: 10,
      }),
    });

    forceAndWriteSimulator(sid, { bits: { M600: true } });
    const propWd = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 810,
      reason: 'Test watchdog rollback protection',
    })) as { success: boolean; proposal: { proposal_id: string } };
    const wdApprove = (await (
      await fetch(`${baseUrl}/api/safety/proposals/${propWd.proposal.proposal_id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
        body: JSON.stringify({}),
      })
    ).json()) as { permit_token: string };

    const wdExec = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 810,
      permit_token: wdApprove.permit_token,
    })) as {
      success: boolean;
      rolled_back: boolean;
      rollback_reason: string;
      watchdog_status: { checked: boolean; clean: boolean; tripped_faults: Array<{ device: string }> };
    };
    assert.equal(wdExec.success, false);
    assert.equal(wdExec.rolled_back, true);
    assert.match(wdExec.rollback_reason, /M600/);
    assert.equal(wdExec.watchdog_status.clean, false);

    const readAfterRb = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'read_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
    })) as { success: boolean; values: number[] };
    assert.deepEqual(readAfterRb.values, [799]);

    // -----------------------------------------------------------------------
    // 9. Persistent Plant Kill-Switch, Instant Permit Revocation & Emergency Rollback
    // -----------------------------------------------------------------------
    forceAndWriteSimulator(sid, { bits: { M600: false } });

    const propClean = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 820,
      reason: 'Clean write before kill-switch drill',
    })) as { success: boolean; proposal: { proposal_id: string } };
    const cleanApprove = (await (
      await fetch(`${baseUrl}/api/safety/proposals/${propClean.proposal.proposal_id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
        body: JSON.stringify({}),
      })
    ).json()) as { permit_token: string };
    const cleanExec = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 820,
      permit_token: cleanApprove.permit_token,
    })) as { success: boolean };
    assert.equal(cleanExec.success, true);

    // Mint an unused permit 820 -> 830 BEFORE engaging the kill-switch
    const propPreKs = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 830,
      reason: 'Pending write that must be revoked by kill-switch',
    })) as { success: boolean; proposal: { proposal_id: string } };
    const preKsApprove = (await (
      await fetch(`${baseUrl}/api/safety/proposals/${propPreKs.proposal.proposal_id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-alice-111' },
        body: JSON.stringify({}),
      })
    ).json()) as { permit_token: string };

    const ksRes = await fetch(`${baseUrl}/api/safety/kill-switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-bob-222' },
      body: JSON.stringify({
        action: 'engage',
        reason: 'Operator pressed Plant E-Stop Drill',
        rollback_last_write: true,
      }),
    });
    assert.equal(ksRes.status, 200);
    const ksBody = (await ksRes.json()) as {
      success: boolean;
      state: { active: boolean; epoch: number };
      emergency_rollback: { success: boolean; restored_values: number[] };
    };
    assert.equal(ksBody.state.active, true);
    assert.equal(ksBody.emergency_rollback.success, true);
    assert.deepEqual(ksBody.emergency_rollback.restored_values, [799]);

    const readAfterKsRb = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'read_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
    })) as { success: boolean; values: number[] };
    assert.deepEqual(readAfterKsRb.values, [799]);

    // Process restart -> Kill-Switch MUST stay active from disk!
    _resetOtSafetyRuntimeCacheForTests();
    assert.equal(getKillSwitchState().active, true);

    const blockedByKs = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 830,
      permit_token: preKsApprove.permit_token,
    });
    assert.equal(blockedByKs.success, false);
    assert.match(String(blockedByKs.error), /KILL_SWITCH_ACTIVE/);

    // Release Kill-Switch as human operator -> old pre-kill-switch permit MUST STILL be permanently revoked!
    const ksReleaseRes = await fetch(`${baseUrl}/api/safety/kill-switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-bob-222' },
      body: JSON.stringify({ action: 'release', reason: 'Drill complete, line cleared' }),
    });
    assert.equal(ksReleaseRes.status, 200);

    const revokedPermitExec = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 830,
      permit_token: preKsApprove.permit_token,
    });
    assert.equal(revokedPermitExec.success, false);
    assert.match(String(revokedPermitExec.error), /PERMIT_REVOKED/);

    // -----------------------------------------------------------------------
    // 10. Tamper-Evident SHA-256 Audit Ledger Verification & MOC Compliance Dossier
    // -----------------------------------------------------------------------
    const auditVerify = (await (
      await fetch(`${baseUrl}/api/safety/audit/verify`, {
        headers: { Authorization: 'Bearer sec-alice-111' },
      })
    ).json()) as { success: boolean; valid: boolean; entry_count: number };
    assert.equal(auditVerify.valid, true);
    assert.ok(auditVerify.entry_count >= 10);

    const dossier = executeMcpTool('ispsoft_export_moc_dossier', {
      plant_name: 'Delta Pump Station #4',
      auditor_name: 'ISO/IEC 62443 Auditor',
      save_to_workspace: true,
    }) as {
      success: boolean;
      dossier_sha256: string;
      audit_chain_valid: boolean;
      saved_paths: { json: string; markdown: string };
      markdown: string;
    };
    assert.equal(dossier.success, true);
    assert.equal(dossier.audit_chain_valid, true);
    assert.equal(dossier.dossier_sha256.length, 64);
    assert.ok(hasFile(dossier.saved_paths.json));
    assert.ok(hasFile(dossier.saved_paths.markdown));
    assert.ok(dossier.markdown.includes('Delta Pump Station #4'));

    // Tamper 1 character in the dedicated server-only SHA-256 ledger -> verifyOtAuditChain MUST catch it!
    const rawLedger = fs.readFileSync(ledgerDiskPath, 'utf8');
    const tamperedLedger = rawLedger.replace('PROPOSAL_CREATED', 'PROPOSAL_TAMPERD');
    assert.notEqual(tamperedLedger, rawLedger);
    fs.writeFileSync(ledgerDiskPath, tamperedLedger, 'utf8');

    const tamperedCheck = verifyOtAuditChain();
    assert.equal(tamperedCheck.valid, false);
    assert.ok(typeof tamperedCheck.first_corrupted_seq === 'number' && tamperedCheck.first_corrupted_seq >= 1);
  } finally {
    _resetOtSafetyRuntimeCacheForTests();
    if (prevSafetyDir === undefined) delete process.env.ISPSOFT_OT_SAFETY_DIR;
    else process.env.ISPSOFT_OT_SAFETY_DIR = prevSafetyDir;
    fs.rmSync(isolatedSafetyDir, { recursive: true, force: true });

    if (prevWrites === undefined) delete process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED;
    else process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = prevWrites;
    if (prevHumanSecret === undefined) delete process.env.ISPSOFT_HUMAN_APPROVER_SECRET;
    else process.env.ISPSOFT_HUMAN_APPROVER_SECRET = prevHumanSecret;
    if (prevHumanKeys === undefined) delete process.env.ISPSOFT_HUMAN_APPROVER_KEYS;
    else process.env.ISPSOFT_HUMAN_APPROVER_KEYS = prevHumanKeys;
    if (prevMcpToken === undefined) delete process.env.ISPSOFT_MCP_AUTH_TOKEN;
    else process.env.ISPSOFT_MCP_AUTH_TOKEN = prevMcpToken;
    if (prevPermitSecret === undefined) delete process.env.ISPSOFT_PERMIT_SIGNING_SECRET;
    else process.env.ISPSOFT_PERMIT_SIGNING_SECRET = prevPermitSecret;

    await executeMcpToolAsync('ispsoft_sim_modbus_tcp_server', {
      action: 'stop',
      server_id: mbStarted.server.server_id,
    });
    controlSimulator(sid, 'CLOSE');
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
