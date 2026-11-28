import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { simApi } from './api';
import { AnalyzerView } from './components/AnalyzerView';
import { EventTray } from './components/EventTray';
import { ExecutionRibbon } from './components/ExecutionRibbon';
import { ExportReportModal } from './components/ExportReportModal';
import { FatSuiteView } from './components/FatSuiteView';
import { LeftSidebar } from './components/LeftSidebar';
import { LogicView } from './components/LogicView';
import { ModbusView } from './components/ModbusView';
import { PlantTwinView } from './components/PlantTwinView';
import { TopBar } from './components/TopBar';
import type { SimRealtimeEvent, SimSessionSummary, WorkbenchSnapshot, WorkbenchTab } from './types';

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('logic');
  const [sessions, setSessions] = useState<SimSessionSummary[]>([]);
  const [projects, setProjects] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<WorkbenchSnapshot | null>(null);
  const [selectedPouName, setSelectedPouName] = useState<string>('');
  const [events, setEvents] = useState<SimRealtimeEvent[]>([]);
  const [sseConnected, setSseConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [exportModalOpen, setExportModalOpen] = useState(false);

  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = snapshot?.session_id ?? null;

  const applySnapshot = useCallback((next: WorkbenchSnapshot) => {
    setSnapshot(next);
    setEvents(next.recent_events ?? []);
    setSelectedPouName((prev) => {
      if (prev && next.pous.some((p) => p.name === prev)) return prev;
      return next.pous[0]?.name ?? '';
    });
  }, []);

  const refreshSessionsList = useCallback(async () => {
    const res = await simApi.listSessions();
    setSessions(res.sessions);
    setProjects(res.projects);
    return res;
  }, []);

  const refreshWorkbench = useCallback(
    async (sid: string) => {
      try {
        const wb = await simApi.getWorkbench(sid);
        applySnapshot(wb);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
      }
    },
    [applySnapshot],
  );

  // Initial bootstrap: attach to existing active session or launch the ready-to-verify Commissioning Demo
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setBusy(true);
      try {
        const list = await refreshSessionsList();
        if (cancelled) return;
        if (list.sessions.length > 0) {
          const first = list.sessions[0];
          const wb = await simApi.getWorkbench(first.session_id);
          if (!cancelled) applySnapshot(wb);
        } else {
          const demo = await simApi.createDemo();
          if (!cancelled) {
            applySnapshot(demo.workbench);
            await refreshSessionsList();
          }
        }
      } catch (err) {
        if (!cancelled) {
          setErrorBanner(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applySnapshot, refreshSessionsList]);

  // Real-Time Server-Sent Events (SSE) Stream for live shared MCP <-> Workbench synchronization
  useEffect(() => {
    let es: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let refreshTimer: number | null = null;
    let closed = false;

    const scheduleRefresh = () => {
      if (refreshTimer !== null) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (sessionIdRef.current) {
          void refreshWorkbench(sessionIdRef.current);
        }
        void refreshSessionsList().catch(() => {});
      }, 140);
    };

    const connect = () => {
      if (closed) return;
      es = new EventSource('/api/sim/events');

      es.addEventListener('connected', () => {
        setSseConnected(true);
        if (sessionIdRef.current) {
          void refreshWorkbench(sessionIdRef.current);
        }
      });

      es.addEventListener('sim_event', (evt) => {
        try {
          const parsed = JSON.parse((evt as MessageEvent).data) as SimRealtimeEvent;
          setEvents((prev) => {
            if (prev.some((e) => e.id === parsed.id)) return prev;
            return [...prev.slice(-119), parsed];
          });
          if (!sessionIdRef.current || parsed.session_id === sessionIdRef.current || parsed.kind === 'session_started') {
            scheduleRefresh();
          }
        } catch {
          // ignore malformed event payload
        }
      });

      es.onerror = () => {
        setSseConnected(false);
        es?.close();
        if (!closed && reconnectTimer === null) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, 2000);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      es?.close();
    };
  }, [refreshSessionsList, refreshWorkbench]);

  // Smooth polling while PLC is actively in RUN mode so waveforms & tank gauges stream continuously
  useEffect(() => {
    if (!snapshot || snapshot.mode !== 'RUN') return;
    const id = window.setInterval(() => {
      if (sessionIdRef.current) {
        void refreshWorkbench(sessionIdRef.current);
      }
    }, 350);
    return () => window.clearInterval(id);
  }, [snapshot?.mode, snapshot?.session_id, refreshWorkbench]);

  const runAction = useCallback(
    async <T extends { workbench?: WorkbenchSnapshot }>(fn: () => Promise<T>): Promise<T | null> => {
      setErrorBanner(null);
      setBusy(true);
      try {
        const res = await fn();
        if (res.workbench) applySnapshot(res.workbench);
        return res;
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setBusy(false);
      }
    },
    [applySnapshot],
  );

  const selectedPou = useMemo(() => {
    if (!snapshot) return null;
    return snapshot.pous.find((p) => p.name === selectedPouName) ?? snapshot.pous[0] ?? null;
  }, [snapshot, selectedPouName]);

  const violationCount = snapshot
    ? snapshot.invariants.reduce((acc, r) => acc + r.violation_count, 0)
    : 0;
  const activeFaultCount = snapshot
    ? snapshot.plant.faults.filter((f) => f.enabled).length
    : 0;

  return (
    <div className="h-screen w-screen bg-[#0B0F17] text-[#F3F4F6] flex flex-col overflow-hidden">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        onOpenExportModal={() => setExportModalOpen(true)}
        violationCount={violationCount}
        activeFaultCount={activeFaultCount}
      />

      <ExecutionRibbon
        snapshot={snapshot}
        sessions={sessions}
        projects={projects}
        sseConnected={sseConnected}
        busy={busy}
        onSelectSession={(sid) => void refreshWorkbench(sid)}
        onStartProject={(projectPath) =>
          void runAction(async () => {
            const started = await simApi.startSession(projectPath);
            await refreshSessionsList();
            return started;
          })
        }
        onCreateDemo={() =>
          void runAction(async () => {
            const demo = await simApi.createDemo();
            await refreshSessionsList();
            return demo;
          })
        }
        onControl={(action, steps) => {
          if (!snapshot) return;
          void runAction(() => simApi.control(snapshot.session_id, { action, steps }));
        }}
        onPowerCycle={(mode) => {
          if (!snapshot) return;
          void runAction(() => simApi.powerCycle(snapshot.session_id, mode));
        }}
      />

      {errorBanner && (
        <div className="shrink-0 px-4 py-1.5 bg-[#EF4444]/15 border-b border-[#EF4444]/50 text-xs text-[#FCA5A5] flex items-center justify-between">
          <span>{errorBanner}</span>
          <button
            type="button"
            onClick={() => setErrorBanner(null)}
            className="text-[11px] underline cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Split Workspace */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <LeftSidebar
          snapshot={snapshot}
          selectedPouName={selectedPou?.name ?? ''}
          onSelectPou={(name) => {
            setSelectedPouName(name);
            setActiveTab('logic');
          }}
          onWriteIo={(payload) => {
            if (!snapshot) return;
            void runAction(() => simApi.writeIo(snapshot.session_id, payload));
          }}
          onUnforceAll={() => {
            if (!snapshot) return;
            void runAction(() => simApi.unforceAll(snapshot.session_id));
          }}
          onAddWatch={(addr) => {
            if (!snapshot) return;
            void runAction(() => simApi.addWatch(snapshot.session_id, [addr]));
          }}
        />

        <main className="flex-1 min-w-0 min-h-0 bg-[#0B0F17] overflow-hidden">
          {!snapshot ? (
            <div className="h-full flex items-center justify-center text-xs font-mono text-[#9CA3AF]">
              Initializing Delta ISPSoft Verification Workbench...
            </div>
          ) : activeTab === 'logic' ? (
            <LogicView
              snapshot={snapshot}
              selectedPou={selectedPou}
              onWriteIo={(payload) => void runAction(() => simApi.writeIo(snapshot.session_id, payload))}
            />
          ) : activeTab === 'plant' ? (
            <PlantTwinView
              snapshot={snapshot}
              onPlantAction={(payload) => void runAction(() => simApi.plant(snapshot.session_id, payload))}
              onWriteIo={(payload) => void runAction(() => simApi.writeIo(snapshot.session_id, payload))}
              onStep={(steps) => void runAction(() => simApi.control(snapshot.session_id, { action: 'step', steps }))}
            />
          ) : activeTab === 'analyzer' ? (
            <AnalyzerView
              snapshot={snapshot}
              onSnapshotAction={async (payload) => {
                const res = await runAction(() => simApi.snapshots(snapshot.session_id, payload));
                return { diff: res?.diff };
              }}
              onStep={(steps) => void runAction(() => simApi.control(snapshot.session_id, { action: 'step', steps }))}
            />
          ) : activeTab === 'fat' ? (
            <FatSuiteView
              snapshot={snapshot}
              busy={busy}
              onInvariantAction={(payload) => void runAction(() => simApi.invariants(snapshot.session_id, payload))}
              onFatAction={(payload) => void runAction(() => simApi.fat(snapshot.session_id, payload))}
              onResetCoverage={() => void runAction(() => simApi.resetCoverage(snapshot.session_id))}
            />
          ) : (
            <ModbusView
              snapshot={snapshot}
              busy={busy}
              onModbusProbe={(payload) => void runAction(() => simApi.modbusProbe(snapshot.session_id, payload))}
              onPowerCycle={(mode) => void runAction(() => simApi.powerCycle(snapshot.session_id, mode))}
              onTriggerInterrupt={(payload) => void runAction(() => simApi.triggerInterrupt(snapshot.session_id, payload))}
            />
          )}
        </main>
      </div>

      <EventTray events={events} />

      {snapshot && (
        <ExportReportModal
          open={exportModalOpen}
          onClose={() => setExportModalOpen(false)}
          snapshot={snapshot}
          onGenerateReport={async (payload) => {
            const res = await simApi.fat(snapshot.session_id, { action: 'report', ...payload });
            if (res.workbench) applySnapshot(res.workbench);
            return res;
          }}
        />
      )}
    </div>
  );
};
