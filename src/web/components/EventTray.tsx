import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Terminal } from 'lucide-react';
import type { SimRealtimeEvent } from '../types';

interface EventTrayProps {
  events: SimRealtimeEvent[];
}

export const EventTray: React.FC<EventTrayProps> = ({ events }) => {
  const [expanded, setExpanded] = useState(false);
  const latest = events[events.length - 1];

  const severityColor = (sev: SimRealtimeEvent['severity']) => {
    if (sev === 'error') return 'text-[#EF4444]';
    if (sev === 'warning') return 'text-[#F59E0B]';
    if (sev === 'success') return 'text-[#10B981]';
    return 'text-[#9CA3AF]';
  };

  return (
    <div className="shrink-0 bg-[#0B0F17] border-t border-[#1F2937]">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full h-8 px-4 flex items-center justify-between gap-3 text-xs hover:bg-[#111827] cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Terminal className="w-3.5 h-3.5 text-[#06B6D4] shrink-0" />
          <span className="font-semibold text-[#9CA3AF] uppercase text-[10px] tracking-wider shrink-0">
            Live Bus ({events.length})
          </span>
          {latest ? (
            <span className={`font-mono text-[11px] truncate ${severityColor(latest.severity)}`}>
              [{latest.source.toUpperCase()}] {latest.summary}
            </span>
          ) : (
            <span className="font-mono text-[11px] text-[#6B7280]">Waiting for simulator or MCP events...</span>
          )}
        </div>
        <span className="text-[#6B7280] shrink-0">
          {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
        </span>
      </button>

      {expanded && (
        <div className="h-36 overflow-y-auto border-t border-[#1F2937] bg-[#090D14] px-4 py-2 font-mono text-[11px] space-y-1">
          {[...events].reverse().map((ev) => (
            <div key={ev.id} className="flex items-baseline gap-2.5 leading-snug">
              <span className="text-[#6B7280] shrink-0 tabular-nums">
                {ev.timestamp.slice(11, 23)}
              </span>
              <span
                className={`px-1 rounded-sm text-[10px] uppercase shrink-0 border ${
                  ev.source === 'mcp'
                    ? 'bg-[#06B6D4]/15 text-[#06B6D4] border-[#06B6D4]/40'
                    : 'bg-[#161E2E] text-[#9CA3AF] border-[#374151]'
                }`}
              >
                {ev.source}
              </span>
              <span className="text-[#6B7280] shrink-0">{ev.kind}</span>
              <span className={severityColor(ev.severity)}>{ev.summary}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
