import { FileTransformError } from '../limits.js';
import {
  POLICY_FILENAME,
  RATE_LIMIT_FILENAME,
  appendOtAuditEvent,
  readSafetyFileText,
  writeSafetyFileAtomic,
} from './storage.js';

// =============================================================================
// 1. Deny-by-Default NAMUR NE 178 (VoR) & IEC 61511 Plant Safety Policy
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

export type WatchdogAction = 'FREEZE_AND_ALERT' | 'AUTO_ROLLBACK';

export interface WatchdogFaultRule {
  device: string;
  trip_value: boolean | number;
  /** Optional per-rule override; defaults to policy.watchdog_action ('FREEZE_AND_ALERT') */
  action?: WatchdogAction;
  description?: string;
}

export interface PlantSafetyPolicy {
  policy_version: string;
  updated_at: string;
  updated_by: string;
  /**
   * DENY-BY-DEFAULT write allowlist.
   * Empty array = ZERO live writes allowed until a human controls engineer explicitly allowlists target addresses
   * (supports exact e.g. D202, prefix wildcard e.g. D2*, numeric ranges e.g. D200-D210 or octal Y0-Y17, dotted AS ranges Y0.0-Y0.15).
   */
  allowed_write_addresses: string[];
  /** Addresses unconditionally blocked from live AI writes even if matched by allowlist */
  forbidden_addresses: string[];
  /** Device comment substrings unconditionally blocked (BPCS/SIS separation) */
  forbidden_comment_patterns: string[];
  /** Per-device numeric engineering bounds and max slew-rate delta per write */
  numeric_limits: Record<string, NumericLimitRule>;
  /** Optional live PLC maintenance-keyswitch / remote-write permissive bit or register */
  permissive_gate: PermissiveGateConfig | null;
  /** Optional fault/alarm coils or registers polled immediately after write */
  watchdog_fault_devices: WatchdogFaultRule[];
  /** Default post-write fault response: FREEZE_AND_ALERT (engage kill-switch) vs opt-in AUTO_ROLLBACK */
  watchdog_action: WatchdogAction;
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

export const DEFAULT_FORBIDDEN_COMMENT_PATTERNS = [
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
    policy_version: '2.0.0',
    updated_at: new Date().toISOString(),
    updated_by: 'system_default',
    allowed_write_addresses: [], // Deny-by-default: zero live writes until explicitly allowlisted
    forbidden_addresses: [],
    forbidden_comment_patterns: [...DEFAULT_FORBIDDEN_COMMENT_PATTERNS],
    numeric_limits: {},
    permissive_gate: null,
    watchdog_fault_devices: [],
    watchdog_action: 'FREEZE_AND_ALERT', // Freeze & alert human by default; auto-rollback is opt-in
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

function parseWatchdogAction(raw: unknown, fallback: WatchdogAction): WatchdogAction {
  if (raw === 'FREEZE_AND_ALERT' || raw === 'AUTO_ROLLBACK') return raw;
  return fallback;
}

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
        allowed_write_addresses: Array.isArray(parsed.allowed_write_addresses)
          ? parsed.allowed_write_addresses.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
          : def.allowed_write_addresses,
        forbidden_addresses: Array.isArray(parsed.forbidden_addresses)
          ? parsed.forbidden_addresses.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
          : def.forbidden_addresses,
        forbidden_comment_patterns:
          Array.isArray(parsed.forbidden_comment_patterns) && parsed.forbidden_comment_patterns.length > 0
            ? [
                ...new Set([
                  ...DEFAULT_FORBIDDEN_COMMENT_PATTERNS,
                  ...parsed.forbidden_comment_patterns.map((s) => String(s).trim().toLowerCase()).filter(Boolean),
                ]),
              ]
            : def.forbidden_comment_patterns,
        numeric_limits: parsed.numeric_limits && typeof parsed.numeric_limits === 'object' ? parsed.numeric_limits : {},
        watchdog_fault_devices: Array.isArray(parsed.watchdog_fault_devices) ? parsed.watchdog_fault_devices : [],
        watchdog_action: parseWatchdogAction(parsed.watchdog_action, def.watchdog_action),
        watchdog_settle_ms:
          typeof parsed.watchdog_settle_ms === 'number' && Number.isFinite(parsed.watchdog_settle_ms)
            ? Math.max(0, Math.min(5000, Math.round(parsed.watchdog_settle_ms)))
            : def.watchdog_settle_ms,
        dual_approval_addresses: Array.isArray(parsed.dual_approval_addresses)
          ? parsed.dual_approval_addresses.map((s) => String(s).trim().toUpperCase()).filter(Boolean)
          : [],
        blast_radius: {
          max_points_per_write: Math.max(
            1,
            Math.min(64, Number(parsed.blast_radius?.max_points_per_write ?? def.blast_radius.max_points_per_write)),
          ),
          max_writes_per_window: Math.max(
            1,
            Math.min(200, Number(parsed.blast_radius?.max_writes_per_window ?? def.blast_radius.max_writes_per_window)),
          ),
          window_ms: Math.max(
            5_000,
            Math.min(3_600_000, Number(parsed.blast_radius?.window_ms ?? def.blast_radius.window_ms)),
          ),
          permit_ttl_sec: Math.max(
            15,
            Math.min(3600, Number(parsed.blast_radius?.permit_ttl_sec ?? def.blast_radius.permit_ttl_sec)),
          ),
        },
      };
      return structuredClone(cachedPolicy);
    } catch {
      // Fall back to strict deny-by-default on malformed policy file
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

  // Validate allowed_write_addresses if supplied
  let validatedAllowed = cur.allowed_write_addresses;
  if (patch.allowed_write_addresses !== undefined) {
    if (!Array.isArray(patch.allowed_write_addresses)) {
      throw new FileTransformError('allowed_write_addresses must be an array of PLC device patterns.');
    }
    validatedAllowed = patch.allowed_write_addresses.map((s) => String(s).trim().toUpperCase()).filter(Boolean);
  }

  // Validate watchdog_action if supplied
  let validatedWatchdogAction = cur.watchdog_action;
  if (patch.watchdog_action !== undefined) {
    if (patch.watchdog_action !== 'FREEZE_AND_ALERT' && patch.watchdog_action !== 'AUTO_ROLLBACK') {
      throw new FileTransformError('watchdog_action must be "FREEZE_AND_ALERT" or "AUTO_ROLLBACK".');
    }
    validatedWatchdogAction = patch.watchdog_action;
  }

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
      if (w.action !== undefined && w.action !== 'FREEZE_AND_ALERT' && w.action !== 'AUTO_ROLLBACK') {
        throw new FileTransformError(
          `watchdog_fault_devices[${idx}].action must be "FREEZE_AND_ALERT" or "AUTO_ROLLBACK".`,
        );
      }
      return {
        device: dev,
        trip_value: w.trip_value,
        ...(w.action ? { action: w.action } : {}),
        ...(w.description ? { description: String(w.description) } : {}),
      };
    });
  }

  const next: PlantSafetyPolicy = {
    ...cur,
    ...patch,
    updated_at: new Date().toISOString(),
    updated_by: updatedBy,
    allowed_write_addresses: validatedAllowed,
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
    watchdog_action: validatedWatchdogAction,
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
      allowed_write_count: next.allowed_write_addresses.length,
      forbidden_count: next.forbidden_addresses.length,
      numeric_limit_count: Object.keys(next.numeric_limits).length,
      permissive_gate: next.permissive_gate?.device ?? null,
      watchdog_count: next.watchdog_fault_devices.length,
      watchdog_action: next.watchdog_action,
      dual_approval_required: next.dual_approval_required,
    },
  });
  return structuredClone(next);
}

