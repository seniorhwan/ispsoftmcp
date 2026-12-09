import dns from 'node:dns/promises';
import net from 'node:net';
import { decodeContainer, inspectContainer } from './containers.js';
import { mapDevice, reverseMapModbus } from './dvpModbus.js';
import { readDeviceInitFromSource, readRetainConfigFromSource } from './hwConfig.js';
import { FileTransformError, decodeCodepage } from './limits.js';
import {
  PlcTargetDriver,
  appendOtAuditEvent,
  createLiveChangeProposal,
  executeGatedLiveWrite,
  getKillSwitchState,
} from './otSafetyControlPlane.js';
import { runSimModbusProbe } from './simulator.js';
import { normalizeVirtualPath, readFileBuffer, writeFileBuffer } from './workspace.js';

// =============================================================================
// 1. Network Target Allowlist (Strict IPv4 CIDR Math + DNS Rebinding Guard)
// =============================================================================

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
  '100.100.100.200',
  '0.0.0.0',
  '::',
]);

export function parseIpv4ToUint32(ip: string): number | null {
  const clean = ip.trim();
  if (!net.isIPv4(clean)) return null;
  const parts = clean.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = (value * 256 + n) >>> 0;
  }
  return value;
}

export function matchesIpv4Cidr(ip: string, cidr: string): boolean {
  const ipNum = parseIpv4ToUint32(ip);
  if (ipNum === null) return false;
  const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) return false;
  const netNum = parseIpv4ToUint32(m[1]);
  const prefix = Number(m[2]);
  // Restrict to /8../32 so an overly broad /0 cannot accidentally open the entire internet
  if (netNum === null || !Number.isInteger(prefix) || prefix < 8 || prefix > 32) return false;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isLinkLocalOrBlocked(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(h)) return true;
  if (h.startsWith('fe80:') || h.startsWith('::ffff:169.254.') || h.startsWith('::ffff:0.')) return true;
  const ipv4 = parseIpv4ToUint32(h);
  if (ipv4 !== null) {
    // 169.254.0.0/16 (link-local / cloud metadata), 0.0.0.0/8 (unspecified), 100.100.100.200/32 (Alibaba metadata)
    if (matchesIpv4Cidr(h, '169.254.0.0/16') || matchesIpv4Cidr(h, '0.0.0.0/8') || h === '100.100.100.200') {
      return true;
    }
  }
  return false;
}

export function matchesAllowlistEntry(host: string, entry: string): boolean {
  const h = host.trim().toLowerCase();
  const e = entry.trim().toLowerCase();
  if (!e || !h) return false;
  if (e.includes('/')) {
    // CIDR entry ONLY matches strict valid IPv4 literals — never hostname prefixes like "192.168.1.evil.com"
    return matchesIpv4Cidr(h, e);
  }
  return h === e;
}

export function validatePlcTargetHost(host: string, port: number): { host: string; port: number; isLoopback: boolean } {
  const cleanHost = String(host ?? '').trim();
  if (!cleanHost || cleanHost.length > 253 || /[\s/\\@]/.test(cleanHost)) {
    throw new FileTransformError(`Invalid PLC host "${host}"`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new FileTransformError(`Invalid Modbus TCP port "${port}" (must be 1..65535)`);
  }
  if (isLinkLocalOrBlocked(cleanHost)) {
    throw new FileTransformError(
      `Target host "${cleanHost}" is blocked by network safety policy (link-local/metadata/unspecified addresses are prohibited).`,
    );
  }
  if (isLoopbackHost(cleanHost)) {
    return { host: cleanHost, port, isLoopback: true };
  }
  const allowRaw = process.env.ISPSOFT_ALLOWED_PLC_HOSTS ?? '';
  const allowList = allowRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowList.length === 0 || !allowList.some((entry) => matchesAllowlistEntry(cleanHost, entry))) {
    throw new FileTransformError(
      `Non-loopback PLC host "${cleanHost}" is not in ISPSOFT_ALLOWED_PLC_HOSTS. Add the controller IP or subnet to ISPSOFT_ALLOWED_PLC_HOSTS before connecting to field hardware.`,
    );
  }
  return { host: cleanHost, port, isLoopback: false };
}

/**
 * Resolve & pin hostname to a verified IP before opening a TCP socket,
 * preventing DNS rebinding attacks into link-local/metadata/loopback ranges.
 */
