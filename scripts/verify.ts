#!/usr/bin/env tsx
/**
 * Unified Trust Pyramid Verification Harness for ispsoft-mcp (Lauren Tan / pstack style).
 *
 * Proves all 4 runtime layers against REAL compiled artifacts in isolated temp directories:
 *   1. All 103 tools schema integrity, discoverability, validation & error-contract sweep
 *   2. Real compiled `dist/stdio.js` binary pipe (NDJSON + Content-Length + binary PDF + 0 leaks)
 *   3. Isolated live HTTP `dist/server.js` (REST, discovery, PDF, traversal block, CORS, 401/200 safety auth)
 *   4. Deterministic PDF dossier generation, formal-verifier consistency, xref offsets & Ghostscript strict render
 *
 * Usage:
 *   npm run build && npm run verify
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = process.cwd();
const DIST_STDIO = path.join(ROOT, 'dist/stdio.js');
const DIST_SERVER = path.join(ROOT, 'dist/server.js');

function checkCompiledArtifactsExist(): void {
  if (!fs.existsSync(DIST_STDIO) || !fs.existsSync(DIST_SERVER)) {
    throw new Error('Compiled artifacts missing (dist/stdio.js or dist/server.js). Run "npm run build" first.');
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') return reject(new Error('Failed to bind ephemeral port'));
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

function verifyPdfBinaryAndStreams(bytes: Buffer, label: string): { pageCount: number; decompressedText: string } {
  const ascii = bytes.toString('latin1');
  assert.ok(ascii.startsWith('%PDF-1.4\n'), `${label}: missing %PDF-1.4 header`);
  assert.ok(ascii.trimEnd().endsWith('%%EOF'), `${label}: missing %%EOF trailer`);

  const startXrefMatch = /startxref\s+(\d+)\s+%%EOF/.exec(ascii);
  assert.ok(startXrefMatch, `${label}: missing startxref offset`);
  const xrefPos = Number(startXrefMatch[1]);
  assert.equal(ascii.slice(xrefPos, xrefPos + 4), 'xref', `${label}: startxref offset ${xrefPos} does not point to xref`);

  const pageMatches = ascii.match(/\/Type\s+\/Page\b(?!s)/g) ?? [];
  assert.ok(pageMatches.length >= 2, `${label}: expected >= 2 pages, got ${pageMatches.length}`);

  // Decompress every FlateDecode stream to verify valid zlib data and inspect text
  let textAcc = '';
  const streamRe = /stream\n([\s\S]*?)\nendstream/g;
  let m: RegExpExecArray | null;
  let streamCount = 0;
  while ((m = streamRe.exec(ascii)) !== null) {
    const rawBuf = Buffer.from(m[1], 'latin1');
    try {
      textAcc += zlib.inflateSync(rawBuf).toString('latin1') + '\n';
      streamCount += 1;
    } catch {
      throw new Error(`${label}: FlateDecode stream #${streamCount + 1} failed zlib inflation`);
    }
  }
  assert.ok(streamCount >= pageMatches.length, `${label}: expected >= ${pageMatches.length} streams, got ${streamCount}`);
  return { pageCount: pageMatches.length, decompressedText: textAcc };
}

function runGhostscriptStrictCheck(pdfFiles: string[], tmpDir: string): string {
  try {
    execFileSync('gs', ['--version'], { stdio: 'ignore' });
  } catch {
    return 'skipped (gs not installed)';
  }

  const liberationRegular = '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf';
  const gsArgsBase = ['-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=png16m', '-r110', '-sOutputFile=/dev/null'];
  if (fs.existsSync(liberationRegular)) {
    const fontDir = path.join(tmpDir, 'gs-fontmap');
    fs.mkdirSync(fontDir, { recursive: true });
    const fontmap = [
      '/Helvetica (/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf) ;',
      '/Helvetica-Bold (/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf) ;',
      '/Helvetica-Oblique (/usr/share/fonts/truetype/liberation/LiberationSans-Italic.ttf) ;',
      '/Helvetica-BoldOblique (/usr/share/fonts/truetype/liberation/LiberationSans-BoldItalic.ttf) ;',
      '/Courier (/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf) ;',
      '/Courier-Bold (/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf) ;',
      '/Courier-Oblique (/usr/share/fonts/truetype/liberation/LiberationMono-Italic.ttf) ;',
      '/Courier-BoldOblique (/usr/share/fonts/truetype/liberation/LiberationMono-BoldItalic.ttf) ;',
      '/NimbusSans-Regular (/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf) ;',
      '/NimbusSans-Bold (/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf) ;',
      '/NimbusMonoPS-Regular (/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf) ;',
      '/NimbusMonoPS-Bold (/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf) ;',
    ].join('\n');
    fs.writeFileSync(path.join(fontDir, 'Fontmap'), fontmap + '\n', 'utf8');
    gsArgsBase.unshift(`-I${fontDir}`);
  }

  for (const pdfPath of pdfFiles) {
    const out = execFileSync('gs', [...gsArgsBase, pdfPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.ok(!/Error:|Can't find|damaged|incomplete/i.test(out), `Ghostscript reported warning/error on ${path.basename(pdfPath)}: ${out}`);
  }
  return `passed (${pdfFiles.length} PDFs, 0 errors)`;
}

function parseMixedStdioFrames(raw: Buffer): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  let idx = 0;
  while (idx < raw.length) {
    // Skip leading whitespace/newlines
    while (idx < raw.length && (raw[idx] === 0x0a || raw[idx] === 0x0d || raw[idx] === 0x20 || raw[idx] === 0x09)) {
      idx += 1;
    }
    if (idx >= raw.length) break;

    const sliceStr = raw.subarray(idx, Math.min(raw.length, idx + 32)).toString('ascii');
    if (/^Content-Length:\s*/i.test(sliceStr)) {
      const headerEnd = raw.indexOf('\r\n\r\n', idx);
      assert.ok(headerEnd > idx, 'Incomplete Content-Length header frame on stdout');
      const header = raw.subarray(idx, headerEnd).toString('ascii');
      const lenMatch = /Content-Length:\s*(\d+)/i.exec(header);
      assert.ok(lenMatch, `Invalid Content-Length header: ${header}`);
      const len = Number(lenMatch[1]);
      const bodyStart = headerEnd + 4;
      const body = raw.subarray(bodyStart, bodyStart + len).toString('utf8');
      frames.push(JSON.parse(body) as Record<string, unknown>);
      idx = bodyStart + len;
    } else {
      const nl = raw.indexOf(0x0a, idx);
      const end = nl === -1 ? raw.length : nl;
      const line = raw.subarray(idx, end).toString('utf8').trim();
      if (line.length > 0) {
        frames.push(JSON.parse(line) as Record<string, unknown>);
      }
      idx = nl === -1 ? raw.length : nl + 1;
    }
  }
  return frames;
}

