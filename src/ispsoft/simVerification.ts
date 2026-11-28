import path from 'node:path';
import { mapDevice, planModbusRequest, reverseMapModbus } from './dvpModbus.js';
import { isDeviceRetained } from './hwConfig.js';
import { FileTransformError } from './limits.js';
import { emitSimEvent } from './simEvents.js';
import type { SimulatorSession } from './simulator.js';
import { listAllFiles, normalizeVirtualPath, readFileBuffer, writeFileBuffer } from './workspace.js';

// =============================================================================
// 1. Virtual Plant Twin & Fault Injection Types
// =============================================================================

export interface ActuatorFeedbackLoop {
  id: string;
  name: string;
  command_addr: string;
  feedback_addr: string;
  nc_feedback_addr?: string;
  delay_ms: number;
  invert?: boolean;
  enabled: boolean;
  // Runtime physics state
  current_state?: boolean;
  pending_target?: boolean;
  elapsed_delay_ms?: number;
}

export interface AnalogProcessLoop {
  id: string;
  name: string;
  unit: string;
  drive_addr: string;
  drain_addr?: string;
  target_addr: string;
  rate_per_sec: number;
  drain_rate_per_sec?: number;
  decay_per_sec: number;
  min_val: number;
  max_val: number;
  ambient_val: number;
  current_val: number;
  high_switch_addr?: string;
  high_threshold?: number;
  low_switch_addr?: string;
  low_threshold?: number;
  enabled: boolean;
}

export type FaultKind =
  | 'stuck_high'
  | 'stuck_low'
  | 'wire_break'
  | 'fail_to_start'
  | 'chatter'
  | 'delay'
  | 'analog_drift'
  | 'estop_trip';

export interface InjectedFault {
  id: string;
  name: string;
  target_addr: string;
  kind: FaultKind;
  enabled: boolean;
  param?: number;
  description?: string;
  injected_at: string;
  delay_queue?: Array<boolean | number>;
}

export interface PlantTwinState {
  preset_id: string | null;
  preset_name: string | null;
  enabled: boolean;
  actuator_loops: ActuatorFeedbackLoop[];
  analog_loops: AnalogProcessLoop[];
  faults: InjectedFault[];
}

export type PlantTwinPresetId = 'motor_starter' | 'batch_tank' | 'conveyor_diverter';

export interface PlantTwinPreset {
  id: PlantTwinPresetId;
  name: string;
  description: string;
  actuator_loops: ActuatorFeedbackLoop[];
  analog_loops: AnalogProcessLoop[];
  suggested_faults: Array<Omit<InjectedFault, 'injected_at' | 'delay_queue'>>;
  suggested_invariants: Array<{ name: string; expression: string; description: string; severity: 'critical' | 'warning'; stop_on_violation: boolean }>;
  watch_channels: string[];
}

// =============================================================================
// 2. Safety Invariants, Coverage, Snapshots, Audit, Modbus, Power-Cycle & FAT
// =============================================================================

export interface SafetyViolationRecord {
  scan: number;
  elapsed_ms: number;
  timestamp: string;
  snapshot: Record<string, boolean | number>;
}

export interface SafetyInvariantRule {
  id: string;
  name: string;
  expression: string;
  description?: string;
  severity: 'critical' | 'warning';
  stop_on_violation: boolean;
  enabled: boolean;
  checked_scans: number;
  violation_count: number;
  last_violated_scan: number | null;
  violations: SafetyViolationRecord[];
}

export interface LdRungCoverageEntry {
  pou: string;
  network_index: number;
  net_id: string;
  label: string;
  evaluated: number;
  energized: number;
}

export interface StBranchCoverageEntry {
  pou: string;
  branch_id: string;
  kind: 'stmt' | 'if_true' | 'if_false' | 'else' | 'case';
  label: string;
  hits: number;
}

export interface SfcStepCoverageEntry {
  pou: string;
  step: string;
  entries: number;
  active_scans: number;
}

export interface SfcTransitionCoverageEntry {
  pou: string;
  transition: string;
  fired: number;
}

export interface FbdBlockCoverageEntry {
  pou: string;
  block_id: string;
  op: string;
  evaluations: number;
}

export interface SimCoverageState {
  ldRungs: Map<string, LdRungCoverageEntry>;
  stBranches: Map<string, StBranchCoverageEntry>;
  sfcSteps: Map<string, SfcStepCoverageEntry>;
  sfcTransitions: Map<string, SfcTransitionCoverageEntry>;
  fbdBlocks: Map<string, FbdBlockCoverageEntry>;
}

export interface SimStateSnapshot {
  name: string;
  note?: string;
  captured_at: string;
  scan_count: number;
  elapsed_ms: number;
  mode: 'STOP' | 'RUN';
  bits: Record<string, boolean>;
  words: Record<string, number>;
  timers: Record<string, { pv: number; sv: number; done: boolean; accMs: number; baseMs: number }>;
  counters: Record<string, { pv: number; sv: number; done: boolean }>;
  forcedBits: Record<string, boolean>;
  forcedWords: Record<string, number>;
  sfcActiveSteps: Record<string, string[]>;
}

export interface PowerCycleAuditResult {
  mode: 'WARM' | 'COLD';
  timestamp: string;
  pre_scan_count: number;
  first_scan_flag_m1002: boolean;
  first_scan_flag_sm402: boolean;
  retained_count: number;
  reset_count: number;
  survived_devices: Array<{ address: string; kind: 'bit' | 'word' | 'timer' | 'counter'; before: boolean | number; after: boolean | number }>;
  reset_devices: Array<{ address: string; kind: 'bit' | 'word' | 'timer' | 'counter'; before: boolean | number; after: boolean | number }>;
}

export interface DoubleCoilFinding {
  address: string;
  occurrences: Array<{ pou: string; location: string; instruction: string }>;
}

export interface SafetyAuditCheck {
  id: string;
  category: 'double_coil' | 'active_forces' | 'active_faults' | 'safety_invariants' | 'watchdog_timing' | 'coverage' | 'retain_config';
  status: 'pass' | 'warning' | 'fail';
  message: string;
  remediation?: string;
}

export interface PreDownloadSafetyAudit {
  checked_at: string;
  project_path: string;
  project_hash: string;
  model: string;
  ready_for_download: boolean;
  verdict: 'PASS' | 'PASS_WITH_WARNINGS' | 'FAIL';
  double_coils: DoubleCoilFinding[];
  active_forces_count: number;
  active_faults_count: number;
  critical_violations_count: number;
  checks: SafetyAuditCheck[];
}

export interface FatStepAction {
  name?: string;
  action:
    | 'cold_reset'
    | 'warm_reset'
    | 'load_plant_preset'
    | 'inject_fault'
    | 'clear_faults'
    | 'force'
    | 'unforce'
    | 'write'
    | 'step'
    | 'step_until'
    | 'trigger_interrupt'
    | 'assert';
  preset_id?: PlantTwinPresetId;
  fault?: Omit<InjectedFault, 'injected_at' | 'delay_queue'>;
  bits?: Record<string, boolean>;
  words?: Record<string, number>;
  unforce_addrs?: string[];
  cycles?: number;
  condition?: string;
  max_cycles?: number;
  task_name?: string;
  expect?: Record<string, boolean | number>;
  float_tolerance?: number;
  expect_invariants_clean?: boolean;
  max_scan_ms?: number;
}

export interface FatScenario {
  id: string;
  name: string;
  description?: string;
  steps: FatStepAction[];
}

export interface FatSuiteDocument {
  schema_version: '1.0.0';
  id: string;
  name: string;
  description?: string;
  project_path?: string;
  plant_preset?: PlantTwinPresetId | null;
  invariants?: Array<{
    id?: string;
    name: string;
    expression: string;
    description?: string;
    severity?: 'critical' | 'warning';
    stop_on_violation?: boolean;
  }>;
  scenarios: FatScenario[];
}

export interface FatStepResult {
  step_index: number;
  name: string;
  action: string;
  passed: boolean;
  scan_count: number;
  elapsed_ms: number;
  mismatches?: Array<{ address: string; expected: boolean | number; actual: boolean | number | null }>;
  error?: string;
}

export interface FatScenarioResult {
  id: string;
  name: string;
  passed: boolean;
  duration_ms: number;
  steps_passed: number;
  steps_total: number;
  step_results: FatStepResult[];
}

export interface FatRunResult {
  suite_id: string;
  suite_name: string;
  ran_at: string;
  project_path: string;
  project_hash: string;
  passed: boolean;
  scenarios_passed: number;
  scenarios_total: number;
  duration_ms: number;
  scenario_results: FatScenarioResult[];
  invariant_violations: number;
  coverage_percent: number;
}

export interface SimVerificationState {
  plant: PlantTwinState;
  invariants: SafetyInvariantRule[];
  coverage: SimCoverageState;
  snapshots: Map<string, SimStateSnapshot>;
  lastPowerCycleAudit: PowerCycleAuditResult | null;
  lastFatRun: FatRunResult | null;
  lastModbusHistory: Array<{
    timestamp: string;
    function_code: number;
    address: string;
    pdu_hex: string;
    device: string | null;
    values: Array<boolean | number>;
    request_hex: string;
    response_hex: string;
    ok: boolean;
    error?: string;
  }>;
}

export interface VerificationHostOps {
  readBit: (sess: SimulatorSession, addr: string) => boolean;
  writeBit: (sess: SimulatorSession, addr: string, val: boolean) => void;
  readWord: (sess: SimulatorSession, addr: string) => number;
  writeWord: (sess: SimulatorSession, addr: string, val: number) => void;
  evaluateConditionExpr: (sess: SimulatorSession, expr: string) => boolean;
  stepSimulator: (sessionId: string, cycles: number) => SimulatorSession;
  controlSimulator: (
    sessionId: string,
    command: 'RUN' | 'STOP' | 'STEP' | 'RESET' | 'COLD_RESET' | 'WARM_RESET' | 'CLOSE',
    cycles?: number,
  ) => Record<string, unknown>;
  forceAndWriteSimulator: (
    sessionId: string,
    options: {
      bits?: Record<string, boolean>;
      words?: Record<string, number>;
      force_bits?: Record<string, boolean>;
      force_words?: Record<string, number>;
      unforce?: string[];
    },
  ) => Record<string, unknown>;
  triggerInterrupt: (sessionId: string, taskName: string) => Record<string, unknown>;
}

// =============================================================================
// 3. Initializer & Built-in Industrial Plant Twin Presets
// =============================================================================

export function createInitialVerificationState(): SimVerificationState {
  return {
    plant: {
      preset_id: null,
      preset_name: null,
      enabled: false,
      actuator_loops: [],
      analog_loops: [],
      faults: [],
    },
    invariants: [],
    coverage: {
      ldRungs: new Map(),
      stBranches: new Map(),
      sfcSteps: new Map(),
      sfcTransitions: new Map(),
      fbdBlocks: new Map(),
    },
    snapshots: new Map(),
    lastPowerCycleAudit: null,
    lastFatRun: null,
    lastModbusHistory: [],
  };
}

