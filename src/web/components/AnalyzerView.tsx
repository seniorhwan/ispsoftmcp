import React, { useMemo, useState } from 'react';
import { Camera, Download, GitCompare, History, RotateCcw } from 'lucide-react';
import type { WorkbenchSnapshot } from '../types';

interface AnalyzerViewProps {
  snapshot: WorkbenchSnapshot;
  onSnapshotAction: (payload: Record<string, unknown>) => Promise<{ diff?: Record<string, unknown> }>;
  onStep: (steps: number) => void;
}

const CHANNEL_COLORS = ['#06B6D4', '#10B981', '#F59E0B', '#A78BFA', '#F472B6', '#38BDF8', '#FB7185', '#34D399'];

export const AnalyzerView: React.FC<AnalyzerViewProps> = ({ snapshot, onSnapshotAction, onStep }) => {
  const samples = snapshot.trace_buffer;
  const availableChannels = useMemo(() => {
    const keys = new Set<string>();
    for (const s of samples) {
      for (const k of Object.keys(s.values)) keys.add(k);
    }
    return [...keys].slice(0, 16);
  }, [samples]);

  const [selectedChannels, setSelectedChannels] = useState<string[]>([]);
  const activeChannels = selectedChannels.length > 0 ? selectedChannels : availableChannels.slice(0, 6);

  const [cursorA, setCursorA] = useState<number | null>(null);
  const [cursorB, setCursorB] = useState<number | null>(null);
  const [snapName, setSnapName] = useState('');
  const [diffFrom, setDiffFrom] = useState('');
  const [diffTo, setDiffTo] = useState('');
  const [diffResult, setDiffResult] = useState<Record<string, unknown> | null>(null);

  const toggleChannel = (ch: string) => {
    setSelectedChannels((prev) => {
      const base = prev.length > 0 ? prev : availableChannels.slice(0, 6);
      return base.includes(ch) ? base.filter((x) => x !== ch) : [...base, ch];
    });
  };

  const handleWaveformClick = (sampleIdx: number) => {
    if (cursorA === null) {
      setCursorA(sampleIdx);
    } else if (cursorB === null) {
      setCursorB(sampleIdx);
    } else {
      setCursorA(sampleIdx);
      setCursorB(null);
    }
  };

  const deltaStats = useMemo(() => {
    if (cursorA === null || cursorB === null || !samples[cursorA] || !samples[cursorB]) return null;
    const a = samples[cursorA];
    const b = samples[cursorB];
    return {
      dtMs: Math.abs(b.elapsed_ms - a.elapsed_ms),
      dScans: Math.abs(b.scan_count - a.scan_count),
      aScan: a.scan_count,
      bScan: b.scan_count,
    };
  }, [cursorA, cursorB, samples]);

  const timing = snapshot.diagnostics.timing;
  const headroomPct =
    timing?.peak_budget_utilization_pct !== undefined
      ? Math.max(0, 100 - timing.peak_budget_utilization_pct)
      : 100;
  const chartWidth = 880;
  const trackHeight = 46;
  const svgHeight = Math.max(120, activeChannels.length * trackHeight + 28);

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#1F2937]">
        <div>
          <h1 className="text-base font-semibold text-[#F3F4F6]">
            Logic Analyzer Waveforms, Scan Profiler &amp; Time-Travel
          </h1>
          <p className="text-xs text-[#9CA3AF] mt-0.5">
            Click any two waveform positions to place A/B cursors and measure exact scan &amp; millisecond timing deltas.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onStep(10)}
            className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#F3F4F6] cursor-pointer"
          >
            Capture +10 Scans
          </button>
          <a
            href={`/api/sim/sessions/${encodeURIComponent(snapshot.session_id)}/waveform.csv`}
            className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#06B6D4] flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            <span>CSV</span>
          </a>
        </div>
      </div>

      {/* Multi-Channel Oscilloscope */}
      <div className="bg-[#111827] border border-[#1F2937] rounded-sm overflow-hidden">
        <div className="px-3.5 py-2 border-b border-[#1F2937] flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {availableChannels.map((ch, i) => {
              const active = activeChannels.includes(ch);
              return (
                <button
                  key={ch}
                  type="button"
                  onClick={() => toggleChannel(ch)}
                  className={`px-2 py-0.5 rounded-sm font-mono text-[11px] border cursor-pointer ${
                    active
                      ? 'bg-[#161E2E] text-[#F3F4F6] border-[#06B6D4]/60'
                      : 'bg-[#0B0F17] text-[#6B7280] border-[#1F2937]'
                  }`}
                >
                  <span
                    className="inline-block w-2 h-2 rounded-xs mr-1.5"
                    style={{ backgroundColor: active ? CHANNEL_COLORS[i % CHANNEL_COLORS.length] : '#374151' }}
                  />
                  {ch}
                </button>
              );
            })}
          </div>
          <div className="font-mono text-[11px] text-[#9CA3AF] tabular-nums">
            {deltaStats ? (
              <span className="text-[#06B6D4]">
                A:#{deltaStats.aScan} · B:#{deltaStats.bScan} · Δt={deltaStats.dtMs}ms ({deltaStats.dScans} scans)
              </span>
            ) : (
              <span>{samples.length} samples captured</span>
            )}
          </div>
        </div>

        <div className="p-3 bg-[#0B0F17] overflow-x-auto">
          {samples.length < 2 ? (
            <div className="h-36 flex items-center justify-center text-xs text-[#6B7280] font-mono">
              Step or Run the PLC to populate multi-channel trace waveforms.
            </div>
          ) : (
            <svg
              width={chartWidth}
              height={svgHeight}
              viewBox={`0 0 ${chartWidth} ${svgHeight}`}
              className="block select-none cursor-crosshair"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const relX = e.clientX - rect.left - 80;
                const plotW = chartWidth - 96;
                if (relX < 0 || relX > plotW) return;
                const idx = Math.round((relX / plotW) * (samples.length - 1));
                handleWaveformClick(Math.max(0, Math.min(samples.length - 1, idx)));
              }}
            >
              {activeChannels.map((ch, rowIdx) => {
                const top = 12 + rowIdx * trackHeight;
                const mid = top + 20;
                const color = CHANNEL_COLORS[rowIdx % CHANNEL_COLORS.length];
                const rawVals = samples.map((s) => s.values[ch]);
                const isAnalog = rawVals.some((v) => typeof v === 'number');
                const nums = rawVals.map((v) => (typeof v === 'number' ? v : v ? 1 : 0));
                const minV = isAnalog ? Math.min(...nums, 0) : 0;
                const maxV = isAnalog ? Math.max(...nums, 1) : 1;
                const span = Math.max(1, maxV - minV);
                const plotW = chartWidth - 96;

                const pts: string[] = [];
                nums.forEach((val, idx) => {
                  const x = 80 + (idx / Math.max(1, samples.length - 1)) * plotW;
                  const y = top + 34 - ((val - minV) / span) * 26;
                  if (idx > 0 && !isAnalog) {
                    const prevY = top + 34 - ((nums[idx - 1] - minV) / span) * 26;
                    pts.push(`${x.toFixed(1)},${prevY.toFixed(1)}`);
                  }
                  pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
                });
                const lastVal = rawVals[rawVals.length - 1];

                return (
                  <g key={ch}>
                    <line x1={80} y1={top + 38} x2={chartWidth - 16} y2={top + 38} stroke="#1F2937" strokeWidth={1} />
                    <text x={8} y={mid} fill={color} fontSize="11" fontFamily="JetBrains Mono" fontWeight="700">
                      {ch}
                    </text>
                    <text x={8} y={mid + 13} fill="#6B7280" fontSize="9" fontFamily="JetBrains Mono">
                      {typeof lastVal === 'boolean' ? (lastVal ? 'ON' : 'OFF') : String(lastVal ?? 0)}
                    </text>
                    <polyline fill="none" stroke={color} strokeWidth={1.75} points={pts.join(' ')} />
                  </g>
                );
              })}

              {/* Cursor A & B */}
              {cursorA !== null && (
                <line
                  x1={80 + (cursorA / Math.max(1, samples.length - 1)) * (chartWidth - 96)}
                  y1={4}
                  x2={80 + (cursorA / Math.max(1, samples.length - 1)) * (chartWidth - 96)}
                  y2={svgHeight - 6}
                  stroke="#06B6D4"
                  strokeWidth={1.5}
                  strokeDasharray="4 3"
                />
              )}
              {cursorB !== null && (
                <line
                  x1={80 + (cursorB / Math.max(1, samples.length - 1)) * (chartWidth - 96)}
                  y1={4}
                  x2={80 + (cursorB / Math.max(1, samples.length - 1)) * (chartWidth - 96)}
                  y2={svgHeight - 6}
                  stroke="#F59E0B"
                  strokeWidth={1.5}
                  strokeDasharray="4 3"
                />
              )}
            </svg>
          )}
        </div>
      </div>

      {/* Bottom Grid: Scan Profiler + Time-Travel Snapshots */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Scan Cycle & Watchdog Profiler */}
        <div className="xl:col-span-6 bg-[#111827] border border-[#1F2937] rounded-sm p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Scan Cycle &amp; Watchdog Profiler
            </h2>
            <span className="font-mono text-[11px] text-[#10B981] tabular-nums">
              WDT Headroom {headroomPct.toFixed(1)}%
            </span>
          </div>

          <div className="grid grid-cols-4 gap-2 font-mono text-center">
            {[
              { label: 'MIN', val: timing?.min_scan_ms },
              { label: 'P50', val: timing?.p50_scan_ms },
              { label: 'P95', val: timing?.p95_scan_ms },
              { label: 'MAX', val: timing?.max_scan_ms },
            ].map((m) => (
              <div key={m.label} className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-2">
                <div className="text-[10px] text-[#6B7280]">{m.label}</div>
                <div className="text-xs font-semibold text-[#F3F4F6] mt-0.5 tabular-nums">
                  {m.val !== undefined ? `${m.val.toFixed(3)}ms` : '0.000ms'}
                </div>
              </div>
            ))}
          </div>

          <div className="space-y-1.5">
            <div className="text-[10px] uppercase tracking-wider text-[#6B7280] font-semibold">
              POU Execution Hotspots
            </div>
            {(snapshot.diagnostics.pou_breakdown ?? []).map((p) => (
              <div
                key={p.pou}
                className="px-2.5 py-1.5 bg-[#0B0F17] border border-[#1F2937] rounded-sm font-mono text-[11px] flex items-center justify-between"
              >
                <span className="text-[#E5E7EB]">
                  {p.pou} <span className="text-[#6B7280]">({p.lang})</span>
                </span>
                <span className="text-[#06B6D4] tabular-nums">
                  avg {Number(p.avg_ms ?? 0).toFixed(3)}ms · max {Number(p.max_ms ?? 0).toFixed(3)}ms
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Time-Travel Snapshots & Diff */}
        <div className="xl:col-span-6 bg-[#111827] border border-[#1F2937] rounded-sm p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <History className="w-3.5 h-3.5 text-[#06B6D4]" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Time-Travel State Snapshots ({snapshot.snapshots.length})
              </h2>
            </div>
          </div>

          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void onSnapshotAction({
                action: 'capture',
                name: snapName.trim() || `snap_scan_${snapshot.scan_count}`,
              });
              setSnapName('');
            }}
          >
            <input
              type="text"
              value={snapName}
              onChange={(e) => setSnapName(e.target.value)}
              placeholder={`snap_scan_${snapshot.scan_count}`}
              className="flex-1 h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
            />
            <button
              type="submit"
              className="h-7 px-3 rounded-sm bg-[#06B6D4] hover:bg-[#22D3EE] text-[#0B0F17] font-semibold text-xs flex items-center gap-1 cursor-pointer"
            >
              <Camera className="w-3.5 h-3.5" />
              <span>Capture</span>
            </button>
          </form>

          <div className="space-y-1.5 max-h-36 overflow-y-auto">
            {snapshot.snapshots.length === 0 ? (
              <div className="text-xs text-[#6B7280] py-2">
                Capture before/after snapshots to restore PLC memory or inspect register diffs.
              </div>
            ) : (
              snapshot.snapshots.map((s) => (
                <div
                  key={s.name}
                  className="px-2.5 py-1.5 bg-[#0B0F17] border border-[#1F2937] rounded-sm flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 font-mono">
                    <span className="text-[#F3F4F6] font-semibold">{s.name}</span>
                    <span className="text-[#6B7280] ml-2 text-[11px] tabular-nums">
                      Scan #{s.scan_count} ({s.elapsed_ms}ms)
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void onSnapshotAction({ action: 'restore', name: s.name })}
                    className="h-6 px-2 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-[11px] text-[#06B6D4] flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Restore</span>
                  </button>
                </div>
              ))
            )}
          </div>

          {snapshot.snapshots.length >= 2 && (
            <div className="pt-2 border-t border-[#1F2937] space-y-2">
              <div className="flex items-center gap-2">
                <select
                  value={diffFrom || snapshot.snapshots[0].name}
                  onChange={(e) => setDiffFrom(e.target.value)}
                  className="flex-1 h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
                >
                  {snapshot.snapshots.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <select
                  value={diffTo || snapshot.snapshots[snapshot.snapshots.length - 1].name}
                  onChange={(e) => setDiffTo(e.target.value)}
                  className="flex-1 h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
                >
                  {snapshot.snapshots.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await onSnapshotAction({
                      action: 'diff',
                      from_name: diffFrom || snapshot.snapshots[0].name,
                      to_name: diffTo || snapshot.snapshots[snapshot.snapshots.length - 1].name,
                    });
                    if (res.diff) setDiffResult(res.diff);
                  }}
                  className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#E5E7EB] flex items-center gap-1 cursor-pointer"
                >
                  <GitCompare className="w-3.5 h-3.5 text-[#06B6D4]" />
                  <span>Diff</span>
                </button>
              </div>
              {diffResult && (
                <pre className="p-2 bg-[#0B0F17] border border-[#1F2937] rounded-sm font-mono text-[10px] text-[#D1D5DB] max-h-28 overflow-auto">
                  {JSON.stringify(diffResult, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
