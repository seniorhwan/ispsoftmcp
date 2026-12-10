# `ispsoft-mcp` — Zero-Trust OT MCP Server for Delta PLCs

**Let AI author, simulate, and audit Delta ISPSoft PLCs—without ever letting it touch live hardware unapproved.**

[![Node.js >=20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![MCP Protocol](https://img.shields.io/badge/MCP-2025--03--26-purple.svg)](https://modelcontextprotocol.io)
[![Gateway Token Savings](https://img.shields.io/badge/Schema%20Tokens-96.1%25%20Saved-orange.svg)](#progressive-5-tool-gateway)

> **Why this exists:** No factory owner or senior PLC engineer will let an unvalidated LLM write to a live controller where one hallucinated instruction halts a line or injures a worker. `ispsoft-mcp` enforces **deterministic, server-side Zero-Trust OT safety** (not prompt instructions) alongside a **5-tool progressive MCP gateway** that exposes 102 Delta ISPSoft capabilities in ~1,015 tokens instead of ~26,192.

| Metric | Verified Result |
| --- | --- |
| **Upfront Tool Context** | **5 gateway tools (~1,015 tokens)** vs. 102 raw tools (~26,192 tokens) — **96.12% saved** |
| **Default Live-Write Posture** | **Read-only + Deny-by-default allowlist** — 0 live writes without an out-of-band human-signed single-use permit |
| **Verification Suite** | **60 automated tests** + **OT architecture boundary linter** + **0.2s live loopback demo** |
| **Runtime Footprint** | Only **2 runtime dependencies** (`express`, `quickjs-emscripten`), pure Node.js Modbus TCP & Soft-PLC |

---

## See It Prove Itself in 1 Command (No Hardware Required)

```bash
git clone <your-repo-url> && cd ispsoft-mcp
npm install
npm run demo
```

Real output from `npm run demo` against the built-in Delta ES2 Soft-PLC and loopback Modbus TCP server:

```text
Delta ISPSoft Zero-Trust OT MCP Server — 60-Second Live Proof
Loopback Delta ES2 Soft-PLC Modbus TCP Slave: 127.0.0.1:35534 (Unit 1)

=== 1. Progressive 5-Tool Gateway (Token Economics) ===
  [PASS] Schema Context Cut: 5 gateway tools (~1015 tokens) vs 102 raw tools (~26192 tokens) -> 96.12% saved

=== 2. Attack #1: AI Attempts Direct Live PLC Write Without Permit ===
  [PASS] Read-Only Default: Blocked with LIVE_PLC_WRITE_BLOCKED
  [PASS] Self-Approval Rejected: Blocked with HUMAN_PERMIT_REQUIRED (confirm_live_write ignored)

=== 3. Attack #2: Deny-by-Default Allowlist & E-Stop / Physical Input Locks ===
  [PASS] Empty Allowlist (Default): D202 blocked -> VOR_ADDRESS_NOT_ALLOWLISTED
  [PASS] BPCS/SIS Tag Separation: M10 ("EStop_Safety_Relay_Latch") blocked -> VOR_SAFETY_TAG_BLOCKED
  [PASS] Slew-Rate Guard: D202 750 -> 1150 RPM (delta 400 > max_delta 100) blocked -> VOR_SLEW_RATE_VIOLATION

=== 4. Safe Path: Live-Hydrated Shadow Twin + Human Permit + Double-Spend Defense ===
  [PASS] Shadow-Twin Pre-Flight: CR-EDD576025D7D passed (LIVE_HYDRATED, 6 live PLC points hydrated)
  [PASS] Out-of-Band Human Sign-Off: Minted single-use HMAC-SHA256 permit (expires ...)
  [PASS] Verified Live Write: D202 750 -> 820 RPM (canary readback verified, backup saved)
  [PASS] Concurrent Double-Spend: Duplicate parallel execution blocked (PERMIT_IN_FLIGHT)

=== 5. Post-Write Watchdog Fault -> Freeze-First Kill-Switch ===
  [PASS] Watchdog Fault Trip (M600=true): Action=FREEZE_AND_ALERT -> Plant Kill-Switch ENGAGED (no blind auto-overwrite)

=== 6. SHA-256 Hash-Chained Audit Ledger Verification ===
  [PASS] Audit Ledger Intact: valid=true, entries=18, mode=FROZEN_BY_KILL_SWITCH, head=7b3b753d2c2a8b92...

ALL 6 SAFETY & TOKEN-ECONOMICS CHECKS PASSED in 0.22s.
```

---

## Zero-Trust OT Architecture

AI agents **never** get approval, policy, or kill-switch release tools—enforced both at runtime and mechanically during `npm run lint` by an automated architecture boundary linter (`scripts/lintBoundaries.mjs`).

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                         HTTP / MCP Ingress Layer                           │
│    No wildcard CORS (explicit allowlists only) • Request IDs • JSON API    │
├─────────────────────────────────────┬──────────────────────────────────────┤
│     AI Agent Plane (/mcp, stdio)    │   Human Safety Plane (/api/safety/*) │
│  • 5-tool progressive gateway       │  • Separate human Bearer keys (503   │
│  • Author, simulate, audit, propose │    fail-closed if unconfigured)      │
│  • Structurally CANNOT approve,     │  • Approve / Reject / Policy /       │
│    edit policy, or release E-Stop   │    Kill-Switch / Audit Verify        │
└──────────────────┬──────────────────┴──────────────────┬───────────────────┘
                   │                                     │
                   ▼                                     ▼
┌────────────────────────────────────────────────────────────────────────────┐
│                   8-Lock Serialized OT Execution Gate                      │
│  1. Plant Kill-Switch       5. Deny-by-Default VoR Envelope (post-approval)│
│  2. Strong Signing Secret   6. Live Controller Permissive Bit (e.g. M500)  │
│  3. Strict IPv4 CIDR + DNS  7. Signed Baseline Drift Lock + Auto-Backup    │
│  4. Sync Nonce Lock + Mutex 8. Wire Write -> Canary Readback -> Watchdog   │
└──────────────┬─────────────────────────────────────────┬───────────────────┘
               │                                         │
               ▼                                         ▼
┌──────────────────────────────────────┐ ┌───────────────────────────────────┐
│  Server-Only Safety State (Isolated) │ │  Hardened Modbus TCP Driver       │
│  Stored strictly OUTSIDE /workspace  │ │  • Strict 32-bit IPv4 CIDR math   │
│  • policy.json      • proposals.json │ │  • DNS IP pinning (no rebinding)  │
│  • kill_switch.json • rate_limit.json│ │  • Freeze-first fault watchdog    │
│  • consumed_nonces  • audit_ledger   │ │    (auto-rollback strictly opt-in)│
└──────────────────────────────────────┘ └───────────────────────────────────┘
```

### What Happens When an AI Tries to Break Things

| Scenario | Deterministic Gate Response | Why It Matters |
| --- | --- | --- |
| AI calls `write_device` with `confirm_live_write: true` | `LIVE_PLC_WRITE_BLOCKED` / `HUMAN_PERMIT_REQUIRED` | Self-attested flags are ignored; only a human-signed permit counts. |
| AI writes to an address not explicitly allowlisted | `VOR_ADDRESS_NOT_ALLOWLISTED` | Policy is **deny-by-default** (`allowed_write_addresses: []`). |
| AI tries to write `X0` or an `EStop` / `SIS` tagged coil | `VOR_FORBIDDEN_PHYSICAL_INPUT` / `VOR_SAFETY_TAG_BLOCKED` | Unconditional BPCS/SIS separation even if allowlisted. |
| AI fires two parallel writes with the same permit | `PERMIT_IN_FLIGHT` / `PERMIT_REPLAYED` | Synchronous in-flight nonce reservation + per-target write mutex. |
| Live PLC value drifted after human review | `LIVE_BASELINE_DRIFT_DETECTED` | Signed `baseline_hash` inside the permit blocks stale writes even across restarts. |
| Single engineer spoofs `X-Operator-Id` for dual sign-off | `DUAL_APPROVAL_SAME_ENGINEER` | Tracks hashed credential fingerprints persisted to disk. |
| VFD/pressure fault bit trips right after write | `FREEZE_AND_ALERT` (Kill-Switch engaged) | Never blindly overwrites a tripped machine unless `AUTO_ROLLBACK` is explicitly opted in. |
| AI tries to delete safety state via workspace file tools | Path escape blocked | Governance state lives strictly outside `/workspace`. |

---

## 60-Second Client Quickstart

### 1. Claude Desktop / Cursor / Windsurf (Stdio MCP)

After `npm install && npm run build` (or once published to npm, via `npx -y ispsoft-mcp`):

```json
{
  "mcpServers": {
    "ispsoft": {
      "command": "node",
      "args": ["/absolute/path/to/ispsoft-mcp/dist/stdio.js"]
    }
  }
}
```

### 2. VS Code / Streamable HTTP MCP (`/mcp`)

Start the headless server on port `3000`:

```bash
npm run dev
# Health & manifest: http://localhost:3000/
# Streamable HTTP MCP: http://localhost:3000/mcp
```

```json
{
  "servers": {
    "ispsoft": {
      "type": "http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

### 3. Out-of-Band Human Approval Flow (When Enabling Live Writes)

Live PLC writes stay disabled by default. To enable human-gated live writes on a controlled OT segment, configure separate server environment variables (see `.env.example`):

```bash
export ISPSOFT_LIVE_PLC_WRITES_ENABLED=true
export ISPSOFT_ALLOWED_PLC_HOSTS="192.168.1.50"
export ISPSOFT_PERMIT_SIGNING_SECRET="$(openssl rand -hex 32)"
export ISPSOFT_HUMAN_APPROVER_KEYS="alice:alice-secret,bob:bob-secret"
```

1. **Human engineer sets the explicit allowlist & safety envelope:**
   ```bash
   curl -X PUT http://localhost:3000/api/safety/policy \
     -H "Authorization: Bearer alice-secret" \
     -H "Content-Type: application/json" \
     -d '{"allowed_write_addresses":["D200-D210"],"numeric_limits":{"D202":{"min":0,"max":1200,"max_delta":100}}}'
   ```
2. **AI agent proposes a change** via MCP tool `ispsoft_propose_live_change` (runs static proofs + live-hydrated Shadow-Twin dry run).
3. **Human engineer inspects and signs out-of-band** to mint a short-lived, single-use `permit_token`:
   ```bash
   curl -X POST http://localhost:3000/api/safety/proposals/CR-XXXXXXXXXXXX/approve \
     -H "Authorization: Bearer alice-secret" \
     -H "Content-Type: application/json" \
     -d '{"note":"Verified pump speed trim on skid #4"}'
   ```
4. **Emergency Kill-Switch (freezes all writes + bumps epoch to revoke all permits):**
   ```bash
   curl -X POST http://localhost:3000/api/safety/kill-switch \
     -H "Authorization: Bearer alice-secret" \
     -H "Content-Type: application/json" \
     -d '{"action":"engage","reason":"Operator E-Stop","rollback_last_write":false}'
   ```

---

## Progressive 5-Tool Gateway

Instead of dumping 102 verbose tool schemas (~26,192 tokens) into every LLM prompt, `ispsoft-mcp` defaults to a **5-tool progressive gateway** (~1,015 tokens, **96.12% reduction**):

1. `ispsoft_discover_tools` — BM25 search + on-demand schema hydration across all 102 tools.
2. `ispsoft_invoke` — Invoke any tool with field projection and soft response-token caps.
3. `ispsoft_run_batch` — Chain multi-step PLC workflows server-side (`$step` references + conditional guards).
4. `ispsoft_execute_code` — QuickJS WebAssembly sandbox for deterministic multi-step PLC analysis.
5. `ispsoft_read_artifact` — Paginated reader for oversized dumps spilled to the artifact store.

Need the full raw catalog or a scoped role profile? Pass `?mode=full` or `?mode=profile&toolsets=safety_governance,simulator` on `/mcp` (or set `ISPSOFT_MCP_TOOL_MODE`).

---

## Full Capabilities (102 Tools)

<details>
<summary><strong>Click to expand all 5 engineering domains (DVP / AS / AH series)</strong></summary>

1. **All 5 IEC 61131-3 Languages (`P_Lang=1..5`)**
   - **LD (Ladder):** Rung authoring/editing, raw network patching, ASCII ladder rendering, IL round-trip validation.
   - **ST (Structured Text):** `IF`/`CASE`/`FOR`/`WHILE`/`REPEAT`, arrays, structs/DUTs, `REAL`, standard IEC FBs (`TON`, `TOF`, `TP`, `CTU`, `CTD`, `CTUD`, `R_TRIG`, `F_TRIG`, `SR`, `RS`, `PID_FB`, `SCALE`), multi-instance user FBs/FCs.
   - **IL (Instruction List):** Native DVP/IEC instruction authoring and `.mpu` binary codec.
   - **SFC:** Steps, `Step.X`/`Step.T`, action qualifiers (`N`, `S`, `R`, `P`, `P1`, `P0`, `L`, `D`), divergence/convergence.
   - **FBD / CFC:** Topological DAG + feedback execution of logic, math, comparison, selector, and FB blocks.
2. **Hardware, Retain, Init & Communications**
   - `HWCONFIG` CPU/serial/Ethernet/extension modules (`DVP08XM`, `DVP04AD-E2`, `AS04AD`, etc.), retentive memory ranges (`WARM_RESET`), startup device init tables, PLC Link / Data Exchange, and DVP/AS/AH Modbus PDU planners.
3. **Headless Soft-PLC Simulator, Virtual Plant Twin & Formal Verification**
   - Scan-cycle execution, breakpoints, watch tables, online hot-edit, BFM/CR special I/O simulation, interrupts, trace analytics, closed-loop plant physics, fault injection, logic coverage, double-coil static proofs, adversarial fault fuzzing, and portable `.fat.json` Factory Acceptance Tests.
4. **Commissioning, Migration & Standards Exchange**
   - Atomic project transactions with OCC `expected_content_hash` + backup/rollback, `.mpu` import/export, **PLCopen XML (TC6 2.01)**, CSV symbol/comment exchange, `DVP <-> AS <-> AH` model migration, DOPSoft/Ignition HMI tag exports (with CSV formula guard), and HTML/Markdown commissioning handover packs.
5. **Zero-Trust OT Safety Control Plane & Live Modbus TCP**
   - Pure-Node Modbus TCP client & loopback Soft-PLC Modbus slave, deny-by-default NAMUR VoR policy, live-hydrated Shadow-Twin verifier (`LIVE_HYDRATED` vs `ISOLATED_LOGIC_ONLY`), two-person dual-key approval with credential anti-spoofing, freeze-first fault watchdog, persistent kill-switch, local SHA-256 hash-chained audit ledger, and MOC compliance dossier export.

</details>

---

## Honest Scope: Simulated vs. Field Hardware

Senior PLC engineers deserve straight answers:

- **100% Verified in Automated CI:** `.isp` / `.mpu` container parsing and authoring, all 5 IEC languages in the built-in Soft-PLC, static proofs, FAT harness, QuickJS Code Mode, progressive gateway, Modbus TCP wire codec (MBAP + FC01/02/03/05/06/15/16) against the loopback Soft-PLC slave, and all 8 Zero-Trust OT safety locks (including concurrent double-spend races and restart persistence).
- **Field Hardware Prerequisites:** Connecting to a physical Delta DVP/AS/AH PLC over Modbus TCP requires explicit network allowlisting (`ISPSOFT_ALLOWED_PLC_HOSTS`), strong `ISPSOFT_PERMIT_SIGNING_SECRET` (≥32 chars), out-of-band human credentials, and an explicit `allowed_write_addresses` policy. Modbus TCP itself is cleartext—always isolate behind an IEC 62443 OT zone conduit (VPN/WireGuard/firewall) and never bypass hardware SIL/SIS safety relays.
- **Audit Scope:** The built-in `audit_ledger.ndjson` is a **local hash-chained file** (`attestation_scope: "local_file_hash_chain"`). It detects in-place record tampering, not full-disk root wipes—for regulated plants, ship ledger lines to an external WORM/SIEM collector.

---

## Development, Testing & Verification

```bash
npm install
npm run build        # Compile TypeScript -> dist/
npm run lint         # tsc --noEmit + OT Architecture Boundary Linter (5 invariant rules)
npm test             # Run all 8 test suites (60 unit, integration & concurrency tests)
npm run demo         # Run 60-second Zero-Trust OT & token-economics live proof
npm pack --dry-run   # Inspect clean npm publish tarball
```

---

## GitHub & MCP Registry Launch Checklist

When pushing this repository to GitHub, set these metadata fields so engineers and MCP directories can actually find it:

- **GitHub Description:** `Zero-Trust OT MCP server for Delta ISPSoft PLCs (DVP/AS/AH) — 5-tool progressive gateway (96% fewer tokens), Soft-PLC simulator, and human-permit-gated Modbus TCP safety plane.`
- **GitHub Topics:** `mcp`, `mcp-server`, `model-context-protocol`, `plc`, `delta-plc`, `ispsoft`, `modbus-tcp`, `iec-61131-3`, `ot-security`, `industrial-automation`, `soft-plc`, `zero-trust`
- **Publish to npm:** `npm publish` (runs `prepublishOnly`: build + boundary lint + all 60 tests automatically)
- **Submit to Directories:** Smithery, Glama, PulseMCP, `awesome-mcp-servers`, and share the 0.2s `npm run demo` output on `r/PLC` and Hacker News (`Show HN: Zero-Trust OT Safety Plane for AI + Delta PLCs`).

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
