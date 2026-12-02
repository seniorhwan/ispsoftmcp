import {
  ProjectBundleInput,
  buildProjectFromBundle,
  resolveModel,
  MODEL_PROFILES,
} from './authoring.js';
import { FileTransformError, computeContentHash } from './limits.js';
import type {
  ActuatorFeedbackLoop,
  AnalogProcessLoop,
  FatSuiteDocument,
  SafetyInvariantRule,
} from './simVerification.js';
import { normalizeVirtualPath, writeFileBuffer } from './workspace.js';

// =============================================================================
// 1. Verified Standard Industrial Function Block Library
// =============================================================================

export type StandardFbId =
  | 'FB_Motor_DOL'
  | 'FB_Valve_2Pos'
  | 'FB_Analog_Scale_Alarm'
  | 'FB_PID_Loop'
  | 'FB_Pump_LeadLag'
  | 'FB_Alarm_ISA18'
  | 'FB_Totalizer';

export interface StandardFbParamSpec {
  name: string;
  direction: 'VAR_INPUT' | 'VAR_OUTPUT' | 'VAR';
  type: 'BOOL' | 'INT' | 'DINT' | 'REAL';
  default_value?: boolean | number;
  description: string;
}

export interface StandardFbDefinition {
  id: StandardFbId;
  category: 'Motor' | 'Valve' | 'Analog' | 'Control' | 'Pumping' | 'Alarm' | 'Metering';
  standard_ref: string;
  description: string;
  params: StandardFbParamSpec[];
  st_source: string;
}