// =============================================================================
// 2. Model-Aware Octal (DVP) vs. Decimal (AS/AH) Addressing Helpers
// =============================================================================

export function isOctalIoModel(model = 'ES2'): boolean {
  const up = (model || 'ES2').trim().toUpperCase();
  // Delta AS / AH series use decimal word.bit addressing (X0.0..X0.15, Y0.0..Y0.15)
  if (up.startsWith('AS') || up.startsWith('AH')) return false;
  return true;
}

function parseAddressLinearIndex(
  prefix: string,
  numStr: string,
  bitStr: string | undefined,
  model = 'ES2',
): number | null {
  const upPrefix = prefix.toUpperCase();
  if (bitStr !== undefined) {
    const word = parseInt(numStr, 10);
    const bit = parseInt(bitStr, 10);
    if (!Number.isFinite(word) || !Number.isFinite(bit) || bit < 0 || bit > 15) return null;
    return word * 16 + bit;
  }
  const useOctal = (upPrefix === 'X' || upPrefix === 'Y') && isOctalIoModel(model);
  if (useOctal) {
    if (!/^[0-7]+$/.test(numStr)) return null;
    return parseInt(numStr, 8);
  }
  if (!/^\d+$/.test(numStr)) return null;
  return parseInt(numStr, 10);
}

