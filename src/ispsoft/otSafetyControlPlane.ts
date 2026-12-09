import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readDeviceComments } from './authoring.js';
import { decodeContainer } from './containers.js';
import { runDeepStaticProofs } from './formalVerify.js';
import { FileTransformError, computeContentHash, decodeCodepage } from './limits.js';
import {
  controlSimulator,
  forceAndWriteSimulator,
  getWorkbenchSnapshot,
  startSimulatorSession,
  stepSimulator,
} from './simulator.js';
import { hasFile, normalizeVirtualPath, readFileBuffer, writeFileBuffer } from './workspace.js';

// =============================================================================
// 1. Vendor-Agnostic Target Driver Boundary (Delta Modbus / Future S7, SLMP, OPC-UA)
// =============================================================================

export interface PlcPointReadResult {
  device: string;
  data_type: 'bit' | 'word';
  values: Array<boolean | number>;
}

export interface PlcPointWriteResult {
  function_code?: number;
  pdu_address?: number;
  written_count: number;
  raw?: Record<string, unknown>;
}

export interface PlcTargetDriver {
  readonly driverId: string;
  readonly targetId: string;
  readonly host: string;
  readonly port: number;
  readonly unitId: number;
  readonly model: string;
  readDevice(device: string, count: number): Promise<PlcPointReadResult>;
  writeDevice(device: string, values: Array<boolean | number>): Promise<PlcPointWriteResult>;
}

// =============================================================================
// 2. NAMUR NE 178 (VoR) & IEC 61511 Plant Safety Policy
// =============================================================================

export interface NumericLimitRule {
  min: number;
  max: number;
  max_delta?: number;
  unit?: string;
  description?: string;
}

export interface PermissiveGateConfig {
  device: string;
  expected_value: boolean | number;
  description?: string;
}

export interface WatchdogFaultRule {
  device: string;
  trip_value: boolean | number;
  description?: string;
}

export interface PlantSafetyPolicy {
  policy_version: string;
  updated_at: string;
  updated_by: string;
  /** Addresses unconditionally blocked from live AI writes (supports exact e.g. Y0 or prefix wildcard e.g. Y*) */
  forbidden_addresses: string[];
  /** Device comment regex substrings unconditionally blocked (BPCS/SIS separation) */
  forbidden_comment_patterns: string[];
  /** Per-device numeric engineering bounds and max slew-rate delta per write */
  numeric_limits: Record<string, NumericLimitRule>;
  /** Optional live PLC maintenance-keyswitch / remote-write permissive bit or register */
  permissive_gate: PermissiveGateConfig | null;
  /** Optional fault/alarm coils or registers polled immediately after write; trips instant auto-rollback */
  watchdog_fault_devices: WatchdogFaultRule[];
  watchdog_settle_ms: number;
  /** Require two distinct human engineers for all writes or specific address patterns */
  dual_approval_required: boolean;
  dual_approval_addresses: string[];
  /** Require Shadow-Twin dry-run proof when project_path is provided (or globally) */
  require_shadow_twin_proof: boolean;
  /** Blast-radius & rate-limit constraints */
  blast_radius: {
    max_points_per_write: number;
    max_writes_per_window: number;
    window_ms: number;
    permit_ttl_sec: number;
  };
}

// Dedicated server-only safety state directory strictly OUTSIDE /workspace
// so AI agent workspace file tools can NEVER read, overwrite, or delete policy, kill-switch, nonces, or audit ledger.
export function getOtSafetyStorageDir(): string {
  const custom = process.env.ISPSOFT_OT_SAFETY_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(process.cwd(), '.ot_safety_state');
}

function safetyStatePath(filename: string): string {
  const dir = getOtSafetyStorageDir();
  const resolved = path.resolve(dir, filename);
  if (!resolved.startsWith(dir + path.sep)) {
    throw new FileTransformError('Invalid safety state filename');
  }
  return resolved;
}

function readSafetyFileText(filename: string): string | null {
  const full = safetyStatePath(filename);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full, 'utf8');
}

function writeSafetyFileAtomic(filename: string, text: string): void {
  const full = safetyStatePath(filename);
  const dir = path.dirname(full);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, full);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore temp cleanup errors
    }
    throw err;
  }
}

const POLICY_FILENAME = 'policy.json';
const KILL_SWITCH_FILENAME = 'kill_switch.json';
const AUDIT_LEDGER_FILENAME = 'audit_ledger.ndjson';
const CONSUMED_NONCES_FILENAME = 'consumed_nonces.json';
const GENESIS_HASH = '0'.repeat(64);

const DEFAULT_FORBIDDEN_COMMENT_PATTERNS = [
  'estop',
  'e_stop',
  'e-stop',
  'emergency',
  'safety_relay',
  'safety_interlock',
  'light_curtain',
  'guard_door',
  'sil_',
  'sis_',
];

export function createDefaultSafetyPolicy(): PlantSafetyPolicy {
  return {
    policy_version: '1.0.0',
    updated_at: new Date().toISOString(),
    updated_by: 'system_default',
    forbidden_addresses: [],
    forbidden_comment_patterns: [...DEFAULT_FORBIDDEN_COMMENT_PATTERNS],
    numeric_limits: {},
    permissive_gate: null,
    watchdog_fault_devices: [],
    watchdog_settle_ms: 40,
    dual_approval_required: false,
    dual_approval_addresses: [],
    require_shadow_twin_proof: false,
    blast_radius: {
      max_points_per_write: 16,
      max_writes_per_window: 10,
      window_ms: 60_000,
      permit_ttl_sec: 300,
    },
  };
}

let cachedPolicy: PlantSafetyPolicy | null = null;

export function loadPlantSafetyPolicy(): PlantSafetyPolicy {
  if (cachedPolicy) return structuredClone(cachedPolicy);
  const rawText = readSafetyFileText(POLICY_FILENAME);
  if (rawText !== null) {
    try {
      const parsed = JSON.parse(rawText) as Partial<PlantSafetyPolicy>;
      const def = createDefaultSafetyPolicy();
      cachedPolicy = {
        ...def,
        ...parsed,
        forbidden_addresses: Array.isArray(parsed.forbidden_addresses)
          ? parsed.forbidden_addresses.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
          : def.forbidden_addresses,
        forbidden_comment_patterns: Array.isArray(parsed.forbidden_comment_patterns) && parsed.forbidden_comment_patterns.length > 0
          ? parsed.forbidden_comment_patterns.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
          : def.forbidden_comment_patterns,
        numeric_limits: parsed.numeric_limits && typeof parsed.numeric_limits === 'object' ? parsed.numeric_limits : {},
        watchdog_fault_devices: Array.isArray(parsed.watchdog_fault_devices) ? parsed.watchdog_fault_devices : [],
        watchdog_settle_ms:
          typeof parsed.watchdog_settle_ms === 'number' && Number.isFinite(parsed.watchdog_settle_ms)
            ? Math.max(0, Math.min(5000, Math.round(parsed.watchdog_settle_ms)))
            : def.watchdog_settle_ms,
        dual_approval_addresses: Array.isArray(parsed.dual_approval_addresses)
          ? parsed.dual_approval_addresses.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
          : [],
        blast_radius: {
          max_points_per_write: Math.max(1, Math.min(64, Number(parsed.blast_radius?.max_points_per_write ?? def.blast_radius.max_points_per_write))),
          max_writes_per_window: Math.max(1, Math.min(200, Number(parsed.blast_radius?.max_writes_per_window ?? def.blast_radius.max_writes_per_window))),
          window_ms: Math.max(5_000, Math.min(3_600_000, Number(parsed.blast_radius?.window_ms ?? def.blast_radius.window_ms))),
          permit_ttl_sec: Math.max(15, Math.min(3600, Number(parsed.blast_radius?.permit_ttl_sec ?? def.blast_radius.permit_ttl_sec))),
        },
      };
      return structuredClone(cachedPolicy);
    } catch {
      // Fallback to strict default on malformed file
    }
  }
  cachedPolicy = createDefaultSafetyPolicy();
  return structuredClone(cachedPolicy);
}

