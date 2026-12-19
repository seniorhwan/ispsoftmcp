---
name: verify-ispsoft-mcp
description: Repeatable Lauren Tan / SpaceXSI Trust Pyramid verification playbook for ispsoft-mcp covering boundary lint invariants, all 103 tools, compiled stdio binary pipe, live HTTP server with fail-closed safety auth, PDF binary/xref checks, and visual Ghostscript PNG inspection.
---

# Verify `ispsoft-mcp` (Trust Pyramid Playbook)

Run verification from the **bottom of the Trust Pyramid upward** — never rely solely on `tsc` or unit tests when touching transports, formal verification, OT safety gates, or software-rendered PLC PDF dossiers.

See [`references/feature-map.md`](references/feature-map.md) for the complete machine-readable map of every surface to verify.

## 1. Static Guardrails & Build ("Corrections as Code")
```bash
npm run build && npm run lint
```
- Confirms strict TypeScript compilation and all **8** automated boundary rules in `scripts/lintBoundaries.mjs`:
  1. `OT_PRIVILEGE_SEPARATION` (AI files never call human-only safety mutators)
  2. `SINGLE_WRITE_CHOKEPOINT` (raw Modbus wire primitives private to `modbusTcp.ts`)
  3. `NO_WILDCARD_CORS` (no `Access-Control-Allow-Origin: "*"`)
  4. `ISOLATED_SAFETY_STORAGE` (safety state outside `/workspace`)
  5. `NO_EPHEMERAL_SIGNING_KEY` (fail-closed HMAC secret)
  6. `STDIO_STDOUT_HYGIENE` (zero `console.log`/`process.stdout.write` leaks)
  7. `DOC_TOOL_COUNT_PARITY` (`server.json`, `package.json`, `llms.txt`, `README.md` match live `MCP_TOOLS` count & version)
  8. `PDF_ENGINE_HYGIENE` (pure-Node PDF engine, mandatory `sanitizePdfText`/`escapePdfLiteral`, `nosniff`, `Content-Disposition`)

## 2. Full Regression, Runtime Harness & OT Demo
```bash
npm test && npm run verify && npm run demo && npm pack --dry-run
```
`npm run verify` runs in **isolated temporary directories** (never mutates `/workspace`) and proves:
- **Layer 1**: All 103 tools have valid object schemas, discover cleanly via `ispsoft_discover_tools`, return standardized `VALIDATION_ERROR` + `error_detail` + `recovery_actions` on empty required args, and never throw `INTERNAL_ERROR` on no-arg read-only calls.
- **Layer 2**: Real compiled `dist/stdio.js` binary pipe passes dual-mode `server/discover` (`2026-07-28`) + `initialize` (`2025-11-25`), mixed NDJSON + LSP `Content-Length` framing, gateway (5) & full (103) `tools/list`, binary PDF `resources/read`, malformed JSON `-32700`, silent notification, **0 stderr bytes**, and exit 0.
- **Layer 3**: Isolated live `dist/server.js` verifies discovery/health/metrics/schema/PDF/download/traversal-block/CORS routes, unauthenticated `401` vs authenticated `200` on `/api/safety/status` & `/api/safety/audit/verify`, and Streamable HTTP `POST /mcp`.
- **Layer 4**: Seeded ES2 + multi-language stress PDFs pass `%PDF-1.4` / `%%EOF` / exact `xref` offsets, FlateDecode inflation, zero raw `[@...@]` or `META_IL=` leaks, accurate `DOUBLE_COIL` vs `FLOATING_OR_UNREFERENCED_IO` proofs, and strict Ghostscript rendering (`0` errors).

## 3. Visual PDF Inspection (Required After Any PDF/Ladder Layout Change)
Whenever `pdfWriter.ts`, `ldVectorLayout.ts`, or `projectPdfExporter.ts` changes, **visually inspect rendered PNG pages** — never assume text assertions caught overlaps or clipping:
1. Export representative `.isp` projects (baseline ES2 + complex multi-language LD/ST/IL/SFC/FBD stress fixture).
2. Rasterize with Ghostscript using Liberation TrueType fonts (`Fontmap` fallback if container URW Type1 symlinks are broken).
3. Inspect Cover Page, TOC, Project Properties grid, Vector Ladder rungs (rails, contacts, OR bus bars, CMP boxes, coils, TMR/CNT/MOV boxes), Variables `Initial` column, Serial COM header, Modbus `Dir` column, and Static Audit findings.
4. Fix every **High** and **Medium** visual defect, rebuild, re-rasterize, and re-inspect before declaring done.
