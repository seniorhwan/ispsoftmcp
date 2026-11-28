import React, { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, ShieldAlert, Zap } from 'lucide-react';
import type { WorkbenchNetwork, WorkbenchPou, WorkbenchSnapshot } from '../types';

interface LogicViewProps {
  snapshot: WorkbenchSnapshot;
  selectedPou: WorkbenchPou | null;
  onWriteIo: (payload: { bits?: Record<string, boolean>; force_bits?: Record<string, boolean | null> }) => void;
}

interface ParsedElement {
  kind: 'no' | 'nc' | 'coil' | 'box';
  opcode: string;
  operand: string;
  extra?: string;
}

function parseRungElements(il: string[]): ParsedElement[] {
  const els: ParsedElement[] = [];
  for (const raw of il) {
    const parts = raw.trim().split(/\s+/);
    const op = (parts[0] ?? '').toUpperCase();
    const operand = parts[1] ?? '';
    const extra = parts.slice(2).join(' ');
    if (['LD', 'AND', 'OR', 'LDP', 'LDF', 'ANDP', 'ANDF', 'ORP', 'ORF'].includes(op)) {
      els.push({ kind: 'no', opcode: op, operand });
    } else if (['LDI', 'ANI', 'ORI'].includes(op)) {
      els.push({ kind: 'nc', opcode: op, operand });
    } else if (['OUT', 'SET', 'RST'].includes(op)) {
      els.push({ kind: 'coil', opcode: op, operand });
    } else if (op && !['ANB', 'ORB', 'MPS', 'MRD', 'MPP', 'INV'].includes(op)) {
      els.push({ kind: 'box', opcode: op, operand, extra });
    }
  }
  return els;
}

