import React from 'react';
import { Activity, CheckSquare, Cpu, FileCheck2, Gauge, Radio } from 'lucide-react';
import type { WorkbenchTab } from '../types';

interface TopBarProps {
  activeTab: WorkbenchTab;
  onSelectTab: (tab: WorkbenchTab) => void;
  onOpenExportModal: () => void;
  violationCount: number;
  activeFaultCount: number;
}

const NAV_ITEMS: Array<{ id: WorkbenchTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'logic', label: 'Logic', icon: Cpu },
  { id: 'plant', label: 'Plant Twin', icon: Gauge },
  { id: 'analyzer', label: 'Analyzer', icon: Activity },
  { id: 'fat', label: 'FAT Suite', icon: CheckSquare },
  { id: 'modbus', label: 'Modbus', icon: Radio },
];

export const TopBar: React.FC<TopBarProps> = ({
  activeTab,
  onSelectTab,
  onOpenExportModal,
  violationCount,
  activeFaultCount,
}) => {
  return (
    <header className="h-12 shrink-0 bg-[#0B0F17] border-b border-[#1F2937] px-4 flex items-center justify-between gap-4 select-none">
      {/* Zone 1: Brand */}
      <div className="flex items-center gap-2.5 shrink-0">
        <div className="w-6 h-6 rounded-sm bg-[#06B6D4]/15 border border-[#06B6D4]/50 flex items-center justify-center text-[#06B6D4]">
          <Cpu className="w-3.5 h-3.5" />
        </div>
        <span className="font-semibold text-sm tracking-tight text-[#F3F4F6] whitespace-nowrap font-['Plus_Jakarta_Sans']">
          ISPSoft Verify
        </span>
      </div>

      {/* Zone 2: Primary View Tabs */}
      <nav aria-label="Primary verification views" className="flex items-center gap-1 h-full overflow-x-auto">
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
          const active = activeTab === id;
          const alertDot =
            (id === 'fat' && violationCount > 0) || (id === 'plant' && activeFaultCount > 0);
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelectTab(id)}
              aria-current={active ? 'page' : undefined}
              className={`relative h-full px-3.5 flex items-center gap-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                active
                  ? 'text-[#F3F4F6] border-b-2 border-[#06B6D4] bg-[#111827]/70'
                  : 'text-[#9CA3AF] hover:text-[#F3F4F6] border-b-2 border-transparent hover:bg-[#111827]/40'
              }`}
            >
              <Icon className={`w-3.5 h-3.5 ${active ? 'text-[#06B6D4]' : 'text-[#6B7280]'}`} />
              <span>{label}</span>
              {alertDot && (
                <span className="font-mono text-[10px] px-1 py-0.5 rounded-sm bg-[#EF4444]/15 text-[#EF4444] border border-[#EF4444]/40 leading-none tabular-nums">
                  {id === 'fat' ? violationCount : activeFaultCount}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Zone 3: Single High-Contrast CTA */}
      <div className="flex items-center shrink-0">
        <button
          type="button"
          onClick={onOpenExportModal}
          className="h-8 px-3 rounded-sm bg-[#06B6D4] hover:bg-[#22D3EE] text-[#0B0F17] font-semibold text-xs flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
        >
          <FileCheck2 className="w-3.5 h-3.5" />
          <span>Export FAT Report</span>
        </button>
      </div>
    </header>
  );
};