const PLANT_PRESETS: Record<PlantTwinPresetId, PlantTwinPreset> = {
  motor_starter: {
    id: 'motor_starter',
    name: 'Motor Starter with E-Stop & Thermal Overload',
    description:
      'Closed-loop DOL/reversing motor starter: Contactor Y0 drives Run Auxiliary Feedback X2 (200 ms pull-in) and integrates shaft speed D10 (RPM). Includes E-Stop X3 and Thermal Overload X4 fault hooks.',
    actuator_loops: [
      {
        id: 'motor_aux',
        name: 'Main Motor Contactor -> Aux Feedback',
        command_addr: 'Y0',
        feedback_addr: 'X2',
        nc_feedback_addr: 'X5',
        delay_ms: 200,
        enabled: true,
      },
    ],
    analog_loops: [
      {
        id: 'motor_rpm',
        name: 'Motor Shaft Speed',
        unit: 'RPM',
        drive_addr: 'Y0',
        target_addr: 'D10',
        rate_per_sec: 450,
        decay_per_sec: 300,
        min_val: 0,
        max_val: 1800,
        ambient_val: 0,
        current_val: 0,
        high_switch_addr: 'X6',
        high_threshold: 1500,
        enabled: true,
      },
    ],
    suggested_faults: [
      {
        id: 'fault_estop',
        name: 'E-Stop Mushroom Pressed (X3=1)',
        target_addr: 'X3',
        kind: 'estop_trip',
        enabled: false,
        description: 'Forces emergency stop contact active to confirm immediate contactor drop-out.',
      },
      {
        id: 'fault_motor_fail',
        name: 'Motor Contactor Fail-to-Start (X2 stuck 0)',
        target_addr: 'X2',
        kind: 'fail_to_start',
        enabled: false,
        description: 'Simulates open contactor coil or tripped overload: Y0 energized but Aux X2 stays OFF.',
      },
      {
        id: 'fault_overload',
        name: 'Thermal Overload Trip (X4=1)',
        target_addr: 'X4',
        kind: 'stuck_high',
        enabled: false,
        description: 'Simulates motor thermal overload relay trip on X4.',
      },
      {
        id: 'fault_start_chatter',
        name: 'Start Pushbutton Contact Chatter (X0)',
        target_addr: 'X0',
        kind: 'chatter',
        enabled: false,
        description: 'Alternates X0 every scan to verify debounce / latch stability.',
      },
    ],
    suggested_invariants: [
      {
        name: 'Forward/Reverse Contactor Mutual Exclusion',
        expression: 'NOT (Y0 AND Y1)',
        description: 'Y0 (Forward) and Y1 (Reverse) must never energize simultaneously.',
        severity: 'critical',
        stop_on_violation: true,
      },
      {
        name: 'E-Stop Kills Motor Output',
        expression: 'NOT (X3 AND Y0)',
        description: 'When E-Stop X3 is active, main motor output Y0 must be de-energized.',
        severity: 'critical',
        stop_on_violation: false,
      },
    ],
    watch_channels: ['X0', 'X1', 'X2', 'X3', 'Y0', 'Y1', 'D10', 'T0'],
  },
  batch_tank: {
    id: 'batch_tank',
    name: 'Batch Tank Fill/Drain & Analog Level',
    description:
      'Inlet Valve Y0 fills Tank Level D20 (0-1000 L), Outlet Valve Y1 drains D20, with Low-Level Switch X4 (<150 L), High-Level Switch X5 (>=850 L), and Valve Feedback X2/X3.',
    actuator_loops: [
      {
        id: 'inlet_valve',
        name: 'Inlet Valve Y0 -> Open Limit X2',
        command_addr: 'Y0',
        feedback_addr: 'X2',
        delay_ms: 300,
        enabled: true,
      },
      {
        id: 'outlet_valve',
        name: 'Outlet Valve Y1 -> Open Limit X3',
        command_addr: 'Y1',
        feedback_addr: 'X3',
        delay_ms: 300,
        enabled: true,
      },
    ],
    analog_loops: [
      {
        id: 'tank_level',
        name: 'Batch Tank Level',
        unit: 'L',
        drive_addr: 'Y0',
        drain_addr: 'Y1',
        target_addr: 'D20',
        rate_per_sec: 180,
        drain_rate_per_sec: 140,
        decay_per_sec: 0,
        min_val: 0,
        max_val: 1000,
        ambient_val: 0,
        current_val: 100,
        high_switch_addr: 'X5',
        high_threshold: 850,
        low_switch_addr: 'X4',
        low_threshold: 150,
        enabled: true,
      },
    ],
    suggested_faults: [
      {
        id: 'fault_hl_stuck_low',
        name: 'High-Level Switch Stuck Low (X5=0)',
        target_addr: 'X5',
        kind: 'stuck_low',
        enabled: false,
        description: 'Simulates failed high-level float switch to test overfill software interlock.',
      },
      {
        id: 'fault_level_wirebreak',
        name: '4-20mA Level Transmitter Wire Break (D20=0)',
        target_addr: 'D20',
        kind: 'wire_break',
        enabled: false,
        description: 'Drops analog level signal D20 to 0 (open circuit fault).',
      },
      {
        id: 'fault_inlet_stuck',
        name: 'Inlet Valve Stuck Closed (X2=0)',
        target_addr: 'X2',
        kind: 'fail_to_start',
        enabled: false,
        description: 'Valve fails to reach open limit switch after Y0 command.',
      },
      {
        id: 'fault_level_drift',
        name: 'Level Sensor Positive Drift (+80 L)',
        target_addr: 'D20',
        kind: 'analog_drift',
        param: 80,
        enabled: false,
        description: 'Adds +80 L calibration offset to D20 to test alarm margins.',
      },
    ],
    suggested_invariants: [
      {
        name: 'Tank Overfill Protection',
        expression: 'D20 <= 960',
        description: 'Tank level must never exceed 960 L safety ceiling.',
        severity: 'critical',
        stop_on_violation: false,
      },
      {
        name: 'Inlet/Outlet Simultaneous Open Guard',
        expression: 'NOT (Y0 AND Y1)',
        description: 'Inlet and drain valves should not open concurrently during fill phase.',
        severity: 'warning',
        stop_on_violation: false,
      },
    ],
    watch_channels: ['X0', 'X2', 'X4', 'X5', 'Y0', 'Y1', 'D20', 'T0'],
  },
  conveyor_diverter: {
    id: 'conveyor_diverter',
    name: 'Conveyor Belt & Pneumatic Diverter',
    description:
      'Belt Drive Y0 ramps conveyor speed D30 (m/min) with running feedback X2; Diverter Solenoid Y1 actuates extend limit X3 (150 ms) with Jam Photoeye X4 fault testing.',
    actuator_loops: [
      {
        id: 'belt_drive',
        name: 'Conveyor VFD Y0 -> Running Feedback X2',
        command_addr: 'Y0',
        feedback_addr: 'X2',
        delay_ms: 200,
        enabled: true,
      },
      {
        id: 'diverter_cyl',
        name: 'Diverter Solenoid Y1 -> Extended Limit X3',
        command_addr: 'Y1',
        feedback_addr: 'X3',
        delay_ms: 150,
        enabled: true,
      },
    ],
    analog_loops: [
      {
        id: 'belt_speed',
        name: 'Conveyor Belt Speed',
        unit: 'm/min',
        drive_addr: 'Y0',
        target_addr: 'D30',
        rate_per_sec: 40,
        decay_per_sec: 35,
        min_val: 0,
        max_val: 120,
        ambient_val: 0,
        current_val: 0,
        enabled: true,
      },
    ],
    suggested_faults: [
      {
        id: 'fault_jam_sensor',
        name: 'Conveyor Jam Photoeye Blocked (X4=1)',
        target_addr: 'X4',
        kind: 'stuck_high',
        enabled: false,
        description: 'Simulates carton jam continuously blocking downstream photoeye X4.',
      },
      {
        id: 'fault_diverter_jam',
        name: 'Diverter Cylinder Stuck Retracted (X3=0)',
        target_addr: 'X3',
        kind: 'fail_to_start',
        enabled: false,
        description: 'Simulates air pressure loss preventing diverter extension.',
      },
      {
        id: 'fault_estop_conv',
        name: 'Pull-Cord E-Stop Active (X5=1)',
        target_addr: 'X5',
        kind: 'estop_trip',
        enabled: false,
        description: 'Trips pull-cord emergency stop on X5.',
      },
    ],
    suggested_invariants: [
      {
        name: 'Pull-Cord E-Stop Halts Belt',
        expression: 'NOT (X5 AND Y0)',
        description: 'Belt drive Y0 must de-energize whenever pull-cord E-Stop X5 is tripped.',
        severity: 'critical',
        stop_on_violation: false,
      },
    ],
    watch_channels: ['X0', 'X2', 'X3', 'X4', 'X5', 'Y0', 'Y1', 'D30'],
  },
};

export function getPlantTwinPresets(): PlantTwinPreset[] {
  return Object.values(PLANT_PRESETS).map((p) => JSON.parse(JSON.stringify(p)) as PlantTwinPreset);
}

export function loadPlantTwinPreset(
  sess: SimulatorSession,
  presetId: PlantTwinPresetId,
  options: { apply_suggested_invariants?: boolean; source?: 'mcp' | 'workbench' | 'engine' } = {},
): PlantTwinState {
  const preset = PLANT_PRESETS[presetId];
  if (!preset) {
    throw new FileTransformError(
      `Unknown plant twin preset "${presetId}". Supported presets: ${Object.keys(PLANT_PRESETS).join(', ')}`,
    );
  }
  const cloned = JSON.parse(JSON.stringify(preset)) as PlantTwinPreset;
  sess.verification.plant = {
    preset_id: cloned.id,
    preset_name: cloned.name,
    enabled: true,
    actuator_loops: cloned.actuator_loops.map((l) => ({
      ...l,
      current_state: false,
      pending_target: false,
      elapsed_delay_ms: 0,
    })),
    analog_loops: cloned.analog_loops,
    faults: cloned.suggested_faults.map((f) => ({
      ...f,
      injected_at: new Date().toISOString(),
      delay_queue: [],
    })),
  };

  // Seed initial analog loop register values immediately
  for (const al of sess.verification.plant.analog_loops) {
    if (al.enabled && !sess.forcedWords.has(al.target_addr.toUpperCase())) {
      sess.words.set(al.target_addr.toUpperCase(), Math.round(al.current_val));
    }
    if (al.low_switch_addr && al.low_threshold !== undefined) {
      sess.bits.set(al.low_switch_addr.toUpperCase(), al.current_val <= al.low_threshold);
    }
    if (al.high_switch_addr && al.high_threshold !== undefined) {
      sess.bits.set(al.high_switch_addr.toUpperCase(), al.current_val >= al.high_threshold);
    }
  }

  // Merge suggested watch channels into default watch list
  const existingWatch = new Set(sess.watchLists.get('default') ?? []);
  for (const ch of cloned.watch_channels) existingWatch.add(ch);
  sess.watchLists.set('default', [...existingWatch]);

  if (options.apply_suggested_invariants !== false) {
    for (const inv of cloned.suggested_invariants) {
      const exists = sess.verification.invariants.some(
        (r) => r.name.toLowerCase() === inv.name.toLowerCase() || r.expression === inv.expression,
      );
      if (!exists) {
        addSafetyInvariant(sess, inv, options.source ?? 'engine');
      }
    }
  }

  emitSimEvent({
    kind: 'plant_updated',
    session_id: sess.session_id,
    source: options.source ?? 'workbench',
    severity: 'info',
    summary: `Loaded virtual plant preset: ${cloned.name}`,
    data: { preset_id: cloned.id },
  });

  return sess.verification.plant;
}

// =============================================================================
// 4. Deterministic Per-Scan Plant Physics & Fault Injection
// =============================================================================

function normDev(addr: string): string {
  return addr.trim().toUpperCase();
}

function isBitLikeAddr(addr: string): boolean {
  return /^(X|Y|M|S|SM)\d+$/i.test(addr.trim());
}

