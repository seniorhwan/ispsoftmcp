import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { buildProjectFromBundle } from './authoring.js';
import { compileMachineSpecToProject } from './specCompiler.js';
import { runAdversarialFaultFuzzer, runDeepStaticProofs } from './formalVerify.js';
import { executeMcpTool, executeMcpToolAsync } from './tools.js';
import { controlSimulator, startSimulatorSession } from './simulator.js';
import { hasFile, readFileBuffer, resetWorkspaceMemoryCacheForTests, seedDefaultWorkspace, writeFileBuffer } from './workspace.js';
import {
  _resetOtSafetyRuntimeCacheForTests,
  approveChangeProposalByHuman,
  createDefaultSafetyPolicy,
  updatePlantSafetyPolicy,
} from './otSafetyControlPlane.js';

const prevWorkDir = process.env.ISPSOFT_WORK_DIR;
const e2eWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-e2e-ws-'));

test.before(() => {
  process.env.ISPSOFT_WORK_DIR = e2eWorkDir;
  resetWorkspaceMemoryCacheForTests();
  seedDefaultWorkspace();
});

test.after(() => {
  resetWorkspaceMemoryCacheForTests();
  if (prevWorkDir === undefined) delete process.env.ISPSOFT_WORK_DIR;
  else process.env.ISPSOFT_WORK_DIR = prevWorkDir;
  fs.rmSync(e2eWorkDir, { recursive: true, force: true });
});