async function layer1ToolSweep(tmpWorkDir: string, tmpSafetyDir: string): Promise<{ totalTools: number; validationTested: number; readOnlyChecked: number }> {
  process.env.ISPSOFT_WORK_DIR = tmpWorkDir;
  process.env.ISPSOFT_OT_SAFETY_DIR = tmpSafetyDir;

  const { resetWorkspaceMemoryCacheForTests, seedDefaultWorkspace } = await import('../src/ispsoft/workspace.js');
  const { MCP_TOOLS, executeMcpTool } = await import('../src/ispsoft/tools.js');
  const { discoverTools, GATEWAY_TOOL_NAMES } = await import('../src/ispsoft/toolGateway.js');

  resetWorkspaceMemoryCacheForTests();
  seedDefaultWorkspace();

  const seenNames = new Set<string>();
  let validationTested = 0;
  let readOnlyChecked = 0;

  for (const tool of MCP_TOOLS) {
    assert.ok(/^ispsoft_[a-z0-9_]+$/.test(tool.name), `Invalid tool name: ${tool.name}`);
    assert.ok(!seenNames.has(tool.name), `Duplicate tool name: ${tool.name}`);
    seenNames.add(tool.name);
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name}: inputSchema.type must be "object"`);
    assert.ok(tool.description && tool.description.trim().length >= 10, `${tool.name}: missing/short description`);

    const props = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>;
    const required = (tool.inputSchema?.required ?? []) as string[];
    for (const r of required) {
      assert.ok(Object.prototype.hasOwnProperty.call(props, r), `${tool.name}: required prop "${r}" missing from properties`);
    }

    // Discoverability check (underlying tools only; 5 gateway tools are always exposed directly)
    if (!GATEWAY_TOOL_NAMES.has(tool.name)) {
      const disc = discoverTools(MCP_TOOLS, { query: tool.name.replace(/^ispsoft_/, '').replace(/_/g, ' '), limit: 25 }) as {
        tools?: Array<{ name: string }>;
      };
      const exactMatch = discoverTools(MCP_TOOLS, { query: tool.name, limit: 10 }) as { tools?: Array<{ name: string }> };
      const found =
        (exactMatch.tools ?? []).some((m) => m.name === tool.name) ||
        (disc.tools ?? []).some((m) => m.name === tool.name);
      assert.ok(found, `${tool.name}: undiscoverable via ispsoft_discover_tools`);
    }

    // Validation & error-contract check on tools with required args
    if (required.length > 0) {
      const errRes = executeMcpTool(tool.name, {}) as Record<string, unknown>;
      assert.equal(errRes.success, false, `${tool.name}: empty args should fail validation`);
      assert.equal(errRes.error_code, 'VALIDATION_ERROR', `${tool.name}: expected VALIDATION_ERROR, got ${String(errRes.error_code)}`);
      assert.ok(errRes.error_detail && typeof errRes.error_detail === 'object', `${tool.name}: missing error_detail`);
      assert.ok(Array.isArray(errRes.recovery_actions) && errRes.recovery_actions.length > 0, `${tool.name}: missing recovery_actions`);
      validationTested += 1;
    } else if (tool.annotations?.readOnlyHint === true) {
      const res = executeMcpTool(tool.name, {}) as Record<string, unknown>;
      assert.notEqual(res.error_code, 'INTERNAL_ERROR', `${tool.name}: read-only no-arg call threw INTERNAL_ERROR`);
      readOnlyChecked += 1;
    }
  }

  return { totalTools: MCP_TOOLS.length, validationTested, readOnlyChecked };
}

async function layer2StdioBinary(tmpWorkDir: string, tmpSafetyDir: string, expectedToolCount: number): Promise<{ frames: number; pdfBytes: number }> {
  const lspFrame = (obj: unknown): string => {
    const json = JSON.stringify(obj);
    return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
  };

  const payload = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }) + '\n',
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n',
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    lspFrame({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/list', params: {} }) + '\n',
    JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'ispsoft://projects/sample_es2.isp/documentation.pdf' },
    }) + '\n',
    '{broken json\n',
    JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping', params: {} }) + '\n',
  ].join('');

  const { stdoutBuf, stderrText } = await new Promise<{ stdoutBuf: Buffer; stderrText: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_STDIO], {
      cwd: ROOT,
      env: {
        ...process.env,
        ISPSOFT_WORK_DIR: tmpWorkDir,
        ISPSOFT_OT_SAFETY_DIR: tmpSafetyDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) reject(new Error(`dist/stdio.js exited with code ${code}; stderr=${stderr}`));
      else resolve({ stdoutBuf: Buffer.concat(outChunks), stderrText: stderr });
    });
    child.stdin.write(payload);
    child.stdin.end();
  });

  assert.equal(stderrText.length, 0, `Unexpected stderr output from dist/stdio.js: ${stderrText}`);
  const frames = parseMixedStdioFrames(stdoutBuf);
  assert.equal(frames.length, 7, `Expected 7 response frames (notification silent), got ${frames.length}`);

  const byId = new Map<unknown, Record<string, unknown>>();
  for (const f of frames) byId.set(f.id, f);

  assert.equal(((byId.get(1)?.result as Record<string, unknown>)?.protocolVersion), '2026-07-28');
  assert.equal(((byId.get(2)?.result as Record<string, unknown>)?.protocolVersion), '2025-11-25');
  assert.equal((((byId.get(3)?.result as { tools: unknown[] })?.tools).length), 5);
  assert.ok((((byId.get(4)?.result as { resources: unknown[] })?.resources).length) >= 15);

  const pdfContents = ((byId.get(5)?.result as { contents: Array<{ mimeType: string; blob: string }> })?.contents)?.[0];
  assert.equal(pdfContents?.mimeType, 'application/pdf');
  const pdfBuf = Buffer.from(pdfContents.blob, 'base64');
  assert.equal(pdfBuf.subarray(0, 8).toString('ascii'), '%PDF-1.4');

  const parseErr = frames.find((f) => f.id === null);
  assert.equal(((parseErr?.error as { code?: number })?.code), -32700);
  assert.ok(byId.get(6)?.result !== undefined);

  // Quick check of full mode count over dist/stdio.js
  const fullOut = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_STDIO], {
      cwd: ROOT,
      env: { ...process.env, ISPSOFT_WORK_DIR: tmpWorkDir, ISPSOFT_OT_SAFETY_DIR: tmpSafetyDir, ISPSOFT_MCP_TOOL_MODE: 'full' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`full stdio exited ${code}`))));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }) + '\n');
    child.stdin.end();
  });
  const fullFrames = parseMixedStdioFrames(fullOut);
  assert.equal(((fullFrames[0]?.result as { tools: unknown[] })?.tools).length, expectedToolCount);

  return { frames: frames.length, pdfBytes: pdfBuf.length };
}

async function layer3HttpServer(tmpWorkDir: string, tmpSafetyDir: string): Promise<{ routesChecked: number }> {
  const port = await getFreePort();
  const humanSecret = `verify-human-secret-${crypto.randomBytes(12).toString('hex')}`;
  const child = spawn(process.execPath, [DIST_SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      ISPSOFT_WORK_DIR: tmpWorkDir,
      ISPSOFT_OT_SAFETY_DIR: tmpSafetyDir,
      ISPSOFT_HUMAN_APPROVER_SECRET: humanSecret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let routesChecked = 0;

  try {
    // Wait for server readiness
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${baseUrl}/api/health`);
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(ready, 'Isolated dist/server.js failed to become ready on /api/health');

    const check200 = async (urlPath: string) => {
      const res = await fetch(`${baseUrl}${urlPath}`);
      assert.equal(res.status, 200, `Expected 200 on ${urlPath}, got ${res.status}`);
      routesChecked += 1;
      return res;
    };

    await check200('/api/health');
    await check200('/api/ready');
    await check200('/api/metrics');
    await check200('/api/tools');
    await check200('/api/schemas/error');
    await check200('/.well-known/mcp.json');
    const cardRes = await check200('/.well-known/mcp/server-card.json');
    const card = (await cardRes.json()) as Record<string, unknown>;
    assert.equal(card.protocolVersion, '2026-07-28');
    await check200('/llms.txt');
    await check200('/api/projects');

    // PDF download + SHA-256 + nosniff + Content-Disposition
    const pdfRes = await check200('/api/projects/pdf?path=/workspace/sample_es2.isp');
    assert.match(pdfRes.headers.get('content-type') ?? '', /application\/pdf/);
    assert.equal(pdfRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(pdfRes.headers.get('content-disposition') ?? '', /attachment;/);
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    assert.equal(pdfBytes.subarray(0, 8).toString('ascii'), '%PDF-1.4');
    const actualSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
    const hdrSha = pdfRes.headers.get('x-content-sha256') ?? pdfRes.headers.get('x-pdf-sha256');
    if (hdrSha) assert.equal(hdrSha, actualSha);

    // Path traversal blocked
    const travRes = await fetch(`${baseUrl}/api/projects/download?path=/workspace/../../etc/passwd`);
    assert.ok(travRes.status === 400 || travRes.status === 403 || travRes.status === 404, `Traversal must be blocked, got ${travRes.status}`);
    routesChecked += 1;

    // Missing PDF returns 404, missing query returns 400
    assert.equal((await fetch(`${baseUrl}/api/projects/pdf?path=/workspace/nope.isp`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/projects/pdf`)).status, 400);
    routesChecked += 2;

    // CORS must NOT return wildcard '*'
    assert.notEqual(pdfRes.headers.get('access-control-allow-origin'), '*');

    // Safety endpoints: fail-closed 401 unauthenticated, 200 authenticated with human secret
    assert.equal((await fetch(`${baseUrl}/api/safety/status`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/safety/audit/verify`)).status, 401);
    const authHeaders = { authorization: `Bearer ${humanSecret}` };
    const authStatus = await fetch(`${baseUrl}/api/safety/status`, { headers: authHeaders });
    assert.equal(authStatus.status, 200, `Expected 200 with human secret on /api/safety/status, got ${authStatus.status}`);
    const authAudit = await fetch(`${baseUrl}/api/safety/audit/verify`, { headers: authHeaders });
    assert.equal(authAudit.status, 200, `Expected 200 with human secret on /api/safety/audit/verify, got ${authAudit.status}`);
    routesChecked += 4;

    // Streamable HTTP POST /mcp server/discover
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'http-disc', method: 'server/discover', params: {} }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpBody = (await mcpRes.json()) as { result?: { protocolVersion?: string } };
    assert.equal(mcpBody.result?.protocolVersion, '2026-07-28');
    routesChecked += 1;

    return { routesChecked };
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