export function applyPlantTwinPreScan(sess: SimulatorSession): void {
  const plant = sess.verification.plant;
  if (!plant.enabled && plant.faults.every((f) => !f.enabled)) return;

  for (const fault of plant.faults) {
    if (!fault.enabled) continue;
    const addr = normDev(fault.target_addr);
    if (isBitLikeAddr(addr)) {
      if (sess.forcedBits.has(addr)) continue;
      if (fault.kind === 'stuck_high' || fault.kind === 'estop_trip') {
        sess.bits.set(addr, true);
      } else if (fault.kind === 'stuck_low' || fault.kind === 'wire_break' || fault.kind === 'fail_to_start') {
        sess.bits.set(addr, false);
      } else if (fault.kind === 'chatter') {
        sess.bits.set(addr, sess.scan_count % 2 === 0);
      } else if (fault.kind === 'delay') {
        const delayScans = Math.max(1, Math.min(50, Math.round((fault.param ?? 300) / Math.max(1, sess.scan_interval_ms))));
        const q = fault.delay_queue ?? (fault.delay_queue = []);
        q.push(sess.bits.get(addr) ?? false);
        if (q.length > delayScans) {
          sess.bits.set(addr, Boolean(q.shift()));
        }
      }
    } else {
      if (sess.forcedWords.has(addr)) continue;
      if (fault.kind === 'wire_break' || fault.kind === 'stuck_low') {
        sess.words.set(addr, 0);
      } else if (fault.kind === 'stuck_high') {
        sess.words.set(addr, Math.trunc(fault.param ?? 4095));
      } else if (fault.kind === 'analog_drift') {
        const cur = sess.words.get(addr) ?? 0;
        // Apply deterministic drift offset relative to analog loop if present
        const loop = plant.analog_loops.find((a) => normDev(a.target_addr) === addr);
        const base = loop ? Math.round(loop.current_val) : cur;
        sess.words.set(addr, Math.round(base + (fault.param ?? 50)));
      }
    }
  }
}

export function applyPlantTwinPostScan(sess: SimulatorSession): void {
  const plant = sess.verification.plant;
  if (!plant.enabled) return;
  const dtMs = Math.max(1, sess.scan_interval_ms);
  const dtSec = dtMs / 1000;

  // 1. Actuator-to-feedback loops (PLC output -> delayed limit switch / aux contact)
  for (const loop of plant.actuator_loops) {
    if (!loop.enabled) continue;
    const cmdAddr = normDev(loop.command_addr);
    const fbAddr = normDev(loop.feedback_addr);
    const rawCmd = sess.bits.get(cmdAddr) ?? false;
    const desired = loop.invert ? !rawCmd : rawCmd;

    if (loop.current_state === undefined) loop.current_state = false;
    if (loop.pending_target === undefined) loop.pending_target = desired;
    if (loop.elapsed_delay_ms === undefined) loop.elapsed_delay_ms = 0;

    if (desired !== loop.current_state) {
      if (desired !== loop.pending_target) {
        loop.pending_target = desired;
        loop.elapsed_delay_ms = 0;
      }
      loop.elapsed_delay_ms += dtMs;
      if (loop.elapsed_delay_ms >= Math.max(0, loop.delay_ms)) {
        loop.current_state = desired;
        loop.elapsed_delay_ms = 0;
      }
    } else {
      loop.pending_target = desired;
      loop.elapsed_delay_ms = 0;
    }

    const activeFail = plant.faults.find(
      (f) => f.enabled && normDev(f.target_addr) === fbAddr && (f.kind === 'fail_to_start' || f.kind === 'stuck_low'),
    );
    const fbVal = activeFail ? false : loop.current_state;

    if (!sess.forcedBits.has(fbAddr)) {
      sess.bits.set(fbAddr, fbVal);
    }
    if (loop.nc_feedback_addr) {
      const ncAddr = normDev(loop.nc_feedback_addr);
      if (!sess.forcedBits.has(ncAddr)) {
        sess.bits.set(ncAddr, !fbVal);
      }
    }
  }

  // 2. First-order analog process loops (Tank level, motor RPM, oven temperature)
  for (const loop of plant.analog_loops) {
    if (!loop.enabled) continue;
    const driveAddr = normDev(loop.drive_addr);
    const targetAddr = normDev(loop.target_addr);

    let driveFactor = 0;
    if (isBitLikeAddr(driveAddr)) {
      driveFactor = (sess.bits.get(driveAddr) ?? false) ? 1 : 0;
    } else {
      const w = sess.words.get(driveAddr) ?? 0;
      driveFactor = Math.max(-1, Math.min(1, w / 1000));
    }

    let drainFactor = 0;
    if (loop.drain_addr) {
      const drainAddr = normDev(loop.drain_addr);
      if (isBitLikeAddr(drainAddr)) {
        drainFactor = (sess.bits.get(drainAddr) ?? false) ? 1 : 0;
      } else {
        drainFactor = Math.max(0, Math.min(1, (sess.words.get(drainAddr) ?? 0) / 1000));
      }
    }

    let next = loop.current_val;
    next += driveFactor * loop.rate_per_sec * dtSec;
    if (drainFactor > 0) {
      next -= drainFactor * (loop.drain_rate_per_sec ?? loop.rate_per_sec) * dtSec;
    }
    if (driveFactor === 0 && loop.decay_per_sec > 0) {
      const diff = next - loop.ambient_val;
      const step = loop.decay_per_sec * dtSec;
      if (Math.abs(diff) <= step) next = loop.ambient_val;
      else next -= Math.sign(diff) * step;
    }
    next = Math.max(loop.min_val, Math.min(loop.max_val, next));
    loop.current_val = Math.round(next * 100) / 100;

    if (!sess.forcedWords.has(targetAddr)) {
      sess.words.set(targetAddr, Math.round(loop.current_val));
    }

    if (loop.high_switch_addr && loop.high_threshold !== undefined) {
      const hiAddr = normDev(loop.high_switch_addr);
      if (!sess.forcedBits.has(hiAddr)) {
        sess.bits.set(hiAddr, loop.current_val >= loop.high_threshold);
      }
    }
    if (loop.low_switch_addr && loop.low_threshold !== undefined) {
      const loAddr = normDev(loop.low_switch_addr);
      if (!sess.forcedBits.has(loAddr)) {
        sess.bits.set(loAddr, loop.current_val <= loop.low_threshold);
      }
    }
  }

  // 3. Re-assert active sensor faults on top of updated plant values so monitors & next scan see exact faulted state
  applyPlantTwinPreScan(sess);
}

// =============================================================================
// 5. Continuous Safety Invariants
// =============================================================================

let nextInvId = 1;

export function addSafetyInvariant(
  sess: SimulatorSession,
  input: {
    id?: string;
    name: string;
    expression: string;
    description?: string;
    severity?: 'critical' | 'warning';
    stop_on_violation?: boolean;
    enabled?: boolean;
  },
  source: 'mcp' | 'workbench' | 'engine' = 'workbench',
): SafetyInvariantRule {
  const expr = input.expression.trim();
  if (!expr) throw new FileTransformError('Safety invariant expression must be non-empty');
  const id = input.id?.trim() || `inv_${nextInvId++}`;
  const existingIdx = sess.verification.invariants.findIndex((r) => r.id === id);
  const rule: SafetyInvariantRule = {
    id,
    name: input.name.trim() || `Invariant ${id}`,
    expression: expr,
    description: input.description?.trim(),
    severity: input.severity ?? 'critical',
    stop_on_violation: Boolean(input.stop_on_violation),
    enabled: input.enabled !== false,
    checked_scans: 0,
    violation_count: 0,
    last_violated_scan: null,
    violations: [],
  };
  if (existingIdx !== -1) {
    sess.verification.invariants[existingIdx] = rule;
  } else {
    sess.verification.invariants.push(rule);
  }
  emitSimEvent({
    kind: 'invariant_changed',
    session_id: sess.session_id,
    source,
    severity: 'info',
    summary: `Registered safety invariant "${rule.name}": ${rule.expression}`,
    data: { id: rule.id, expression: rule.expression },
  });
  return rule;
}

export function evaluateSafetyInvariants(
  sess: SimulatorSession,
  evalExpr: (sess: SimulatorSession, expr: string) => boolean,
): { violated: boolean; shouldStop: boolean; triggered: SafetyInvariantRule[] } {
  const triggered: SafetyInvariantRule[] = [];
  let shouldStop = false;

  for (const rule of sess.verification.invariants) {
    if (!rule.enabled) continue;
    rule.checked_scans += 1;
    let ok = true;
    try {
      ok = evalExpr(sess, rule.expression);
    } catch {
      ok = false;
    }
    if (!ok) {
      rule.violation_count += 1;
      rule.last_violated_scan = sess.scan_count;
      const snap: Record<string, boolean | number> = {};
      for (const [k, v] of sess.bits.entries()) {
        if (v && !k.startsWith('M10') && !k.startsWith('SM')) snap[k] = v;
      }
      for (const [k, v] of sess.words.entries()) {
        if (v !== 0 && !k.startsWith('D101') && !k.startsWith('SR41')) snap[k] = v;
      }
      rule.violations.push({
        scan: sess.scan_count,
        elapsed_ms: sess.elapsed_ms,
        timestamp: new Date().toISOString(),
        snapshot: snap,
      });
      if (rule.violations.length > 50) rule.violations.shift();
      triggered.push(rule);
      if (rule.stop_on_violation) shouldStop = true;

      emitSimEvent({
        kind: 'invariant_violation',
        session_id: sess.session_id,
        source: 'engine',
        severity: rule.severity === 'critical' ? 'critical' : 'warning',
        summary: `Safety invariant breached at scan #${sess.scan_count}: ${rule.name} (${rule.expression})`,
        data: { id: rule.id, name: rule.name, scan: sess.scan_count, stop_triggered: rule.stop_on_violation },
      });
    }
  }

  return { violated: triggered.length > 0, shouldStop, triggered };
}

// =============================================================================
// 6. Execution Coverage Inventory & Reporting
// =============================================================================

function normPouLang(lang: string): 'LD' | 'ST' | 'IL' | 'SFC' | 'FBD' {
  const u = String(lang ?? '').trim().toUpperCase();
  if (u === '1' || u === 'LD') return 'LD';
  if (u === '2' || u === 'ST') return 'ST';
  if (u === '3' || u === 'IL') return 'IL';
  if (u === '4' || u === 'SFC') return 'SFC';
  if (u === '5' || u === 'FBD') return 'FBD';
  return 'LD';
}

export function seedCoverageInventory(sess: SimulatorSession): void {
  const cov = sess.verification.coverage;
  cov.ldRungs.clear();
  cov.stBranches.clear();
  cov.sfcSteps.clear();
  cov.sfcTransitions.clear();
  cov.fbdBlocks.clear();

  for (const pou of sess.pouPrograms) {
    const lang = normPouLang(pou.lang);
    if (lang === 'LD' || lang === 'IL') {
      for (const net of pou.networks) {
        const key = `${pou.name}#${net.index}`;
        cov.ldRungs.set(key, {
          pou: pou.name,
          network_index: net.index,
          net_id: net.net_id,
          label: net.label,
          evaluated: 0,
          energized: 0,
        });
      }
    } else if (lang === 'ST') {
      const lines = pou.stCode.split(/\r?\n/);
      lines.forEach((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('(*')) return;
        const up = trimmed.toUpperCase();
        if (up.startsWith('IF ') && up.endsWith(' THEN')) {
          cov.stBranches.set(`${pou.name}:L${idx + 1}:T`, {
            pou: pou.name,
            branch_id: `L${idx + 1}:TRUE`,
            kind: 'if_true',
            label: `Line ${idx + 1}: ${trimmed.slice(0, 60)}`,
            hits: 0,
          });
          cov.stBranches.set(`${pou.name}:L${idx + 1}:F`, {
            pou: pou.name,
            branch_id: `L${idx + 1}:FALSE`,
            kind: 'if_false',
            label: `Line ${idx + 1} (false path): ${trimmed.slice(0, 50)}`,
            hits: 0,
          });
        } else if (up.includes(':=')) {
          cov.stBranches.set(`${pou.name}:L${idx + 1}:S`, {
            pou: pou.name,
            branch_id: `L${idx + 1}:STMT`,
            kind: 'stmt',
            label: `Line ${idx + 1}: ${trimmed.slice(0, 60)}`,
            hits: 0,
          });
        }
      });
    } else if (lang === 'SFC' && pou.sfcChart) {
      for (const step of pou.sfcChart.steps) {
        cov.sfcSteps.set(`${pou.name}:${step.name}`, {
          pou: pou.name,
          step: step.name,
          entries: 0,
          active_scans: 0,
        });
      }
      for (const tr of pou.sfcChart.transitions) {
        cov.sfcTransitions.set(`${pou.name}:${tr.name}`, {
          pou: pou.name,
          transition: tr.name,
          fired: 0,
        });
      }
    } else if (lang === 'FBD' && pou.fbdDiagram) {
      for (const blk of pou.fbdDiagram.blocks) {
        cov.fbdBlocks.set(`${pou.name}:${blk.id}`, {
          pou: pou.name,
          block_id: blk.id,
          op: blk.op,
          evaluations: 0,
        });
      }
    }
  }
}

