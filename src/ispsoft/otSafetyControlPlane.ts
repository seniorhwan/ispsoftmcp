/**
 * Public facade for the Zero-Trust OT Safety Control Plane.
 * Implementation is cleanly modularized under ./safety/:
 *   - storage.ts      (isolated server-only atomic storage, local SHA-256 audit ledger, kill-switch)
 *   - policy.ts       (deny-by-default NAMUR VoR policy, octal/decimal addressing, persistent rate limits)
 *   - authPermits.ts  (human out-of-band auth, fail-closed signing secret, sync nonce double-spend lock)
 *   - shadowTwin.ts   (live-hydrated Soft-PLC pre-flight verifier with honest fidelity stamps)
 *   - gate.ts         (persisted proposals, per-target mutex, 8-lock gate, freeze-first watchdog, MOC dossier)
 */

export type {
  KillSwitchState,
  LastLiveWriteRecord,
  OtAuditEntry,
  OtAuditEventType,
  PlcPointReadResult,
  PlcPointWriteResult,
  PlcTargetDriver,
} from './safety/storage.js';
export {
  appendOtAuditEvent,
  getKillSwitchState,
  getOtSafetyStorageDir,
  listOtAuditEntries,
  releasePlantKillSwitch,
  verifyOtAuditChain,
} from './safety/storage.js';

export type {
  NumericLimitRule,
  PermissiveGateConfig,
  PlantSafetyPolicy,
  VorEvaluationResult,
  WatchdogAction,
  WatchdogFaultRule,
} from './safety/policy.js';
export {
  DEFAULT_FORBIDDEN_COMMENT_PATTERNS,
  createDefaultSafetyPolicy,
  evaluateVorSafetyEnvelope,
  expandDeviceSequence,
  isOctalIoModel,
  loadPlantSafetyPolicy,
  matchesDevicePattern,
  updatePlantSafetyPolicy,
} from './safety/policy.js';

export type {
  HumanAuthResult,
  PermitClaims,
} from './safety/authPermits.js';
export {
  MIN_PERMIT_SIGNING_SECRET_LEN,
  assertLiveWriteSigningConfigured,
  authenticateHumanOperator,
  isHumanApprovalConfigured,
  isPermitSigningConfigured,
  verifyExecutionPermitToken,
} from './safety/authPermits.js';

export type {
  ShadowTwinProofReceipt,
  SimulationFidelity,
} from './safety/shadowTwin.js';
export {
  runShadowTwinPreflight,
} from './safety/shadowTwin.js';

export type {
  ChangeProposal,
  GatedWriteExecutionResult,
  ProposalApprovalRecord,
  ProposalStatus,
} from './safety/gate.js';
export {
  _resetOtSafetyRuntimeCacheForTests,
  approveChangeProposalByHuman,
  createLiveChangeProposal,
  engagePlantKillSwitch,
  executeGatedLiveWrite,
  exportMocComplianceDossier,
  getChangeProposal,
  getOtSafetyStatusSnapshot,
  listChangeProposals,
  rejectChangeProposalByHuman,
} from './safety/gate.js';
