# Common `ispsoft-mcp` Tool Recipes

## Recipe 1: Audit & Profile an Existing `.isp` Project (Single Turn via Batch)
Use `ispsoft_run_batch` to inspect, statically verify, simulate, and profile a project in one round-trip:

```json
{
  "tool": "ispsoft_run_batch",
  "arguments": {
    "steps": [
      { "id": "overview", "tool": "ispsoft_get_project_overview", "args": { "project_path": "/workspace/sample_es2.isp" } },
      { "id": "compile", "tool": "ispsoft_static_check_and_compile", "args": { "project_path": "/workspace/sample_es2.isp" } },
      { "id": "sim", "tool": "ispsoft_sim_start", "args": { "project_path": "/workspace/sample_es2.isp", "scan_interval_ms": 50 } },
      { "id": "diag", "tool": "ispsoft_sim_diagnostics", "args": { "session_id": "$sim.session_id", "sample_cycles": 10 } },
      { "id": "close", "tool": "ispsoft_sim_control", "args": { "session_id": "$sim.session_id", "action": "CLOSE" } }
    ]
  }
}
```

## Recipe 2: Safe Ladder (LD) Interlock Edit With OCC Hash Check
1. Discover exact schemas: `ispsoft_discover_tools` with `query: "edit ld rungs validate il"`, `hydrate_top: 2`.
2. Read the current POU & `project_content_hash` via `ispsoft_invoke` (`tool: "ispsoft_read_pou"`).
3. Validate new IL syntax via `ispsoft_invoke` (`tool: "ispsoft_validate_il"`).
4. Preview with `dry_run: true` and `expected_content_hash` via `ispsoft_invoke` (`tool: "ispsoft_edit_ld_rungs"`).
5. Commit (`dry_run: false`) and verify interlock behavior in Soft-PLC (`ispsoft_sim_run_sequence`).

## Recipe 3: Closed-Loop Multi-Step Verification in QuickJS-WASM
Use `ispsoft_execute_code` when you want to assert dozens of I/O combinations and return only a compact pass/fail table:

```js
const sim = call('ispsoft_sim_start', { project_path: '/workspace/sample_es2.isp', scan_interval_ms: 20 });
try {
  const seq = call('ispsoft_sim_run_sequence', {
    session_id: sim.session_id,
    steps: [
      { name: 'idle', cycles: 2, expect: { Y0: false } },
      { name: 'start', force: { bits: { X0: true } }, cycles: 2, expect: { Y0: true } }
    ]
  });
  return { passed: seq.passed, failed_steps: seq.failed_steps };
} finally {
  call('ispsoft_sim_control', { session_id: sim.session_id, action: 'CLOSE' });
}
```

## Recipe 4: Export & Download Complete PLC Engineering PDF Dossier
Generate a multi-section PDF with software-rendered vector Ladder Diagrams, variables, cross-references, HWCONFIG, Modbus map, and static audit:

```json
{
  "tool": "ispsoft_invoke",
  "arguments": {
    "tool": "ispsoft_export_project_pdf",
    "args": {
      "project_path": "/workspace/sample_es2.isp",
      "author": "Controls Engineering",
      "plant_area": "Pump Skid 01"
    }
  }
}
```

Download the generated PDF through any of three channels:
- **Workspace File**: Saved at `pdf_path` (e.g. `/workspace/reports/sample_es2_documentation.pdf`) — retrieve binary over pure MCP via `ispsoft_manage_workspace_files` (`action: "download_base64"`), or pass `include_base64: true`.
- **MCP Binary Resource**: `resources/read` on `ispsoft://projects/sample_es2.isp/documentation.pdf` (`mimeType: "application/pdf"`, `blob: "<base64>"`).
- **Direct HTTP Download**: `GET /api/projects/pdf?path=/workspace/sample_es2.isp` or `GET /api/projects/download?path=/workspace/reports/sample_es2_documentation.pdf`.
