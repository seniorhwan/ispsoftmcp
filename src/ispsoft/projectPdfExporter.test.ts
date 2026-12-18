import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { buildRungAstFromIl } from './ldVectorLayout.js';
import { handleSingleRpc } from './mcpServer.js';
import { PdfWriter } from './pdfWriter.js';
import {
  exportProjectDocumentationPdf,
  generateProjectPdfBuffer,
} from './projectPdfExporter.js';
import { executeMcpTool } from './tools.js';
import { readFileBuffer } from './workspace.js';

// Isolate workspace writes so tests never mutate repo /workspace
const TEMP_WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-pdf-test-'));
process.env.ISPSOFT_WORK_DIR = TEMP_WORK_DIR;
test.after(() => {
  fs.rmSync(TEMP_WORK_DIR, { recursive: true, force: true });
});

/**
 * Inspect a PDF 1.4 binary buffer: validate header, EOF, xref table byte offsets,
 * and decompress every FlateDecode page content stream so tests can verify exact
 * rendered text and vector drawing operators.
 */
function inspectPdfBinary(bytes: Buffer): {
  header: string;
  pageCount: number;
  xrefEntries: number;
  decompressedStreams: string[];
  allStreamText: string;
} {
  const latin = bytes.toString('latin1');
  assert.ok(latin.startsWith('%PDF-1.4\n'), 'PDF must start with %PDF-1.4 header');
  assert.ok(latin.trimEnd().endsWith('%%EOF'), 'PDF must end with %%EOF');

  // Verify startxref and exact byte offsets of every object in the xref table
  const startxrefMatch = /startxref\n(\d+)\n%%EOF/.exec(latin);
  assert.ok(startxrefMatch, 'PDF must contain startxref offset');
  const xrefOffset = Number(startxrefMatch[1]);
  assert.equal(latin.slice(xrefOffset, xrefOffset + 4), 'xref', 'startxref must point exactly to xref keyword');

  const xrefSection = latin.slice(xrefOffset);
  const entryLines = [...xrefSection.matchAll(/^(\d{10}) (\d{5}) ([nf]) $/gm)];
  assert.ok(entryLines.length >= 9, `Expected >= 9 xref entries, got ${entryLines.length}`);
  for (let i = 1; i < entryLines.length; i++) {
    const objOffset = Number(entryLines[i][1]);
    const expectedPrefix = `${i} 0 obj\n`;
    assert.equal(
      latin.slice(objOffset, objOffset + expectedPrefix.length),
      expectedPrefix,
      `xref entry #${i} at offset ${objOffset} must point to "${expectedPrefix.trim()}"`,
    );
  }

  // Decompress every FlateDecode stream
  const decompressedStreams: string[] = [];
  let cursor = 0;
  const streamToken = Buffer.from('stream\n', 'ascii');
  const endToken = Buffer.from('\nendstream', 'ascii');
  while (cursor < bytes.length) {
    const startIdx = bytes.indexOf(streamToken, cursor);
    if (startIdx === -1) break;
    const dataStart = startIdx + streamToken.length;
    const endIdx = bytes.indexOf(endToken, dataStart);
    assert.ok(endIdx > dataStart, 'Every stream must have a matching endstream');
    const compressed = bytes.subarray(dataStart, endIdx);
    const inflated = zlib.inflateSync(compressed).toString('latin1');
    decompressedStreams.push(inflated);
    cursor = endIdx + endToken.length;
  }

  const countMatch = /\/Type \/Pages \/Kids \[[^\]]+\] \/Count (\d+)/.exec(latin);
  assert.ok(countMatch, 'PDF /Pages dictionary must declare /Count');

  return {
    header: latin.slice(0, 8),
    pageCount: Number(countMatch[1]),
    xrefEntries: entryLines.length,
    decompressedStreams,
    allStreamText: decompressedStreams.join('\n'),
  };
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttpReady(baseUrl: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health`);
}

test('Pure PdfWriter and Ladder AST builder handle OR branches, contacts, coils, boxes, and exact xref offsets', () => {
  // 1. Ladder AST check: seal-in parallel OR branch + NC stop + coil
  const astSealIn = buildRungAstFromIl(
    [
      ['LD', ['X0']],
      ['OR', ['Y0']],
      ['ANI', ['X1']],
      ['OUT', ['Y0']],
    ],
    { X0: 'Start PB', X1: 'Stop PB', Y0: 'Pump Motor' },
  );
  assert.ok(astSealIn.conditionTree);
  assert.equal(astSealIn.conditionTree.kind, 'series');
  assert.equal(astSealIn.conditionTree.items.length, 2);
  assert.equal(astSealIn.conditionTree.items[0].kind, 'parallel');
  assert.equal(astSealIn.conditionTree.items[1].kind, 'contact');
  assert.equal(astSealIn.conditionTree.items[1].contactType, 'NC');
  assert.equal(astSealIn.outputs.length, 1);
  assert.equal(astSealIn.outputs[0].kind, 'coil');
  assert.equal(astSealIn.outputs[0].device, 'Y0');

  // 2. Ladder AST check: compare contact + edge contact + timer box + SET coil
  const astCmp = buildRungAstFromIl(
    [
      ['LD>=', ['D200', 'K100']],
      ['ANDP', ['X2']],
      ['TMR', ['T0', 'K50']],
      ['SET', ['M10']],
    ],
    { D200: 'Tank Pressure', X2: 'Ack Pulse', M10: 'High Pressure Latch' },
  );
  assert.equal(astCmp.conditionTree?.kind, 'series');
  assert.equal(astCmp.outputs.length, 2);
  assert.equal(astCmp.outputs[0].kind, 'box');
  assert.equal(astCmp.outputs[0].op, 'TMR');
  assert.equal(astCmp.outputs[1].kind, 'coil');
  assert.equal(astCmp.outputs[1].coilType, 'SET');

  // 3. PdfWriter two-pass TOC + vector primitives + exact xref
  const pdf = new PdfWriter({ title: 'Unit Test PDF', author: 'Test Harness' });
  pdf.addPage({ suppressChrome: true });
  pdf.drawText('Cover Title', 40, 60, { font: 'F2', size: 16 });
  pdf.reserveTocPage();
  pdf.addPage({ sectionLabel: '1. Overview' });
  pdf.drawSectionHeader('1', 'Overview', 'Subtitle text');
  pdf.drawBezier(100, 200, 95, 205, 95, 215, 100, 220);
  const { bytes, pageCount } = pdf.build();
  assert.equal(pageCount, 3);
  const inspected = inspectPdfBinary(bytes);
  assert.equal(inspected.pageCount, 3);
  assert.ok(inspected.decompressedStreams[1].includes('Table of Contents'));
  assert.ok(inspected.decompressedStreams[1].includes('1. Overview'));
  assert.ok(inspected.decompressedStreams[2].includes(' c S'), 'Expected cubic Bezier vector op');
});

test('Full 5-section PLC Engineering PDF renders native vector Ladder Diagrams, ST/SFC/FBD, variables, HWCONFIG, Modbus map, and static audit', () => {
  const projectPath = '/workspace/pdf_full_machine.isp';
  const buildRes = executeMcpTool('ispsoft_import_project_bundle', {
    output_path: projectPath,
    overwrite: true,
    bundle: {
      model: 'ES2',
      tasks: [
        { id: 0, name: 'MainCycle', type: 0, interval_ms: 10, priority: 1, active: true, program: 'MainLD' },
        { id: 1, name: 'CalcTask', type: 1, interval_ms: 50, priority: 2, active: true, program: 'CalcST' },
      ],
      global_vars: [
        { identifier: 'StartPB', var_class: 'VAR_GLOBAL', type: 'BOOL', address: 'X0', comment: 'Start Pushbutton' },
        { identifier: 'StopPB', var_class: 'VAR_GLOBAL', type: 'BOOL', address: 'X1', comment: 'Stop Pushbutton' },
        { identifier: 'PumpRun', var_class: 'VAR_GLOBAL', type: 'BOOL', address: 'Y0', comment: 'Main Pump Contactor' },
        { identifier: 'AlarmLamp', var_class: 'VAR_GLOBAL', type: 'BOOL', address: 'Y1', comment: 'Alarm Beacon' },
        { identifier: 'PressureSP', var_class: 'VAR_GLOBAL', type: 'INT', address: 'D200', initial_value: '250', comment: 'Pressure Setpoint' },
      ],
      device_comments: {
        X0: 'Start Pushbutton',
        X1: 'Stop Pushbutton',
        Y0: 'Main Pump Contactor',
        Y1: 'Alarm Beacon',
        D200: 'Pressure Setpoint',
        T0: 'Pump Delay Timer',
      },
      duts: [
        {
          name: 'PumpConfig',
          content: 'TYPE PumpConfig : STRUCT\n  MaxPressure : INT;\n  DelaySec : INT;\nEND_STRUCT;\nEND_TYPE',
        },
      ],
      hw_config: {
        cpu: {
          watchdog_ms: 250,
          constant_scan_ms: 10,
          retain_outputs_on_stop: false,
          input_filter_ms: 10,
          comment: 'Pump Skid CPU',
        },
        serial_ports: [
          {
            port: 'COM2',
            baud_rate: 19200,
            data_bits: 8,
            parity: 'EVEN',
            stop_bits: 1,
            protocol: 'MODBUS_RTU',
            station_address: 5,
            timeout_ms: 500,
          },
        ],
        ethernet: {
          enabled: true,
          ip_address: '10.20.30.40',
          subnet_mask: '255.255.255.0',
          gateway: '10.20.30.1',
          modbus_tcp_port: 502,
          modbus_tcp_enabled: true,
          ethernet_ip_enabled: false,
          dhcp: false,
        },
        modules: [
          { slot: 0, model: 'DVP04AD-E2', description: '4-Ch Analog Input' },
        ],
      },
      retain_config: {
        zones: [{ area: 'D', start: 200, end: 299 }],
      },
      device_init: [
        { device: 'D200', data_type: 'INT', value: 250, comment: 'Default Pressure SP' },
      ],
      data_exchange: [
        {
          index: 0,
          enabled: true,
          interface: 'COM2',
          slave_id: 2,
          function_code: 3,
          remote_address: 'D100',
          local_device: 'D300',
          length: 4,
          poll_interval_ms: 200,
          comment: 'VFD Status Poll',
        },
      ],
      pous: [
        {
          name: 'MainLD',
          language: 'LD',
          pou_type: 'PRG',
          networks: [
            { il: 'LD X0\nOR Y0\nANI X1\nOUT Y0' },
            { il: 'LD Y0\nTMR T0 K50' },
            { il: 'LD T0\nOUT Y1' },
            // Intentional double-coil on Y1 so Section 5 Static Audit detects & reports it
            { il: 'LD X0\nOUT Y1' },
          ],
        },
        {
          name: 'CalcST',
          language: 'ST',
          pou_type: 'PRG',
          local_vars: [
            { identifier: 'ScaledVal', var_class: 'VAR', type: 'INT', address: 'D210', comment: 'Scaled Output' },
          ],
          code: 'IF D200 > 100 THEN\n  D210 := D200 * 2;\nEND_IF;',
        },
        {
          name: 'SeqSFC',
          language: 'SFC',
          pou_type: 'PRG',
          sfc: {
            steps: [
              { name: 'S_IDLE', initial: true, actions: [{ qualifier: 'N', code: 'M20 := FALSE;' }] },
              { name: 'S_RUN', initial: false, actions: [{ qualifier: 'N', code: 'M20 := TRUE;' }] },
            ],
            transitions: [{ name: 'T_START', from: ['S_IDLE'], to: ['S_RUN'], condition: 'X0' }],
          },
        },
        {
          name: 'ScaleFBD',
          language: 'FBD',
          pou_type: 'PRG',
          fbd: {
            blocks: [
              { id: 'B1', op: 'ADD', inputs: { IN1: 'D200', IN2: '10' }, outputs: { OUT: 'D220' } },
            ],
          },
        },
      ],
    },
  });
  assert.equal(buildRes.success, true, `Failed to build test .isp project: ${JSON.stringify(buildRes)}`);

  const pdfRes = exportProjectDocumentationPdf({
    project_path: projectPath,
    author: 'Senior Controls Engineer',
    plant_area: 'Water Treatment Skid 04',
    include_base64: true,
  });

  assert.equal(pdfRes.success, true);
  assert.equal(pdfRes.pou_count, 4);
  assert.equal(pdfRes.ladder_rungs_rendered, 4);
  assert.ok(pdfRes.page_count >= 6, `Expected >= 6 pages for full 5-section dossier, got ${pdfRes.page_count}`);
  assert.equal(pdfRes.static_audit_verdict, 'FAILED', 'Intentional Y1 double-coil must be caught in static audit');
  assert.ok(pdfRes.pdf_base64, 'include_base64=true should embed base64 PDF');

  const diskBytes = readFileBuffer(pdfRes.pdf_path);
  const b64Bytes = Buffer.from(pdfRes.pdf_base64!, 'base64');
  assert.ok(diskBytes.equals(b64Bytes), 'Saved workspace PDF must match returned pdf_base64 byte-for-byte');
  assert.equal(crypto.createHash('sha256').update(diskBytes).digest('hex'), pdfRes.sha256);

  const inspected = inspectPdfBinary(diskBytes);
  assert.equal(inspected.pageCount, pdfRes.page_count);

  const txt = inspected.allStreamText;
  // Cover + TOC + 5 Sections
  assert.ok(txt.includes('DELTA ISPSOFT PLC ENGINEERING DOSSIER'));
  assert.ok(txt.includes('Water Treatment Skid 04'));
  assert.ok(txt.includes('Table of Contents'));
  assert.ok(txt.includes('1. Project Overview & Task Execution Schedule'));
  assert.ok(txt.includes('2. Program Logic & Native Vector Ladder Diagrams'));
  assert.ok(txt.includes('3. Variables, DUT Structures, Device Comments & Cross-Reference'));
  assert.ok(txt.includes('4. Hardware Configuration, Retain Memory & Modbus Register Map'));
  assert.ok(txt.includes('5. Static Formal Audit & Zero-Trust OT Safety Posture'));

  // Native vector Ladder Diagram primitives (Bezier coils, lines, rects, device addresses & comments)
  assert.ok(txt.includes(' c S'), 'Expected cubic Bezier curves for Ladder coils');
  assert.ok(txt.includes('(X0) Tj'));
  assert.ok(txt.includes('(X1) Tj'));
  assert.ok(txt.includes('(Y0) Tj'));
  assert.ok(txt.includes('(TMR) Tj'));
  assert.ok(txt.includes('Start Pushbutton'));

  // ST, SFC, FBD content
  assert.ok(txt.includes('CalcST'));
  assert.ok(txt.includes('D210 := D200 * 2;'));
  assert.ok(txt.includes('S_IDLE'));
  assert.ok(txt.includes('S_RUN'));
  assert.ok(txt.includes('B1: ADD'));

  // Variables, DUTs, Cross-ref, HWCONFIG, Modbus, Static Audit & OT Safety
  assert.ok(txt.includes('PumpConfig'));
  assert.ok(txt.includes('PressureSP'));
  assert.ok(txt.includes('DVP04AD-E2'));
  assert.ok(txt.includes('10.20.30.40'));
  assert.ok(txt.includes('MODBUS_RTU'));
  assert.ok(txt.includes('DOUBLE_COIL'));
  assert.ok(txt.includes('READ_ONLY_DEFAULT'));

  // Subset section export test
  const subset = generateProjectPdfBuffer(projectPath, {
    sections: ['overview', 'logic'],
    include_static_audit: false,
  });
  assert.deepEqual(subset.sections_rendered, ['overview', 'logic']);
  assert.ok(subset.page_count < pdfRes.page_count, 'Subset PDF should have fewer pages than full 5-section dossier');
});

test('All 3 AI-agent PDF download channels work end-to-end: MCP tool + workspace, MCP binary blob resource, and HTTP PDF endpoints', async () => {
  // Channel 0: Progressive gateway discovery finds ispsoft_export_project_pdf
  const disc = executeMcpTool('ispsoft_discover_tools', {
    query: 'pdf ladder diagram documentation export',
    limit: 10,
  }) as { tools: Array<{ name: string }> };
  assert.ok(
    disc.tools.some((m) => m.name === 'ispsoft_export_project_pdf'),
    `Expected ispsoft_export_project_pdf in discovery results: ${JSON.stringify(disc.tools.map((m) => m.name))}`,
  );

  // Channel 1: MCP tool + workspace file + download_base64
  const toolRes = executeMcpTool('ispsoft_export_project_pdf', {
    project_path: '/workspace/sample_es2.isp',
    include_base64: true,
  }) as Record<string, unknown>;
  assert.equal(toolRes.success, true);
  const pdfPath = String(toolRes.pdf_path);
  const sha256 = String(toolRes.sha256);
  const toolPdfBytes = Buffer.from(String(toolRes.pdf_base64), 'base64');
  inspectPdfBinary(toolPdfBytes);

  const dlRes = executeMcpTool('ispsoft_manage_workspace_files', {
    action: 'download_base64',
    path: pdfPath,
  }) as Record<string, unknown>;
  assert.equal(dlRes.success, true);
  const dlBytes = Buffer.from(String(dlRes.content_base64), 'base64');
  assert.ok(dlBytes.equals(toolPdfBytes), 'download_base64 bytes must equal exported PDF bytes');
  assert.equal(crypto.createHash('sha256').update(dlBytes).digest('hex'), sha256);

  // Channel 2: Native MCP binary blob resource (resources/list, resources/templates/list, resources/read)
  const listRes = handleSingleRpc({ jsonrpc: '2.0', id: 'r1', method: 'resources/list', params: {} });
  const resources = ((listRes.body as Record<string, unknown>).result as {
    resources: Array<{ uri: string; mimeType: string }>;
  }).resources;
  const pdfResource = resources.find((r) => r.uri === 'ispsoft://projects/sample_es2.isp/documentation.pdf');
  assert.ok(pdfResource, 'sample_es2.isp documentation.pdf must appear in resources/list');
  assert.equal(pdfResource.mimeType, 'application/pdf');

  const tplRes = handleSingleRpc({ jsonrpc: '2.0', id: 'r2', method: 'resources/templates/list', params: {} });
  const templates = ((tplRes.body as Record<string, unknown>).result as {
    resourceTemplates: Array<{ uriTemplate: string; mimeType: string }>;
  }).resourceTemplates;
  assert.ok(
    templates.some(
      (t) => t.uriTemplate === 'ispsoft://projects/{name}/documentation.pdf' && t.mimeType === 'application/pdf',
    ),
  );

  const readRes = handleSingleRpc({
    jsonrpc: '2.0',
    id: 'r3',
    method: 'resources/read',
    params: { uri: String(toolRes.mcp_resource_uri) },
  });
  const contents = ((readRes.body as Record<string, unknown>).result as {
    contents: Array<{ uri: string; mimeType: string; blob?: string }>;
  }).contents;
  assert.equal(contents.length, 1);
  assert.equal(contents[0].mimeType, 'application/pdf');
  assert.ok(typeof contents[0].blob === 'string' && contents[0].blob.length > 500);
  inspectPdfBinary(Buffer.from(contents[0].blob, 'base64'));

  // Commissioning handover pack also bundles engineering_dossier_pdf
  const packRes = executeMcpTool('ispsoft_generate_commissioning_pack', {
    project_path: '/workspace/sample_es2.isp',
    include_live_verification: false,
    include_pdf_dossier: true,
  }) as { success: boolean; files: { engineering_dossier_pdf?: string } };
  assert.equal(packRes.success, true);
  assert.ok(packRes.files.engineering_dossier_pdf?.endsWith('.pdf'));
  inspectPdfBinary(readFileBuffer(packRes.files.engineering_dossier_pdf!));

  // Channel 3: Direct HTTP application/pdf download routes (/api/projects/download & /api/projects/pdf)
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
  const child = spawn(tsxBin, ['server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ISPSOFT_WORK_DIR: TEMP_WORK_DIR,
    },
    stdio: 'ignore',
  });

  try {
    await waitForHttpReady(baseUrl);

    // 3a. Download saved PDF via /api/projects/download
    const resDl = await fetch(`${baseUrl}${String(toolRes.download_url)}`);
    assert.equal(resDl.status, 200);
    assert.equal(resDl.headers.get('content-type'), 'application/pdf');
    assert.match(resDl.headers.get('content-disposition') ?? '', /^attachment; filename="sample_es2_documentation\.pdf"$/);
    const httpDlBytes = Buffer.from(await resDl.arrayBuffer());
    assert.ok(httpDlBytes.equals(toolPdfBytes));

    // 3b. Stream on-demand PDF via /api/projects/pdf?path=...
    const resLive = await fetch(`${baseUrl}/api/projects/pdf?path=${encodeURIComponent('/workspace/sample_es2.isp')}`);
    assert.equal(resLive.status, 200);
    assert.equal(resLive.headers.get('content-type'), 'application/pdf');
    assert.match(resLive.headers.get('content-disposition') ?? '', /^attachment; filename="sample_es2_documentation\.pdf"$/);
    assert.ok(Number(resLive.headers.get('x-pdf-page-count')) >= 5);
    const liveBytes = Buffer.from(await resLive.arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(liveBytes).digest('hex'), resLive.headers.get('x-pdf-sha256'));
    inspectPdfBinary(liveBytes);

    // 3c. Inline preview header support
    const resInline = await fetch(`${baseUrl}/api/projects/pdf?path=${encodeURIComponent('/workspace/sample_es2.isp')}&inline=1`);
    assert.equal(resInline.status, 200);
    assert.match(resInline.headers.get('content-disposition') ?? '', /^inline;/);
  } finally {
    child.kill('SIGTERM');
  }
});
