#!/usr/bin/env node
/**
 * Automated Architecture & Security Boundary Linter ("Corrections as Code").
 * Runs as part of `npm run lint` alongside `tsc --noEmit`.
 * Fails the build immediately if any future edit violates Zero-Trust OT boundaries.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const violations = [];

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function collectTsFiles(dirRel) {
  const out = [];
  const absDir = path.join(ROOT, dirRel);
  if (!fs.existsSync(absDir)) return out;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = path.join(dirRel, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(rel));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(rel);
    }
  }
  return out;
}

function addViolation(rule, file, detail) {
  violations.push(`[${rule}] ${file}: ${detail}`);
}

// Rule 1: AI-facing agent files MUST NEVER import or invoke human-only safety mutators
const FORBIDDEN_AGENT_IDENTIFIERS = [
  'approveChangeProposalByHuman',
  'rejectChangeProposalByHuman',
  'updatePlantSafetyPolicy',
  'releasePlantKillSwitch',
  'authenticateHumanOperator',
  'executeEmergencyRollbackLastWrite',
  'signPermitClaims',
  'commitPermitNonce',
];

const AGENT_SURFACE_FILES = [
  'stdio.ts',
  'src/ispsoft/tools.ts',
  'src/ispsoft/toolGateway.ts',
  'src/ispsoft/mcpServer.ts',
];

for (const file of AGENT_SURFACE_FILES) {
  const clean = stripComments(readRel(file));
  for (const ident of FORBIDDEN_AGENT_IDENTIFIERS) {
    const re = new RegExp(`\\b${ident}\\b`);
    if (re.test(clean)) {
      addViolation(
        'OT_PRIVILEGE_SEPARATION',
        file,
        `Agent-facing module references human-only safety control "${ident}".`,
      );
    }
  }
}

// Rule 2: Raw Modbus wire primitives MUST remain strictly private to modbusTcp.ts
const allRuntimeFiles = ['server.ts', 'stdio.ts', ...collectTsFiles('src/ispsoft')];
const PRIVATE_WIRE_PRIMITIVES = ['writeDeltaDeviceOverTcp', 'sendModbusTcpPdu'];

for (const file of allRuntimeFiles) {
  const clean = stripComments(readRel(file));
  if (file === 'src/ispsoft/modbusTcp.ts') {
    for (const prim of PRIVATE_WIRE_PRIMITIVES) {
      if (new RegExp(`export\\s+(async\\s+)?function\\s+${prim}\\b`).test(clean)) {
        addViolation(
          'SINGLE_WRITE_CHOKEPOINT',
          file,
          `Raw wire primitive "${prim}" must NOT be exported (all writes must flow through executeGatedLiveWrite).`,
        );
      }
    }
  } else {
    for (const prim of PRIVATE_WIRE_PRIMITIVES) {
      if (new RegExp(`\\b${prim}\\b`).test(clean)) {
        addViolation(
          'SINGLE_WRITE_CHOKEPOINT',
          file,
          `Non-driver module references private wire primitive "${prim}".`,
        );
      }
    }
  }
}

// Rule 3: No wildcard CORS in server.ts
{
  const serverClean = stripComments(readRel('server.ts'));
  if (/Access-Control-Allow-Origin['"]\s*,\s*['"]\*['"]/.test(serverClean)) {
    addViolation(
      'NO_WILDCARD_CORS',
      'server.ts',
      'Wildcard Access-Control-Allow-Origin: "*" is prohibited; use explicit origin allowlists.',
    );
  }
}

// Rule 4: OT Safety governance files MUST NEVER be stored under /workspace
{
  const safetyFiles = collectTsFiles('src/ispsoft/safety');
  for (const file of safetyFiles) {
    const clean = stripComments(readRel(file));
    if (/\/workspace\/\.ot_safety/.test(clean)) {
      addViolation(
        'ISOLATED_SAFETY_STORAGE',
        file,
        'Safety state must be stored outside /workspace (never under /workspace/.ot_safety).',
      );
    }
  }
}

// Rule 5: No ephemeral permit signing key fallback in authPermits.ts
{
  const authClean = stripComments(readRel('src/ispsoft/safety/authPermits.ts'));
  if (/\bEPHEMERAL_PERMIT_KEY\b/.test(authClean)) {
    addViolation(
      'NO_EPHEMERAL_SIGNING_KEY',
      'src/ispsoft/safety/authPermits.ts',
      'Ephemeral per-boot permit signing keys are prohibited; fail closed unless ISPSOFT_PERMIT_SIGNING_SECRET >= 32 chars.',
    );
  }
}

// Rule 6: STDIO stdout hygiene — runtime library modules and stdio.ts must NEVER call
// console.log/info/debug/dir/table or stray process.stdout.write (corrupts JSON-RPC stream)
{
  const runtimeLibFiles = collectTsFiles('src/ispsoft');
  const STDOUT_POLLUTION_RE = /\bconsole\.(log|info|debug|dir|table)\s*\(|\bprocess\.stdout\.write\s*\(/;
  for (const file of runtimeLibFiles) {
    const clean = stripComments(readRel(file));
    if (STDOUT_POLLUTION_RE.test(clean)) {
      addViolation(
        'STDIO_STDOUT_HYGIENE',
        file,
        'Runtime module writes to stdout (console.log/info/debug or process.stdout.write), which corrupts MCP stdio framing. Use console.error() for diagnostics.',
      );
    }
  }
  const stdioClean = stripComments(readRel('stdio.ts'));
  if (/\bconsole\.(log|info|debug|dir|table)\s*\(/.test(stdioClean)) {
    addViolation(
      'STDIO_STDOUT_HYGIENE',
      'stdio.ts',
      'stdio.ts must never call console.log/info/debug/dir/table; write diagnostics to stderr only.',
    );
  }
  const stdoutWrites = stdioClean.match(/\bprocess\.stdout\.write\s*\(/g) ?? [];
  if (stdoutWrites.length > 1) {
    addViolation(
      'STDIO_STDOUT_HYGIENE',
      'stdio.ts',
      `stdio.ts should have exactly 1 centralized process.stdout.write() frame writer (found ${stdoutWrites.length}).`,
    );
  }
}

// Rule 7: Doc & Registry Manifest Parity (version, mcpName, description <= 100 chars, live tool count)
{
  const pkg = JSON.parse(readRel('package.json'));
  const srv = JSON.parse(readRel('server.json'));
  if (srv.name !== pkg.mcpName) {
    addViolation('DOC_TOOL_COUNT_PARITY', 'server.json', `server.json#name ("${srv.name}") must equal package.json#mcpName ("${pkg.mcpName}").`);
  }
  if (srv.version !== pkg.version) {
    addViolation('DOC_TOOL_COUNT_PARITY', 'server.json', `server.json#version ("${srv.version}") must equal package.json#version ("${pkg.version}").`);
  }
  if (typeof srv.description !== 'string' || srv.description.length > 100 || srv.description.length === 0) {
    addViolation('DOC_TOOL_COUNT_PARITY', 'server.json', `server.json#description must be 1..100 chars (got ${srv.description?.length ?? 0}).`);
  }
  const toolsClean = stripComments(readRel('src/ispsoft/tools.ts'));
  const arrayStart = toolsClean.indexOf('export const MCP_TOOLS');
  const arraySlice = arrayStart >= 0 ? toolsClean.slice(arrayStart, toolsClean.indexOf('export function isToolResultError')) : '';
  const actualToolCount = (arraySlice.match(/\n\s{2}\{\s*\r?\n\s{4}name:\s*'ispsoft_/g) ?? []).length;
  if (actualToolCount > 0) {
    const llmsText = readRel('llms.txt');
    const readmeText = readRel('README.md');
    for (const [docName, text] of [['llms.txt', llmsText], ['README.md', readmeText]]) {
      const staleMatches = [...text.matchAll(/\b(\d+)\s+underlying\s+PLC\s+tools\b|\bExposes\s+(\d+)\s+PLC\b/gi)];
      for (const m of staleMatches) {
        const cited = Number(m[1] ?? m[2]);
        if (cited !== actualToolCount) {
          addViolation(
            'DOC_TOOL_COUNT_PARITY',
            docName,
            `Stale tool count "${cited}" cited in ${docName}; tools.ts defines ${actualToolCount} tools.`,
          );
        }
      }
    }
  }
  const mcpServerClean = stripComments(readRel('src/ispsoft/mcpServer.ts'));
  if (/94\s+underlying/.test(mcpServerClean)) {
    addViolation('DOC_TOOL_COUNT_PARITY', 'src/ispsoft/mcpServer.ts', 'Stale hardcoded "94 underlying" tool count found.');
  }
}

// Rule 8: Pure-Node PDF Engine & Download Safety Hygiene
{
  const pkg = JSON.parse(readRel('package.json'));
  const deps = Object.keys({ ...(pkg.dependencies ?? {}) });
  const bannedPdfLibs = deps.filter((d) => /pdfkit|puppeteer|playwright|jspdf|pdf-lib|chromium|wkhtml/i.test(d));
  if (bannedPdfLibs.length > 0) {
    addViolation(
      'PDF_ENGINE_HYGIENE',
      'package.json',
      `External PDF/browser dependencies are prohibited in runtime dependencies: ${bannedPdfLibs.join(', ')}.`,
    );
  }
  const pdfWriterClean = stripComments(readRel('src/ispsoft/pdfWriter.ts'));
  if (!/\bfunction\s+sanitizePdfText\b/.test(pdfWriterClean) || !/\bfunction\s+escapePdfLiteral\b/.test(pdfWriterClean)) {
    addViolation(
      'PDF_ENGINE_HYGIENE',
      'src/ispsoft/pdfWriter.ts',
      'PdfWriter must retain sanitizePdfText() and escapePdfLiteral() to prevent PDF stream corruption/injection.',
    );
  }
  if (!/\bescapePdfLiteral\s*\(\s*text\s*\)/.test(pdfWriterClean)) {
    addViolation(
      'PDF_ENGINE_HYGIENE',
      'src/ispsoft/pdfWriter.ts',
      'drawText() must escape every PDF string literal via escapePdfLiteral(text).',
    );
  }
  const serverClean = stripComments(readRel('server.ts'));
  if (!/X-Content-Type-Options['"]\s*,\s*['"]nosniff['"]/.test(serverClean)) {
    addViolation(
      'PDF_ENGINE_HYGIENE',
      'server.ts',
      'HTTP file/PDF download routes must emit X-Content-Type-Options: nosniff.',
    );
  }
  if (!/Content-Disposition/.test(serverClean)) {
    addViolation(
      'PDF_ENGINE_HYGIENE',
      'server.ts',
      'HTTP PDF download routes must set sanitized Content-Disposition header.',
    );
  }
}

if (violations.length > 0) {
  console.error(`\nOT Architecture Boundary Lint FAILED (${violations.length} violation(s)):`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(`OT Architecture Boundary Lint PASSED (${allRuntimeFiles.length} runtime files verified, 8 invariant rules).`);
