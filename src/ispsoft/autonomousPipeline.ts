import {
  ActuatorFeedbackLoop,
  AnalogProcessLoop,
  FatSuiteDocument,
  PlantTwinPresetId,
} from './simVerification.js';
import {
  controlSimulator,
  getSimCoverageReport,
  manageSimFatSuite,
  manageSimPlantTwin,
  manageSimSafetyInvariants,
  runSimPowerCycle,
  runSimSafetyAudit,
  startSimulatorSession,
} from './simulator.js';
import {
  AdversarialFuzzOptions,
  DeepStaticProofReport,
  runAdversarialFaultFuzzer,
  runDeepStaticProofs,
} from './formalVerify.js';
import { generateCommissioningHandoverPack } from './commissioningPack.js';
import { normalizeVirtualPath } from './workspace.js';

export interface AutonomousVerifyInput {
  project_path: string;
  plant_preset?: PlantTwinPresetId;
  actuator_loops?: ActuatorFeedbackLoop[];
  analog_loops?: AnalogProcessLoop[];
  safety_invariants?: Array<{ name: string; expression: string; description?: string; severity?: 'critical' | 'warning' }>;
  fat_suite?: FatSuiteDocument;
  fat_suite_path?: string;
  fuzz_options?: AdversarialFuzzOptions;
  run_adversarial_fuzz?: boolean;
  run_power_cycle_retain_audit?: boolean;
  min_coverage_pct?: number;
  generate_handover_on_pass?: boolean;
  engineer_name?: string;
  plant_area?: string;
}

export interface ActionableDefect {
  rank: number;
  stage: 'STATIC_PROOF' | 'FAT_SUITE' | 'ADVERSARIAL_FUZZ' | 'PRE_DOWNLOAD_AUDIT' | 'RETAIN_AUDIT' | 'COVERAGE';
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'INFO';
  rule: string;
  location: string;
  symbol: string;
  message: string;
  recommended_tool: string;
  remediation: string;
  counterexample?: Record<string, unknown>;
}

const SEVERITY_ORDER: Record<ActionableDefect['severity'], number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  INFO: 3,
};

