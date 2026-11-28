import React, { useState } from 'react';
import { CheckCircle2, Play, Plus, RotateCcw, Save, ShieldCheck, Trash2, XCircle } from 'lucide-react';
import type { WorkbenchSnapshot } from '../types';

interface FatSuiteViewProps {
  snapshot: WorkbenchSnapshot;
  busy: boolean;
  onInvariantAction: (payload: Record<string, unknown>) => void;
  onFatAction: (payload: Record<string, unknown>) => void;
  onResetCoverage: () => void;
}

export const FatSuiteView: React.FC<FatSuiteViewProps> = ({
  snapshot,
  busy,
  onInvariantAction,
  onFatAction,
  onResetCoverage,
}) => {
  const [ruleName, setRuleName] = useState('Fill & Drain Mutual Exclusion');
  const [ruleExpr, setRuleExpr] = useState('!(Y0 && Y1)');
  const [stopOnViol, setStopOnViol] = useState(true);
  const [selectedSuitePath, setSelectedSuitePath] = useState('');

  const { coverage, invariants, fat_run, saved_fat_suites } = snapshot;
  const totalViolations = invariants.reduce((acc, r) => acc + r.violation_count, 0);

  const handleAddRule = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleExpr.trim()) return;
    onInvariantAction({
      action: 'add',
      name: ruleName.trim() || 'Safety Rule',
      expression: ruleExpr.trim(),
      severity: 'critical',
      stop_on_violation: stopOnViol,
      enabled: true,
    });
  };

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#1F2937]">
        <div>
          <h1 className="text-base font-semibold text-[#F3F4F6]">
            Automated FAT Suite, Safety Invariants &amp; Logic Coverage
          </h1>
          <p className="text-xs text-[#9CA3AF] mt-0.5">
            Run deterministic Factory Acceptance Test scenarios, enforce continuous per-scan safety assertions, and verify 100% logic path coverage.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onFatAction({ action: 'save' })}
            className="h-8 px-3 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#E5E7EB] flex items-center gap-1.5 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5 text-[#06B6D4]" />
            <span>Save .fat.json</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              onFatAction({
                action: 'run',
                ...(selectedSuitePath ? { suite_path: selectedSuitePath } : {}),
              })
            }
            className="h-8 px-3.5 rounded-sm bg-[#10B981] hover:bg-[#34D399] text-[#0B0F17] font-semibold text-xs flex items-center gap-1.5 cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            <span>Run FAT Suite</span>
          </button>
        </div>
      </div>

      {/* Top Row: Automated FAT Runner + Continuous Safety Invariants */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* FAT Runner (7 cols) */}
        <div className="xl:col-span-7 bg-[#111827] border border-[#1F2937] rounded-sm overflow-hidden flex flex-col">
          <div className="px-4 py-2.5 border-b border-[#1F2937] flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#F3F4F6]">
              Factory Acceptance Test Runner
            </span>
            <select
              aria-label="Select FAT suite"
              value={selectedSuitePath}
              onChange={(e) => setSelectedSuitePath(e.target.value)}
              className="h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#D1D5DB]"
            >
              <option value="">Built-in Suite ({snapshot.default_fat_suite.scenarios.length} scenarios)</option>
              {saved_fat_suites.map((s) => (
                <option key={s.path} value={s.path}>
                  {s.name} ({s.path})
                </option>
              ))}
            </select>
          </div>

          <div className="p-4 space-y-3 flex-1">
            {fat_run ? (
              <>
                <div className="grid grid-cols-4 gap-2 font-mono text-center">
                  <div className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-2">
                    <div className="text-[10px] text-[#6B7280] uppercase">Result</div>
                    <div className={`text-xs font-bold mt-0.5 ${fat_run.passed ? 'text-[#10B981]' : 'text-[#EF4444]'}`}>
                      {fat_run.passed ? 'PASS' : 'FAIL'}
                    </div>
                  </div>
                  <div className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-2">
                    <div className="text-[10px] text-[#6B7280] uppercase">Passed</div>
                    <div className="text-xs font-bold text-[#10B981] mt-0.5 tabular-nums">
                      {fat_run.scenarios_passed}/{fat_run.scenarios_total}
                    </div>
                  </div>
                  <div className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-2">
                    <div className="text-[10px] text-[#6B7280] uppercase">Duration</div>
                    <div className="text-xs font-bold text-[#F3F4F6] mt-0.5 tabular-nums">
                      {fat_run.duration_ms}ms
                    </div>
                  </div>
                  <div className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-2">
                    <div className="text-[10px] text-[#6B7280] uppercase">Violations</div>
                    <div className={`text-xs font-bold mt-0.5 tabular-nums ${(fat_run.invariant_violations ?? 0) > 0 ? 'text-[#EF4444]' : 'text-[#10B981]'}`}>
                      {fat_run.invariant_violations ?? 0}
                    </div>
                  </div>
                </div>

                <div className="space-y-2 max-h-[300px] overflow-y-auto">
                  {(fat_run.scenario_results ?? []).map((sc) => (
                    <div key={sc.id} className="bg-[#0B0F17] border border-[#1F2937] rounded-sm overflow-hidden">
                      <div className="px-3 py-2 flex items-center justify-between gap-2 text-xs border-b border-[#1F2937]">
                        <div className="flex items-center gap-2 min-w-0">
                          {sc.passed ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-[#10B981] shrink-0" />
                          ) : (
                            <XCircle className="w-3.5 h-3.5 text-[#EF4444] shrink-0" />
                          )}
                          <span className="font-medium text-[#F3F4F6] truncate">{sc.name}</span>
                        </div>
                        <span className="font-mono text-[11px] text-[#9CA3AF] tabular-nums shrink-0">
                          {sc.steps_passed}/{sc.steps_total} steps · {sc.duration_ms}ms
                        </span>
                      </div>
                      <div className="divide-y divide-[#1F2937]/60 font-mono text-[11px]">
                        {sc.step_results.map((st) => (
                          <div key={st.step_index} className="px-3 py-1.5 flex items-center justify-between gap-2">
                            <span className={st.passed ? 'text-[#D1D5DB]' : 'text-[#FCA5A5]'}>
                              #{st.step_index + 1} [{st.action}] {st.name}
                              {st.error ? ` — ${st.error}` : ''}
                            </span>
                            <span className={st.passed ? 'text-[#10B981]' : 'text-[#EF4444]'}>
                              {st.passed ? 'PASS' : 'FAIL'}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="p-6 bg-[#0B0F17] border border-[#1F2937] rounded-sm text-center space-y-2">
                <div className="text-xs font-semibold text-[#F3F4F6]">
                  Ready to Run: {snapshot.default_fat_suite.name}
                </div>
                <p className="text-xs text-[#9CA3AF]">
                  {snapshot.default_fat_suite.scenarios.length} automated scenarios cover startup interlocks, power-cycle retain survival, and alarm trip verification.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Continuous Safety Invariants (5 cols) */}
        <div className="xl:col-span-5 bg-[#111827] border border-[#1F2937] rounded-sm overflow-hidden flex flex-col">
          <div className="px-4 py-2.5 border-b border-[#1F2937] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-[#06B6D4]" />
              <span className="text-xs font-semibold text-[#F3F4F6]">
                Continuous Safety Invariants ({invariants.length})
              </span>
            </div>
            {totalViolations > 0 && (
              <button
                type="button"
                onClick={() => onInvariantAction({ action: 'clear_violations' })}
                className="text-[11px] px-2 py-0.5 rounded-sm bg-[#EF4444]/15 border border-[#EF4444]/40 text-[#EF4444] cursor-pointer"
              >
                Clear Violations
              </button>
            )}
          </div>

          <div className="p-3 space-y-2 flex-1 max-h-[260px] overflow-y-auto">
            {invariants.length === 0 ? (
              <div className="text-xs text-[#6B7280] p-2">
                No safety invariants configured. Add a boolean invariant evaluated on every scan below.
              </div>
            ) : (
              invariants.map((inv) => (
                <div
                  key={inv.id}
                  className={`p-2.5 rounded-sm border text-xs ${
                    inv.violation_count > 0
                      ? 'bg-[#EF4444]/10 border-[#EF4444]/50'
                      : 'bg-[#0B0F17] border-[#1F2937]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[#F3F4F6] truncate">{inv.name}</span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span
                        className={`font-mono text-[10px] px-1.5 py-0.5 rounded-sm border tabular-nums ${
                          inv.violation_count > 0
                            ? 'bg-[#EF4444]/20 text-[#EF4444] border-[#EF4444]/50'
                            : 'bg-[#10B981]/15 text-[#10B981] border-[#10B981]/40'
                        }`}
                      >
                        {inv.violation_count > 0 ? `${inv.violation_count} VIOL` : 'OK'}
                      </span>
                      <button
                        type="button"
                        aria-label={`Delete invariant ${inv.name}`}
                        onClick={() => onInvariantAction({ action: 'delete', id: inv.id })}
                        className="p-1 text-[#6B7280] hover:text-[#EF4444] cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="font-mono text-[11px] text-[#06B6D4] mt-1">{inv.expression}</div>
                  {inv.last_violated_scan !== null && (
                    <div className="font-mono text-[10px] text-[#FCA5A5] mt-1">
                      Last violated at scan #{inv.last_violated_scan}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          <form onSubmit={handleAddRule} className="p-3 border-t border-[#1F2937] bg-[#0B0F17] space-y-2">
            <div className="text-[10px] uppercase tracking-wider font-semibold text-[#9CA3AF]">
              Add Continuous Invariant Rule
            </div>
            <input
              type="text"
              value={ruleName}
              onChange={(e) => setRuleName(e.target.value)}
              placeholder="Rule name"
              className="w-full h-7 px-2 bg-[#111827] border border-[#374151] rounded-sm text-xs text-[#F3F4F6]"
            />
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={ruleExpr}
                onChange={(e) => setRuleExpr(e.target.value)}
                placeholder="!(Y0 && Y1)"
                className="flex-1 h-7 px-2 bg-[#111827] border border-[#374151] rounded-sm text-xs font-mono text-[#06B6D4]"
              />
              <button
                type="submit"
                className="h-7 px-3 rounded-sm bg-[#06B6D4] hover:bg-[#22D3EE] text-[#0B0F17] font-semibold text-xs flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add</span>
              </button>
            </div>
            <label className="flex items-center gap-2 text-[11px] text-[#9CA3AF] cursor-pointer">
              <input
                type="checkbox"
                checked={stopOnViol}
                onChange={(e) => setStopOnViol(e.target.checked)}
                className="accent-[#06B6D4]"
              />
              <span>Auto-pause PLC immediately on violation</span>
            </label>
          </form>
        </div>
      </div>

      {/* Bottom: Logic Execution Coverage Breakdown */}
      <div className="bg-[#111827] border border-[#1F2937] rounded-sm p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Logic Execution Coverage — {coverage.coverage_percent}% ({coverage.covered_items}/{coverage.total_items} paths)
            </h2>
          </div>
          <button
            type="button"
            onClick={onResetCoverage}
            className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#D1D5DB] flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Reset Coverage</span>
          </button>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 font-mono text-xs">
          {[
            {
              label: 'LD Rungs',
              detail: `${coverage.breakdown.ld_rungs.energized}/${coverage.breakdown.ld_rungs.total} energized`,
              pct: coverage.breakdown.ld_rungs.total > 0 ? Math.round((coverage.breakdown.ld_rungs.energized / coverage.breakdown.ld_rungs.total) * 100) : 100,
            },
            {
              label: 'ST Branches',
              detail: `${coverage.breakdown.st_branches.covered}/${coverage.breakdown.st_branches.total} branches`,
              pct: coverage.breakdown.st_branches.total > 0 ? Math.round((coverage.breakdown.st_branches.covered / coverage.breakdown.st_branches.total) * 100) : 100,
            },
            {
              label: 'SFC Steps',
              detail: `${coverage.breakdown.sfc_steps.covered}/${coverage.breakdown.sfc_steps.total} steps`,
              pct: coverage.breakdown.sfc_steps.total > 0 ? Math.round((coverage.breakdown.sfc_steps.covered / coverage.breakdown.sfc_steps.total) * 100) : 100,
            },
            {
              label: 'FBD Blocks',
              detail: `${coverage.breakdown.fbd_blocks.covered}/${coverage.breakdown.fbd_blocks.total} blocks`,
              pct: coverage.breakdown.fbd_blocks.total > 0 ? Math.round((coverage.breakdown.fbd_blocks.covered / coverage.breakdown.fbd_blocks.total) * 100) : 100,
            },
          ].map((b) => (
            <div key={b.label} className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[#9CA3AF] text-[11px]">{b.label}</span>
                <span className="text-[#06B6D4] font-bold tabular-nums">{b.pct}%</span>
              </div>
              <div className="h-1.5 bg-[#1F2937] rounded-xs mt-2 overflow-hidden">
                <div className="h-full bg-[#06B6D4]" style={{ width: `${Math.min(100, b.pct)}%` }} />
              </div>
              <div className="text-[10px] text-[#6B7280] mt-1.5">{b.detail}</div>
            </div>
          ))}
        </div>

        {coverage.uncovered_items.length > 0 && (
          <div className="border-t border-[#1F2937] pt-3">
            <div className="text-[10px] uppercase tracking-wider font-semibold text-[#F59E0B] mb-1.5">
              Uncovered Paths Remaining ({coverage.uncovered_items.length})
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5 max-h-28 overflow-y-auto font-mono text-[11px]">
              {coverage.uncovered_items.slice(0, 12).map((u, idx) => (
                <div key={idx} className="px-2.5 py-1 bg-[#0B0F17] border border-[#1F2937] rounded-sm text-[#D1D5DB] truncate">
                  <span className="text-[#F59E0B] mr-1.5">[{u.kind}]</span>
                  {u.pou}: {u.item} — {u.reason}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