export function updatePlantSafetyPolicy(
  patch: Partial<PlantSafetyPolicy>,
  updatedBy: string,
): PlantSafetyPolicy {
  const cur = loadPlantSafetyPolicy();
  // Validate numeric_limits rules strictly
  let validatedLimits = cur.numeric_limits;
  if (patch.numeric_limits !== undefined) {
    if (!patch.numeric_limits || typeof patch.numeric_limits !== 'object' || Array.isArray(patch.numeric_limits)) {
      throw new FileTransformError('numeric_limits must be an object mapping device address -> { min, max, max_delta? }.');
    }
    const nextLimits: Record<string, NumericLimitRule> = {};
    for (const [rawDev, rule] of Object.entries(patch.numeric_limits)) {
      const dev = rawDev.trim().toUpperCase();
      if (!dev) throw new FileTransformError('numeric_limits keys must be non-empty device addresses.');
      if (!rule || typeof rule !== 'object') {
        throw new FileTransformError(`numeric_limits["${dev}"] must be an object with finite min and max.`);
      }
      const minVal = Number(rule.min);
      const maxVal = Number(rule.max);
      if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal > maxVal) {
        throw new FileTransformError(`numeric_limits["${dev}"] has invalid bounds: min (${rule.min}) must be <= max (${rule.max}).`);
      }
      if (rule.max_delta !== undefined) {
        const md = Number(rule.max_delta);
        if (!Number.isFinite(md) || md < 0) {
          throw new FileTransformError(`numeric_limits["${dev}"].max_delta must be a finite number >= 0.`);
        }
      }
      nextLimits[dev] = {
        min: minVal,
        max: maxVal,
        ...(rule.max_delta !== undefined ? { max_delta: Number(rule.max_delta) } : {}),
        ...(rule.unit ? { unit: String(rule.unit) } : {}),
        ...(rule.description ? { description: String(rule.description) } : {}),
      };
    }
    validatedLimits = nextLimits;
  }

  // Validate permissive_gate if supplied
  let validatedPermissive = cur.permissive_gate;
  if (patch.permissive_gate !== undefined) {
    if (patch.permissive_gate === null) {
      validatedPermissive = null;
    } else if (typeof patch.permissive_gate === 'object') {
      const dev = String(patch.permissive_gate.device ?? '').trim().toUpperCase();
      if (!dev) throw new FileTransformError('permissive_gate.device must be a non-empty PLC device address.');
      if (typeof patch.permissive_gate.expected_value !== 'boolean' && typeof patch.permissive_gate.expected_value !== 'number') {
        throw new FileTransformError('permissive_gate.expected_value must be a boolean or number.');
      }
      validatedPermissive = {
        device: dev,
        expected_value: patch.permissive_gate.expected_value,
        ...(patch.permissive_gate.description ? { description: String(patch.permissive_gate.description) } : {}),
      };
    } else {
      throw new FileTransformError('permissive_gate must be null or { device, expected_value }.');
    }
  }

  // Validate watchdog_fault_devices if supplied
  let validatedWatchdogs = cur.watchdog_fault_devices;
  if (patch.watchdog_fault_devices !== undefined) {
    if (!Array.isArray(patch.watchdog_fault_devices)) {
      throw new FileTransformError('watchdog_fault_devices must be an array.');
    }
    validatedWatchdogs = patch.watchdog_fault_devices.map((w, idx) => {
      const dev = String(w?.device ?? '').trim().toUpperCase();
      if (!dev) throw new FileTransformError(`watchdog_fault_devices[${idx}].device must be non-empty.`);
      if (typeof w?.trip_value !== 'boolean' && typeof w?.trip_value !== 'number') {
        throw new FileTransformError(`watchdog_fault_devices[${idx}].trip_value must be a boolean or number.`);
      }
      return {
        device: dev,
        trip_value: w.trip_value,
        ...(w.description ? { description: String(w.description) } : {}),
      };
    });
  }

  const next: PlantSafetyPolicy = {
    ...cur,
    ...patch,
    updated_at: new Date().toISOString(),
    updated_by: updatedBy,
    forbidden_addresses: Array.isArray(patch.forbidden_addresses)
      ? patch.forbidden_addresses.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
      : cur.forbidden_addresses,
    forbidden_comment_patterns: Array.isArray(patch.forbidden_comment_patterns)
      ? [
          ...new Set([
            ...DEFAULT_FORBIDDEN_COMMENT_PATTERNS,
            ...patch.forbidden_comment_patterns.map((s) => String(s).trim().toLowerCase()).filter(Boolean),
          ]),
        ]
      : cur.forbidden_comment_patterns,
    numeric_limits: validatedLimits,
    permissive_gate: validatedPermissive,
    watchdog_fault_devices: validatedWatchdogs,
    watchdog_settle_ms:
      typeof patch.watchdog_settle_ms === 'number' && Number.isFinite(patch.watchdog_settle_ms)
        ? Math.max(0, Math.min(5000, Math.round(patch.watchdog_settle_ms)))
        : cur.watchdog_settle_ms,
    dual_approval_required:
      typeof patch.dual_approval_required === 'boolean' ? patch.dual_approval_required : cur.dual_approval_required,
    dual_approval_addresses: Array.isArray(patch.dual_approval_addresses)
      ? patch.dual_approval_addresses.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
      : cur.dual_approval_addresses,
    require_shadow_twin_proof:
      typeof patch.require_shadow_twin_proof === 'boolean'
        ? patch.require_shadow_twin_proof
        : cur.require_shadow_twin_proof,
    blast_radius: {
      max_points_per_write: Math.max(
        1,
        Math.min(64, Number(patch.blast_radius?.max_points_per_write ?? cur.blast_radius.max_points_per_write)),
      ),
      max_writes_per_window: Math.max(
        1,
        Math.min(200, Number(patch.blast_radius?.max_writes_per_window ?? cur.blast_radius.max_writes_per_window)),
      ),
      window_ms: Math.max(
        5_000,
        Math.min(3_600_000, Number(patch.blast_radius?.window_ms ?? cur.blast_radius.window_ms)),
      ),
      permit_ttl_sec: Math.max(
        15,
        Math.min(3600, Number(patch.blast_radius?.permit_ttl_sec ?? cur.blast_radius.permit_ttl_sec)),
      ),
    },
  };
  cachedPolicy = next;
  writeSafetyFileAtomic(POLICY_FILENAME, JSON.stringify(next, null, 2));
  appendOtAuditEvent({
    event_type: 'POLICY_UPDATED',
    actor_type: 'human_engineer',
    actor_id: updatedBy,
    outcome: 'ALLOWED',
    details: {
      forbidden_count: next.forbidden_addresses.length,
      numeric_limit_count: Object.keys(next.numeric_limits).length,
      permissive_gate: next.permissive_gate?.device ?? null,
      watchdog_count: next.watchdog_fault_devices.length,
      dual_approval_required: next.dual_approval_required,
    },
  });
  return structuredClone(next);
}

// =============================================================================
// 3. Persistent SHA-256 Hash-Chained Tamper-Evident OT Audit Ledger (IEC 62443 FR 6)
// =============================================================================

export type OtAuditEventType =
  | 'PROPOSAL_CREATED'
  | 'VOR_POLICY_BLOCKED'
  | 'SHADOW_TWIN_PROOF_PASSED'
  | 'SHADOW_TWIN_PROOF_FAILED'
  | 'HUMAN_APPROVED'
  | 'HUMAN_REJECTED'
  | 'PERMIT_ISSUED'
  | 'PERMIT_REJECTED'
  | 'LIVE_WRITE_EXECUTED'
  | 'LIVE_RESTORE_EXECUTED'
  | 'AUTO_ROLLBACK_TRIGGERED'
  | 'AUTO_ROLLBACK_FAILED'
  | 'EMERGENCY_ROLLBACK_EXECUTED'
  | 'KILL_SWITCH_ENGAGED'
  | 'KILL_SWITCH_RELEASED'
  | 'POLICY_UPDATED';

