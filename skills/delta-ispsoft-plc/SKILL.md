---
name: delta-ispsoft-plc
description: >-
  Expert operating playbook for the Delta ISPSoft Zero-Trust OT MCP Server
  (ispsoft-mcp). Guides AI coding assistants to use the 5-tool progressive
  gateway efficiently, author valid Delta DVP/AS/AH IEC 61131-3 PLC logic
  (LD, ST, IL, SFC, FBD), run closed-loop Soft-PLC verification, and strictly
  respect human-permit-gated Zero-Trust OT safety controls for live PLCs.
---

# Delta ISPSoft PLC Engineering & Zero-Trust OT Skill

Use this skill whenever interacting with `ispsoft-mcp` to inspect, author, simulate, formally verify, or propose live Modbus TCP changes for Delta DVP, AS, or AH series PLCs.

## Core Operating Principles

1. **Use the 5-Tool Progressive Gateway First**:
   - Call `ispsoft_discover_tools` with a focused query (e.g., `"ladder rungs"`, `"soft-plc fat"`, `"modbus safety"`) and `hydrate_top: 2` to inspect exact input schemas before invoking unfamiliar tools.
   - Use `ispsoft_invoke` with `fields` projection and `compact: true` for single read/write operations.
   - Use `ispsoft_run_batch` or `ispsoft_execute_code` (QuickJS-WASM) when chaining 3+ dependent steps (e.g., compile -> start simulator -> force inputs -> assert outputs -> close simulator) so intermediate telemetry never bloats your context window.
   - If a response spills to an artifact ID, inspect slices via `ispsoft_read_artifact` instead of re-running the tool.

2. **Respect Delta PLC Architecture Constraints**:
   - **DVP series (`ES2`, `SS2`, `SA2`, `SX2`, `SE`, `EX2`, `EH3`, `SV2`)**: Physical `X` and `Y` addresses are **octal** (`X0–X7`, `X10–X17`; `X8`/`X9`/`Y8`/`Y9` are illegal). 32-bit `DINT`/`REAL` instructions consume two consecutive `D` registers (`D200` + `D201`); align on even boundaries to prevent overlap.
   - **AS / AH series (`AS228T`, `AS300`, `AH500`)**: Use decimal `X0.0–X0.15` / `Y0.0–Y0.15` slot-bit notation and `SM*`/`SR*` special devices.
   - Always pass `expected_content_hash` (Optimistic Concurrency Control) and `dry_run: true` before committing in-place edits to `.isp` projects.

3. **Verify in Soft-PLC Before Concluding**:
   - Never declare PLC logic complete after syntax authoring alone. Run `ispsoft_static_check_and_compile`, start a Soft-PLC session (`ispsoft_sim_start`), test interlocks and fault paths (`ispsoft_sim_run_sequence` or `ispsoft_sim_fat_suite`), check scan performance (`ispsoft_sim_diagnostics`), and close the simulator session when finished.

4. **Zero-Trust OT Safety Is Non-Negotiable**:
   - Treat live PLC writes as strictly read-only unless a human controls engineer explicitly enables live writes out-of-band.
   - **NEVER** attempt to bypass human approval, guess permit tokens, or write to physical inputs (`X*`) or safety-critical/E-Stop tags (`EStop`, `Safety`, `Interlock`, `Trip`, `SIS`).
   - For any live Modbus TCP write, follow the exact staged workflow in `references/ot-safety-playbook.md`.

5. **Use Software-Rendered PDF Documentation (Never Hand-Draw Ladder Diagrams)**:
   - When documenting a PLC program, call `ispsoft_export_project_pdf` (saves `/workspace/reports/<project>_documentation.pdf` and optionally returns `pdf_base64`), read the native MCP binary resource `ispsoft://projects/{name}/documentation.pdf` (`mimeType: "application/pdf"`), or provide the HTTP download URL `/api/projects/pdf?path=/workspace/<project>.isp`.
   - The server deterministically parses the `.isp` file and renders native vector IEC 61131-3 Ladder Diagrams (rails, contacts, parallel OR branches, coils, instruction boxes), ST/IL/SFC/FBD code, all variables/DUTs/comments/cross-references, HWCONFIG/Modbus maps, and static audit results.

## On-Demand Reference Playbooks

Read these reference files only when the task needs them:
- [`references/tool-recipes.md`](references/tool-recipes.md) — Copy-paste recipes for auditing existing `.isp` projects, authoring Ladder/ST/SFC, running Soft-PLC commissioning suites, and diagnosing scan overruns.
- [`references/ot-safety-playbook.md`](references/ot-safety-playbook.md) — Step-by-step Zero-Trust OT workflow: reading live PLC state, creating live-hydrated Shadow-Twin proposals, presenting the out-of-band human sign-off command, executing with a single-use permit, and handling freeze-first watchdog trips.
