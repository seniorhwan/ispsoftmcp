export type WorkbenchTab = 'logic' | 'plant' | 'analyzer' | 'fat' | 'modbus';

export interface SimSessionSummary {
  session_id: string;
  project_path: string;
  model: string;
  mode: string;
  scan_count: number;
  elapsed_ms: number;
  last_scan_at?: string;
}

export interface SimRealtimeEvent {
  id: number;
  timestamp: string;
  kind: string;
  session_id: string;
  source: 'mcp' | 'workbench' | 'runtime';
  severity: 'info' | 'warning' | 'error' | 'success';
  summary: string;
  data?: Record<string, unknown>;
}

export interface WorkbenchNetwork {
  index: number;
  net_id: string;
  label: string;
  active: boolean;
  il: string[];
  energized: boolean;
  skipped: boolean;
  outputs_written: Record<string, boolean | number>;
  evaluated_count: number;
  energized_count: number;
}

export interface SfcStepDef {
  name: string;
  initial?: boolean;
  actions?: Array<{ qualifier: string; code: string }>;
}

export interface SfcTransitionDef {
  name: string;
  from: string[];
  to: string[];
  condition: string;
}

export interface FbdBlockDef {
  id: string;
  op: string;
  inputs?: Record<string, string>;
  output?: string;
}

export interface WorkbenchPou {
  name: string;
  lang: 'LD' | 'ST' | 'IL' | 'SFC' | 'FBD';
  pou_type: 'PRG' | 'FB' | 'FC';
  active: boolean;
  coverage_percent: number;
  networks: WorkbenchNetwork[];
  st_code: string;
  st_trace: { pou: string; statements_executed: number; outputs_written: Record<string, boolean | number> } | null;
  sfc_chart: { steps: SfcStepDef[]; transitions: SfcTransitionDef[] } | null;
  sfc_trace: { pou: string; active_steps: string[]; transitions_fired: string[] } | null;
  sfc_steps_runtime: Record<string, { active: boolean; elapsed_ms: number }>;
  fbd_diagram: { blocks: FbdBlockDef[] } | null;
  fbd_trace: { pou: string; block_outputs: Record<string, number | boolean> } | null;
}

export interface WatchItem {
  address: string;
  symbol: string | null;
  kind: 'bit' | 'word' | 'timer' | 'counter';
  value: boolean | number;
  forced: boolean;
  retained: boolean;
  extra?: string;
}

export interface ActuatorFeedbackLoop {
  id: string;
  name: string;
  command_addr: string;
  feedback_addr: string;
  delay_ms: number;
  invert_feedback?: boolean;
  enabled: boolean;
  current_state: boolean;
  pending_target: boolean;
  elapsed_delay_ms: number;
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
  decay_per_sec?: number;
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
}

export interface PlantTwinState {
  enabled: boolean;
  preset_id: string | null;
  preset_name: string | null;
  actuator_loops: ActuatorFeedbackLoop[];
  analog_loops: AnalogProcessLoop[];
  faults: InjectedFault[];
}

export interface PlantTwinPreset {
  id: 'motor_starter' | 'batch_tank' | 'conveyor_diverter';
  name: string;
  description: string;
  watch_channels: string[];
}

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

export interface CoverageSummary {
  coverage_percent: number;
  total_items: number;
  covered_items: number;
  breakdown: {
    ld_rungs: { total: number; evaluated: number; energized: number };
    st_branches: { total: number; covered: number };
    sfc_steps: { total: number; covered: number };
    sfc_transitions: { total: number; covered: number };
    fbd_blocks: { total: number; covered: number };
  };
  by_pou: Array<{ pou: string; lang: string; total: number; covered: number; evaluated: number; percent: number }>;
  uncovered_items: Array<{ pou: string; kind: string; item: string; reason: string }>;
}

export interface SafetyAudit {
  checked_at: string;
  project_path: string;
  project_hash: string;
  model: string;
  ready_for_download: boolean;
  verdict: 'PASS' | 'PASS_WITH_WARNINGS' | 'FAIL';
  double_coils: Array<{ address: string; occurrences: Array<{ pou: string; location: string; instruction: string }> }>;
  active_forces_count: number;
  active_faults_count: number;
  critical_violations_count: number;
  checks: Array<{ id: string; category: string; status: 'pass' | 'warning' | 'fail'; message: string; remediation?: string }>;
}