export function recordLdRungCoverage(
  sess: SimulatorSession,
  pouName: string,
  networkIndex: number,
  netId: string,
  label: string,
  energized: boolean,
): void {
  const key = `${pouName}#${networkIndex}`;
  let entry = sess.verification.coverage.ldRungs.get(key);
  if (!entry) {
    entry = { pou: pouName, network_index: networkIndex, net_id: netId, label, evaluated: 0, energized: 0 };
    sess.verification.coverage.ldRungs.set(key, entry);
  }
  entry.evaluated += 1;
  if (energized) entry.energized += 1;
}

export function recordStExecutionCoverage(
  sess: SimulatorSession,
  pouName: string,
  outputsWritten: Record<string, boolean | number>,
  statementsExecuted: number,
): void {
  if (statementsExecuted <= 0) return;
  const writtenKeys = new Set(Object.keys(outputsWritten).map((k) => k.toUpperCase()));
  for (const entry of sess.verification.coverage.stBranches.values()) {
    if (entry.pou !== pouName) continue;
    if (entry.kind === 'stmt') {
      const m = /:\s*([A-Za-z_][A-Za-z0-9_.\[\]]*)\s*:=/.exec(entry.label);
      if (m) {
        const lhs = m[1].toUpperCase();
        if (writtenKeys.has(lhs)) {
          entry.hits += 1;
        }
      }
    }
  }
}

export function recordStBranchCoverage(
  sess: SimulatorSession,
  pouName: string,
  condText: string,
  branchTaken: boolean,
): void {
  const needle = condText.trim().slice(0, 30).toUpperCase();
  for (const entry of sess.verification.coverage.stBranches.values()) {
    if (entry.pou !== pouName) continue;
    if (entry.kind === 'if_true' && branchTaken && entry.label.toUpperCase().includes(needle)) {
      entry.hits += 1;
      return;
    }
    if (entry.kind === 'if_false' && !branchTaken && entry.label.toUpperCase().includes(needle)) {
      entry.hits += 1;
      return;
    }
  }
}

export function recordSfcCoverage(
  sess: SimulatorSession,
  pouName: string,
  activeSteps: string[],
  transitionsFired: string[],
): void {
  for (const step of activeSteps) {
    const key = `${pouName}:${step}`;
    const entry = sess.verification.coverage.sfcSteps.get(key);
    if (entry) {
      entry.active_scans += 1;
      if (entry.entries === 0) entry.entries = 1;
    }
  }
  const pou = sess.pouPrograms.find((p) => p.name === pouName);
  for (const tr of transitionsFired) {
    const key = `${pouName}:${tr}`;
    const entry = sess.verification.coverage.sfcTransitions.get(key);
    if (entry) entry.fired += 1;
    const trDef = pou?.sfcChart?.transitions.find((t) => t.name === tr);
    if (trDef) {
      for (const srcStep of trDef.from) {
        const sEntry = sess.verification.coverage.sfcSteps.get(`${pouName}:${srcStep}`);
        if (sEntry) {
          sEntry.active_scans = Math.max(1, sEntry.active_scans);
          sEntry.entries = Math.max(1, sEntry.entries);
        }
      }
    }
  }
}

export function recordFbdCoverage(sess: SimulatorSession, pouName: string, blockIds: string[]): void {
  for (const bid of blockIds) {
    const key = `${pouName}:${bid}`;
    const entry = sess.verification.coverage.fbdBlocks.get(key);
    if (entry) entry.evaluations += 1;
  }
}

export function buildCoverageSummary(sess: SimulatorSession) {
  const cov = sess.verification.coverage;
  const ldAll = [...cov.ldRungs.values()];
  const stAll = [...cov.stBranches.values()];
  const sfcStepsAll = [...cov.sfcSteps.values()];
  const sfcTransAll = [...cov.sfcTransitions.values()];
  const fbdAll = [...cov.fbdBlocks.values()];

  const ldCovered = ldAll.filter((r) => r.energized > 0).length;
  const ldEvaluated = ldAll.filter((r) => r.evaluated > 0).length;
  const stCovered = stAll.filter((b) => b.hits > 0).length;
  const sfcStepsCovered = sfcStepsAll.filter((s) => s.active_scans > 0).length;
  const sfcTransCovered = sfcTransAll.filter((t) => t.fired > 0).length;
  const fbdCovered = fbdAll.filter((b) => b.evaluations > 0).length;

  const totalItems = ldAll.length + stAll.length + sfcStepsAll.length + sfcTransAll.length + fbdAll.length;
  const coveredItems = ldCovered + stCovered + sfcStepsCovered + sfcTransCovered + fbdCovered;
  const coveragePercent = totalItems > 0 ? Math.round((coveredItems / totalItems) * 1000) / 10 : 100;

  const byPou = new Map<string, { pou: string; lang: string; total: number; covered: number; evaluated: number; percent: number }>();
  for (const p of sess.pouPrograms) {
    byPou.set(p.name, { pou: p.name, lang: normPouLang(p.lang), total: 0, covered: 0, evaluated: 0, percent: 100 });
  }
  for (const r of ldAll) {
    const row = byPou.get(r.pou);
    if (!row) continue;
    row.total += 1;
    if (r.evaluated > 0) row.evaluated += 1;
    if (r.energized > 0) row.covered += 1;
  }
  for (const b of stAll) {
    const row = byPou.get(b.pou);
    if (!row) continue;
    row.total += 1;
    if (b.hits > 0) {
      row.covered += 1;
      row.evaluated += 1;
    }
  }
  for (const s of sfcStepsAll) {
    const row = byPou.get(s.pou);
    if (!row) continue;
    row.total += 1;
    if (s.active_scans > 0) {
      row.covered += 1;
      row.evaluated += 1;
    }
  }
  for (const t of sfcTransAll) {
    const row = byPou.get(t.pou);
    if (!row) continue;
    row.total += 1;
    if (t.fired > 0) {
      row.covered += 1;
      row.evaluated += 1;
    }
  }
  for (const b of fbdAll) {
    const row = byPou.get(b.pou);
    if (!row) continue;
    row.total += 1;
    if (b.evaluations > 0) {
      row.covered += 1;
      row.evaluated += 1;
    }
  }
  for (const row of byPou.values()) {
    row.percent = row.total > 0 ? Math.round((row.covered / row.total) * 1000) / 10 : 100;
  }

  const uncoveredItems: Array<{ pou: string; kind: string; item: string; reason: string }> = [];
  for (const r of ldAll) {
    if (r.energized === 0) {
      uncoveredItems.push({
        pou: r.pou,
        kind: 'LD_RUNG',
        item: `Network #${r.network_index} (${r.net_id || r.label || 'unnamed'})`,
        reason: r.evaluated > 0 ? 'Evaluated but never energized TRUE' : 'Never executed (inactive or skipped)',
      });
    }
  }
  for (const b of stAll) {
    if (b.hits === 0) {
      uncoveredItems.push({
        pou: b.pou,
        kind: b.kind === 'stmt' ? 'ST_STMT' : 'ST_BRANCH',
        item: b.label,
        reason: 'Never taken during simulation',
      });
    }
  }
  for (const s of sfcStepsAll) {
    if (s.active_scans === 0) {
      uncoveredItems.push({ pou: s.pou, kind: 'SFC_STEP', item: s.step, reason: 'Step never became active' });
    }
  }
  for (const t of sfcTransAll) {
    if (t.fired === 0) {
      uncoveredItems.push({ pou: t.pou, kind: 'SFC_TRANSITION', item: t.transition, reason: 'Transition never fired' });
    }
  }
  for (const b of fbdAll) {
    if (b.evaluations === 0) {
      uncoveredItems.push({ pou: b.pou, kind: 'FBD_BLOCK', item: `${b.block_id} (${b.op})`, reason: 'Block never executed' });
    }
  }

  return {
    coverage_percent: coveragePercent,
    total_items: totalItems,
    covered_items: coveredItems,
    breakdown: {
      ld_rungs: { total: ldAll.length, evaluated: ldEvaluated, energized: ldCovered },
      st_branches: { total: stAll.length, covered: stCovered },
      sfc_steps: { total: sfcStepsAll.length, covered: sfcStepsCovered },
      sfc_transitions: { total: sfcTransAll.length, covered: sfcTransCovered },
      fbd_blocks: { total: fbdAll.length, covered: fbdCovered },
    },
    by_pou: [...byPou.values()],
    ld_rungs: ldAll,
    st_branches: stAll,
    uncovered_items: uncoveredItems.slice(0, 100),
  };
}

// =============================================================================
// 7. Pre-Download Static Safety Audit & Double-Coil Detector
// =============================================================================