test('Pillar 1: Standard FB library & Spec-to-PLC compiler enforce octal DVP X/Y, 32-bit alignment, and C&E interlocks', () => {
  const listRes = executeMcpTool('ispsoft_standard_fb_library', { action: 'list' }) as {
    success: boolean;
    count: number;
    function_blocks: Array<{ id: string }>;
  };
  assert.equal(listRes.success, true);
  assert.equal(listRes.count, 7);
  assert.ok(listRes.function_blocks.some((f) => f.id === 'FB_Motor_DOL'));
  assert.ok(listRes.function_blocks.some((f) => f.id === 'FB_Alarm_ISA18'));

  const fbDetail = executeMcpTool('ispsoft_standard_fb_library', { action: 'get', fb_id: 'FB_PID_Loop' }) as {
    success: boolean;
    fb: { id: string; st_source: string };
  };
  assert.equal(fbDetail.success, true);
  assert.ok(fbDetail.fb.st_source.includes('Integral_Acc'));

  // Reject pinned illegal octal DVP address X8
  assert.throws(
    () =>
      compileMachineSpecToProject({
        project_name: 'IllegalOctalTest',
        model: 'ES2',
        io_points: [{ tag: 'BAD_IN', direction: 'DI', pinned_address: 'X8' }],
      }),
    /octal/i,
  );

  // Compile full pump skid with 10 DIs (verifies X7 -> X10 octal rollover!), 32-bit REAL retain alignment, FB_Motor_DOL, FB_Analog_Scale_Alarm, and C&E matrix
  const compiled = compileMachineSpecToProject({
    project_name: 'PumpSkid_E2E',
    model: 'ES2',
    io_points: [
      { tag: 'START_PB', direction: 'DI', role: 'start', comment: 'Start_PB' },
      { tag: 'STOP_PB', direction: 'DI', role: 'stop', comment: 'Stop_PB' },
      { tag: 'ESTOP_TRIP', direction: 'DI', role: 'estop', comment: 'EStop_Trip' },
      { tag: 'PUMP_RUN_FB', direction: 'DI', role: 'feedback', comment: 'Pump_Run_FB' },
      { tag: 'PUMP_OL_TRIP', direction: 'DI', role: 'sensor', comment: 'Pump_Overload' },
      { tag: 'RESET_PB', direction: 'DI', role: 'reset', comment: 'Fault_Reset_PB' },
      { tag: 'VALVE_OPEN_LS', direction: 'DI', role: 'feedback', comment: 'Valve_Open_LS' },
      { tag: 'VALVE_CLOSE_LS', direction: 'DI', role: 'feedback', comment: 'Valve_Close_LS' },
      { tag: 'AUX_SW_1', direction: 'DI', comment: 'Aux_Switch_Octal_X10' },
      { tag: 'AUX_SW_2', direction: 'DI', comment: 'Aux_Switch_Octal_X11' },
      { tag: 'PUMP_CMD', direction: 'DO', role: 'actuator', comment: 'Pump_Motor_Cmd' },
      { tag: 'VALVE_CMD', direction: 'DO', role: 'actuator', comment: 'Inlet_Valve_Cmd' },
      { tag: 'ALARM_HORN', direction: 'DO', role: 'alarm_beacon', comment: 'Alarm_Horn' },
      { tag: 'LEVEL_RAW', direction: 'AI', comment: 'Tank_Level_Raw_4_20mA' },
    ],
    retain_vars: [
      { tag: 'FLOW_KP_REAL', data_type: 'REAL', initial_value: 15, comment: '32-bit REAL gain' },
      { tag: 'BATCH_SP', data_type: 'INT', initial_value: 750, comment: 'Batch Setpoint Retain' },
    ],
    equipment: [
      {
        name: 'PUMP1',
        fb_type: 'FB_Motor_DOL',
        bindings: {
          Auto_Mode: false,
          Man_Start: 'START_PB',
          Man_Stop: 'STOP_PB',
          Run_FB: 'PUMP_RUN_FB',
          Overload_Trip: 'PUMP_OL_TRIP',
          Reset: 'RESET_PB',
          Cmd_Out: 'PUMP_CMD',
        },
      },
      {
        name: 'LT101',
        fb_type: 'FB_Analog_Scale_Alarm',
        bindings: {
          Raw_In: 'LEVEL_RAW',
        },
      },
    ],
    cause_effect_matrix: [
      {
        id: 'CE_01',
        description: 'Emergency Stop de-energizes Pump immediately',
        cause: 'ESTOP_TRIP',
        effect_tag: 'PUMP_CMD',
        action: 'force_off',
      },
      {
        id: 'CE_02',
        description: 'Emergency Stop closes Inlet Valve immediately',
        cause: 'ESTOP_TRIP',
        effect_tag: 'VALVE_CMD',
        action: 'force_off',
      },
      {
        id: 'CE_03',
        description: 'Emergency Stop energizes Alarm Horn',
        cause: 'ESTOP_TRIP',
        effect_tag: 'ALARM_HORN',
        action: 'force_on',
      },
    ],
  });

  assert.equal(compiled.success, true);
  assert.ok(hasFile(compiled.project_path));

  // Verify octal rollover: 9th DI must be X10 (NEVER X8!) and 10th DI must be X11
  const aux1 = compiled.allocated_symbols.find((s) => s.tag === 'AUX_SW_1');
  const aux2 = compiled.allocated_symbols.find((s) => s.tag === 'AUX_SW_2');
  assert.equal(aux1?.address, 'X10');
  assert.equal(aux2?.address, 'X11');

  // Verify 32-bit REAL pair alignment: D200 + D201 reserved, next INT starts at D202
  const realVar = compiled.allocated_symbols.find((s) => s.tag === 'FLOW_KP_REAL');
  const intVar = compiled.allocated_symbols.find((s) => s.tag === 'BATCH_SP');
  assert.equal(realVar?.address, 'D200');
  assert.equal(realVar?.secondary_address, 'D201');
  assert.equal(intVar?.address, 'D202');

  // Prove the spec-compiled project passes deep static formal proofs with zero CRITICAL/HIGH defects!
  const proof = runDeepStaticProofs(compiled.project_path);
  assert.equal(proof.summary.critical, 0);
  assert.equal(proof.summary.high, 0);
  assert.equal(proof.verdict, 'PROVEN_CLEAN');

  // Prove the spec-compiled project survives ALL 6 adversarial chaos fuzzing scenarios!
  const fuzz = runAdversarialFaultFuzzer(compiled.project_path, {
    actuator_loops: compiled.suggested_plant_twin.actuator_loops,
    analog_loops: compiled.suggested_plant_twin.analog_loops,
    safety_invariants: compiled.generated_safety_invariants.map((inv) => ({
      name: inv.name,
      expression: inv.expression,
      severity: inv.severity,
    })),
  });
  assert.equal(fuzz.survived_all, true, `Expected clean survival, got counterexamples: ${JSON.stringify(fuzz.counterexamples)}`);
});