async function resolveAndPinPlcHost(host: string, port: number): Promise<string> {
  const validated = validatePlcTargetHost(host, port);
  const h = validated.host;
  if (h.toLowerCase() === 'localhost') return '127.0.0.1';
  if (net.isIP(h) !== 0) return h;

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(h, { all: true, verbatim: true });
  } catch (err) {
    throw new FileTransformError(
      `Failed to resolve allowlisted PLC hostname "${h}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!records || records.length === 0) {
    throw new FileTransformError(`PLC hostname "${h}" resolved to no IP addresses.`);
  }
  for (const rec of records) {
    if (isLinkLocalOrBlocked(rec.address) || isLoopbackHost(rec.address)) {
      throw new FileTransformError(
        `DNS rebinding blocked: allowlisted hostname "${h}" resolved to prohibited address "${rec.address}".`,
      );
    }
  }
  return records[0].address;
}

// =============================================================================
// 2. Modbus TCP Wire Codec (MBAP + PDU)
// =============================================================================

let nextTransactionId = 1;

function encodeMbapFrame(txId: number, unitId: number, pdu: Buffer): Buffer {
  const header = Buffer.alloc(7);
  header.writeUInt16BE(txId & 0xffff, 0);
  header.writeUInt16BE(0, 2); // Protocol ID 0 = Modbus
  header.writeUInt16BE(1 + pdu.length, 4); // Length = UnitID + PDU
  header.writeUInt8(unitId & 0xff, 6);
  return Buffer.concat([header, pdu]);
}

function buildModbusExceptionFrame(txId: number, unitId: number, fc: number, excCode: number): Buffer {
  const pdu = Buffer.from([(fc | 0x80) & 0xff, excCode & 0xff]);
  return encodeMbapFrame(txId, unitId, pdu);
}

async function sendModbusTcpPdu(
  host: string,
  port: number,
  unitId: number,
  pdu: Buffer,
  timeoutMs = 3000,
): Promise<{ txId: number; unitId: number; responsePdu: Buffer }> {
  const pinnedIp = await resolveAndPinPlcHost(host, port);
  const txId = nextTransactionId++ & 0xffff;
  const frame = encodeMbapFrame(txId, unitId, pdu);

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: pinnedIp, port });
    let settled = false;
    let rxBuf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new FileTransformError(`Modbus TCP timeout after ${timeoutMs}ms connecting/reading ${host}:${port}`));
    }, Math.max(200, Math.min(15000, timeoutMs)));

    const finish = (err: Error | null, res?: { txId: number; unitId: number; responsePdu: Buffer }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(res!);
    };

    socket.on('error', (err) => {
      finish(new FileTransformError(`Modbus TCP network error (${host}:${port}): ${err.message}`));
    });

    socket.on('connect', () => {
      socket.write(frame);
    });

    socket.on('data', (chunk: Buffer) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (rxBuf.length < 7) return;
      const respTxId = rxBuf.readUInt16BE(0);
      const protoId = rxBuf.readUInt16BE(2);
      const length = rxBuf.readUInt16BE(4);
      if (protoId !== 0 || length < 2 || length > 260) {
        finish(new FileTransformError(`Malformed Modbus TCP MBAP header from ${host}:${port}`));
        return;
      }
      const totalExpected = 6 + length;
      if (rxBuf.length < totalExpected) return;
      const respUnitId = rxBuf.readUInt8(6);
      const respPdu = rxBuf.subarray(7, totalExpected);
      if (respPdu.length >= 2 && (respPdu[0] & 0x80) !== 0) {
        const exc = respPdu[1];
        const names: Record<number, string> = {
          1: 'Illegal Function',
          2: 'Illegal Data Address',
          3: 'Illegal Data Value',
          4: 'Server Device Failure',
        };
        finish(
          new FileTransformError(
            `Modbus TCP Exception 0x${exc.toString(16).toUpperCase().padStart(2, '0')} (${names[exc] ?? 'Unknown'}) for FC${respPdu[0] & 0x7f}`,
          ),
        );
        return;
      }
      finish(null, { txId: respTxId, unitId: respUnitId, responsePdu: respPdu });
    });

    socket.on('close', () => {
      if (!settled) {
        finish(new FileTransformError(`Modbus TCP connection closed prematurely by ${host}:${port}`));
      }
    });
  });
}

// =============================================================================
// 3. Live Modbus TCP Field Client (Read / Compare / Backup / Gated Write)
// =============================================================================

export interface ModbusTcpClientRequest {
  action: 'read_device' | 'write_device' | 'backup_snapshot' | 'compare_with_project' | 'restore_snapshot';
  host: string;
  port?: number;
  unit_id?: number;
  model?: string;
  timeout_ms?: number;
  // For read_device / write_device
  device?: string;
  count?: number;
  value?: number | boolean;
  values?: Array<number | boolean>;
  confirm_live_write?: boolean;
  permit_token?: string;
  /** For multi-range restore_snapshot: map of device address (e.g. "D200") -> single-use human-signed permit_token */
  permit_tokens?: Record<string, string>;
  // For backup_snapshot
  ranges?: Array<{ device: string; count: number }>;
  backup_name?: string;
  // For compare_with_project / shadow-twin
  project_path?: string;
  // For restore_snapshot
  snapshot_path?: string;
}

export function createDeltaModbusTcpDriver(opts: {
  host: string;
  port?: number;
  unitId?: number;
  model?: string;
  timeoutMs?: number;
}): PlcTargetDriver {
  const port = opts.port ?? 502;
  const unitId = Math.max(1, Math.min(247, opts.unitId ?? 1));
  const model = (opts.model || 'ES2').trim().toUpperCase();
  const timeoutMs = opts.timeoutMs ?? 3000;
  const target = validatePlcTargetHost(opts.host, port);
  return {
    driverId: 'delta-modbus-tcp',
    targetId: `${target.host}:${target.port}/unit:${unitId}`,
    host: target.host,
    port: target.port,
    unitId,
    model,
    async readDevice(device: string, count: number) {
      const r = await readDeltaDeviceOverTcp(target.host, target.port, unitId, device, count, model, timeoutMs);
      return { device: r.device, data_type: r.data_type, values: r.values };
    },
    async writeDevice(device: string, values: Array<boolean | number>) {
      const w = await writeDeltaDeviceOverTcp(target.host, target.port, unitId, device, values, model, timeoutMs);
      return {
        function_code: w.function_code,
        pdu_address: w.pdu_address,
        written_count: w.written_count,
        raw: w,
      };
    },
  };
}

export async function proposeModbusLiveChange(opts: {
  host: string;
  port?: number;
  unit_id?: number;
  model?: string;
  timeout_ms?: number;
  device: string;
  value?: number | boolean;
  values?: Array<number | boolean>;
  reason: string;
  project_path?: string;
  requested_by?: string;
}): Promise<Record<string, unknown>> {
  const vals: Array<boolean | number> =
    Array.isArray(opts.values) && opts.values.length > 0
      ? opts.values
      : opts.value !== undefined
        ? [opts.value]
        : [];
  if (vals.length === 0) {
    throw new FileTransformError('value or values[] is required to propose a live PLC change');
  }
  const driver = createDeltaModbusTcpDriver({
    host: opts.host,
    port: opts.port,
    unitId: opts.unit_id,
    model: opts.model,
    timeoutMs: opts.timeout_ms,
  });
  const created = await createLiveChangeProposal(driver, {
    device: opts.device,
    values: vals,
    reason: opts.reason,
    projectPath: opts.project_path,
    requestedBy: opts.requested_by,
  });
  return {
    success: true,
    ...created,
    next_human_action: `A human controls engineer must review GET ${created.human_review_endpoint} and sign POST ${created.human_review_endpoint}/approve with ISPSOFT_HUMAN_APPROVER_SECRET to mint a single-use permit_token.`,
  };
}

export async function executeEmergencyRollbackLastWrite(
  humanEngineerId: string,
  reason: string,
): Promise<Record<string, unknown>> {
  const ks = getKillSwitchState();
  const last = ks.last_live_write;
  if (!last) {
    return {
      success: false,
      error: 'No recorded live PLC write exists to roll back.',
    };
  }
  const driver = createDeltaModbusTcpDriver({
    host: last.host,
    port: last.port,
    unitId: last.unit_id,
    model: last.model,
    timeoutMs: 3000,
  });
  const written = await driver.writeDevice(last.device, last.previous_values);
  const readback = await driver.readDevice(last.device, last.previous_values.length);
  const audit = appendOtAuditEvent({
    event_type: 'EMERGENCY_ROLLBACK_EXECUTED',
    actor_type: 'human_engineer',
    actor_id: humanEngineerId,
    target: last.target_id,
    device: last.device,
    proposal_id: last.proposal_id,
    outcome: 'ROLLED_BACK',
    details: {
      reason,
      restored_values: last.previous_values,
      readback_values: readback.values,
      backup_path: last.backup_path,
    },
  });
  return {
    success: true,
    rolled_back_proposal_id: last.proposal_id,
    target: `${last.host}:${last.port}`,
    device: last.device,
    restored_values: last.previous_values,
    readback_values: readback.values,
    written,
    audit_seq: audit.seq,
    audit_entry_hash: audit.entry_hash,
  };
}

async function readDeltaDeviceOverTcp(
  host: string,
  port: number,
  unitId: number,
  device: string,
  count: number,
  model: string,
  timeoutMs: number,
): Promise<{
  device: string;
  data_type: 'bit' | 'word';
  function_code: number;
  pdu_address: number;
  values: Array<boolean | number>;
}> {
  const mapped = mapDevice(device, model);
  const access = mapped.accesses[mapped.accesses.length - 1];
  const safeCount = Math.max(1, Math.min(access.data_type === 'bit' ? 2000 : 125, count));
  const pdu = Buffer.alloc(5);
  pdu.writeUInt8(access.function_code, 0);
  pdu.writeUInt16BE(access.pdu_address, 1);
  pdu.writeUInt16BE(safeCount, 3);

  const { responsePdu } = await sendModbusTcpPdu(host, port, unitId, pdu, timeoutMs);
  const fc = responsePdu[0];
  const byteCount = responsePdu[1] ?? 0;

  if (fc === 1 || fc === 2) {
    const bits: boolean[] = [];
    for (let i = 0; i < safeCount; i++) {
      const b = responsePdu[2 + Math.floor(i / 8)] ?? 0;
      bits.push(((b >>> (i % 8)) & 1) === 1);
    }
    return { device: mapped.device, data_type: 'bit', function_code: fc, pdu_address: access.pdu_address, values: bits };
  }

  const words: number[] = [];
  const wordCount = Math.min(safeCount, Math.floor(byteCount / 2));
  for (let i = 0; i < wordCount; i++) {
    const raw = responsePdu.readUInt16BE(2 + i * 2);
    words.push(raw > 32767 ? raw - 65536 : raw);
  }
  return { device: mapped.device, data_type: 'word', function_code: fc, pdu_address: access.pdu_address, values: words };
}

async function writeDeltaDeviceOverTcp(
  host: string,
  port: number,
  unitId: number,
  device: string,
  values: Array<boolean | number>,
  model: string,
  timeoutMs: number,
): Promise<{ function_code: number; pdu_address: number; written_count: number }> {
  const mapped = mapDevice(device, model);
  const access = mapped.accesses[mapped.accesses.length - 1];

  if (access.data_type === 'bit') {
    if (values.length === 1) {
      const pdu = Buffer.alloc(5);
      pdu.writeUInt8(5, 0);
      pdu.writeUInt16BE(access.pdu_address, 1);
      pdu.writeUInt16BE(values[0] ? 0xff00 : 0x0000, 3);
      await sendModbusTcpPdu(host, port, unitId, pdu, timeoutMs);
      return { function_code: 5, pdu_address: access.pdu_address, written_count: 1 };
    }
    const byteCount = Math.ceil(values.length / 8);
    const pdu = Buffer.alloc(6 + byteCount);
    pdu.writeUInt8(15, 0);
    pdu.writeUInt16BE(access.pdu_address, 1);
    pdu.writeUInt16BE(values.length, 3);
    pdu.writeUInt8(byteCount, 5);
    for (let i = 0; i < values.length; i++) {
      if (values[i]) pdu[6 + Math.floor(i / 8)] |= 1 << (i % 8);
    }
    await sendModbusTcpPdu(host, port, unitId, pdu, timeoutMs);
    return { function_code: 15, pdu_address: access.pdu_address, written_count: values.length };
  }

  if (values.length === 1) {
    const pdu = Buffer.alloc(5);
    pdu.writeUInt8(6, 0);
    pdu.writeUInt16BE(access.pdu_address, 1);
    pdu.writeUInt16BE(Number(values[0]) & 0xffff, 3);
    await sendModbusTcpPdu(host, port, unitId, pdu, timeoutMs);
    return { function_code: 6, pdu_address: access.pdu_address, written_count: 1 };
  }
  const pdu = Buffer.alloc(6 + values.length * 2);
  pdu.writeUInt8(16, 0);
  pdu.writeUInt16BE(access.pdu_address, 1);
  pdu.writeUInt16BE(values.length, 3);
  pdu.writeUInt8(values.length * 2, 5);
  for (let i = 0; i < values.length; i++) {
    pdu.writeUInt16BE(Number(values[i]) & 0xffff, 6 + i * 2);
  }
  await sendModbusTcpPdu(host, port, unitId, pdu, timeoutMs);
  return { function_code: 16, pdu_address: access.pdu_address, written_count: values.length };
}

export async function executeModbusTcpClient(req: ModbusTcpClientRequest): Promise<Record<string, unknown>> {
  const port = req.port ?? 502;
  const unitId = Math.max(1, Math.min(247, req.unit_id ?? 1));
  const model = (req.model || 'ES2').trim().toUpperCase();
  const timeoutMs = req.timeout_ms ?? 3000;
  const target = validatePlcTargetHost(req.host, port);

  if (req.action === 'read_device') {
    if (!req.device) throw new FileTransformError('device is required for read_device');
    const res = await readDeltaDeviceOverTcp(target.host, target.port, unitId, req.device, req.count ?? 1, model, timeoutMs);
    return {
      success: true,
      mode: 'read_only',
      target: `${target.host}:${target.port}`,
      unit_id: unitId,
      model,
      ...res,
    };
  }

  if (req.action === 'write_device') {
    if (!req.device) throw new FileTransformError('device is required for write_device');
    const vals: Array<boolean | number> =
      Array.isArray(req.values) && req.values.length > 0
        ? req.values
        : req.value !== undefined
          ? [req.value]
          : [];
    if (vals.length === 0) throw new FileTransformError('value or values[] is required for write_device');

    const driver = createDeltaModbusTcpDriver({
      host: target.host,
      port: target.port,
      unitId,
      model,
      timeoutMs,
    });
    const gatedResult = await executeGatedLiveWrite(driver, {
      device: req.device,
      values: vals,
      permitToken: req.permit_token,
      projectPath: req.project_path,
      actorId: 'mcp_agent',
    });
    return {
      ...gatedResult,
    };
  }

  if (req.action === 'backup_snapshot') {
    const ranges = req.ranges && req.ranges.length > 0
      ? req.ranges
      : [
          { device: 'D200', count: 20 },
          { device: 'M500', count: 16 },
        ];
    const entries: Array<{ device: string; data_type: 'bit' | 'word'; values: Array<boolean | number> }> = [];
    for (const r of ranges) {
      const read = await readDeltaDeviceOverTcp(target.host, target.port, unitId, r.device, r.count, model, timeoutMs);
      entries.push({ device: read.device, data_type: read.data_type, values: read.values });
    }
    const slug = (req.backup_name || `plc_${target.host.replace(/[^a-zA-Z0-9]/g, '_')}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = normalizeVirtualPath(`/workspace/backups/${slug}_${stamp}.json`);
    const doc = {
      captured_at: new Date().toISOString(),
      reason: 'manual_live_snapshot',
      host: target.host,
      port: target.port,
      unit_id: unitId,
      model,
      entries,
    };
    writeFileBuffer(backupPath, Buffer.from(JSON.stringify(doc, null, 2), 'utf8'), true);
    return {
      success: true,
      backup_path: backupPath,
      target: `${target.host}:${target.port}`,
      range_count: entries.length,
      entries,
    };
  }

  if (req.action === 'compare_with_project') {
    if (!req.project_path) throw new FileTransformError('project_path is required for compare_with_project');
    const normProj = normalizeVirtualPath(req.project_path);
    const c = decodeContainer(readFileBuffer(normProj));
    const info = inspectContainer(c);
    const source = decodeCodepage(c.source, c.encoding);
    const projModel = info.project_model || model;
    const initEntries = readDeviceInitFromSource(source);
    const retainCfg = readRetainConfigFromSource(source);

    const matches: Array<{ device: string; expected: string | number | boolean; live: number | boolean }> = [];
    const mismatches: Array<{ device: string; expected: string | number | boolean; live: number | boolean; comment?: string }> = [];

    for (const item of initEntries) {
      const dtUpper = String(item.data_type ?? 'INT').toUpperCase();
      const is32Bit = dtUpper === 'REAL' || dtUpper === 'DINT' || dtUpper === 'DWORD' || dtUpper === 'UDINT';
      const read = await readDeltaDeviceOverTcp(target.host, target.port, unitId, item.device, is32Bit ? 2 : 1, projModel, timeoutMs);
      let liveVal: number | boolean = read.values[0];
      let equal = false;
      if (typeof item.value === 'boolean') {
        equal = Boolean(liveVal) === item.value;
      } else if (is32Bit && read.values.length >= 2) {
        const lo = Number(read.values[0]) & 0xffff;
        const hi = Number(read.values[1]) & 0xffff;
        const buf = Buffer.alloc(4);
        buf.writeUInt16LE(lo, 0);
        buf.writeUInt16LE(hi, 2);
        const expNum = Number(item.value);
        if (dtUpper === 'REAL') {
          const liveFloat = buf.readFloatLE(0);
          liveVal = liveFloat;
          equal = Math.abs(liveFloat - expNum) <= 1e-4 * Math.max(1, Math.abs(expNum));
        } else if (dtUpper === 'DINT') {
          const liveDint = buf.readInt32LE(0);
          liveVal = liveDint;
          equal = liveDint === Math.trunc(expNum);
        } else {
          const liveUdint = buf.readUInt32LE(0);
          liveVal = liveUdint;
          equal = liveUdint === (Math.trunc(expNum) >>> 0);
        }
      } else {
        const expNum = Number(item.value);
        const liveNum = Number(liveVal);
        const expU16 = Math.trunc(expNum) & 0xffff;
        const expRoundU16 = Math.round(expNum) & 0xffff;
        const liveU16 = Math.trunc(liveNum) & 0xffff;
        equal =
          liveNum === expNum ||
          liveU16 === expU16 ||
          (!Number.isInteger(expNum) && liveU16 === expRoundU16);
      }
      if (equal) {
        matches.push({ device: item.device, expected: item.value, live: liveVal });
      } else {
        mismatches.push({ device: item.device, expected: item.value, live: liveVal, comment: item.comment });
      }
    }

    return {
      success: true,
      target: `${target.host}:${target.port}`,
      project_path: normProj,
      model: projModel,
      retain_zones: retainCfg.zones ?? [],
      checked_count: initEntries.length,
      match_count: matches.length,
      mismatch_count: mismatches.length,
      in_sync: mismatches.length === 0,
      matches,
      mismatches,
    };
  }

  if (req.action === 'restore_snapshot') {
    if (!req.snapshot_path) throw new FileTransformError('snapshot_path is required for restore_snapshot');
    const snapNorm = normalizeVirtualPath(req.snapshot_path);
    const snapDoc = JSON.parse(readFileBuffer(snapNorm).toString('utf8')) as {
      entries?: Array<{ device: string; data_type: 'bit' | 'word'; values: Array<boolean | number> }>;
    };
    if (!Array.isArray(snapDoc.entries) || snapDoc.entries.length === 0) {
      throw new FileTransformError(`Snapshot "${snapNorm}" has no restorable entries`);
    }

    const driver = createDeltaModbusTcpDriver({
      host: target.host,
      port: target.port,
      unitId,
      model,
      timeoutMs,
    });

    // Fail-fast permit resolution for multi-entry snapshots so we never half-restore
    const normalizedPermitMap: Record<string, string> = {};
    if (req.permit_tokens && typeof req.permit_tokens === 'object') {
      for (const [k, v] of Object.entries(req.permit_tokens)) {
        normalizedPermitMap[k.trim().toUpperCase()] = String(v ?? '').trim();
      }
    }
    if (snapDoc.entries.length > 1) {
      const missing = snapDoc.entries
        .map((e) => e.device.trim().toUpperCase())
        .filter((d) => !normalizedPermitMap[d]);
      if (missing.length > 0) {
        throw new FileTransformError(
          `HUMAN_PERMIT_REQUIRED: Multi-range snapshot "${snapNorm}" requires an individual human-signed permit_token per range in permit_tokens. Missing permits for: ${missing.join(', ')}.`,
        );
      }
    }

    const results: Record<string, unknown>[] = [];
    let restoredPoints = 0;
    for (const entry of snapDoc.entries) {
      const devKey = entry.device.trim().toUpperCase();
      const tokenForEntry = normalizedPermitMap[devKey] || req.permit_token;
      const res = await executeGatedLiveWrite(driver, {
        device: entry.device,
        values: entry.values,
        permitToken: tokenForEntry,
        projectPath: req.project_path,
        actorId: 'mcp_agent',
      });
      results.push(res as unknown as Record<string, unknown>);
      if (res.success) restoredPoints += entry.values.length;
    }
    const allOk = results.every((r) => r.success === true);
    return {
      success: allOk,
      target: `${target.host}:${target.port}`,
      restored_from: snapNorm,
      restored_ranges: snapDoc.entries.length,
      restored_points: restoredPoints,
      entries: results,
    };
  }

  throw new FileTransformError(`Unsupported Modbus TCP client action "${String(req.action)}"`);
}

