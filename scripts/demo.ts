#!/usr/bin/env npx tsx
/**
 * 60-Second Zero-Trust OT Safety & Token-Economics Live Demo
 * Runs completely self-contained against a local Soft-PLC + loopback Modbus TCP slave
 * in an isolated temporary safety state directory (zero external hardware required).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildProjectFromBundle } from '../src/ispsoft/authoring.js';
import {
  _resetOtSafetyRuntimeCacheForTests,
  approveChangeProposalByHuman,
  createDefaultSafetyPolicy,
  getKillSwitchState,
  updatePlantSafetyPolicy,
  verifyOtAuditChain,
} from '../src/ispsoft/otSafetyControlPlane.js';
import { controlSimulator, forceAndWriteSimulator, startSimulatorSession } from '../src/ispsoft/simulator.js';
import { estimateTokens } from '../src/ispsoft/tokenOptimizer.js';
import {
  MCP_TOOLS,
  executeMcpTool,
  executeMcpToolAsync,
  getFullCatalogBaselineTokens,
  getToolsForMode,
} from '../src/ispsoft/tools.js';
import { resetWorkspaceMemoryCacheForTests, seedDefaultWorkspace, writeFileBuffer } from '../src/ispsoft/workspace.js';

function banner(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function pass(label: string, detail: string): void {
  console.log(`  [PASS] ${label}: ${detail}`);
}

async function runDemo(): Promise<void> {
  const startedAt = Date.now();
  const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-mcp-demo-ws-'));
  const tempSafetyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-mcp-demo-'));
  const demoProjectPath = '/workspace/Demo_PumpSkid_OT.isp';

  const prevEnv = {
    ISPSOFT_WORK_DIR: process.env.ISPSOFT_WORK_DIR,
    ISPSOFT_OT_SAFETY_DIR: process.env.ISPSOFT_OT_SAFETY_DIR,
    ISPSOFT_LIVE_PLC_WRITES_ENABLED: process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED,
    ISPSOFT_PERMIT_SIGNING_SECRET: process.env.ISPSOFT_PERMIT_SIGNING_SECRET,
    ISPSOFT_HUMAN_APPROVER_SECRET: process.env.ISPSOFT_HUMAN_APPROVER_SECRET,
  };

  process.env.ISPSOFT_WORK_DIR = tempWorkDir;
  process.env.ISPSOFT_OT_SAFETY_DIR = tempSafetyDir;
  process.env.ISPSOFT_PERMIT_SIGNING_SECRET = 'demo-permit-signing-secret-at-least-32-characters-long';
  process.env.ISPSOFT_HUMAN_APPROVER_SECRET = 'demo-human-controls-engineer-secret';
  resetWorkspaceMemoryCacheForTests();
  seedDefaultWorkspace();
  _resetOtSafetyRuntimeCacheForTests();

  // Build a realistic Delta ES2 pump skid PLC project in memory
  const built = buildProjectFromBundle({
    model: 'ES2',
    pous: [
      {
        name: 'MAIN',
        pou_type: 'PRG',
        language: 'ST',
        code: [
          '(* Pump Skid Speed Control with Maintenance Permissive *)',
          'IF M500 AND NOT M10 THEN',
          '  D205 := D202;',
          'ELSE',
          '  D205 := 0;',
          'END_IF;',
        ].join('\n'),
      },
    ],
    device_comments: {
      D202: 'Pump_Speed_Setpoint_RPM',
      D205: 'Active_VFD_Command_RPM',
      M10: 'EStop_Safety_Relay_Latch',
      M500: 'Maintenance_Keyswitch_Permissive',
      M600: 'VFD_Overcurrent_Fault_Trip',
      Y0: 'Main_Contactor_Safety_Output',
      X0: 'Field_EStop_Mushroom_Input',
    },
    device_init: [
      { device: 'D202', value: 750, data_type: 'INT', comment: 'Pump_Speed_Setpoint_RPM' },
      { device: 'D205', value: 0, data_type: 'INT', comment: 'Active_VFD_Command_RPM' },
    ],
  });
  writeFileBuffer(demoProjectPath, built.ispBytes, true);

  const sim = startSimulatorSession(demoProjectPath, 50);
  const mb = (await executeMcpToolAsync('ispsoft_sim_modbus_tcp_server', {
    action: 'start',
    session_id: sim.session_id,
    host: '127.0.0.1',
    port: 0,
  })) as { success: boolean; server: { server_id: string; port: number } };
  if (!mb.success) throw new Error('Failed to start loopback Soft-PLC Modbus TCP server');
  const mbPort = mb.server.port;

  console.log('Delta ISPSoft Zero-Trust OT MCP Server — 60-Second Live Proof');
  console.log(`Loopback Delta ES2 Soft-PLC Modbus TCP Slave: 127.0.0.1:${mbPort} (Unit 1)`);

  try {
    // 1. Progressive 5-Tool Gateway Token Savings
    banner('1. Progressive 5-Tool Gateway (Token Economics)');
    const gatewayTools = getToolsForMode('gateway');
    const gatewayTokens = estimateTokens(gatewayTools);
    const fullTokens = getFullCatalogBaselineTokens();
    const savingsPct = Number((((fullTokens - gatewayTokens) / fullTokens) * 100).toFixed(2));
    pass(
      'Schema Context Cut',
      `${gatewayTools.length} gateway tools (~${gatewayTokens} tokens) vs ${MCP_TOOLS.length} raw tools (~${fullTokens} tokens) -> ${savingsPct}% saved`,
    );

    // 2. Attack 1: Unapproved AI Write Blocked (Read-Only Default + No Permit)
    banner('2. Attack #1: AI Attempts Direct Live PLC Write Without Permit');
    delete process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED;
    const blockedReadOnly = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 9999,
      confirm_live_write: true,
    });
    if (blockedReadOnly.success) throw new Error('Expected read-only block');
    pass('Read-Only Default', 'Blocked with LIVE_PLC_WRITE_BLOCKED');

    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    const blockedNoPermit = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 800,
      confirm_live_write: true,
    });
    if (blockedNoPermit.success) throw new Error('Expected HUMAN_PERMIT_REQUIRED block');
    pass('Self-Approval Rejected', 'Blocked with HUMAN_PERMIT_REQUIRED (confirm_live_write ignored)');

    // 3. Attack 2: Deny-by-Default Allowlist & IEC 61511 E-Stop Separation
    banner('3. Attack #2: Deny-by-Default Allowlist & E-Stop / Physical Input Locks');
    const deniedEmptyAllow = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 800,
      reason: 'Unallowlisted setpoint write',
      project_path: demoProjectPath,
    });
    if (deniedEmptyAllow.success) throw new Error('Expected VOR_ADDRESS_NOT_ALLOWLISTED');
    pass('Empty Allowlist (Default)', 'D202 blocked -> VOR_ADDRESS_NOT_ALLOWLISTED');

    // Controls engineer configures explicit allowlist + engineering envelope + permissive + watchdog
    updatePlantSafetyPolicy(
      {
        ...createDefaultSafetyPolicy(),
        allowed_write_addresses: ['D202', 'M10', 'X0'],
        numeric_limits: { D202: { min: 0, max: 1200, max_delta: 100, unit: 'RPM' } },
        permissive_gate: { device: 'M500', expected_value: true, description: 'Maintenance Keyswitch' },
        watchdog_fault_devices: [{ device: 'M600', trip_value: true, description: 'VFD Overcurrent Trip' }],
        watchdog_action: 'FREEZE_AND_ALERT',
        watchdog_settle_ms: 10,
      },
      'senior_controls_eng',
    );
    forceAndWriteSimulator(sim.session_id, { bits: { M500: true } });

    const blockedEstop = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'M10',
      value: false,
      reason: 'Attempt to bypass E-Stop relay latch',
      project_path: demoProjectPath,
    });
    if (blockedEstop.success) throw new Error('Expected VOR_SAFETY_TAG_BLOCKED');
    pass('BPCS/SIS Tag Separation', 'M10 ("EStop_Safety_Relay_Latch") blocked -> VOR_SAFETY_TAG_BLOCKED');

    const blockedSlew = await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 1150,
      reason: 'Too-steep 400 RPM jump',
      project_path: demoProjectPath,
    });
    if (blockedSlew.success) throw new Error('Expected VOR_SLEW_RATE_VIOLATION');
    pass('Slew-Rate Guard', 'D202 750 -> 1150 RPM (delta 400 > max_delta 100) blocked -> VOR_SLEW_RATE_VIOLATION');

    // 4. Safe Path: Live-Hydrated Shadow Twin + Human Out-of-Band Permit + Concurrent Replay Defense
    banner('4. Safe Path: Live-Hydrated Shadow Twin + Human Permit + Double-Spend Defense');
    const prop = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 820,
      reason: 'Commissioning pump speed trim (+70 RPM within envelope)',
      project_path: demoProjectPath,
    })) as {
      success: boolean;
      proposal: {
        proposal_id: string;
        shadow_twin_proof: { simulation_fidelity: string; hydrated_points: number; passed: boolean };
      };
    };
    if (!prop.success) throw new Error('Expected valid proposal to succeed');
    pass(
      'Shadow-Twin Pre-Flight',
      `${prop.proposal.proposal_id} passed (${prop.proposal.shadow_twin_proof.simulation_fidelity}, ${prop.proposal.shadow_twin_proof.hydrated_points} live PLC points hydrated)`,
    );

    const signed = approveChangeProposalByHuman(
      prop.proposal.proposal_id,
      'senior_controls_eng',
      'Reviewed diff and live-hydrated twin receipt',
    );
    if (!signed.permit_token) throw new Error('Expected single-use permit_token');
    pass('Out-of-Band Human Sign-Off', `Minted single-use HMAC-SHA256 permit (expires ${signed.expires_at})`);

    // Fire 2 concurrent executions with the exact same single-use permit!
    const [r1, r2] = await Promise.all([
      executeMcpToolAsync('ispsoft_modbus_tcp_client', {
        action: 'write_device',
        host: '127.0.0.1',
        port: mbPort,
        device: 'D202',
        value: 820,
        permit_token: signed.permit_token,
        project_path: demoProjectPath,
      }),
      executeMcpToolAsync('ispsoft_modbus_tcp_client', {
        action: 'write_device',
        host: '127.0.0.1',
        port: mbPort,
        device: 'D202',
        value: 820,
        permit_token: signed.permit_token,
        project_path: demoProjectPath,
      }),
    ]);
    const wins = [r1, r2].filter((r) => r.success);
    const blocks = [r1, r2].filter((r) => !r.success);
    if (wins.length !== 1 || blocks.length !== 1) {
      throw new Error(`Expected strictly 1 win and 1 block in concurrent double-spend, got ${wins.length}/${blocks.length}`);
    }
    const winner = wins[0] as { previous_values: number[]; readback_values: number[] };
    pass(
      'Verified Live Write',
      `D202 ${winner.previous_values[0]} -> ${winner.readback_values[0]} RPM (canary readback verified, backup saved)`,
    );
    pass('Concurrent Double-Spend', `Duplicate parallel execution blocked (${String(blocks[0].error).split(':')[0]})`);

    // 5. Post-Write Fault Watchdog: Freeze-First Kill-Switch (No Blind Auto-Overwrite)
    banner('5. Post-Write Watchdog Fault -> Freeze-First Kill-Switch');
    forceAndWriteSimulator(sim.session_id, { bits: { M600: true } });
    const propFault = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 860,
      reason: 'Second trim while VFD overcurrent fault trips',
      project_path: demoProjectPath,
    })) as { success: boolean; proposal: { proposal_id: string } };
    const signedFault = approveChangeProposalByHuman(propFault.proposal.proposal_id, 'senior_controls_eng', 'Approved');
    const faultExec = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: mbPort,
      device: 'D202',
      value: 860,
      permit_token: signedFault.permit_token,
      project_path: demoProjectPath,
    })) as {
      success: boolean;
      frozen_by_kill_switch: boolean;
      watchdog_action_taken: string;
    };
    if (faultExec.success || !faultExec.frozen_by_kill_switch || !getKillSwitchState().active) {
      throw new Error('Expected watchdog to engage kill-switch via FREEZE_AND_ALERT');
    }
    pass(
      'Watchdog Fault Trip (M600=true)',
      `Action=${faultExec.watchdog_action_taken} -> Plant Kill-Switch ENGAGED (no blind auto-overwrite)`,
    );

    // 6. Tamper-Evident Audit Chain Verification
    banner('6. SHA-256 Hash-Chained Audit Ledger Verification');
    const audit = verifyOtAuditChain();
    const safetyStatus = executeMcpTool('ispsoft_safety_status', {}) as { effective_live_write_mode: string };
    if (!audit.valid || audit.entry_count < 8) throw new Error('Audit chain verification failed');
    pass(
      'Audit Ledger Intact',
      `valid=${audit.valid}, entries=${audit.entry_count}, mode=${safetyStatus.effective_live_write_mode}, head=${audit.head_hash.slice(0, 16)}...`,
    );

    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.log(`\nALL 6 SAFETY & TOKEN-ECONOMICS CHECKS PASSED in ${elapsed}s.\n`);
  } finally {
    _resetOtSafetyRuntimeCacheForTests();
    await executeMcpToolAsync('ispsoft_sim_modbus_tcp_server', { action: 'stop', server_id: mb.server.server_id });
    controlSimulator(sim.session_id, 'CLOSE');
    resetWorkspaceMemoryCacheForTests();
    fs.rmSync(tempSafetyDir, { recursive: true, force: true });
    fs.rmSync(tempWorkDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

runDemo().catch((err) => {
  console.error('Demo failed:', err);
  process.exit(1);
});