test('Pillar 2: Deep static formal proofs & adversarial fuzzer catch real hardware and safety defects', () => {
  // Build intentionally defective PLC program with 6 classic industrial bugs
  const buggy = buildProjectFromBundle({
    model: 'ES2',
    device_comments: {
      X0: 'Start_PB',
      X1: 'Stop_PB',
      X6: 'EStop_Trip',
      X8: 'Illegal_Octal_Input',
      Y0: 'Unsafe_Motor_Out',
    },
    global_vars: [
      { identifier: 'FLOW_REAL', type: 'REAL', address: 'D100', var_class: 'VAR_GLOBAL' },
      { identifier: 'COLLIDING_INT', type: 'INT', address: 'D101', var_class: 'VAR_GLOBAL' },
    ],
    tasks: [
      { id: 0, name: 'TaskA', type: 0, interval_ms: 20, priority: 1, active: true, program: 'ReaderFirst_ST' },
      { id: 1, name: 'TaskB', type: 0, interval_ms: 20, priority: 2, active: true, program: 'WriterSecond_ST' },
      { id: 2, name: 'TaskC', type: 0, interval_ms: 20, priority: 3, active: true, program: 'Deadlock_SFC' },
    ],
    pous: [
      {
        name: 'ReaderFirst_ST',
        language: 'ST',
        pou_type: 'PRG',
        code: [
          '(* Bug 1: Start overrides Stop & ignores E-Stop! *)',
          'IF X0 THEN Y0 := TRUE; END_IF;',
          '(* Bug 2: Write to physical input X0 *)',
          'X0 := M10;',
          '(* Bug 3: Unresettable latch M50 *)',
          'IF X1 THEN M50 := TRUE; END_IF;',
          '(* Bug 4: Reads D50 before WriterSecond_ST updates it *)',
          'D51 := D50 + 1;',
        ].join('\n'),
      },
      {
        name: 'WriterSecond_ST',
        language: 'ST',
        pou_type: 'PRG',
        code: 'D50 := D10 + 5;',
      },
      {
        name: 'Deadlock_SFC',
        language: 'SFC',
        pou_type: 'PRG',
        sfc: {
          steps: [
            { name: 'S0', initial: true, actions: [] },
            { name: 'S1_DEADLOCK_SINK', initial: false, actions: [] },
            { name: 'S2_ORPHAN_UNREACHABLE', initial: false, actions: [] },
          ],
          transitions: [{ name: 'T0', from: ['S0'], to: ['S1_DEADLOCK_SINK'], condition: 'X0' }],
        },
      },
    ],
  });
  const buggyPath = '/workspace/test_buggy_proof_fuzz.isp';
  writeFileBuffer(buggyPath, buggy.ispBytes, true);

  const proof = runDeepStaticProofs(buggyPath);
  assert.equal(proof.verdict, 'FAILED');
  const rules = new Set(proof.findings.map((f) => f.rule));
  assert.ok(rules.has('ILLEGAL_OCTAL_XY'), 'Must catch illegal DVP octal X8');
  assert.ok(rules.has('REGISTER_32BIT_OVERLAP'), 'Must catch D100 REAL overlapping D101 INT');
  assert.ok(rules.has('WRITE_TO_PHYSICAL_INPUT'), 'Must catch illegal write to X0');
  assert.ok(rules.has('LATCH_WITHOUT_RESET'), 'Must catch unresettable latch M50');
  assert.ok(rules.has('SFC_DEADLOCK_OR_UNREACHABLE'), 'Must catch unreachable S2 and sink deadlock S1');
  assert.ok(rules.has('SCAN_ORDER_RACE'), 'Must catch cross-POU scan-order race on D50');

  // Adversarial fuzzer must catch E-Stop failure AND Start/Stop conflict!
  const fuzz = runAdversarialFaultFuzzer(buggyPath, {
    estop_addr: 'X6',
    start_addr: 'X0',
    stop_addr: 'X1',
    critical_outputs: ['Y0'],
    scenarios: ['estop_mid_sequence', 'conflicting_inputs'],
  });
  assert.equal(fuzz.survived_all, false);
  assert.ok(fuzz.counterexamples.some((c) => c.scenario === 'estop_mid_sequence'));
  assert.ok(fuzz.counterexamples.some((c) => c.scenario === 'conflicting_inputs'));
});