export function runAutonomousVerifyLoop(input: AutonomousVerifyInput) {
  const normPath = normalizeVirtualPath(input.project_path);
  const defects: Omit<ActionableDefect, 'rank'>[] = [];

  // Stage 1: Deep Static Formal Proofs (Octal, 32-bit overlap, double coils, write-to-X, unresettable latch, SFC deadlock, races)
  const staticProof: DeepStaticProofReport = runDeepStaticProofs(normPath);
  for (const f of staticProof.findings) {
    defects.push({
      stage: 'STATIC_PROOF',
      severity: f.severity,
      rule: f.rule,
      location: `${f.pou}:${f.location}`,
      symbol: f.symbol,
      message: f.message,
      recommended_tool:
        f.rule === 'ILLEGAL_OCTAL_XY' || f.rule === 'REGISTER_32BIT_OVERLAP' || f.rule === 'REGISTER_32BIT_UNALIGNED'
          ? 'ispsoft_refactor_symbol'
          : f.rule === 'SFC_DEADLOCK_OR_UNREACHABLE'
            ? 'ispsoft_write_sfc_pou'
            : 'ispsoft_apply_project_transaction',
      remediation: f.remediation,
    });
  }

  // Stage 2: Soft-PLC Simulation + Plant Twin + Automated FAT Suite + Retain Power-Cycle + Coverage
  let fatResult: {
    total: number;
    passed: number;
    failed: number;
    scenarios: Array<{ id: string; name: string; passed: boolean; error?: string }>;
  } = { total: 0, passed: 0, failed: 0, scenarios: [] };
  let coveragePct = 0;
  let warmRetainedCount = 0;
  let coldResetCount = 0;
  let auditVerdict = 'NOT_RUN';

  const hasCompileBlockers = staticProof.findings.some((f) => f.rule === 'COMPILE_ERROR');
  if (!hasCompileBlockers) {
    const sess = startSimulatorSession(normPath, 50);
    const sid = sess.session_id;
    try {
      if (input.plant_preset) {
        manageSimPlantTwin(sid, {
          action: 'load_preset',
          preset_id: input.plant_preset,
          apply_suggested_invariants: true,
          source: 'mcp',
        });
      } else if ((input.actuator_loops?.length ?? 0) > 0 || (input.analog_loops?.length ?? 0) > 0) {
        manageSimPlantTwin(sid, { action: 'set_enabled', enabled: true, source: 'mcp' });
        for (const a of input.actuator_loops ?? []) {
          manageSimPlantTwin(sid, { action: 'upsert_actuator', actuator: a, source: 'mcp' });
        }
        for (const an of input.analog_loops ?? []) {
          manageSimPlantTwin(sid, { action: 'upsert_analog', analog: an, source: 'mcp' });
        }
      }

      for (const inv of input.safety_invariants ?? []) {
        manageSimSafetyInvariants(sid, {
          action: 'add',
          name: inv.name,
          expression: inv.expression,
          description: inv.description,
          severity: inv.severity ?? 'critical',
          stop_on_violation: false,
          source: 'mcp',
        });
      }

      const fatRun = manageSimFatSuite(sid, {
        action: 'run',
        suite: input.fat_suite,
        suite_path: input.fat_suite_path,
        source: 'mcp',
      }) as {
        result?: {
          passed?: boolean;
          passed_scenarios?: number;
          total_scenarios?: number;
          scenarios?: Array<{ id: string; name: string; passed: boolean; steps?: Array<{ passed: boolean; error?: string }> }>;
        };
      };

      const rawScenarios = fatRun.result?.scenarios ?? [];
      fatResult = {
        total: rawScenarios.length,
        passed: rawScenarios.filter((s) => s.passed).length,
        failed: rawScenarios.filter((s) => !s.passed).length,
        scenarios: rawScenarios.map((s) => ({
          id: s.id,
          name: s.name,
          passed: s.passed,
          ...(s.steps?.find((st) => !st.passed)?.error ? { error: s.steps.find((st) => !st.passed)?.error } : {}),
        })),
      };

      for (const sc of fatResult.scenarios) {
        if (!sc.passed) {
          defects.push({
            stage: 'FAT_SUITE',
            severity: 'CRITICAL',
            rule: 'FAT_SCENARIO_FAILED',
            location: `FAT:${sc.id}`,
            symbol: sc.name,
            message: `FAT scenario "${sc.name}" failed: ${sc.error ?? 'assertion mismatch'}`,
            recommended_tool: 'ispsoft_apply_project_transaction',
            remediation: `Inspect failing FAT step in "${sc.name}", fix PLC logic, and re-run ispsoft_autonomous_verify_loop.`,
          });
        }
      }

      if (input.run_power_cycle_retain_audit !== false) {
        const warm = runSimPowerCycle(sid, 'WARM', 'mcp');
        warmRetainedCount = warm.audit.retained_count;
        const cold = runSimPowerCycle(sid, 'COLD', 'mcp');
        coldResetCount = cold.audit.reset_count;
      }

      const cov = getSimCoverageReport(sid, false) as {
        summary?: { overall_pct?: number };
      };
      coveragePct = Number(cov.summary?.overall_pct ?? 0);
      const minCov = input.min_coverage_pct ?? 0;
      if (minCov > 0 && coveragePct < minCov) {
        defects.push({
          stage: 'COVERAGE',
          severity: 'MEDIUM',
          rule: 'LOW_COVERAGE',
          location: 'SIM_COVERAGE',
          symbol: `${coveragePct}%`,
          message: `Execution coverage (${coveragePct}%) is below required threshold (${minCov}%).`,
          recommended_tool: 'ispsoft_sim_fat_suite',
          remediation: `Add FAT test scenarios covering unexercised LD rungs, ST branches, or SFC transitions.`,
        });
      }

      const audit = runSimSafetyAudit(sid);
      auditVerdict = audit.verdict;
      for (const chk of audit.checks) {
        if (chk.status === 'fail') {
          defects.push({
            stage: 'PRE_DOWNLOAD_AUDIT',
            severity: 'HIGH',
            rule: `AUDIT_${chk.category.toUpperCase()}`,
            location: chk.id,
            symbol: chk.category,
            message: chk.message,
            recommended_tool: 'ispsoft_apply_project_transaction',
            remediation: chk.remediation ?? 'Resolve safety audit failure before commissioning.',
          });
        }
      }
    } finally {
      try {
        controlSimulator(sid, 'CLOSE');
      } catch {
        // ignore
      }
    }
  }

  // Stage 3: Adversarial Fault Fuzzer (E-Stop, 4-20mA wire break, stuck feedback, Start+Stop conflict, chatter, mid-cycle power loss)
  const fuzzReport =
    input.run_adversarial_fuzz !== false && !hasCompileBlockers
      ? runAdversarialFaultFuzzer(normPath, {
          plant_preset: input.plant_preset,
          actuator_loops: input.actuator_loops,
          analog_loops: input.analog_loops,
          safety_invariants: input.safety_invariants,
          ...input.fuzz_options,
        })
      : null;

  if (fuzzReport) {
    for (const cx of fuzzReport.counterexamples) {
      defects.push({
        stage: 'ADVERSARIAL_FUZZ',
        severity: cx.severity,
        rule: `FUZZ_${cx.scenario.toUpperCase()}`,
        location: `Scan#${cx.failing_scan}`,
        symbol: cx.scenario,
        message: cx.message,
        recommended_tool: 'ispsoft_apply_project_transaction',
        remediation: cx.remediation,
        counterexample: {
          fault_injected: cx.fault_injected,
          failing_scan: cx.failing_scan,
          violated_invariants: cx.violated_invariants,
          observed_outputs: cx.observed_outputs,
        },
      });
    }
  }

  // Rank defects by severity (CRITICAL -> HIGH -> MEDIUM -> INFO)
  defects.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const rankedDefects: ActionableDefect[] = defects.map((d, idx) => ({ rank: idx + 1, ...d }));

  const blockingCount = rankedDefects.filter((d) => d.severity === 'CRITICAL' || d.severity === 'HIGH').length;
  const readyForField = blockingCount === 0;

  // Stage 4: Optional auto-generation of complete commissioning handover pack when verified clean!
  const handoverPack =
    readyForField && input.generate_handover_on_pass
      ? generateCommissioningHandoverPack({
          project_path: normPath,
          engineer_name: input.engineer_name,
          plant_area: input.plant_area,
          static_proof: staticProof,
          fuzz_report: fuzzReport ?? undefined,
          fat_summary: {
            passed: fatResult.passed,
            failed: fatResult.failed,
            total: fatResult.total,
            coverage_pct: coveragePct,
          },
        })
      : null;

  return {
    success: true,
    project_path: normPath,
    project_content_hash: staticProof.project_content_hash,
    model: staticProof.model,
    ready_for_field_commissioning: readyForField,
    verdict: readyForField ? (rankedDefects.length === 0 ? 'VERIFIED_CLEAN' : 'VERIFIED_WITH_ADVISORIES') : 'DEFECTS_FOUND_HEAL_REQUIRED',
    blocking_defect_count: blockingCount,
    total_defect_count: rankedDefects.length,
    stages: {
      static_proof: {
        verdict: staticProof.verdict,
        summary: staticProof.summary,
      },
      fat_suite: fatResult,
      adversarial_fuzz: fuzzReport
        ? {
            survived_all: fuzzReport.survived_all,
            passed: fuzzReport.scenarios_passed,
            failed: fuzzReport.scenarios_failed,
            executed: fuzzReport.scenarios_executed,
          }
        : { skipped: true },
      power_cycle_retain: {
        warm_retained_count: warmRetainedCount,
        cold_reset_count: coldResetCount,
      },
      coverage_pct: coveragePct,
      pre_download_audit: auditVerdict,
    },
    defects: rankedDefects,
    next_agent_action: readyForField
      ? handoverPack
        ? `Project passed all formal proof, FAT, and adversarial fuzzing gates. Commissioning handover pack written to ${handoverPack.output_dir}.`
        : 'Project passed all verification gates! Call ispsoft_generate_commissioning_pack to export HMI/SCADA tags, I/O loop-check sheet, and hash-bound commissioning certificate.'
      : `Heal the top ${blockingCount} blocking defect(s) listed in defects[] (starting with #1: ${rankedDefects[0]?.rule} at ${rankedDefects[0]?.location}), then re-run ispsoft_autonomous_verify_loop.`,
    ...(handoverPack ? { handover_pack: handoverPack } : {}),
  };
}