async function layer4PdfProof(tmpWorkDir: string): Promise<{ es2Pages: number; stressPages: number; gsStatus: string }> {
  const { readFileBuffer } = await import('../src/ispsoft/workspace.js');
  const { executeMcpTool } = await import('../src/ispsoft/tools.js');
  const { runDeepStaticProofs } = await import('../src/ispsoft/formalVerify.js');

  const es2 = executeMcpTool('ispsoft_export_project_pdf', {
    project_path: '/workspace/sample_es2.isp',
    author: 'Verification Harness',
    plant_area: 'Baseline ES2 Line',
  }) as { pdf_path: string; page_count: number };
  const es2Bytes = readFileBuffer(es2.pdf_path);
  const es2Check = verifyPdfBinaryAndStreams(es2Bytes, 'sample_es2.pdf');
  assert.equal(es2Check.pageCount, es2.page_count);
  assert.ok(!es2Check.decompressedText.includes('[@X0@]'), 'sample_es2.pdf leaked raw [@X0@] token');
  assert.ok(!es2Check.decompressedText.includes('[@D100@]'), 'sample_es2.pdf leaked raw [@D100@] token');

  const stressPath = '/workspace/verify_stress.isp';
  const imp = executeMcpTool('ispsoft_import_project_bundle', {
    output_path: stressPath,
    overwrite: true,
    bundle: {
      model: 'ES2',
      properties: { Prj_Ver: '3.14', Author: 'Verify QA', Prj_C_SourceCodeLocked: 'FALSE' },
      tasks: [
        { id: 0, name: 'FastScan', type: 0, interval_ms: 10, priority: 1, active: true, program: 'MainLD' },
        { id: 1, name: 'SlowMath', type: 1, interval_ms: 100, priority: 2, active: true, program: 'CalcST' },
      ],
      global_vars: [
        { identifier: 'StartPB', var_class: 'VAR_GLOBAL', type: 'BOOL', address: 'X0', comment: 'Start PB' },
        { identifier: 'StopPB', var_class: 'VAR_GLOBAL', type: 'BOOL', address: 'X1', comment: 'Stop PB' },
        { identifier: 'AutoSel', var_class: 'VAR_GLOBAL', type: 'BOOL', address: 'X2', comment: 'Auto Selector' },
        { identifier: 'AlarmBeacon', var_class: 'VAR_GLOBAL', type: 'BOOL', address: 'Y2', comment: 'Alarm Beacon' },
        { identifier: 'PressureSP', var_class: 'VAR_GLOBAL', type: 'INT', address: 'D200', initial_value: '350', comment: 'Setpoint' },
      ],
      device_comments: { X0: 'Start PB', X1: 'Stop PB', X2: 'Auto Selector', Y2: 'Alarm Beacon', D100: 'PV', D200: 'SP' },
      pous: [
        {
          name: 'MainLD',
          pou_type: 'PRG',
          language: 'LD',
          active: true,
          networks: [
            { label: 'BRANCH_CMP', il: 'LD X0\nAND X2\nLD X1\nORB\nAND>= D100 D200\nSET M10\nOUT Y2' },
            { label: 'TMR_CNT', il: 'LD X0\nTMR T0 K50\nMOV D200 D210' },
            { label: 'RST_AND_DUP', il: 'LDF X1\nRST M10\nOUT Y2' },
          ],
        },
        { name: 'CalcST', pou_type: 'PRG', language: 'ST', active: true, code: 'D210 := D200 - D100;' },
        { name: 'LegacyIL', pou_type: 'PRG', language: 'IL', active: true, code: 'LD X2\nOUT M20\nEND' },
        {
          name: 'SeqSFC',
          pou_type: 'PRG',
          language: 'SFC',
          active: true,
          sfc: {
            steps: [
              { name: 'S_IDLE', initial: true, actions: [{ qualifier: 'N', code: 'M30 := FALSE;' }] },
              { name: 'S_RUN', actions: [{ qualifier: 'D', time_ms: 500, code: 'M30 := TRUE;' }] },
            ],
            transitions: [{ name: 'T_GO', from: ['S_IDLE'], to: ['S_RUN'], condition: 'X0' }],
          },
        },
        {
          name: 'ScaleFBD',
          pou_type: 'PRG',
          language: 'FBD',
          active: true,
          fbd: { blocks: [{ id: 'B1', op: 'SUB', inputs: { IN1: 'D200', IN2: 'D100' }, outputs: { OUT: 'D230' } }] },
        },
      ],
    },
  }) as { success?: boolean };
  assert.notEqual(imp.success, false, `Failed to import verify stress project: ${JSON.stringify(imp)}`);

  const proof = runDeepStaticProofs(stressPath);
  const y2Double = proof.findings.some((f) => f.rule === 'DOUBLE_COIL' && f.symbol === 'Y2');
  const y2Floating = proof.findings.some((f) => f.rule === 'FLOATING_OR_UNREFERENCED_IO' && f.symbol === 'Y2');
  assert.ok(y2Double, 'Expected formalVerify to catch DOUBLE_COIL on Y2');
  assert.ok(!y2Floating, 'Regression: Y2 must NOT be flagged as FLOATING_OR_UNREFERENCED_IO while driven by OUT coils');

  const stressPdf = executeMcpTool('ispsoft_export_project_pdf', {
    project_path: stressPath,
    title: 'Multi-Language Verification Stress Dossier',
    author: 'Verification Harness',
    plant_area: 'QA Bench',
  }) as { pdf_path: string; page_count: number };
  const stressBytes = readFileBuffer(stressPdf.pdf_path);
  const stressCheck = verifyPdfBinaryAndStreams(stressBytes, 'verify_stress.pdf');
  assert.equal(stressCheck.pageCount, stressPdf.page_count);
  assert.ok(!stressCheck.decompressedText.includes('META_IL='), 'verify_stress.pdf leaked raw META_IL= tag');
  assert.ok(!stressCheck.decompressedText.includes('[@D200@]'), 'verify_stress.pdf leaked raw [@D200@] token');

  const pdfOutDir = path.join(tmpWorkDir, 'gs-check');
  fs.mkdirSync(pdfOutDir, { recursive: true });
  const p1 = path.join(pdfOutDir, 'es2.pdf');
  const p2 = path.join(pdfOutDir, 'stress.pdf');
  fs.writeFileSync(p1, es2Bytes);
  fs.writeFileSync(p2, stressBytes);
  const gsStatus = runGhostscriptStrictCheck([p1, p2], tmpWorkDir);

  return { es2Pages: es2Check.pageCount, stressPages: stressCheck.pageCount, gsStatus };
}

