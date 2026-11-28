import React, { useState } from 'react';
import { CheckCircle2, Download, FileCode2, FileSpreadsheet, FileText, X } from 'lucide-react';
import { triggerTextDownload } from '../api';
import type { WorkbenchSnapshot } from '../types';

interface ExportReportModalProps {
  open: boolean;
  onClose: () => void;
  snapshot: WorkbenchSnapshot;
  onGenerateReport: (payload: {
    engineer_name: string;
    notes: string;
    save_to_workspace: boolean;
  }) => Promise<{
    verdict?: string;
    html?: string;
    csv?: string;
    report?: Record<string, unknown>;
    json?: Record<string, unknown>;
    saved_paths?: { html: string; json: string; csv: string };
  }>;
}

export const ExportReportModal: React.FC<ExportReportModalProps> = ({
  open,
  onClose,
  snapshot,
  onGenerateReport,
}) => {
  const [engineerName, setEngineerName] = useState('Controls Commissioning Engineer');
  const [notes, setNotes] = useState('Verified interlocks, fault recovery, retain survival, and Modbus register map.');
  const [saveToWorkspace, setSaveToWorkspace] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reportBundle, setReportBundle] = useState<{
    verdict?: string;
    html?: string;
    csv?: string;
    report?: Record<string, unknown>;
    json?: Record<string, unknown>;
    saved_paths?: { html: string; json: string; csv: string };
  } | null>(null);

  if (!open) return null;

  const totalViolations = snapshot.invariants.reduce((acc, r) => acc + r.violation_count, 0);
  const previewPass =
    snapshot.audit.ready_for_download &&
    totalViolations === 0 &&
    (snapshot.fat_run ? snapshot.fat_run.passed : true);

  const handleGenerate = async () => {
    setGenerating(true);
    setError(null);
    try {
      const res = await onGenerateReport({
        engineer_name: engineerName.trim() || 'Commissioning Engineer',
        notes: notes.trim(),
        save_to_workspace: saveToWorkspace,
      });
      setReportBundle(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-report-title"
      className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-xl bg-[#111827] border border-[#374151] rounded-sm shadow-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1F2937] flex items-center justify-between">
          <div>
            <h2 id="export-report-title" className="text-sm font-semibold text-[#F3F4F6]">
              Export Factory Acceptance Test (FAT) Sign-Off Report
            </h2>
            <p className="text-[11px] font-mono text-[#9CA3AF] mt-0.5">
              Bound to SHA {snapshot.project_hash.slice(0, 18)} · {snapshot.model}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close export modal"
            className="p-1 text-[#9CA3AF] hover:text-[#F3F4F6] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Live Readiness Matrix */}
          <div className="grid grid-cols-4 gap-2 text-center font-mono">
            <div className="bg-[#0B0F17] border border-[#1F2937] p-2.5 rounded-sm">
              <div className="text-[10px] uppercase text-[#6B7280]">Verdict</div>
              <div className={`text-xs font-bold mt-1 ${previewPass ? 'text-[#10B981]' : 'text-[#EF4444]'}`}>
                {previewPass ? 'READY' : 'HOLD'}
              </div>
            </div>
            <div className="bg-[#0B0F17] border border-[#1F2937] p-2.5 rounded-sm">
              <div className="text-[10px] uppercase text-[#6B7280]">Coverage</div>
              <div className="text-xs font-bold text-[#06B6D4] mt-1 tabular-nums">
                {snapshot.coverage.coverage_percent}%
              </div>
            </div>
            <div className="bg-[#0B0F17] border border-[#1F2937] p-2.5 rounded-sm">
              <div className="text-[10px] uppercase text-[#6B7280]">Violations</div>
              <div className={`text-xs font-bold mt-1 tabular-nums ${totalViolations > 0 ? 'text-[#EF4444]' : 'text-[#10B981]'}`}>
                {totalViolations}
              </div>
            </div>
            <div className="bg-[#0B0F17] border border-[#1F2937] p-2.5 rounded-sm">
              <div className="text-[10px] uppercase text-[#6B7280]">Static Audit</div>
              <div className="text-xs font-bold text-[#F3F4F6] mt-1 tabular-nums">
                {snapshot.audit.verdict}
              </div>
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <label htmlFor="engineer-name" className="block text-xs font-medium text-[#D1D5DB] mb-1">
                Commissioning Engineer Sign-Off Name
              </label>
              <input
                id="engineer-name"
                type="text"
                value={engineerName}
                onChange={(e) => setEngineerName(e.target.value)}
                className="w-full h-8 px-2.5 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs text-[#F3F4F6] focus:outline-none focus:border-[#06B6D4]"
              />
            </div>

            <div>
              <label htmlFor="signoff-notes" className="block text-xs font-medium text-[#D1D5DB] mb-1">
                Verification Notes
              </label>
              <textarea
                id="signoff-notes"
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full p-2.5 bg-[#0B0F17] border border-[#374151] rounded-sm text-xs text-[#F3F4F6] focus:outline-none focus:border-[#06B6D4]"
              />
            </div>

            <label className="flex items-center gap-2 text-xs text-[#D1D5DB] cursor-pointer">
              <input
                type="checkbox"
                checked={saveToWorkspace}
                onChange={(e) => setSaveToWorkspace(e.target.checked)}
                className="accent-[#06B6D4]"
              />
              <span>Persist portable artifacts to /workspace/reports/ (HTML + JSON + CSV)</span>
            </label>
          </div>

          {error && (
            <div className="p-2.5 bg-[#EF4444]/10 border border-[#EF4444]/40 text-xs text-[#EF4444] rounded-sm">
              {error}
            </div>
          )}

          {reportBundle && (
            <div className="p-3 bg-[#10B981]/10 border border-[#10B981]/40 rounded-sm space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-[#10B981]">
                <CheckCircle2 className="w-4 h-4" />
                <span>Report Generated — Verdict: {reportBundle.verdict}</span>
              </div>
              {reportBundle.saved_paths && (
                <div className="font-mono text-[11px] text-[#9CA3AF] truncate">
                  Saved: {reportBundle.saved_paths.html}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {reportBundle.html && (
                  <button
                    type="button"
                    onClick={() => triggerTextDownload(`fat_signoff_${snapshot.session_id}.html`, reportBundle.html!, 'text/html;charset=utf-8')}
                    className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#F3F4F6] flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5 text-[#06B6D4]" />
                    <span>Download HTML</span>
                  </button>
                )}
                {(reportBundle.report ?? reportBundle.json) && (
                  <button
                    type="button"
                    onClick={() =>
                      triggerTextDownload(
                        `fat_signoff_${snapshot.session_id}.json`,
                        JSON.stringify(reportBundle.report ?? reportBundle.json, null, 2),
                        'application/json;charset=utf-8',
                      )
                    }
                    className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#F3F4F6] flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileCode2 className="w-3.5 h-3.5 text-[#10B981]" />
                    <span>Download JSON</span>
                  </button>
                )}
                {reportBundle.csv && (
                  <button
                    type="button"
                    onClick={() => triggerTextDownload(`fat_waveform_${snapshot.session_id}.csv`, reportBundle.csv!, 'text/csv;charset=utf-8')}
                    className="h-7 px-2.5 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#F3F4F6] flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5 text-[#F59E0B]" />
                    <span>Download CSV</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3 bg-[#0B0F17] border-t border-[#1F2937] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-8 px-3 rounded-sm bg-[#161E2E] hover:bg-[#1F2937] border border-[#374151] text-xs text-[#D1D5DB] cursor-pointer"
          >
            Close
          </button>
          <button
            type="button"
            disabled={generating}
            onClick={handleGenerate}
            className="h-8 px-4 rounded-sm bg-[#06B6D4] hover:bg-[#22D3EE] text-[#0B0F17] font-semibold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{generating ? 'Generating...' : 'Generate Sign-Off Package'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
