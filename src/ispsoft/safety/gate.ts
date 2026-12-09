import crypto from 'node:crypto';
import { FileTransformError } from '../limits.js';
import { normalizeVirtualPath, writeFileBuffer } from '../workspace.js';
import {
  PermitClaims,
  _resetAuthPermitCachesForTests,
  assertLiveWriteSigningConfigured,
  commitPermitNonce,
  isHumanApprovalConfigured,
  isPermitSigningConfigured,
  releaseInFlightNonce,
  reservePermitNonceSync,
  signPermitClaims,
  verifyPermitEnvelopeSync,
} from './authPermits.js';
import {
  WatchdogAction,
  _resetPolicyCachesForTests,
  evaluateVorSafetyEnvelope,
  expandDeviceSequence,
  loadPlantSafetyPolicy,
  recordLiveWriteTimestamp,
} from './policy.js';
import {
  ShadowTwinProofReceipt,
  readProjectCommentsSafe,
  runShadowTwinPreflight,
} from './shadowTwin.js';
import {
  KillSwitchState,
  PROPOSALS_FILENAME,
  PlcPointWriteResult,
  PlcTargetDriver,
  _resetStorageCachesForTests,
  appendOtAuditEvent,
  canonicalJson,
  getKillSwitchState,
  listOtAuditEntries,
  readSafetyFileText,
  recordLastLiveWrite,
  saveKillSwitchState,
  sha256Hex,
  verifyOtAuditChain,
  writeSafetyFileAtomic,
} from './storage.js';

// =============================================================================
// 1. Persisted Change-Control Proposal Queue (Survives Server Restarts)
// =============================================================================

export type ProposalStatus =
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'EXECUTED'
  | 'ROLLED_BACK'
  | 'FROZEN'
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

interface PersistedProposalsDb {
  proposals: ChangeProposal[];
  credential_fingerprints: Record<string, string[]>;
}

const MAX_PROPOSALS = 500;
let proposalsCache: Map<string, ChangeProposal> | null = null;
let fingerprintsCache: Map<string, Set<string>> | null = null;

function ensureProposalsLoaded(): {
  proposals: Map<string, ChangeProposal>;
  fingerprints: Map<string, Set<string>>;
} {
  if (proposalsCache && fingerprintsCache) {
    return { proposals: proposalsCache, fingerprints: fingerprintsCache };
  }
  const proposals = new Map<string, ChangeProposal>();
  const fingerprints = new Map<string, Set<string>>();
  const raw = readSafetyFileText(PROPOSALS_FILENAME);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedProposalsDb>;
      if (Array.isArray(parsed.proposals)) {
        for (const p of parsed.proposals) {
          if (p && typeof p.proposal_id === 'string') {
            proposals.set(p.proposal_id, p);
          }
        }
      }
      if (parsed.credential_fingerprints && typeof parsed.credential_fingerprints === 'object') {
        for (const [pid, fps] of Object.entries(parsed.credential_fingerprints)) {
          if (Array.isArray(fps)) {
            fingerprints.set(pid, new Set(fps.map(String)));
          }
        }
      }
    } catch {
      // Malformed file starts clean; active permits remain protected by signed claims & nonces
    }
  }
  proposalsCache = proposals;
  fingerprintsCache = fingerprints;
  return { proposals, fingerprints };
}

function persistProposalsDb(): void {
  const { proposals, fingerprints } = ensureProposalsLoaded();
  const fpObj: Record<string, string[]> = {};
  for (const [pid, set] of fingerprints.entries()) {
    if (proposals.has(pid) && set.size > 0) {
      fpObj[pid] = [...set];
    }
  }
  const db: PersistedProposalsDb = {
    proposals: [...proposals.values()],
    credential_fingerprints: fpObj,
  };
  writeSafetyFileAtomic(PROPOSALS_FILENAME, JSON.stringify(db, null, 2));
}

function pruneProposals(): boolean {
  const { proposals, fingerprints } = ensureProposalsLoaded();
  const now = Date.now();
  let changed = false;
  for (const prop of proposals.values()) {
    if (
      (prop.status === 'PENDING_APPROVAL' || prop.status === 'APPROVED') &&
      now > Date.parse(prop.expires_at)
    ) {
      prop.status = 'EXPIRED';
      prop.status_reason = 'Proposal TTL expired before execution.';
      changed = true;
    }
  }
  while (proposals.size > MAX_PROPOSALS) {
    const oldest = proposals.keys().next().value;
    if (oldest === undefined) break;
    proposals.delete(oldest);
    fingerprints.delete(oldest);
    changed = true;
  }
  if (changed) persistProposalsDb();
  return changed;
}