export function matchesDevicePattern(device: string, pattern: string, model = 'ES2'): boolean {
  const dev = device.trim().toUpperCase();
  const pat = pattern.trim().toUpperCase();
  if (!pat) return false;
  if (pat === dev) return true;
  if (pat.endsWith('*')) {
    return dev.startsWith(pat.slice(0, -1));
  }

  // Dotted bit range e.g. Y0.0-Y0.15 or Y0.0-0.15 (AS/AH series)
  const dotRangeM = /^([A-Z]+)(\d+)\.(\d+)-([A-Z]+)?(\d+)\.(\d+)$/.exec(pat);
  const dotDevM = /^([A-Z]+)(\d+)\.(\d+)$/.exec(dev);
  if (dotRangeM && dotDevM && dotRangeM[1] === dotDevM[1] && (!dotRangeM[4] || dotRangeM[4] === dotDevM[1])) {
    const start = parseAddressLinearIndex(dotRangeM[1], dotRangeM[2], dotRangeM[3], model);
    const end = parseAddressLinearIndex(dotRangeM[1], dotRangeM[5], dotRangeM[6], model);
    const idx = parseAddressLinearIndex(dotDevM[1], dotDevM[2], dotDevM[3], model);
    if (start !== null && end !== null && idx !== null) {
      return idx >= Math.min(start, end) && idx <= Math.max(start, end);
    }
    return false;
  }

  // Scalar numeric range e.g. Y0-Y17 (octal on DVP, decimal on AS/AH) or D200-D210
  const rangeM = /^([A-Z]+)(\d+)-([A-Z]+)?(\d+)$/.exec(pat);
  const devM = /^([A-Z]+)(\d+)$/.exec(dev);
  if (rangeM && devM && rangeM[1] === devM[1] && (!rangeM[3] || rangeM[3] === devM[1])) {
    const start = parseAddressLinearIndex(rangeM[1], rangeM[2], undefined, model);
    const end = parseAddressLinearIndex(rangeM[1], rangeM[4], undefined, model);
    const idx = parseAddressLinearIndex(devM[1], devM[2], undefined, model);
    if (start !== null && end !== null && idx !== null) {
      return idx >= Math.min(start, end) && idx <= Math.max(start, end);
    }
    return false;
  }

  return false;
}

export function expandDeviceSequence(baseDevice: string, count: number, model = 'ES2'): string[] {
  const clean = baseDevice.trim().toUpperCase();
  if (count <= 1) return [clean];

  // Dotted bit addressing e.g. Y0.14 -> Y0.14, Y0.15, Y1.0 (16 bits per word)
  const dotM = /^([A-Z]+)(\d+)\.(\d+)$/.exec(clean);
  if (dotM) {
    const prefix = dotM[1];
    const startLinear = parseInt(dotM[2], 10) * 16 + parseInt(dotM[3], 10);
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const lin = startLinear + i;
      out.push(`${prefix}${Math.floor(lin / 16)}.${lin % 16}`);
    }
    return out;
  }

  const m = /^([A-Z]+)(\d+)$/.exec(clean);
  if (!m) return [clean];
  const prefix = m[1];
  const isOctal = (prefix === 'X' || prefix === 'Y') && isOctalIoModel(model);
  const startNum = parseInt(m[2], isOctal ? 8 : 10);
  if (!Number.isFinite(startNum)) return [clean];
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(`${prefix}${(startNum + i).toString(isOctal ? 8 : 10)}`);
  }
  return out;
}

// =============================================================================
// 3. Persistent Sliding-Window Rate Limiter (Survives Server Restarts)
// =============================================================================

let cachedRateTimestamps: number[] | null = null;

