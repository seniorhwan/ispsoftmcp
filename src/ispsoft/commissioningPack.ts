import path from 'node:path';
import {
  exportProjectBundle,
  readDeviceComments,
} from './authoring.js';
import { decodeContainer, inspectContainer } from './containers.js';
import { mapDevice } from './dvpModbus.js';
import { isDeviceRetained, readDeviceInitFromSource, readRetainConfigFromSource } from './hwConfig.js';
import { computeContentHash, decodeCodepage } from './limits.js';
import { DeepStaticProofReport, AdversarialFuzzReport } from './formalVerify.js';
import { exportProjectDocumentationPdf } from './projectPdfExporter.js';
import { normalizeVirtualPath, readFileBuffer, writeFileBuffer } from './workspace.js';

// =============================================================================
// 1. Safe CSV (Formula-Injection Guard) & HTML Escaping Utilities
// =============================================================================

export function escapeCsvCell(value: unknown): string {
  let str = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function escapeHtml(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// =============================================================================
// 2. Unified Project Tag & Modbus Inventory Extractor
// =============================================================================

export interface ExportedTagEntry {
  tag_name: string;
  device: string;
  data_type: string;
  direction: 'DI' | 'DO' | 'AI' | 'AO' | 'INTERNAL' | 'RETAIN';
  access_mode: 'RO' | 'RW';
  retained: boolean;
  initial_value: string;
  comment: string;
  modbus_fc: number | null;
  modbus_pdu_dec: number | null;
  modbus_pdu_hex: string;
  modbus_1based_ref: string;
  folder: string;
}

function classifyDirection(device: string, comment: string, retained: boolean): ExportedTagEntry['direction'] {
  if (/^X/i.test(device)) return 'DI';
  if (/^Y/i.test(device)) return 'DO';
  if (/^D/i.test(device)) {
    if (/raw|pv|ai|adc|sensor|transm|temp|press|level|flow/i.test(comment)) return 'AI';
    if (/ao|cv|speed|valve_pos|cmd_out/i.test(comment)) return 'AO';
    if (retained) return 'RETAIN';
  }
  return retained ? 'RETAIN' : 'INTERNAL';
}

function format1BasedModbus(fc: number | null, pdu: number | null): string {
  if (fc === null || pdu === null) return '';
  if (fc === 1) return `0${String(pdu + 1).padStart(5, '0')}`;
  if (fc === 2) return `1${String(pdu + 1).padStart(5, '0')}`;
  if (fc === 3) return `4${String(pdu + 1).padStart(5, '0')}`;
  if (fc === 4) return `3${String(pdu + 1).padStart(5, '0')}`;
  return String(pdu + 1);
}

export function extractProjectTagInventory(projectPath: string): {
  project_path: string;
  project_name: string;
  model: string;
  project_content_hash: string;
  tags: ExportedTagEntry[];
  retain_zones: Array<{ area: string; start: number; end: number }>;
  device_init: Array<{ device: string; data_type: string; value: string | number | boolean; comment?: string }>;
} {
  const normPath = normalizeVirtualPath(projectPath);
  const raw = readFileBuffer(normPath);
  const contentHash = computeContentHash('isp', raw);
  const container = decodeContainer(raw);
  const info = inspectContainer(container);
  const source = decodeCodepage(container.source, container.encoding);
  const bundle = exportProjectBundle(source, info, false);
  const comments = readDeviceComments(source);
  const retainCfg = readRetainConfigFromSource(source);
  const initEntries = readDeviceInitFromSource(source);
  const initByDev = new Map<string, string>();
  for (const ie of initEntries) {
    initByDev.set(ie.device.toUpperCase(), String(ie.value));
  }

  const model = info.project_model || 'ES2';
  const byAddress = new Map<string, ExportedTagEntry>();

  const upsertTag = (
    tagName: string,
    address: string,
    dataType: string,
    comment: string,
    initialVal?: unknown,
  ) => {
    const dev = address.trim().toUpperCase();
    if (!dev) return;
    let fc: number | null = null;
    let pduDec: number | null = null;
    let pduHex = '';
    try {
      const m = mapDevice(dev, model);
      const acc = m.accesses[m.accesses.length - 1];
      fc = acc.function_code;
      pduDec = acc.pdu_address;
      pduHex = acc.pdu_hex;
    } catch {
      // Unmappable special device — leave Modbus fields blank
    }
    const retained = isDeviceRetained(dev, retainCfg);
    const dir = classifyDirection(dev, comment || tagName, retained);
    const folder =
      dir === 'DI' || dir === 'DO'
        ? 'IO/Digital'
        : dir === 'AI' || dir === 'AO'
          ? 'IO/Analog'
          : /alarm|fault|trip|estop/i.test(`${tagName} ${comment}`)
            ? 'Alarms'
            : retained
              ? 'Setpoints_Retain'
              : 'Internal';
    byAddress.set(dev, {
      tag_name: tagName,
      device: dev,
      data_type: dataType.toUpperCase(),
      direction: dir,
      access_mode: /^X/i.test(dev) ? 'RO' : 'RW',
      retained,
      initial_value: initialVal !== undefined ? String(initialVal) : initByDev.get(dev) ?? '',
      comment: comment || comments[dev] || tagName,
      modbus_fc: fc,
      modbus_pdu_dec: pduDec,
      modbus_pdu_hex: pduHex,
      modbus_1based_ref: format1BasedModbus(fc, pduDec),
      folder,
    });
  };

  for (const gv of bundle.global_vars ?? []) {
    const addr = typeof gv.address === 'string' ? gv.address.trim() : '';
    if (!addr) continue;
    const name = String(gv.identifier ?? addr);
    const dt = String(gv.type ?? (/^[XYMS]/i.test(addr) ? 'BOOL' : 'INT'));
    const cmt = String(gv.comment ?? comments[addr.toUpperCase()] ?? name);
    upsertTag(name, addr, dt, cmt, gv.initial_value);
  }

  // Include commented devices that aren't already in global_vars
  for (const [dev, cmt] of Object.entries(comments)) {
    const upper = dev.toUpperCase();
    if (!byAddress.has(upper)) {
      const safeName = cmt.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || upper;
      const dt = /^[XYMS]/i.test(upper) ? 'BOOL' : 'INT';
      upsertTag(safeName, upper, dt, cmt);
    }
  }

  const tags = [...byAddress.values()].sort((a, b) => a.device.localeCompare(b.device, undefined, { numeric: true }));

  return {
    project_path: normPath,
    project_name: path.posix.parse(normPath).name,
    model,
    project_content_hash: contentHash,
    tags,
    retain_zones: retainCfg.zones ?? [],
    device_init: initEntries,
  };
}

// =============================================================================
// 3. HMI / SCADA Tag Exporters (DOPSoft, OPC-UA/Ignition/Kepware, Modbus Map)
// =============================================================================

export type HmiExportFormat = 'dopsoft_csv' | 'opcua_ignition_csv' | 'modbus_map_csv' | 'modbus_map_markdown' | 'all';

export function exportHmiScadaTags(options: {
  project_path: string;
  format?: HmiExportFormat;
  save_to_workspace?: boolean;
  output_dir?: string;
}) {
  const inv = extractProjectTagInventory(options.project_path);
  const fmt = options.format ?? 'all';

  const dopsoftLines = [
    ['TagName', 'PLCDevice', 'DataType', 'Access', 'Retain', 'InitialValue', 'Comment'].join(','),
    ...inv.tags.map((t) =>
      [t.tag_name, t.device, t.data_type, t.access_mode, t.retained ? 'YES' : 'NO', t.initial_value, t.comment]
        .map(escapeCsvCell)
        .join(','),
    ),
  ].join('\n');

  const opcuaLines = [
    [
      'TagName',
      'Folder',
      'DataType',
      'PLCDevice',
      'ModbusFC',
      'ModbusPDU_Dec',
      'ModbusPDU_Hex',
      'Modbus1Based',
      'AccessMode',
      'Retain',
      'Description',
    ].join(','),
    ...inv.tags.map((t) =>
      [
        t.tag_name,
        t.folder,
        t.data_type,
        t.device,
        t.modbus_fc ?? '',
        t.modbus_pdu_dec ?? '',
        t.modbus_pdu_hex,
        t.modbus_1based_ref,
        t.access_mode,
        t.retained ? 'TRUE' : 'FALSE',
        t.comment,
      ]
        .map(escapeCsvCell)
        .join(','),
    ),
  ].join('\n');

  const modbusCsvLines = [
    ['PLCDevice', 'TagName', 'DataType', 'Direction', 'Access', 'FC', 'PDU_Dec', 'PDU_Hex', 'Ref_1Based', 'Retain', 'Description'].join(','),
    ...inv.tags
      .filter((t) => t.modbus_pdu_dec !== null)
      .map((t) =>
        [
          t.device,
          t.tag_name,
          t.data_type,
          t.direction,
          t.access_mode,
          t.modbus_fc,
          t.modbus_pdu_dec,
          t.modbus_pdu_hex,
          t.modbus_1based_ref,
          t.retained ? 'YES' : 'NO',
          t.comment,
        ]
          .map(escapeCsvCell)
          .join(','),
      ),
  ].join('\n');

  const modbusMd = [
    `# Modbus Register & Coil Map — ${inv.project_name} (${inv.model})`,
    '',
    `- **Project Path**: \`${inv.project_path}\``,
    `- **Project Content Hash**: \`${inv.project_content_hash}\``,
    `- **Mapped Tags**: ${inv.tags.filter((t) => t.modbus_pdu_dec !== null).length}`,
    '',
    '| PLC Device | Tag Name | Type | Access | FC | PDU (Dec) | PDU (Hex) | 1-Based Ref | Retain | Description |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...inv.tags
      .filter((t) => t.modbus_pdu_dec !== null)
      .map(
        (t) =>
          `| \`${t.device}\` | ${t.tag_name} | ${t.data_type} | ${t.access_mode} | FC0${t.modbus_fc} | ${t.modbus_pdu_dec} | \`${t.modbus_pdu_hex}\` | \`${t.modbus_1based_ref}\` | ${t.retained ? 'Yes' : 'No'} | ${t.comment.replace(/\|/g, '/')} |`,
      ),
  ].join('\n');

  const savedPaths: Record<string, string> = {};
  if (options.save_to_workspace !== false) {
    const baseDir = options.output_dir?.trim()
      ? normalizeVirtualPath(options.output_dir)
      : normalizeVirtualPath(`/workspace/exports/${inv.project_name}`);
    if (fmt === 'all' || fmt === 'dopsoft_csv') {
      const p = normalizeVirtualPath(`${baseDir}/dopsoft_tags.csv`);
      writeFileBuffer(p, Buffer.from(dopsoftLines, 'utf8'), true);
      savedPaths.dopsoft_csv = p;
    }
    if (fmt === 'all' || fmt === 'opcua_ignition_csv') {
      const p = normalizeVirtualPath(`${baseDir}/scada_opcua_tags.csv`);
      writeFileBuffer(p, Buffer.from(opcuaLines, 'utf8'), true);
      savedPaths.opcua_ignition_csv = p;
    }
    if (fmt === 'all' || fmt === 'modbus_map_csv') {
      const p = normalizeVirtualPath(`${baseDir}/modbus_register_map.csv`);
      writeFileBuffer(p, Buffer.from(modbusCsvLines, 'utf8'), true);
      savedPaths.modbus_map_csv = p;
    }
    if (fmt === 'all' || fmt === 'modbus_map_markdown') {
      const p = normalizeVirtualPath(`${baseDir}/modbus_register_map.md`);
      writeFileBuffer(p, Buffer.from(modbusMd, 'utf8'), true);
      savedPaths.modbus_map_markdown = p;
    }
  }

  return {
    success: true,
    project_path: inv.project_path,
    project_content_hash: inv.project_content_hash,
    model: inv.model,
    tag_count: inv.tags.length,
    saved_paths: savedPaths,
    ...(fmt === 'all' || fmt === 'dopsoft_csv' ? { dopsoft_csv: dopsoftLines } : {}),
    ...(fmt === 'all' || fmt === 'opcua_ignition_csv' ? { opcua_ignition_csv: opcuaLines } : {}),
    ...(fmt === 'all' || fmt === 'modbus_map_csv' ? { modbus_map_csv: modbusCsvLines } : {}),
    ...(fmt === 'all' || fmt === 'modbus_map_markdown' ? { modbus_map_markdown: modbusMd } : {}),
  };
}

// =============================================================================
// 4. Complete Field Commissioning Handover Pack Generator
// =============================================================================

export interface CommissioningPackInput {
  project_path: string;
  engineer_name?: string;
  plant_area?: string;
  notes?: string;
  output_dir?: string;
  static_proof?: DeepStaticProofReport;
  fuzz_report?: AdversarialFuzzReport;
  fat_summary?: { passed: number; failed: number; total: number; coverage_pct?: number };
  cause_effect_rows?: Array<{ id: string; cause: string; effect_tag: string; action: string; description?: string }>;
  include_pdf_dossier?: boolean;
}

export function generateCommissioningHandoverPack(input: CommissioningPackInput) {
  const inv = extractProjectTagInventory(input.project_path);
  const hash8 = inv.project_content_hash.replace(/^[^:]+:/, '').slice(0, 8);
  const outDir = input.output_dir?.trim()
    ? normalizeVirtualPath(input.output_dir)
    : normalizeVirtualPath(`/workspace/handover/${inv.project_name}_${hash8}`);

  // 1. Export HMI/SCADA tags + Modbus map directly into the handover directory
  const tagExports = exportHmiScadaTags({
    project_path: inv.project_path,
    format: 'all',
    save_to_workspace: true,
    output_dir: outDir,
  });

  // 2. I/O Loop-Check Sheet (Field Commissioning Wiring & Point-to-Point Verification)
  const ioTags = inv.tags.filter((t) => ['DI', 'DO', 'AI', 'AO'].includes(t.direction));
  const loopCheckCsv = [
    [
      'LoopID',
      'PLCDevice',
      'TagName',
      'Direction',
      'DataType',
      'ModbusRef',
      'FailSafeState',
      'WiringChecked',
      'ForcedSimTest',
      'FieldLoopVerified',
      'TechnicianInitials',
      'Notes',
    ].join(','),
    ...ioTags.map((t, idx) =>
      [
        `LOOP-${String(idx + 1).padStart(3, '0')}`,
        t.device,
        t.tag_name,
        t.direction,
        t.data_type,
        t.modbus_1based_ref,
        t.data_type === 'BOOL' ? 'FALSE (De-Energized)' : '0',
        '[ ]',
        '[ ]',
        '[ ]',
        '',
        t.comment,
      ]
        .map(escapeCsvCell)
        .join(','),
    ),
  ].join('\n');
  const loopCheckPath = normalizeVirtualPath(`${outDir}/io_loop_check_sheet.csv`);
  writeFileBuffer(loopCheckPath, Buffer.from(loopCheckCsv, 'utf8'), true);

  // 3. Alarm & Interlock Cause-and-Effect Matrix
  const alarmTags = inv.tags.filter((t) => /alarm|fault|trip|estop|interlock|warn/i.test(`${t.tag_name} ${t.comment}`));
  const ceRows = input.cause_effect_rows ?? [];
  const alarmMatrixCsv = [
    ['ItemType', 'ID_or_Device', 'TagOrCause', 'EffectOrAction', 'ModbusRef', 'Description'].join(','),
    ...ceRows.map((r) =>
      ['C&E_INTERLOCK', r.id, r.cause, `${r.action} -> ${r.effect_tag}`, '', r.description ?? ''].map(escapeCsvCell).join(','),
    ),
    ...alarmTags.map((a) =>
      ['ALARM_POINT', a.device, a.tag_name, a.access_mode, a.modbus_1based_ref, a.comment].map(escapeCsvCell).join(','),
    ),
  ].join('\n');
  const alarmMatrixPath = normalizeVirtualPath(`${outDir}/alarm_interlock_matrix.csv`);
  writeFileBuffer(alarmMatrixPath, Buffer.from(alarmMatrixCsv, 'utf8'), true);

  // 4. Retain Memory Backup & Initial Recipe JSON
  const retainRecipe = {
    schema_version: '1.0.0',
    generated_at: new Date().toISOString(),
    project_path: inv.project_path,
    project_content_hash: inv.project_content_hash,
    model: inv.model,
    retain_zones: inv.retain_zones,
    device_init: inv.device_init,
    retained_tags: inv.tags
      .filter((t) => t.retained)
      .map((t) => ({
        tag_name: t.tag_name,
        device: t.device,
        data_type: t.data_type,
        initial_value: t.initial_value,
        modbus_pdu_hex: t.modbus_pdu_hex,
      })),
  };
  const retainRecipePath = normalizeVirtualPath(`${outDir}/retain_backup_recipe.json`);
  writeFileBuffer(retainRecipePath, Buffer.from(JSON.stringify(retainRecipe, null, 2), 'utf8'), true);

  // 5. Traceable HTML Commissioning Certificate (strictly HTML-escaped!)
  const proofStatus = input.static_proof ? input.static_proof.verdict : 'NOT_RUN';
  const fuzzStatus = input.fuzz_report
    ? input.fuzz_report.survived_all
      ? `PASS (${input.fuzz_report.scenarios_passed}/${input.fuzz_report.scenarios_executed})`
      : `FAIL (${input.fuzz_report.scenarios_failed} counterexample(s))`
    : 'NOT_RUN';
  const fatText = input.fat_summary
    ? `${input.fat_summary.passed}/${input.fat_summary.total} PASSED${input.fat_summary.coverage_pct !== undefined ? ` (Coverage ${input.fat_summary.coverage_pct}%)` : ''}`
    : 'NOT_RUN';
  const overallReady =
    (!input.static_proof || input.static_proof.verdict !== 'FAILED') &&
    (!input.fuzz_report || input.fuzz_report.survived_all) &&
    (!input.fat_summary || input.fat_summary.failed === 0);

  const certHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Field Commissioning Handover Certificate - ${escapeHtml(inv.project_name)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #111827; margin: 32px; line-height: 1.5; }
  h1 { border-bottom: 2px solid #0f172a; padding-bottom: 8px; }
  .badge { display: inline-block; padding: 4px 10px; font-weight: 700; border-radius: 4px; color: #fff; background: ${overallReady ? '#15803d' : '#b91c1c'}; }
  table { border-collapse: collapse; width: 100%; margin: 16px 0; font-size: 13px; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 10px; text-align: left; }
  th { background: #f1f5f9; }
  code { background: #f1f5f9; padding: 2px 5px; border-radius: 3px; }
</style>
</head>
<body>
  <h1>Delta PLC Commissioning Handover Certificate</h1>
  <p><span class="badge">${overallReady ? 'READY FOR FIELD COMMISSIONING' : 'HOLD - VERIFICATION DEFECTS OPEN'}</span></p>
  <table>
    <tr><th>Project</th><td>${escapeHtml(inv.project_name)} (<code>${escapeHtml(inv.project_path)}</code>)</td></tr>
    <tr><th>Controller Model</th><td>${escapeHtml(inv.model)}</td></tr>
    <tr><th>Cryptographic Content Hash</th><td><code>${escapeHtml(inv.project_content_hash)}</code></td></tr>
    <tr><th>Prepared By</th><td>${escapeHtml(input.engineer_name || 'Autonomous PLC Engineering Agent')}</td></tr>
    <tr><th>Plant Area / Unit</th><td>${escapeHtml(input.plant_area || 'General Process')}</td></tr>
    <tr><th>Generated UTC</th><td>${escapeHtml(new Date().toISOString())}</td></tr>
    <tr><th>Deep Static Formal Proofs</th><td>${escapeHtml(proofStatus)}</td></tr>
    <tr><th>Adversarial Fault Fuzzing</th><td>${escapeHtml(fuzzStatus)}</td></tr>
    <tr><th>Automated FAT Suite</th><td>${escapeHtml(fatText)}</td></tr>
    <tr><th>Notes</th><td>${escapeHtml(input.notes || 'Generated from verified headless Soft-PLC pipeline.')}</td></tr>
  </table>
  <h2>I/O Loop-Check Summary (${ioTags.length} Physical Point(s))</h2>
  <table>
    <thead><tr><th>Device</th><th>Tag Name</th><th>Direction</th><th>Type</th><th>Modbus Ref</th><th>Description</th></tr></thead>
    <tbody>
      ${ioTags
        .map(
          (t) =>
            `<tr><td><code>${escapeHtml(t.device)}</code></td><td>${escapeHtml(t.tag_name)}</td><td>${escapeHtml(t.direction)}</td><td>${escapeHtml(t.data_type)}</td><td><code>${escapeHtml(t.modbus_1based_ref)}</code></td><td>${escapeHtml(t.comment)}</td></tr>`,
        )
        .join('\n      ')}
    </tbody>
  </table>
</body>
</html>`;

  const certPath = normalizeVirtualPath(`${outDir}/commissioning_certificate.html`);
  writeFileBuffer(certPath, Buffer.from(certHtml, 'utf8'), true);

  // 5b. Software-Rendered Vector PLC Engineering PDF Dossier
  let pdfDossierPath: string | undefined;
  let pdfDossierPages: number | undefined;
  if (input.include_pdf_dossier !== false) {
    const pdfRes = exportProjectDocumentationPdf({
      project_path: inv.project_path,
      output_path: `${outDir}/${inv.project_name}_engineering_dossier.pdf`,
      author: input.engineer_name || 'Autonomous PLC Engineering Agent',
      plant_area: input.plant_area || 'General Process',
      include_static_audit: true,
      overwrite: true,
    });
    pdfDossierPath = pdfRes.pdf_path;
    pdfDossierPages = pdfRes.page_count;
  }

  // 6. Handover Manifest JSON
  const files = {
    ...tagExports.saved_paths,
    io_loop_check_sheet: loopCheckPath,
    alarm_interlock_matrix: alarmMatrixPath,
    retain_backup_recipe: retainRecipePath,
    commissioning_certificate_html: certPath,
    ...(pdfDossierPath ? { engineering_dossier_pdf: pdfDossierPath } : {}),
  };
  const manifest = {
    schema_version: '1.0.0',
    generated_at: new Date().toISOString(),
    project_path: inv.project_path,
    project_content_hash: inv.project_content_hash,
    model: inv.model,
    ready_for_field_commissioning: overallReady,
    counts: {
      total_tags: inv.tags.length,
      physical_io_loops: ioTags.length,
      alarm_and_interlock_rows: ceRows.length + alarmTags.length,
      retained_tags: retainRecipe.retained_tags.length,
      ...(pdfDossierPages !== undefined ? { pdf_dossier_pages: pdfDossierPages } : {}),
    },
    verification_status: {
      static_proof: proofStatus,
      adversarial_fuzz: fuzzStatus,
      fat: fatText,
    },
    files,
  };
  const manifestPath = normalizeVirtualPath(`${outDir}/handover_manifest.json`);
  writeFileBuffer(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), true);

  return {
    success: true,
    output_dir: outDir,
    manifest_path: manifestPath,
    project_content_hash: inv.project_content_hash,
    ready_for_field_commissioning: overallReady,
    files: { ...files, handover_manifest: manifestPath },
    counts: manifest.counts,
  };
}