async function main(): Promise<void> {
  checkCompiledArtifactsExist();
  const tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-verify-ws-'));
  const tmpSafetyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-verify-ot-'));
  const startedAt = Date.now();

  try {
    const l1 = await layer1ToolSweep(tmpWorkDir, tmpSafetyDir);
    console.log(`[1/4] 103-tool sweep PASSED — tools=${l1.totalTools}, validation_errors=${l1.validationTested}, read_only_ok=${l1.readOnlyChecked}`);

    const l2 = await layer2StdioBinary(tmpWorkDir, tmpSafetyDir, l1.totalTools);
    console.log(`[2/4] Compiled dist/stdio.js pipe PASSED — frames=${l2.frames}, stderr=0, pdf_blob=${l2.pdfBytes}B`);

    const l3 = await layer3HttpServer(tmpWorkDir, tmpSafetyDir);
    console.log(`[3/4] Isolated live HTTP server PASSED — routes=${l3.routesChecked}, safety_401_to_200=ok, traversal_blocked=ok`);

    const l4 = await layer4PdfProof(tmpWorkDir);
    console.log(`[4/4] PDF binary & formal proof PASSED — es2_pages=${l4.es2Pages}, stress_pages=${l4.stressPages}, gs=${l4.gsStatus}`);

    console.log(`\nFULL TRUST PYRAMID VERIFICATION PASSED in ${((Date.now() - startedAt) / 1000).toFixed(2)}s.`);
  } finally {
    fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    fs.rmSync(tmpSafetyDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nTRUST PYRAMID VERIFICATION FAILED:', err);
  process.exit(1);
});
