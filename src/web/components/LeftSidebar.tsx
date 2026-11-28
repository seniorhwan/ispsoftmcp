import React, { useMemo, useState } from 'react';
import { Lock, Plus, Search, Unlock, X } from 'lucide-react';
import type { WatchItem, WorkbenchSnapshot } from '../types';

interface LeftSidebarProps {
  snapshot: WorkbenchSnapshot | null;
  selectedPouName: string;
  onSelectPou: (name: string) => void;
  onWriteIo: (payload: {
    bits?: Record<string, boolean>;
    words?: Record<string, number>;
    force_bits?: Record<string, boolean | null>;
    force_words?: Record<string, number | null>;
  }) => void;
  onUnforceAll: () => void;
  onAddWatch: (addr: string) => void;
}

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  snapshot,
  selectedPouName,
  onSelectPou,
  onWriteIo,
  onUnforceAll,
  onAddWatch,
}) => {
  const [filter, setFilter] = useState('');
  const [newWatch, setNewWatch] = useState('');
  const [editingWord, setEditingWord] = useState<string | null>(null);
  const [wordDraft, setWordDraft] = useState('');

  const forcedEntries = useMemo(() => {
    if (!snapshot) return [];
    const list: Array<{ addr: string; kind: 'bit' | 'word'; value: boolean | number }> = [];
    for (const [k, v] of Object.entries(snapshot.active_forces.bits)) {
      list.push({ addr: k, kind: 'bit', value: v });
    }
    for (const [k, v] of Object.entries(snapshot.active_forces.words)) {
      list.push({ addr: k, kind: 'word', value: v });
    }
    return list;
  }, [snapshot]);

  const filteredWatch = useMemo(() => {
    const items = snapshot?.watch_items ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (w) =>
        w.address.toLowerCase().includes(q) ||
        (w.symbol && w.symbol.toLowerCase().includes(q)) ||
        w.kind.includes(q),
    );
  }, [snapshot, filter]);

  const handleToggleBit = (item: WatchItem) => {
    const next = !Boolean(item.value);
    if (item.forced) {
      onWriteIo({ force_bits: { [item.address]: next } });
    } else {
      onWriteIo({ bits: { [item.address]: next } });
    }
  };

  const handleCommitWord = (item: WatchItem, asForce: boolean) => {
    const parsed = Number(wordDraft);
    if (!Number.isFinite(parsed)) {
      setEditingWord(null);
      return;
    }
    const intVal = Math.trunc(parsed);
    if (asForce) {
      onWriteIo({ force_words: { [item.address]: intVal } });
    } else {
      onWriteIo({ words: { [item.address]: intVal } });
    }
    setEditingWord(null);
  };

  return (
    <aside className="w-[316px] shrink-0 bg-[#111827] border-r border-[#1F2937] flex flex-col min-h-0 overflow-hidden">
      {/* Section 1: POU Navigator */}
      <div className="border-b border-[#1F2937] p-3 shrink-0">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
            Program Units (POUs)
          </h2>
          <span className="font-mono text-[11px] text-[#06B6D4] tabular-nums">
            Cov {snapshot?.coverage.coverage_percent ?? 0}%
          </span>
        </div>
        <div className="space-y-1 max-h-[148px] overflow-y-auto">
          {(snapshot?.pous ?? []).map((pou) => {
            const active = pou.name === selectedPouName;
            return (
              <button
                key={pou.name}
                type="button"
                onClick={() => onSelectPou(pou.name)}
                className={`w-full px-2.5 py-1.5 rounded-sm text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#161E2E] border border-[#06B6D4]/50 text-[#F3F4F6]'
                    : 'bg-transparent border border-transparent hover:bg-[#161E2E]/60 text-[#D1D5DB]'
                }`}
              >
                <div className="min-w-0 flex items-center gap-2">
                  <span className="font-mono text-[10px] px-1 py-0.5 rounded-sm bg-[#0B0F17] border border-[#374151] text-[#06B6D4] shrink-0">
                    {pou.lang}
                  </span>
                  <span className="text-xs font-medium truncate">{pou.name}</span>
                </div>
                <span className="font-mono text-[11px] text-[#9CA3AF] tabular-nums shrink-0">
                  {pou.coverage_percent}%
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Section 2: Active Forces Ledger (Always Visible When Forces Active) */}
      {forcedEntries.length > 0 && (
        <div className="border-b border-[#F59E0B]/40 bg-[#F59E0B]/8 p-3 shrink-0">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[#F59E0B]">
              <Lock className="w-3.5 h-3.5" />
              <span>Active Forces ({forcedEntries.length})</span>
            </div>
            <button
              type="button"
              onClick={onUnforceAll}
              className="text-[11px] px-2 py-0.5 rounded-sm bg-[#F59E0B]/20 hover:bg-[#F59E0B]/30 text-[#F59E0B] border border-[#F59E0B]/50 cursor-pointer"
            >
              Unforce All
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {forcedEntries.map((f) => (
              <div
                key={`${f.kind}-${f.addr}`}
                className="flex items-center gap-1 px-1.5 py-0.5 rounded-sm bg-[#0B0F17] border border-[#F59E0B]/50 font-mono text-[11px] text-[#F59E0B]"
              >
                <span>
                  {f.addr}={typeof f.value === 'boolean' ? (f.value ? '1' : '0') : f.value}
                </span>
                <button
                  type="button"
                  aria-label={`Clear force on ${f.addr}`}
                  onClick={() =>
                    f.kind === 'bit'
                      ? onWriteIo({ force_bits: { [f.addr]: null } })
                      : onWriteIo({ force_words: { [f.addr]: null } })
                  }
                  className="text-[#9CA3AF] hover:text-[#F3F4F6] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Section 3: Live Watch & Force Table */}
      <div className="flex-1 flex flex-col min-h-0">
        <div className="p-3 pb-2 border-b border-[#1F2937] space-y-2 shrink-0">
          <div className="flex items-center justify-between">
            <h2 className="text-[11px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Watch &amp; I/O Force Table
            </h2>
            <span className="font-mono text-[10px] text-[#6B7280] tabular-nums">
              {filteredWatch.length} pts
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-[#6B7280] absolute left-2 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter X0, Y0, D100..."
                aria-label="Filter watch addresses"
                className="w-full h-7 pl-7 pr-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#06B6D4]"
              />
            </div>
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                if (newWatch.trim()) {
                  onAddWatch(newWatch.trim().toUpperCase());
                  setNewWatch('');
                }
              }}
            >
              <input
                type="text"
                value={newWatch}
                onChange={(e) => setNewWatch(e.target.value)}
                placeholder="+Addr"
                aria-label="Add address to watch table"
                className="w-16 h-7 px-1.5 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6] placeholder-[#6B7280] focus:outline-none focus:border-[#06B6D4]"
              />
              <button
                type="submit"
                aria-label="Add watch point"
                className="h-7 w-7 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] flex items-center justify-center text-[#06B6D4] cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </form>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-[#1F2937]/70">
          {filteredWatch.map((item) => {
            const isBit = item.kind === 'bit';
            const boolVal = Boolean(item.value);
            return (
              <div
                key={item.address}
                className={`px-3 py-1.5 flex items-center justify-between gap-2 text-xs hover:bg-[#161E2E]/60 ${
                  item.forced ? 'bg-[#F59E0B]/8' : ''
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-semibold text-[#F3F4F6]">{item.address}</span>
                    {item.retained && (
                      <span
                        title="Retained across Warm Restart"
                        className="font-mono text-[9px] px-1 rounded-sm bg-[#06B6D4]/15 text-[#06B6D4] border border-[#06B6D4]/30"
                      >
                        RET
                      </span>
                    )}
                    {item.forced && (
                      <span
                        title="Hardware Force Active"
                        className="font-mono text-[9px] px-1 rounded-sm bg-[#F59E0B]/20 text-[#F59E0B] border border-[#F59E0B]/40"
                      >
                        FRC
                      </span>
                    )}
                  </div>
                  {(item.symbol || item.extra) && (
                    <div className="text-[10px] text-[#9CA3AF] truncate font-mono">
                      {item.symbol ?? ''}
                      {item.symbol && item.extra ? ' · ' : ''}
                      {item.extra ?? ''}
                    </div>
                  )}
                </div>

                {/* Live Value + Force Controls */}
                {isBit ? (
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleToggleBit(item)}
                      className={`h-6 min-w-[40px] px-1.5 rounded-sm font-mono text-[11px] font-semibold border cursor-pointer tabular-nums ${
                        boolVal
                          ? 'bg-[#10B981]/20 text-[#10B981] border-[#10B981]/50'
                          : 'bg-[#0B0F17] text-[#6B7280] border-[#374151] hover:text-[#D1D5DB]'
                      }`}
                      title={`Click to toggle ${item.address}`}
                    >
                      {boolVal ? 'ON' : 'OFF'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onWriteIo({
                          force_bits: { [item.address]: item.forced ? null : !boolVal },
                        })
                      }
                      aria-label={item.forced ? `Release force on ${item.address}` : `Force ${item.address}`}
                      title={item.forced ? 'Release Force' : 'Force Bit'}
                      className={`h-6 w-6 rounded-sm border flex items-center justify-center cursor-pointer ${
                        item.forced
                          ? 'bg-[#F59E0B]/20 border-[#F59E0B]/60 text-[#F59E0B]'
                          : 'bg-[#0B0F17] border-[#374151] text-[#6B7280] hover:text-[#F59E0B]'
                      }`}
                    >
                      {item.forced ? <Unlock className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
                    </button>
                  </div>
                ) : item.kind === 'word' ? (
                  <div className="flex items-center gap-1 shrink-0">
                    {editingWord === item.address ? (
                      <form
                        className="flex items-center gap-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleCommitWord(item, false);
                        }}
                      >
                        <input
                          type="number"
                          autoFocus
                          value={wordDraft}
                          onChange={(e) => setWordDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setEditingWord(null);
                          }}
                          className="w-16 h-6 px-1.5 bg-[#0B0F17] border border-[#06B6D4] rounded-sm font-mono text-[11px] text-[#F3F4F6] text-right"
                        />
                        <button
                          type="submit"
                          className="h-6 px-1.5 rounded-sm bg-[#06B6D4] text-[#0B0F17] font-mono text-[10px] font-semibold cursor-pointer"
                        >
                          Set
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCommitWord(item, true)}
                          className="h-6 px-1.5 rounded-sm bg-[#F59E0B]/20 border border-[#F59E0B]/50 text-[#F59E0B] font-mono text-[10px] font-semibold cursor-pointer"
                        >
                          Frc
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingWord(item.address);
                            setWordDraft(String(item.value));
                          }}
                          className="h-6 min-w-[54px] px-2 rounded-sm bg-[#0B0F17] hover:bg-[#161E2E] border border-[#374151] font-mono text-[11px] text-[#E5E7EB] text-right tabular-nums cursor-pointer"
                          title={`Click to write or force ${item.address}`}
                        >
                          {String(item.value)}
                        </button>
                        {item.forced && (
                          <button
                            type="button"
                            onClick={() => onWriteIo({ force_words: { [item.address]: null } })}
                            aria-label={`Release force on ${item.address}`}
                            className="h-6 w-6 rounded-sm bg-[#F59E0B]/20 border border-[#F59E0B]/60 text-[#F59E0B] flex items-center justify-center cursor-pointer"
                          >
                            <Unlock className="w-3 h-3" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                ) : (
                  <span className="font-mono text-[11px] text-[#06B6D4] tabular-nums">
                    PV {String(item.value)}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
};