export interface OtAuditEntry {
  seq: number;
  timestamp: string;
  event_type: OtAuditEventType;
  actor_type: 'ai_agent' | 'human_engineer' | 'safety_gate';
  actor_id: string;
  target?: string;
  device?: string;
  proposal_id?: string;
  payload_hash?: string;
  outcome: 'ALLOWED' | 'BLOCKED' | 'ROLLED_BACK' | 'INFO';
  details?: Record<string, unknown>;
  prev_hash: string;
  entry_hash: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function computeAuditEntryHash(entryWithoutHash: Omit<OtAuditEntry, 'entry_hash'>): string {
  return sha256Hex(`${entryWithoutHash.prev_hash}|${canonicalJson(entryWithoutHash)}`);
}

function readRawAuditLines(): string[] {
  const raw = readSafetyFileText(AUDIT_LEDGER_FILENAME);
  if (!raw) return [];
  return raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export function appendOtAuditEvent(
  event: Omit<OtAuditEntry, 'seq' | 'timestamp' | 'prev_hash' | 'entry_hash'>,
): OtAuditEntry {
  const existingLines = readRawAuditLines();
  let prevHash = GENESIS_HASH;
  let seq = 1;
  if (existingLines.length > 0) {
    try {
      const last = JSON.parse(existingLines[existingLines.length - 1]) as OtAuditEntry;
      prevHash = String(last.entry_hash || GENESIS_HASH);
      seq = Number(last.seq || existingLines.length) + 1;
    } catch {
      seq = existingLines.length + 1;
    }
  }
  const cleanBase: Omit<OtAuditEntry, 'entry_hash'> = {
    seq,
    timestamp: new Date().toISOString(),
    event_type: event.event_type,
    actor_type: event.actor_type,
    actor_id: event.actor_id,
    ...(event.target !== undefined ? { target: event.target } : {}),
    ...(event.device !== undefined ? { device: event.device } : {}),
    ...(event.proposal_id !== undefined ? { proposal_id: event.proposal_id } : {}),
    ...(event.payload_hash !== undefined ? { payload_hash: event.payload_hash } : {}),
    outcome: event.outcome,
    ...(event.details !== undefined ? { details: event.details } : {}),
    prev_hash: prevHash,
  };
  const finalized: OtAuditEntry = {
    ...cleanBase,
    entry_hash: computeAuditEntryHash(cleanBase),
  };
  const nextBody = [...existingLines, JSON.stringify(finalized)].join('\n') + '\n';
  writeSafetyFileAtomic(AUDIT_LEDGER_FILENAME, nextBody);
  return finalized;
}

export function listOtAuditEntries(limit = 50): OtAuditEntry[] {
  const lines = readRawAuditLines();
  const slice = lines.slice(-Math.max(1, Math.min(500, limit)));
  const out: OtAuditEntry[] = [];
  for (const line of slice) {
    try {
      out.push(JSON.parse(line) as OtAuditEntry);
    } catch {
      // Malformed lines are caught by verifyOtAuditChain()
    }
  }
  return out;
}

export function verifyOtAuditChain(): {
  valid: boolean;
  entry_count: number;
  head_hash: string;
  ledger_path: string;
  first_corrupted_seq?: number;
  error?: string;
} {
  const ledgerPath = safetyStatePath(AUDIT_LEDGER_FILENAME);
  const lines = readRawAuditLines();
  let expectedPrev = GENESIS_HASH;
  let expectedSeq = 1;

  for (let i = 0; i < lines.length; i++) {
    let parsed: OtAuditEntry;
    try {
      parsed = JSON.parse(lines[i]) as OtAuditEntry;
    } catch {
      return {
        valid: false,
        entry_count: lines.length,
        head_hash: expectedPrev,
        ledger_path: ledgerPath,
        first_corrupted_seq: expectedSeq,
        error: `Corrupted JSON at ledger line ${i + 1}`,
      };
    }

    if (parsed.seq !== expectedSeq) {
      return {
        valid: false,
        entry_count: lines.length,
        head_hash: expectedPrev,
        ledger_path: ledgerPath,
        first_corrupted_seq: expectedSeq,
        error: `Sequence discontinuity at line ${i + 1}: expected seq ${expectedSeq}, found ${parsed.seq}`,
      };
    }

    if (parsed.prev_hash !== expectedPrev) {
      return {
        valid: false,
        entry_count: lines.length,
        head_hash: expectedPrev,
        ledger_path: ledgerPath,
        first_corrupted_seq: parsed.seq,
        error: `Hash chain break at seq ${parsed.seq}: prev_hash mismatch`,
      };
    }

    const { entry_hash, ...rest } = parsed;
    const recomputed = computeAuditEntryHash(rest);
    if (entry_hash !== recomputed) {
      return {
        valid: false,
        entry_count: lines.length,
        head_hash: expectedPrev,
        ledger_path: ledgerPath,
        first_corrupted_seq: parsed.seq,
        error: `Tampered audit record detected at seq ${parsed.seq}: entry_hash mismatch`,
      };
    }

    expectedPrev = entry_hash;
    expectedSeq += 1;
  }

  return {
    valid: true,
    entry_count: lines.length,
    head_hash: expectedPrev,
    ledger_path: ledgerPath,
  };
}

// =============================================================================
// 4. Persistent Fail-Safe Plant Kill-Switch ("E-Stop for AI")
// =============================================================================

export interface LastLiveWriteRecord {
  timestamp: string;
  target_id: string;
  host: string;
  port: number;
  unit_id: number;
  model: string;
  device: string;
  previous_values: Array<boolean | number>;
  written_values: Array<boolean | number>;
  backup_path: string;
  proposal_id: string;
}

export interface KillSwitchState {
  active: boolean;
  epoch: number;
  engaged_at: string | null;
  engaged_by: string | null;
  reason: string | null;
  last_live_write: LastLiveWriteRecord | null;
}

let cachedKillSwitch: KillSwitchState | null = null;

export function getKillSwitchState(): KillSwitchState {
  if (cachedKillSwitch) return structuredClone(cachedKillSwitch);
  const rawText = readSafetyFileText(KILL_SWITCH_FILENAME);
  if (rawText !== null) {
    try {
      const parsed = JSON.parse(rawText) as Partial<KillSwitchState>;
      cachedKillSwitch = {
        active: Boolean(parsed.active),
        epoch: typeof parsed.epoch === 'number' && Number.isFinite(parsed.epoch) ? parsed.epoch : 1,
        engaged_at: parsed.engaged_at ?? null,
        engaged_by: parsed.engaged_by ?? null,
        reason: parsed.reason ?? null,
        last_live_write: parsed.last_live_write ?? null,
      };
      return structuredClone(cachedKillSwitch);
    } catch {
      // Fail-closed if kill-switch file is corrupted!
      cachedKillSwitch = {
        active: true,
        epoch: 1,
        engaged_at: new Date().toISOString(),
        engaged_by: 'fail_closed_guard',
        reason: 'Corrupted kill-switch state file detected — locked fail-closed until human operator releases.',
        last_live_write: null,
      };
      return structuredClone(cachedKillSwitch);
    }
  }
  cachedKillSwitch = {
    active: false,
    epoch: 1,
    engaged_at: null,
    engaged_by: null,
    reason: null,
    last_live_write: null,
  };
  return structuredClone(cachedKillSwitch);
}

function saveKillSwitchState(state: KillSwitchState): void {
  cachedKillSwitch = structuredClone(state);
  writeSafetyFileAtomic(KILL_SWITCH_FILENAME, JSON.stringify(state, null, 2));
}

export function engagePlantKillSwitch(
  actorType: 'human_engineer' | 'ai_agent' | 'safety_gate',
  actorId: string,
  reason: string,
): { state: KillSwitchState; revoked_proposals: number } {
  const cur = getKillSwitchState();
  const next: KillSwitchState = {
    ...cur,
    active: true,
    epoch: cur.epoch + 1, // Immediately invalidates every previously signed execution permit!
    engaged_at: new Date().toISOString(),
    engaged_by: actorId,
    reason: reason.trim() || 'Plant Kill-Switch engaged',
  };
  saveKillSwitchState(next);

  let revoked = 0;
  for (const prop of proposalsStore.values()) {
    if (prop.status === 'PENDING_APPROVAL' || prop.status === 'APPROVED') {
      prop.status = 'REVOKED';
      prop.status_reason = `Revoked by Plant Kill-Switch (${actorId}): ${next.reason}`;
      revoked += 1;
    }
  }

  appendOtAuditEvent({
    event_type: 'KILL_SWITCH_ENGAGED',
    actor_type: actorType,
    actor_id: actorId,
    outcome: 'BLOCKED',
    details: { epoch: next.epoch, reason: next.reason, revoked_proposals: revoked },
  });

  return { state: next, revoked_proposals: revoked };
}

export function releasePlantKillSwitch(humanEngineerId: string, reason: string): KillSwitchState {
  const cur = getKillSwitchState();
  const next: KillSwitchState = {
    ...cur,
    active: false,
    engaged_at: null,
    engaged_by: null,
    reason: null,
  };
  saveKillSwitchState(next);

  appendOtAuditEvent({
    event_type: 'KILL_SWITCH_RELEASED',
    actor_type: 'human_engineer',
    actor_id: humanEngineerId,
    outcome: 'ALLOWED',
    details: { epoch: next.epoch, reason: reason.trim() || 'Released by authorized human engineer' },
  });

  return next;
}

function recordLastLiveWrite(rec: LastLiveWriteRecord): void {
  const cur = getKillSwitchState();
  cur.last_live_write = rec;
  saveKillSwitchState(cur);
}

// =============================================================================
// 5. Out-of-Band Human Engineer Authentication (Zero Shared Secret With MCP Agents)
// =============================================================================

export interface HumanAuthResult {
  authenticated: boolean;
  engineer_id?: string;
  credential_fingerprint?: string;
  configured: boolean;
  error?: string;
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseHumanApproverKeys(): Array<{ engId: string; engSecret: string }> {
  const multiRaw = (process.env.ISPSOFT_HUMAN_APPROVER_KEYS ?? '').trim();
  if (!multiRaw) return [];
  const out: Array<{ engId: string; engSecret: string }> = [];
  for (const entry of multiRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
    const idx = entry.indexOf(':');
    if (idx <= 0) continue;
    const engId = entry.slice(0, idx).trim();
    const engSecret = entry.slice(idx + 1).trim();
    if (engId && engSecret) out.push({ engId, engSecret });
  }
  return out;
}

export function isHumanApprovalConfigured(): boolean {
  const single = (process.env.ISPSOFT_HUMAN_APPROVER_SECRET ?? '').trim();
  return single.length > 0 || parseHumanApproverKeys().length > 0;
}

export function authenticateHumanOperator(
  authHeader: string | undefined,
  operatorIdHeader?: string,
): HumanAuthResult {
  const namedKeys = parseHumanApproverKeys();
  const singleSecret = (process.env.ISPSOFT_HUMAN_APPROVER_SECRET ?? '').trim();

  if (namedKeys.length === 0 && !singleSecret) {
    return {
      authenticated: false,
      configured: false,
      error:
        'Human approval credentials are not configured on the server. Set ISPSOFT_HUMAN_APPROVER_SECRET (or ISPSOFT_HUMAN_APPROVER_KEYS=eng1:secret1,eng2:secret2) in server environment variables.',
    };
  }

  const rawHeader = String(authHeader ?? '').trim();
  const token = rawHeader.toLowerCase().startsWith('bearer ') ? rawHeader.slice(7).trim() : '';
  if (!token) {
    return {
      authenticated: false,
      configured: true,
      error: 'Missing Authorization: Bearer <human_approver_secret> header.',
    };
  }

  // 1. Check named multi-engineer keys first (supports strict Two-Person Dual-Key Sign-Off)
  for (const { engId, engSecret } of namedKeys) {
    if (timingSafeMatch(token, engSecret)) {
      return {
        authenticated: true,
        engineer_id: engId,
        credential_fingerprint: sha256Hex(`named:${engId}:${engSecret}`),
        configured: true,
      };
    }
  }

  // 2. Check single human approver secret
  if (singleSecret && timingSafeMatch(token, singleSecret)) {
    const requestedId = String(operatorIdHeader ?? '').trim();
    const safeId = /^[A-Za-z0-9_.-]{2,48}$/.test(requestedId) ? requestedId : 'senior_engineer';
    return {
      authenticated: true,
      engineer_id: safeId,
      credential_fingerprint: sha256Hex(`shared:${singleSecret}`),
      configured: true,
    };
  }

  return {
    authenticated: false,
    configured: true,
    error: 'Invalid human operator credential.',
  };
}

// =============================================================================
// 6. Cryptographic Single-Use Execution Permit Authority (HMAC-SHA256)
// =============================================================================

const EPHEMERAL_PERMIT_KEY = crypto.randomBytes(32).toString('hex');

function getPermitSigningKey(): Buffer {
  const configured = (process.env.ISPSOFT_PERMIT_SIGNING_SECRET ?? '').trim();
  return Buffer.from(configured || EPHEMERAL_PERMIT_KEY, 'utf8');
}

export interface PermitClaims {
  v: 1;
  proposal_id: string;
  proposal_hash: string;
  baseline_hash: string;
  nonce: string;
  target_id: string;
  device: string;
  approvers: string[];
  epoch: number;
  issued_at: number;
  expires_at: number;
}

// Persistent nonce store (nonce -> expires_at ms) so consumed permits cannot replay across restarts
let consumedNoncesCache: Map<string, number> | null = null;

function loadConsumedNonces(): Map<string, number> {
  if (consumedNoncesCache) return consumedNoncesCache;
  const map = new Map<string, number>();
  const raw = readSafetyFileText(CONSUMED_NONCES_FILENAME);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, number>;
      const now = Date.now();
      for (const [nonce, exp] of Object.entries(parsed)) {
        if (typeof exp === 'number' && exp > now) {
          map.set(nonce, exp);
        }
      }
    } catch {
      // Ignore malformed nonce cache; fresh map starts clean
    }
  }
  consumedNoncesCache = map;
  return map;
}

function markNonceConsumed(nonce: string, expiresAtMs: number): void {
  const map = loadConsumedNonces();
  const now = Date.now();
  for (const [k, exp] of map.entries()) {
    if (exp <= now) map.delete(k);
  }
  // Keep at least 1 hour beyond now so short TTLs stay tracked safely
  map.set(nonce, Math.max(expiresAtMs, now + 60_000));
  writeSafetyFileAtomic(CONSUMED_NONCES_FILENAME, JSON.stringify(Object.fromEntries(map.entries()), null, 2));
}

function isNonceConsumed(nonce: string): boolean {
  const map = loadConsumedNonces();
  return map.has(nonce);
}

function signPermitClaims(claims: PermitClaims): string {
  const payloadB64 = Buffer.from(canonicalJson(claims), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getPermitSigningKey())
    .update(`otv1.${payloadB64}`, 'utf8')
    .digest('base64url');
  return `otv1.${payloadB64}.${sig}`;
}

export function verifyExecutionPermitToken(
  token: string,
  expectedProposalHash: string,
  expectedTargetId: string,
  expectedDevice: string,
): { valid: true; claims: PermitClaims } | { valid: false; code: string; error: string } {
  const clean = String(token ?? '').trim();
  if (!clean) {
    return {
      valid: false,
      code: 'HUMAN_PERMIT_REQUIRED',
      error:
        'LIVE_PLC_WRITE_BLOCKED: Self-attested AI writes are prohibited. Submit a change request with ispsoft_propose_live_change, have a human engineer sign it out-of-band via POST /api/safety/proposals/:id/approve, and pass the resulting single-use permit_token.',
    };
  }
  const parts = clean.split('.');
  if (parts.length !== 3 || parts[0] !== 'otv1') {
    return { valid: false, code: 'PERMIT_INVALID', error: 'Malformed execution permit token format.' };
  }
  const [, payloadB64, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getPermitSigningKey())
    .update(`otv1.${payloadB64}`, 'utf8')
    .digest('base64url');
  if (!timingSafeMatch(providedSig, expectedSig)) {
    return { valid: false, code: 'PERMIT_FORGED', error: 'Execution permit cryptographic signature verification failed.' };
  }

  let claims: PermitClaims;
  try {
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as PermitClaims;
  } catch {
    return { valid: false, code: 'PERMIT_INVALID', error: 'Execution permit payload is corrupted.' };
  }

  const ks = getKillSwitchState();
  if (claims.epoch !== ks.epoch) {
    return {
      valid: false,
      code: 'PERMIT_REVOKED',
      error: `Execution permit was revoked by a Plant Kill-Switch event (permit epoch ${claims.epoch} != current epoch ${ks.epoch}).`,
    };
  }
  if (Date.now() > claims.expires_at) {
    return { valid: false, code: 'PERMIT_EXPIRED', error: 'Execution permit has expired. Request fresh human approval.' };
  }
  if (isNonceConsumed(claims.nonce)) {
    return { valid: false, code: 'PERMIT_REPLAYED', error: 'Execution permit nonce was already consumed (single-use permits cannot be replayed).' };
  }
  if (claims.target_id !== expectedTargetId || claims.device !== expectedDevice) {
    return {
      valid: false,
      code: 'PERMIT_SCOPE_MISMATCH',
      error: `Execution permit scope mismatch: permit authorizes ${claims.target_id}/${claims.device}, not ${expectedTargetId}/${expectedDevice}.`,
    };
  }
  if (claims.proposal_hash !== expectedProposalHash) {
    return {
      valid: false,
      code: 'PERMIT_PAYLOAD_MISMATCH',
      error: 'Execution permit hash does not match the requested target, device, or values. Create a new proposal for altered parameters.',
    };
  }
  return { valid: true, claims };
}

// =============================================================================
// 7. NAMUR VoR Rule Evaluator (Non-Overridable Safety Envelope)
// =============================================================================

function matchesDevicePattern(device: string, pattern: string): boolean {
  const dev = device.trim().toUpperCase();
  const pat = pattern.trim().toUpperCase();
  if (!pat) return false;
  if (pat === dev) return true;
  if (pat.endsWith('*')) {
    return dev.startsWith(pat.slice(0, -1));
  }
  // Support numeric range e.g. Y0-Y7 or D100-D110
  const rangeM = /^([A-Z]+)(\d+)-([A-Z]+)?(\d+)$/.exec(pat);
  const devM = /^([A-Z]+)(\d+)$/.exec(dev);
  if (rangeM && devM && rangeM[1] === devM[1] && (!rangeM[3] || rangeM[3] === devM[1])) {
    const start = parseInt(rangeM[2], 10);
    const end = parseInt(rangeM[4], 10);
    const idx = parseInt(devM[2], 10);
    return idx >= Math.min(start, end) && idx <= Math.max(start, end);
  }
  return false;
}

function expandDeviceSequence(baseDevice: string, count: number): string[] {
  const clean = baseDevice.trim().toUpperCase();
  const m = /^([A-Z]+)(\d+)$/.exec(clean);
  if (!m || count <= 1) return [clean];
  const prefix = m[1];
  const isOctal = prefix === 'X' || prefix === 'Y';
  const startNum = parseInt(m[2], isOctal ? 8 : 10);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(`${prefix}${(startNum + i).toString(isOctal ? 8 : 10)}`);
  }
  return out;
}

