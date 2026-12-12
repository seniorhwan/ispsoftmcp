# Zero-Trust OT Live PLC Safety Playbook

Follow this exact sequence whenever a user asks to inspect or change values on a live Delta PLC over Modbus TCP.

## 1. Check Safety Posture First (Read-Only)
Invoke `ispsoft_safety_status` to verify:
- Whether `effective_live_write_mode` is `READ_ONLY`, `GATED_LIVE_WRITES_ACTIVE`, or `FROZEN_BY_KILL_SWITCH`.
- Which PLC addresses are allowlisted in `allowed_write_addresses` (empty `[]` by default = deny-by-default).
- Whether a plant kill-switch is currently engaged.

## 2. Read Live PLC Values Safely
Invoke `ispsoft_modbus_tcp_client` with `action: "read_device"` (read-only, always permitted for hosts inside `ISPSOFT_ALLOWED_PLC_HOSTS`). Never request write permissions if the user only asked for diagnostics or monitoring.

## 3. Create a Shadow-Twin Verified Change Proposal
Invoke `ispsoft_propose_live_change` with:
- `host`, `port`, `unit_id`
- `device` (e.g., `D202`) and `value` (or `values`)
- `reason` (clear engineering justification for the MOC audit log)
- `project_path` (workspace `.isp` path so the server hydrates the Soft-PLC Shadow Twin from live PLC registers and checks safety invariants before issuing a proposal ID)

If the proposal is rejected by the Value-of-Risk (VOR) policy (`VOR_ADDRESS_NOT_ALLOWLISTED`, `VOR_SAFETY_TAG_BLOCKED`, `VOR_SLEW_RATE_VIOLATION`, `VOR_RANGE_VIOLATION`, or `SHADOW_TWIN_INVARIANT_VIOLATION`), **report the exact block reason to the human engineer**—do not try to circumvent it by writing to adjacent registers or disabling checks.

## 4. Hand Off to Out-of-Band Human Sign-Off
AI agents have zero authority to approve proposals. Present the `proposal_id`, before/after delta, and Shadow-Twin verification summary to the human engineer along with the out-of-band approval endpoint:

```bash
curl -X POST http://localhost:3000/api/safety/proposals/<PROPOSAL_ID>/approve \
  -H "Authorization: Bearer $ISPSOFT_HUMAN_APPROVER_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"note": "Verified pump clearance on SCADA"}'
```

## 5. Execute Once With the Single-Use Permit
Once the human provides the signed `permit_token`, invoke `ispsoft_modbus_tcp_client` with `action: "write_device"` and `permit_token` (strictly single-use, bound to exact target, device, values, and kill-switch epoch).

## 6. If the Post-Write Watchdog Trips
Under the default `FREEZE_AND_ALERT` policy, a post-write fault bit trip engages the plant kill-switch without blindly overwriting the PLC. Immediately notify the human operator with the backup path (`pre_write_backup_path`) and audit status (`ispsoft_export_moc_dossier`); never attempt further writes until a human inspects the equipment and releases the kill-switch out-of-band.
