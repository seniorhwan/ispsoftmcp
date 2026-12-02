# Modbus Register & Coil Map — PumpSkid_E2E (ES2)

- **Project Path**: `/workspace/PumpSkid_E2E.isp`
- **Project Content Hash**: `isp:sha256:524183a8523199248b5396265057ce2315ebe5883f32b22507f8073a0f54ceb3`
- **Mapped Tags**: 30

| PLC Device | Tag Name | Type | Access | FC | PDU (Dec) | PDU (Hex) | 1-Based Ref | Retain | Description |
|---|---|---|---|---|---|---|---|---|---|
| `D0` | LEVEL_RAW | INT | RW | FC03 | 4096 | `0x1000` | `404097` | No | Tank_Level_Raw_4_20mA |
| `D1` | PUMP1_Fault_Code | INT | RW | FC03 | 4097 | `0x1001` | `404098` | No | PUMP1.Fault_Code |
| `D2` | PUMP1_FB_Timer | INT | RW | FC03 | 4098 | `0x1002` | `404099` | No | PUMP1.FB_Timer |
| `D3` | LT101_Eng_Out | INT | RW | FC03 | 4099 | `0x1003` | `404100` | No | LT101.Eng_Out |
| `D200` | FLOW_KP_REAL | REAL | RW | FC03 | 4296 | `0x10C8` | `404297` | Yes | 32-bit REAL gain |
| `D202` | BATCH_SP | INT | RW | FC03 | 4298 | `0x10CA` | `404299` | Yes | Batch Setpoint Retain |
| `D203` | PUMP1_Run_Count | INT | RW | FC03 | 4299 | `0x10CB` | `404300` | Yes | PUMP1.Run_Count |
| `M0` | PUMP1_Auto_Cmd | BOOL | RW | FC01 | 2048 | `0x0800` | `002049` | No | PUMP1.Auto_Cmd |
| `M1` | PUMP1_Interlock_OK | BOOL | RW | FC01 | 2049 | `0x0801` | `002050` | No | PUMP1.Interlock_OK |
| `M2` | PUMP_CMD_REQ | BOOL | RW | FC01 | 2050 | `0x0802` | `002051` | No | Pre-interlock request for PUMP_CMD (Y0) |
| `M3` | PUMP1_Fault | BOOL | RW | FC01 | 2051 | `0x0803` | `002052` | No | PUMP1.Fault |
| `M4` | PUMP1_Man_Latch | BOOL | RW | FC01 | 2052 | `0x0804` | `002053` | No | PUMP1.Man_Latch |
| `M5` | LT101_Sensor_Fault | BOOL | RW | FC01 | 2053 | `0x0805` | `002054` | No | LT101.Sensor_Fault |
| `M6` | LT101_Alarm_HH | BOOL | RW | FC01 | 2054 | `0x0806` | `002055` | No | LT101.Alarm_HH |
| `M7` | LT101_Alarm_H | BOOL | RW | FC01 | 2055 | `0x0807` | `002056` | No | LT101.Alarm_H |
| `M8` | LT101_Alarm_L | BOOL | RW | FC01 | 2056 | `0x0808` | `002057` | No | LT101.Alarm_L |
| `M9` | LT101_Alarm_LL | BOOL | RW | FC01 | 2057 | `0x0809` | `002058` | No | LT101.Alarm_LL |
| `X0` | START_PB | BOOL | RO | FC02 | 1024 | `0x0400` | `101025` | No | Start_PB |
| `X1` | STOP_PB | BOOL | RO | FC02 | 1025 | `0x0401` | `101026` | No | Stop_PB |
| `X2` | ESTOP_TRIP | BOOL | RO | FC02 | 1026 | `0x0402` | `101027` | No | EStop_Trip |
| `X3` | PUMP_RUN_FB | BOOL | RO | FC02 | 1027 | `0x0403` | `101028` | No | Pump_Run_FB |
| `X4` | PUMP_OL_TRIP | BOOL | RO | FC02 | 1028 | `0x0404` | `101029` | No | Pump_Overload |
| `X5` | RESET_PB | BOOL | RO | FC02 | 1029 | `0x0405` | `101030` | No | Fault_Reset_PB |
| `X6` | VALVE_OPEN_LS | BOOL | RO | FC02 | 1030 | `0x0406` | `101031` | No | Valve_Open_LS |
| `X7` | VALVE_CLOSE_LS | BOOL | RO | FC02 | 1031 | `0x0407` | `101032` | No | Valve_Close_LS |
| `X10` | AUX_SW_1 | BOOL | RO | FC02 | 1032 | `0x0408` | `101033` | No | Aux_Switch_Octal_X10 |
| `X11` | AUX_SW_2 | BOOL | RO | FC02 | 1033 | `0x0409` | `101034` | No | Aux_Switch_Octal_X11 |
| `Y0` | PUMP_CMD | BOOL | RW | FC01 | 1280 | `0x0500` | `001281` | No | Pump_Motor_Cmd |
| `Y1` | VALVE_CMD | BOOL | RW | FC01 | 1281 | `0x0501` | `001282` | No | Inlet_Valve_Cmd |
| `Y2` | ALARM_HORN | BOOL | RW | FC01 | 1282 | `0x0502` | `001283` | No | Alarm_Horn |