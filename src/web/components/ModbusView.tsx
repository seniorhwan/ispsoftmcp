import React, { useMemo, useState } from 'react';
import { CheckCircle2, Power, Radio, RotateCcw, Search, Send, Zap } from 'lucide-react';
import type { WorkbenchSnapshot } from '../types';

interface ModbusViewProps {
  snapshot: WorkbenchSnapshot;
  busy: boolean;
  onModbusProbe: (payload: Record<string, unknown>) => void;
  onPowerCycle: (mode: 'WARM' | 'COLD') => void;
  onTriggerInterrupt: (payload: { pou_name?: string; label?: string }) => void;
}

const MODBUS_FCS = [
  { fc: 1, label: 'FC01 Read Coils' },
  { fc: 2, label: 'FC02 Read Discrete Inputs' },
  { fc: 3, label: 'FC03 Read Holding Registers' },
  { fc: 4, label: 'FC04 Read Input Registers' },
  { fc: 5, label: 'FC05 Write Single Coil' },
  { fc: 6, label: 'FC06 Write Single Register' },
  { fc: 15, label: 'FC15 Write Multiple Coils' },
  { fc: 16, label: 'FC16 Write Multiple Registers' },
];

export const ModbusView: React.FC<ModbusViewProps> = ({
  snapshot,
  busy,
  onModbusProbe,
  onPowerCycle,
  onTriggerInterrupt,
}) => {
  const [search, setSearch] = useState('');
  const [fc, setFc] = useState(3);
  const [device, setDevice] = useState('D200');
  const [count, setCount] = useState('4');
  const [writeVal, setWriteVal] = useState('820');
  const [slaveId, setSlaveId] = useState('1');
  const [isrPou, setIsrPou] = useState(snapshot.pous[0]?.name ?? '');

  const filteredRegs = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return snapshot.modbus_registers;
    return snapshot.modbus_registers.filter(
      (r) =>
        r.device.toLowerCase().includes(q) ||
        r.modbus_ref.toLowerCase().includes(q) ||
        r.pdu_hex.toLowerCase().includes(q) ||
        (r.symbol && r.symbol.toLowerCase().includes(q)),
    );
  }, [snapshot.modbus_registers, search]);

  const handleSendProbe = (e: React.FormEvent) => {
    e.preventDefault();
    const isMulti = fc === 15 || fc === 16;
    const isSingleWrite = fc === 5 || fc === 6;
    const payload: Record<string, unknown> = {
      action: 'probe',
      function_code: fc,
      device: device.trim().toUpperCase(),
      count: Math.max(1, Number(count) || 1),
      slave_id: Math.max(1, Number(slaveId) || 1),
    };
    if (isSingleWrite) {
      payload.value = fc === 5 ? (writeVal === '1' || writeVal.toLowerCase() === 'true' ? 1 : 0) : Number(writeVal) || 0;
    } else if (isMulti) {
      payload.values = writeVal
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isFinite(n));
    }
    onModbusProbe(payload);
  };

  const audit = snapshot.power_cycle_audit;

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#1F2937]">
        <div>
          <h1 className="text-base font-semibold text-[#F3F4F6]">
            Modbus RTU/TCP Register Bench, Retain Audit &amp; Interrupts
          </h1>
          <p className="text-xs text-[#9CA3AF] mt-0.5">
            Verify HMI/SCADA Modbus register mapping ({snapshot.model}), test FC01–FC16 frames live against simulator memory, and audit Warm/Cold restart retention.
          </p>
        </div>
      </div>

      {/* Top Split: Register Map (7 cols) + Live Probe (5 cols) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Live Register Table */}
        <div className="xl:col-span-7 bg-[#111827] border border-[#1F2937] rounded-sm overflow-hidden flex flex-col">
          <div className="px-4 py-2.5 border-b border-[#1F2937] flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#F3F4F6]">
              Live Delta Modbus Register Map ({filteredRegs.length})
            </span>
            <div className="relative w-52">
              <Search className="w-3.5 h-3.5 text-[#6B7280] absolute left-2 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search D200, 404297..."
                className="w-full h-7 pl-7 pr-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs text-[#F3F4F6]"
              />
            </div>
          </div>

          <div className="overflow-auto max-h-[320px]">
            <table className="w-full text-left border-collapse font-mono text-xs">
              <thead className="bg-[#0B0F17] sticky top-0 border-b border-[#1F2937] text-[10px] uppercase text-[#9CA3AF]">
                <tr>
                  <th className="px-3 py-2">Device</th>
                  <th className="px-3 py-2">Modbus Ref</th>
                  <th className="px-3 py-2">PDU Hex</th>
                  <th className="px-3 py-2 text-right">Value</th>
                  <th className="px-3 py-2 text-right">Hex</th>
                  <th className="px-3 py-2">Flags</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1F2937]/60">
                {filteredRegs.map((r) => {
                  const hexStr =
                    typeof r.value === 'boolean'
                      ? r.value
                        ? '0x0001'
                        : '0x0000'
                      : `0x${(Number(r.value) & 0xffff).toString(16).toUpperCase().padStart(4, '0')}`;
                  return (
                    <tr
                      key={`${r.device}-${r.pdu_hex}-${r.function_code}`}
                      onClick={() => {
                        setDevice(r.device);
                        setFc(r.function_code);
                      }}
                      className="hover:bg-[#161E2E] cursor-pointer"
                    >
                      <td className="px-3 py-1.5 font-semibold text-[#F3F4F6]">
                        {r.device}
                        {r.symbol && <span className="text-[#6B7280] font-normal ml-1.5">{r.symbol}</span>}
                      </td>
                      <td className="px-3 py-1.5 text-[#06B6D4] tabular-nums">{r.modbus_ref}</td>
                      <td className="px-3 py-1.5 text-[#9CA3AF] tabular-nums">{r.pdu_hex}</td>
                      <td className="px-3 py-1.5 text-right text-[#E5E7EB] tabular-nums">
                        {typeof r.value === 'boolean' ? (r.value ? '1 (ON)' : '0 (OFF)') : r.value}
                      </td>
                      <td className="px-3 py-1.5 text-right text-[#9CA3AF] tabular-nums">{hexStr}</td>
                      <td className="px-3 py-1.5 text-[10px]">
                        {r.retained && <span className="text-[#06B6D4] mr-1.5">RET</span>}
                        {r.forced && <span className="text-[#F59E0B]">FRC</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Interactive Modbus Probe */}
        <div className="xl:col-span-5 bg-[#111827] border border-[#1F2937] rounded-sm overflow-hidden flex flex-col">
          <div className="px-4 py-2.5 border-b border-[#1F2937] flex items-center gap-2">
            <Radio className="w-4 h-4 text-[#06B6D4]" />
            <span className="text-xs font-semibold text-[#F3F4F6]">Interactive Modbus Function Probe</span>
          </div>

          <form onSubmit={handleSendProbe} className="p-3.5 space-y-2.5 border-b border-[#1F2937]">
            <div className="grid grid-cols-3 gap-2">
              <div className="col-span-2">
                <label className="block text-[10px] uppercase text-[#9CA3AF] mb-1">Function Code</label>
                <select
                  value={fc}
                  onChange={(e) => setFc(Number(e.target.value))}
                  className="w-full h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs text-[#F3F4F6]"
                >
                  {MODBUS_FCS.map((m) => (
                    <option key={m.fc} value={m.fc}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[10px] uppercase text-[#9CA3AF] mb-1">Slave ID</label>
                <input
                  type="number"
                  value={slaveId}
                  onChange={(e) => setSlaveId(e.target.value)}
                  className="w-full h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block text-[10px] uppercase text-[#9CA3AF] mb-1">Device</label>
                <input
                  type="text"
                  value={device}
                  onChange={(e) => setDevice(e.target.value)}
                  placeholder="D200 / Y0"
                  className="w-full h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase text-[#9CA3AF] mb-1">Count</label>
                <input
                  type="number"
                  value={count}
                  onChange={(e) => setCount(e.target.value)}
                  className="w-full h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
                />
              </div>
              <div>
                <label className="block text-[10px] uppercase text-[#9CA3AF] mb-1">
                  {fc === 5 || fc === 6 || fc === 15 || fc === 16 ? 'Write Val' : 'Read Only'}
                </label>
                <input
                  type="text"
                  value={writeVal}
                  disabled={fc < 5}
                  onChange={(e) => setWriteVal(e.target.value)}
                  className="w-full h-7 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6] disabled:opacity-40"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full h-8 rounded-sm bg-[#06B6D4] hover:bg-[#22D3EE] text-[#0B0F17] font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Execute Live Modbus Transaction</span>
            </button>
          </form>

          <div className="p-3 space-y-1.5 max-h-[190px] overflow-y-auto font-mono text-[11px]">
            {snapshot.modbus_history.length === 0 ? (
              <div className="text-[#6B7280] text-xs">No Modbus probe frames sent yet.</div>
            ) : (
              snapshot.modbus_history.map((h, idx) => (
                <div key={idx} className="p-2 bg-[#0B0F17] border border-[#1F2937] rounded-sm space-y-0.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[#06B6D4] font-semibold">
                      FC{String(h.function_code).padStart(2, '0')} · {h.device ?? h.address} ({h.pdu_hex})
                    </span>
                    <span className={h.ok ? 'text-[#10B981]' : 'text-[#EF4444]'}>
                      {h.ok ? JSON.stringify(h.values) : h.error ?? 'ERR'}
                    </span>
                  </div>
                  <div className="text-[10px] text-[#9CA3AF] truncate">TX: {h.request_hex}</div>
                  <div className="text-[10px] text-[#6B7280] truncate">RX: {h.response_hex}</div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Bottom Split: Power-Cycle Retain Audit + Interrupt Bench */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-8 bg-[#111827] border border-[#1F2937] rounded-sm p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
                Power-Cycle &amp; Retain Memory Survival Audit
              </h2>
              <p className="text-[11px] text-[#6B7280] mt-0.5">
                Verify that latched zones (e.g. D200–D299) survive Warm Restart and reset cleanly on Cold Restart.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => onPowerCycle('WARM')}
                className="h-7 px-3 rounded-sm bg-[#F59E0B]/15 hover:bg-[#F59E0B]/25 border border-[#F59E0B]/50 text-[#F59E0B] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Warm Restart</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => onPowerCycle('COLD')}
                className="h-7 px-3 rounded-sm bg-[#EF4444]/15 hover:bg-[#EF4444]/25 border border-[#EF4444]/50 text-[#EF4444] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <Power className="w-3.5 h-3.5" />
                <span>Cold Restart</span>
              </button>
            </div>
          </div>

          {audit ? (
            <div className="space-y-2.5 font-mono text-xs">
              <div className="flex items-center justify-between px-3 py-2 bg-[#0B0F17] border border-[#1F2937] rounded-sm">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-[#10B981]" />
                  <span className="text-[#F3F4F6] font-semibold">
                    Last {audit.mode} Restart Audit (M1002={audit.first_scan_flag_m1002 ? '1' : '0'})
                  </span>
                </div>
                <span className="text-[11px] text-[#9CA3AF] tabular-nums">
                  Survived: {audit.retained_count} · Cleared: {audit.reset_count}
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                <div className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-2.5">
                  <div className="text-[10px] uppercase text-[#10B981] font-semibold mb-1">
                    Retained Survived ({audit.survived_devices.length})
                  </div>
                  <div className="space-y-0.5 max-h-24 overflow-y-auto text-[11px]">
                    {audit.survived_devices.length === 0 ? (
                      <div className="text-[#6B7280]">None preserved</div>
                    ) : (
                      audit.survived_devices.map((item) => (
                        <div key={item.address} className="text-[#D1D5DB]">
                          {item.address}: {String(item.before)} -&gt; {String(item.after)}
                        </div>
                      ))
                    )}
                  </div>
                </div>
                <div className="bg-[#0B0F17] border border-[#1F2937] rounded-sm p-2.5">
                  <div className="text-[10px] uppercase text-[#9CA3AF] font-semibold mb-1">
                    Non-Retained Cleared ({audit.reset_devices.length})
                  </div>
                  <div className="space-y-0.5 max-h-24 overflow-y-auto text-[11px]">
                    {audit.reset_devices.length === 0 ? (
                      <div className="text-[#6B7280]">None cleared</div>
                    ) : (
                      audit.reset_devices.slice(0, 10).map((item) => (
                        <div key={item.address} className="text-[#9CA3AF]">
                          {item.address}: {String(item.before)} -&gt; {String(item.after)}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="p-4 bg-[#0B0F17] border border-[#1F2937] rounded-sm text-xs text-[#6B7280]">
              Trigger a Warm Restart or Cold Restart above to capture a live Retain Memory Survival Audit.
            </div>
          )}
        </div>

        {/* Interrupt Trigger Bench */}
        <div className="xl:col-span-4 bg-[#111827] border border-[#1F2937] rounded-sm p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Zap className="w-4 h-4 text-[#F59E0B]" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#9CA3AF]">
              Interrupt (ISR) Trigger Bench
            </h2>
          </div>
          <p className="text-[11px] text-[#6B7280]">
            Fire an asynchronous interrupt POU immediately out-of-band (honors PLC EI/DI interrupt mask).
          </p>
          <select
            aria-label="Interrupt POU"
            value={isrPou}
            onChange={(e) => setIsrPou(e.target.value)}
            className="w-full h-8 px-2 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs font-mono text-[#F3F4F6]"
          >
            {snapshot.pous.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name} ({p.lang})
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={busy || !isrPou}
            onClick={() => onTriggerInterrupt({ pou_name: isrPou })}
            className="w-full h-8 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#F59E0B]/50 text-[#F59E0B] text-xs font-semibold cursor-pointer"
          >
            Fire Interrupt Now
          </button>
        </div>
      </div>
    </div>
  );
};