function loadRateTimestamps(): number[] {
  if (cachedRateTimestamps) return cachedRateTimestamps;
  const raw = readSafetyFileText(RATE_LIMIT_FILENAME);
  const out: number[] = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'number' && Number.isFinite(item)) out.push(item);
        }
      }
    } catch {
      // Ignore corrupted rate limit cache; start clean
    }
  }
  cachedRateTimestamps = out;
  return out;
}

export function getRecentWriteCount(windowMs: number, now = Date.now()): number {
  const list = loadRateTimestamps();
  const cutoff = now - windowMs;
  const filtered = list.filter((ts) => ts >= cutoff);
  if (filtered.length !== list.length) {
    cachedRateTimestamps = filtered;
  }
  return filtered.length;
}

export function recordLiveWriteTimestamp(windowMs: number, now = Date.now()): void {
  const list = loadRateTimestamps();
  const cutoff = now - Math.max(windowMs, 3_600_000);
  const next = [...list.filter((ts) => ts >= cutoff), now];
  cachedRateTimestamps = next;
  writeSafetyFileAtomic(RATE_LIMIT_FILENAME, JSON.stringify(next));
}

// =============================================================================
// 4. Non-Overridable NAMUR VoR Safety Envelope Evaluator
// =============================================================================

export interface VorEvaluationResult {
  allowed: boolean;
  violations: Array<{ code: string; device: string; message: string }>;
  dual_approval_required: boolean;
  devices_checked: string[];
}

export function evaluateVorSafetyEnvelope(opts: {
  policy: PlantSafetyPolicy;
  device: string;
  values: Array<boolean | number>;
  model?: string;
  baselineValues?: Array<boolean | number>;
  projectComments?: Record<string, string>;
  checkRateLimit?: boolean;
}): VorEvaluationResult {
  const { policy, values, baselineValues, projectComments } = opts;
  const model = opts.model ?? 'ES2';
  const violations: Array<{ code: string; device: string; message: string }> = [];
  const devices = expandDeviceSequence(opts.device, values.length, model);

  // 1. Blast-radius point count cap
  if (values.length > policy.blast_radius.max_points_per_write) {
    violations.push({
      code: 'VOR_BLAST_RADIUS_EXCEEDED',
      device: opts.device.toUpperCase(),
      message: `Write touches ${values.length} points, exceeding plant safety cap of ${policy.blast_radius.max_points_per_write} points per write.`,
    });
  }

  // 2. Persistent sliding-window rate limit
  if (opts.checkRateLimit) {
    const recentCount = getRecentWriteCount(policy.blast_radius.window_ms);
    if (recentCount >= policy.blast_radius.max_writes_per_window) {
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

    // 4. DENY-BY-DEFAULT Writable Address Allowlist (must explicitly match at least one pattern!)
    const isAllowlisted =
      policy.allowed_write_addresses.length > 0 &&
      policy.allowed_write_addresses.some((pat) => matchesDevicePattern(dev, pat, model));
    if (!isAllowlisted) {
      violations.push({
        code: 'VOR_ADDRESS_NOT_ALLOWLISTED',
        device: dev,
        message:
          policy.allowed_write_addresses.length === 0
            ? `Deny-by-default block: "${dev}" is not allowlisted because policy.allowed_write_addresses is empty. A human controls engineer must explicitly allowlist writable addresses via PUT /api/safety/policy.`
            : `Deny-by-default block: "${dev}" is not in policy.allowed_write_addresses (${policy.allowed_write_addresses.join(', ')}).`,
      });
    }

    // 5. Plant-configured forbidden safety/SIS addresses (overrides allowlist!)
    if (policy.forbidden_addresses.some((pat) => matchesDevicePattern(dev, pat, model))) {
      violations.push({
        code: 'VOR_FORBIDDEN_SAFETY_ZONE',
        device: dev,
        message: `Address "${dev}" is locked in the plant Safety/SIS Forbidden Zone policy and cannot be modified by AI-assisted workflows.`,
      });
    }

    // 6. Comment-based SIS / E-Stop isolation (BPCS vs. SIS separation)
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

    // 7. Dual-approval zone detection
    if (!dualRequired && policy.dual_approval_addresses.some((pat) => matchesDevicePattern(dev, pat, model))) {
      dualRequired = true;
    }

    // 8. Numeric engineering bounds [min, max] & slew-rate (max_delta) check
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

export function _resetPolicyCachesForTests(): void {
  cachedPolicy = null;
  cachedRateTimestamps = null;
}