export function runPreDownloadSafetyAudit(sess: SimulatorSession): PreDownloadSafetyAudit {
  const coilWriters = new Map<string, Array<{ pou: string; location: string; instruction: string }>>();

  const addWriter = (addr: string, pou: string, location: string, instruction: string) => {
    const key = normDev(addr);
    if (!/^(Y|M|S|SM)\d+$/i.test(key)) return;
    const list = coilWriters.get(key) ?? [];
    list.push({ pou, location, instruction });
    coilWriters.set(key, list);
  };

  for (const pou of sess.pouPrograms) {
    const lang = normPouLang(pou.lang);
    if (lang === 'LD' || lang === 'IL') {
      for (const net of pou.networks) {
        for (const instr of net.il) {
          const [rawOp, args] = instr;
          const op = rawOp.toUpperCase();
          if (op === 'OUT' && args.length > 0) {
            addWriter(args[0], pou.name, `Network #${net.index}`, `OUT ${args[0]}`);
          }
        }
      }
    } else if (lang === 'ST') {
      const lines = pou.stCode.split(/\r?\n/);
      let blockDepth = 0;
      const conditionalWritersInPou = new Set<string>();
      lines.forEach((line, idx) => {
        const clean = line.replace(/\/\/.*$/, '').replace(/\(\*[\s\S]*?\*\)/g, '').trim();
        const upper = clean.toUpperCase();
        if (/^(END_IF|END_CASE)\b/.test(upper)) {
          blockDepth = Math.max(0, blockDepth - 1);
          return;
        }
        if (/^(IF|CASE)\b/.test(upper)) {
          blockDepth += 1;
          return;
        }
        const m = /^([YMS]\d+)\s*:=/i.exec(clean);
        if (m) {
          const key = normDev(m[1]);
          if (blockDepth > 0) {
            if (!conditionalWritersInPou.has(key)) {
              conditionalWritersInPou.add(key);
              addWriter(key, pou.name, `Line ${idx + 1} (conditional)`, clean.slice(0, 40));
            }
          } else {
            addWriter(key, pou.name, `Line ${idx + 1}`, clean.slice(0, 40));
          }
        }
      });
    }
  }

  const doubleCoils: DoubleCoilFinding[] = [];
  for (const [address, occurrences] of coilWriters.entries()) {
    if (occurrences.length > 1) {
      doubleCoils.push({ address, occurrences });
    }
  }

  const activeForcesCount = sess.forcedBits.size + sess.forcedWords.size;
  const activeFaultsCount = sess.verification.plant.faults.filter((f) => f.enabled).length;
  const criticalViolationsCount = sess.verification.invariants
    .filter((r) => r.severity === 'critical')
    .reduce((acc, r) => acc + r.violation_count, 0);
  const warningViolationsCount = sess.verification.invariants
    .filter((r) => r.severity === 'warning')
    .reduce((acc, r) => acc + r.violation_count, 0);
  const cov = buildCoverageSummary(sess);

  const checks: SafetyAuditCheck[] = [];

  checks.push(
    doubleCoils.length === 0
      ? {
          id: 'double_coil',
          category: 'double_coil',
          status: 'pass',
          message: 'No duplicate OUT coil assignments detected across active POUs.',
        }
      : {
          id: 'double_coil',
          category: 'double_coil',
          status: 'fail',
          message: `Detected ${doubleCoils.length} double-coil output conflict(s): ${doubleCoils.map((d) => d.address).join(', ')}.`,
          remediation: 'Consolidate output logic into a single OUT coil or use explicit SET/RST latching.',
        },
  );

  checks.push(
    activeForcesCount === 0
      ? {
          id: 'active_forces',
          category: 'active_forces',
          status: 'pass',
          message: 'Zero active I/O forces remaining in simulator.',
        }
      : {
          id: 'active_forces',
          category: 'active_forces',
          status: 'warning',
          message: `${activeForcesCount} active I/O force(s) currently overriding PLC memory.`,
          remediation: 'Clear all I/O forces before signing off or downloading to hardware.',
        },
  );

  checks.push(
    activeFaultsCount === 0
      ? {
          id: 'active_faults',
          category: 'active_faults',
          status: 'pass',
          message: 'Zero virtual plant faults currently active.',
        }
      : {
          id: 'active_faults',
          category: 'active_faults',
          status: 'warning',
          message: `${activeFaultsCount} injected plant fault(s) still enabled.`,
          remediation: 'Clear injected faults and re-verify nominal startup before final sign-off.',
        },
  );

  checks.push(
    criticalViolationsCount === 0 && warningViolationsCount === 0
      ? {
          id: 'safety_invariants',
          category: 'safety_invariants',
          status: 'pass',
          message:
            sess.verification.invariants.length > 0
              ? `All ${sess.verification.invariants.length} safety invariant(s) held with 0 violations.`
              : 'No safety invariant violations recorded (consider adding critical interlock invariants).',
        }
      : {
          id: 'safety_invariants',
          category: 'safety_invariants',
          status: criticalViolationsCount > 0 ? 'fail' : 'warning',
          message: `${criticalViolationsCount} critical and ${warningViolationsCount} warning safety invariant violation(s) recorded.`,
          remediation: 'Inspect violation scan snapshots, fix interlocking logic, reset violations, and re-run FAT suite.',
        },
  );

  checks.push(
    sess.diagnostics.overrun_count === 0
      ? {
          id: 'watchdog_timing',
          category: 'watchdog_timing',
          status: 'pass',
          message: `Scan timing nominal (max ${sess.diagnostics.max_scan_ms.toFixed(2)} ms vs ${sess.scan_interval_ms} ms budget).`,
        }
      : {
          id: 'watchdog_timing',
          category: 'watchdog_timing',
          status: 'fail',
          message: `${sess.diagnostics.overrun_count} scan budget overrun(s) detected (max ${sess.diagnostics.max_scan_ms.toFixed(2)} ms).`,
          remediation: 'Optimize hot ST loops or split non-critical logic into slower periodic tasks.',
        },
  );

  checks.push(
    cov.coverage_percent >= 80 || cov.total_items === 0
      ? {
          id: 'coverage',
          category: 'coverage',
          status: 'pass',
          message: `Logic execution coverage is ${cov.coverage_percent}% (${cov.covered_items}/${cov.total_items} items exercised).`,
        }
      : {
          id: 'coverage',
          category: 'coverage',
          status: 'warning',
          message: `Logic execution coverage is ${cov.coverage_percent}% (${cov.uncovered_items.length} uncovered path(s)).`,
          remediation: 'Exercise uncovered rungs, ST branches, or SFC transitions in FAT scenarios before deployment.',
        },
  );

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warning');
  const verdict: PreDownloadSafetyAudit['verdict'] = hasFail ? 'FAIL' : hasWarn ? 'PASS_WITH_WARNINGS' : 'PASS';

  return {
    checked_at: new Date().toISOString(),
    project_path: sess.project_path,
    project_hash: sess.project_hash,
    model: sess.model,
    ready_for_download: !hasFail,
    verdict,
    double_coils: doubleCoils,
    active_forces_count: activeForcesCount,
    active_faults_count: activeFaultsCount,
    critical_violations_count: criticalViolationsCount,
    checks,
  };
}

// =============================================================================
// 8. Named State Snapshots & Side-by-Side Diff
// =============================================================================

export function captureSimSnapshot(
  sess: SimulatorSession,
  name: string,
  note?: string,
  source: 'mcp' | 'workbench' = 'workbench',
): SimStateSnapshot {
  const cleanName = name.trim();
  if (!cleanName) throw new FileTransformError('Snapshot name is required');
  if (sess.verification.snapshots.size >= 32 && !sess.verification.snapshots.has(cleanName)) {
    const oldest = sess.verification.snapshots.keys().next().value;
    if (oldest !== undefined) sess.verification.snapshots.delete(oldest);
  }

  const sfcActiveSteps: Record<string, string[]> = {};
  for (const [pouName, st] of sess.sfcStates.entries()) {
    sfcActiveSteps[pouName] = [...st.steps.entries()].filter(([, s]) => s.active).map(([k]) => k);
  }

  const snap: SimStateSnapshot = {
    name: cleanName,
    note: note?.trim() || undefined,
    captured_at: new Date().toISOString(),
    scan_count: sess.scan_count,
    elapsed_ms: sess.elapsed_ms,
    mode: sess.mode,
    bits: Object.fromEntries(sess.bits.entries()),
    words: Object.fromEntries(sess.words.entries()),
    timers: Object.fromEntries(
      [...sess.timers.entries()].map(([k, t]) => [k, { pv: t.pv, sv: t.sv, done: t.done, accMs: t.accMs, baseMs: t.baseMs }]),
    ),
    counters: Object.fromEntries(
      [...sess.counters.entries()].map(([k, c]) => [k, { pv: c.pv, sv: c.sv, done: c.done }]),
    ),
    forcedBits: Object.fromEntries(sess.forcedBits.entries()),
    forcedWords: Object.fromEntries(sess.forcedWords.entries()),
    sfcActiveSteps,
  };
  sess.verification.snapshots.set(cleanName, snap);
  emitSimEvent({
    kind: 'snapshot_changed',
    session_id: sess.session_id,
    source,
    severity: 'info',
    summary: `Captured state snapshot "${cleanName}" at scan #${sess.scan_count}`,
    data: { action: 'capture', name: cleanName, scan_count: sess.scan_count },
  });
  return snap;
}

export function restoreSimSnapshot(
  sess: SimulatorSession,
  name: string,
  source: 'mcp' | 'workbench' = 'workbench',
): SimStateSnapshot {
  const snap = sess.verification.snapshots.get(name.trim());
  if (!snap) throw new FileTransformError(`Snapshot "${name}" not found`);

  sess.scan_count = snap.scan_count;
  sess.elapsed_ms = snap.elapsed_ms;
  sess.bits = new Map(Object.entries(snap.bits));
  sess.words = new Map(Object.entries(snap.words));
  sess.forcedBits = new Map(Object.entries(snap.forcedBits));
  sess.forcedWords = new Map(Object.entries(snap.forcedWords));
  sess.timers = new Map(
    Object.entries(snap.timers).map(([k, t]) => [k, { ...t, prevIn: false }]),
  );
  sess.counters = new Map(
    Object.entries(snap.counters).map(([k, c]) => [k, { ...c, prevIn: false }]),
  );
  for (const [pouName, activeList] of Object.entries(snap.sfcActiveSteps)) {
    const st = sess.sfcStates.get(pouName);
    if (st) {
      const activeSet = new Set(activeList);
      for (const [stepName, stepState] of st.steps.entries()) {
        stepState.active = activeSet.has(stepName);
      }
    }
  }

  emitSimEvent({
    kind: 'snapshot_changed',
    session_id: sess.session_id,
    source,
    severity: 'info',
    summary: `Restored state snapshot "${snap.name}" (scan #${snap.scan_count})`,
    data: { action: 'restore', name: snap.name, scan_count: snap.scan_count },
  });
  return snap;
}

export function diffSimSnapshots(sess: SimulatorSession, fromName: string, toName: string) {
  const a = sess.verification.snapshots.get(fromName.trim());
  if (!a) throw new FileTransformError(`Snapshot "${fromName}" not found`);
  const b =
    toName.trim() === '__CURRENT__'
      ? {
          name: 'Current Live State',
          scan_count: sess.scan_count,
          elapsed_ms: sess.elapsed_ms,
          bits: Object.fromEntries(sess.bits.entries()),
          words: Object.fromEntries(sess.words.entries()),
          timers: Object.fromEntries([...sess.timers.entries()].map(([k, t]) => [k, { pv: t.pv, sv: t.sv, done: t.done }])),
          counters: Object.fromEntries([...sess.counters.entries()].map(([k, c]) => [k, { pv: c.pv, sv: c.sv, done: c.done }])),
        }
      : sess.verification.snapshots.get(toName.trim());
  if (!b) throw new FileTransformError(`Snapshot "${toName}" not found`);

  const bitsChanged: Array<{ address: string; before: boolean; after: boolean }> = [];
  const allBits = new Set([...Object.keys(a.bits), ...Object.keys(b.bits)]);
  for (const k of [...allBits].sort()) {
    const v1 = Boolean(a.bits[k]);
    const v2 = Boolean(b.bits[k]);
    if (v1 !== v2) bitsChanged.push({ address: k, before: v1, after: v2 });
  }

  const wordsChanged: Array<{ address: string; before: number; after: number; delta: number }> = [];
  const allWords = new Set([...Object.keys(a.words), ...Object.keys(b.words)]);
  for (const k of [...allWords].sort()) {
    const v1 = Number(a.words[k] ?? 0);
    const v2 = Number(b.words[k] ?? 0);
    if (v1 !== v2) wordsChanged.push({ address: k, before: v1, after: v2, delta: v2 - v1 });
  }

  const timersChanged: Array<{ address: string; before_pv: number; after_pv: number; before_done: boolean; after_done: boolean }> = [];
  const allTimers = new Set([...Object.keys(a.timers), ...Object.keys(b.timers)]);
  for (const k of [...allTimers].sort()) {
    const t1 = a.timers[k] ?? { pv: 0, done: false };
    const t2 = b.timers[k] ?? { pv: 0, done: false };
    if (t1.pv !== t2.pv || t1.done !== t2.done) {
      timersChanged.push({ address: k, before_pv: t1.pv, after_pv: t2.pv, before_done: t1.done, after_done: t2.done });
    }
  }

  const countersChanged: Array<{ address: string; before_pv: number; after_pv: number; before_done: boolean; after_done: boolean }> = [];
  const allCounters = new Set([...Object.keys(a.counters), ...Object.keys(b.counters)]);
  for (const k of [...allCounters].sort()) {
    const c1 = a.counters[k] ?? { pv: 0, done: false };
    const c2 = b.counters[k] ?? { pv: 0, done: false };
    if (c1.pv !== c2.pv || c1.done !== c2.done) {
      countersChanged.push({ address: k, before_pv: c1.pv, after_pv: c2.pv, before_done: c1.done, after_done: c2.done });
    }
  }

  return {
    from: a.name,
    to: b.name,
    scan_delta: b.scan_count - a.scan_count,
    elapsed_delta_ms: b.elapsed_ms - a.elapsed_ms,
    total_changes: bitsChanged.length + wordsChanged.length + timersChanged.length + countersChanged.length,
    bits_changed: bitsChanged,
    words_changed: wordsChanged,
    timers_changed: timersChanged,
    counters_changed: countersChanged,
  };
}