// =============================================================================
// 2. Per-Target Async Write Mutex (Serializes Live PLC Writes Per Target)
// =============================================================================

const targetWriteQueues = new Map<string, Promise<void>>();

async function withTargetWriteLock<T>(targetId: string, fn: () => Promise<T>): Promise<T> {
  const prev = targetWriteQueues.get(targetId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  targetWriteQueues.set(targetId, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (targetWriteQueues.get(targetId) === chained) {
      targetWriteQueues.delete(targetId);
    }
  }
}

// =============================================================================
// 3. Canonical Normalization & Hashing Helpers
// =============================================================================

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

// =============================================================================
// 4. Plant Kill-Switch Engagement (With Persisted Proposal Revocation)
// =============================================================================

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

  const { proposals } = ensureProposalsLoaded();
  let revoked = 0;
  for (const prop of proposals.values()) {
    if (prop.status === 'PENDING_APPROVAL' || prop.status === 'APPROVED') {
      prop.status = 'REVOKED';
      prop.status_reason = `Revoked by Plant Kill-Switch (${actorId}): ${next.reason}`;
      revoked += 1;
    }
  }
  if (revoked > 0) persistProposalsDb();

  appendOtAuditEvent({
    event_type: 'KILL_SWITCH_ENGAGED',
    actor_type: actorType,
    actor_id: actorId,
    outcome: 'BLOCKED',
    details: { epoch: next.epoch, reason: next.reason, revoked_proposals: revoked },
  });

  return { state: next, revoked_proposals: revoked };
}

// =============================================================================
// 5. Proposal Creation, Human Approval & Rejection
// =============================================================================