// =============================================================================
// 4. Live Soft-PLC Modbus TCP Slave Server (Virtual HIL / HMI Bridge)
// =============================================================================

interface ActiveModbusTcpServer {
  server_id: string;
  session_id: string;
  host: string;
  port: number;
  unit_id: number;
  model: string;
  started_at: string;
  requests_served: number;
  writes_served: number;
  last_request_at: string | null;
  server: net.Server;
  sockets: Set<net.Socket>;
}

const activeModbusServers = new Map<string, ActiveModbusTcpServer>();
let nextServerSeq = 1;

function handleSlaveModbusPdu(
  entry: ActiveModbusTcpServer,
  txId: number,
  unitId: number,
  pdu: Buffer,
): Buffer {
  if (pdu.length < 5) {
    return buildModbusExceptionFrame(txId, unitId, pdu[0] ?? 0, 0x03);
  }
  const fc = pdu.readUInt8(0);
  const startPdu = pdu.readUInt16BE(1);

  try {
    if (fc === 1 || fc === 2) {
      const count = pdu.readUInt16BE(3);
      if (count < 1 || count > 2000) return buildModbusExceptionFrame(txId, unitId, fc, 0x03);
      const probe = runSimModbusProbe(entry.session_id, {
        action: 'probe',
        function_code: fc,
        pdu_address: startPdu,
        count,
        slave_id: unitId,
        source: 'mcp',
      }) as { success?: boolean; values?: Array<boolean | number> };
      if (!probe.success || !Array.isArray(probe.values)) {
        return buildModbusExceptionFrame(txId, unitId, fc, 0x02);
      }
      const byteCount = Math.ceil(count / 8);
      const resp = Buffer.alloc(2 + byteCount);
      resp.writeUInt8(fc, 0);
      resp.writeUInt8(byteCount, 1);
      for (let i = 0; i < probe.values.length; i++) {
        if (probe.values[i]) resp[2 + Math.floor(i / 8)] |= 1 << (i % 8);
      }
      return encodeMbapFrame(txId, unitId, resp);
    }

    if (fc === 3 || fc === 4) {
      const count = pdu.readUInt16BE(3);
      if (count < 1 || count > 125) return buildModbusExceptionFrame(txId, unitId, fc, 0x03);
      const probe = runSimModbusProbe(entry.session_id, {
        action: 'probe',
        function_code: 3,
        pdu_address: startPdu,
        count,
        slave_id: unitId,
        source: 'mcp',
      }) as { success?: boolean; values?: Array<boolean | number> };
      if (!probe.success || !Array.isArray(probe.values)) {
        return buildModbusExceptionFrame(txId, unitId, fc, 0x02);
      }
      const resp = Buffer.alloc(2 + count * 2);
      resp.writeUInt8(fc, 0);
      resp.writeUInt8(count * 2, 1);
      for (let i = 0; i < count; i++) {
        resp.writeUInt16BE(Number(probe.values[i] ?? 0) & 0xffff, 2 + i * 2);
      }
      return encodeMbapFrame(txId, unitId, resp);
    }

    if (fc === 5) {
      const rawVal = pdu.readUInt16BE(3);
      if (rawVal !== 0x0000 && rawVal !== 0xff00) return buildModbusExceptionFrame(txId, unitId, fc, 0x03);
      const probe = runSimModbusProbe(entry.session_id, {
        action: 'probe',
        function_code: 5,
        pdu_address: startPdu,
        value: rawVal === 0xff00,
        slave_id: unitId,
        source: 'mcp',
      }) as { success?: boolean };
      if (!probe.success) return buildModbusExceptionFrame(txId, unitId, fc, 0x02);
      entry.writes_served += 1;
      return encodeMbapFrame(txId, unitId, pdu.subarray(0, 5));
    }

    if (fc === 6) {
      const rawVal = pdu.readUInt16BE(3);
      const signed = rawVal > 32767 ? rawVal - 65536 : rawVal;
      const probe = runSimModbusProbe(entry.session_id, {
        action: 'probe',
        function_code: 6,
        pdu_address: startPdu,
        value: signed,
        slave_id: unitId,
        source: 'mcp',
      }) as { success?: boolean };
      if (!probe.success) return buildModbusExceptionFrame(txId, unitId, fc, 0x02);
      entry.writes_served += 1;
      return encodeMbapFrame(txId, unitId, pdu.subarray(0, 5));
    }

    if (fc === 15) {
      if (pdu.length < 6) return buildModbusExceptionFrame(txId, unitId, fc, 0x03);
      const count = pdu.readUInt16BE(3);
      const byteCount = pdu.readUInt8(5);
      if (count < 1 || count > 1968 || pdu.length < 6 + byteCount) {
        return buildModbusExceptionFrame(txId, unitId, fc, 0x03);
      }
      const vals: boolean[] = [];
      for (let i = 0; i < count; i++) {
        vals.push(((pdu[6 + Math.floor(i / 8)] >>> (i % 8)) & 1) === 1);
      }
      const probe = runSimModbusProbe(entry.session_id, {
        action: 'probe',
        function_code: 15,
        pdu_address: startPdu,
        values: vals,
        slave_id: unitId,
        source: 'mcp',
      }) as { success?: boolean };
      if (!probe.success) return buildModbusExceptionFrame(txId, unitId, fc, 0x02);
      entry.writes_served += 1;
      return encodeMbapFrame(txId, unitId, pdu.subarray(0, 5));
    }

    if (fc === 16) {
      if (pdu.length < 6) return buildModbusExceptionFrame(txId, unitId, fc, 0x03);
      const count = pdu.readUInt16BE(3);
      const byteCount = pdu.readUInt8(5);
      if (count < 1 || count > 123 || byteCount !== count * 2 || pdu.length < 6 + byteCount) {
        return buildModbusExceptionFrame(txId, unitId, fc, 0x03);
      }
      const vals: number[] = [];
      for (let i = 0; i < count; i++) {
        const u = pdu.readUInt16BE(6 + i * 2);
        vals.push(u > 32767 ? u - 65536 : u);
      }
      const probe = runSimModbusProbe(entry.session_id, {
        action: 'probe',
        function_code: 16,
        pdu_address: startPdu,
        values: vals,
        slave_id: unitId,
        source: 'mcp',
      }) as { success?: boolean };
      if (!probe.success) return buildModbusExceptionFrame(txId, unitId, fc, 0x02);
      entry.writes_served += 1;
      return encodeMbapFrame(txId, unitId, pdu.subarray(0, 5));
    }

    return buildModbusExceptionFrame(txId, unitId, fc, 0x01);
  } catch {
    // Verify address exists in reverse map to pick clean Modbus exception code
    const rev = reverseMapModbus(startPdu, fc, entry.model);
    return buildModbusExceptionFrame(txId, unitId, fc, rev ? 0x04 : 0x02);
  }
}

