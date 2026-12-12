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

if (violations.length > 0) {
  console.error(`\nOT Architecture Boundary Lint FAILED (${violations.length} violation(s)):`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(`OT Architecture Boundary Lint PASSED (${allRuntimeFiles.length} runtime files verified, 6 invariant rules).`);
