import crypto from 'node:crypto';
import { FileTransformError } from '../limits.js';
import {
  CONSUMED_NONCES_FILENAME,
  canonicalJson,
  getKillSwitchState,
  readSafetyFileText,
  sha256Hex,
  timingSafeMatch,
  writeSafetyFileAtomic,
} from './storage.js';

// =============================================================================
// 1. Out-of-Band Human Engineer Authentication (Zero Shared Secret With MCP Agents)
// =============================================================================

export interface HumanAuthResult {
  authenticated: boolean;
  engineer_id?: string;
  /** Internal SHA-256 fingerprint of the verified credential — prevents dual-key spoofing via X-Operator-Id */
  credential_fingerprint?: string;
  configured: boolean;
  error?: string;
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
// 2. Cryptographic Single-Use Execution Permit Authority (Fail-Closed Signing Key)
// =============================================================================

export const MIN_PERMIT_SIGNING_SECRET_LEN = 32;

export function isPermitSigningConfigured(): boolean {
  const configured = (process.env.ISPSOFT_PERMIT_SIGNING_SECRET ?? '').trim();
  return configured.length >= MIN_PERMIT_SIGNING_SECRET_LEN;
}

/**
 * Fail-closed configuration check: refuses permit minting or live PLC writes
 * unless ISPSOFT_PERMIT_SIGNING_SECRET (>=32 chars) AND human approver keys
 * are explicitly configured. Never falls back to an ephemeral per-boot key!
 */
export function assertLiveWriteSigningConfigured(): Buffer {
  const secret = (process.env.ISPSOFT_PERMIT_SIGNING_SECRET ?? '').trim();
  if (secret.length < MIN_PERMIT_SIGNING_SECRET_LEN) {
    throw new FileTransformError(
      `MISCONFIGURED_LIVE_WRITE_GATE: ISPSOFT_PERMIT_SIGNING_SECRET must be explicitly set to a strong secret of at least ${MIN_PERMIT_SIGNING_SECRET_LEN} characters before signing permits or executing live PLC writes (ephemeral per-boot keys are prohibited).`,
    );
  }
  if (!isHumanApprovalConfigured()) {
    throw new FileTransformError(
      'MISCONFIGURED_LIVE_WRITE_GATE: Human approver credentials (ISPSOFT_HUMAN_APPROVER_SECRET or ISPSOFT_HUMAN_APPROVER_KEYS) must be configured before signing permits or executing live PLC writes.',
    );
  }
  return Buffer.from(secret, 'utf8');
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

// Persistent consumed nonce store + synchronous in-flight reservation lock
let consumedNoncesCache: Map<string, number> | null = null;
const inFlightNonces = new Set<string>();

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
      // Ignore malformed nonce cache; start clean
    }
  }
  consumedNoncesCache = map;
  return map;
}

export function isNonceConsumed(nonce: string): boolean {
  return loadConsumedNonces().has(nonce);
}

/**
 * Synchronously reserve a permit nonce BEFORE any async I/O (`await`).
 * Eliminates the concurrent Promise.all double-spend TOCTOU race.
 */
export function reservePermitNonceSync(nonce: string): void {
  if (inFlightNonces.has(nonce)) {
    throw new FileTransformError(
      'PERMIT_IN_FLIGHT: Execution permit is already being executed concurrently (concurrent double-spend blocked).',
    );
  }
  if (isNonceConsumed(nonce)) {
    throw new FileTransformError(
      'PERMIT_REPLAYED: Execution permit nonce was already consumed (single-use permits cannot be replayed).',
    );
  }
  inFlightNonces.add(nonce);
}

/**
 * Atomically persist the consumed nonce to disk before writing to the PLC wire,
 * and release the in-flight marker.
 */
export function commitPermitNonce(nonce: string, expiresAtMs: number): void {
  const map = loadConsumedNonces();
  const now = Date.now();
  for (const [k, exp] of map.entries()) {
    if (exp <= now) map.delete(k);
  }
  map.set(nonce, Math.max(expiresAtMs, now + 60_000));
  writeSafetyFileAtomic(CONSUMED_NONCES_FILENAME, JSON.stringify(Object.fromEntries(map.entries()), null, 2));
  inFlightNonces.delete(nonce);
}

export function releaseInFlightNonce(nonce: string): void {
  inFlightNonces.delete(nonce);
}

export function signPermitClaims(claims: PermitClaims): string {
  const key = assertLiveWriteSigningConfigured();
  const payloadB64 = Buffer.from(canonicalJson(claims), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', key)
    .update(`otv1.${payloadB64}`, 'utf8')
    .digest('base64url');
  return `otv1.${payloadB64}.${sig}`;
}

/**
 * Synchronous cryptographic envelope verification (signature, epoch, TTL, target, device, nonce).
 * Used BEFORE any async PLC network call so concurrent double-spends are blocked synchronously.
 */
export function verifyPermitEnvelopeSync(
  token: string,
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
  let signingKey: Buffer;
  try {
    signingKey = assertLiveWriteSigningConfigured();
  } catch (err) {
    return {
      valid: false,
      code: 'MISCONFIGURED_LIVE_WRITE_GATE',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const parts = clean.split('.');
  if (parts.length !== 3 || parts[0] !== 'otv1') {
    return { valid: false, code: 'PERMIT_INVALID', error: 'Malformed execution permit token format.' };
  }
  const [, payloadB64, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', signingKey)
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
  if (inFlightNonces.has(claims.nonce)) {
    return {
      valid: false,
      code: 'PERMIT_IN_FLIGHT',
      error: 'Execution permit is already being executed concurrently (concurrent double-spend blocked).',
    };
  }
  if (isNonceConsumed(claims.nonce)) {
    return {
      valid: false,
      code: 'PERMIT_REPLAYED',
      error: 'Execution permit nonce was already consumed (single-use permits cannot be replayed).',
    };
  }
  if (claims.target_id !== expectedTargetId || claims.device !== expectedDevice) {
    return {
      valid: false,
      code: 'PERMIT_SCOPE_MISMATCH',
      error: `Execution permit scope mismatch: permit authorizes ${claims.target_id}/${claims.device}, not ${expectedTargetId}/${expectedDevice}.`,
    };
  }
  return { valid: true, claims };
}

export function verifyExecutionPermitToken(
  token: string,
  expectedProposalHash: string,
  expectedTargetId: string,
  expectedDevice: string,
): { valid: true; claims: PermitClaims } | { valid: false; code: string; error: string } {
  const envCheck = verifyPermitEnvelopeSync(token, expectedTargetId, expectedDevice);
  if (!envCheck.valid) return envCheck;
  if (envCheck.claims.proposal_hash !== expectedProposalHash) {
    return {
      valid: false,
      code: 'PERMIT_PAYLOAD_MISMATCH',
      error: 'Execution permit hash does not match the requested target, device, or values. Create a new proposal for altered parameters.',
    };
  }
  return envCheck;
}

export function _resetAuthPermitCachesForTests(): void {
  consumedNoncesCache = null;
  inFlightNonces.clear();
}