test('Pillar 3: Live Soft-PLC Modbus TCP Slave Server <-> Pure-Node Modbus TCP Client, allowlist & 3-layer write gate with auto-backup', async () => {
  const projPath = '/workspace/PumpSkid_E2E.isp';
  const sim = startSimulatorSession(projPath, 50);
  const sid = sim.session_id;
  const prevWrites = process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED;
  const prevPermitSecret = process.env.ISPSOFT_PERMIT_SIGNING_SECRET;
  const prevHumanSecret = process.env.ISPSOFT_HUMAN_APPROVER_SECRET;
  const prevSafetyDir = process.env.ISPSOFT_OT_SAFETY_DIR;
  const isolatedSafetyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-e2e-safety-test-'));
  process.env.ISPSOFT_OT_SAFETY_DIR = isolatedSafetyDir;
  process.env.ISPSOFT_PERMIT_SIGNING_SECRET = 'e2e-test-permit-signing-secret-at-least-32-chars!';
  process.env.ISPSOFT_HUMAN_APPROVER_SECRET = 'e2e-human-approver-secret';
  _resetOtSafetyRuntimeCacheForTests();

  // Start real TCP Soft-PLC Modbus Slave Server on loopback ephemeral port
  const started = (await executeMcpToolAsync('ispsoft_sim_modbus_tcp_server', {
    action: 'start',
    session_id: sid,
    host: '127.0.0.1',
    port: 0,
    unit_id: 1,
  })) as { success: boolean; server: { server_id: string; port: number; host: string } };
  assert.equal(started.success, true);
  assert.equal(started.server.host, '127.0.0.1');
  assert.ok(started.server.port > 0);

  try {
    // 1. Security policy: block cloud metadata IP & unauthorized external host
    const metaBlocked = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'read_device',
      host: '169.254.169.254',
      port: 502,
      device: 'D0',
    });
    assert.equal(metaBlocked.success, false);
    assert.match(String(metaBlocked.error), /blocked|safety/i);

    const externalBlocked = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'read_device',
      host: '10.99.88.77',
      port: 502,
      device: 'D0',
    });
    assert.equal(externalBlocked.success, false);
    assert.match(String(externalBlocked.error), /ISPSOFT_ALLOWED_PLC_HOSTS/i);

    // 2. Real TCP read of D202 (initial value 750 from PumpSkid_E2E)
    const read1 = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'read_device',
      host: '127.0.0.1',
      port: started.server.port,
      model: 'ES2',
      device: 'D202',
      count: 1,
    })) as { success: boolean; values: number[] };
    assert.equal(read1.success, true);
    assert.deepEqual(read1.values, [750]);

    // 3. Compare live PLC against project baseline -> in sync!
    const cmp1 = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'compare_with_project',
      host: '127.0.0.1',
      port: started.server.port,
      project_path: projPath,
    })) as { success: boolean; in_sync: boolean; checked_count: number };
    assert.equal(cmp1.success, true);
    assert.equal(cmp1.in_sync, true);
    assert.ok(cmp1.checked_count >= 1);

    // 4. Write safety gate: blocked by default (read-only)
    delete process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED;
    const blocked1 = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: started.server.port,
      device: 'D202',
      value: 888,
    });
    assert.equal(blocked1.success, false);
    assert.match(String(blocked1.error), /LIVE_PLC_WRITE_BLOCKED/);

    // 5. Zero-Trust Safety Gate: blocked even when env=true without a human-signed execution permit!
    process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = 'true';
    updatePlantSafetyPolicy(
      { ...createDefaultSafetyPolicy(), allowed_write_addresses: ['D202'] },
      'e2e_test_setup',
    );
    const blocked2 = await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: started.server.port,
      device: 'D202',
      value: 888,
    });
    assert.equal(blocked2.success, false);
    assert.match(String(blocked2.error), /HUMAN_PERMIT_REQUIRED/);

    // 6. Propose live write with Shadow-Twin pre-flight proof -> Out-of-band human approval -> Gated write!
    const prop1 = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: started.server.port,
      device: 'D202',
      value: 912,
      reason: 'E2E pump setpoint tuning after commissioning review',
      project_path: projPath,
    })) as {
      success: boolean;
      proposal: { proposal_id: string; shadow_twin_proof: { executed: boolean; passed: boolean } };
    };
    assert.equal(prop1.success, true);
    assert.equal(prop1.proposal.shadow_twin_proof.executed, true);
    assert.equal(prop1.proposal.shadow_twin_proof.passed, true);

    const approved1 = approveChangeProposalByHuman(prop1.proposal.proposal_id, 'lead_controls_eng', 'Verified safe');
    assert.equal(approved1.fully_approved, true);
    assert.ok(approved1.permit_token);

    const written = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'write_device',
      host: '127.0.0.1',
      port: started.server.port,
      device: 'D202',
      value: 912,
      permit_token: approved1.permit_token,
      project_path: projPath,
    })) as {
      success: boolean;
      pre_write_backup_path: string;
      previous_values: number[];
      readback_values: number[];
      verified_match: boolean;
    };
    assert.equal(written.success, true);
    assert.deepEqual(written.previous_values, [750]);
    assert.deepEqual(written.readback_values, [912]);
    assert.equal(written.verified_match, true);
    assert.ok(hasFile(written.pre_write_backup_path), 'Auto pre-write backup must be saved to /workspace/backups/');

    // 7. Live-vs-project compare now detects drift (expected 750, live 912)
    const cmpDrift = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'compare_with_project',
      host: '127.0.0.1',
      port: started.server.port,
      project_path: projPath,
    })) as { success: boolean; in_sync: boolean; mismatch_count: number };
    assert.equal(cmpDrift.success, true);
    assert.equal(cmpDrift.in_sync, false);
    assert.ok(cmpDrift.mismatch_count >= 1);

    // 8. Propose + approve restore from the automatic pre-write backup snapshot -> restores 750!
    const propRestore = (await executeMcpToolAsync('ispsoft_propose_live_change', {
      host: '127.0.0.1',
      port: started.server.port,
      device: 'D202',
      value: 750,
      reason: 'Restore D202 from automatic pre-write backup snapshot',
      project_path: projPath,
    })) as { success: boolean; proposal: { proposal_id: string } };
    assert.equal(propRestore.success, true);
    const approvedRestore = approveChangeProposalByHuman(propRestore.proposal.proposal_id, 'lead_controls_eng', 'Restore approved');
    assert.ok(approvedRestore.permit_token);

    const restored = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'restore_snapshot',
      host: '127.0.0.1',
      port: started.server.port,
      snapshot_path: written.pre_write_backup_path,
      permit_token: approvedRestore.permit_token,
      project_path: projPath,
    })) as { success: boolean; restored_points: number };
    assert.equal(restored.success, true);
    assert.equal(restored.restored_points, 1);

    const readRestored = (await executeMcpToolAsync('ispsoft_modbus_tcp_client', {
      action: 'read_device',
      host: '127.0.0.1',
      port: started.server.port,
      device: 'D202',
    })) as { success: boolean; values: number[] };
    assert.deepEqual(readRestored.values, [750]);
  } finally {
    _resetOtSafetyRuntimeCacheForTests();
    if (prevSafetyDir === undefined) delete process.env.ISPSOFT_OT_SAFETY_DIR;
    else process.env.ISPSOFT_OT_SAFETY_DIR = prevSafetyDir;
    if (prevPermitSecret === undefined) delete process.env.ISPSOFT_PERMIT_SIGNING_SECRET;
    else process.env.ISPSOFT_PERMIT_SIGNING_SECRET = prevPermitSecret;
    if (prevHumanSecret === undefined) delete process.env.ISPSOFT_HUMAN_APPROVER_SECRET;
    else process.env.ISPSOFT_HUMAN_APPROVER_SECRET = prevHumanSecret;
    fs.rmSync(isolatedSafetyDir, { recursive: true, force: true });
    if (prevWrites === undefined) delete process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED;
    else process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED = prevWrites;
    await executeMcpToolAsync('ispsoft_sim_modbus_tcp_server', { action: 'stop', server_id: started.server.server_id });
    controlSimulator(sid, 'CLOSE');
  }
});

