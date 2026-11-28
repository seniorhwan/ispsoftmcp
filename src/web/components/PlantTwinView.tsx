import React, { useState } from 'react';
import { AlertOctagon, Flame, Power, RefreshCw, Sliders } from 'lucide-react';
import type { FaultKind, PlantTwinPreset, WorkbenchSnapshot } from '../types';

interface PlantTwinViewProps {
  snapshot: WorkbenchSnapshot;
  onPlantAction: (payload: Record<string, unknown>) => void;
  onWriteIo: (payload: { bits?: Record<string, boolean> }) => void;
  onStep: (steps: number) => void;
}

const FAULT_KINDS: Array<{ id: FaultKind; label: string }> = [
  { id: 'stuck_low', label: 'Stuck LOW (0)' },
  { id: 'stuck_high', label: 'Stuck HIGH (1)' },
  { id: 'wire_break', label: 'Sensor Wire Break (4-20mA -> 0)' },
  { id: 'fail_to_start', label: 'Actuator Fail-to-Start' },
  { id: 'analog_drift', label: 'Analog Drift (/scan)' },
  { id: 'delay', label: 'Actuator Delay (scans)' },
  { id: 'chatter', label: 'Contact Chatter / Bounce' },
  { id: 'estop_trip', label: 'E-Stop Trip Latch' },
];