export interface SoftPlcModbusServerRequest {
  action: 'start' | 'status' | 'list' | 'stop' | 'stop_all';
  session_id?: string;
  server_id?: string;
  host?: string;
  port?: number;
  unit_id?: number;
}

export async function manageSoftPlcModbusServer(req: SoftPlcModbusServerRequest): Promise<Record<string, unknown>> {
  const serialize = (s: ActiveModbusTcpServer) => ({
    server_id: s.server_id,
    session_id: s.session_id,
    host: s.host,
    port: s.port,
    unit_id: s.unit_id,
    model: s.model,
    started_at: s.started_at,
    requests_served: s.requests_served,
    writes_served: s.writes_served,
    last_request_at: s.last_request_at,
    active_connections: s.sockets.size,
  });

  if (req.action === 'list') {
    return {
      success: true,
      count: activeModbusServers.size,
      servers: [...activeModbusServers.values()].map(serialize),
    };
  }

  if (req.action === 'stop_all') {
    const closed = shutdownAllModbusTcpServers();
    return { success: true, stopped_count: closed };
  }

  if (req.action === 'stop') {
    const key = req.server_id || [...activeModbusServers.values()].find((s) => s.session_id === req.session_id)?.server_id;
    if (!key || !activeModbusServers.has(key)) {
      throw new FileTransformError(`No active Modbus TCP server found for "${req.server_id ?? req.session_id ?? ''}"`);
    }
    const srv = activeModbusServers.get(key)!;
    for (const sock of srv.sockets) sock.destroy();
    await new Promise<void>((resolve) => srv.server.close(() => resolve()));
    activeModbusServers.delete(key);
    return { success: true, stopped: key, session_id: srv.session_id };
  }

  if (req.action === 'status') {
    const srv = req.server_id
      ? activeModbusServers.get(req.server_id)
      : [...activeModbusServers.values()].find((s) => s.session_id === req.session_id);
    if (!srv) {
      throw new FileTransformError(`No active Modbus TCP server found for "${req.server_id ?? req.session_id ?? ''}"`);
    }
    return { success: true, server: serialize(srv) };
  }

  if (req.action === 'start') {
    if (!req.session_id) throw new FileTransformError('session_id is required to start Soft-PLC Modbus TCP slave server');
    // Verify simulator session exists and obtain model
    const tableRes = runSimModbusProbe(req.session_id, { action: 'table', source: 'mcp' }) as {
      success?: boolean;
      model?: string;
    };
    const model = tableRes.model ?? 'ES2';
    const bindHost = (req.host?.trim() || process.env.ISPSOFT_MODBUS_SERVER_HOST?.trim() || '127.0.0.1');
    const bindPort = req.port ?? 0;
    if (!Number.isInteger(bindPort) || bindPort < 0 || bindPort > 65535) {
      throw new FileTransformError(`Invalid bind port "${bindPort}"`);
    }
    const unitId = Math.max(1, Math.min(247, req.unit_id ?? 1));
    const serverId = `mb-srv-${nextServerSeq++}`;

    const sockets = new Set<net.Socket>();
    let entryRef: ActiveModbusTcpServer | null = null;

    const tcpServer = net.createServer((socket) => {
      sockets.add(socket);
      let rx = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        rx = Buffer.concat([rx, chunk]);
        while (rx.length >= 7) {
          const txId = rx.readUInt16BE(0);
          const protoId = rx.readUInt16BE(2);
          const len = rx.readUInt16BE(4);
          if (protoId !== 0 || len < 2 || len > 260) {
            socket.destroy();
            return;
          }
          if (rx.length < 6 + len) break;
          const uid = rx.readUInt8(6);
          const pdu = rx.subarray(7, 6 + len);
          rx = rx.subarray(6 + len);
          if (entryRef) {
            entryRef.requests_served += 1;
            entryRef.last_request_at = new Date().toISOString();
            const resp = handleSlaveModbusPdu(entryRef, txId, uid, pdu);
            if (!socket.destroyed && socket.writable) {
              socket.write(resp);
            }
          }
        }
      });
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      tcpServer.once('error', (err) => reject(new FileTransformError(`Failed to bind Modbus TCP server on ${bindHost}:${bindPort}: ${err.message}`)));
      tcpServer.listen(bindPort, bindHost, () => resolve());
    });

    const address = tcpServer.address() as net.AddressInfo;
    entryRef = {
      server_id: serverId,
      session_id: req.session_id,
      host: bindHost,
      port: address.port,
      unit_id: unitId,
      model,
      started_at: new Date().toISOString(),
      requests_served: 0,
      writes_served: 0,
      last_request_at: null,
      server: tcpServer,
      sockets,
    };
    activeModbusServers.set(serverId, entryRef);

    return {
      success: true,
      server: serialize(entryRef),
      hmi_connection_hint: `Connect Delta DOPSoft Simulator, Ignition, Kepware, or Modbus TCP client to ${bindHost}:${address.port} (Unit ID ${unitId}, Delta ${model} addressing).`,
    };
  }

  throw new FileTransformError(`Unknown Soft-PLC Modbus TCP server action "${String(req.action)}"`);
}

export function shutdownAllModbusTcpServers(): number {
  let count = 0;
  for (const [, srv] of activeModbusServers) {
    for (const sock of srv.sockets) sock.destroy();
    try {
      srv.server.close();
    } catch {
      // ignore
    }
    count += 1;
  }
  activeModbusServers.clear();
  return count;
}