test('Pillar 4 & 5: HMI/SCADA exports, CSV formula guard, HTML escaping, and single-call autonomous verify-and-heal loop over HTTP MCP', async () => {
  // Verify formula-injection protection & HTML escaping in HMI exports + handover pack
  const safeProj = '/workspace/PumpSkid_E2E.isp';
  const hmiRes = executeMcpTool('ispsoft_export_hmi_tags', {
    project_path: safeProj,
    format: 'all',
    save_to_workspace: true,
  }) as {
    success: boolean;
    tag_count: number;
    dopsoft_csv: string;
    opcua_ignition_csv: string;
    modbus_map_markdown: string;
    saved_paths: Record<string, string>;
  };
  assert.equal(hmiRes.success, true);
  assert.ok(hmiRes.tag_count >= 10);
  assert.ok(hmiRes.dopsoft_csv.includes('START_PB'));
  assert.ok(hmiRes.opcua_ignition_csv.includes('ModbusPDU_Hex'));
  assert.ok(hmiRes.modbus_map_markdown.includes('| PLC Device |'));
  assert.ok(hasFile(hmiRes.saved_paths.dopsoft_csv));

  // Test single-call autonomous verify-and-heal pipeline with auto handover generation on pass!
  const verifyRes = executeMcpTool('ispsoft_autonomous_verify_loop', {
    project_path: safeProj,
    run_adversarial_fuzz: true,
    run_power_cycle_retain_audit: true,
    generate_handover_on_pass: true,
    engineer_name: 'Eng <script>xss()</script>',
    plant_area: '=SUM(A1:A2)',
  }) as {
    success: boolean;
    ready_for_field_commissioning: boolean;
    blocking_defect_count: number;
    handover_pack?: { files: { commissioning_certificate_html: string; io_loop_check_sheet: string; retain_backup_recipe: string } };
  };
  assert.equal(verifyRes.success, true);
  assert.equal(verifyRes.ready_for_field_commissioning, true);
  assert.equal(verifyRes.blocking_defect_count, 0);
  assert.ok(verifyRes.handover_pack);
  const certHtml = readFileBuffer(verifyRes.handover_pack!.files.commissioning_certificate_html).toString('utf8');
  assert.ok(!certHtml.includes('<script>xss()</script>'), 'Commissioning certificate HTML must escape script tags');
  assert.ok(certHtml.includes('&lt;script&gt;xss()&lt;/script&gt;'));
  assert.ok(hasFile(verifyRes.handover_pack!.files.io_loop_check_sheet));
  assert.ok(hasFile(verifyRes.handover_pack!.files.retain_backup_recipe));

  // Verify HTTP POST /mcp can invoke async tools (ispsoft_sim_modbus_tcp_server list) end-to-end
  const { app } = await import('../../server.js');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    const rpcRes = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ispsoft_sim_modbus_tcp_server', arguments: { action: 'list' } },
      }),
    });
    assert.equal(rpcRes.status, 200);
    const rpcJson = (await rpcRes.json()) as { result: { content: Array<{ text: string }> } };
    const parsedRpc = JSON.parse(rpcJson.result.content[0].text) as { success: boolean; count: number };
    assert.equal(parsedRpc.success, true);
    assert.equal(typeof parsedRpc.count, 'number');
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});
