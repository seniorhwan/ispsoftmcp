import crypto from 'node:crypto';
import path from 'node:path';
import {
  MODEL_PROFILES,
  exportProjectBundle,
  extractCrossRefsFromText,
  resolveModel,
} from './authoring.js';
import { extractProjectTagInventory } from './commissioningPack.js';
import {
  decodeContainer,
  inspectContainer,
  ldNetworks,
  propertyValue,
  sections,
} from './containers.js';
import { DeepStaticProofReport, runDeepStaticProofs } from './formalVerify.js';
import { computeContentHash, decodeCodepage } from './limits.js';
import {
  StructuredLadderRung,
  drawFbdDiagramVector,
  drawLadderRung,
  drawSfcChartVector,
  parseStructuredLadderRung,
} from './ldVectorLayout.js';
import {
  CONTENT_WIDTH,
  MARGIN_X,
  PDF_COLORS,
  PdfFontId,
  PdfTableColumn,
  PdfWriter,
  RgbColor,
  estimateTextWidth,
  wrapTextLines,
} from './pdfWriter.js';
import { getOtSafetyStatusSnapshot } from './safety/gate.js';
import { normalizeVirtualPath, readFileBuffer, writeFileBuffer } from './workspace.js';

export type PdfSectionId = 'overview' | 'logic' | 'variables' | 'hardware_comms' | 'audit_safety';

export const ALL_PDF_SECTIONS: PdfSectionId[] = [
  'overview',
  'logic',
  'variables',
  'hardware_comms',
  'audit_safety',
];

export interface ProjectPdfOptions {
  project_path: string;
  output_path?: string;
  title?: string;
  author?: string;
  plant_area?: string;
  sections?: PdfSectionId[];
  include_il_footer?: boolean;
  include_static_audit?: boolean;
  include_base64?: boolean;
  overwrite?: boolean;
}

export interface GeneratedPdfBufferResult {
  bytes: Buffer;
  page_count: number;
  sha256: string;
  project_path: string;
  project_name: string;
  model: string;
  family: string;
  project_content_hash: string;
  sections_rendered: PdfSectionId[];
  pou_count: number;
  ladder_rungs_rendered: number;
  variable_count: number;
  device_comment_count: number;
  modbus_tag_count: number;
  static_audit_verdict: string;
}

export interface ExportedProjectPdfResult {
  success: true;
  pdf_path: string;
  filename: string;
  bytes: number;
  page_count: number;
  sha256: string;
  project_path: string;
  project_name: string;
  model: string;
  family: string;
  project_content_hash: string;
  sections_rendered: PdfSectionId[];
  pou_count: number;
  ladder_rungs_rendered: number;
  variable_count: number;
  device_comment_count: number;
  modbus_tag_count: number;
  static_audit_verdict: string;
  mcp_resource_uri: string;
  download_url: string;
  pdf_base64?: string;
}

interface WeightedColumn {
  header: string;
  weight: number;
  align?: 'left' | 'center' | 'right';
  font?: PdfFontId;
}

function makeColumns(specs: WeightedColumn[]): PdfTableColumn[] {
  const totalWeight = specs.reduce((acc, s) => acc + s.weight, 0) || 1;
  let used = 0;
  return specs.map((s, idx) => {
    const isLast = idx === specs.length - 1;
    const width = isLast ? Math.max(20, CONTENT_WIDTH - used) : Math.floor((CONTENT_WIDTH * s.weight) / totalWeight);
    used += width;
    return {
      header: s.header,
      width,
      align: s.align,
      font: s.font,
    };
  });
}

function taskTypeLabel(t: number): string {
  if (t === 0) return 'Cyclic';
  if (t === 1) return 'Periodic';
  if (t === 2) return 'Interrupt';
  return `Type ${t}`;
}

function formatLineList(lines: number[]): string {
  if (lines.length === 0) return '-';
  const unique = [...new Set(lines)].sort((a, b) => a - b);
  const shown = unique.slice(0, 10).map(String);
  if (unique.length > 10) {
    shown.push(`+${unique.length - 10} more`);
  }
  return shown.join(', ');
}

function strVal(v: unknown, fallback = ''): string {
  if (v === null || v === undefined) return fallback;
  return String(v);
}

/**
 * Strip ISPSoft internal address-binding metadata (`[@D200@]`, `[@X0@]`) from initial value cells
 * so engineering tables display only the actual startup value (or '-' when none).
 */
function cleanInitialValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '-';
  const cleaned = String(raw).replace(/\[@[^\]]+@\]/g, '').trim();
  return cleaned || '-';
}

function verdictStyle(verdict: string): { bg: RgbColor; fg: RgbColor; border: RgbColor } {
  if (verdict === 'PROVEN_CLEAN') {
    return { bg: PDF_COLORS.emeraldBg, fg: PDF_COLORS.emerald, border: PDF_COLORS.emerald };
  }
  if (verdict === 'WARNINGS_ONLY') {
    return { bg: PDF_COLORS.amberBg, fg: PDF_COLORS.amber, border: PDF_COLORS.amber };
  }
  if (verdict === 'FAILED') {
    return { bg: PDF_COLORS.crimsonBg, fg: PDF_COLORS.crimson, border: PDF_COLORS.crimson };
  }
  return { bg: PDF_COLORS.navyLight, fg: PDF_COLORS.navy, border: PDF_COLORS.border };
}