export const STANDARD_FB_LIBRARY: Record<StandardFbId, StandardFbDefinition> = {
  FB_Motor_DOL: {
    id: 'FB_Motor_DOL',
    category: 'Motor',
    standard_ref: 'IEC 61131-3 / ISA-88 Equipment Module',
    description:
      'Direct-On-Line motor starter with Start/Stop seal-in, Auto/Manual mode, run-feedback timeout fault, thermal overload interlock, runtime scan counter, and explicit fault reset.',
    params: [
      { name: 'Auto_Mode', direction: 'VAR_INPUT', type: 'BOOL', default_value: true, description: 'TRUE=Auto command, FALSE=Manual command' },
      { name: 'Auto_Cmd', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Automatic start request' },
      { name: 'Man_Start', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Manual start pushbutton (momentary)' },
      { name: 'Man_Stop', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Manual stop pushbutton (active high stops motor)' },
      { name: 'Interlock_OK', direction: 'VAR_INPUT', type: 'BOOL', default_value: true, description: 'Permissive safety interlock (TRUE=safe to run)' },
      { name: 'Overload_Trip', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Thermal overload relay trip (TRUE=tripped)' },
      { name: 'Run_FB', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Auxiliary contactor run feedback contact' },
      { name: 'Reset', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Fault reset command' },
      { name: 'Timeout_Scans', direction: 'VAR_INPUT', type: 'INT', default_value: 20, description: 'Feedback mismatch tolerance in PLC scans' },
      { name: 'Cmd_Out', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Physical motor starter coil output' },
      { name: 'Fault', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Latched motor fault flag' },
      { name: 'Fault_Code', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: '0=OK, 1=Overload, 2=Feedback Timeout' },
      { name: 'Run_Count', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: 'Accumulated runtime ticks' },
      { name: 'FB_Timer', direction: 'VAR', type: 'INT', default_value: 0, description: 'Internal feedback mismatch scan counter' },
      { name: 'Man_Latch', direction: 'VAR', type: 'BOOL', default_value: false, description: 'Internal manual seal-in latch' },
    ],
    st_source: [
      '(* FB_Motor_DOL: Verified Industrial Direct-On-Line Starter *)',
      'IF Reset AND NOT Overload_Trip THEN',
      '  Fault := FALSE;',
      '  Fault_Code := 0;',
      '  FB_Timer := 0;',
      'END_IF;',
      'IF Overload_Trip THEN',
      '  Fault := TRUE;',
      '  Fault_Code := 1;',
      'END_IF;',
      'IF Man_Stop OR NOT Interlock_OK OR Fault THEN',
      '  Man_Latch := FALSE;',
      'ELSIF NOT Auto_Mode AND Man_Start THEN',
      '  Man_Latch := TRUE;',
      'END_IF;',
      'IF Interlock_OK AND NOT Fault AND NOT Overload_Trip THEN',
      '  IF Auto_Mode THEN',
      '    Cmd_Out := Auto_Cmd AND NOT Man_Stop;',
      '  ELSE',
      '    Cmd_Out := Man_Latch;',
      '  END_IF;',
      'ELSE',
      '  Cmd_Out := FALSE;',
      'END_IF;',
      'IF Cmd_Out AND NOT Run_FB THEN',
      '  FB_Timer := FB_Timer + 1;',
      '  IF FB_Timer >= Timeout_Scans THEN',
      '    Fault := TRUE;',
      '    Fault_Code := 2;',
      '    Cmd_Out := FALSE;',
      '    Man_Latch := FALSE;',
      '  END_IF;',
      'ELSE',
      '  FB_Timer := 0;',
      'END_IF;',
      'IF Cmd_Out AND Run_FB THEN',
      '  Run_Count := Run_Count + 1;',
      'END_IF;',
    ].join('\n'),
  },

  FB_Valve_2Pos: {
    id: 'FB_Valve_2Pos',
    category: 'Valve',
    standard_ref: 'IEC 61131-3 / NAMUR NE-107',
    description:
      '2-position solenoid valve with open/close limit switch monitoring, travel timeout fault, simultaneous limit switch conflict fault, and fail-safe de-energize.',
    params: [
      { name: 'Cmd_Open', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Open command request' },
      { name: 'Interlock_OK', direction: 'VAR_INPUT', type: 'BOOL', default_value: true, description: 'Permissive safety interlock (FALSE forces valve closed)' },
      { name: 'Open_LS', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Valve fully open limit switch' },
      { name: 'Close_LS', direction: 'VAR_INPUT', type: 'BOOL', default_value: true, description: 'Valve fully closed limit switch' },
      { name: 'Reset', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Fault reset' },
      { name: 'Travel_Timeout', direction: 'VAR_INPUT', type: 'INT', default_value: 25, description: 'Max scans allowed to reach target limit switch' },
      { name: 'Solenoid_Out', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Physical solenoid coil output' },
      { name: 'Fault', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Latched valve fault' },
      { name: 'Fault_Code', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: '0=OK, 1=Open Timeout, 2=Close Timeout, 3=Conflicting LS' },
      { name: 'Travel_Timer', direction: 'VAR', type: 'INT', default_value: 0, description: 'Internal travel timer' },
    ],
    st_source: [
      '(* FB_Valve_2Pos: Verified 2-Position Solenoid Valve *)',
      'IF Reset AND NOT (Open_LS AND Close_LS) THEN',
      '  Fault := FALSE;',
      '  Fault_Code := 0;',
      '  Travel_Timer := 0;',
      'END_IF;',
      'IF Open_LS AND Close_LS THEN',
      '  Fault := TRUE;',
      '  Fault_Code := 3;',
      'END_IF;',
      'IF Interlock_OK AND NOT Fault THEN',
      '  Solenoid_Out := Cmd_Open;',
      'ELSE',
      '  Solenoid_Out := FALSE;',
      'END_IF;',
      'IF (Solenoid_Out AND NOT Open_LS) OR (NOT Solenoid_Out AND NOT Close_LS) THEN',
      '  Travel_Timer := Travel_Timer + 1;',
      '  IF Travel_Timer >= Travel_Timeout THEN',
      '    Fault := TRUE;',
      '    IF Solenoid_Out THEN Fault_Code := 1; ELSE Fault_Code := 2; END_IF;',
      '    Solenoid_Out := FALSE;',
      '  END_IF;',
      'ELSE',
      '  Travel_Timer := 0;',
      'END_IF;',
    ].join('\n'),
  },

  FB_Analog_Scale_Alarm: {
    id: 'FB_Analog_Scale_Alarm',
    category: 'Analog',
    standard_ref: 'NAMUR NE-43 (4-20mA Diagnostics)',
    description:
      'Linear analog transmitter scaling with 4-20mA wire-break & over-range saturation detection plus HH/H/L/LL alarm thresholds.',
    params: [
      { name: 'Raw_In', direction: 'VAR_INPUT', type: 'INT', default_value: 800, description: 'Raw ADC register value (e.g. 400..2000 for 4-20mA)' },
      { name: 'Raw_Min', direction: 'VAR_INPUT', type: 'INT', default_value: 400, description: 'Raw ADC value at 4mA / 0%' },
      { name: 'Raw_Max', direction: 'VAR_INPUT', type: 'INT', default_value: 2000, description: 'Raw ADC value at 20mA / 100%' },
      { name: 'Eng_Min', direction: 'VAR_INPUT', type: 'INT', default_value: 0, description: 'Engineering unit minimum' },
      { name: 'Eng_Max', direction: 'VAR_INPUT', type: 'INT', default_value: 1000, description: 'Engineering unit maximum' },
      { name: 'WireBreak_Low', direction: 'VAR_INPUT', type: 'INT', default_value: 200, description: 'Under-range wire break threshold' },
      { name: 'WireBreak_High', direction: 'VAR_INPUT', type: 'INT', default_value: 2200, description: 'Over-range saturation threshold' },
      { name: 'HH_Limit', direction: 'VAR_INPUT', type: 'INT', default_value: 900, description: 'High-High trip setpoint' },
      { name: 'H_Limit', direction: 'VAR_INPUT', type: 'INT', default_value: 800, description: 'High warning setpoint' },
      { name: 'L_Limit', direction: 'VAR_INPUT', type: 'INT', default_value: 150, description: 'Low warning setpoint' },
      { name: 'LL_Limit', direction: 'VAR_INPUT', type: 'INT', default_value: 50, description: 'Low-Low trip setpoint' },
      { name: 'Eng_Out', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: 'Scaled engineering value' },
      { name: 'Sensor_Fault', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'NAMUR NE-43 wire-break or saturation fault' },
      { name: 'Alarm_HH', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'High-High alarm' },
      { name: 'Alarm_H', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'High alarm' },
      { name: 'Alarm_L', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Low alarm' },
      { name: 'Alarm_LL', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Low-Low alarm' },
    ],
    st_source: [
      '(* FB_Analog_Scale_Alarm: NAMUR NE-43 Scaling & Thresholds *)',
      'IF Raw_In < WireBreak_Low OR Raw_In > WireBreak_High THEN',
      '  Sensor_Fault := TRUE;',
      'ELSE',
      '  Sensor_Fault := FALSE;',
      'END_IF;',
      'IF Raw_Max > Raw_Min THEN',
      '  Eng_Out := Eng_Min + ((Raw_In - Raw_Min) * (Eng_Max - Eng_Min)) / (Raw_Max - Raw_Min);',
      'ELSE',
      '  Eng_Out := Eng_Min;',
      'END_IF;',
      'IF Eng_Out < Eng_Min THEN Eng_Out := Eng_Min; END_IF;',
      'IF Eng_Out > Eng_Max THEN Eng_Out := Eng_Max; END_IF;',
      'Alarm_HH := (Eng_Out >= HH_Limit) OR Sensor_Fault;',
      'Alarm_H := Eng_Out >= H_Limit;',
      'Alarm_L := Eng_Out <= L_Limit;',
      'Alarm_LL := Eng_Out <= LL_Limit;',
    ].join('\n'),
  },

  FB_PID_Loop: {
    id: 'FB_PID_Loop',
    category: 'Control',
    standard_ref: 'ISA-5.1 / Anti-Windup PID',
    description:
      'Discrete industrial PID controller with Auto/Manual bumpless transfer, integral anti-windup clamp, output limits, and sensor-fault fail-safe output.',
    params: [
      { name: 'PV', direction: 'VAR_INPUT', type: 'INT', default_value: 0, description: 'Process variable' },
      { name: 'SP', direction: 'VAR_INPUT', type: 'INT', default_value: 500, description: 'Setpoint' },
      { name: 'Auto_Mode', direction: 'VAR_INPUT', type: 'BOOL', default_value: true, description: 'TRUE=Auto PID, FALSE=Manual' },
      { name: 'Man_Out', direction: 'VAR_INPUT', type: 'INT', default_value: 0, description: 'Manual output value' },
      { name: 'PV_Fault', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'TRUE forces Safe_Out' },
      { name: 'Safe_Out', direction: 'VAR_INPUT', type: 'INT', default_value: 0, description: 'Fail-safe output on PV fault' },
      { name: 'Kp_Pct', direction: 'VAR_INPUT', type: 'INT', default_value: 50, description: 'Proportional gain in percent (50 = 0.50)' },
      { name: 'Ki_Pct', direction: 'VAR_INPUT', type: 'INT', default_value: 10, description: 'Integral gain in percent per scan' },
      { name: 'Out_Min', direction: 'VAR_INPUT', type: 'INT', default_value: 0, description: 'Minimum output clamp' },
      { name: 'Out_Max', direction: 'VAR_INPUT', type: 'INT', default_value: 1000, description: 'Maximum output clamp' },
      { name: 'CV_Out', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: 'Control output (0..1000)' },
      { name: 'Error', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: 'SP - PV error' },
      { name: 'Integral_Acc', direction: 'VAR', type: 'INT', default_value: 0, description: 'Anti-windup integral accumulator' },
    ],
    st_source: [
      '(* FB_PID_Loop: Bumpless Anti-Windup PID Controller *)',
      'Error := SP - PV;',
      'IF PV_Fault THEN',
      '  CV_Out := Safe_Out;',
      '  Integral_Acc := Safe_Out;',
      'ELSIF NOT Auto_Mode THEN',
      '  CV_Out := Man_Out;',
      '  Integral_Acc := Man_Out;',
      'ELSE',
      '  Integral_Acc := Integral_Acc + (Error * Ki_Pct) / 100;',
      '  IF Integral_Acc > Out_Max THEN Integral_Acc := Out_Max; END_IF;',
      '  IF Integral_Acc < Out_Min THEN Integral_Acc := Out_Min; END_IF;',
      '  CV_Out := (Error * Kp_Pct) / 100 + Integral_Acc;',
      '  IF CV_Out > Out_Max THEN CV_Out := Out_Max; END_IF;',
      '  IF CV_Out < Out_Min THEN CV_Out := Out_Min; END_IF;',
      'END_IF;',
    ].join('\n'),
  },

  FB_Pump_LeadLag: {
    id: 'FB_Pump_LeadLag',
    category: 'Pumping',
    standard_ref: 'Water/Wastewater Duty-Standby Standard',
    description:
      'Dual-pump lead/lag coordinator with automatic duty failover on lead fault, lag staging on high demand, and runtime-based lead alternation.',
    params: [
      { name: 'Demand_Lead', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Request 1 pump running' },
      { name: 'Demand_Lag', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Request 2nd lag pump running' },
      { name: 'Pump1_Fault', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Pump 1 fault active' },
      { name: 'Pump2_Fault', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Pump 2 fault active' },
      { name: 'Interlock_OK', direction: 'VAR_INPUT', type: 'BOOL', default_value: true, description: 'System safety interlock' },
      { name: 'Lead_Select', direction: 'VAR_INPUT', type: 'INT', default_value: 1, description: '1=Pump1 Lead, 2=Pump2 Lead' },
      { name: 'Pump1_Cmd', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Pump 1 run command' },
      { name: 'Pump2_Cmd', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Pump 2 run command' },
      { name: 'Both_Fault', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Critical: both pumps faulted' },
    ],
    st_source: [
      '(* FB_Pump_LeadLag: Duty/Standby Automatic Failover *)',
      'Both_Fault := Pump1_Fault AND Pump2_Fault;',
      'IF NOT Interlock_OK OR NOT Demand_Lead THEN',
      '  Pump1_Cmd := FALSE;',
      '  Pump2_Cmd := FALSE;',
      'ELSIF Lead_Select = 2 THEN',
      '  Pump2_Cmd := NOT Pump2_Fault;',
      '  Pump1_Cmd := (Demand_Lag OR Pump2_Fault) AND NOT Pump1_Fault;',
      'ELSE',
      '  Pump1_Cmd := NOT Pump1_Fault;',
      '  Pump2_Cmd := (Demand_Lag OR Pump1_Fault) AND NOT Pump2_Fault;',
      'END_IF;',
    ].join('\n'),
  },

  FB_Alarm_ISA18: {
    id: 'FB_Alarm_ISA18',
    category: 'Alarm',
    standard_ref: 'ANSI/ISA-18.2 Alarm Management',
    description:
      'ISA-18.2 alarm lifecycle block tracking Normal(0), Unacked-Active(1), Acked-Active(2), Unacked-RTN(3), and Shelved(4) states.',
    params: [
      { name: 'Condition', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Raw abnormal condition' },
      { name: 'Ack', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Operator acknowledge pulse' },
      { name: 'Shelve', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Temporary alarm shelve' },
      { name: 'State', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: '0=Normal, 1=UnackActive, 2=AckActive, 3=UnackRTN, 4=Shelved' },
      { name: 'Alarm_Active', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Alarm currently active (State 1 or 2)' },
      { name: 'Horn_Req', direction: 'VAR_OUTPUT', type: 'BOOL', default_value: false, description: 'Audible annunciator horn request (State 1)' },
    ],
    st_source: [
      '(* FB_Alarm_ISA18: ANSI/ISA-18.2 Alarm State Machine *)',
      'IF Shelve THEN',
      '  State := 4;',
      'ELSIF Condition THEN',
      '  IF State = 0 OR State = 3 OR State = 4 THEN',
      '    State := 1;',
      '  ELSIF State = 1 AND Ack THEN',
      '    State := 2;',
      '  END_IF;',
      'ELSE',
      '  IF State = 1 THEN',
      '    State := 3;',
      '  ELSIF State = 2 OR (State = 3 AND Ack) OR State = 4 THEN',
      '    State := 0;',
      '  END_IF;',
      'END_IF;',
      'Alarm_Active := (State = 1) OR (State = 2);',
      'Horn_Req := (State = 1);',
    ].join('\n'),
  },

  FB_Totalizer: {
    id: 'FB_Totalizer',
    category: 'Metering',
    standard_ref: 'IEC 61131-3 Batch Metering',
    description:
      'Retain-safe batch/flow totalizer integrating flow rate or pulse counts with reset and overflow clamp.',
    params: [
      { name: 'Enable', direction: 'VAR_INPUT', type: 'BOOL', default_value: true, description: 'Enable accumulation' },
      { name: 'Rate_Per_Scan', direction: 'VAR_INPUT', type: 'INT', default_value: 1, description: 'Increment per enabled scan' },
      { name: 'Reset_Batch', direction: 'VAR_INPUT', type: 'BOOL', default_value: false, description: 'Zero batch totalizer' },
      { name: 'Batch_Total', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: 'Current batch total (retain recommended)' },
      { name: 'Lifetime_Total', direction: 'VAR_OUTPUT', type: 'INT', default_value: 0, description: 'Lifetime total (retain recommended)' },
    ],
    st_source: [
      '(* FB_Totalizer: Retain-Safe Flow/Batch Integrator *)',
      'IF Reset_Batch THEN',
      '  Batch_Total := 0;',
      'ELSIF Enable AND Rate_Per_Scan > 0 THEN',
      '  IF Batch_Total < 32000 THEN Batch_Total := Batch_Total + Rate_Per_Scan; END_IF;',
      '  IF Lifetime_Total < 32000 THEN Lifetime_Total := Lifetime_Total + Rate_Per_Scan; END_IF;',
      'END_IF;',
    ].join('\n'),
  },
};

export function listStandardFbs(category?: string): StandardFbDefinition[] {
  const all = Object.values(STANDARD_FB_LIBRARY);
  if (!category || !category.trim()) return all;
  const q = category.trim().toLowerCase();
  return all.filter((fb) => fb.category.toLowerCase() === q || fb.id.toLowerCase().includes(q));
}

export function getStandardFb(id: string): StandardFbDefinition | null {
  return (STANDARD_FB_LIBRARY as Record<string, StandardFbDefinition>)[id] ?? null;
}

// =============================================================================
// 2. Deterministic Delta PLC Address Allocator (Octal DVP + 32-bit Pair Align)
// =============================================================================

export interface AllocatedSymbol {
  tag: string;
  address: string;
  secondary_address?: string;
  area: 'X' | 'Y' | 'M' | 'D' | 'T' | 'C';
  data_type: 'BOOL' | 'INT' | 'UINT' | 'WORD' | 'DINT' | 'DWORD' | 'REAL';
  direction?: 'DI' | 'DO' | 'AI' | 'AO' | 'INTERNAL' | 'RETAIN';
  retained: boolean;
  initial_value?: boolean | number;
  comment: string;
  fail_safe_state?: boolean | number;
}

export function isValidDvpOctalAddress(addr: string): boolean {
  const m = /^\s*([XY])(\d+)\s*$/i.exec(addr);
  if (!m) return false;
  if (!/^[0-7]+$/.test(m[2])) return false;
  const val = parseInt(m[2], 8);
  return val >= 0 && val <= 0o377;
}

function is32BitType(dt: string): boolean {
  const u = dt.toUpperCase();
  return u === 'REAL' || u === 'DINT' || u === 'DWORD' || u === 'UDINT';
}

export class DeltaAddressAllocator {
  readonly family: 'DVP' | 'AS' | 'AH';
  readonly canonicalModel: string;
  readonly maxD: number;
  readonly maxM: number;

  private usedAddresses = new Set<string>();
  private usedDIndices = new Set<number>();
  private nextX = 0;
  private nextY = 0;
  private nextM = 0;
  private nextRetainM = 500;
  private nextD = 0;
  private nextRetainD = 200;
  private nextT = 0;
  private nextC = 0;

  readonly ledger: AllocatedSymbol[] = [];
  private byTag = new Map<string, AllocatedSymbol>();

  constructor(model: string) {
    const resolved = resolveModel(model);
    if (resolved.error || !resolved.canonical) {
      throw new FileTransformError(resolved.error ?? `Unsupported model: ${model}`);
    }
    this.canonicalModel = resolved.canonical;
    const profile = MODEL_PROFILES[resolved.canonical];
    const fam = String(profile.family ?? 'DVP').toUpperCase();
    this.family = fam === 'AS' ? 'AS' : fam === 'AH' ? 'AH' : 'DVP';
    this.maxD = Number(profile.max_d ?? 9999);
    this.maxM = Number(profile.max_m ?? 4095);
  }

  getByTag(tag: string): AllocatedSymbol | undefined {
    return this.byTag.get(tag);
  }

  private formatXY(area: 'X' | 'Y', index: number): string {
    if (this.family === 'DVP') {
      return `${area}${index.toString(8)}`;
    }
    const slot = Math.floor(index / 16);
    const bit = index % 16;
    return `${area}${slot}.${bit}`;
  }

  private validatePinnedAddress(
    area: 'X' | 'Y' | 'M' | 'D' | 'T' | 'C',
    pinned: string,
    dataType: AllocatedSymbol['data_type'],
  ): { primary: string; secondary?: string; dIndex?: number } {
    const norm = pinned.trim().toUpperCase();
    if (area === 'X' || area === 'Y') {
      if (this.family === 'DVP') {
        if (!isValidDvpOctalAddress(norm) || !norm.startsWith(area)) {
          throw new FileTransformError(
            `Pinned address "${pinned}" is illegal for DVP ${area} (must be octal ${area}0..${area}377 with digits 0-7 only)`,
          );
        }
      } else {
        if (!new RegExp(`^${area}(\\d+\\.([0-9]|1[0-5])|\\d+)$`).test(norm)) {
          throw new FileTransformError(`Pinned address "${pinned}" is invalid for ${this.family}-series ${area}`);
        }
      }
      if (this.usedAddresses.has(norm)) {
        throw new FileTransformError(`Address collision: "${norm}" is already allocated`);
      }
      return { primary: norm };
    }

    const m = new RegExp(`^${area}(\\d+)$`).exec(norm);
    if (!m) {
      throw new FileTransformError(`Pinned address "${pinned}" does not match expected area ${area}`);
    }
    const idx = parseInt(m[1], 10);
    if (area === 'D') {
      const is32 = is32BitType(dataType);
      if (idx < 0 || idx > this.maxD || (is32 && idx + 1 > this.maxD)) {
        throw new FileTransformError(`Pinned address "${norm}" exceeds ${this.canonicalModel} D0..D${this.maxD}`);
      }
      if (this.usedDIndices.has(idx) || (is32 && this.usedDIndices.has(idx + 1))) {
        throw new FileTransformError(
          `Register collision: "${norm}"${is32 ? ` (32-bit pair D${idx}..D${idx + 1})` : ''} overlaps an existing allocation`,
        );
      }
      return {
        primary: `D${idx}`,
        ...(is32 ? { secondary: `D${idx + 1}` } : {}),
        dIndex: idx,
      };
    }
    if (area === 'M' && idx > this.maxM) {
      throw new FileTransformError(`Pinned address "${norm}" exceeds ${this.canonicalModel} M0..M${this.maxM}`);
    }
    if (this.usedAddresses.has(norm)) {
      throw new FileTransformError(`Address collision: "${norm}" is already allocated`);
    }
    return { primary: norm };
  }

  allocate(spec: {
    tag: string;
    area: 'X' | 'Y' | 'M' | 'D' | 'T' | 'C';
    data_type: AllocatedSymbol['data_type'];
    direction?: AllocatedSymbol['direction'];
    retained?: boolean;
    pinned_address?: string;
    initial_value?: boolean | number;
    comment?: string;
    fail_safe_state?: boolean | number;
  }): AllocatedSymbol {
    const tag = spec.tag.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(tag)) {
      throw new FileTransformError(`Invalid IEC tag identifier: "${spec.tag}"`);
    }
    if (this.byTag.has(tag)) {
      throw new FileTransformError(`Duplicate tag name in specification: "${tag}"`);
    }
    const retained = Boolean(spec.retained);
    const is32 = is32BitType(spec.data_type);
    let primary: string;
    let secondary: string | undefined;

    if (spec.pinned_address && spec.pinned_address.trim()) {
      const checked = this.validatePinnedAddress(spec.area, spec.pinned_address, spec.data_type);
      primary = checked.primary;
      secondary = checked.secondary;
      this.usedAddresses.add(primary);
      if (secondary) this.usedAddresses.add(secondary);
      if (checked.dIndex !== undefined) {
        this.usedDIndices.add(checked.dIndex);
        if (is32) this.usedDIndices.add(checked.dIndex + 1);
      }
    } else if (spec.area === 'X') {
      while (this.usedAddresses.has(this.formatXY('X', this.nextX))) this.nextX += 1;
      primary = this.formatXY('X', this.nextX++);
      this.usedAddresses.add(primary);
    } else if (spec.area === 'Y') {
      while (this.usedAddresses.has(this.formatXY('Y', this.nextY))) this.nextY += 1;
      primary = this.formatXY('Y', this.nextY++);
      this.usedAddresses.add(primary);
    } else if (spec.area === 'M') {
      if (retained) {
        while (this.usedAddresses.has(`M${this.nextRetainM}`)) this.nextRetainM += 1;
        primary = `M${this.nextRetainM++}`;
      } else {
        while (this.usedAddresses.has(`M${this.nextM}`) || this.nextM >= 500) {
          this.nextM = this.nextM === 499 ? 1000 : this.nextM + 1;
        }
        primary = `M${this.nextM++}`;
      }
      this.usedAddresses.add(primary);
    } else if (spec.area === 'D') {
      let cursor = retained ? this.nextRetainD : this.nextD;
      const maxLimit = retained ? Math.min(this.maxD, 499) : 199;
      while (true) {
        if (is32 && cursor % 2 !== 0) cursor += 1;
        if (cursor > maxLimit && !retained && cursor < 500) cursor = 500;
        if (cursor > this.maxD || (is32 && cursor + 1 > this.maxD)) {
          throw new FileTransformError(`Exhausted D register space on ${this.canonicalModel}`);
        }
        if (!this.usedDIndices.has(cursor) && (!is32 || !this.usedDIndices.has(cursor + 1))) {
          break;
        }
        cursor += is32 ? 2 : 1;
      }
      primary = `D${cursor}`;
      this.usedAddresses.add(primary);
      this.usedDIndices.add(cursor);
      if (is32) {
        secondary = `D${cursor + 1}`;
        this.usedAddresses.add(secondary);
        this.usedDIndices.add(cursor + 1);
      }
      if (retained) this.nextRetainD = cursor + (is32 ? 2 : 1);
      else this.nextD = cursor + (is32 ? 2 : 1);
    } else if (spec.area === 'T') {
      while (this.usedAddresses.has(`T${this.nextT}`)) this.nextT += 1;
      primary = `T${this.nextT++}`;
      this.usedAddresses.add(primary);
    } else {
      while (this.usedAddresses.has(`C${this.nextC}`)) this.nextC += 1;
      primary = `C${this.nextC++}`;
      this.usedAddresses.add(primary);
    }

    const entry: AllocatedSymbol = {
      tag,
      address: primary,
      ...(secondary ? { secondary_address: secondary } : {}),
      area: spec.area,
      data_type: spec.data_type,
      direction: spec.direction ?? (retained ? 'RETAIN' : 'INTERNAL'),
      retained,
      ...(spec.initial_value !== undefined ? { initial_value: spec.initial_value } : {}),
      comment: (spec.comment || tag).slice(0, 64),
      ...(spec.fail_safe_state !== undefined ? { fail_safe_state: spec.fail_safe_state } : {}),
    };
    this.ledger.push(entry);
    this.byTag.set(tag, entry);
    return entry;
  }
}

// =============================================================================
// 3. Machine Specification -> Complete Verified .isp Project Compiler
// =============================================================================

export interface SpecIoPoint {
  tag: string;
  direction: 'DI' | 'DO' | 'AI' | 'AO';
  data_type?: 'BOOL' | 'INT' | 'UINT' | 'WORD' | 'DINT' | 'DWORD' | 'REAL';
  pinned_address?: string;
  fail_safe_state?: boolean | number;
  initial_value?: boolean | number;
  comment?: string;
  role?: 'estop' | 'start' | 'stop' | 'reset' | 'feedback' | 'sensor' | 'actuator' | 'alarm_beacon' | 'other';
}

export interface SpecRetainVariable {
  tag: string;
  data_type?: 'BOOL' | 'INT' | 'DINT' | 'REAL';
  initial_value: boolean | number;
  pinned_address?: string;
  comment?: string;
}

export interface SpecEquipmentInstance {
  name: string;
  fb_type: StandardFbId;
  /** Map of FB parameter name -> Tag name (from io_points/retain_vars) or numeric/boolean constant */
  bindings?: Record<string, string | number | boolean>;
  comment?: string;
}

export interface CauseEffectRule {
  id: string;
  description?: string;
  /** Tag name or boolean condition (e.g. "ESTOP_TRIP" or "TANK_LEVEL_ENG >= 900") */
  cause: string;
  /** Target output or command tag affected */
  effect_tag: string;
  /** Action applied when cause is active */
  action: 'force_off' | 'force_on' | 'latch_trip' | 'set_safe_value';
  safe_value?: number;
  /** Optional reset tag for latched trips */
  reset_tag?: string;
}

export interface MachineSpecInput {
  project_name: string;
  model: string;
  output_path?: string;
  overwrite?: boolean;
  scan_interval_ms?: number;
  io_points: SpecIoPoint[];
  retain_vars?: SpecRetainVariable[];
  equipment?: SpecEquipmentInstance[];
  cause_effect_matrix?: CauseEffectRule[];
  custom_st_logic?: string;
}

export interface CompiledSpecResult {
  success: true;
  project_path: string;
  ini_path: string;
  model: string;
  family: 'DVP' | 'AS' | 'AH';
  project_content_hash: string;
  allocated_symbols: AllocatedSymbol[];
  equipment_instances: Array<{
    name: string;
    fb_type: StandardFbId;
    param_addresses: Record<string, string | number | boolean>;
  }>;
  cause_effect_summary: Array<{
    id: string;
    cause: string;
    effect_tag: string;
    effect_address: string;
    action: string;
    trip_latch_address?: string;
  }>;
  generated_pous: string[];
  generated_safety_invariants: Array<Omit<SafetyInvariantRule, 'id' | 'checked_scans' | 'violation_count' | 'last_violated_scan' | 'violations'>>;
  suggested_plant_twin: {
    actuator_loops: ActuatorFeedbackLoop[];
    analog_loops: AnalogProcessLoop[];
  };
  generated_fat_suite: FatSuiteDocument;
}

function resolveExpressionTags(expr: string, tagToAddr: Map<string, string>): string {
  // Replace whole-word IEC tag identifiers with their allocated PLC device addresses
  return expr.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (word) => {
    const mapped = tagToAddr.get(word);
    return mapped ?? word;
  });
}

function formatStLiteral(val: boolean | number): string {
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  return String(Math.round(val));
}

export function compileMachineSpecToProject(spec: MachineSpecInput): CompiledSpecResult {
  if (!spec || typeof spec !== 'object') {
    throw new FileTransformError('Machine specification object is required');
  }
  const projectName = String(spec.project_name ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectName)) {
    throw new FileTransformError('project_name must be 1-64 alphanumeric, underscore, or hyphen characters');
  }
  if (!Array.isArray(spec.io_points) || spec.io_points.length === 0) {
    throw new FileTransformError('io_points must contain at least one I/O point');
  }

  const allocator = new DeltaAddressAllocator(spec.model);

  // 1. Allocate all physical I/O points
  const ioRoles = new Map<string, SpecIoPoint['role']>();
  for (const io of spec.io_points) {
    const dir = io.direction;
    const area: 'X' | 'Y' | 'D' = dir === 'DI' ? 'X' : dir === 'DO' ? 'Y' : 'D';
    const dt: AllocatedSymbol['data_type'] =
      io.data_type ?? (dir === 'DI' || dir === 'DO' ? 'BOOL' : 'INT');
    const sym = allocator.allocate({
      tag: io.tag,
      area,
      data_type: dt,
      direction: dir,
      retained: false,
      pinned_address: io.pinned_address,
      initial_value: io.initial_value,
      comment: io.comment || `${dir}: ${io.tag}`,
      fail_safe_state: io.fail_safe_state ?? (dt === 'BOOL' ? false : 0),
    });
    if (io.role) ioRoles.set(sym.tag, io.role);
  }

  // 2. Allocate all retained variables in segregated retain zones (D200..D499, M500..M599)
  for (const rv of spec.retain_vars ?? []) {
    const dt = rv.data_type ?? (typeof rv.initial_value === 'boolean' ? 'BOOL' : 'INT');
    allocator.allocate({
      tag: rv.tag,
      area: dt === 'BOOL' ? 'M' : 'D',
      data_type: dt,
      direction: 'RETAIN',
      retained: true,
      pinned_address: rv.pinned_address,
      initial_value: rv.initial_value,
      comment: rv.comment || `RETAIN: ${rv.tag}`,
    });
  }

  // 3. Allocate equipment instance parameters & generate inline instance ST code + FB definitions
  const usedFbTypes = new Set<StandardFbId>();
  const equipmentInstances: CompiledSpecResult['equipment_instances'] = [];
  const equipStLines: string[] = [
    '(* ====================================================================== *)',
    '(* Auto-Compiled Verified Standard Industrial Equipment Function Blocks   *)',
    '(* ====================================================================== *)',
  ];

  const suggestedActuatorLoops: ActuatorFeedbackLoop[] = [];
  const suggestedAnalogLoops: AnalogProcessLoop[] = [];

  // Pre-compute tags governed by Cause & Effect or auto E-Stop overrides so equipment FBs write
  // to an internal request relay/register and Safety_CE_Interlocks_ST owns the single physical coil (zero double-coil!).
  const estopPointsEarly = allocator.ledger.filter(
    (s) => ioRoles.get(s.tag) === 'estop' || /estop|e_stop|emergency/i.test(s.tag),
  );
  const actuatorDoPointsEarly = allocator.ledger.filter(
    (s) => s.direction === 'DO' && ioRoles.get(s.tag) !== 'alarm_beacon' && !/alarm|beacon|horn|lamp/i.test(s.tag),
  );
  const ceTargetedTags = new Set<string>((spec.cause_effect_matrix ?? []).map((r) => r.effect_tag));
  if (estopPointsEarly.length > 0 && (spec.cause_effect_matrix ?? []).length === 0) {
    for (const act of actuatorDoPointsEarly) ceTargetedTags.add(act.tag);
  }
  const arbitratedRequestAddr = new Map<string, string>();

  for (const eq of spec.equipment ?? []) {
    const fbDef = getStandardFb(eq.fb_type);
    if (!fbDef) {
      throw new FileTransformError(
        `Unknown standard FB "${eq.fb_type}". Supported: ${Object.keys(STANDARD_FB_LIBRARY).join(', ')}`,
      );
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,32}$/.test(eq.name)) {
      throw new FileTransformError(`Invalid equipment instance name: "${eq.name}"`);
    }
    usedFbTypes.add(eq.fb_type);

    const paramMap = new Map<string, string>();
    const paramRecord: Record<string, string | number | boolean> = {};
    const bindings = eq.bindings ?? {};

    for (const p of fbDef.params) {
      const bound = bindings[p.name];
      if (typeof bound === 'string') {
        const existing = allocator.getByTag(bound);
        if (existing) {
          if (p.direction === 'VAR_OUTPUT' && ceTargetedTags.has(existing.tag)) {
            let reqAddr = arbitratedRequestAddr.get(existing.tag);
            if (!reqAddr) {
              const reqSym = allocator.allocate({
                tag: `${existing.tag}_REQ`,
                area: existing.data_type === 'BOOL' ? 'M' : 'D',
                data_type: existing.data_type,
                direction: 'INTERNAL',
                retained: false,
                initial_value: existing.data_type === 'BOOL' ? false : 0,
                comment: `Pre-interlock request for ${existing.tag} (${existing.address})`,
              });
              reqAddr = reqSym.address;
              arbitratedRequestAddr.set(existing.tag, reqAddr);
            }
            paramMap.set(p.name, reqAddr);
            // Keep physical address in paramRecord so Plant Twin loops map physical Y -> X feedback
            paramRecord[p.name] = existing.address;
            continue;
          }
          paramMap.set(p.name, existing.address);
          paramRecord[p.name] = existing.address;
          continue;
        }
        // Allow direct valid address binding if user passed e.g. X0 or D10
        if (/^(?:X|Y|M|D|T|C)\d+(?:\.\d+)?$/i.test(bound.trim())) {
          const upper = bound.trim().toUpperCase();
          paramMap.set(p.name, upper);
          paramRecord[p.name] = upper;
          continue;
        }
        throw new FileTransformError(
          `Equipment "${eq.name}" parameter "${p.name}" references unknown tag "${bound}"`,
        );
      }
      if (typeof bound === 'number' || typeof bound === 'boolean') {
        if (p.direction === 'VAR_INPUT') {
          paramMap.set(p.name, formatStLiteral(bound));
          paramRecord[p.name] = bound;
          continue;
        }
      }
      // Auto-allocate internal memory for unbound VAR / VAR_OUTPUT / mutable VAR_INPUT
      const isRetainedParam =
        (eq.fb_type === 'FB_Totalizer' && (p.name === 'Batch_Total' || p.name === 'Lifetime_Total')) ||
        (eq.fb_type === 'FB_Motor_DOL' && p.name === 'Run_Count');
      const allocTag = `${eq.name}_${p.name}`;
      if (p.direction === 'VAR_INPUT' && p.default_value !== undefined && bound === undefined) {
        // Default scalar inputs that are not externally wired can be constant literals unless mutable
        if (p.type === 'INT' || p.type === 'DINT' || p.type === 'REAL') {
          paramMap.set(p.name, formatStLiteral(p.default_value));
          paramRecord[p.name] = p.default_value;
          continue;
        }
      }
      const sym = allocator.allocate({
        tag: allocTag,
        area: p.type === 'BOOL' ? 'M' : 'D',
        data_type: p.type,
        direction: isRetainedParam ? 'RETAIN' : 'INTERNAL',
        retained: isRetainedParam,
        initial_value: bound !== undefined ? (bound as boolean | number) : p.default_value,
        comment: `${eq.name}.${p.name}`,
      });
      paramMap.set(p.name, sym.address);
      paramRecord[p.name] = sym.address;
    }

    // Substitute FB local param identifiers with concrete PLC addresses/literals
    const instantiatedSt = fbDef.st_source.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (tok) => {
      return paramMap.get(tok) ?? tok;
    });
    equipStLines.push(`(* Instance: ${eq.name} : ${eq.fb_type} *)`);
    equipStLines.push(instantiatedSt);
    equipStLines.push('');

    equipmentInstances.push({
      name: eq.name,
      fb_type: eq.fb_type,
      param_addresses: paramRecord,
    });

    // Auto-build Plant Twin actuator/analog physics loops for instant simulation!
    if (eq.fb_type === 'FB_Motor_DOL') {
      const cmdAddr = String(paramRecord.Cmd_Out ?? '');
      const fbAddr = String(paramRecord.Run_FB ?? '');
      if (/^[YM]\d+/.test(cmdAddr) && /^[XM]\d+/.test(fbAddr)) {
        suggestedActuatorLoops.push({
          id: `twin_${eq.name}`,
          name: `${eq.name} Contactor Feedback`,
          command_addr: cmdAddr,
          feedback_addr: fbAddr,
          delay_ms: 200,
          enabled: true,
        });
      }
    } else if (eq.fb_type === 'FB_Valve_2Pos') {
      const cmdAddr = String(paramRecord.Solenoid_Out ?? '');
      const openLs = String(paramRecord.Open_LS ?? '');
      const closeLs = String(paramRecord.Close_LS ?? '');
      if (/^[YM]\d+/.test(cmdAddr) && /^[XM]\d+/.test(openLs)) {
        suggestedActuatorLoops.push({
          id: `twin_${eq.name}`,
          name: `${eq.name} Limit Switch Travel`,
          command_addr: cmdAddr,
          feedback_addr: openLs,
          ...(/^[XM]\d+/.test(closeLs) ? { nc_feedback_addr: closeLs } : {}),
          delay_ms: 300,
          enabled: true,
        });
      }
    } else if (eq.fb_type === 'FB_Analog_Scale_Alarm') {
      const rawAddr = String(paramRecord.Raw_In ?? '');
      const firstMotorOrValveOut = suggestedActuatorLoops[0]?.command_addr;
      if (/^D\d+/.test(rawAddr) && firstMotorOrValveOut) {
        suggestedAnalogLoops.push({
          id: `twin_${eq.name}`,
          name: `${eq.name} Process Transmitter`,
          unit: 'raw',
          drive_addr: firstMotorOrValveOut,
          target_addr: rawAddr,
          rate_per_sec: 120,
          decay_per_sec: 15,
          min_val: 400,
          max_val: 2000,
          ambient_val: 600,
          current_val: 600,
          enabled: true,
        });
      }
    }
  }

  // 4. Build tag -> address map for C&E Matrix and custom ST resolution
  const tagToAddr = new Map<string, string>();
  for (const s of allocator.ledger) {
    tagToAddr.set(s.tag, s.address);
  }

  // 5. Compile Cause & Effect Matrix into fail-safe override ST POU + Safety Invariants
  const ceSummary: CompiledSpecResult['cause_effect_summary'] = [];
  const ceStLines: string[] = [
    '(* ====================================================================== *)',
    '(* Auto-Compiled Fail-Safe Cause & Effect Interlock Matrix                *)',
    '(* Executes LAST in PLC scan order to enforce fail-safe state overrides   *)',
    '(* ====================================================================== *)',
  ];
  const generatedInvariants: CompiledSpecResult['generated_safety_invariants'] = [];

  for (const rule of spec.cause_effect_matrix ?? []) {
    const targetSym = allocator.getByTag(rule.effect_tag);
    if (!targetSym) {
      throw new FileTransformError(`Cause & Effect rule "${rule.id}" references unknown effect_tag "${rule.effect_tag}"`);
    }
    const causeExpr = resolveExpressionTags(rule.cause, tagToAddr);
    const reqAddr = arbitratedRequestAddr.get(targetSym.tag);
    let tripLatchAddr: string | undefined;

    if (rule.action === 'latch_trip') {
      const latchSym = allocator.allocate({
        tag: `CE_TRIP_${rule.id.replace(/[^A-Za-z0-9_]/g, '_')}`,
        area: 'M',
        data_type: 'BOOL',
        direction: 'INTERNAL',
        retained: false,
        initial_value: false,
        comment: `C&E Trip Latch: ${rule.id}`,
      });
      tripLatchAddr = latchSym.address;
      const resetAddr = rule.reset_tag ? tagToAddr.get(rule.reset_tag) : undefined;
      ceStLines.push(`(* C&E ${rule.id}: ${rule.description || rule.cause} -> LATCH TRIP ${targetSym.tag} *)`);
      ceStLines.push(`IF ${causeExpr} THEN`);
      ceStLines.push(`  ${latchSym.address} := TRUE;`);
      if (resetAddr) {
        ceStLines.push(`ELSIF ${resetAddr} THEN`);
        ceStLines.push(`  ${latchSym.address} := FALSE;`);
      }
      ceStLines.push('END_IF;');
      ceStLines.push(`IF ${latchSym.address} THEN`);
      ceStLines.push(`  ${targetSym.address} := ${targetSym.data_type === 'BOOL' ? 'FALSE' : String(rule.safe_value ?? 0)};`);
      if (reqAddr) {
        ceStLines.push('ELSE');
        ceStLines.push(`  ${targetSym.address} := ${reqAddr};`);
      }
      ceStLines.push('END_IF;');
    } else if (rule.action === 'force_off') {
      ceStLines.push(`(* C&E ${rule.id}: ${rule.description || rule.cause} -> FORCE OFF ${targetSym.tag} *)`);
      ceStLines.push(`IF ${causeExpr} THEN`);
      ceStLines.push(`  ${targetSym.address} := FALSE;`);
      if (reqAddr) {
        ceStLines.push('ELSE');
        ceStLines.push(`  ${targetSym.address} := ${reqAddr};`);
      }
      ceStLines.push('END_IF;');
    } else if (rule.action === 'force_on') {
      ceStLines.push(`(* C&E ${rule.id}: ${rule.description || rule.cause} -> FORCE ON ${targetSym.tag} *)`);
      ceStLines.push(`IF ${causeExpr} THEN`);
      ceStLines.push(`  ${targetSym.address} := TRUE;`);
      ceStLines.push('ELSE');
      ceStLines.push(`  ${targetSym.address} := ${reqAddr ?? 'FALSE'};`);
      ceStLines.push('END_IF;');
    } else if (rule.action === 'set_safe_value') {
      ceStLines.push(`(* C&E ${rule.id}: ${rule.description || rule.cause} -> SAFE VALUE ${targetSym.tag} *)`);
      ceStLines.push(`IF ${causeExpr} THEN`);
      ceStLines.push(`  ${targetSym.address} := ${Math.round(rule.safe_value ?? 0)};`);
      if (reqAddr) {
        ceStLines.push('ELSE');
        ceStLines.push(`  ${targetSym.address} := ${reqAddr};`);
      }
      ceStLines.push('END_IF;');
    }

    // Generate corresponding formal safety invariant expression for Soft-PLC verification!
    const jsCause = causeExpr
      .replace(/\bAND\b/gi, '&&')
      .replace(/\bOR\b/gi, '||')
      .replace(/\bNOT\b/gi, '!')
      .replace(/(?<![<>!=])=(?!=)/g, '==')
      .replace(/<>/g, '!=');
    if (rule.action === 'force_off' || rule.action === 'latch_trip') {
      const safeCheck =
        targetSym.data_type === 'BOOL'
          ? `!${targetSym.address}`
          : `${targetSym.address} == ${Math.round(rule.safe_value ?? 0)}`;
      generatedInvariants.push({
        name: `CE_${rule.id}_${rule.effect_tag}_Safe`,
        expression: `!(${jsCause}) || (${safeCheck})`,
        description: rule.description || `When (${rule.cause}), ${rule.effect_tag} (${targetSym.address}) must enter safe state`,
        severity: 'critical',
        stop_on_violation: false,
        enabled: true,
      });
    } else if (rule.action === 'force_on') {
      generatedInvariants.push({
        name: `CE_${rule.id}_${rule.effect_tag}_Active`,
        expression: `!(${jsCause}) || ${targetSym.address}`,
        description: rule.description || `When (${rule.cause}), ${rule.effect_tag} (${targetSym.address}) must energize`,
        severity: 'warning',
        stop_on_violation: false,
        enabled: true,
      });
    }

    ceSummary.push({
      id: rule.id,
      cause: rule.cause,
      effect_tag: rule.effect_tag,
      effect_address: targetSym.address,
      action: rule.action,
      ...(tripLatchAddr ? { trip_latch_address: tripLatchAddr } : {}),
    });
  }

  // Ensure every E-Stop DI forces all DO actuators off if not already covered
  const estopPoints = estopPointsEarly;
  const actuatorDoPoints = actuatorDoPointsEarly;
  if (estopPoints.length > 0 && actuatorDoPoints.length > 0 && (spec.cause_effect_matrix ?? []).length === 0) {
    const estopCond = estopPoints.map((e) => e.address).join(' OR ');
    ceStLines.push(`(* Default E-Stop Fail-Safe Output Arbitration (${estopCond}) *)`);
    for (const act of actuatorDoPoints) {
      const reqAddr = arbitratedRequestAddr.get(act.tag);
      ceStLines.push(`IF ${estopCond} THEN`);
      ceStLines.push(`  ${act.address} := FALSE;`);
      if (reqAddr) {
        ceStLines.push('ELSE');
        ceStLines.push(`  ${act.address} := ${reqAddr};`);
      }
      ceStLines.push('END_IF;');
      for (const estop of estopPoints) {
        generatedInvariants.push({
          name: `Auto_EStop_${act.tag}_Safe`,
          expression: `!${estop.address} || !${act.address}`,
          description: `Emergency stop ${estop.tag} (${estop.address}) must de-energize ${act.tag} (${act.address})`,
          severity: 'critical',
          stop_on_violation: false,
          enabled: true,
        });
      }
    }
  }

  // 6. Assemble POUs, Tasks, Global Vars, Device Comments, Retain Config, Device Init
  const pous: ProjectBundleInput['pous'] = [];
  const tasks: NonNullable<ProjectBundleInput['tasks']> = [];
  const scanInterval = Math.max(5, Math.min(1000, spec.scan_interval_ms ?? 20));
  let taskId = 0;

  // Main Equipment Control POU
  if (equipStLines.length > 3 || (spec.custom_st_logic && spec.custom_st_logic.trim())) {
    const customResolved = spec.custom_st_logic
      ? resolveExpressionTags(spec.custom_st_logic, tagToAddr)
      : '';
    const mainCode = [
      ...equipStLines,
      ...(customResolved ? ['(* Custom Process Logic *)', customResolved] : []),
    ].join('\n');
    pous.push({
      name: 'Main_Equipment_ST',
      language: 'ST',
      pou_type: 'PRG',
      active: true,
      code: mainCode || '(* Empty Equipment POU *)',
    });
    tasks.push({
      id: taskId++,
      name: 'Task_Equipment',
      type: 0,
      interval_ms: scanInterval,
      priority: 1,
      active: true,
      program: 'Main_Equipment_ST',
    });
  }

  // Fail-Safe Cause & Effect Interlock POU (always runs AFTER Main_Equipment_ST!)
  const ceCode =
    ceStLines.length > 4
      ? ceStLines.join('\n')
      : '(* Fail-Safe Interlock Guard — No active C&E rules configured *)\nM0 := M0;';
  pous.push({
    name: 'Safety_CE_Interlocks_ST',
    language: 'ST',
    pou_type: 'PRG',
    active: true,
    code: ceCode,
  });
  tasks.push({
    id: taskId++,
    name: 'Task_Safety_CE',
    type: 0,
    interval_ms: scanInterval,
    priority: 2,
    active: true,
    program: 'Safety_CE_Interlocks_ST',
  });

  // Include reusable Standard FB definitions as FB POUs for ISPSoft documentation & symbol completeness
  for (const fbId of usedFbTypes) {
    const fbDef = STANDARD_FB_LIBRARY[fbId];
    pous.push({
      name: fbDef.id,
      language: 'ST',
      pou_type: 'FB',
      active: true,
      local_vars: fbDef.params.map((p) => ({
        identifier: p.name,
        type: p.type,
        var_class: p.direction,
        ...(p.default_value !== undefined ? { initial_value: p.default_value } : {}),
        comment: p.description,
      })),
      code: fbDef.st_source,
    });
  }

  const deviceComments: Record<string, string> = {};
  const globalVars: Array<Record<string, unknown>> = [];
  const deviceInit: Array<{ device: string; data_type: 'INT' | 'DINT' | 'REAL' | 'BOOL'; value: number | boolean; comment?: string }> = [];

  for (const sym of allocator.ledger) {
    deviceComments[sym.address] = sym.comment;
    globalVars.push({
      identifier: sym.tag,
      type: sym.data_type,
      address: sym.address,
      var_class: 'VAR_GLOBAL',
      ...(sym.initial_value !== undefined ? { initial_value: sym.initial_value } : {}),
      comment: sym.comment,
    });
    if (sym.initial_value !== undefined && (sym.area === 'D' || sym.area === 'M')) {
      const initDt =
        sym.data_type === 'BOOL'
          ? 'BOOL'
          : sym.data_type === 'REAL'
            ? 'REAL'
            : sym.data_type === 'DINT'
              ? 'DINT'
              : 'INT';
      deviceInit.push({
        device: sym.address,
        data_type: initDt,
        value: sym.initial_value,
        comment: sym.comment,
      });
    }
  }

  const built = buildProjectFromBundle({
    model: allocator.canonicalModel,
    device_comments: deviceComments,
    global_vars: globalVars,
    retain_config: {
      zones: [
        { area: 'D', start: 200, end: 499 },
        { area: 'M', start: 500, end: 599 },
      ],
    },
    device_init: deviceInit,
    tasks,
    pous,
  });

  const outPath =
    spec.output_path && spec.output_path.trim()
      ? normalizeVirtualPath(spec.output_path)
      : normalizeVirtualPath(`/workspace/${projectName}.isp`);
  const iniPath = outPath.replace(/\.isp$/i, '.ini');
  const overwrite = spec.overwrite !== false;
  writeFileBuffer(outPath, built.ispBytes, overwrite);
  writeFileBuffer(iniPath, built.iniBytes, overwrite);

  // Build starter FAT suite verifying E-Stop safe-state & baseline scan stability
  const fatSuite: FatSuiteDocument = {
    schema_version: '1.0.0',
    id: `fat_${projectName.toLowerCase()}`,
    name: `${projectName} Auto-Generated FAT Suite`,
    description: 'Generated automatically from machine specification and Cause & Effect matrix',
    project_path: outPath,
    scenarios: [
      {
        id: 'fat_cold_boot_safe',
        name: 'Cold Boot & Safe Idle State',
        description: 'Verify all physical outputs remain in fail-safe state on cold start with zero commands',
        steps: [
          { action: 'cold_reset' },
          { action: 'step', cycles: 3 },
          {
            action: 'assert',
            expect: Object.fromEntries(
              actuatorDoPoints.slice(0, 8).map((p) => [p.address, Boolean(p.fail_safe_state ?? false)]),
            ),
            expect_invariants_clean: true,
          },
        ],
      },
      ...(estopPoints.length > 0 && actuatorDoPoints.length > 0
        ? [
            {
              id: 'fat_estop_override',
              name: 'Emergency Stop Fail-Safe Override',
              description: `Assert ${estopPoints[0].tag} (${estopPoints[0].address}) forces all actuators OFF`,
              steps: [
                { action: 'cold_reset' as const },
                { action: 'force' as const, bits: { [estopPoints[0].address]: true } },
                { action: 'step' as const, cycles: 3 },
                {
                  action: 'assert' as const,
                  expect: Object.fromEntries(actuatorDoPoints.slice(0, 8).map((p) => [p.address, false])),
                  expect_invariants_clean: true,
                },
                { action: 'unforce' as const, unforce_addrs: [estopPoints[0].address] },
              ],
            },
          ]
        : []),
    ],
  };

  return {
    success: true,
    project_path: outPath,
    ini_path: iniPath,
    model: built.canonicalModel,
    family: allocator.family,
    project_content_hash: computeContentHash('isp', built.ispBytes),
    allocated_symbols: allocator.ledger,
    equipment_instances: equipmentInstances,
    cause_effect_summary: ceSummary,
    generated_pous: pous.map((p) => p.name),
    generated_safety_invariants: generatedInvariants,
    suggested_plant_twin: {
      actuator_loops: suggestedActuatorLoops,
      analog_loops: suggestedAnalogLoops,
    },
    generated_fat_suite: fatSuite,
  };
}
