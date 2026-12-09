import { readDeviceComments } from '../authoring.js';
import { decodeContainer } from '../containers.js';
import { runDeepStaticProofs } from '../formalVerify.js';
import { computeContentHash, decodeCodepage } from '../limits.js';
import {
  controlSimulator,
  forceAndWriteSimulator,
  getWorkbenchSnapshot,
  startSimulatorSession,
  stepSimulator,
} from '../simulator.js';
import { hasFile, normalizeVirtualPath, readFileBuffer } from '../workspace.js';
import { expandDeviceSequence } from './policy.js';
import { PlcTargetDriver, canonicalJson, sha256Hex } from './storage.js';

export type SimulationFidelity = 'LIVE_HYDRATED' | 'ISOLATED_LOGIC_ONLY';

export interface ShadowTwinProofReceipt {
  executed: boolean;
  passed: boolean;
  /** Explicit honesty label: LIVE_HYDRATED (seeded with live PLC context) vs ISOLATED_LOGIC_ONLY (cold simulator) */
  simulation_fidelity: SimulationFidelity;
  hydrated_points: number;
  hydrated_devices: string[];
  hydration_warning?: string;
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

export function readProjectCommentsSafe(projectPath?: string): Record<string, string> {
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

const MAX_HYDRATION_POINTS = 24;

function extractCandidateContextDevices(
  comments: Record<string, string>,
  targetDevices: Set<string>,
): string[] {
  const candidates: string[] = [];
  for (const rawDev of Object.keys(comments)) {
    const dev = rawDev.trim().toUpperCase();
    if (!dev || targetDevices.has(dev)) continue;
    // Only hydrate readable standard PLC areas (X, Y, M, D, S)
    if (/^(X|Y|M|D|S)\d+(\.\d+)?$/.test(dev)) {
      candidates.push(dev);
      if (candidates.length >= MAX_HYDRATION_POINTS) break;
    }
  }
  return candidates;
}

export async function runShadowTwinPreflight(opts: {
  driver?: PlcTargetDriver;
  model?: string;
  projectPath?: string;
  device: string;
  values: Array<boolean | number>;
  baselineValues: Array<boolean | number>;
  skipLiveHydration?: boolean;
}): Promise<ShadowTwinProofReceipt> {
  if (!opts.projectPath) {
    const receiptBase = {
      executed: false,
      passed: true,
      simulation_fidelity: 'ISOLATED_LOGIC_ONLY' as SimulationFidelity,
      hydrated_points: 0,
      hydrated_devices: [] as string[],
      hydration_warning:
        'No workspace .isp project_path supplied; neither static proof nor Soft-PLC simulation was executed.',
      note: 'No workspace .isp project_path supplied; static & Soft-PLC shadow-twin dry-run skipped (set policy.require_shadow_twin_proof=true to enforce mandatory project-backed twin verification).',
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
  const projectComments = readProjectCommentsSafe(normPath);
  const model = opts.model ?? opts.driver?.model ?? 'ES2';

  const targetDevices = expandDeviceSequence(opts.device, opts.values.length, model);
  const targetSet = new Set(targetDevices);

  // Attempt live PLC context hydration (bounded read budget)
  const hydratedBits: Record<string, boolean> = {};
  const hydratedWords: Record<string, number> = {};
  const hydratedDevices: string[] = [];
  const hydrationErrors: string[] = [];

  if (opts.driver && !opts.skipLiveHydration) {
    const contextDevices = extractCandidateContextDevices(projectComments, targetSet);
    for (const ctxDev of contextDevices) {
      try {
        const res = await opts.driver.readDevice(ctxDev, 1);
        const val = res.values[0];
        if (typeof val === 'boolean') {
          hydratedBits[ctxDev] = val;
          hydratedDevices.push(ctxDev);
        } else if (typeof val === 'number' && Number.isFinite(val)) {
          hydratedWords[ctxDev] = val;
          hydratedDevices.push(ctxDev);
        }
      } catch (err) {
        hydrationErrors.push(`${ctxDev}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const fidelity: SimulationFidelity = hydratedDevices.length > 0 ? 'LIVE_HYDRATED' : 'ISOLATED_LOGIC_ONLY';
  const hydrationWarning =
    fidelity === 'LIVE_HYDRATED'
      ? hydrationErrors.length > 0
        ? `Partial live hydration (${hydratedDevices.length} points loaded, ${hydrationErrors.length} unreadable).`
        : undefined
      : 'Isolated logic check only: simulator was NOT hydrated with live plant I/O context; do not treat as a live plant-state proof.';

  const sess = startSimulatorSession(normPath, 50);
  const sid = sess.session_id;
  try {
    // 1. Seed hydrated live context + target baseline state, then run 2 baseline scans
    const baseBits: Record<string, boolean> = { ...hydratedBits };
    const baseWords: Record<string, number> = { ...hydratedWords };
    targetDevices.forEach((d, idx) => {
      const bv = opts.baselineValues[idx];
      if (typeof bv === 'boolean') baseBits[d] = bv;
      else if (typeof bv === 'number') baseWords[d] = bv;
    });
    if (Object.keys(baseBits).length > 0 || Object.keys(baseWords).length > 0) {
      forceAndWriteSimulator(sid, { bits: baseBits, words: baseWords });
    }
    stepSimulator(sid, 2);
    const snapBefore = getWorkbenchSnapshot(sid);

    // 2. Apply proposed live write inside isolated Shadow Twin and run 5 scan cycles
    const nextBits: Record<string, boolean> = {};
    const nextWords: Record<string, number> = {};
    targetDevices.forEach((d, idx) => {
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
    const label = fidelity === 'LIVE_HYDRATED' ? `live-hydrated (${hydratedDevices.length} pts)` : 'isolated logic check';
    const baseReceipt = {
      executed: true,
      passed,
      simulation_fidelity: fidelity,
      hydrated_points: hydratedDevices.length,
      hydrated_devices: hydratedDevices,
      ...(hydrationWarning ? { hydration_warning: hydrationWarning } : {}),
      project_path: normPath,
      project_content_hash: projectHash,
      static_proof_verdict: staticProof.verdict,
      static_blocking_findings: staticBlockers,
      scans_simulated: 5,
      invariant_violations: violatedInvariants,
      predicted_output_changes: outputChanges,
      note: passed
        ? `Shadow-Twin ${label} passed (static=${staticProof.verdict}, 5 scans, 0 invariant violations).`
        : `Shadow-Twin ${label} FAILED (static blockers=${staticBlockers}, invariant violations=${violatedInvariants.length}).`,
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
