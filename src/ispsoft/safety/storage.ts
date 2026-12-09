import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FileTransformError } from '../limits.js';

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
// 2. Isolated Server-Only Atomic Storage (Strictly Outside /workspace)
// =============================================================================

export const POLICY_FILENAME = 'policy.json';
export const KILL_SWITCH_FILENAME = 'kill_switch.json';
export const AUDIT_LEDGER_FILENAME = 'audit_ledger.ndjson';
export const CONSUMED_NONCES_FILENAME = 'consumed_nonces.json';
export const PROPOSALS_FILENAME = 'proposals.json';
export const RATE_LIMIT_FILENAME = 'rate_limit.json';
export const GENESIS_HASH = '0'.repeat(64);

/**
 * Dedicated server-only safety state directory strictly OUTSIDE /workspace
 * so AI agent workspace file tools can NEVER read, overwrite, or delete
 * policy, proposals, kill-switch, nonces, rate limits, or audit ledger.
 */
export function getOtSafetyStorageDir(): string {
  const custom = process.env.ISPSOFT_OT_SAFETY_DIR?.trim();
  return custom ? path.resolve(custom) : path.join(process.cwd(), '.ot_safety_state');
}

export function safetyStatePath(filename: string): string {
  const dir = getOtSafetyStorageDir();
  const resolved = path.resolve(dir, filename);
  if (!resolved.startsWith(dir + path.sep)) {
    throw new FileTransformError('Invalid safety state filename');
  }
  return resolved;
}

export function readSafetyFileText(filename: string): string | null {
  const full = safetyStatePath(filename);
  if (!fs.existsSync(full)) return null;
  return fs.readFileSync(full, 'utf8');
}

export function writeSafetyFileAtomic(filename: string, text: string): void {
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

// =============================================================================
// 3. Deterministic Hashing & Timing-Safe Helpers
// =============================================================================

export function canonicalJson(value: unknown): string {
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

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// =============================================================================
// 4. Persistent SHA-256 Hash-Chained OT Audit Ledger (Local Append-Only Chain)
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
  | 'WATCHDOG_FREEZE_TRIGGERED'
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
  outcome: 'ALLOWED' | 'BLOCKED' | 'ROLLED_BACK' | 'FROZEN' | 'INFO';
  details?: Record<string, unknown>;
  prev_hash: string;
  entry_hash: string;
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
      // Malformed lines are detected by verifyOtAuditChain()
    }
  }
  return out;
}

export function verifyOtAuditChain(): {
  valid: boolean;
  genesis_only: boolean;
  entry_count: number;
  head_hash: string;
  ledger_path: string;
  attestation_scope: 'local_file_hash_chain';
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
        genesis_only: false,
        entry_count: lines.length,
        head_hash: expectedPrev,
        ledger_path: ledgerPath,
        attestation_scope: 'local_file_hash_chain',
        first_corrupted_seq: expectedSeq,
        error: `Corrupted JSON at ledger line ${i + 1}`,
      };
    }

    if (parsed.seq !== expectedSeq) {
      return {
        valid: false,
        genesis_only: false,
        entry_count: lines.length,
        head_hash: expectedPrev,
        ledger_path: ledgerPath,
        attestation_scope: 'local_file_hash_chain',
        first_corrupted_seq: expectedSeq,
        error: `Sequence discontinuity at line ${i + 1}: expected seq ${expectedSeq}, found ${parsed.seq}`,
      };
    }

    if (parsed.prev_hash !== expectedPrev) {
      return {
        valid: false,
        genesis_only: false,
        entry_count: lines.length,
        head_hash: expectedPrev,
        ledger_path: ledgerPath,
        attestation_scope: 'local_file_hash_chain',
        first_corrupted_seq: parsed.seq,
        error: `Hash chain break at seq ${parsed.seq}: prev_hash mismatch`,
      };
    }

    const { entry_hash, ...rest } = parsed;
    const recomputed = computeAuditEntryHash(rest);
    if (entry_hash !== recomputed) {
      return {
        valid: false,
        genesis_only: false,
        entry_count: lines.length,
        head_hash: expectedPrev,
        ledger_path: ledgerPath,
        attestation_scope: 'local_file_hash_chain',
        first_corrupted_seq: parsed.seq,
        error: `Tampered audit record detected at seq ${parsed.seq}: entry_hash mismatch`,
      };
    }

    expectedPrev = entry_hash;
    expectedSeq += 1;
  }

  return {
    valid: true,
    genesis_only: lines.length === 0,
    entry_count: lines.length,
    head_hash: expectedPrev,
    ledger_path: ledgerPath,
    attestation_scope: 'local_file_hash_chain',
  };
}

// =============================================================================
// 5. Persistent Fail-Safe Plant Kill-Switch ("E-Stop for AI")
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
      // Fail-closed if kill-switch file is corrupted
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

export function saveKillSwitchState(state: KillSwitchState): void {
  cachedKillSwitch = structuredClone(state);
  writeSafetyFileAtomic(KILL_SWITCH_FILENAME, JSON.stringify(state, null, 2));
}

export function recordLastLiveWrite(rec: LastLiveWriteRecord): void {
  const cur = getKillSwitchState();
  cur.last_live_write = rec;
  saveKillSwitchState(cur);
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

export function _resetStorageCachesForTests(): void {
  cachedKillSwitch = null;
}