export interface ScanProfilerData {
  health_status?: string;
  timing?: {
    scans_profiled?: number;
    scan_budget_ms?: number;
    last_scan_ms?: number;
    min_scan_ms?: number;
    avg_scan_ms?: number;
    p50_scan_ms?: number;
    p95_scan_ms?: number;
    max_scan_ms?: number;
    avg_budget_utilization_pct?: number;
    peak_budget_utilization_pct?: number;
    overrun_count?: number;
    estimated_max_scans_per_sec?: number;
  };
  pou_breakdown?: Array<{
    pou: string;
    lang: string;
    executions: number;
    avg_ms: number;
    max_ms: number;
    total_ms: number;
    share_of_scan_pct?: number;
  }>;
  hot_networks?: Array<{ pou: string; network_index: number; executions: number; avg_ms: number; max_ms: number }>;
  recent_scans?: Array<{ scan_count: number; duration_ms: number; elapsed_ms: number }>;
}

export interface SnapshotMeta {
  name: string;
  note?: string;
  captured_at: string;
  scan_count: number;
  elapsed_ms: number;
  mode: string;
}

export interface PowerCycleAudit {
  mode: 'WARM' | 'COLD';
  timestamp: string;
  pre_scan_count: number;
  first_scan_flag_m1002: boolean;
  first_scan_flag_sm402: boolean;
  retained_count: number;
  reset_count: number;
  survived_devices: Array<{ address: string; kind: string; before: boolean | number; after: boolean | number }>;
  reset_devices: Array<{ address: string; kind: string; before: boolean | number; after: boolean | number }>;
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
  steps_total: number;
  steps_passed: number;
  step_results: FatStepResult[];
}

export interface FatRunResult {
  suite_id: string;
  suite_name: string;
  ran_at: string;
  project_path: string;
  project_hash: string;
  passed: boolean;
  scenarios_total: number;
  scenarios_passed: number;
  duration_ms: number;
  invariant_violations: number;
  coverage_percent: number;
  scenario_results: FatScenarioResult[];
}

export interface FatSuiteDocument {
  version: string;
  name: string;
  description?: string;
  project_path?: string;
  plant_preset?: string;
  scenarios: Array<{
    id: string;
    name: string;
    description?: string;
    steps: Array<Record<string, unknown>>;
  }>;
}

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

export interface ModbusHistoryEntry {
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
}

export interface WorkbenchSnapshot {
  success: boolean;
  session_id: string;
  project_path: string;
  project_hash: string;
  model: string;
  mode: string;
  scan_count: number;
  elapsed_ms: number;
  scan_interval_ms: number;
  last_scan_at?: string;
  pous: WorkbenchPou[];
  tasks: Array<{ id: number; name: string; type: number; interval_ms: number; priority: number; active: boolean; program: string }>;
  watch_items: WatchItem[];
  active_forces: { bits: Record<string, boolean>; words: Record<string, number> };
  timers: Record<string, { pv: number; sv: number; done: boolean; baseMs: number }>;
  counters: Record<string, { pv: number; sv: number; done: boolean }>;
  bits: Record<string, boolean>;
  words: Record<string, number>;
  trace_buffer: Array<{ scan_count: number; elapsed_ms: number; values: Record<string, boolean | number> }>;
  breakpoints: Array<{ id: string; expr: string; enabled: boolean; hit_count: number; last_hit_scan: number | null }>;
  last_breakpoint_hit: unknown;
  plant: PlantTwinState;
  plant_presets: PlantTwinPreset[];
  invariants: SafetyInvariantRule[];
  coverage: CoverageSummary;
  audit: SafetyAudit;
  diagnostics: ScanProfilerData;
  snapshots: SnapshotMeta[];
  power_cycle_audit: PowerCycleAudit | null;
  fat_run: FatRunResult | null;
  default_fat_suite: FatSuiteDocument;
  saved_fat_suites: Array<{ path: string; name: string; suite?: FatSuiteDocument }>;
  modbus_registers: LiveModbusRow[];
  modbus_history: ModbusHistoryEntry[];
  recent_events: SimRealtimeEvent[];
}