export interface VorEvaluationResult {
  allowed: boolean;
  violations: Array<{ code: string; device: string; message: string }>;
  dual_approval_required: boolean;
  devices_checked: string[];
}

const recentWriteTimestamps: number[] = [];

function pruneRateWindow(windowMs: number, now = Date.now()): void {
  while (recentWriteTimestamps.length > 0 && now - recentWriteTimestamps[0] > windowMs) {
    recentWriteTimestamps.shift();
  }
}

export function evaluateVorSafetyEnvelope(opts: {
  policy: PlantSafetyPolicy;
  device: string;
  values: Array<boolean | number>;
  baselineValues?: Array<boolean | number>;
  projectComments?: Record<string, string>;
  checkRateLimit?: boolean;
}): VorEvaluationResult {
  const { policy, values, baselineValues, projectComments } = opts;
  const violations: Array<{ code: string; device: string; message: string }> = [];
  const devices = expandDeviceSequence(opts.device, values.length);

  // 1. Blast-radius point count cap
  if (values.length > policy.blast_radius.max_points_per_write) {
    violations.push({
      code: 'VOR_BLAST_RADIUS_EXCEEDED',
      device: opts.device.toUpperCase(),
      message: `Write touches ${values.length} points, exceeding plant safety cap of ${policy.blast_radius.max_points_per_write} points per write.`,
    });
  }

  // 2. Sliding-window rate limit
  if (opts.checkRateLimit) {
    pruneRateWindow(policy.blast_radius.window_ms);
    if (recentWriteTimestamps.length >= policy.blast_radius.max_writes_per_window) {
      violations.push({
        code: 'VOR_RATE_LIMIT_EXCEEDED',
        device: opts.device.toUpperCase(),
        message: `Live PLC write rate limit reached (${policy.blast_radius.max_writes_per_window} writes per ${Math.round(policy.blast_radius.window_ms / 1000)}s window).`,
      });
    }
  }

  let dualRequired = policy.dual_approval_required;

  for (let i = 0; i < devices.length; i++) {
    const dev = devices[i];
    const proposedVal = values[i];
    const prevVal = baselineValues?.[i];

    // 3. Hard-coded IEC 61511 / Physical Input Protection (unconditional!)
    if (/^(X|I)\d+(\.\d+)?$/i.test(dev)) {
      violations.push({
        code: 'VOR_FORBIDDEN_PHYSICAL_INPUT',
        device: dev,
        message: `Unconditional safety block: physical input address "${dev}" cannot be written over the network.`,
      });
    }

    // 4. Plant-configured forbidden safety/SIS addresses
    if (policy.forbidden_addresses.some((pat) => matchesDevicePattern(dev, pat))) {
      violations.push({
        code: 'VOR_FORBIDDEN_SAFETY_ZONE',
        device: dev,
        message: `Address "${dev}" is locked in the plant Safety/SIS Forbidden Zone policy and cannot be modified by AI-assisted workflows.`,
      });
    }

    // 5. Comment-based SIS / E-Stop isolation (BPCS vs. SIS separation)
    const comment = projectComments?.[dev] ?? '';
    if (comment) {
      const lowerCmt = comment.toLowerCase();
      const matchedPat = policy.forbidden_comment_patterns.find((p) => lowerCmt.includes(p));
      if (matchedPat) {
        violations.push({
          code: 'VOR_SAFETY_TAG_BLOCKED',
          device: dev,
          message: `Device "${dev}" ("${comment}") matches protected safety/interlock pattern "${matchedPat}" and is blocked under IEC 61511 BPCS/SIS separation.`,
        });
      }
    }

    // 6. Dual-approval zone detection
    if (!dualRequired && policy.dual_approval_addresses.some((pat) => matchesDevicePattern(dev, pat))) {
      dualRequired = true;
    }

    // 7. Numeric engineering bounds [min, max] & slew-rate (max_delta) check
    const lim = policy.numeric_limits[dev];
    if (lim && typeof proposedVal === 'number') {
      if (!Number.isFinite(proposedVal)) {
        violations.push({
          code: 'VOR_NON_FINITE_VALUE',
          device: dev,
          message: `Proposed value for "${dev}" is not a finite number.`,
        });
      } else {
        if (proposedVal < lim.min || proposedVal > lim.max) {
          violations.push({
            code: 'VOR_NUMERIC_CLAMP_VIOLATION',
            device: dev,
            message: `Proposed value ${proposedVal}${lim.unit ? ` ${lim.unit}` : ''} for "${dev}" violates plant engineering envelope [${lim.min}, ${lim.max}].`,
          });
        }
        if (
          typeof lim.max_delta === 'number' &&
          Number.isFinite(lim.max_delta) &&
          typeof prevVal === 'number' &&
          Number.isFinite(prevVal)
        ) {
          const delta = Math.abs(proposedVal - prevVal);
          if (delta > lim.max_delta) {
            violations.push({
              code: 'VOR_SLEW_RATE_VIOLATION',
              device: dev,
              message: `Proposed change on "${dev}" (${prevVal} -> ${proposedVal}, delta ${delta}) exceeds maximum allowed step delta (${lim.max_delta}).`,
            });
          }
        }
      }
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
    dual_approval_required: dualRequired,
    devices_checked: devices,
  };
}

function readProjectCommentsSafe(projectPath?: string): Record<string, string> {
  if (!projectPath) return {};
  try {
    const norm = normalizeVirtualPath(projectPath);
    if (!hasFile(norm)) return {};
    const c = decodeContainer(readFileBuffer(norm));
    const src = decodeCodepage(c.source, c.encoding);
    return readDeviceComments(src);
  } catch {
    return {};
  }
}

// =============================================================================
// 8. Soft-PLC Shadow-Twin Pre-Flight Verifier
// =============================================================================

export interface ShadowTwinProofReceipt {
  executed: boolean;
  passed: boolean;
  project_path?: string;
  project_content_hash?: string;
  static_proof_verdict?: string;
  static_blocking_findings?: number;
  scans_simulated?: number;
  invariant_violations?: string[];
  predicted_output_changes?: Record<string, { before: boolean | number; after: boolean | number }>;
  proof_receipt_hash: string;
  note: string;
}

export function runShadowTwinPreflight(opts: {
  projectPath?: string;
  device: string;
  values: Array<boolean | number>;
  baselineValues: Array<boolean | number>;
}): ShadowTwinProofReceipt {
  if (!opts.projectPath) {
    const receiptBase = {
      executed: false,
      passed: true,
      note: 'No workspace .isp project_path supplied; static & Soft-PLC shadow-twin dry-run skipped (set policy.require_shadow_twin_proof=true to enforce mandatory project-backed twin proof).',
    };
    return {
      ...receiptBase,
      proof_receipt_hash: sha256Hex(canonicalJson(receiptBase)),
    };
  }

  const normPath = normalizeVirtualPath(opts.projectPath);
  const rawBytes = readFileBuffer(normPath);
  const projectHash = computeContentHash('isp', rawBytes);
  const staticProof = runDeepStaticProofs(normPath);
  const staticBlockers = staticProof.summary.critical + staticProof.summary.high;

  const sess = startSimulatorSession(normPath, 50);
  const sid = sess.session_id;
  try {
    const devices = expandDeviceSequence(opts.device, opts.values.length);

    // Seed baseline state, run 2 baseline scans
    const baseBits: Record<string, boolean> = {};
    const baseWords: Record<string, number> = {};
    devices.forEach((d, idx) => {
      const bv = opts.baselineValues[idx];
      if (typeof bv === 'boolean') baseBits[d] = bv;
      else if (typeof bv === 'number') baseWords[d] = bv;
    });
    if (Object.keys(baseBits).length > 0 || Object.keys(baseWords).length > 0) {
      forceAndWriteSimulator(sid, { bits: baseBits, words: baseWords });
    }
    stepSimulator(sid, 2);
    const snapBefore = getWorkbenchSnapshot(sid);

    // Apply proposed live write inside isolated Shadow Twin and run 5 scan cycles
    const nextBits: Record<string, boolean> = {};
    const nextWords: Record<string, number> = {};
    devices.forEach((d, idx) => {
      const nv = opts.values[idx];
      if (typeof nv === 'boolean') nextBits[d] = nv;
      else if (typeof nv === 'number') nextWords[d] = nv;
    });
    forceAndWriteSimulator(sid, { bits: nextBits, words: nextWords });
    stepSimulator(sid, 5);
    const snapAfter = getWorkbenchSnapshot(sid);

    const violatedInvariants = (snapAfter.invariants ?? [])
      .filter((inv) => inv.severity === 'critical' && inv.violation_count > 0)
      .map((inv) => `${inv.name} (${inv.violation_count}x)`);

    const outputChanges: Record<string, { before: boolean | number; after: boolean | number }> = {};
    const allOutputKeys = new Set([
      ...Object.keys(snapBefore.bits ?? {}).filter((k) => /^Y\d+/i.test(k)),
      ...Object.keys(snapAfter.bits ?? {}).filter((k) => /^Y\d+/i.test(k)),
    ]);
    for (const k of allOutputKeys) {
      const b = Boolean(snapBefore.bits?.[k]);
      const a = Boolean(snapAfter.bits?.[k]);
      if (b !== a) outputChanges[k] = { before: b, after: a };
    }

    const passed = staticBlockers === 0 && violatedInvariants.length === 0;
    const baseReceipt = {
      executed: true,
      passed,
      project_path: normPath,
      project_content_hash: projectHash,
      static_proof_verdict: staticProof.verdict,
      static_blocking_findings: staticBlockers,
      scans_simulated: 5,
      invariant_violations: violatedInvariants,
      predicted_output_changes: outputChanges,
      note: passed
        ? `Shadow-Twin dry-run passed (static=${staticProof.verdict}, 5 scans, 0 invariant violations).`
        : `Shadow-Twin dry-run FAILED (static blockers=${staticBlockers}, invariant violations=${violatedInvariants.length}).`,
    };
    return {
      ...baseReceipt,
      proof_receipt_hash: sha256Hex(canonicalJson(baseReceipt)),
    };
  } finally {
    try {
      controlSimulator(sid, 'CLOSE');
    } catch {
      // ignore close error
    }
  }
}

// =============================================================================
// 9. Change-Control Proposal Queue & Approval Workflow (Single or Two-Person)
// =============================================================================

export type ProposalStatus =
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXECUTED'
  | 'ROLLED_BACK'
  | 'EXPIRED'
  | 'REVOKED';

export interface ProposalApprovalRecord {
  engineer_id: string;
  approved_at: string;
  note?: string;
}

export interface ChangeProposal {
  proposal_id: string;
  proposal_hash: string;
  created_at: string;
  expires_at: string;
  status: ProposalStatus;
  status_reason?: string;
  requested_by: string;
  reason: string;
  driver_id: string;
  target_id: string;
  host: string;
  port: number;
  unit_id: number;
  model: string;
  device: string;
  data_type: 'bit' | 'word';
  baseline_values: Array<boolean | number>;
  proposed_values: Array<boolean | number>;
  affected_tags: Array<{ device: string; comment: string; before: boolean | number; after: boolean | number }>;
  required_approvals: 1 | 2;
  approvals: ProposalApprovalRecord[];
  rejected_by?: string;
  rejection_reason?: string;
  shadow_twin_proof: ShadowTwinProofReceipt;
  project_path?: string;
  issued_permit_nonce?: string;
  executed_at?: string;
  pre_write_backup_path?: string;
}

const proposalsStore = new Map<string, ChangeProposal>();
const proposalCredentialFingerprints = new Map<string, Set<string>>();
const MAX_PROPOSALS = 500;

function normalizeValuesForDataType(
  dataType: 'bit' | 'word',
  rawValues: Array<boolean | number>,
): Array<boolean | number> {
  if (!Array.isArray(rawValues) || rawValues.length === 0) {
    throw new FileTransformError('values must be a non-empty array of booleans or numbers.');
  }
  if (dataType === 'bit') {
    return rawValues.map((v, idx) => {
      if (typeof v === 'boolean') return v;
      if (typeof v === 'number' && Number.isFinite(v)) return v !== 0;
      throw new FileTransformError(`VOR_INVALID_VALUE: Bit value at index ${idx} must be boolean or 0/1.`);
    });
  }
  return rawValues.map((v, idx) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new FileTransformError(`VOR_NON_FINITE_VALUE: Register value at index ${idx} must be a finite number.`);
    }
    return v;
  });
}

