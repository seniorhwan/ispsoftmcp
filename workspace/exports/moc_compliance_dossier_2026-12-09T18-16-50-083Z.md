# OT Safety & Management of Change (MOC) Compliance Dossier

- **Plant**: Delta Pump Station #4
- **Auditor**: IEC 62443 Auditor
- **Generated At**: 2026-12-09T18:16:50.083Z
- **Dossier SHA-256**: `83ccb56135cb464235b4ff5188b02cd2024f101f10d05c84e1c4ffbbd00a2dcb`
- **Effective Write Mode**: `HUMAN_PERMIT_GATED`
- **Kill-Switch Active**: `false`
- **Audit Ledger Chain Valid**: `true` (13 entries, scope=`local_file_hash_chain`, head `ebc0cb94360aab2b...`)

## Active Deny-by-Default NAMUR VoR Safety Policy
- Allowed Writable Addresses: D202
- Forbidden Safety Zones: (Physical inputs X*/I* + SIS comment patterns enforced unconditionally)
- Engineering Numeric Clamps: 0
- Live Permissive Gate: Not configured
- Watchdog Action: `FREEZE_AND_ALERT` (0 monitored fault rules)
- Dual-Key Two-Person Approval Required: None

## Recent Change Proposals (2)
- **CR-7B10CCA94D5B** [REVOKED] 127.0.0.1:19388/unit:1 D202: [815] -> [820] (twin: ISOLATED_LOGIC_ONLY, approvers: lead_eng)
- **CR-1B6A00B773A3** [EXECUTED] 127.0.0.1:19388/unit:1 D202: [750] -> [815] (twin: LIVE_HYDRATED, approvers: lead_eng)
