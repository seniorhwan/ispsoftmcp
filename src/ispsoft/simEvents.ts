import { EventEmitter } from 'node:events';

export type SimEventKind =
  | 'session_started'
  | 'session_closed'
  | 'session_reloaded'
  | 'scan'
  | 'io_changed'
  | 'control'
  | 'plant_updated'
  | 'fault_changed'
  | 'invariant_changed'
  | 'invariant_violation'
  | 'snapshot_changed'
  | 'power_cycle'
  | 'modbus_probe'
  | 'interrupt_triggered'
  | 'online_edit'
  | 'fat_completed'
  | 'report_exported';

export interface SimRealtimeEvent {
  id: number;
  kind: SimEventKind;
  session_id: string;
  source: 'mcp' | 'workbench' | 'engine';
  timestamp: string;
  summary: string;
  severity?: 'info' | 'warning' | 'critical';
  data?: Record<string, unknown>;
}

const MAX_RECENT_EVENTS = 150;
let nextEventId = 1;
const recentEventsBySession = new Map<string, SimRealtimeEvent[]>();
const globalRecentEvents: SimRealtimeEvent[] = [];

const bus = new EventEmitter();
bus.setMaxListeners(128);

export function emitSimEvent(
  event: Omit<SimRealtimeEvent, 'id' | 'timestamp'>,
): SimRealtimeEvent {
  const full: SimRealtimeEvent = {
    id: nextEventId++,
    timestamp: new Date().toISOString(),
    ...event,
  };

  if (event.kind !== 'scan') {
    const arr = recentEventsBySession.get(event.session_id) ?? [];
    arr.push(full);
    if (arr.length > MAX_RECENT_EVENTS) arr.shift();
    recentEventsBySession.set(event.session_id, arr);

    globalRecentEvents.push(full);
    if (globalRecentEvents.length > MAX_RECENT_EVENTS) globalRecentEvents.shift();
  }

  bus.emit('sim_event', full);
  return full;
}

export function subscribeSimEvents(listener: (ev: SimRealtimeEvent) => void): () => void {
  bus.on('sim_event', listener);
  return () => {
    bus.off('sim_event', listener);
  };
}

export function getRecentSimEvents(sessionId?: string, limit = 60): SimRealtimeEvent[] {
  const src = sessionId ? recentEventsBySession.get(sessionId) ?? [] : globalRecentEvents;
  if (src.length <= limit) return [...src];
  return src.slice(src.length - limit);
}

export function clearSessionSimEvents(sessionId: string): void {
  recentEventsBySession.delete(sessionId);
}