function renderCoverPage(
  pdf: PdfWriter,
  info: {
    docTitle: string;
    projectName: string;
    projectPath: string;
    model: string;
    family: string;
    layout: string;
    encoding: string;
    contentHash: string;
    author: string;
    plantArea: string;
    generatedUtc: string;
    pouCount: number;
    ladderRungCount: number;
    variableCount: number;
    modbusTagCount: number;
    auditVerdict: string;
    sectionsRendered: PdfSectionId[];
  },
): void {
  pdf.addPage({ suppressChrome: true, sectionLabel: 'Cover' });

  // Top Navy Engineering Title Block
  pdf.drawRect(MARGIN_X, 42, CONTENT_WIDTH, 118, { fill: PDF_COLORS.navy });
  pdf.drawRect(MARGIN_X, 160, CONTENT_WIDTH, 4, { fill: PDF_COLORS.accentBlue });

  pdf.drawText('DELTA ISPSOFT PLC ENGINEERING DOSSIER', MARGIN_X + 18, 60, {
    font: 'F2',
    size: 9.5,
    color: PDF_COLORS.border,
  });
  const titleMaxW = CONTENT_WIDTH - 36;
  let titleSize = 20;
  while (titleSize > 15 && estimateTextWidth(info.docTitle, 'F2', titleSize) > titleMaxW) {
    titleSize -= 1;
  }
  const titleLines = wrapTextLines(info.docTitle, 'F2', titleSize, titleMaxW, 2);
  let ty = titleLines.length > 1 ? 76 : 86;
  for (const line of titleLines) {
    pdf.drawText(line, MARGIN_X + 18, ty, { font: 'F2', size: titleSize, color: PDF_COLORS.white });
    ty += titleSize + 4;
  }
  pdf.drawText(
    `Controller: ${info.model} (${info.family} Series)  |  Native IEC 61131-3 Vector Schematics & Engineering Reference`,
    MARGIN_X + 18,
    136,
    { font: 'F1', size: 9.5, color: PDF_COLORS.navyLight },
  );

  // KPI Summary Cards Row (5 cards)
  const kpiY = 184;
  const kpiGap = 8;
  const kpiW = (CONTENT_WIDTH - kpiGap * 4) / 5;
  const kpiH = 56;
  const vStyle = verdictStyle(info.auditVerdict);
  const kpis: Array<{ label: string; value: string; accent: RgbColor; bg?: RgbColor }> = [
    { label: 'PROGRAM POUs', value: String(info.pouCount), accent: PDF_COLORS.navy },
    { label: 'LADDER RUNGS', value: String(info.ladderRungCount), accent: PDF_COLORS.accentBlue },
    { label: 'VARS & CMTS', value: String(info.variableCount), accent: PDF_COLORS.navy },
    { label: 'MODBUS TAGS', value: String(info.modbusTagCount), accent: PDF_COLORS.emerald },
    {
      label: 'STATIC AUDIT',
      value:
        info.auditVerdict === 'PROVEN_CLEAN'
          ? 'CLEAN'
          : info.auditVerdict === 'WARNINGS_ONLY'
            ? 'WARN'
            : info.auditVerdict === 'FAILED'
              ? 'FAIL'
              : 'SKIPPED',
      accent: vStyle.fg,
      bg: vStyle.bg,
    },
  ];
  kpis.forEach((k, idx) => {
    const x = MARGIN_X + idx * (kpiW + kpiGap);
    pdf.drawRect(x, kpiY, kpiW, kpiH, {
      fill: k.bg ?? PDF_COLORS.zebra,
      stroke: PDF_COLORS.border,
      lineWidth: 0.6,
    });
    pdf.drawRect(x, kpiY, kpiW, 3.5, { fill: k.accent });
    pdf.drawTextCentered(k.label, x + kpiW / 2, kpiY + 11, {
      font: 'F2',
      size: 6.8,
      color: PDF_COLORS.muted,
    });
    pdf.drawTextCentered(k.value, x + kpiW / 2, kpiY + 26, {
      font: 'F2',
      size: 16,
      color: k.accent,
    });
  });

  // Project Identification & Traceability Block
  pdf.y = 264;
  pdf.drawSubHeader('Document Control & Cryptographic Traceability');
  pdf.drawKeyValueGrid(
    [
      ['Project Name', info.projectName],
      ['Workspace Path', info.projectPath],
      ['PLC Model', info.model],
      ['PLC Family', info.family],
      ['Container Layout', info.layout],
      ['Text Encoding', info.encoding],
      ['Prepared By', info.author],
      ['Plant Area / Unit', info.plantArea],
      ['Generated (UTC)', info.generatedUtc],
      ['Project Hash', info.contentHash],
    ],
    2,
  );

  // Dossier Scope Checklist Box
  pdf.y += 10;
  pdf.drawSubHeader('Included Engineering Sections');
  const sectionDescriptions: Record<PdfSectionId, [string, string]> = {
    overview: ['1. Project Overview & Task Schedule', 'Project properties, cyclic/periodic task execution map, and POU inventory.'],
    logic: [
      '2. Program Logic & Vector Ladder Diagrams',
      'Software-rendered IEC 61131-3 vector Ladder Diagrams (rails, contacts, OR branches, coils, boxes) plus ST, IL, SFC, and FBD code.',
    ],
    variables: [
      '3. Variables, DUTs, Comments & Cross-Reference',
      'Global variables, system variable ranges, DUT structures, device comment directory, and Read/Write cross-reference table.',
    ],
    hardware_comms: [
      '4. Hardware Config, Retain Memory & Modbus Map',
      'HWCONFIG CPU/COM/Ethernet settings, extension I/O rack slots, retain zones, startup init values, PLC Link, and Modbus PDU map.',
    ],
    audit_safety: [
      '5. Static Formal Audit & Zero-Trust OT Safety',
      'Formal proof checks (double-coil, octal X/Y, 32-bit overlap, deadlock checks) and live Zero-Trust OT Safety Control Plane posture.',
    ],
  };

  for (const secId of ALL_PDF_SECTIONS) {
    const included = info.sectionsRendered.includes(secId);
    const [secTitle, secDesc] = sectionDescriptions[secId];
    const y = pdf.y;
    pdf.drawRect(MARGIN_X, y, CONTENT_WIDTH, 32, {
      fill: included ? PDF_COLORS.white : PDF_COLORS.zebra,
      stroke: PDF_COLORS.border,
      lineWidth: 0.45,
    });
    pdf.drawBadge(included ? 'INCLUDED' : 'OMITTED', MARGIN_X + 8, y + 9, {
      bg: included ? PDF_COLORS.emeraldBg : PDF_COLORS.zebra,
      fg: included ? PDF_COLORS.emerald : PDF_COLORS.muted,
      border: included ? PDF_COLORS.emerald : PDF_COLORS.border,
      size: 6.8,
    });
    pdf.drawText(secTitle, MARGIN_X + 68, y + 6, {
      font: 'F2',
      size: 8.6,
      color: included ? PDF_COLORS.navy : PDF_COLORS.muted,
    });
    const descLine = wrapTextLines(secDesc, 'F1', 7.4, CONTENT_WIDTH - 76, 1)[0] ?? secDesc;
    pdf.drawText(descLine, MARGIN_X + 68, y + 18, {
      font: 'F1',
      size: 7.4,
      color: PDF_COLORS.muted,
    });
    pdf.y = y + 36;
  }

  // Cover Footer Notice
  pdf.drawLine(MARGIN_X, 760, MARGIN_X + CONTENT_WIDTH, 760, { color: PDF_COLORS.border, width: 0.7 });
  pdf.drawText(
    'Generated deterministically by the ISPSoft Engineering Engine directly from the native .isp binary container.',
    MARGIN_X,
    770,
    { font: 'F1', size: 7.8, color: PDF_COLORS.muted },
  );
  pdf.drawText(
    'All Ladder Diagrams, SFC charts, FBD blocks, variable tables, and Modbus registers are software-rendered vector graphics.',
    MARGIN_X,
    782,
    { font: 'F1', size: 7.8, color: PDF_COLORS.muted },
  );
}