// =============================================================================
// 9. Power-Cycle (Warm / Cold Restart) & Retain Survival Auditor
// =============================================================================

export function executePowerCycleAudit(
  sess: SimulatorSession,
  mode: 'WARM' | 'COLD',
  host: VerificationHostOps,
  source: 'mcp' | 'workbench' = 'workbench',
): PowerCycleAuditResult {
  const preScan = sess.scan_count;
  const preBits = new Map<string, boolean>();
  const preWords = new Map<string, number>();
  const preTimers = new Map<string, number>();
  const preCounters = new Map<string, number>();

  for (const [k, v] of sess.bits.entries()) {
    if (v && !/^M100\d$|^M101\d$|^SM\d+$/i.test(k)) preBits.set(k, v);
  }
  for (const [k, v] of sess.words.entries()) {
    if (v !== 0 && !/^D101\d$|^D1220$|^SR41\d$/i.test(k)) preWords.set(k, v);
  }
  for (const [k, t] of sess.timers.entries()) {
    if (t.pv !== 0 || t.done) preTimers.set(k, t.pv);
  }
  for (const [k, c] of sess.counters.entries()) {
    if (c.pv !== 0 || c.done) preCounters.set(k, c.pv);
  }

  host.controlSimulator(sess.session_id, mode === 'WARM' ? 'WARM_RESET' : 'COLD_RESET');

  const survived: PowerCycleAuditResult['survived_devices'] = [];
  const reset: PowerCycleAuditResult['reset_devices'] = [];

  for (const [k, before] of preBits.entries()) {
    const after = sess.bits.get(k) ?? false;
    if (after === before) survived.push({ address: k, kind: 'bit', before, after });
    else reset.push({ address: k, kind: 'bit', before, after });
  }
  for (const [k, before] of preWords.entries()) {
    const after = sess.words.get(k) ?? 0;
    if (after === before) survived.push({ address: k, kind: 'word', before, after });
    else reset.push({ address: k, kind: 'word', before, after });
  }
  for (const [k, before] of preTimers.entries()) {
    const after = sess.timers.get(k)?.pv ?? 0;
    if (after === before) survived.push({ address: k, kind: 'timer', before, after });
    else reset.push({ address: k, kind: 'timer', before, after });
  }
  for (const [k, before] of preCounters.entries()) {
    const after = sess.counters.get(k)?.pv ?? 0;
    if (after === before) survived.push({ address: k, kind: 'counter', before, after });
    else reset.push({ address: k, kind: 'counter', before, after });
  }

  const audit: PowerCycleAuditResult = {
    mode,
    timestamp: new Date().toISOString(),
    pre_scan_count: preScan,
    first_scan_flag_m1002: Boolean(sess.bits.get('M1002')),
    first_scan_flag_sm402: Boolean(sess.bits.get('SM402') ?? sess.bits.get('M1002')),
    retained_count: survived.length,
    reset_count: reset.length,
    survived_devices: survived,
    reset_devices: reset,
  };
  sess.verification.lastPowerCycleAudit = audit;

  emitSimEvent({
    kind: 'power_cycle',
    session_id: sess.session_id,
    source,
    severity: 'info',
    summary: `${mode} RESTART completed: ${survived.length} device(s) retained, ${reset.length} reset (M1002=ON)`,
    data: { mode, retained_count: survived.length, reset_count: reset.length },
  });
  return audit;
}

// =============================================================================
// 10. Live Modbus RTU/TCP Register Table & Interactive Function Code Probe
// =============================================================================

export interface LiveModbusRow {
  device: string;
  symbol: string | null;
  data_type: 'bit' | 'word';
  function_code: number;
  pdu_address: number;
  pdu_hex: string;
  modbus_ref: string;
  value: boolean | number;
  forced: boolean;
  retained: boolean;
}

export function buildLiveModbusRegisterTable(sess: SimulatorSession): LiveModbusRow[] {
  const addrToSymbol = new Map<string, string>();
  for (const [name, entry] of sess.symbols.entries()) {
    if (entry.address) addrToSymbol.set(normDev(entry.address), name);
  }

  const devices = new Set<string>([
    'X0', 'X1', 'X2', 'X3', 'X4', 'X5', 'X6', 'X7',
    'Y0', 'Y1', 'Y2', 'Y3', 'Y4', 'Y5', 'Y6', 'Y7',
    'M0', 'M1', 'M2', 'M3', 'M10', 'M512',
    'D0', 'D1', 'D10', 'D20', 'D30', 'D100', 'D200',
    'T0', 'C0',
  ]);
  for (const k of addrToSymbol.keys()) devices.add(k);
  for (const k of sess.bits.keys()) {
    if (/^(X|Y|M|S)\d+$/i.test(k) && !/^M10\d\d$/i.test(k)) devices.add(k);
  }
  for (const k of sess.words.keys()) {
    if (/^D\d+$/i.test(k) && !/^D101\d$|^D1220$/i.test(k)) devices.add(k);
  }
  for (const k of sess.timers.keys()) devices.add(k);
  for (const k of sess.counters.keys()) devices.add(k);

  const rows: LiveModbusRow[] = [];
  for (const dev of [...devices].sort()) {
    try {
      const mapping = mapDevice(dev, sess.model);
      for (const acc of mapping.accesses) {
        const isBit = acc.data_type === 'bit';
        const value = isBit
          ? (sess.forcedBits.has(dev)
              ? Boolean(sess.forcedBits.get(dev))
              : /^T\d+$/i.test(dev)
                ? sess.timers.get(dev)?.done ?? false
                : /^C\d+$/i.test(dev)
                  ? sess.counters.get(dev)?.done ?? false
                  : sess.bits.get(dev) ?? false)
          : (sess.forcedWords.has(dev)
              ? sess.forcedWords.get(dev)!
              : /^T\d+$/i.test(dev)
                ? sess.timers.get(dev)?.pv ?? 0
                : /^C\d+$/i.test(dev)
                  ? sess.counters.get(dev)?.pv ?? 0
                  : sess.words.get(dev) ?? 0);
        const refPrefix = isBit ? (acc.function_code === 2 ? '1x' : '0x') : '4x';
        rows.push({
          device: dev,
          symbol: addrToSymbol.get(dev) ?? null,
          data_type: acc.data_type,
          function_code: acc.function_code,
          pdu_address: acc.pdu_address,
          pdu_hex: acc.pdu_hex,
          modbus_ref: `${refPrefix}:${acc.pdu_address + 1}`,
          value,
          forced: isBit ? sess.forcedBits.has(dev) : sess.forcedWords.has(dev),
          retained: isDeviceRetained(dev, sess.retainConfig),
        });
      }
    } catch {
      // Skip non-standard or unmapped devices
    }
  }
  return rows.slice(0, 120);
}

export function executeSimModbusProbe(
  sess: SimulatorSession,
  req: {
    function_code: number;
    device?: string;
    pdu_address?: number;
    count?: number;
    value?: number | boolean;
    values?: Array<number | boolean>;
    slave_id?: number;
  },
  host: VerificationHostOps,
  source: 'mcp' | 'workbench' = 'workbench',
) {
  const fc = Number(req.function_code);
  if (![1, 2, 3, 4, 5, 6, 15, 16].includes(fc)) {
    throw new FileTransformError(`Unsupported Modbus function code FC${fc}. Supported: 1, 2, 3, 4, 5, 6, 15, 16.`);
  }
  const slaveId = Math.max(1, Math.min(247, Number(req.slave_id ?? 1)));
  const count = Math.max(1, Math.min(32, Number(req.count ?? (req.values ? req.values.length : 1))));

  let startPdu: number;
  let primaryDevice: string | null = null;
  const isBitFc = [1, 2, 5, 15].includes(fc);

  if (req.device && req.device.trim()) {
    const mapped = mapDevice(req.device.trim(), sess.model);
    const chosen = mapped.accesses.find((a) => (isBitFc ? a.data_type === 'bit' : a.data_type === 'word')) ?? mapped.accesses[0];
    startPdu = chosen.pdu_address;
    primaryDevice = mapped.device;
  } else if (req.pdu_address !== undefined && Number.isFinite(Number(req.pdu_address))) {
    startPdu = Math.max(0, Math.min(0xffff, Math.trunc(Number(req.pdu_address))));
    const rev = reverseMapModbus(startPdu, fc, sess.model);
    primaryDevice = rev?.device ?? null;
  } else {
    throw new FileTransformError('Provide either a PLC device (e.g. D10, Y0) or a Modbus PDU address.');
  }

  const results: Array<{ pdu_address: number; pdu_hex: string; device: string | null; value: boolean | number }> = [];
  const isWrite = [5, 6, 15, 16].includes(fc);

  for (let i = 0; i < count; i++) {
    const pdu = startPdu + i;
    const pduHex = `0x${pdu.toString(16).toUpperCase().padStart(4, '0')}`;
    const rev = reverseMapModbus(pdu, fc, sess.model);
    const dev = rev?.device ?? (i === 0 ? primaryDevice : null);
    if (!dev) {
      throw new FileTransformError(`Modbus PDU ${pduHex} (FC${fc}) does not map to a valid ${sess.model} device.`);
    }

    if (isWrite) {
      const rawVal = req.values && req.values[i] !== undefined ? req.values[i] : req.value ?? 0;
      if (isBitFc) {
        const bVal = Boolean(rawVal && rawVal !== 0);
        host.writeBit(sess, dev, bVal);
        results.push({ pdu_address: pdu, pdu_hex: pduHex, device: dev, value: bVal });
      } else {
        const nVal = Math.trunc(Number(rawVal) || 0);
        host.writeWord(sess, dev, nVal);
        results.push({ pdu_address: pdu, pdu_hex: pduHex, device: dev, value: nVal });
      }
    } else {
      const val = isBitFc ? host.readBit(sess, dev) : host.readWord(sess, dev);
      results.push({ pdu_address: pdu, pdu_hex: pduHex, device: dev, value: val });
    }
  }

  const pduHex = `0x${startPdu.toString(16).toUpperCase().padStart(4, '0')}`;
  let requestHex = '';
  try {
    const planned = planModbusRequest({
      device: primaryDevice ?? results[0].device ?? 'D0',
      model: sess.model,
      operation: isWrite ? 'write' : 'read',
      slave_id: slaveId,
      count,
      value: Number(req.value ?? (req.values?.[0] ?? 0)),
    });
    requestHex = planned.rtu_hex;
  } catch {
    requestHex = `${slaveId.toString(16).padStart(2, '0')} ${fc.toString(16).padStart(2, '0')} ${pduHex}`.toUpperCase();
  }

  const responseBytes: number[] = [slaveId, fc];
  if (isWrite) {
    responseBytes.push((startPdu >>> 8) & 0xff, startPdu & 0xff);
    const v = fc === 5 ? (results[0].value ? 0xff00 : 0x0000) : fc === 6 ? Number(results[0].value) & 0xffff : count;
    responseBytes.push((v >>> 8) & 0xff, v & 0xff);
  } else if (isBitFc) {
    const byteCount = Math.ceil(results.length / 8);
    responseBytes.push(byteCount);
    for (let b = 0; b < byteCount; b++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) {
        const idx = b * 8 + bit;
        if (idx < results.length && results[idx].value) byte |= 1 << bit;
      }
      responseBytes.push(byte);
    }
  } else {
    responseBytes.push(results.length * 2);
    for (const r of results) {
      const w = Number(r.value) & 0xffff;
      responseBytes.push((w >>> 8) & 0xff, w & 0xff);
    }
  }
  const responseHex = responseBytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');

  const entry = {
    timestamp: new Date().toISOString(),
    function_code: fc,
    address: primaryDevice ?? pduHex,
    pdu_hex: pduHex,
    device: primaryDevice ?? results[0]?.device ?? null,
    values: results.map((r) => r.value),
    request_hex: requestHex,
    response_hex: responseHex,
    ok: true,
  };
  sess.verification.lastModbusHistory.unshift(entry);
  if (sess.verification.lastModbusHistory.length > 30) sess.verification.lastModbusHistory.pop();

  emitSimEvent({
    kind: 'modbus_probe',
    session_id: sess.session_id,
    source,
    severity: 'info',
    summary: `Modbus FC${String(fc).padStart(2, '0')} ${isWrite ? 'WRITE' : 'READ'} ${entry.device ?? pduHex} (${pduHex}) -> ${JSON.stringify(entry.values)}`,
    data: entry,
  });

  return {
    success: true,
    model: sess.model,
    slave_id: slaveId,
    function_code: fc,
    operation: isWrite ? 'write' : 'read',
    pdu_address: startPdu,
    pdu_hex: pduHex,
    values: results.map((r) => r.value),
    results,
    request_rtu_hex: requestHex,
    response_pdu_hex: responseHex,
  };
}