export const PlantTwinView: React.FC<PlantTwinViewProps> = ({
  snapshot,
  onPlantAction,
  onWriteIo,
  onStep,
}) => {
  const { plant, plant_presets } = snapshot;
  const [faultName, setFaultName] = useState('Contactor Aux Stuck Open');
  const [faultAddr, setFaultAddr] = useState('X2');
  const [faultKind, setFaultKind] = useState<FaultKind>('stuck_low');
  const [faultParam, setFaultParam] = useState('0');

  const tankLoop = plant.analog_loops[0];
  const tankPct = tankLoop
    ? Math.max(0, Math.min(100, ((tankLoop.current_val - tankLoop.min_val) / Math.max(1, tankLoop.max_val - tankLoop.min_val)) * 100))
    : 0;
  const pumpOn = Boolean(snapshot.bits['Y0']);
  const drainOn = Boolean(snapshot.bits['Y1']);
  const alarmOn = Boolean(snapshot.bits['Y2']);
  const auxFbOn = Boolean(snapshot.bits['X2']);
  const estopOn = Boolean(snapshot.bits['X6'] || snapshot.bits['X3']);
  const lowLsOn = Boolean(snapshot.bits['X4']);
  const highLsOn = Boolean(snapshot.bits['X5']);

  const activeFaultsCount = plant.faults.filter((f) => f.enabled).length;

  const handleLoadPreset = (id: PlantTwinPreset['id']) => {
    onPlantAction({ action: 'load_preset', preset_id: id, apply_suggested_invariants: true });
  };

  const handleAddFault = (e: React.FormEvent) => {
    e.preventDefault();
    if (!faultAddr.trim()) return;
    const id = `fault_${Date.now().toString(36)}`;
    onPlantAction({
      action: 'inject_fault',
      fault: {
        id,
        name: faultName.trim() || `${faultKind} on ${faultAddr.toUpperCase()}`,
        target_addr: faultAddr.trim().toUpperCase(),
        kind: faultKind,
        enabled: true,
        param: Number(faultParam) || 0,
      },
    });
  };

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#1F2937]">
        <div>
          <h1 className="text-base font-semibold text-[#F3F4F6]">
            Closed-Loop Virtual Plant Twin &amp; Fault Injection
          </h1>
          <p className="text-xs text-[#9CA3AF] mt-0.5">
            Simulated field equipment reacts to PLC outputs every scan so you can verify interlocks, timeouts, and failure modes.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onPlantAction({ action: 'set_enabled', enabled: !plant.enabled })}
            className={`h-8 px-3 rounded-sm text-xs font-medium border flex items-center gap-1.5 cursor-pointer ${
              plant.enabled
                ? 'bg-[#10B981]/15 border-[#10B981]/50 text-[#10B981]'
                : 'bg-[#161E2E] border-[#374151] text-[#9CA3AF]'
            }`}
          >
            <Power className="w-3.5 h-3.5" />
            <span>{plant.enabled ? 'Plant Twin Active' : 'Plant Twin Disabled'}</span>
          </button>
          <button
            type="button"
            onClick={() => onStep(10)}
            className="h-8 px-3 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#F3F4F6] flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5 text-[#06B6D4]" />
            <span>Simulate +10 Scans</span>
          </button>
        </div>
      </div>

      {/* Preset Selector Row */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {plant_presets.map((preset) => {
          const selected = plant.preset_id === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => handleLoadPreset(preset.id)}
              className={`p-3.5 rounded-sm border text-left transition-colors cursor-pointer ${
                selected
                  ? 'bg-[#161E2E] border-[#06B6D4] text-[#F3F4F6]'
                  : 'bg-[#111827] border-[#1F2937] hover:border-[#374151] text-[#D1D5DB]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">{preset.name}</span>
                <span className="font-mono text-[10px] uppercase text-[#06B6D4]">
                  {selected ? 'LOADED' : 'PRESET'}
                </span>
              </div>
              <p className="text-[11px] text-[#9CA3AF] mt-1 leading-relaxed">{preset.description}</p>
            </button>
          );
        })}
      </div>

      {/* Main Split: Interactive Process Mimic SVG + Fault Injection Rack */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Process Schematic Mimic (7 cols) */}
        <div className="xl:col-span-7 bg-[#111827] border border-[#1F2937] rounded-sm overflow-hidden flex flex-col">
          <div className="px-4 py-2.5 border-b border-[#1F2937] flex items-center justify-between">
            <span className="text-xs font-semibold text-[#F3F4F6]">
              Live Field Equipment Mimic — {plant.preset_name}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onWriteIo({ bits: { X0: true, X1: false } })}
                className="h-6 px-2 rounded-sm bg-[#10B981]/15 hover:bg-[#10B981]/25 border border-[#10B981]/50 text-[11px] font-mono text-[#10B981] cursor-pointer"
              >
                Start X0
              </button>
              <button
                type="button"
                onClick={() => onWriteIo({ bits: { X0: false, X1: true } })}
                className="h-6 px-2 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-[11px] font-mono text-[#D1D5DB] cursor-pointer"
              >
                Stop X1
              </button>
              <button
                type="button"
                onClick={() => onWriteIo({ bits: { X6: !estopOn } })}
                className={`h-6 px-2 rounded-sm border text-[11px] font-mono cursor-pointer ${
                  estopOn
                    ? 'bg-[#EF4444]/25 border-[#EF4444] text-[#EF4444] font-semibold'
                    : 'bg-[#161E2E] border-[#374151] text-[#FCA5A5]'
                }`}
              >
                {estopOn ? 'Release E-Stop' : 'Trip E-Stop X6'}
              </button>
            </div>
          </div>

          <div className="p-4 bg-[#0B0F17] flex-1 flex items-center justify-center">
            <svg viewBox="0 0 620 260" className="w-full max-w-[620px] h-auto select-none">
              {/* Inlet pipe */}
              <path
                d="M 40 60 L 210 60 L 210 92"
                fill="none"
                stroke={pumpOn ? '#06B6D4' : '#374151'}
                strokeWidth={8}
                strokeLinecap="round"
              />
              {/* Fill Pump / Motor Symbol */}
              <circle
                cx={110}
                cy={60}
                r={26}
                fill={pumpOn ? 'rgba(16,185,129,0.2)' : '#111827'}
                stroke={pumpOn ? '#10B981' : '#4B5563'}
                strokeWidth={2.5}
              />
              <text x={110} y={56} textAnchor="middle" fill="#F3F4F6" fontSize="11" fontFamily="JetBrains Mono" fontWeight="700">
                PUMP
              </text>
              <text x={110} y={70} textAnchor="middle" fill={pumpOn ? '#10B981' : '#9CA3AF'} fontSize="10" fontFamily="JetBrains Mono">
                Y0:{pumpOn ? 'RUN' : 'OFF'}
              </text>
              <text x={110} y={102} textAnchor="middle" fill={auxFbOn ? '#10B981' : '#9CA3AF'} fontSize="10" fontFamily="JetBrains Mono">
                Aux FB X2: {auxFbOn ? '1' : '0'}
              </text>

              {/* Main Vessel Tank */}
              <rect x={180} y={88} width={180} height={138} rx={4} fill="#111827" stroke="#4B5563" strokeWidth={2} />
              {/* Dynamic Fluid Level */}
              <rect
                x={182}
                y={88 + 136 - (134 * tankPct) / 100}
                width={176}
                height={(134 * tankPct) / 100}
                fill={highLsOn ? 'rgba(245,158,11,0.45)' : 'rgba(6,182,212,0.35)'}
              />
              {/* High & Low Switch Markers */}
              <line x1={174} y1={110} x2={366} y2={110} stroke={highLsOn ? '#F59E0B' : '#374151'} strokeDasharray="4 3" />
              <text x={372} y={114} fill={highLsOn ? '#F59E0B' : '#9CA3AF'} fontSize="10" fontFamily="JetBrains Mono">
                HI LS (X5): {highLsOn ? 'TRIP' : 'OK'}
              </text>
              <line x1={174} y1={206} x2={366} y2={206} stroke={lowLsOn ? '#F59E0B' : '#374151'} strokeDasharray="4 3" />
              <text x={372} y={210} fill={lowLsOn ? '#F59E0B' : '#9CA3AF'} fontSize="10" fontFamily="JetBrains Mono">
                LO LS (X4): {lowLsOn ? 'LOW' : 'OK'}
              </text>

              {/* Level Digital Readout */}
              <text x={270} y={152} textAnchor="middle" fill="#F3F4F6" fontSize="20" fontFamily="JetBrains Mono" fontWeight="700">
                {tankLoop ? Math.round(tankLoop.current_val) : snapshot.words['D20'] ?? 0}
              </text>
              <text x={270} y={170} textAnchor="middle" fill="#9CA3AF" fontSize="10" fontFamily="JetBrains Mono">
                {tankLoop ? `${tankLoop.target_addr} (${tankPct.toFixed(1)}%)` : 'D20 PV'}
              </text>

              {/* Drain Outlet Pipe & Valve */}
              <path
                d="M 360 206 L 560 206"
                fill="none"
                stroke={drainOn ? '#06B6D4' : '#374151'}
                strokeWidth={8}
                strokeLinecap="round"
              />
              <rect
                x={448}
                y={186}
                width={64}
                height={40}
                rx={3}
                fill={drainOn ? 'rgba(16,185,129,0.2)' : '#111827'}
                stroke={drainOn ? '#10B981' : '#4B5563'}
                strokeWidth={2}
              />
              <text x={480} y={203} textAnchor="middle" fill="#F3F4F6" fontSize="10" fontFamily="JetBrains Mono" fontWeight="700">
                DRAIN
              </text>
              <text x={480} y={217} textAnchor="middle" fill={drainOn ? '#10B981' : '#9CA3AF'} fontSize="10" fontFamily="JetBrains Mono">
                Y1:{drainOn ? 'OPEN' : 'SHUT'}
              </text>

              {/* Alarm Stack & Safety Status */}
              <rect
                x={452}
                y={30}
                width={140}
                height={66}
                rx={3}
                fill={alarmOn || estopOn ? 'rgba(239,68,68,0.16)' : '#111827'}
                stroke={alarmOn || estopOn ? '#EF4444' : '#374151'}
                strokeWidth={1.5}
              />
              <text x={522} y={50} textAnchor="middle" fill={alarmOn ? '#EF4444' : '#9CA3AF'} fontSize="11" fontFamily="JetBrains Mono" fontWeight="700">
                ALARM Y2: {alarmOn ? 'ACTIVE' : 'CLEAR'}
              </text>
              <text x={522} y={68} textAnchor="middle" fill={estopOn ? '#EF4444' : '#10B981'} fontSize="10" fontFamily="JetBrains Mono">
                E-STOP X6: {estopOn ? 'TRIPPED' : 'HEALTHY'}
              </text>
              <text x={522} y={84} textAnchor="middle" fill={activeFaultsCount > 0 ? '#F59E0B' : '#6B7280'} fontSize="10" fontFamily="JetBrains Mono">
                FAULTS: {activeFaultsCount}
              </text>
            </svg>
          </div>

          {/* Active Loops Strip */}
          <div className="border-t border-[#1F2937] p-3 grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            <div>
              <div className="text-[10px] uppercase tracking-wider text-[#6B7280] font-semibold mb-1.5 flex items-center gap-1">
                <Sliders className="w-3 h-3 text-[#06B6D4]" />
                <span>Actuator Feedback Loops ({plant.actuator_loops.length})</span>
              </div>
              <div className="space-y-1">
                {plant.actuator_loops.map((l) => (
                  <div key={l.id} className="px-2 py-1 bg-[#0B0F17] border border-[#1F2937] rounded-sm font-mono text-[11px] flex justify-between">
                    <span className="text-[#E5E7EB] truncate">{l.name}</span>
                    <span className="text-[#06B6D4] shrink-0">
                      {l.command_addr} -&gt; {l.feedback_addr} ({l.delay_ms}ms)
                    </span>
                  </div>
                ))}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wider text-[#6B7280] font-semibold mb-1.5">
                Analog Process Loops ({plant.analog_loops.length})
              </div>
              <div className="space-y-1">
                {plant.analog_loops.map((a) => (
                  <div key={a.id} className="px-2 py-1 bg-[#0B0F17] border border-[#1F2937] rounded-sm font-mono text-[11px] flex justify-between">
                    <span className="text-[#E5E7EB] truncate">{a.name}</span>
                    <span className="text-[#10B981] shrink-0 tabular-nums">
                      {a.target_addr}={Math.round(a.current_val)} {a.unit}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Fault Injection Rack (5 cols) */}
        <div className="xl:col-span-5 bg-[#111827] border border-[#1F2937] rounded-sm flex flex-col overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#1F2937] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Flame className="w-4 h-4 text-[#F59E0B]" />
              <span className="text-xs font-semibold text-[#F3F4F6]">
                Deterministic Fault Injection ({activeFaultsCount} active)
              </span>
            </div>
            {activeFaultsCount > 0 && (
              <button
                type="button"
                onClick={() => onPlantAction({ action: 'clear_faults' })}
                className="text-[11px] px-2 py-0.5 rounded-sm bg-[#EF4444]/15 hover:bg-[#EF4444]/25 border border-[#EF4444]/40 text-[#EF4444] cursor-pointer"
              >
                Clear All
              </button>
            )}
          </div>

          <div className="p-3 space-y-2 flex-1 overflow-y-auto">
            {plant.faults.length === 0 ? (
              <div className="text-xs text-[#6B7280] p-2">
                Load a plant preset or inject a custom hardware fault below.
              </div>
            ) : (
              plant.faults.map((f) => (
                <div
                  key={f.id}
                  className={`p-2.5 rounded-sm border flex items-center justify-between gap-2 ${
                    f.enabled
                      ? 'bg-[#EF4444]/10 border-[#EF4444]/50'
                      : 'bg-[#0B0F17] border-[#1F2937]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-[#F3F4F6] flex items-center gap-1.5">
                      <AlertOctagon className={`w-3.5 h-3.5 shrink-0 ${f.enabled ? 'text-[#EF4444]' : 'text-[#6B7280]'}`} />
                      <span className="truncate">{f.name}</span>
                    </div>
                    <div className="font-mono text-[10px] text-[#9CA3AF] mt-0.5">
                      {f.target_addr} · {f.kind}
                      {f.param ? ` (${f.param})` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onPlantAction({ action: 'toggle_fault', fault_id: f.id, enabled: !f.enabled })}
                    className={`h-7 px-2.5 rounded-sm font-mono text-[11px] font-semibold border shrink-0 cursor-pointer ${
                      f.enabled
                        ? 'bg-[#EF4444] text-white border-[#EF4444]'
                        : 'bg-[#161E2E] text-[#D1D5DB] border-[#374151] hover:border-[#F59E0B]'
                    }`}
                  >
                    {f.enabled ? 'ACTIVE' : 'INJECT'}
                  </button>
                </div>
              ))
            )}
          </div>

          {/* Custom Fault Form */}
          <form onSubmit={handleAddFault} className="p-3 border-t border-[#1F2937] bg-[#0B0F17] space-y-2">
            <div className="text-[10px] uppercase tracking-wider font-semibold text-[#9CA3AF]">
              Inject Custom Field Fault
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={faultName}
                onChange={(e) => setFaultName(e.target.value)}
                placeholder="Fault name"
                className="h-7 px-2 bg-[#111827] border border-[#374151] rounded-sm text-xs text-[#F3F4F6]"
              />
              <input
                type="text"
                value={faultAddr}
                onChange={(e) => setFaultAddr(e.target.value)}
                placeholder="Target (X2, D100)"
                className="h-7 px-2 bg-[#111827] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
              />
            </div>
            <div className="flex items-center gap-2">
              <select
                value={faultKind}
                onChange={(e) => setFaultKind(e.target.value as FaultKind)}
                className="flex-1 h-7 px-2 bg-[#111827] border border-[#374151] rounded-sm text-xs text-[#F3F4F6]"
              >
                {FAULT_KINDS.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.label}
                  </option>
                ))}
              </select>
              <input
                type="number"
                value={faultParam}
                onChange={(e) => setFaultParam(e.target.value)}
                placeholder="Param"
                className="w-20 h-7 px-2 bg-[#111827] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
              />
              <button
                type="submit"
                className="h-7 px-3 rounded-sm bg-[#F59E0B] hover:bg-[#FBBF24] text-[#0B0F17] font-semibold text-xs cursor-pointer"
              >
                Inject
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