export async function createLiveChangeProposal(
  driver: PlcTargetDriver,
  opts: {
    device: string;
    values: Array<boolean | number>;
    reason: string;
    requestedBy?: string;
    projectPath?: string;
    skipLiveHydration?: boolean;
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

  // 1. Read live baseline from controller & canonicalize proposed values
  const baseline = await driver.readDevice(opts.device, opts.values.length);
  const normalizedValues = normalizeValuesForDataType(baseline.data_type, opts.values);

  // 2. Live Controller Permissive Gate Check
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

  // 3. Non-overridable Deny-by-Default NAMUR VoR Safety Envelope Check
  const vor = evaluateVorSafetyEnvelope({
    policy,
    device: baseline.device,
    values: normalizedValues,
    model: driver.model,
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

  // 4. Honest Shadow-Twin Pre-Flight Verification (live-hydrated when possible)
  if (policy.require_shadow_twin_proof && !opts.projectPath) {
    throw new FileTransformError(
      'SHADOW_TWIN_PROOF_REQUIRED: Plant safety policy mandates project_path for Soft-PLC Shadow-Twin verification prior to proposing any live PLC change.',
    );
  }
  const twinProof = await runShadowTwinPreflight({
    driver,
    model: driver.model,
    projectPath: opts.projectPath,
    device: baseline.device,
    values: normalizedValues,
    baselineValues: baseline.values,
    skipLiveHydration: opts.skipLiveHydration,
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
        simulation_fidelity: twinProof.simulation_fidelity,
        hydrated_points: twinProof.hydrated_points,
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
        simulation_fidelity: twinProof.simulation_fidelity,
        hydrated_points: twinProof.hydrated_points,
        project_path: twinProof.project_path,
        predicted_output_changes: twinProof.predicted_output_changes,
      },
    });
  }

  // 5. Build canonical hash & persist Change Request for Out-of-Band Human Sign-Off
  const proposalId = `CR-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const proposalHash = computeCanonicalProposalHash({
    driver_id: driver.driverId,
    target_id: driver.targetId,
    device: baseline.device,
    proposed_values: normalizedValues,
  });
  const now = Date.now();
  const ttlMs = policy.blast_radius.permit_ttl_sec * 1000;
  const devices = expandDeviceSequence(baseline.device, normalizedValues.length, driver.model);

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

  const { proposals } = ensureProposalsLoaded();
  proposals.set(proposalId, proposal);
  persistProposalsDb();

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
      simulation_fidelity: twinProof.simulation_fidelity,
    },
  });

  return {
    proposal: structuredClone(proposal),
    human_review_endpoint: `/api/safety/proposals/${proposalId}`,
  };
}

export function listChangeProposals(statusFilter?: string): ChangeProposal[] {
  pruneProposals();
  const { proposals } = ensureProposalsLoaded();
  const all = [...proposals.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  if (!statusFilter) return all.map((p) => structuredClone(p));
  const up = statusFilter.trim().toUpperCase();
  return all.filter((p) => p.status === up).map((p) => structuredClone(p));
}

export function getChangeProposal(proposalId: string): ChangeProposal | null {
  pruneProposals();
  const { proposals } = ensureProposalsLoaded();
  const prop = proposals.get(proposalId.trim());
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
  const { proposals, fingerprints } = ensureProposalsLoaded();
  const prop = proposals.get(proposalId.trim());
  if (!prop) {
    throw new FileTransformError(`Unknown change proposal "${proposalId}"`);
  }
  if (prop.status !== 'PENDING_APPROVAL') {
    throw new FileTransformError(`Proposal "${proposalId}" cannot be approved from status "${prop.status}".`);
  }
  const seenCreds = fingerprints.get(prop.proposal_id) ?? new Set<string>();
  if (
    prop.approvals.some((a) => a.engineer_id === engineerId) ||
    (credentialFingerprint && seenCreds.has(credentialFingerprint))
  ) {
    throw new FileTransformError(
      `DUAL_APPROVAL_SAME_ENGINEER: Engineer "${engineerId}" (or same credential) has already signed proposal "${proposalId}". Two-person sign-off requires a second distinct authorized engineer with their own credential (ISPSOFT_HUMAN_APPROVER_KEYS).`,
    );
  }

  // Validate signing secret BEFORE recording the final approval so we fail closed atomically
  const willFinishApproval = prop.approvals.length + 1 >= prop.required_approvals;
  if (willFinishApproval) {
    assertLiveWriteSigningConfigured();
  }

  prop.approvals.push({
    engineer_id: engineerId,
    approved_at: new Date().toISOString(),
    ...(note ? { note: note.trim() } : {}),
  });
  if (credentialFingerprint) {
    seenCreds.add(credentialFingerprint);
    fingerprints.set(prop.proposal_id, seenCreds);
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
    persistProposalsDb();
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
  persistProposalsDb();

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
  const { proposals } = ensureProposalsLoaded();
  const prop = proposals.get(proposalId.trim());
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
    commitPermitNonce(prop.issued_permit_nonce, Date.parse(prop.expires_at) || Date.now() + 300_000);
  }
  persistProposalsDb();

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
// 6. 8-Lock Serialized Atomic Safety Enforcement Gate
// =============================================================================

export interface GatedWriteExecutionResult {
  success: boolean;
  rolled_back: boolean;
  frozen_by_kill_switch?: boolean;
  watchdog_action_taken?: WatchdogAction;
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
    tripped_faults: Array<{
      device: string;
      observed: boolean | number;
      trip_value: boolean | number;
      action?: WatchdogAction;
      description?: string;
    }>;
  };
  audit_seq: number;
  audit_entry_hash: string;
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

  // LOCK 1: Global Plant Kill-Switch (Synchronous)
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

  // LOCK 2: Server Write Enable Environment Flag + Fail-Closed Signing Secret Check (Synchronous)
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
  assertLiveWriteSigningConfigured();

  // LOCK 3 & LOCK 4 (Part A — SYNCHRONOUS BEFORE ANY AWAIT!):
  // Verify cryptographic permit envelope & atomically reserve nonce in inFlightNonces
  // so two concurrent Promise.all requests carrying the same permit CANNOT double-spend!
  const envelopeCheck = verifyPermitEnvelopeSync(opts.permitToken ?? '', driver.targetId, cleanDevice);
  if (!envelopeCheck.valid) {
    appendOtAuditEvent({
      event_type: 'PERMIT_REJECTED',
      actor_type: 'safety_gate',
      actor_id: actorId,
      target: driver.targetId,
      device: cleanDevice,
      outcome: 'BLOCKED',
      details: { code: envelopeCheck.code, error: envelopeCheck.error },
    });
    throw new FileTransformError(`${envelopeCheck.code}: ${envelopeCheck.error}`);
  }
  const claims = envelopeCheck.claims;
  reservePermitNonceSync(claims.nonce);

  try {
    return await withTargetWriteLock(driver.targetId, async () => {
      // Re-check Kill-Switch inside mutex in case an operator tripped E-Stop while queued
      const ksLocked = getKillSwitchState();
      if (ksLocked.active || claims.epoch !== ksLocked.epoch) {
        throw new FileTransformError(
          `KILL_SWITCH_ACTIVE: Plant Kill-Switch engaged or epoch changed before wire write (${ksLocked.reason ?? 'epoch mismatch'}).`,
        );
      }

      // Read fresh live baseline & normalize values to canonical bit/word representation
      const preWrite = await driver.readDevice(cleanDevice, opts.values.length);
      const normalizedValues = normalizeValuesForDataType(preWrite.data_type, opts.values);

      // LOCK 4 (Part B): Canonical Payload Hash Match
      const canonicalHash = computeCanonicalProposalHash({
        driver_id: driver.driverId,
        target_id: driver.targetId,
        device: preWrite.device,
        proposed_values: normalizedValues,
      });
      if (claims.proposal_hash !== canonicalHash) {
        appendOtAuditEvent({
          event_type: 'PERMIT_REJECTED',
          actor_type: 'safety_gate',
          actor_id: actorId,
          target: driver.targetId,
          device: preWrite.device,
          payload_hash: canonicalHash,
          outcome: 'BLOCKED',
          details: { code: 'PERMIT_PAYLOAD_MISMATCH' },
        });
        throw new FileTransformError(
          'PERMIT_PAYLOAD_MISMATCH: Execution permit hash does not match the requested target, device, or values. Create a new proposal for altered parameters.',
        );
      }

      const { proposals } = ensureProposalsLoaded();
      const proposal = proposals.get(claims.proposal_id);

      // LOCK 5: Non-Overridable Deny-by-Default NAMUR VoR Re-Check (even AFTER human approval!)
      const policy = loadPlantSafetyPolicy();
      const projectPath = opts.projectPath ?? proposal?.project_path;
      const projectComments = readProjectCommentsSafe(projectPath);

      const vor = evaluateVorSafetyEnvelope({
        policy,
        device: preWrite.device,
        values: normalizedValues,
        model: driver.model,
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

      // LOCK 7: Stateless Signed Pre-Write Live Drift Check + Mandatory Pre-Write Backup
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

      // LOCK 8: Persist Consumed Nonce & Rate Timestamp -> Wire Write -> Canary Readback -> Watchdog Poll
      commitPermitNonce(claims.nonce, claims.expires_at);
      recordLiveWriteTimestamp(policy.blast_radius.window_ms);

      const written = await driver.writeDevice(preWrite.device, normalizedValues);
      const readback = await driver.readDevice(preWrite.device, normalizedValues.length);
      const verifiedMatch = valuesEqual(readback.values, normalizedValues);

      // Post-write fault watchdog polling
      const trippedFaults: Array<{
        device: string;
        observed: boolean | number;
        trip_value: boolean | number;
        action?: WatchdogAction;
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
              ...(rule.action ? { action: rule.action } : {}),
              ...(rule.description ? { description: rule.description } : {}),
            });
          }
        }
      }

      // Handle readback mismatch OR watchdog fault trip:
      // Default = FREEZE_AND_ALERT (engage Plant Kill-Switch, do NOT blindly write back to a tripped machine)
      // Opt-In = AUTO_ROLLBACK (only when explicitly configured globally or on the tripped rule)
      if (!verifiedMatch || trippedFaults.length > 0) {
        const incidentReason = !verifiedMatch
          ? `Canary readback mismatch on ${preWrite.device}: expected ${JSON.stringify(normalizedValues)}, observed ${JSON.stringify(readback.values)}`
          : `Post-write safety watchdog tripped on [${trippedFaults.map((f) => `${f.device}=${String(f.observed)}`).join(', ')}]`;

        const anyFreezeRule = trippedFaults.some((f) => f.action === 'FREEZE_AND_ALERT');
        const allOptInRollback =
          trippedFaults.length > 0
            ? !anyFreezeRule &&
              trippedFaults.every((f) => (f.action ?? policy.watchdog_action) === 'AUTO_ROLLBACK')
            : policy.watchdog_action === 'AUTO_ROLLBACK';

        // Record last live write so a human can inspect or trigger explicit emergency rollback if needed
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

        if (!allOptInRollback) {
          // FREEZE_AND_ALERT (Default Safe Industrial Posture)
          engagePlantKillSwitch(
            'safety_gate',
            'watchdog_freeze_guard',
            `${incidentReason}. Plant frozen via Kill-Switch for human controls-engineer inspection (no blind auto-rollback).`,
          );

          if (proposal) {
            proposal.status = 'FROZEN';
            proposal.status_reason = incidentReason;
            proposal.pre_write_backup_path = backupPath;
            persistProposalsDb();
          }

          const freezeAudit = appendOtAuditEvent({
            event_type: 'WATCHDOG_FREEZE_TRIGGERED',
            actor_type: 'safety_gate',
            actor_id: 'watchdog_freeze_guard',
            target: driver.targetId,
            device: preWrite.device,
            proposal_id: claims.proposal_id,
            payload_hash: canonicalHash,
            outcome: 'FROZEN',
            details: {
              incident_reason: incidentReason,
              action_taken: 'FREEZE_AND_ALERT',
              previous_values: preWrite.values,
              written_values: normalizedValues,
              backup_path: backupPath,
              tripped_faults: trippedFaults,
            },
          });

          return {
            success: false,
            rolled_back: false,
            frozen_by_kill_switch: true,
            watchdog_action_taken: 'FREEZE_AND_ALERT',
            rollback_reason: incidentReason,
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
            audit_seq: freezeAudit.seq,
            audit_entry_hash: freezeAudit.entry_hash,
          };
        }

        // Opt-In AUTO_ROLLBACK with verified readback & fail-safe kill-switch fallback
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
              rollback_reason: incidentReason,
              rollback_error: rbErrMsg,
              backup_path: backupPath,
            },
          });
          throw new FileTransformError(
            `CRITICAL_ROLLBACK_FAILED: ${incidentReason}; rollback also failed (${rbErrMsg}). Plant Kill-Switch has been engaged automatically; restore manually from ${backupPath}.`,
          );
        }

        if (proposal) {
          proposal.status = 'ROLLED_BACK';
          proposal.status_reason = incidentReason;
          proposal.pre_write_backup_path = backupPath;
          persistProposalsDb();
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
            rollback_reason: incidentReason,
            action_taken: 'AUTO_ROLLBACK',
            restored_values: preWrite.values,
            backup_path: backupPath,
            tripped_faults: trippedFaults,
          },
        });

        return {
          success: false,
          rolled_back: true,
          frozen_by_kill_switch: false,
          watchdog_action_taken: 'AUTO_ROLLBACK',
          rollback_reason: incidentReason,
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
        persistProposalsDb();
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
        frozen_by_kill_switch: false,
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
    });
  } finally {
    releaseInFlightNonce(claims.nonce);
  }
}

// =============================================================================
// 7. Safety Posture Summary & MOC Compliance Dossier Export
// =============================================================================

export function getOtSafetyStatusSnapshot(): Record<string, unknown> {
  pruneProposals();
  const policy = loadPlantSafetyPolicy();
  const ks = getKillSwitchState();
  const chain = verifyOtAuditChain();
  const writesEnv = String(process.env.ISPSOFT_LIVE_PLC_WRITES_ENABLED ?? '').trim().toLowerCase();
  const writesEnabled = writesEnv === 'true' || writesEnv === '1' || writesEnv === 'yes';
  const humanConfigured = isHumanApprovalConfigured();
  const signingConfigured = isPermitSigningConfigured();

  const { proposals } = ensureProposalsLoaded();
  const list = [...proposals.values()];
  return {
    success: true,
    safety_architecture: 'Zero-Trust OT Safety Control Plane (NAMUR NE 178 VoR + IEC 61511 + IEC 62443-3-3 + NIST SP 800-82)',
    live_writes_env_enabled: writesEnabled,
    human_approval_configured: humanConfigured,
    permit_signing_configured: signingConfigured,
    effective_live_write_mode: ks.active
      ? 'FROZEN_BY_KILL_SWITCH'
      : !writesEnabled
        ? 'READ_ONLY_DEFAULT'
        : !humanConfigured || !signingConfigured
          ? 'MISCONFIGURED_FAIL_CLOSED'
          : policy.allowed_write_addresses.length === 0
            ? 'DENY_ALL_EMPTY_ALLOWLIST'
            : 'HUMAN_PERMIT_GATED',
    kill_switch: ks,
    policy_summary: {
      policy_version: policy.policy_version,
      updated_by: policy.updated_by,
      allowed_write_addresses_count: policy.allowed_write_addresses.length,
      allowed_write_addresses: policy.allowed_write_addresses,
      forbidden_addresses_count: policy.forbidden_addresses.length,
      numeric_limits_count: Object.keys(policy.numeric_limits).length,
      permissive_gate: policy.permissive_gate,
      watchdog_action: policy.watchdog_action,
      watchdog_fault_devices_count: policy.watchdog_fault_devices.length,
      dual_approval_required: policy.dual_approval_required,
      dual_approval_addresses: policy.dual_approval_addresses,
      require_shadow_twin_proof: policy.require_shadow_twin_proof,
      blast_radius: policy.blast_radius,
    },
    proposals_summary: {
      total: list.length,
      pending_approval: list.filter((p) => p.status === 'PENDING_APPROVAL').length,
      approved: list.filter((p) => p.status === 'APPROVED').length,
      executed: list.filter((p) => p.status === 'EXECUTED').length,
      frozen: list.filter((p) => p.status === 'FROZEN').length,
      rolled_back: list.filter((p) => p.status === 'ROLLED_BACK').length,
      rejected: list.filter((p) => p.status === 'REJECTED').length,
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
    schema: 'iec62443-namur-moc-dossier/2.0',
    generated_at: generatedAt,
    plant_name: plantName,
    auditor_name: auditorName,
    standards_alignment: [
      'NAMUR NOA NE 178 (Verification of Request / VoR)',
      'IEC 61511 Clause 8.2.4 (BPCS/SIS Separation & Safe-State Latching)',
      'IEC 62443-3-3 FR 1/FR 2/FR 3/FR 6/FR 7 (Auth, Use Control, Integrity, Local Hash-Chained Audit, Resilience)',
      'NIST SP 800-82 Rev. 3 (ICS Management of Change & Deny-by-Default Safety Envelopes)',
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
    `- **Audit Ledger Chain Valid**: \`${String(chain.valid)}\` (${chain.entry_count} entries, scope=\`${chain.attestation_scope}\`, head \`${chain.head_hash.slice(0, 16)}...\`)`,
    ``,
    `## Active Deny-by-Default NAMUR VoR Safety Policy`,
    `- Allowed Writable Addresses: ${policy.allowed_write_addresses.length > 0 ? policy.allowed_write_addresses.join(', ') : '(NONE — deny-by-default blocks all live writes)'}`,
    `- Forbidden Safety Zones: ${policy.forbidden_addresses.length > 0 ? policy.forbidden_addresses.join(', ') : '(Physical inputs X*/I* + SIS comment patterns enforced unconditionally)'}`,
    `- Engineering Numeric Clamps: ${Object.keys(policy.numeric_limits).length}`,
    `- Live Permissive Gate: ${policy.permissive_gate ? `${policy.permissive_gate.device} == ${String(policy.permissive_gate.expected_value)}` : 'Not configured'}`,
    `- Watchdog Action: \`${policy.watchdog_action}\` (${policy.watchdog_fault_devices.length} monitored fault rules)`,
    `- Dual-Key Two-Person Approval Required: ${policy.dual_approval_required ? 'GLOBAL' : policy.dual_approval_addresses.join(', ') || 'None'}`,
    ``,
    `## Recent Change Proposals (${proposals.length})`,
    ...proposals.slice(0, 20).map(
      (p) =>
        `- **${p.proposal_id}** [${p.status}] ${p.target_id} ${p.device}: ${JSON.stringify(p.baseline_values)} -> ${JSON.stringify(p.proposed_values)} (twin: ${p.shadow_twin_proof.simulation_fidelity}, approvers: ${p.approvals.map((a) => a.engineer_id).join(', ') || 'none'})`,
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

/** Test-only helper to reset in-memory caches between isolated test cases (simulates server restart) */
export function _resetOtSafetyRuntimeCacheForTests(): void {
  _resetStorageCachesForTests();
  _resetPolicyCachesForTests();
  _resetAuthPermitCachesForTests();
  proposalsCache = null;
  fingerprintsCache = null;
  targetWriteQueues.clear();
}