// =============================================================================
// 11. Portable FAT Test Suites (.fat.json) & Runner
// =============================================================================

export function listSavedFatSuites(): Array<{ path: string; name: string; suite?: FatSuiteDocument }> {
  const all = listAllFiles().filter((p) => p.endsWith('.fat.json'));
  return all.map((p) => {
    try {
      const parsed = JSON.parse(readFileBuffer(p).toString('utf-8')) as FatSuiteDocument;
      return { path: p, name: parsed.name || path.posix.basename(p), suite: parsed };
    } catch {
      return { path: p, name: path.posix.basename(p) };
    }
  });
}

export function saveFatSuiteToWorkspace(suite: FatSuiteDocument, fileName?: string): { path: string; suite: FatSuiteDocument } {
  const safeBase = (fileName || suite.id || suite.name || 'default_fat')
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/\.fat\.json$/i, '');
  const target = normalizeVirtualPath(`/workspace/tests/${safeBase}.fat.json`);
  const normalized: FatSuiteDocument = {
    schema_version: '1.0.0',
    id: suite.id || safeBase,
    name: suite.name || safeBase,
    description: suite.description,
    project_path: suite.project_path,
    plant_preset: suite.plant_preset ?? null,
    invariants: suite.invariants ?? [],
    scenarios: suite.scenarios ?? [],
  };
  writeFileBuffer(target, Buffer.from(JSON.stringify(normalized, null, 2), 'utf-8'), true);
  return { path: target, suite: normalized };
}

export function buildDefaultFatSuiteForSession(sess: SimulatorSession): FatSuiteDocument {
  const baseName = path.posix.basename(sess.project_path, '.isp');
  const hasMotorSymbols = sess.symbols.has('Motor_Run') || sess.bits.has('Y0') || sess.pouPrograms.some((p) => p.networks.length > 0);
  const scenarios: FatScenario[] = [
    {
      id: 'scn_cold_startup',
      name: 'Cold Startup & First-Scan Safe State',
      description: 'Verify PLC boots cleanly on cold restart with first-scan pulse M1002 and nominal scan timing.',
      steps: [
        { name: 'Cold reset PLC', action: 'cold_reset' },
        { name: 'Execute 5 initial scans', action: 'step', cycles: 5 },
        { name: 'Verify M1000 Always-ON & safety invariants', action: 'assert', expect: { M1000: true }, expect_invariants_clean: true, max_scan_ms: sess.scan_interval_ms },
      ],
    },
    {
      id: 'scn_io_stimulus',
      name: hasMotorSymbols ? 'Primary Input X0 Stimulus & Output Response' : 'Basic Logic Scan & Register Verification',
      description: 'Energize X0 input, step PLC scans, verify logic execution without invariant breach, then release X0.',
      steps: [
        { name: 'Cold reset', action: 'cold_reset' },
        { name: 'Energize X0 = ON', action: 'write', bits: { X0: true } },
        { name: 'Step 10 scans (1.0s)', action: 'step', cycles: 10 },
        { name: 'Confirm X0 read & invariants held', action: 'assert', expect: { X0: true }, expect_invariants_clean: true },
        { name: 'Release X0 = OFF', action: 'write', bits: { X0: false } },
        { name: 'Step 5 scans', action: 'step', cycles: 5 },
      ],
    },
    {
      id: 'scn_power_cycle_retain',
      name: 'Power-Cycle Warm Restart & Retain Memory Check',
      description: 'Write retained register D200 and non-retained D10, execute warm restart, confirm D200 survives while D10 resets.',
      steps: [
        { name: 'Cold reset', action: 'cold_reset' },
        { name: 'Seed D200=420 (retained) and D10=99 (volatile)', action: 'write', words: { D200: 420, D10: 99 } },
        { name: 'Warm restart (power loss)', action: 'warm_reset' },
        { name: 'Assert D200 retained & M1002 first-scan flag set', action: 'assert', expect: { D200: 420, M1002: true } },
      ],
    },
  ];

  return {
    schema_version: '1.0.0',
    id: `${baseName}_fat`,
    name: `${baseName} Commissioning FAT Suite`,
    description: `Automated Factory Acceptance Test suite for ${baseName} (${sess.model}).`,
    project_path: sess.project_path,
    plant_preset: (sess.verification.plant.preset_id as PlantTwinPresetId | null) ?? null,
    invariants: [
      {
        name: 'Forward/Reverse Mutual Exclusion',
        expression: 'NOT (Y0 AND Y1)',
        description: 'Ensure Y0 and Y1 never energize concurrently.',
        severity: 'critical',
        stop_on_violation: false,
      },
    ],
    scenarios,
  };
}

