# `ispsoft-mcp` Verification Feature Map

| Layer | Surface | Proof Check / Expected Contract |
|---|---|---|
| Static | `scripts/lintBoundaries.mjs` | 8/8 invariant rules pass with 0 violations (`npm run lint`) |
| Static | `package.json` + `server.json` | Matching `version`, `mcpName`, `description <= 100 chars`, valid JSON |
| Static | `llms.txt` + `README.md` + `skills/` | Every cited `ispsoft_*` tool exists in `MCP_TOOLS` or gateway |
| Contract | `MCP_TOOLS` (103 tools) | Unique names, valid `object` schema, required props exist, discoverable |
| Contract | Error Envelope | Empty required args return `VALIDATION_ERROR`, `error_detail`, `recovery_actions` |
| Contract | Read-only Safety | No-arg read-only calls never throw `INTERNAL_ERROR` |
| Stdio | `dist/stdio.js` (`2026-07-28`) | `server/discover` returns `2026-07-28` + instructions |
| Stdio | `dist/stdio.js` (`2025-11-25`) | `initialize` negotiates requested protocol version |
| Stdio | Framing | Mixed NDJSON + LSP `Content-Length` framing parses cleanly |
| Stdio | Tool Modes | Default gateway exposes 5 tools; `ISPSOFT_MCP_TOOL_MODE=full` exposes 103 |
| Stdio | Binary Resource | `ispsoft://projects/sample_es2.isp/documentation.pdf` returns `application/pdf` `%PDF-1.4` |
| Stdio | Malformed Input & Purity | Invalid JSON returns `-32700`; notifications emit 0 frames; `stderr === ""` |
| HTTP | Discovery | `/.well-known/mcp.json`, `/.well-known/mcp/server-card.json`, `/llms.txt` -> `200` |
| HTTP | Health & Schemas | `/api/health`, `/api/ready`, `/api/metrics`, `/api/tools`, `/api/schemas/error` -> `200` |
| HTTP | Streamable MCP | `POST /mcp` (`server/discover`) -> `200` (`2026-07-28`) |
| HTTP | PDF & Downloads | `/api/projects/pdf` returns `application/pdf`, `nosniff`, sanitized `Content-Disposition`, SHA-256 |
| HTTP | Traversal & Validation | `../../etc/passwd` blocked; missing `.isp` -> `404`; missing query -> `400`; no wildcard CORS |
| Safety | `/api/safety/*` Auth Gate | `503` when secret unset; `401` when secret set & missing; `200` with valid human secret |
| Safety | OT Loopback Demo | `npm run demo` passes read-only default, permit sign-off, replay block, kill-switch |
| Verify | `runDeepStaticProofs` | LD `OUT`/`SET`/`RST`/`TMR`/`CNT`/compare decoded cleanly; no contradictory `DOUBLE_COIL` + `FLOATING_OR_UNREFERENCED_IO` |
| PDF | Binary Structure | `%PDF-1.4`, exact `startxref`/`xref`, valid FlateDecode streams, `%%EOF` |
| PDF | Data Hygiene | Zero raw `[@...@]` address bindings in `Initial` column; zero `META_IL=` rung comments |
| PDF | Visual Drafting Quality | Cover title fits banner; KV labels clear values; `Timeout (ms)` & `INTERNAL` intact; clean underscore rule wraps; crisp vector LD/SFC/FBD |
| Packaging | `npm pack --dry-run` | Clean tarball with `dist/`, `server.json`, `llms.txt`, `skills/`, `README.md` |