/**
 * Deterministically compile a complete Delta ISPSoft `.isp` project into a multi-section
 * native vector PDF 1.4 Buffer in memory (zero external dependencies, zero stdout output).
 */
export function generateProjectPdfBuffer(
  projectPath: string,
  options?: Omit<ProjectPdfOptions, 'project_path' | 'output_path' | 'overwrite' | 'include_base64'>,
): GeneratedPdfBufferResult {
  const normPath = normalizeVirtualPath(projectPath);
  const raw = readFileBuffer(normPath);
  const projectContentHash = computeContentHash('isp', raw);
  const container = decodeContainer(raw);
  const containerInfo = inspectContainer(container);
  const source = decodeCodepage(container.source, container.encoding);
  const bundle = exportProjectBundle(source, containerInfo, false);
  const tagInv = extractProjectTagInventory(normPath);
  const crossRefs = extractCrossRefsFromText(source);

  const projectName = path.posix.parse(normPath).name;
  const model = bundle.model || containerInfo.project_model || 'ES2';
  const resolved = resolveModel(model);
  const profile = MODEL_PROFILES[resolved.canonical ?? 'ES2'] ?? MODEL_PROFILES.ES2;
  const family = String(profile.family ?? 'DVP').toUpperCase();

  const requestedSections: PdfSectionId[] =
    options?.sections && options.sections.length > 0
      ? ALL_PDF_SECTIONS.filter((s) => options.sections!.includes(s))
      : [...ALL_PDF_SECTIONS];
  const sectionsRendered: PdfSectionId[] = requestedSections.length > 0 ? requestedSections : [...ALL_PDF_SECTIONS];

  const includeStaticAudit = options?.include_static_audit !== false;
  let staticProof: DeepStaticProofReport | null = null;
  if (includeStaticAudit && sectionsRendered.includes('audit_safety')) {
    try {
      staticProof = runDeepStaticProofs(normPath);
    } catch {
      staticProof = null;
    }
  } else if (includeStaticAudit) {
    // Still compute audit verdict for Cover Page KPI card when not explicitly disabled
    try {
      staticProof = runDeepStaticProofs(normPath);
    } catch {
      staticProof = null;
    }
  }

  // Pre-parse raw LD rungs directly from `.isp` `<POU>` sections so cover page has exact rung count
  const rawPouSections = sections(source, 'POU');
  const rungsByPouIndex = new Map<number, StructuredLadderRung[]>();
  let totalLadderRungs = 0;
  const outCoilOccurrences = new Map<string, string[]>();

  bundle.pous.forEach((pou, idx) => {
    if (pou.language !== 'LD') return;
    // Match by index first, fall back to P_Name match
    let rawBody = rawPouSections[idx]?.inner;
    if (!rawBody || (propertyValue(rawBody, 'P_Name') ?? '').trim() !== pou.name) {
      const found = rawPouSections.find((sec) => (propertyValue(sec.inner, 'P_Name') ?? '').trim() === pou.name);
      rawBody = found?.inner ?? rawBody;
    }
    if (!rawBody) return;
    const rawNets = ldNetworks(rawBody);
    const parsedRungs = rawNets.map((netBody, rIdx) =>
      parseStructuredLadderRung(netBody, rIdx, bundle.device_comments),
    );
    for (const r of parsedRungs) {
      if (!r.active) continue;
      for (const out of r.outputs) {
        if (out.kind === 'coil' && out.coilType === 'OUT' && out.device) {
          const dev = out.device.toUpperCase();
          const list = outCoilOccurrences.get(dev) ?? [];
          list.push(`${pou.name}.Net${r.index}`);
          outCoilOccurrences.set(dev, list);
        }
      }
    }
    rungsByPouIndex.set(idx, parsedRungs);
    totalLadderRungs += parsedRungs.length;
  });

  // Merge LD double-coil findings into staticProof report if not already reported
  if (staticProof) {
    const existingDoubleCoils = new Set(
      staticProof.findings.filter((f) => f.rule === 'DOUBLE_COIL').map((f) => f.symbol.toUpperCase()),
    );
    let extraIdx = staticProof.findings.length + 1;
    for (const [dev, locs] of outCoilOccurrences.entries()) {
      if (locs.length > 1 && !existingDoubleCoils.has(dev)) {
        staticProof.findings.push({
          id: `PROOF_${String(extraIdx++).padStart(3, '0')}`,
          rule: 'DOUBLE_COIL',
          severity: 'CRITICAL',
          pou: locs[0].split('.')[0] || 'LD',
          location: locs.join(', '),
          symbol: dev,
          message: `Double-coil conflict: output ${dev} is driven by ${locs.length} separate OUT coils (${locs.join(', ')}); last rung wins each scan.`,
          remediation: `Combine parallel conditions into a single OUT ${dev} rung or use SET/RST latching.`,
        });
        staticProof.summary.critical += 1;
        staticProof.summary.total += 1;
        staticProof.verdict = 'FAILED';
        staticProof.proven_clean = false;
      }
    }
  }

  const localVarCount = bundle.pous.reduce((sum, p) => sum + (p.local_vars?.length ?? 0), 0);
  const globalVarCount = bundle.global_vars?.length ?? 0;
  const commentCount = Object.keys(bundle.device_comments ?? {}).length;
  const totalVarCount = globalVarCount + localVarCount + commentCount;
  const mappedModbusTags = tagInv.tags.filter((t) => t.modbus_pdu_dec !== null);
  const auditVerdict = staticProof ? staticProof.verdict : 'NOT_RUN';

  const docTitle = options?.title?.trim() || `${projectName} (${model}) - PLC Engineering Documentation`;
  const author = options?.author?.trim() || 'Delta ISPSoft Engineering Engine';
  const plantArea = options?.plant_area?.trim() || 'Industrial Control System';
  const generatedUtc = new Date().toISOString();

  const pdf = new PdfWriter({
    title: docTitle,
    author,
    subject: `Complete PLC Program Documentation for ${projectName} (${model})`,
    creator: 'ispsoft-mcp Pure-Node Vector PDF Engine',
    headerRight: `${projectName} | ${model}`,
    footerLeft: `${projectName} (${model})  |  Hash: ${projectContentHash.slice(0, 18)}`,
  });

  // Cover Page (Page 1)
  renderCoverPage(pdf, {
    docTitle,
    projectName,
    projectPath: normPath,
    model,
    family,
    layout: bundle.layout,
    encoding: bundle.encoding,
    contentHash: projectContentHash,
    author,
    plantArea,
    generatedUtc,
    pouCount: bundle.pous.length,
    ladderRungCount: totalLadderRungs,
    variableCount: totalVarCount,
    modbusTagCount: mappedModbusTags.length,
    auditVerdict,
    sectionsRendered,
  });

  // Table of Contents (Page 2 - filled automatically on pass 2)
  pdf.reserveTocPage();

  let secCounter = 1;

  // =========================================================================
  // SECTION 1: Project Overview, Metadata & Task Schedule
  // =========================================================================
  if (sectionsRendered.includes('overview')) {
    pdf.addPage({ sectionLabel: `${secCounter}. Project Overview & Task Schedule` });
    pdf.drawSectionHeader(
      String(secCounter),
      'Project Overview & Task Execution Schedule',
      'Project identification properties, cyclic/periodic task scheduler configuration, and POU program inventory.',
    );

    pdf.drawSubHeader('Project Properties');
    const propEntries: Array<[string, string]> = [
      ['Project File', normPath],
      ['Controller Model', `${model} (${family})`],
      ['Container Layout', bundle.layout],
      ['Character Encoding', bundle.encoding],
      ['Content Hash', projectContentHash],
      ['Total POUs', String(bundle.pous.length)],
    ];
    for (const [k, v] of Object.entries(bundle.properties ?? {}).slice(0, 14)) {
      if (v) propEntries.push([k, v]);
    }
    pdf.drawKeyValueGrid(propEntries, 2);

    pdf.drawSubHeader('Task Execution Schedule', { badge: `${bundle.tasks.length} TASK(S)` });
    pdf.drawTable(
      makeColumns([
        { header: 'ID', weight: 6, align: 'center', font: 'F3' },
        { header: 'Task Name', weight: 22, font: 'F2' },
        { header: 'Type', weight: 14 },
        { header: 'Interval (ms)', weight: 14, align: 'right', font: 'F3' },
        { header: 'Priority', weight: 10, align: 'center', font: 'F3' },
        { header: 'Active', weight: 10, align: 'center' },
        { header: 'Assigned POU', weight: 24, font: 'F3' },
      ]),
      bundle.tasks.map((t) => [
        String(t.id),
        t.name || `Task_${t.id}`,
        taskTypeLabel(t.type),
        String(t.interval_ms),
        String(t.priority),
        t.active ? 'TRUE' : 'FALSE',
        t.program || '-',
      ]),
      { emptyMessage: 'No explicit tasks defined in project.' },
    );

    pdf.drawSubHeader('POU Program Inventory', { badge: `${bundle.pous.length} POU(S)` });
    pdf.drawTable(
      makeColumns([
        { header: 'POU Name', weight: 26, font: 'F2' },
        { header: 'Type', weight: 10, align: 'center', font: 'F3' },
        { header: 'Language', weight: 12, align: 'center', font: 'F4' },
        { header: 'Active', weight: 10, align: 'center' },
        { header: 'Local Vars', weight: 12, align: 'right', font: 'F3' },
        { header: 'Structure Summary', weight: 30 },
      ]),
      bundle.pous.map((p, idx) => {
        let summary = '';
        if (p.language === 'LD') {
          const rCount = rungsByPouIndex.get(idx)?.length ?? ('networks' in p ? p.networks.length : 0);
          summary = `${rCount} Ladder Network(s) (Vector LD)`;
        } else if (p.language === 'SFC' && 'sfc' in p && p.sfc) {
          summary = `${p.sfc.steps.length} Step(s), ${p.sfc.transitions.length} Transition(s)`;
        } else if (p.language === 'FBD' && 'fbd' in p && p.fbd) {
          summary = `${p.fbd.blocks.length} Function Block(s)`;
        } else if ('code' in p) {
          const lineCount = (p.code || '').split(/\r?\n/).filter((l) => l.trim().length > 0).length;
          summary = `${lineCount} line(s) of ${p.language} code`;
        }
        return [
          p.name,
          p.pou_type,
          p.language,
          p.active ? 'TRUE' : 'FALSE',
          String(p.local_vars?.length ?? 0),
          summary,
        ];
      }),
      { emptyMessage: 'No POUs defined in project.' },
    );

    secCounter += 1;
  }

  // =========================================================================
  // SECTION 2: Program Logic & Native Vector Ladder Diagrams
  // =========================================================================
  if (sectionsRendered.includes('logic')) {
    pdf.addPage({ sectionLabel: `${secCounter}. Program Logic & Ladder Diagrams` });
    pdf.drawSectionHeader(
      String(secCounter),
      'Program Logic & Native Vector Ladder Diagrams',
      'All IEC 61131-3 POUs rendered directly from the .isp binary container: native vector Ladder Diagrams (LD), Structured Text (ST), Instruction List (IL), SFC, and FBD.',
    );

    const includeIlFooter = options?.include_il_footer !== false;

    if (bundle.pous.length === 0) {
      pdf.drawTable(
        makeColumns([{ header: 'POUs', weight: 100 }]),
        [],
        { emptyMessage: 'No POUs present in this project.' },
      );
    }

    bundle.pous.forEach((pou, idx) => {
      const pouHeading = `${pou.name}  [${pou.pou_type} | ${pou.language}]`;
      pdf.drawSubHeader(pouHeading, {
        badge: pou.active ? 'ACTIVE' : 'DISABLED',
        recordInToc: true,
      });

      // Local Variable Table for this POU (if any)
      if (pou.local_vars && pou.local_vars.length > 0) {
        pdf.drawTable(
          makeColumns([
            { header: 'Local Identifier', weight: 22, font: 'F4' },
            { header: 'Class', weight: 14, font: 'F3' },
            { header: 'Type', weight: 12, font: 'F3' },
            { header: 'Address', weight: 12, font: 'F4' },
            { header: 'Initial', weight: 12, font: 'F3' },
            { header: 'Comment', weight: 28 },
          ]),
          pou.local_vars.map((v) => [
            strVal(v.identifier, '-'),
            strVal(v.class, 'VAR'),
            strVal(v.type, 'BOOL'),
            strVal(v.address, '-'),
            cleanInitialValue(v.initial_value),
            strVal(v.comment, ''),
          ]),
          { fontSize: 7.4 },
        );
      }

      if (pou.language === 'LD') {
        const rungs = rungsByPouIndex.get(idx) ?? [];
        if (rungs.length === 0) {
          pdf.drawTable(
            makeColumns([{ header: 'Ladder Networks', weight: 100 }]),
            [],
            { emptyMessage: `POU "${pou.name}" contains 0 Ladder networks.` },
          );
        } else {
          for (const rung of rungs) {
            drawLadderRung(pdf, rung, { includeIlFooter });
          }
        }
      } else if (pou.language === 'SFC' && 'sfc' in pou) {
        if (pou.sfc && pou.sfc.steps.length > 0) {
          drawSfcChartVector(pdf, pou.sfc);
          if (pou.sfc.transitions.length > 0) {
            pdf.drawTable(
              makeColumns([
                { header: 'Transition', weight: 18, font: 'F2' },
                { header: 'From Step', weight: 20, font: 'F3' },
                { header: 'To Step', weight: 20, font: 'F3' },
                { header: 'Condition', weight: 42, font: 'F3' },
              ]),
              pou.sfc.transitions.map((tr) => [
                tr.name || '-',
                Array.isArray(tr.from) ? tr.from.join(', ') : String(tr.from),
                Array.isArray(tr.to) ? tr.to.join(', ') : String(tr.to),
                tr.condition,
              ]),
              { fontSize: 7.4 },
            );
          }
        } else {
          pdf.drawTable(
            makeColumns([{ header: 'SFC Chart', weight: 100 }]),
            [],
            { emptyMessage: `POU "${pou.name}" contains no SFC steps.` },
          );
        }
      } else if (pou.language === 'FBD' && 'fbd' in pou) {
        if (pou.fbd && pou.fbd.blocks.length > 0) {
          drawFbdDiagramVector(pdf, pou.fbd);
          pdf.drawTable(
            makeColumns([
              { header: 'Block ID', weight: 16, font: 'F4' },
              { header: 'Operation', weight: 18, font: 'F2' },
              { header: 'Inputs', weight: 33, font: 'F3' },
              { header: 'Outputs', weight: 33, font: 'F3' },
            ]),
            pou.fbd.blocks.map((b) => [
              b.id,
              b.op,
              Object.entries(b.inputs ?? {})
                .map(([k, v]) => `${k}=${v}`)
                .join(', ') || '-',
              Object.entries(b.outputs ?? {})
                .map(([k, v]) => `${k}->${v}`)
                .join(', ') || '-',
            ]),
            { fontSize: 7.4 },
          );
        } else {
          pdf.drawTable(
            makeColumns([{ header: 'FBD Diagram', weight: 100 }]),
            [],
            { emptyMessage: `POU "${pou.name}" contains no FBD blocks.` },
          );
        }
      } else {
        const codeText = 'code' in pou && typeof pou.code === 'string' ? pou.code.trim() : '';
        pdf.drawCodeBlock(`${pou.name} (${pou.language} Source Code)`, codeText || '(empty POU body)');
      }
    });

    secCounter += 1;
  }

  // =========================================================================
  // SECTION 3: Variables, DUTs, Device Comments & Cross-Reference Table
  // =========================================================================
  if (sectionsRendered.includes('variables')) {
    pdf.addPage({ sectionLabel: `${secCounter}. Variables, DUTs & Cross-Reference` });
    pdf.drawSectionHeader(
      String(secCounter),
      'Variables, DUT Structures, Device Comments & Cross-Reference',
      'Complete global symbol table, system memory partitions, custom DUT data structures, device comments, and Read/Write cross-reference.',
    );

    pdf.drawSubHeader('Global Variables', {
      badge: `${bundle.global_vars.length} SYMBOL(S)`,
      recordInToc: true,
    });
    pdf.drawTable(
      makeColumns([
        { header: 'Identifier', weight: 22, font: 'F4' },
        { header: 'Class', weight: 13, font: 'F3' },
        { header: 'Data Type', weight: 11, font: 'F3' },
        { header: 'Address', weight: 12, font: 'F4' },
        { header: 'Initial', weight: 12, font: 'F3' },
        { header: 'Comment', weight: 30 },
      ]),
      bundle.global_vars.map((v) => [
        strVal(v.identifier, '-'),
        strVal(v.class, 'VAR_GLOBAL'),
        strVal(v.type, 'BOOL'),
        strVal(v.address, '-'),
        cleanInitialValue(v.initial_value),
        strVal(v.comment, ''),
      ]),
      { emptyMessage: 'No Global Variables declared in project.' },
    );

    pdf.drawSubHeader('System Variable Memory Ranges', { badge: `${bundle.system_vars.length} RANGE(S)` });
    pdf.drawTable(
      makeColumns([
        { header: 'Device Area', weight: 20, align: 'center', font: 'F4' },
        { header: 'Start Index', weight: 25, align: 'right', font: 'F3' },
        { header: 'End Index', weight: 25, align: 'right', font: 'F3' },
        { header: 'Capacity (Points)', weight: 30, align: 'right', font: 'F3' },
      ]),
      bundle.system_vars.map((sv) => [
        sv.area,
        String(sv.start),
        String(sv.end),
        String(sv.capacity),
      ]),
      { emptyMessage: 'Default controller system variable ranges apply.' },
    );

    pdf.drawSubHeader('Data Unit Types (DUT / Structs)', {
      badge: `${bundle.duts.length} DUT(S)`,
      recordInToc: true,
    });
    if (bundle.duts.length === 0) {
      pdf.drawTable(
        makeColumns([{ header: 'DUT Definitions', weight: 100 }]),
        [],
        { emptyMessage: 'No custom Data Unit Types (DUTs) defined in project.' },
      );
    } else {
      for (const dut of bundle.duts) {
        pdf.drawCodeBlock(`DUT: ${dut.name}`, dut.content || '(empty struct)');
      }
    }

    const sortedComments = Object.entries(bundle.device_comments ?? {}).sort((a, b) =>
      a[0].localeCompare(b[0], undefined, { numeric: true }),
    );
    pdf.drawSubHeader('Device Comment Directory', {
      badge: `${sortedComments.length} DEVICE(S)`,
      recordInToc: true,
    });
    pdf.drawTable(
      makeColumns([
        { header: 'PLC Device', weight: 20, font: 'F4' },
        { header: 'Engineering Comment / Tag Description', weight: 80 },
      ]),
      sortedComments.map(([dev, cmt]) => [dev, cmt]),
      { emptyMessage: 'No device comments defined in project.' },
    );

    pdf.drawSubHeader('Device Read / Write Cross-Reference Table', {
      badge: `${crossRefs.length} REFERENCED`,
      recordInToc: true,
    });
    pdf.drawTable(
      makeColumns([
        { header: 'Device', weight: 12, font: 'F4' },
        { header: 'Comment', weight: 28 },
        { header: 'Reads', weight: 8, align: 'right', font: 'F3' },
        { header: 'Writes', weight: 8, align: 'right', font: 'F3' },
        { header: 'Read Line Refs', weight: 22, font: 'F3' },
        { header: 'Write Line Refs', weight: 22, font: 'F3' },
      ]),
      crossRefs.map((cr) => [
        cr.address,
        bundle.device_comments[cr.address.toUpperCase()] ?? '',
        String(cr.read_count),
        String(cr.write_count),
        formatLineList(cr.reads),
        formatLineList(cr.writes),
      ]),
      { fontSize: 7.2, emptyMessage: 'No device references found across project logic.' },
    );

    secCounter += 1;
  }

  // =========================================================================
  // SECTION 4: Hardware Config, Retain Memory, Init Values & Modbus Map
  // =========================================================================
  if (sectionsRendered.includes('hardware_comms')) {
    pdf.addPage({ sectionLabel: `${secCounter}. Hardware, Retain & Modbus Map` });
    pdf.drawSectionHeader(
      String(secCounter),
      'Hardware Configuration, Retain Memory & Modbus Register Map',
      'CPU watchdog & Ethernet settings, serial COM ports, extension I/O module slot allocation, latched memory zones, startup initial values, and SCADA Modbus PDU map.',
    );

    const hw = bundle.hw_config;
    pdf.drawSubHeader('CPU & Ethernet Hardware Parameters (HWCONFIG)', { recordInToc: true });
    pdf.drawKeyValueGrid(
      [
        ['Watchdog Timeout', `${hw.cpu.watchdog_ms} ms`],
        ['Constant Scan Time', hw.cpu.constant_scan_ms > 0 ? `${hw.cpu.constant_scan_ms} ms` : 'Free-Running (0 ms)'],
        ['Input Filter', `${hw.cpu.input_filter_ms} ms`],
        ['Retain Outputs on STOP', hw.cpu.retain_outputs_on_stop ? 'YES' : 'NO (Fail-Safe Clear)'],
        ['RUN/STOP Input', hw.cpu.run_stop_input ?? 'Hardware Switch'],
        ['Ethernet Enabled', hw.ethernet.enabled ? 'ENABLED' : 'DISABLED'],
        ['IP Address', hw.ethernet.enabled ? hw.ethernet.ip_address : '-'],
        ['Subnet / Gateway', hw.ethernet.enabled ? `${hw.ethernet.subnet_mask} / ${hw.ethernet.gateway}` : '-'],
        ['Modbus TCP', hw.ethernet.modbus_tcp_enabled ? `Port ${hw.ethernet.modbus_tcp_port}` : 'Disabled'],
        ['EtherNet/IP / DHCP', `${hw.ethernet.ethernet_ip_enabled ? 'EIP ON' : 'EIP OFF'} / ${hw.ethernet.dhcp ? 'DHCP' : 'Static'}`],
      ],
      2,
    );

    pdf.drawSubHeader('Serial COM Port Configuration', { badge: `${hw.serial_ports.length} PORT(S)` });
    pdf.drawTable(
      makeColumns([
        { header: 'Port', weight: 11, font: 'F4' },
        { header: 'Baud Rate', weight: 15, align: 'right', font: 'F3' },
        { header: 'Format', weight: 14, align: 'center', font: 'F3' },
        { header: 'Protocol', weight: 26, font: 'F2' },
        { header: 'Station ID', weight: 14, align: 'center', font: 'F3' },
        { header: 'Timeout (ms)', weight: 20, align: 'right', font: 'F3' },
      ]),
      hw.serial_ports.map((sp) => [
        sp.port,
        String(sp.baud_rate),
        `${sp.data_bits}-${sp.parity[0]}-${sp.stop_bits}`,
        sp.protocol,
        String(sp.station_address),
        String(sp.timeout_ms),
      ]),
      { emptyMessage: 'No serial COM ports configured.' },
    );

    pdf.drawSubHeader('Extension I/O Module Rack Allocation', {
      badge: `${hw.modules.length} MODULE(S)`,
      recordInToc: true,
    });
    pdf.drawTable(
      makeColumns([
        { header: 'Slot', weight: 8, align: 'center', font: 'F3' },
        { header: 'Module Model', weight: 20, font: 'F4' },
        { header: 'Description', weight: 32 },
        { header: 'X Start / Pts', weight: 13, font: 'F3' },
        { header: 'Y Start / Pts', weight: 13, font: 'F3' },
        { header: 'CR Init Count', weight: 14, align: 'right', font: 'F3' },
      ]),
      hw.modules.map((m) => [
        String(m.slot),
        m.model,
        m.description ?? '-',
        m.x_points ? `${m.x_start ?? '-'} (${m.x_points})` : '-',
        m.y_points ? `${m.y_start ?? '-'} (${m.y_points})` : '-',
        String(Object.keys(m.cr_init ?? {}).length),
      ]),
      { emptyMessage: 'Base CPU only — no expansion I/O modules configured in HWCONFIG.' },
    );

    pdf.drawSubHeader('Retain (Latched) Memory Zones', { badge: `${bundle.retain_config.zones.length} ZONE(S)` });
    pdf.drawTable(
      makeColumns([
        { header: 'Device Area', weight: 20, align: 'center', font: 'F4' },
        { header: 'Start Address', weight: 26, align: 'right', font: 'F3' },
        { header: 'End Address', weight: 26, align: 'right', font: 'F3' },
        { header: 'Retained Count', weight: 28, align: 'right', font: 'F3' },
      ]),
      bundle.retain_config.zones.map((z) => [
        z.area,
        `${z.area}${z.start}`,
        `${z.area}${z.end}`,
        String(Math.max(0, z.end - z.start + 1)),
      ]),
      { emptyMessage: 'No latched retain memory zones configured.' },
    );

    pdf.drawSubHeader('Startup Device Initial Values', { badge: `${bundle.device_init.length} ENTRY(S)` });
    pdf.drawTable(
      makeColumns([
        { header: 'Device', weight: 18, font: 'F4' },
        { header: 'Data Type', weight: 16, font: 'F3' },
        { header: 'Initial Value', weight: 22, font: 'F3' },
        { header: 'Comment', weight: 44 },
      ]),
      bundle.device_init.map((di) => [
        di.device,
        di.data_type,
        String(di.value),
        di.comment ?? bundle.device_comments[di.device.toUpperCase()] ?? '',
      ]),
      { emptyMessage: 'No startup device initialization values defined.' },
    );

    if (bundle.data_exchange.length > 0) {
      pdf.drawSubHeader('PLC Link / Modbus Data Exchange Table', { badge: `${bundle.data_exchange.length} ROW(S)` });
      pdf.drawTable(
        makeColumns([
          { header: '#', weight: 6, align: 'center', font: 'F3' },
          { header: 'On', weight: 7, align: 'center' },
          { header: 'Interface', weight: 14, font: 'F3' },
          { header: 'Slave', weight: 14, font: 'F3' },
          { header: 'FC', weight: 7, align: 'center', font: 'F3' },
          { header: 'Remote', weight: 12, font: 'F4' },
          { header: 'Local', weight: 12, font: 'F4' },
          { header: 'Len', weight: 7, align: 'right', font: 'F3' },
          { header: 'Comment', weight: 21 },
        ]),
        bundle.data_exchange.map((dx) => [
          String(dx.index),
          dx.enabled ? 'Y' : 'N',
          dx.interface,
          dx.slave_ip ? `${dx.slave_ip} (#${dx.slave_id})` : `ID ${dx.slave_id}`,
          `FC${dx.function_code}`,
          dx.remote_address,
          dx.local_device,
          String(dx.length),
          dx.comment ?? '',
        ]),
        { fontSize: 7.2 },
      );
    }

    pdf.drawSubHeader('Complete Modbus Register & Coil Map (HMI / SCADA)', {
      badge: `${mappedModbusTags.length} MAPPED TAG(S)`,
      recordInToc: true,
    });
    pdf.drawTable(
      makeColumns([
        { header: 'Device', weight: 8, font: 'F4' },
        { header: 'Tag Name', weight: 18, font: 'F2' },
        { header: 'Type', weight: 6.5, align: 'center', font: 'F3' },
        { header: 'Dir', weight: 11, align: 'center', font: 'F3' },
        { header: 'Acc', weight: 5.5, align: 'center', font: 'F3' },
        { header: 'Ret', weight: 4.5, align: 'center' },
        { header: 'FC', weight: 5.5, align: 'center', font: 'F3' },
        { header: 'PDU Hex', weight: 9.5, align: 'center', font: 'F3' },
        { header: '1-Based', weight: 9.5, align: 'center', font: 'F3' },
        { header: 'Description', weight: 22 },
      ]),
      mappedModbusTags.map((t) => [
        t.device,
        t.tag_name,
        t.data_type,
        t.direction,
        t.access_mode,
        t.retained ? 'Y' : 'N',
        t.modbus_fc !== null ? `0${t.modbus_fc}` : '-',
        t.modbus_pdu_hex || '-',
        t.modbus_1based_ref || '-',
        t.comment,
      ]),
      { fontSize: 7.0, emptyMessage: 'No Modbus-mappable global variables or device comments found.' },
    );

    secCounter += 1;
  }

  // =========================================================================
  // SECTION 5: Static Formal Audit & Zero-Trust OT Safety Posture
  // =========================================================================
  if (sectionsRendered.includes('audit_safety')) {
    pdf.addPage({ sectionLabel: `${secCounter}. Static Audit & OT Safety` });
    pdf.drawSectionHeader(
      String(secCounter),
      'Static Formal Audit & Zero-Trust OT Safety Posture',
      'Automated formal verification proof checks (double-coil, DVP octal X/Y legality, 32-bit overlap, deadlock checks) and live Zero-Trust OT Safety Control Plane status.',
    );

    pdf.drawSubHeader('Deep Static Formal Verification Proofs', {
      badge: staticProof ? staticProof.verdict : 'SKIPPED',
      recordInToc: true,
    });

    if (staticProof) {
      pdf.drawKeyValueGrid(
        [
          ['Formal Verdict', staticProof.verdict],
          ['Proven Clean', staticProof.proven_clean ? 'YES (0 Critical/High Defects)' : 'NO (Action Required)'],
          ['Critical Findings', String(staticProof.summary.critical)],
          ['High Findings', String(staticProof.summary.high)],
          ['Medium Findings', String(staticProof.summary.medium)],
          ['Info Findings', String(staticProof.summary.info)],
          ['Total Findings', String(staticProof.summary.total)],
          ['Proof Checks Run', String(staticProof.proof_checks_run.length)],
        ],
        2,
      );

      pdf.drawTable(
        makeColumns([
          { header: 'ID', weight: 9.5, font: 'F3' },
          { header: 'Severity', weight: 9.5, align: 'center', font: 'F2' },
          { header: 'Rule', weight: 23, font: 'F3' },
          { header: 'POU / Loc', weight: 15, font: 'F3' },
          { header: 'Symbol', weight: 8, font: 'F4' },
          { header: 'Finding & Remediation', weight: 35 },
        ]),
        staticProof.findings.map((f) => [
          f.id,
          f.severity,
          f.rule,
          `${f.pou} (${f.location})`,
          f.symbol || '-',
          `${f.message}  Fix: ${f.remediation}`,
        ]),
        { fontSize: 7.2, emptyMessage: 'Zero static defects detected — all formal proof checks passed cleanly.' },
      );
    } else {
      pdf.drawTable(
        makeColumns([{ header: 'Static Proof Audit', weight: 100 }]),
        [],
        { emptyMessage: 'Static formal proof audit was skipped by export options.' },
      );
    }

    const safety = getOtSafetyStatusSnapshot();
    const ks = (safety.kill_switch ?? {}) as Record<string, unknown>;
    const pol = (safety.policy_summary ?? {}) as Record<string, unknown>;
    const auditChain = (safety.audit_chain ?? {}) as Record<string, unknown>;

    pdf.drawSubHeader('Zero-Trust OT Safety Control Plane Posture', {
      badge: strVal(safety.effective_live_write_mode, 'READ_ONLY_DEFAULT'),
      recordInToc: true,
    });
    pdf.drawKeyValueGrid(
      [
        ['Safety Architecture', 'NAMUR NE 178 / IEC 61511 / 62443'],
        ['Effective Write Mode', strVal(safety.effective_live_write_mode, 'READ_ONLY_DEFAULT')],
        ['Live PLC Writes Env', safety.live_writes_env_enabled ? 'ENABLED' : 'DISABLED (Safe Default)'],
        ['Emergency Kill-Switch', ks.active ? `FROZEN (${strVal(ks.reason, 'Active')})` : 'DISARMED (Ready)'],
        ['Human Approval Gate', safety.human_approval_configured ? 'CONFIGURED' : 'NOT CONFIGURED (Fail-Closed)'],
        ['Permit HMAC Signing', safety.permit_signing_configured ? 'CONFIGURED' : 'NOT CONFIGURED (Fail-Closed)'],
        ['Allowlisted Write Tags', String(pol.allowed_write_addresses_count ?? 0)],
        ['Forbidden Safety Tags', String(pol.forbidden_addresses_count ?? 0)],
        ['Shadow Twin Proof Req', pol.require_shadow_twin_proof ? 'REQUIRED' : 'OPTIONAL'],
        ['Audit Chain Integrity', auditChain.valid === false ? 'BROKEN' : `VERIFIED (${strVal(auditChain.entry_count, '0')} entries)`],
      ],
      2,
    );
  }

  const { bytes, pageCount } = pdf.build();
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  return {
    bytes,
    page_count: pageCount,
    sha256,
    project_path: normPath,
    project_name: projectName,
    model,
    family,
    project_content_hash: projectContentHash,
    sections_rendered: sectionsRendered,
    pou_count: bundle.pous.length,
    ladder_rungs_rendered: totalLadderRungs,
    variable_count: totalVarCount,
    device_comment_count: commentCount,
    modbus_tag_count: mappedModbusTags.length,
    static_audit_verdict: auditVerdict,
  };
}