export function runFatSuite(
  sess: SimulatorSession,
  suite: FatSuiteDocument,
  host: VerificationHostOps,
  source: 'mcp' | 'workbench' = 'workbench',
): FatRunResult {
  const t0 = Date.now();
  if (suite.plant_preset) {
    loadPlantTwinPreset(sess, suite.plant_preset, { apply_suggested_invariants: false, source });
  }
  if (suite.invariants && suite.invariants.length > 0) {
    for (const inv of suite.invariants) {
      const exists = sess.verification.invariants.some((r) => r.expression === inv.expression);
      if (!exists) addSafetyInvariant(sess, inv, source);
    }
  }

  // Reset violation counters for a clean FAT run
  for (const inv of sess.verification.invariants) {
    inv.violation_count = 0;
    inv.violations = [];
    inv.last_violated_scan = null;
  }

  const scenarioResults: FatScenarioResult[] = [];

  for (const scenario of suite.scenarios) {
    const sT0 = Date.now();
    const stepResults: FatStepResult[] = [];
    let scenarioPassed = true;

    for (let i = 0; i < scenario.steps.length; i++) {
      const st = scenario.steps[i];
      const stepName = st.name || `${st.action} #${i + 1}`;
      try {
        if (st.action === 'cold_reset') {
          host.controlSimulator(sess.session_id, 'COLD_RESET');
        } else if (st.action === 'warm_reset') {
          executePowerCycleAudit(sess, 'WARM', host, source);
        } else if (st.action === 'load_plant_preset' && st.preset_id) {
          loadPlantTwinPreset(sess, st.preset_id, { apply_suggested_invariants: false, source });
        } else if (st.action === 'inject_fault' && st.fault) {
          const existing = sess.verification.plant.faults.find((f) => f.id === st.fault!.id);
          if (existing) {
            Object.assign(existing, st.fault, { enabled: true });
          } else {
            sess.verification.plant.faults.push({
              ...st.fault,
              enabled: true,
              injected_at: new Date().toISOString(),
              delay_queue: [],
            });
          }
        } else if (st.action === 'clear_faults') {
          for (const f of sess.verification.plant.faults) f.enabled = false;
        } else if (st.action === 'force') {
          host.forceAndWriteSimulator(sess.session_id, { force_bits: st.bits, force_words: st.words });
        } else if (st.action === 'unforce') {
          host.forceAndWriteSimulator(sess.session_id, { unforce: st.unforce_addrs ?? ['ALL'] });
        } else if (st.action === 'write') {
          host.forceAndWriteSimulator(sess.session_id, { bits: st.bits, words: st.words });
        } else if (st.action === 'step') {
          host.stepSimulator(sess.session_id, Math.max(1, Math.min(2000, st.cycles ?? 1)));
        } else if (st.action === 'step_until') {
          const cond = st.condition ?? 'TRUE';
          const maxC = Math.max(1, Math.min(2000, st.max_cycles ?? 200));
          let matched = false;
          for (let c = 0; c < maxC; c++) {
            host.stepSimulator(sess.session_id, 1);
            if (host.evaluateConditionExpr(sess, cond)) {
              matched = true;
              break;
            }
          }
          if (!matched) {
            scenarioPassed = false;
            stepResults.push({
              step_index: i,
              name: stepName,
              action: st.action,
              passed: false,
              scan_count: sess.scan_count,
              elapsed_ms: sess.elapsed_ms,
              error: `Condition "${cond}" not met within ${maxC} scans`,
            });
            continue;
          }
        } else if (st.action === 'trigger_interrupt' && st.task_name) {
          host.triggerInterrupt(sess.session_id, st.task_name);
        }

        const mismatches: Array<{ address: string; expected: boolean | number; actual: boolean | number | null }> = [];
        const tol = st.float_tolerance ?? 1e-4;
        if (st.expect) {
          for (const [addr, expected] of Object.entries(st.expect)) {
            const actual =
              typeof expected === 'boolean' ? host.readBit(sess, addr) : host.readWord(sess, addr);
            const ok =
              typeof expected === 'boolean'
                ? Boolean(actual) === expected
                : Math.abs(Number(actual) - expected) <= tol;
            if (!ok) {
              mismatches.push({ address: addr, expected, actual });
            }
          }
        }
        if (st.expect_invariants_clean) {
          const critCount = sess.verification.invariants
            .filter((r) => r.severity === 'critical')
            .reduce((acc, r) => acc + r.violation_count, 0);
          if (critCount > 0) {
            mismatches.push({ address: 'SAFETY_INVARIANTS', expected: 0, actual: critCount });
          }
        }
        if (st.max_scan_ms !== undefined && sess.diagnostics.max_scan_ms > st.max_scan_ms) {
          mismatches.push({
            address: 'MAX_SCAN_MS',
            expected: st.max_scan_ms,
            actual: Math.round(sess.diagnostics.max_scan_ms * 100) / 100,
          });
        }

        const passed = mismatches.length === 0;
        if (!passed) scenarioPassed = false;
        stepResults.push({
          step_index: i,
          name: stepName,
          action: st.action,
          passed,
          scan_count: sess.scan_count,
          elapsed_ms: sess.elapsed_ms,
          ...(mismatches.length > 0 ? { mismatches } : {}),
        });
      } catch (err) {
        scenarioPassed = false;
        stepResults.push({
          step_index: i,
          name: stepName,
          action: st.action,
          passed: false,
          scan_count: sess.scan_count,
          elapsed_ms: sess.elapsed_ms,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    scenarioResults.push({
      id: scenario.id,
      name: scenario.name,
      passed: scenarioPassed,
      duration_ms: Date.now() - sT0,
      steps_passed: stepResults.filter((r) => r.passed).length,
      steps_total: stepResults.length,
      step_results: stepResults,
    });
  }

  const scenariosPassed = scenarioResults.filter((r) => r.passed).length;
  const invariantViolations = sess.verification.invariants.reduce((acc, r) => acc + r.violation_count, 0);
  const coverage = buildCoverageSummary(sess);

  const result: FatRunResult = {
    suite_id: suite.id,
    suite_name: suite.name,
    ran_at: new Date().toISOString(),
    project_path: sess.project_path,
    project_hash: sess.project_hash,
    passed: scenariosPassed === scenarioResults.length && invariantViolations === 0,
    scenarios_passed: scenariosPassed,
    scenarios_total: scenarioResults.length,
    duration_ms: Date.now() - t0,
    scenario_results: scenarioResults,
    invariant_violations: invariantViolations,
    coverage_percent: coverage.coverage_percent,
  };
  sess.verification.lastFatRun = result;

  emitSimEvent({
    kind: 'fat_completed',
    session_id: sess.session_id,
    source,
    severity: result.passed ? 'info' : 'critical',
    summary: `FAT Suite "${suite.name}": ${result.passed ? 'PASSED' : 'FAILED'} (${scenariosPassed}/${scenarioResults.length} scenarios, ${coverage.coverage_percent}% coverage)`,
    data: { suite_id: suite.id, passed: result.passed, scenarios_passed: scenariosPassed, scenarios_total: scenarioResults.length },
  });

  return result;
}

// =============================================================================
// 12. Audit-Ready FAT Sign-Off Report Generator (HTML / JSON / CSV)
// =============================================================================

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildWaveformCsv(sess: SimulatorSession): string {
  const keys = new Set<string>();
  for (const sample of sess.traceBuffer) {
    for (const k of Object.keys(sample.values)) keys.add(k);
  }
  const cols = [...keys].sort();
  const lines = [['scan_count', 'elapsed_ms', ...cols].join(',')];
  for (const sample of sess.traceBuffer) {
    const row = [
      String(sample.scan_count),
      String(sample.elapsed_ms),
      ...cols.map((c) => {
        const v = sample.values[c];
        if (typeof v === 'boolean') return v ? '1' : '0';
        return v === undefined ? '' : String(v);
      }),
    ];
    lines.push(row.join(','));
  }
  return lines.join('\n') + '\n';
}

export function generateFatSignOffReport(
  sess: SimulatorSession,
  options: {
    engineer_name?: string;
    notes?: string;
    save_to_workspace?: boolean;
    source?: 'mcp' | 'workbench';
  } = {},
) {
  const generatedAt = new Date().toISOString();
  const engineerName = (options.engineer_name || 'Commissioning Engineer').trim();
  const notes = (options.notes || '').trim();
  const audit = runPreDownloadSafetyAudit(sess);
  const coverage = buildCoverageSummary(sess);
  const fatRun = sess.verification.lastFatRun;
  const powerCycle = sess.verification.lastPowerCycleAudit;

  const overallVerdict: 'PASS' | 'PASS_WITH_WARNINGS' | 'FAIL' =
    audit.verdict === 'FAIL' || (fatRun && !fatRun.passed)
      ? 'FAIL'
      : audit.verdict === 'PASS_WITH_WARNINGS'
        ? 'PASS_WITH_WARNINGS'
        : 'PASS';

  const reportJson = {
    schema_version: '1.0.0',
    generated_at: generatedAt,
    verdict: overallVerdict,
    sign_off: {
      engineer_name: engineerName,
      notes,
    },
    project: {
      path: sess.project_path,
      model: sess.model,
      content_hash: sess.project_hash,
      pou_count: sess.pouPrograms.length,
      symbol_count: sess.symbols.size,
    },
    execution: {
      scan_count: sess.scan_count,
      elapsed_ms: sess.elapsed_ms,
      scan_interval_ms: sess.scan_interval_ms,
      avg_scan_ms:
        sess.diagnostics.total_scans_profiled > 0
          ? Math.round((sess.diagnostics.total_scan_exec_ms / sess.diagnostics.total_scans_profiled) * 1000) / 1000
          : 0,
      max_scan_ms: Math.round(sess.diagnostics.max_scan_ms * 1000) / 1000,
      overrun_count: sess.diagnostics.overrun_count,
    },
    safety_audit: audit,
    safety_invariants: sess.verification.invariants.map((r) => ({
      id: r.id,
      name: r.name,
      expression: r.expression,
      severity: r.severity,
      checked_scans: r.checked_scans,
      violation_count: r.violation_count,
      last_violated_scan: r.last_violated_scan,
    })),
    coverage,
    fat_run: fatRun,
    power_cycle_audit: powerCycle,
    active_forces: {
      bits: Object.fromEntries(sess.forcedBits.entries()),
      words: Object.fromEntries(sess.forcedWords.entries()),
    },
    plant_twin: {
      preset_id: sess.verification.plant.preset_id,
      preset_name: sess.verification.plant.preset_name,
      active_faults: sess.verification.plant.faults.filter((f) => f.enabled).map((f) => ({ id: f.id, name: f.name, target_addr: f.target_addr, kind: f.kind })),
    },
  };

  const verdictColor =
    overallVerdict === 'PASS' ? '#10B981' : overallVerdict === 'PASS_WITH_WARNINGS' ? '#F59E0B' : '#EF4444';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>FAT Commissioning Report — ${escapeHtml(path.posix.basename(sess.project_path))}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0F172A; margin: 32px; line-height: 1.5; }
  h1, h2 { margin: 0 0 8px 0; }
  h2 { margin-top: 24px; border-bottom: 1px solid #CBD5E1; padding-bottom: 4px; font-size: 16px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0F172A; padding-bottom: 16px; margin-bottom: 20px; }
  .verdict { font-weight: 700; font-size: 18px; color: ${verdictColor}; border: 2px solid ${verdictColor}; padding: 6px 14px; border-radius: 6px; }
  .meta { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #475569; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 13px; }
  th, td { border: 1px solid #CBD5E1; padding: 6px 10px; text-align: left; }
  th { background: #F1F5F9; font-weight: 600; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .pass { color: #059669; font-weight: 600; }
  .warning { color: #D97706; font-weight: 600; }
  .fail { color: #DC2626; font-weight: 600; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-top: 12px; }
  .box { border: 1px solid #CBD5E1; padding: 10px 12px; border-radius: 4px; }
  .box-label { font-size: 11px; color: #64748B; text-transform: uppercase; }
  .box-val { font-size: 18px; font-weight: 700; font-family: ui-monospace, monospace; margin-top: 2px; }
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1>PLC Factory Acceptance Test (FAT) Sign-Off Report</h1>
      <div class="meta">Project: ${escapeHtml(sess.project_path)} · Model: ${escapeHtml(sess.model)} · Hash: ${escapeHtml(sess.project_hash)}</div>
      <div class="meta">Generated: ${escapeHtml(generatedAt)} · Engineer: ${escapeHtml(engineerName)}</div>
      ${notes ? `<div class="meta" style="margin-top:4px;">Notes: ${escapeHtml(notes)}</div>` : ''}
    </div>
    <div class="verdict">${escapeHtml(overallVerdict)}</div>
  </div>

  <div class="grid">
    <div class="box"><div class="box-label">Scans Executed</div><div class="box-val">${sess.scan_count}</div></div>
    <div class="box"><div class="box-label">Logic Coverage</div><div class="box-val">${coverage.coverage_percent}%</div></div>
    <div class="box"><div class="box-label">Max Scan Time</div><div class="box-val">${reportJson.execution.max_scan_ms} ms</div></div>
    <div class="box"><div class="box-label">Active Forces / Faults</div><div class="box-val">${audit.active_forces_count} / ${audit.active_faults_count}</div></div>
  </div>

  <h2>1. Pre-Download Static Safety Audit</h2>
  <table>
    <thead><tr><th>Check</th><th>Status</th><th>Details</th><th>Remediation</th></tr></thead>
    <tbody>
      ${audit.checks
        .map(
          (c) =>
            `<tr><td class="mono">${escapeHtml(c.category)}</td><td class="${escapeHtml(c.status)}">${escapeHtml(c.status.toUpperCase())}</td><td>${escapeHtml(c.message)}</td><td>${escapeHtml(c.remediation || '-')}</td></tr>`,
        )
        .join('\n')}
    </tbody>
  </table>

  <h2>2. Continuous Safety Invariants</h2>
  ${
    sess.verification.invariants.length === 0
      ? '<p class="meta">No safety invariants configured.</p>'
      : `<table><thead><tr><th>Name</th><th>Expression</th><th>Severity</th><th>Checked Scans</th><th>Violations</th></tr></thead><tbody>${sess.verification.invariants
          .map(
            (r) =>
              `<tr><td>${escapeHtml(r.name)}</td><td class="mono">${escapeHtml(r.expression)}</td><td>${escapeHtml(r.severity)}</td><td class="mono">${r.checked_scans}</td><td class="${r.violation_count === 0 ? 'pass' : 'fail'}">${r.violation_count}</td></tr>`,
          )
          .join('\n')}</tbody></table>`
  }

  <h2>3. Automated FAT Scenarios</h2>
  ${
    !fatRun
      ? '<p class="meta">No automated FAT suite executed in this session yet.</p>'
      : `<p class="meta">Suite: ${escapeHtml(fatRun.suite_name)} · Result: ${fatRun.passed ? 'PASSED' : 'FAILED'} (${fatRun.scenarios_passed}/${fatRun.scenarios_total} scenarios)</p>
        <table><thead><tr><th>Scenario</th><th>Steps</th><th>Status</th><th>Duration</th></tr></thead><tbody>${fatRun.scenario_results
          .map(
            (s) =>
              `<tr><td>${escapeHtml(s.name)}</td><td class="mono">${s.steps_passed}/${s.steps_total}</td><td class="${s.passed ? 'pass' : 'fail'}">${s.passed ? 'PASS' : 'FAIL'}</td><td class="mono">${s.duration_ms} ms</td></tr>`,
          )
          .join('\n')}</tbody></table>`
  }

  <h2>4. Logic Execution Coverage by POU</h2>
  <table>
    <thead><tr><th>POU</th><th>Language</th><th>Covered / Total</th><th>Coverage</th></tr></thead>
    <tbody>
      ${coverage.by_pou
        .map(
          (p) =>
            `<tr><td class="mono">${escapeHtml(p.pou)}</td><td>${escapeHtml(p.lang)}</td><td class="mono">${p.covered}/${p.total}</td><td class="mono">${p.percent}%</td></tr>`,
        )
        .join('\n')}
    </tbody>
  </table>

  <h2>5. Power-Cycle Retain Audit</h2>
  ${
    !powerCycle
      ? '<p class="meta">No Warm/Cold Restart audit executed yet.</p>'
      : `<p class="meta">Last Restart: ${escapeHtml(powerCycle.mode)} · Retained: ${powerCycle.retained_count} · Reset: ${powerCycle.reset_count} · First-Scan M1002: ${powerCycle.first_scan_flag_m1002 ? 'ON' : 'OFF'}</p>`
  }
</body>
</html>`;

  const csv = buildWaveformCsv(sess);
  let savedPaths: { html?: string; json?: string; csv?: string } = {};

  if (options.save_to_workspace !== false) {
    const base = path.posix.basename(sess.project_path, '.isp').replace(/[^A-Za-z0-9_-]+/g, '_');
    const stamp = generatedAt.replace(/[:.]/g, '-');
    const htmlPath = normalizeVirtualPath(`/workspace/reports/${base}_fat_${stamp}.html`);
    const jsonPath = normalizeVirtualPath(`/workspace/reports/${base}_fat_${stamp}.json`);
    const csvPath = normalizeVirtualPath(`/workspace/reports/${base}_trace_${stamp}.csv`);
    writeFileBuffer(htmlPath, Buffer.from(html, 'utf-8'), true);
    writeFileBuffer(jsonPath, Buffer.from(JSON.stringify(reportJson, null, 2), 'utf-8'), true);
    writeFileBuffer(csvPath, Buffer.from(csv, 'utf-8'), true);
    savedPaths = { html: htmlPath, json: jsonPath, csv: csvPath };
  }

  emitSimEvent({
    kind: 'report_exported',
    session_id: sess.session_id,
    source: options.source ?? 'workbench',
    severity: 'info',
    summary: `Exported FAT Sign-Off Report (${overallVerdict}) by ${engineerName}`,
    data: { verdict: overallVerdict, saved_paths: savedPaths },
  });

  return {
    verdict: overallVerdict,
    generated_at: generatedAt,
    saved_paths: savedPaths,
    report: reportJson,
    html,
    csv,
  };
}
