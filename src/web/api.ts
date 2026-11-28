import type { FatSuiteDocument, PlantTwinPreset, SimSessionSummary, WorkbenchSnapshot } from './types';

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { success?: boolean; error?: string };
  if (!res.ok || data.success === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export interface SessionsListResponse {
  success: boolean;
  sessions: SimSessionSummary[];
  projects: string[];
  demo_project_path: string;
  saved_fat_suites: Array<{ path: string; name: string; suite?: FatSuiteDocument }>;
}

export const simApi = {
  listSessions: () => apiJson<SessionsListResponse>('/api/sim/sessions'),

  startSession: (project_path?: string, load_preset?: PlantTwinPreset['id']) =>
    apiJson<{ success: boolean; session: SimSessionSummary; workbench: WorkbenchSnapshot }>('/api/sim/sessions', {
      method: 'POST',
      body: JSON.stringify({ project_path, scan_interval_ms: 100, load_preset }),
    }),

  createDemo: () =>
    apiJson<{ success: boolean; project_path: string; session_id: string; workbench: WorkbenchSnapshot }>('/api/sim/demo/create', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getWorkbench: (sessionId: string) =>
    apiJson<WorkbenchSnapshot>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/workbench`),

  control: (
    sessionId: string,
    payload: { action: 'run' | 'pause' | 'stop' | 'step' | 'reset'; steps?: number; step_ms?: number; preserve_retained?: boolean },
  ) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/control`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  writeIo: (
    sessionId: string,
    payload: {
      bits?: Record<string, boolean>;
      words?: Record<string, number>;
      force_bits?: Record<string, boolean | null>;
      force_words?: Record<string, number | null>;
    },
  ) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/io`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  unforceAll: (sessionId: string) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/unforce-all`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  addWatch: (sessionId: string, addresses: string[]) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/watch`, {
      method: 'POST',
      body: JSON.stringify({ action: 'add', addresses }),
    }),

  plant: (sessionId: string, payload: Record<string, unknown>) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/plant`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  invariants: (sessionId: string, payload: Record<string, unknown>) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/invariants`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  resetCoverage: (sessionId: string) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/coverage/reset`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  snapshots: (sessionId: string, payload: Record<string, unknown>) =>
    apiJson<{ success: boolean; diff?: Record<string, unknown>; workbench: WorkbenchSnapshot }>(
      `/api/sim/sessions/${encodeURIComponent(sessionId)}/snapshots`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  powerCycle: (sessionId: string, mode: 'WARM' | 'COLD') =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/power-cycle`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  modbusProbe: (sessionId: string, payload: Record<string, unknown>) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot; [k: string]: unknown }>(
      `/api/sim/sessions/${encodeURIComponent(sessionId)}/modbus`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  triggerInterrupt: (sessionId: string, payload: { task_name?: string; pou_name?: string; label?: string }) =>
    apiJson<{ success: boolean; workbench: WorkbenchSnapshot }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/interrupt`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  fat: (sessionId: string, payload: Record<string, unknown>) =>
    apiJson<{
      success: boolean;
      workbench: WorkbenchSnapshot;
      verdict?: string;
      html?: string;
      csv?: string;
      json?: Record<string, unknown>;
      saved_paths?: { html: string; json: string; csv: string };
      path?: string;
    }>(`/api/sim/sessions/${encodeURIComponent(sessionId)}/fat`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};

export function triggerTextDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
