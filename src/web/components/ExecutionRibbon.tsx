import React from 'react';
import { FastForward, Pause, Play, Power, RotateCcw, SkipForward, Wrench } from 'lucide-react';
import type { SimSessionSummary, WorkbenchSnapshot } from '../types';

interface ExecutionRibbonProps {
  snapshot: WorkbenchSnapshot | null;
  sessions: SimSessionSummary[];
  projects: string[];
  sseConnected: boolean;
  busy: boolean;
  onSelectSession: (sessionId: string) => void;
  onStartProject: (projectPath: string) => void;
  onCreateDemo: () => void;
  onControl: (action: 'run' | 'pause' | 'stop' | 'step' | 'reset', steps?: number) => void;
  onPowerCycle: (mode: 'WARM' | 'COLD') => void;
}

export const ExecutionRibbon: React.FC<ExecutionRibbonProps> = ({
  snapshot,
  sessions,
  projects,
  sseConnected,
  busy,
  onSelectSession,
  onStartProject,
  onCreateDemo,
  onControl,
  onPowerCycle,
}) => {
  const mode = snapshot?.mode ?? 'STOP';
  const isRunning = mode === 'RUN';
  const forceCount = snapshot
    ? Object.keys(snapshot.active_forces.bits).length + Object.keys(snapshot.active_forces.words).length
    : 0;
  const violationCount = snapshot
    ? snapshot.invariants.reduce((sum, r) => sum + r.violation_count, 0)
    : 0;

  return (
    <div className="shrink-0 bg-[#111827] border-b border-[#1F2937] px-4 py-2 flex flex-wrap items-center justify-between gap-3">
      {/* Left: Project & Shared Session Controls */}
      <div className="flex items-center gap-2 flex-wrap">
        <label className="sr-only" htmlFor="project-select">
          PLC Project
        </label>
        <select
          id="project-select"
          aria-label="PLC Project"
          value={snapshot?.project_path ?? ''}
          disabled={busy}
          onChange={(e) => {
            if (e.target.value) onStartProject(e.target.value);
          }}
          className="h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs text-[#F3F4F6] font-mono max-w-[240px] focus:outline-none focus:border-[#06B6D4]"
        >
          {projects.map((p) => (
            <option key={p} value={p}>
              {p.replace(/^\/workspace\//, '')}
            </option>
          ))}
        </select>

        <label className="sr-only" htmlFor="session-select">
          Shared Simulator Session
        </label>
        <select
          id="session-select"
          aria-label="Shared Simulator Session"
          value={snapshot?.session_id ?? ''}
          disabled={busy}
          onChange={(e) => {
            if (e.target.value) onSelectSession(e.target.value);
          }}
          className="h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs text-[#9CA3AF] font-mono max-w-[170px] focus:outline-none focus:border-[#06B6D4]"
        >
          {sessions.map((s) => (
            <option key={s.session_id} value={s.session_id}>
              {s.session_id} ({s.model})
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={onCreateDemo}
          disabled={busy}
          className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#E5E7EB] flex items-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-50"
          title="Load ready-to-verify Batch Tank & Motor Demo PLC project"
        >
          <Wrench className="w-3 h-3 text-[#06B6D4]" />
          <span>Demo PLC</span>
        </button>
      </div>

      {/* Center: Deterministic Scan Execution Controls */}
      <div className="flex items-center gap-1.5">
        {isRunning ? (
          <button
            type="button"
            onClick={() => onControl('pause')}
            disabled={busy || !snapshot}
            className="h-7 px-3 rounded-sm bg-[#F59E0B]/15 hover:bg-[#F59E0B]/25 border border-[#F59E0B]/50 text-[#F59E0B] text-xs font-medium flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Pause className="w-3 h-3" />
            <span>Pause</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onControl('run')}
            disabled={busy || !snapshot}
            className="h-7 px-3 rounded-sm bg-[#10B981]/15 hover:bg-[#10B981]/25 border border-[#10B981]/50 text-[#10B981] text-xs font-medium flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Play className="w-3 h-3" />
            <span>Run</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => onControl('step', 1)}
          disabled={busy || !snapshot}
          className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#F3F4F6] flex items-center gap-1 whitespace-nowrap cursor-pointer"
        >
          <SkipForward className="w-3 h-3 text-[#06B6D4]" />
          <span>Step 1</span>
        </button>

        <button
          type="button"
          onClick={() => onControl('step', 10)}
          disabled={busy || !snapshot}
          className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#F3F4F6] flex items-center gap-1 whitespace-nowrap cursor-pointer"
        >
          <FastForward className="w-3 h-3 text-[#06B6D4]" />
          <span>Step 10</span>
        </button>

        <div className="h-4 w-px bg-[#1F2937] mx-1" />

        <button
          type="button"
          onClick={() => onPowerCycle('WARM')}
          disabled={busy || !snapshot}
          className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#E5E7EB] flex items-center gap-1 whitespace-nowrap cursor-pointer"
          title="Warm Restart: preserve retained D/M/C/S devices per Retain Config"
        >
          <RotateCcw className="w-3 h-3 text-[#F59E0B]" />
          <span>Warm</span>
        </button>

        <button
          type="button"
          onClick={() => onPowerCycle('COLD')}
          disabled={busy || !snapshot}
          className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#E5E7EB] flex items-center gap-1 whitespace-nowrap cursor-pointer"
          title="Cold Restart: clear all memory and reload Device Init"
        >
          <Power className="w-3 h-3 text-[#EF4444]" />
          <span>Cold</span>
        </button>
      </div>

      {/* Right: Real Tabular Telemetry Readout */}
      <div className="flex items-center gap-4 text-xs font-mono tabular-nums">
        <div className="flex items-center gap-1.5">
          <span className="text-[#6B7280] uppercase text-[10px]">Mode</span>
          <span
            className={`px-1.5 py-0.5 rounded-sm text-[11px] font-semibold border ${
              mode === 'RUN'
                ? 'bg-[#10B981]/15 text-[#10B981] border-[#10B981]/40'
                : mode === 'PAUSED'
                  ? 'bg-[#F59E0B]/15 text-[#F59E0B] border-[#F59E0B]/40'
                  : 'bg-[#1F2937] text-[#9CA3AF] border-[#374151]'
            }`}
          >
            {mode}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[#6B7280] uppercase text-[10px]">Scan</span>
          <span className="text-[#F3F4F6] font-medium">{snapshot?.scan_count ?? 0}</span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[#6B7280] uppercase text-[10px]">Time</span>
          <span className="text-[#F3F4F6]">{snapshot?.elapsed_ms ?? 0}ms</span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[#6B7280] uppercase text-[10px]">Forces</span>
          <span className={forceCount > 0 ? 'text-[#F59E0B] font-semibold' : 'text-[#9CA3AF]'}>
            {forceCount}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[#6B7280] uppercase text-[10px]">Violations</span>
          <span className={violationCount > 0 ? 'text-[#EF4444] font-semibold' : 'text-[#10B981]'}>
            {violationCount}
          </span>
        </div>

        <div
          className={`flex items-center gap-1 text-[11px] ${
            sseConnected ? 'text-[#10B981]' : 'text-[#F59E0B]'
          }`}
          title="Live Server-Sent Events sync with shared MCP sessions"
        >
          <span
            className={`inline-block w-1.5 h-1.5 rounded-full ${
              sseConnected ? 'bg-[#10B981]' : 'bg-[#F59E0B]'
            }`}
          />
          <span>{sseConnected ? 'MCP Live' : 'Syncing'}</span>
        </div>
      </div>
    </div>
  );
};