function computeBaselineHash(values: Array<boolean | number>): string {
  return sha256Hex(canonicalJson(values));
}

function computeCanonicalProposalHash(input: {
  driver_id: string;
  target_id: string;
  device: string;
  proposed_values: Array<boolean | number>;
}): string {
  return sha256Hex(
    canonicalJson({
      driver_id: input.driver_id,
      target_id: input.target_id,
      device: input.device.trim().toUpperCase(),
      proposed_values: input.proposed_values,
    }),
  );
}

function pruneProposals(): void {
  const now = Date.now();
  for (const prop of proposalsStore.values()) {
    if (
      (prop.status === 'PENDING_APPROVAL' || prop.status === 'APPROVED') &&
      now > Date.parse(prop.expires_at)
    ) {
      prop.status = 'EXPIRED';
      prop.status_reason = 'Proposal TTL expired before execution.';
    }
  }
  while (proposalsStore.size > MAX_PROPOSALS) {
    const oldest = proposalsStore.keys().next().value;
    if (oldest === undefined) break;
    proposalsStore.delete(oldest);
  }
}

export async function createLiveChangeProposal(
  driver: PlcTargetDriver,
  opts: {
    device: string;
    values: Array<boolean | number>;
    reason: string;
    requestedBy?: string;
    projectPath?: string;
  },
): Promise<{ proposal: ChangeProposal; human_review_endpoint: string }> {
  pruneProposals();

  const ks = getKillSwitchState();
  if (ks.active) {
    appendOtAuditEvent({
      event_type: 'VOR_POLICY_BLOCKED',
      actor_type: 'ai_agent',
      actor_id: opts.requestedBy ?? 'mcp_agent',
      target: driver.targetId,
      device: opts.device.toUpperCase(),
      outcome: 'BLOCKED',
      details: { code: 'KILL_SWITCH_ACTIVE', reason: ks.reason },
    });
    throw new FileTransformError(
      `KILL_SWITCH_ACTIVE: Plant Kill-Switch is engaged (by ${ks.engaged_by}: ${ks.reason}). All live PLC change proposals and writes are frozen until a human operator releases the kill-switch.`,
    );
  }

  const reason = String(opts.reason ?? '').trim();
  if (!reason) {
    throw new FileTransformError('reason is required when proposing a live PLC change (Management of Change audit requirement).');
  }
  if (!Array.isArray(opts.values) || opts.values.length === 0) {
    throw new FileTransformError('values must be a non-empty array of booleans or numbers.');
  }

  const policy = loadPlantSafetyPolicy();
  const projectComments = readProjectCommentsSafe(opts.projectPath);

  // 1. Read live baseline from controller via vendor-agnostic driver & canonicalize proposed values
  const baseline = await driver.readDevice(opts.device, opts.values.length);
  const normalizedValues = normalizeValuesForDataType(baseline.data_type, opts.values);

  // 2. Live Controller Permissive Gate Check (e.g., maintenance keyswitch bit)
  if (policy.permissive_gate) {
    const permRead = await driver.readDevice(policy.permissive_gate.device, 1);
    const livePerm = permRead.values[0];
    const expected = policy.permissive_gate.expected_value;
    const permMatch =
      typeof expected === 'boolean' ? Boolean(livePerm) === expected : Number(livePerm) === Number(expected);
    if (!permMatch) {
      appendOtAuditEvent({
        event_type: 'VOR_POLICY_BLOCKED',
        actor_type: 'ai_agent',
        actor_id: opts.requestedBy ?? 'mcp_agent',
        target: driver.targetId,
        device: baseline.device,
        outcome: 'BLOCKED',
        details: {
          code: 'LIVE_PERMISSIVE_NOT_MET',
          permissive_device: policy.permissive_gate.device,
          expected,
          actual: livePerm,
        },
      });
      throw new FileTransformError(
        `LIVE_PERMISSIVE_NOT_MET: Controller permissive ${policy.permissive_gate.device} (${policy.permissive_gate.description ?? 'Maintenance/Remote-Write Keyswitch'}) is ${String(livePerm)}, expected ${String(expected)}. Refusing proposal while machine is not in safe-to-write mode.`,
      );
    }
  }

  // 3. Non-overridable NAMUR VoR Safety Envelope Check
  const vor = evaluateVorSafetyEnvelope({
    policy,
    device: baseline.device,
    values: normalizedValues,
    baselineValues: baseline.values,
    projectComments,
    checkRateLimit: true,
  });
  if (!vor.allowed) {
    appendOtAuditEvent({
      event_type: 'VOR_POLICY_BLOCKED',
      actor_type: 'ai_agent',
      actor_id: opts.requestedBy ?? 'mcp_agent',
      target: driver.targetId,
      device: baseline.device,
      outcome: 'BLOCKED',
      details: { violations: vor.violations },
    });
    const summary = vor.violations.map((v) => `[${v.code}] ${v.message}`).join(' | ');
    throw new FileTransformError(`VOR_SAFETY_ENVELOPE_BLOCKED: ${summary}`);
  }

  // 4. Shadow-Twin Pre-Flight Proof
  if (policy.require_shadow_twin_proof && !opts.projectPath) {
    throw new FileTransformError(
      'SHADOW_TWIN_PROOF_REQUIRED: Plant safety policy mandates project_path for Soft-PLC Shadow-Twin verification prior to proposing any live PLC change.',
    );
  }
  const twinProof = runShadowTwinPreflight({
    projectPath: opts.projectPath,
    device: baseline.device,
    values: normalizedValues,
    baselineValues: baseline.values,
  });
  if (!twinProof.passed) {
    appendOtAuditEvent({
      event_type: 'SHADOW_TWIN_PROOF_FAILED',
      actor_type: 'safety_gate',
      actor_id: 'shadow_twin_verifier',
      target: driver.targetId,
      device: baseline.device,
      outcome: 'BLOCKED',
      details: {
        static_proof_verdict: twinProof.static_proof_verdict,
        static_blocking_findings: twinProof.static_blocking_findings,
        invariant_violations: twinProof.invariant_violations,
      },
    });
    throw new FileTransformError(`SHADOW_TWIN_PROOF_FAILED: ${twinProof.note}`);
  }

  if (twinProof.executed) {
    appendOtAuditEvent({
      event_type: 'SHADOW_TWIN_PROOF_PASSED',
      actor_type: 'safety_gate',
      actor_id: 'shadow_twin_verifier',
      target: driver.targetId,
      device: baseline.device,
      payload_hash: twinProof.proof_receipt_hash,
      outcome: 'ALLOWED',
      details: {
        project_path: twinProof.project_path,
        predicted_output_changes: twinProof.predicted_output_changes,
      },
    });
  }

  // 5. Build canonical hash & enqueue Change Request for Out-of-Band Human Sign-Off
  const proposalId = `CR-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const proposalHash = computeCanonicalProposalHash({
    driver_id: driver.driverId,
    target_id: driver.targetId,
    device: baseline.device,
    proposed_values: normalizedValues,
  });
  const now = Date.now();
  const ttlMs = policy.blast_radius.permit_ttl_sec * 1000;
  const devices = expandDeviceSequence(baseline.device, normalizedValues.length);

  const proposal: ChangeProposal = {
    proposal_id: proposalId,
    proposal_hash: proposalHash,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlMs).toISOString(),
    status: 'PENDING_APPROVAL',
    requested_by: opts.requestedBy ?? 'mcp_agent',
    reason,
    driver_id: driver.driverId,
    target_id: driver.targetId,
    host: driver.host,
    port: driver.port,
    unit_id: driver.unitId,
    model: driver.model,
    device: baseline.device,
    data_type: baseline.data_type,
    baseline_values: baseline.values,
    proposed_values: normalizedValues,
    affected_tags: devices.map((d, idx) => ({
      device: d,
      comment: projectComments[d] || '',
      before: baseline.values[idx],
      after: normalizedValues[idx],
    })),
    required_approvals: vor.dual_approval_required ? 2 : 1,
    approvals: [],
    shadow_twin_proof: twinProof,
    ...(opts.projectPath ? { project_path: normalizeVirtualPath(opts.projectPath) } : {}),
  };

  proposalsStore.set(proposalId, proposal);

  appendOtAuditEvent({
    event_type: 'PROPOSAL_CREATED',
    actor_type: 'ai_agent',
    actor_id: proposal.requested_by,
    target: driver.targetId,
    device: baseline.device,
    proposal_id: proposalId,
    payload_hash: proposalHash,
    outcome: 'INFO',
    details: {
      reason,
      before: baseline.values,
      after: normalizedValues,
      required_approvals: proposal.required_approvals,
      shadow_twin_executed: twinProof.executed,
    },
  });

  return {
    proposal: structuredClone(proposal),
    human_review_endpoint: `/api/safety/proposals/${proposalId}`,
  };
}

export function listChangeProposals(statusFilter?: string): ChangeProposal[] {
  pruneProposals();
  const all = [...proposalsStore.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  if (!statusFilter) return all.map((p) => structuredClone(p));
  const up = statusFilter.trim().toUpperCase();
  return all.filter((p) => p.status === up).map((p) => structuredClone(p));
}

export function getChangeProposal(proposalId: string): ChangeProposal | null {
  pruneProposals();
  const prop = proposalsStore.get(proposalId.trim());
  return prop ? structuredClone(prop) : null;
}

export function approveChangeProposalByHuman(
  proposalId: string,
  engineerId: string,
  note?: string,
  credentialFingerprint?: string,
): {
  proposal: ChangeProposal;
  fully_approved: boolean;
  remaining_approvals: number;
  permit_token?: string;
  expires_at?: string;
} {
  pruneProposals();
  const ks = getKillSwitchState();
  if (ks.active) {
    throw new FileTransformError(
      `KILL_SWITCH_ACTIVE: Cannot approve proposals while Plant Kill-Switch is active (${ks.reason}). Release the kill-switch first.`,
    );
  }
  const prop = proposalsStore.get(proposalId.trim());
  if (!prop) {
    throw new FileTransformError(`Unknown change proposal "${proposalId}"`);
  }
  if (prop.status !== 'PENDING_APPROVAL') {
    throw new FileTransformError(`Proposal "${proposalId}" cannot be approved from status "${prop.status}".`);
  }
  const seenCreds = proposalCredentialFingerprints.get(prop.proposal_id) ?? new Set<string>();
  if (
    prop.approvals.some((a) => a.engineer_id === engineerId) ||
    (credentialFingerprint && seenCreds.has(credentialFingerprint))
  ) {
    throw new FileTransformError(
      `DUAL_APPROVAL_SAME_ENGINEER: Engineer "${engineerId}" (or same credential) has already signed proposal "${proposalId}". Two-person sign-off requires a second distinct authorized engineer with their own credential (ISPSOFT_HUMAN_APPROVER_KEYS).`,
    );
  }

  prop.approvals.push({
    engineer_id: engineerId,
    approved_at: new Date().toISOString(),
    ...(note ? { note: note.trim() } : {}),
  });
  if (credentialFingerprint) {
    seenCreds.add(credentialFingerprint);
    proposalCredentialFingerprints.set(prop.proposal_id, seenCreds);
  }

  appendOtAuditEvent({
    event_type: 'HUMAN_APPROVED',
    actor_type: 'human_engineer',
    actor_id: engineerId,
    target: prop.target_id,
    device: prop.device,
    proposal_id: prop.proposal_id,
    payload_hash: prop.proposal_hash,
    outcome: 'ALLOWED',
    details: {
      approvals_collected: prop.approvals.length,
      required_approvals: prop.required_approvals,
      note: note ?? '',
    },
  });

  const remaining = Math.max(0, prop.required_approvals - prop.approvals.length);
  if (remaining > 0) {
    return {
      proposal: structuredClone(prop),
      fully_approved: false,
      remaining_approvals: remaining,
    };
  }

  const policy = loadPlantSafetyPolicy();
  const now = Date.now();
  const expiresAtMs = now + policy.blast_radius.permit_ttl_sec * 1000;
  const nonce = crypto.randomBytes(16).toString('hex');
  const claims: PermitClaims = {
    v: 1,
    proposal_id: prop.proposal_id,
    proposal_hash: prop.proposal_hash,
    baseline_hash: computeBaselineHash(prop.baseline_values),
    nonce,
    target_id: prop.target_id,
    device: prop.device,
    approvers: prop.approvals.map((a) => a.engineer_id),
    epoch: ks.epoch,
    issued_at: now,
    expires_at: expiresAtMs,
  };
  const permitToken = signPermitClaims(claims);
  prop.status = 'APPROVED';
  prop.expires_at = new Date(expiresAtMs).toISOString();
  prop.issued_permit_nonce = nonce;

  appendOtAuditEvent({
    event_type: 'PERMIT_ISSUED',
    actor_type: 'safety_gate',
    actor_id: 'permit_authority',
    target: prop.target_id,
    device: prop.device,
    proposal_id: prop.proposal_id,
    payload_hash: prop.proposal_hash,
    outcome: 'ALLOWED',
    details: {
      approvers: claims.approvers,
      expires_at: prop.expires_at,
      epoch: claims.epoch,
    },
  });

  return {
    proposal: structuredClone(prop),
    fully_approved: true,
    remaining_approvals: 0,
    permit_token: permitToken,
    expires_at: prop.expires_at,
  };
}

export function rejectChangeProposalByHuman(
  proposalId: string,
  engineerId: string,
  reason: string,
): ChangeProposal {
  pruneProposals();
  const prop = proposalsStore.get(proposalId.trim());
  if (!prop) {
    throw new FileTransformError(`Unknown change proposal "${proposalId}"`);
  }
  if (prop.status !== 'PENDING_APPROVAL' && prop.status !== 'APPROVED') {
    throw new FileTransformError(`Proposal "${proposalId}" cannot be rejected from status "${prop.status}".`);
  }
  prop.status = 'REJECTED';
  prop.rejected_by = engineerId;
  prop.rejection_reason = reason.trim() || 'Rejected by human engineer';
  if (prop.issued_permit_nonce) {
    markNonceConsumed(prop.issued_permit_nonce, Date.parse(prop.expires_at) || Date.now() + 300_000);
  }

  appendOtAuditEvent({
    event_type: 'HUMAN_REJECTED',
    actor_type: 'human_engineer',
    actor_id: engineerId,
    target: prop.target_id,
    device: prop.device,
    proposal_id: prop.proposal_id,
    payload_hash: prop.proposal_hash,
    outcome: 'BLOCKED',
    details: { reason: prop.rejection_reason },
  });

  return structuredClone(prop);
}

// =============================================================================
// 10. 8-Lock Atomic Safety Enforcement Gate (Pre-Wire + Watchdog Auto-Rollback)
// =============================================================================

export interface GatedWriteExecutionResult {
  success: boolean;
  rolled_back: boolean;
  rollback_reason?: string;
  proposal_id: string;
  approvers: string[];
  driver_id: string;
  target: string;
  unit_id: number;
  model: string;
  device: string;
  pre_write_backup_path: string;
  previous_values: Array<boolean | number>;
  written: PlcPointWriteResult;
  readback_values: Array<boolean | number>;
  verified_match: boolean;
  watchdog_status: {
    checked: boolean;
    clean: boolean;
    tripped_faults: Array<{ device: string; observed: boolean | number; trip_value: boolean | number; description?: string }>;
  };
  audit_seq: number;
  audit_entry_hash: string;
}

function valuesEqual(a: Array<boolean | number>, b: Array<boolean | number>): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, idx) => {
    const o = b[idx];
    if (typeof v === 'boolean' || typeof o === 'boolean') return Boolean(v) === Boolean(o);
    return Number(v) === Number(o);
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function executeGatedLiveWrite(
  driver: PlcTargetDriver,
  opts: {
    device: string;
    values: Array<boolean | number>;
    permitToken?: string;
    projectPath?: string;
    actorId?: string;
  },
): Promise<GatedWriteExecutionResult> {
  const actorId = opts.actorId ?? 'mcp_agent';
  const cleanDevice = opts.device.trim().toUpperCase();

  // LOCK 1: Global Plant Kill-Switch
  const ks = getKillSwitchState();
  if (ks.active) {
    appendOtAuditEvent({
      event_type: 'PERMIT_REJECTED',
      actor_type: 'safety_gate',
      actor_id: actorId,
      target: driver.targetId,
      device: cleanDevice,
      outcome: 'BLOCKED',
      details: { code: 'KILL_SWITCH_ACTIVE', reason: ks.reason },
    });
    throw new FileTransformError(
      `KILL_SWITCH_ACTIVE: Live PLC writes are globally frozen by Plant Kill-Switch (engaged by ${ks.engaged_by}: ${ks.reason}).`,
    );
  }

  // LOCK 2: Server Write Enable Environment Flag (Read-Only Default)
  const envVal = String(process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED ?? '').trim().toLowerCase();
  const envEnabled = envVal === 'true' || envVal === '1' || envVal === 'yes';
  if (!envEnabled) {
    appendOtAuditEvent({
      event_type: 'PERMIT_REJECTED',
      actor_type: 'safety_gate',
      actor_id: actorId,
      target: driver.targetId,
      device: cleanDevice,
      outcome: 'BLOCKED',
      details: { code: 'LIVE_PLC_WRITE_BLOCKED' },
    });
    throw new FileTransformError(
      'LIVE_PLC_WRITE_BLOCKED: Live PLC writes are disabled by default (read-only mode). Set ISPSOFT_LIVE_PLC_WRITES_ENABLED=true AND supply a human-signed permit_token.',
    );
  }

  // Fail-fast before hitting PLC network if permit token is empty
  if (!String(opts.permitToken ?? '').trim()) {
    appendOtAuditEvent({
      event_type: 'PERMIT_REJECTED',
      actor_type: 'safety_gate',
      actor_id: actorId,
      target: driver.targetId,
      device: cleanDevice,
      outcome: 'BLOCKED',
      details: { code: 'HUMAN_PERMIT_REQUIRED' },
    });
    throw new FileTransformError(
      'HUMAN_PERMIT_REQUIRED: LIVE_PLC_WRITE_BLOCKED: Self-attested AI writes are prohibited. Submit a change request with ispsoft_propose_live_change, have a human engineer sign it out-of-band via POST /api/safety/proposals/:id/approve, and pass the resulting single-use permit_token.',
    );
  }

  // Read fresh live baseline & normalize values to match bit/word canonical representation
  const preWrite = await driver.readDevice(cleanDevice, opts.values.length);
  const normalizedValues = normalizeValuesForDataType(preWrite.data_type, opts.values);

  // LOCK 3 (Host allowlist already enforced when driver was constructed)
  // LOCK 4: Cryptographic Human Execution Permit Verification
  const canonicalHash = computeCanonicalProposalHash({
    driver_id: driver.driverId,
    target_id: driver.targetId,
    device: preWrite.device,
    proposed_values: normalizedValues,
  });
  const permitCheck = verifyExecutionPermitToken(
    opts.permitToken ?? '',
    canonicalHash,
    driver.targetId,
    preWrite.device,
  );
  if (!permitCheck.valid) {
    appendOtAuditEvent({
      event_type: 'PERMIT_REJECTED',
      actor_type: 'safety_gate',
      actor_id: actorId,
      target: driver.targetId,
      device: preWrite.device,
      payload_hash: canonicalHash,
      outcome: 'BLOCKED',
      details: { code: permitCheck.code, error: permitCheck.error },
    });
    throw new FileTransformError(`${permitCheck.code}: ${permitCheck.error}`);
  }
  const claims = permitCheck.claims;
  const proposal = proposalsStore.get(claims.proposal_id);

  // LOCK 5: Non-Overridable NAMUR VoR Safety Policy Re-Check (even AFTER human approval!)
  const policy = loadPlantSafetyPolicy();
  const projectPath = opts.projectPath ?? proposal?.project_path;
  const projectComments = readProjectCommentsSafe(projectPath);

  const vor = evaluateVorSafetyEnvelope({
    policy,
    device: preWrite.device,
    values: normalizedValues,
    baselineValues: preWrite.values,
    projectComments,
    checkRateLimit: true,
  });
  if (!vor.allowed) {
    appendOtAuditEvent({
      event_type: 'VOR_POLICY_BLOCKED',
      actor_type: 'safety_gate',
      actor_id: actorId,
      target: driver.targetId,
      device: preWrite.device,
      proposal_id: claims.proposal_id,
      payload_hash: canonicalHash,
      outcome: 'BLOCKED',
      details: { violations: vor.violations },
    });
    throw new FileTransformError(
      `VOR_SAFETY_ENVELOPE_BLOCKED: ${vor.violations.map((v) => `[${v.code}] ${v.message}`).join(' | ')}`,
    );
  }
  if (vor.dual_approval_required && new Set(claims.approvers).size < 2) {
    throw new FileTransformError(
      'DUAL_APPROVAL_REQUIRED: Plant safety policy requires 2 distinct human engineer signatures for this target address.',
    );
  }

  // LOCK 6: Live Controller Maintenance-Mode / Permissive Bit Check
  if (policy.permissive_gate) {
    const permRead = await driver.readDevice(policy.permissive_gate.device, 1);
    const livePerm = permRead.values[0];
    const expected = policy.permissive_gate.expected_value;
    const permMatch =
      typeof expected === 'boolean' ? Boolean(livePerm) === expected : Number(livePerm) === Number(expected);
    if (!permMatch) {
      appendOtAuditEvent({
        event_type: 'VOR_POLICY_BLOCKED',
        actor_type: 'safety_gate',
        actor_id: actorId,
        target: driver.targetId,
        device: preWrite.device,
        proposal_id: claims.proposal_id,
        outcome: 'BLOCKED',
        details: {
          code: 'LIVE_PERMISSIVE_NOT_MET',
          permissive_device: policy.permissive_gate.device,
          expected,
          actual: livePerm,
        },
      });
      throw new FileTransformError(
        `LIVE_PERMISSIVE_NOT_MET: Live permissive ${policy.permissive_gate.device} is ${String(livePerm)} (expected ${String(expected)}). Write aborted before hitting wire.`,
      );
    }
  }

  // LOCK 7: Stateless Signed Pre-Write Live Drift Check (enforced even across server restarts!) + Mandatory Pre-Write Backup
  const liveBaselineHash = computeBaselineHash(preWrite.values);
  const driftDetected =
    (claims.baseline_hash && liveBaselineHash !== claims.baseline_hash) ||
    (proposal && !valuesEqual(preWrite.values, proposal.baseline_values));
  if (driftDetected) {
    appendOtAuditEvent({
      event_type: 'PERMIT_REJECTED',
      actor_type: 'safety_gate',
      actor_id: actorId,
      target: driver.targetId,
      device: preWrite.device,
      proposal_id: claims.proposal_id,
      outcome: 'BLOCKED',
      details: {
        code: 'LIVE_BASELINE_DRIFT_DETECTED',
        reviewed_baseline: proposal?.baseline_values ?? claims.baseline_hash,
        current_live_values: preWrite.values,
      },
    });
    throw new FileTransformError(
      `LIVE_BASELINE_DRIFT_DETECTED: Live PLC values at ${preWrite.device} changed since human review (reviewed=${JSON.stringify(proposal?.baseline_values ?? claims.baseline_hash)}, live=${JSON.stringify(preWrite.values)}). Re-propose and re-approve against fresh live state.`,
    );
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = normalizeVirtualPath(`/workspace/backups/ot_prewrite_${preWrite.device}_${stamp}.json`);
  const backupDoc = {
    captured_at: new Date().toISOString(),
    reason: 'auto_pre_write_backup',
    proposal_id: claims.proposal_id,
    approvers: claims.approvers,
    driver_id: driver.driverId,
    host: driver.host,
    port: driver.port,
    unit_id: driver.unitId,
    model: driver.model,
    entries: [
      {
        device: preWrite.device,
        data_type: preWrite.data_type,
        values: preWrite.values,
      },
    ],
  };
  writeFileBuffer(backupPath, Buffer.from(JSON.stringify(backupDoc, null, 2), 'utf8'), true);

  // LOCK 8: Atomically Burn Single-Use Nonce (Persisted to Disk!) -> Execute Write -> Canary Readback -> Watchdog Poll -> Auto-Rollback
  markNonceConsumed(claims.nonce, claims.expires_at);
  recentWriteTimestamps.push(Date.now());

  const written = await driver.writeDevice(preWrite.device, normalizedValues);
  const readback = await driver.readDevice(preWrite.device, normalizedValues.length);
  const verifiedMatch = valuesEqual(readback.values, normalizedValues);

  // Post-write fault watchdog polling
  const trippedFaults: Array<{
    device: string;
    observed: boolean | number;
    trip_value: boolean | number;
    description?: string;
  }> = [];
  if (policy.watchdog_fault_devices.length > 0) {
    if (policy.watchdog_settle_ms > 0) {
      await sleepMs(policy.watchdog_settle_ms);
    }
    for (const rule of policy.watchdog_fault_devices) {
      const fRead = await driver.readDevice(rule.device, 1);
      const obs = fRead.values[0];
      const tripped =
        typeof rule.trip_value === 'boolean'
          ? Boolean(obs) === rule.trip_value
          : Number(obs) === Number(rule.trip_value);
      if (tripped) {
        trippedFaults.push({
          device: rule.device,
          observed: obs,
          trip_value: rule.trip_value,
          ...(rule.description ? { description: rule.description } : {}),
        });
      }
    }
  }

  // Instant Automatic Rollback on readback mismatch OR watchdog fault trip!
  if (!verifiedMatch || trippedFaults.length > 0) {
    const rollbackReason = !verifiedMatch
      ? `Canary readback mismatch on ${preWrite.device}: expected ${JSON.stringify(normalizedValues)}, observed ${JSON.stringify(readback.values)}`
      : `Post-write safety watchdog tripped on [${trippedFaults.map((f) => `${f.device}=${String(f.observed)}`).join(', ')}]`;

    try {
      await driver.writeDevice(preWrite.device, preWrite.values);
      const rbVerify = await driver.readDevice(preWrite.device, preWrite.values.length);
      if (!valuesEqual(rbVerify.values, preWrite.values)) {
        throw new Error(
          `Rollback verification mismatch on ${preWrite.device}: expected ${JSON.stringify(preWrite.values)}, read ${JSON.stringify(rbVerify.values)}`,
        );
      }
    } catch (rbErr) {
      const rbErrMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
      engagePlantKillSwitch(
        'safety_gate',
        'fail_safe_rollback_guard',
        `CRITICAL: Auto-rollback failed on ${driver.targetId}/${preWrite.device} (${rbErrMsg}). Plant frozen fail-closed.`,
      );
      appendOtAuditEvent({
        event_type: 'AUTO_ROLLBACK_FAILED',
        actor_type: 'safety_gate',
        actor_id: 'watchdog_rollback',
        target: driver.targetId,
        device: preWrite.device,
        proposal_id: claims.proposal_id,
        payload_hash: canonicalHash,
        outcome: 'BLOCKED',
        details: {
          rollback_reason: rollbackReason,
          rollback_error: rbErrMsg,
          backup_path: backupPath,
        },
      });
      throw new FileTransformError(
        `CRITICAL_ROLLBACK_FAILED: ${rollbackReason}; rollback also failed (${rbErrMsg}). Plant Kill-Switch has been engaged automatically; restore manually from ${backupPath}.`,
      );
    }

    if (proposal) {
      proposal.status = 'ROLLED_BACK';
      proposal.status_reason = rollbackReason;
      proposal.pre_write_backup_path = backupPath;
    }

    const rbAudit = appendOtAuditEvent({
      event_type: 'AUTO_ROLLBACK_TRIGGERED',
      actor_type: 'safety_gate',
      actor_id: 'watchdog_rollback',
      target: driver.targetId,
      device: preWrite.device,
      proposal_id: claims.proposal_id,
      payload_hash: canonicalHash,
      outcome: 'ROLLED_BACK',
      details: {
        rollback_reason: rollbackReason,
        restored_values: preWrite.values,
        backup_path: backupPath,
        tripped_faults: trippedFaults,
      },
    });

    return {
      success: false,
      rolled_back: true,
      rollback_reason: rollbackReason,
      proposal_id: claims.proposal_id,
      approvers: claims.approvers,
      driver_id: driver.driverId,
      target: `${driver.host}:${driver.port}`,
      unit_id: driver.unitId,
      model: driver.model,
      device: preWrite.device,
      pre_write_backup_path: backupPath,
      previous_values: preWrite.values,
      written,
      readback_values: readback.values,
      verified_match: verifiedMatch,
      watchdog_status: {
        checked: policy.watchdog_fault_devices.length > 0,
        clean: trippedFaults.length === 0,
        tripped_faults: trippedFaults,
      },
      audit_seq: rbAudit.seq,
      audit_entry_hash: rbAudit.entry_hash,
    };
  }

  if (proposal) {
    proposal.status = 'EXECUTED';
    proposal.executed_at = new Date().toISOString();
    proposal.pre_write_backup_path = backupPath;
  }

  recordLastLiveWrite({
    timestamp: new Date().toISOString(),
    target_id: driver.targetId,
    host: driver.host,
    port: driver.port,
    unit_id: driver.unitId,
    model: driver.model,
    device: preWrite.device,
    previous_values: preWrite.values,
    written_values: normalizedValues,
    backup_path: backupPath,
    proposal_id: claims.proposal_id,
  });

  const auditEntry = appendOtAuditEvent({
    event_type: 'LIVE_WRITE_EXECUTED',
    actor_type: 'ai_agent',
    actor_id: actorId,
    target: driver.targetId,
    device: preWrite.device,
    proposal_id: claims.proposal_id,
    payload_hash: canonicalHash,
    outcome: 'ALLOWED',
    details: {
      approvers: claims.approvers,
      previous_values: preWrite.values,
      written_values: normalizedValues,
      readback_values: readback.values,
      backup_path: backupPath,
    },
  });

  return {
    success: true,
    rolled_back: false,
    proposal_id: claims.proposal_id,
    approvers: claims.approvers,
    driver_id: driver.driverId,
    target: `${driver.host}:${driver.port}`,
    unit_id: driver.unitId,
    model: driver.model,
    device: preWrite.device,
    pre_write_backup_path: backupPath,
    previous_values: preWrite.values,
    written,
    readback_values: readback.values,
    verified_match: verifiedMatch,
    watchdog_status: {
      checked: policy.watchdog_fault_devices.length > 0,
      clean: true,
      tripped_faults: [],
    },
    audit_seq: auditEntry.seq,
    audit_entry_hash: auditEntry.entry_hash,
  };
}

// =============================================================================
// 11. Safety Posture Summary & IEC 62443 / MOC Compliance Dossier Export
// =============================================================================

export function getOtSafetyStatusSnapshot(): Record<string, unknown> {
  pruneProposals();
  const policy = loadPlantSafetyPolicy();
  const ks = getKillSwitchState();
  const chain = verifyOtAuditChain();
  const writesEnv = String(process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED ?? '').trim().toLowerCase();
  const writesEnabled = writesEnv === 'true' || writesEnv === '1' || writesEnv === 'yes';

  const proposals = [...proposalsStore.values()];
  return {
    success: true,
    safety_architecture: 'Zero-Trust OT Safety Control Plane (NAMUR NE 178 VoR + IEC 61511 + IEC 62443-3-3 + NIST SP 800-82)',
    live_writes_env_enabled: writesEnabled,
    human_approval_configured: isHumanApprovalConfigured(),
    effective_live_write_mode: ks.active
      ? 'FROZEN_BY_KILL_SWITCH'
      : !writesEnabled
        ? 'READ_ONLY_DEFAULT'
        : 'HUMAN_PERMIT_GATED',
    kill_switch: ks,
    policy_summary: {
      policy_version: policy.policy_version,
      updated_by: policy.updated_by,
      forbidden_addresses_count: policy.forbidden_addresses.length,
      numeric_limits_count: Object.keys(policy.numeric_limits).length,
      permissive_gate: policy.permissive_gate,
      watchdog_fault_devices_count: policy.watchdog_fault_devices.length,
      dual_approval_required: policy.dual_approval_required,
      dual_approval_addresses: policy.dual_approval_addresses,
      require_shadow_twin_proof: policy.require_shadow_twin_proof,
      blast_radius: policy.blast_radius,
    },
    proposals_summary: {
      total: proposals.length,
      pending_approval: proposals.filter((p) => p.status === 'PENDING_APPROVAL').length,
      approved: proposals.filter((p) => p.status === 'APPROVED').length,
      executed: proposals.filter((p) => p.status === 'EXECUTED').length,
      rolled_back: proposals.filter((p) => p.status === 'ROLLED_BACK').length,
      rejected: proposals.filter((p) => p.status === 'REJECTED').length,
    },
    audit_chain: chain,
  };
}

export function exportMocComplianceDossier(opts?: {
  plant_name?: string;
  auditor_name?: string;
  save_to_workspace?: boolean;
}): Record<string, unknown> {
  const status = getOtSafetyStatusSnapshot();
  const policy = loadPlantSafetyPolicy();
  const chain = verifyOtAuditChain();
  const recentAudit = listOtAuditEntries(100);
  const proposals = listChangeProposals();
  const generatedAt = new Date().toISOString();
  const plantName = String(opts?.plant_name ?? 'Industrial Automation Plant').trim();
  const auditorName = String(opts?.auditor_name ?? 'Controls Safety Auditor').trim();

  const dossier = {
    schema: 'iec62443-namur-moc-dossier/1.0',
    generated_at: generatedAt,
    plant_name: plantName,
    auditor_name: auditorName,
    standards_alignment: [
      'NAMUR NOA NE 178 (Verification of Request / VoR)',
      'IEC 61511 Clause 8.2.4 (BPCS/SIS Separation & Security Risk Mitigation)',
      'IEC 62443-3-3 FR 1/FR 2/FR 3/FR 6/FR 7 (Auth, Use Control, Integrity, Tamper-Evident Audit, Resilience)',
      'NIST SP 800-82 Rev. 3 (ICS Management of Change & Safety Envelopes)',
    ],
    safety_posture: status,
    active_policy: policy,
    audit_chain_verification: chain,
    change_proposals: proposals.slice(0, 50),
    recent_audit_events: recentAudit,
  };

  const dossierHash = sha256Hex(canonicalJson(dossier));
  const mdLines = [
    `# OT Safety & Management of Change (MOC) Compliance Dossier`,
    ``,
    `- **Plant**: ${plantName}`,
    `- **Auditor**: ${auditorName}`,
    `- **Generated At**: ${generatedAt}`,
    `- **Dossier SHA-256**: \`${dossierHash}\``,
    `- **Effective Write Mode**: \`${String(status.effective_live_write_mode)}\``,
    `- **Kill-Switch Active**: \`${String((status.kill_switch as KillSwitchState).active)}\``,
    `- **Audit Ledger Chain Valid**: \`${String(chain.valid)}\` (${chain.entry_count} entries, head \`${chain.head_hash.slice(0, 16)}...\`)`,
    ``,
    `## Active NAMUR VoR Safety Policy`,
    `- Forbidden Safety Zones: ${policy.forbidden_addresses.length > 0 ? policy.forbidden_addresses.join(', ') : '(Physical inputs X*/I* + SIS comment patterns enforced unconditionally)'}`,
    `- Engineering Numeric Clamps: ${Object.keys(policy.numeric_limits).length}`,
    `- Live Permissive Gate: ${policy.permissive_gate ? `${policy.permissive_gate.device} == ${String(policy.permissive_gate.expected_value)}` : 'Not configured'}`,
    `- Post-Write Fault Watchdogs: ${policy.watchdog_fault_devices.length}`,
    `- Dual-Key Two-Person Approval Required: ${policy.dual_approval_required ? 'GLOBAL' : policy.dual_approval_addresses.join(', ') || 'None'}`,
    ``,
    `## Recent Change Proposals (${proposals.length})`,
    ...proposals.slice(0, 20).map(
      (p) =>
        `- **${p.proposal_id}** [${p.status}] ${p.target_id} ${p.device}: ${JSON.stringify(p.baseline_values)} -> ${JSON.stringify(p.proposed_values)} (approvers: ${p.approvals.map((a) => a.engineer_id).join(', ') || 'none'})`,
    ),
  ];
  const markdown = mdLines.join('\n') + '\n';

  let savedPaths: { json: string; markdown: string } | undefined;
  if (opts?.save_to_workspace !== false) {
    const stamp = generatedAt.replace(/[:.]/g, '-');
    const jsonPath = normalizeVirtualPath(`/workspace/exports/moc_compliance_dossier_${stamp}.json`);
    const mdPath = normalizeVirtualPath(`/workspace/exports/moc_compliance_dossier_${stamp}.md`);
    writeFileBuffer(jsonPath, Buffer.from(JSON.stringify({ ...dossier, dossier_sha256: dossierHash }, null, 2), 'utf8'), true);
    writeFileBuffer(mdPath, Buffer.from(markdown, 'utf8'), true);
    savedPaths = { json: jsonPath, markdown: mdPath };
  }

  return {
    success: true,
    dossier_sha256: dossierHash,
    audit_chain_valid: chain.valid,
    audit_entry_count: chain.entry_count,
    effective_live_write_mode: status.effective_live_write_mode,
    ...(savedPaths ? { saved_paths: savedPaths } : {}),
    markdown,
  };
}

/** Test-only helper to reset in-memory caches between isolated test cases */
export function _resetOtSafetyRuntimeCacheForTests(): void {
  cachedPolicy = null;
  cachedKillSwitch = null;
  consumedNoncesCache = null;
  proposalsStore.clear();
  proposalCredentialFingerprints.clear();
  recentWriteTimestamps.length = 0;
}