const LadderRungSvg: React.FC<{
  net: WorkbenchNetwork;
  snapshot: WorkbenchSnapshot;
  onToggleAddr: (addr: string) => void;
}> = ({ net, snapshot, onToggleAddr }) => {
  const elements = useMemo(() => parseRungElements(net.il), [net.il]);
  const contacts = elements.filter((e) => e.kind === 'no' || e.kind === 'nc');
  const outputs = elements.filter((e) => e.kind === 'coil' || e.kind === 'box');

  const isAddrOn = (addr: string): boolean => {
    const key = addr.toUpperCase();
    if (key in snapshot.active_forces.bits) return Boolean(snapshot.active_forces.bits[key]);
    if (key in snapshot.bits) return Boolean(snapshot.bits[key]);
    if (key in snapshot.timers) return Boolean(snapshot.timers[key].done);
    if (key in snapshot.counters) return Boolean(snapshot.counters[key].done);
    return false;
  };

  const isAddrForced = (addr: string): boolean => {
    const key = addr.toUpperCase();
    return key in snapshot.active_forces.bits || key in snapshot.active_forces.words;
  };

  const width = Math.max(980, contacts.length * 108 + outputs.length * 130 + 140);
  const height = 74;
  const railY = 38;
  const railColor = net.energized ? '#10B981' : '#374151';

  return (
    <div className="bg-[#0B0F17] border border-[#1F2937] rounded-sm overflow-hidden">
      <div className="px-3 py-1.5 bg-[#111827] border-b border-[#1F2937] flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
            NW{String(net.index).padStart(2, '0')}
          </span>
          {net.label && (
            <span className="font-mono text-[11px] text-[#06B6D4] font-medium truncate">
              {net.label}
            </span>
          )}
          <span
            className={`font-mono text-[10px] px-1.5 py-0.5 rounded-sm border ${
              net.energized
                ? 'bg-[#10B981]/15 text-[#10B981] border-[#10B981]/40'
                : 'bg-[#161E2E] text-[#6B7280] border-[#1F2937]'
            }`}
          >
            {net.energized ? 'ENERGIZED' : 'IDLE'}
          </span>
        </div>
        <div className="flex items-center gap-3 font-mono text-[11px] text-[#9CA3AF] tabular-nums shrink-0">
          <span>Eval {net.evaluated_count}</span>
          <span className={net.energized_count > 0 ? 'text-[#10B981]' : 'text-[#6B7280]'}>
            Hit {net.energized_count}
          </span>
        </div>
      </div>

      <div className="overflow-x-auto">
        <svg
          width="100%"
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="xMidYMid meet"
          style={{ minWidth: `${Math.min(width, 760)}px` }}
          className="block select-none"
          role="img"
          aria-label={`Ladder network ${net.index} ${net.label || ''}`}
        >
          {/* Left & Right Power Rails */}
          <line x1={16} y1={8} x2={16} y2={height - 8} stroke="#10B981" strokeWidth={2.5} />
          <line x1={width - 16} y1={8} x2={width - 16} y2={height - 8} stroke={railColor} strokeWidth={2.5} />

          {/* Main horizontal bus */}
          <line x1={16} y1={railY} x2={width - 16} y2={railY} stroke={railColor} strokeWidth={1.75} />

          {/* Contacts */}
          {contacts.map((c, idx) => {
            const cx = 74 + idx * 104;
            const bitOn = isAddrOn(c.operand);
            const activePass = c.kind === 'no' ? bitOn : !bitOn;
            const forced = isAddrForced(c.operand);
            const stroke = forced ? '#F59E0B' : activePass ? '#10B981' : '#6B7280';
            const fill = forced ? 'rgba(245,158,11,0.14)' : activePass ? 'rgba(16,185,129,0.12)' : '#0B0F17';
            return (
              <g
                key={`${c.opcode}-${c.operand}-${idx}`}
                className="cursor-pointer"
                onClick={() => onToggleAddr(c.operand)}
              >
                <rect x={cx - 28} y={railY - 14} width={56} height={28} fill={fill} rx={2} />
                <line x1={cx - 12} y1={railY - 12} x2={cx - 12} y2={railY + 12} stroke={stroke} strokeWidth={2} />
                <line x1={cx + 12} y1={railY - 12} x2={cx + 12} y2={railY + 12} stroke={stroke} strokeWidth={2} />
                {c.kind === 'nc' && (
                  <line x1={cx - 8} y1={railY + 10} x2={cx + 8} y2={railY - 10} stroke={stroke} strokeWidth={1.75} />
                )}
                <text
                  x={cx}
                  y={railY - 18}
                  textAnchor="middle"
                  fill={forced ? '#F59E0B' : activePass ? '#F3F4F6' : '#9CA3AF'}
                  fontSize="11"
                  fontFamily="JetBrains Mono, monospace"
                  fontWeight="600"
                >
                  {c.operand}
                </text>
                <text
                  x={cx}
                  y={railY + 26}
                  textAnchor="middle"
                  fill="#6B7280"
                  fontSize="9"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {c.opcode}
                </text>
              </g>
            );
          })}

          {/* Coils & Instruction Boxes aligned near right rail */}
          {outputs.map((o, idx) => {
            const ox = width - 92 - (outputs.length - 1 - idx) * 124;
            const on = isAddrOn(o.operand) || net.energized;
            const forced = isAddrForced(o.operand);
            const stroke = forced ? '#F59E0B' : on ? '#10B981' : '#6B7280';

            if (o.kind === 'coil') {
              return (
                <g
                  key={`${o.opcode}-${o.operand}-${idx}`}
                  className="cursor-pointer"
                  onClick={() => onToggleAddr(o.operand)}
                >
                  <rect x={ox - 28} y={railY - 15} width={56} height={30} fill="#0B0F17" />
                  <path
                    d={`M ${ox - 12} ${railY - 12} A 14 14 0 0 0 ${ox - 12} ${railY + 12}`}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={2}
                  />
                  <path
                    d={`M ${ox + 12} ${railY - 12} A 14 14 0 0 1 ${ox + 12} ${railY + 12}`}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={2}
                  />
                  {o.opcode === 'SET' && (
                    <text x={ox} y={railY + 4} textAnchor="middle" fill={stroke} fontSize="10" fontFamily="JetBrains Mono">
                      S
                    </text>
                  )}
                  {o.opcode === 'RST' && (
                    <text x={ox} y={railY + 4} textAnchor="middle" fill={stroke} fontSize="10" fontFamily="JetBrains Mono">
                      R
                    </text>
                  )}
                  <text
                    x={ox}
                    y={railY - 18}
                    textAnchor="middle"
                    fill={forced ? '#F59E0B' : on ? '#10B981' : '#D1D5DB'}
                    fontSize="11"
                    fontFamily="JetBrains Mono, monospace"
                    fontWeight="700"
                  >
                    {o.operand}
                  </text>
                  <text
                    x={ox}
                    y={railY + 26}
                    textAnchor="middle"
                    fill="#6B7280"
                    fontSize="9"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {o.opcode}
                  </text>
                </g>
              );
            }

            const timerInfo = o.operand.startsWith('T') ? snapshot.timers[o.operand.toUpperCase()] : undefined;
            return (
              <g key={`${o.opcode}-${o.operand}-${idx}`}>
                <rect
                  x={ox - 52}
                  y={railY - 18}
                  width={104}
                  height={36}
                  rx={2}
                  fill={on ? 'rgba(6,182,212,0.14)' : '#111827'}
                  stroke={on ? '#06B6D4' : '#374151'}
                  strokeWidth={1.5}
                />
                <text
                  x={ox}
                  y={railY - 3}
                  textAnchor="middle"
                  fill="#06B6D4"
                  fontSize="10"
                  fontFamily="JetBrains Mono, monospace"
                  fontWeight="700"
                >
                  {o.opcode} {o.operand}
                </text>
                <text
                  x={ox}
                  y={railY + 11}
                  textAnchor="middle"
                  fill="#D1D5DB"
                  fontSize="9"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {timerInfo ? `PV=${timerInfo.pv}/${timerInfo.sv}` : o.extra || 'EXEC'}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};

export const LogicView: React.FC<LogicViewProps> = ({ snapshot, selectedPou, onWriteIo }) => {
  const [auditOpen, setAuditOpen] = useState(true);

  const toggleContactAddr = (addr: string) => {
    const key = addr.toUpperCase();
    if (!/^(X|Y|M|S|SM)\d+$/.test(key)) return;
    const current = key in snapshot.active_forces.bits ? snapshot.active_forces.bits[key] : Boolean(snapshot.bits[key]);
    onWriteIo({ bits: { [key]: !current } });
  };

  const stLinesWithValues = useMemo(() => {
    if (!selectedPou || (selectedPou.lang !== 'ST' && selectedPou.lang !== 'IL')) return [];
    const lines = selectedPou.st_code.split(/\r?\n/);
    return lines.map((line, i) => {
      const tokens = [...new Set(line.match(/\b(?:X|Y|M|D|T|C|S)\d+\b/gi) ?? [])];
      const liveTags = tokens.slice(0, 4).map((t) => {
        const up = t.toUpperCase();
        if (/^(D)\d+$/.test(up)) return `${up}=${snapshot.words[up] ?? 0}`;
        if (/^T\d+$/.test(up)) return `${up}=${snapshot.timers[up]?.pv ?? 0}`;
        if (/^C\d+$/.test(up)) return `${up}=${snapshot.counters[up]?.pv ?? 0}`;
        const on = up in snapshot.active_forces.bits ? snapshot.active_forces.bits[up] : Boolean(snapshot.bits[up]);
        return `${up}=${on ? '1' : '0'}`;
      });
      return { num: i + 1, text: line, liveTags };
    });
  }, [selectedPou, snapshot]);

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      {/* Header strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#1F2937]">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-base font-semibold text-[#F3F4F6]">
              {selectedPou ? selectedPou.name : 'No POU Selected'}
            </h1>
            {selectedPou && (
              <span className="font-mono text-[11px] px-1.5 py-0.5 rounded-sm bg-[#161E2E] border border-[#374151] text-[#06B6D4]">
                {selectedPou.lang} · {selectedPou.pou_type}
              </span>
            )}
          </div>
          <p className="text-xs text-[#9CA3AF] mt-0.5">
            Click any ladder contact or coil to toggle live I/O state and inspect power-flow energization.
          </p>
        </div>

        <div className="flex items-center gap-3 text-xs font-mono tabular-nums">
          <div className="px-2.5 py-1 bg-[#111827] border border-[#1F2937] rounded-sm">
            <span className="text-[#6B7280] mr-1.5">POU COV</span>
            <span className="text-[#06B6D4] font-semibold">{selectedPou?.coverage_percent ?? 0}%</span>
          </div>
          <div className="px-2.5 py-1 bg-[#111827] border border-[#1F2937] rounded-sm">
            <span className="text-[#6B7280] mr-1.5">AUDIT</span>
            <span className={snapshot.audit.ready_for_download ? 'text-[#10B981] font-semibold' : 'text-[#EF4444] font-semibold'}>
              {snapshot.audit.verdict}
            </span>
          </div>
        </div>
      </div>

      {/* POU Body Renderer */}
      {selectedPou?.lang === 'LD' && (
        <div className="space-y-3">
          {selectedPou.networks.length === 0 ? (
            <div className="p-6 bg-[#111827] border border-[#1F2937] rounded-sm text-xs text-[#9CA3AF]">
              This LD POU contains no ladder networks yet.
            </div>
          ) : (
            selectedPou.networks.map((net) => (
              <LadderRungSvg
                key={`${selectedPou.name}-${net.index}`}
                net={net}
                snapshot={snapshot}
                onToggleAddr={toggleContactAddr}
              />
            ))
          )}
        </div>
      )}

      {(selectedPou?.lang === 'ST' || selectedPou?.lang === 'IL') && (
        <div className="bg-[#0B0F17] border border-[#1F2937] rounded-sm overflow-hidden">
          <div className="px-3 py-2 bg-[#111827] border-b border-[#1F2937] flex items-center justify-between text-xs">
            <span className="font-mono text-[#9CA3AF]">
              Live Annotated {selectedPou.lang} Monitor
            </span>
            <span className="font-mono text-[11px] text-[#10B981] tabular-nums">
              {selectedPou.st_trace?.statements_executed ?? 0} stmts executed last scan
            </span>
          </div>
          <div className="divide-y divide-[#1F2937]/40 font-mono text-xs">
            {stLinesWithValues.map((row) => (
              <div
                key={row.num}
                className="px-3 py-1 flex items-center justify-between gap-4 hover:bg-[#111827]/70"
              >
                <div className="flex items-baseline gap-3 min-w-0">
                  <span className="w-7 text-right text-[#4B5563] select-none tabular-nums shrink-0">
                    {row.num}
                  </span>
                  <pre className="text-[#E5E7EB] whitespace-pre overflow-x-auto">{row.text || ' '}</pre>
                </div>
                {row.liveTags.length > 0 && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    {row.liveTags.map((tag) => (
                      <span
                        key={tag}
                        className="px-1.5 py-0.5 rounded-sm bg-[#161E2E] border border-[#1F2937] text-[10px] text-[#06B6D4] tabular-nums"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {selectedPou?.lang === 'SFC' && selectedPou.sfc_chart && (
        <div className="bg-[#111827] border border-[#1F2937] rounded-sm p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Live Sequential Function Chart
            </h2>
            <span className="font-mono text-[11px] text-[#10B981]">
              Active: {(selectedPou.sfc_trace?.active_steps ?? []).join(', ') || 'Initial'}
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
            {selectedPou.sfc_chart.steps.map((step) => {
              const rt = selectedPou.sfc_steps_runtime[step.name];
              const isActive = rt?.active ?? Boolean(step.initial);
              return (
                <div
                  key={step.name}
                  className={`p-3 rounded-sm border font-mono ${
                    isActive
                      ? 'bg-[#10B981]/12 border-[#10B981]/60'
                      : 'bg-[#0B0F17] border-[#1F2937]'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-[#F3F4F6]">{step.name}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded-sm border ${
                        isActive
                          ? 'bg-[#10B981]/20 text-[#10B981] border-[#10B981]/50'
                          : 'bg-[#161E2E] text-[#6B7280] border-[#374151]'
                      }`}
                    >
                      {isActive ? 'ACTIVE' : 'IDLE'}
                    </span>
                  </div>
                  <div className="text-[11px] text-[#9CA3AF] mt-2 tabular-nums">
                    Step.T = {rt?.elapsed_ms ?? 0} ms
                  </div>
                  {step.actions && step.actions.length > 0 && (
                    <div className="mt-2 pt-2 border-t border-[#1F2937] text-[10px] text-[#06B6D4] space-y-0.5">
                      {step.actions.map((a, idx) => (
                        <div key={idx}>
                          [{a.qualifier}] {a.code}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="border-t border-[#1F2937] pt-3">
            <div className="text-[11px] uppercase tracking-wider text-[#9CA3AF] font-semibold mb-2">
              Transitions
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {selectedPou.sfc_chart.transitions.map((tr) => {
                const fired = (selectedPou.sfc_trace?.transitions_fired ?? []).includes(tr.name);
                return (
                  <div
                    key={tr.name}
                    className={`px-3 py-2 rounded-sm border font-mono text-xs flex items-center justify-between gap-2 ${
                      fired
                        ? 'bg-[#06B6D4]/12 border-[#06B6D4]/50 text-[#F3F4F6]'
                        : 'bg-[#0B0F17] border-[#1F2937] text-[#9CA3AF]'
                    }`}
                  >
                    <span>
                      {tr.from.join('+')} -&gt; {tr.to.join('+')}
                    </span>
                    <span className="text-[#06B6D4]">{tr.condition}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {selectedPou?.lang === 'FBD' && selectedPou.fbd_diagram && (
        <div className="bg-[#111827] border border-[#1F2937] rounded-sm p-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF] mb-3">
            Function Block Network
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {selectedPou.fbd_diagram.blocks.map((blk) => {
              const outVal = selectedPou.fbd_trace?.block_outputs[blk.id];
              return (
                <div key={blk.id} className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-3 font-mono text-xs">
                  <div className="flex items-center justify-between border-b border-[#1F2937] pb-1.5 mb-2">
                    <span className="text-[#06B6D4] font-bold">{blk.op}</span>
                    <span className="text-[#6B7280]">{blk.id}</span>
                  </div>
                  <div className="text-[11px] text-[#9CA3AF] space-y-1">
                    {Object.entries(blk.inputs ?? {}).map(([pin, src]) => (
                      <div key={pin}>
                        {pin}: <span className="text-[#E5E7EB]">{src}</span>
                      </div>
                    ))}
                  </div>
                  <div className="mt-2 pt-1.5 border-t border-[#1F2937] flex items-center justify-between text-[11px]">
                    <span className="text-[#6B7280]">OUT ({blk.output ?? '—'})</span>
                    <span className="text-[#10B981] font-semibold">
                      {outVal !== undefined ? String(outVal) : '—'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Pre-Download Static Safety & Double-Coil Audit Panel */}
      <div className="bg-[#111827] border border-[#1F2937] rounded-sm overflow-hidden">
        <button
          type="button"
          onClick={() => setAuditOpen((o) => !o)}
          className="w-full px-4 py-2.5 flex items-center justify-between text-left hover:bg-[#161E2E] cursor-pointer"
        >
          <div className="flex items-center gap-2">
            {auditOpen ? (
              <ChevronDown className="w-4 h-4 text-[#9CA3AF]" />
            ) : (
              <ChevronRight className="w-4 h-4 text-[#9CA3AF]" />
            )}
            <ShieldAlert className="w-4 h-4 text-[#06B6D4]" />
            <span className="text-xs font-semibold text-[#F3F4F6]">
              Pre-Download Static Safety &amp; Double-Coil Audit
            </span>
          </div>
          <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums">
            <span className="text-[#10B981]">
              {snapshot.audit.checks.filter((c) => c.status === 'pass').length} Pass
            </span>
            <span className="text-[#F59E0B]">
              {snapshot.audit.checks.filter((c) => c.status === 'warning').length} Warn
            </span>
            <span className="text-[#EF4444]">
              {snapshot.audit.checks.filter((c) => c.status === 'fail').length} Fail
            </span>
          </div>
        </button>

        {auditOpen && (
          <div className="border-t border-[#1F2937] divide-y divide-[#1F2937]/70">
            {snapshot.audit.double_coils.length > 0 && (
              <div className="px-4 py-2.5 bg-[#EF4444]/8 text-xs">
                <div className="font-semibold text-[#EF4444] flex items-center gap-1.5 mb-1">
                  <Zap className="w-3.5 h-3.5" />
                  <span>Double-Coil Conflicts Detected ({snapshot.audit.double_coils.length})</span>
                </div>
                <div className="space-y-1 font-mono text-[11px] text-[#FCA5A5]">
                  {snapshot.audit.double_coils.map((dc) => (
                    <div key={dc.address}>
                      {dc.address}: written by {dc.occurrences.map((w) => `${w.pou} (${w.location})`).join(', ')}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {snapshot.audit.checks.map((chk) => (
              <div key={chk.id} className="px-4 py-2 flex items-start justify-between gap-3 text-xs">
                <div className="flex items-start gap-2 min-w-0">
                  {chk.status === 'pass' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#10B981] shrink-0 mt-0.5" />
                  ) : chk.status === 'warning' ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-[#F59E0B] shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 text-[#EF4444] shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="font-medium text-[#E5E7EB]">{chk.message}</div>
                    {chk.remediation && (
                      <div className="text-[11px] text-[#9CA3AF] mt-0.5">{chk.remediation}</div>
                    )}
                  </div>
                </div>
                <span className="font-mono text-[10px] uppercase text-[#6B7280] shrink-0">
                  {chk.category}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