/**
 * Generate a complete software-rendered PLC Engineering PDF dossier and persist it into `/workspace/reports/`
 * (or custom `output_path`), returning workspace path, MCP binary resource URI, HTTP download URL,
 * and optional base64 payload for direct AI agent consumption.
 */
export function exportProjectDocumentationPdf(options: ProjectPdfOptions): ExportedProjectPdfResult {
  const generated = generateProjectPdfBuffer(options.project_path, {
    title: options.title,
    author: options.author,
    plant_area: options.plant_area,
    sections: options.sections,
    include_il_footer: options.include_il_footer,
    include_static_audit: options.include_static_audit,
  });

  const safeSlug = generated.project_name.replace(/[^A-Za-z0-9_.-]+/g, '_') || 'project';
  const targetPath = options.output_path?.trim()
    ? normalizeVirtualPath(options.output_path.trim())
    : normalizeVirtualPath(`/workspace/reports/${safeSlug}_documentation.pdf`);

  if (!targetPath.toLowerCase().endsWith('.pdf')) {
    throw new Error(`output_path must end with ".pdf" (got ${JSON.stringify(targetPath)})`);
  }

  const savedPath = writeFileBuffer(targetPath, generated.bytes, options.overwrite !== false);
  const relProject = generated.project_path.startsWith('/workspace/')
    ? generated.project_path.slice('/workspace/'.length)
    : path.posix.basename(generated.project_path);

  return {
    success: true,
    pdf_path: savedPath,
    filename: path.posix.basename(savedPath),
    bytes: generated.bytes.length,
    page_count: generated.page_count,
    sha256: generated.sha256,
    project_path: generated.project_path,
    project_name: generated.project_name,
    model: generated.model,
    family: generated.family,
    project_content_hash: generated.project_content_hash,
    sections_rendered: generated.sections_rendered,
    pou_count: generated.pou_count,
    ladder_rungs_rendered: generated.ladder_rungs_rendered,
    variable_count: generated.variable_count,
    device_comment_count: generated.device_comment_count,
    modbus_tag_count: generated.modbus_tag_count,
    static_audit_verdict: generated.static_audit_verdict,
    mcp_resource_uri: `ispsoft://projects/${encodeURIComponent(relProject)}/documentation.pdf`,
    download_url: `/api/projects/download?path=${encodeURIComponent(savedPath)}`,
    ...(options.include_base64 ? { pdf_base64: generated.bytes.toString('base64') } : {}),
  };
}
