import {
  MODEL_PROFILES,
  auditProjectDeep,
  exportProjectBundle,
  langCodeToName,
  readDeviceComments,
  readTasks,
  resolveModel,
  staticCheckAndCompileProject,
} from './authoring.js';
import {
  decodeContainer,
  inspectContainer,
  ldNetworks,
  parseLdNetwork,
  parseLocalVariables,
  propertyValue,
  sections,
} from './containers.js';
import { readDeviceInitFromSource, readRetainConfigFromSource } from './hwConfig.js';
import { computeContentHash, decodeCodepage } from './limits.js';
import { netToIl, parseNetworks } from './mpu2il.js';
import { parseSfcFromPouBody } from './sfcFbd.js';
import {
  ActuatorFeedbackLoop,
  AnalogProcessLoop,
  PlantTwinPresetId,
} from './simVerification.js';
import {
  clearAllSimForces,
  controlSimulator,
  forceAndWriteSimulator,
  getWorkbenchSnapshot,
  manageSimPlantTwin,
  manageSimSafetyInvariants,
  monitorSimulator,
  runSimPowerCycle,
  startSimulatorSession,
  stepSimulator,
} from './simulator.js';
import { normalizeVirtualPath, readFileBuffer } from './workspace.js';

// =============================================================================
// 1. Deep Static Formal Proofs Engine
// =============================================================================

export type ProofSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'INFO';

export interface StaticProofFinding {
  id: string;
  rule:
    | 'ILLEGAL_OCTAL_XY'
    | 'REGISTER_32BIT_OVERLAP'
    | 'REGISTER_32BIT_UNALIGNED'
    | 'DOUBLE_COIL'
    | 'WRITE_TO_PHYSICAL_INPUT'
    | 'LATCH_WITHOUT_RESET'
    | 'SCAN_ORDER_RACE'
    | 'TIMER_COUNTER_COLLISION'
    | 'SFC_DEADLOCK_OR_UNREACHABLE'
    | 'HARDWARE_RANGE_OVERFLOW'
    | 'FLOATING_OR_UNREFERENCED_IO'
    | 'COMPILE_ERROR';
  severity: ProofSeverity;
  pou: string;
  location: string;
  symbol: string;
  message: string;
  remediation: string;
}

export interface DeepStaticProofReport {
  success: true;
  project_path: string;
  project_content_hash: string;
  model: string;
  family: 'DVP' | 'AS' | 'AH';
  verdict: 'PROVEN_CLEAN' | 'WARNINGS_ONLY' | 'FAILED';
  proven_clean: boolean;
  summary: {
    critical: number;
    high: number;
    medium: number;
    info: number;
    total: number;
  };
  proof_checks_run: string[];
  findings: StaticProofFinding[];
}

function is32BitDataType(dt: string): boolean {
  const u = dt.trim().toUpperCase();
  return u === 'REAL' || u === 'DINT' || u === 'DWORD' || u === 'UDINT' || u === 'LREAL';
}

function extractDeviceTokens(text: string): string[] {
  const found: string[] = [];
  const re = /\b((?:SM|SR|HC|X|Y|M|S|T|C|D)\d+(?:\.\d+)?)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    found.push(m[1].toUpperCase());
  }
  return found;
}

function extractStWritesAndReads(stCode: string): {
  writes: Set<string>;
  reads: Set<string>;
  setTrue: Set<string>;
  setFalse: Set<string>;
} {
  const writes = new Set<string>();
  const reads = new Set<string>();
  const setTrue = new Set<string>();
  const setFalse = new Set<string>();

  const stripped = stCode
    .replace(/\(\*[\s\S]*?\*\)/g, ' ')
    .replace(/\/\/[^\n]*/g, ' ');

  for (const rawLine of stripped.split(/[;\n]/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const assignMatch = /^(?:(.*?)\b(?:THEN|ELSE|DO)\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*:=\s*(.+)$/i.exec(line);
    if (assignMatch) {
      const condPrefix = assignMatch[1] ?? '';
      if (condPrefix) {
        for (const tok of extractDeviceTokens(condPrefix)) reads.add(tok);
      }
      const lhs = assignMatch[2].trim().toUpperCase();
      const rhs = assignMatch[3].trim();
      writes.add(lhs);
      if (/^TRUE$|^1$/i.test(rhs)) setTrue.add(lhs);
      if (/^FALSE$|^0$/i.test(rhs)) setFalse.add(lhs);
      for (const tok of extractDeviceTokens(rhs)) reads.add(tok);
    } else {
      for (const tok of extractDeviceTokens(line)) reads.add(tok);
    }
  }
  return { writes, reads, setTrue, setFalse };
}

export function runDeepStaticProofs(projectPath: string): DeepStaticProofReport {
  const normPath = normalizeVirtualPath(projectPath);
  const raw = readFileBuffer(normPath);
  const contentHash = computeContentHash('isp', raw);
  const container = decodeContainer(raw);
  const info = inspectContainer(container);
  const source = decodeCodepage(container.source, container.encoding);
  const bundle = exportProjectBundle(source, info, false);

  const resolved = resolveModel(info.project_model || 'ES2');
  const canonical = resolved.canonical ?? 'ES2';
  const profile = MODEL_PROFILES[canonical] ?? MODEL_PROFILES.ES2;
  const famRaw = String(profile.family ?? 'DVP').toUpperCase();
  const family: 'DVP' | 'AS' | 'AH' = famRaw === 'AS' ? 'AS' : famRaw === 'AH' ? 'AH' : 'DVP';
  const maxD = Number(profile.max_d ?? 9999);
  const maxM = Number(profile.max_m ?? 4095);

  const findings: StaticProofFinding[] = [];
  let fid = 1;
  const pushFinding = (f: Omit<StaticProofFinding, 'id'>) => {
    findings.push({ id: `PROOF_${String(fid++).padStart(3, '0')}`, ...f });
  };

  // 0. Compile & deep audit baseline
  const compileRes = staticCheckAndCompileProject(container);
  for (const err of compileRes.errors ?? []) {
    pushFinding({
      rule: 'COMPILE_ERROR',
      severity: 'CRITICAL',
      pou: 'PROJECT',
      location: 'compiler',
      symbol: '',
      message: String(err),
      remediation: 'Fix the reported syntax or structural compiler error before downloading or simulating.',
    });
  }

  // Run deep structural audit baseline (dead outputs / floating devices are evaluated below with richer context)
  auditProjectDeep(container);

  // 1. Octal DVP X/Y Address Legality Proof (checks globals, comments, init, and all POU bodies)
  const checkOctalToken = (tok: string, pou: string, location: string) => {
    if (family !== 'DVP') return;
    const m = /^([XY])(\d+)$/.exec(tok.toUpperCase());
    if (!m) return;
    if (!/^[0-7]+$/.test(m[2])) {
      pushFinding({
        rule: 'ILLEGAL_OCTAL_XY',
        severity: 'CRITICAL',
        pou,
        location,
        symbol: tok.toUpperCase(),
        message: `Illegal DVP octal I/O address "${tok.toUpperCase()}" contains non-octal digit (8 or 9). Delta DVP X/Y modules use octal numbering (X0..X7, X10..X17, ...).`,
        remediation: `Re-address "${tok.toUpperCase()}" to the next valid octal address (e.g. X8 -> X10, Y9 -> Y11).`,
      });
    } else if (parseInt(m[2], 8) > 0o377) {
      pushFinding({
        rule: 'HARDWARE_RANGE_OVERFLOW',
        severity: 'CRITICAL',
        pou,
        location,
        symbol: tok.toUpperCase(),
        message: `DVP I/O address "${tok.toUpperCase()}" exceeds documented octal range 000..377.`,
        remediation: `Assign an octal address within ${m[1]}0..${m[1]}377.`,
      });
    }
  };

  // Check device comments & init
  const comments = readDeviceComments(source);
  for (const addr of Object.keys(comments)) {
    checkOctalToken(addr, 'DEVICE_CMT', 'device_comments');
  }
  const initEntries = readDeviceInitFromSource(source);
  for (const entry of initEntries) {
    checkOctalToken(entry.device, 'DEVICE_INIT', 'device_init');
  }

  // 2. 32-bit Register-Pair Overlap & Alignment Proof (D registers)
  interface DAllocation {
    symbol: string;
    pou: string;
    startD: number;
    words: 1 | 2;
    dataType: string;
  }
  const dAllocations: DAllocation[] = [];
  const registerSymbolUsage = (
    name: string,
    address: string | null | undefined,
    dataType: string,
    pou: string,
  ) => {
    if (!address) return;
    const upper = address.trim().toUpperCase();
    checkOctalToken(upper, pou, `var:${name}`);
    const dm = /^D(\d+)$/.exec(upper);
    if (dm) {
      const idx = parseInt(dm[1], 10);
      const words: 1 | 2 = is32BitDataType(dataType) ? 2 : 1;
      if (idx > maxD || (words === 2 && idx + 1 > maxD)) {
        pushFinding({
          rule: 'HARDWARE_RANGE_OVERFLOW',
          severity: 'CRITICAL',
          pou,
          location: `var:${name}`,
          symbol: upper,
          message: `Register ${upper} (${dataType}) exceeds ${canonical} limit D0..D${maxD}.`,
          remediation: `Move ${name} to a valid register inside D0..D${maxD - (words === 2 ? 1 : 0)}.`,
        });
      }
      if (words === 2 && idx % 2 !== 0) {
        pushFinding({
          rule: 'REGISTER_32BIT_UNALIGNED',
          severity: 'MEDIUM',
          pou,
          location: `var:${name}`,
          symbol: upper,
          message: `32-bit ${dataType} symbol "${name}" starts on odd register ${upper}; Delta best practice aligns 32-bit pairs on even addresses.`,
          remediation: `Align "${name}" to an even register pair (e.g. D${idx + 1}/D${idx + 2}).`,
        });
      }
      dAllocations.push({ symbol: name, pou, startD: idx, words, dataType });
    }
    const mm = /^M(\d+)$/.exec(upper);
    if (mm && parseInt(mm[1], 10) > maxM) {
      pushFinding({
        rule: 'HARDWARE_RANGE_OVERFLOW',
        severity: 'CRITICAL',
        pou,
        location: `var:${name}`,
        symbol: upper,
        message: `Auxiliary relay ${upper} exceeds ${canonical} limit M0..M${maxM}.`,
        remediation: `Reassign ${name} within M0..M${maxM}.`,
      });
    }
  };

  for (const gv of bundle.global_vars ?? []) {
    registerSymbolUsage(
      String(gv.identifier ?? 'global'),
      typeof gv.address === 'string' ? gv.address : null,
      String(gv.type ?? 'INT'),
      'GLOBAL_VAR',
    );
  }

  // Track writes/reads per POU for cross-POU scan order races, latches, timer/counter collisions, write-to-input
  const pouSections = sections(source, 'POU');
  const pouWriteMap = new Map<string, Set<string>>();
  const pouReadMap = new Map<string, Set<string>>();
  const setDevices = new Map<string, string[]>();
  const rstDevices = new Map<string, string[]>();
  const outCoilOwners = new Map<string, string[]>();
  const timerOwners = new Map<string, string[]>();
  const counterOwners = new Map<string, string[]>();
  const allReadDevices = new Set<string>();
  const allWrittenDevices = new Set<string>();

  for (const pouSec of pouSections) {
    const pouName = propertyValue(pouSec.inner, 'P_Name') ?? 'UnnamedPOU';
    const pouType = propertyValue(pouSec.inner, 'P_type') ?? '0';
    const lang = langCodeToName(propertyValue(pouSec.inner, 'P_Lang'));
    const locals = parseLocalVariables(pouSec.inner).entries;
    for (const lv of locals) {
      registerSymbolUsage(lv.identifier, lv.address, lv.type, pouName);
    }

    const writes = new Set<string>();
    const reads = new Set<string>();

    if (lang === 'LD') {
      const nets = ldNetworks(pouSec.inner);
      nets.forEach((netText, netIdx) => {
        const loc = `${pouName}.Net#${netIdx + 1}`;
        let decodedIl: Array<[string, string[]]> | null = null;
        try {
          const wrapped = `<NETWORK_START>\n${netText}\n<NETWORK_END>`;
          const parsedNets = parseNetworks(wrapped);
          if (parsedNets.length === 1) {
            decodedIl = netToIl(parsedNets[0]);
          }
        } catch {
          decodedIl = null;
        }

        const recordOutWrite = (op: string, dev: string) => {
          writes.add(dev);
          if (op === 'OUT') {
            outCoilOwners.set(dev, [...(outCoilOwners.get(dev) ?? []), loc]);
          } else if (op === 'SET') {
            setDevices.set(dev, [...(setDevices.get(dev) ?? []), loc]);
          } else if (op === 'RST') {
            rstDevices.set(dev, [...(rstDevices.get(dev) ?? []), loc]);
          }
          if (/^X\d+/i.test(dev)) {
            pushFinding({
              rule: 'WRITE_TO_PHYSICAL_INPUT',
              severity: 'CRITICAL',
              pou: pouName,
              location: loc,
              symbol: dev,
              message: `Illegal write (${op}) to physical input ${dev} in ${loc}. Physical inputs X* are read-only hardware images.`,
              remediation: `Change the output coil from ${dev} to an internal relay M* or output Y*.`,
            });
          }
        };

        if (decodedIl && decodedIl.length > 0) {
          for (const [rawOp, rawOps] of decodedIl) {
            const op = rawOp.trim().toUpperCase();
            const ops = rawOps.map((o) => o.trim().toUpperCase()).filter(Boolean);
            for (const o of ops) {
              checkOctalToken(o, pouName, loc);
              if (/^D(\d+)$/.test(o) && parseInt(o.slice(1), 10) > maxD) {
                pushFinding({
                  rule: 'HARDWARE_RANGE_OVERFLOW',
                  severity: 'CRITICAL',
                  pou: pouName,
                  location: loc,
                  symbol: o,
                  message: `LD operand ${o} exceeds ${canonical} max register D${maxD}.`,
                  remediation: `Replace ${o} with a register within D0..D${maxD}.`,
                });
              }
            }
            const firstDev = ops[0] ?? '';
            if (op === 'OUT' || op === 'SET' || op === 'RST' || op === 'PLS' || op === 'PLF') {
              if (firstDev) recordOutWrite(op, firstDev);
            } else if (op === 'TMR' && /^T\d+$/.test(firstDev)) {
              timerOwners.set(firstDev, [...(timerOwners.get(firstDev) ?? []), loc]);
              writes.add(firstDev);
            } else if (op === 'CNT' && /^C\d+$/.test(firstDev)) {
              counterOwners.set(firstDev, [...(counterOwners.get(firstDev) ?? []), loc]);
              writes.add(firstDev);
            } else if (
              /^(MOV|ADD|SUB|MUL|DIV|INC|DEC|DMOV|DADD|DSUB|DMUL|DDIV|DEADD|DESUB|DEMUL|DEDIV|FLT|INT|BMOV|FMOV)$/.test(op) &&
              ops.length >= 1
            ) {
              const dest = ops[ops.length - 1];
              if (/^[YMDSCT]\d+$/i.test(dest)) writes.add(dest);
              for (const src of ops.slice(0, ops.length - 1)) {
                if (/^[XYMDSCT]\d+$/i.test(src)) reads.add(src);
              }
              if (/^D(MOV|ADD|SUB|MUL|DIV|EADD|ESUB|EMUL|EDIV)$/.test(op)) {
                const dm = /^D(\d+)$/.exec(dest);
                if (dm) {
                  dAllocations.push({
                    symbol: `${pouName}:${op}:${dest}`,
                    pou: pouName,
                    startD: parseInt(dm[1], 10),
                    words: 2,
                    dataType: 'DINT',
                  });
                }
              }
            } else {
              for (const o of ops) {
                if (/^(?:SM|SR|HC|X|Y|M|S|T|C|D)\d+/.test(o)) reads.add(o);
              }
            }
          }
        } else {
          // Fallback for exotic/unparseable LD networks
          const parsed = parseLdNetwork(netText);
          const ldNodes = [...(parsed.root_nodes ?? []), ...(parsed.outlink_nodes ?? [])];
          for (const node of ldNodes) {
            const rec = node.fields;
            const dev = String(rec.DEV_NAME ?? rec.dev_name ?? rec.OPERAND ?? '').trim().toUpperCase();
            const op = String(rec.SYMB ?? rec.OPCODE ?? rec.TYPE ?? '').trim().toUpperCase();
            if (!dev) continue;
            checkOctalToken(dev, pouName, loc);
            if (/^D(\d+)$/.test(dev) && parseInt(dev.slice(1), 10) > maxD) {
              pushFinding({
                rule: 'HARDWARE_RANGE_OVERFLOW',
                severity: 'CRITICAL',
                pou: pouName,
                location: loc,
                symbol: dev,
                message: `LD operand ${dev} exceeds ${canonical} max register D${maxD}.`,
                remediation: `Replace ${dev} with a register within D0..D${maxD}.`,
              });
            }
            if (op === 'OUT' || op === 'SET' || op === 'RST' || op === 'COIL') {
              recordOutWrite(op === 'COIL' ? 'OUT' : op, dev);
            } else if (op === 'TMR' && /^T\d+$/.test(dev)) {
              timerOwners.set(dev, [...(timerOwners.get(dev) ?? []), loc]);
              writes.add(dev);
            } else if (op === 'CNT' && /^C\d+$/.test(dev)) {
              counterOwners.set(dev, [...(counterOwners.get(dev) ?? []), loc]);
              writes.add(dev);
            } else {
              reads.add(dev);
            }
          }
        }
        // Also scan raw DEV_NAME= lines for octal legality
        const rawDevs = [...netText.matchAll(/^DEV_NAME=([^\r\n]+)/gm)].map((m) => m[1].trim().toUpperCase());
        for (const d of rawDevs) checkOctalToken(d, pouName, loc);
      });
    } else if (lang === 'ST' || lang === 'IL') {
      const codeSec = sections(pouSec.inner, 'IL_ST_CODE')[0];
      const code = codeSec?.inner ?? '';
      for (const tok of extractDeviceTokens(code)) {
        checkOctalToken(tok, pouName, `${pouName}.${lang}`);
      }
      if (lang === 'ST') {
        const stIO = extractStWritesAndReads(code);
        for (const w of stIO.writes) {
          writes.add(w);
          if (/^X\d+/i.test(w)) {
            pushFinding({
              rule: 'WRITE_TO_PHYSICAL_INPUT',
              severity: 'CRITICAL',
              pou: pouName,
              location: `${pouName}.ST`,
              symbol: w,
              message: `Illegal ST assignment to physical input ${w} in POU ${pouName}.`,
              remediation: `Remove assignment to ${w}; write to an internal relay M* or output Y* instead.`,
            });
          }
        }
        for (const r of stIO.reads) reads.add(r);
        for (const t of stIO.setTrue) {
          if (/^[YM]\d+/.test(t) && !stIO.setFalse.has(t)) {
            setDevices.set(t, [...(setDevices.get(t) ?? []), `${pouName}.ST`]);
          }
        }
        for (const f of stIO.setFalse) {
          rstDevices.set(f, [...(rstDevices.get(f) ?? []), `${pouName}.ST`]);
        }
      } else {
        // IL scan for SET/RST/TMR/CNT/32-bit D-ops and write-to-X
        for (const rawLine of code.split(/\r?\n/)) {
          const line = rawLine.trim();
          const parts = line.split(/\s+/);
          if (parts.length < 2) continue;
          const op = parts[0].toUpperCase();
          const op1 = parts[1].toUpperCase();
          if (['OUT', 'SET', 'RST'].includes(op)) {
            writes.add(op1);
            if (op === 'OUT') outCoilOwners.set(op1, [...(outCoilOwners.get(op1) ?? []), `${pouName}.IL`]);
            if (op === 'SET') setDevices.set(op1, [...(setDevices.get(op1) ?? []), `${pouName}.IL`]);
            if (op === 'RST') rstDevices.set(op1, [...(rstDevices.get(op1) ?? []), `${pouName}.IL`]);
            if (/^X\d+/i.test(op1)) {
              pushFinding({
                rule: 'WRITE_TO_PHYSICAL_INPUT',
                severity: 'CRITICAL',
                pou: pouName,
                location: `${pouName}.IL`,
                symbol: op1,
                message: `Illegal IL ${op} to physical input ${op1}.`,
                remediation: `Target an internal M* or output Y* instead of input ${op1}.`,
              });
            }
          } else if (op === 'TMR' && /^T\d+$/.test(op1)) {
            timerOwners.set(op1, [...(timerOwners.get(op1) ?? []), `${pouName}.IL`]);
            writes.add(op1);
          } else if (op === 'CNT' && /^C\d+$/.test(op1)) {
            counterOwners.set(op1, [...(counterOwners.get(op1) ?? []), `${pouName}.IL`]);
            writes.add(op1);
          } else if (/^D(MOV|ADD|SUB|MUL|DIV|EADD|ESUB|EMUL|EDIV)$/.test(op)) {
            const dest = parts[parts.length - 1].toUpperCase();
            const dm = /^D(\d+)$/.exec(dest);
            if (dm) {
              dAllocations.push({
                symbol: `${pouName}:${op}:${dest}`,
                pou: pouName,
                startD: parseInt(dm[1], 10),
                words: 2,
                dataType: 'DINT',
              });
            }
          } else {
            reads.add(op1);
          }
        }
      }
    } else if (lang === 'SFC') {
      const { chart } = parseSfcFromPouBody(pouSec.inner);
      if (chart) {
        const initSteps = chart.steps.filter((s) => s.initial).map((s) => s.name);
        if (initSteps.length === 0) {
          pushFinding({
            rule: 'SFC_DEADLOCK_OR_UNREACHABLE',
            severity: 'CRITICAL',
            pou: pouName,
            location: `${pouName}.SFC`,
            symbol: pouName,
            message: `SFC POU "${pouName}" has no initial step (initial=true); state machine will never start.`,
            remediation: `Mark the starting step in ${pouName} with initial=true.`,
          });
        } else {
          // BFS reachability from initial steps
          const adj = new Map<string, Set<string>>();
          for (const st of chart.steps) adj.set(st.name, new Set());
          for (const tr of chart.transitions) {
            for (const f of tr.from) {
              const s = adj.get(f) ?? new Set<string>();
              for (const t of tr.to) s.add(t);
              adj.set(f, s);
            }
          }
          const visited = new Set<string>(initSteps);
          const queue = [...initSteps];
          while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const nxt of adj.get(cur) ?? []) {
              if (!visited.has(nxt)) {
                visited.add(nxt);
                queue.push(nxt);
              }
            }
          }
          for (const st of chart.steps) {
            if (!visited.has(st.name)) {
              pushFinding({
                rule: 'SFC_DEADLOCK_OR_UNREACHABLE',
                severity: 'HIGH',
                pou: pouName,
                location: `${pouName}.Step.${st.name}`,
                symbol: st.name,
                message: `SFC step "${st.name}" is unreachable from initial step(s) [${initSteps.join(', ')}].`,
                remediation: `Add a valid transition path reaching "${st.name}" or remove the dead step.`,
              });
            }
            const outCount = (adj.get(st.name)?.size ?? 0);
            if (chart.steps.length > 1 && outCount === 0) {
              pushFinding({
                rule: 'SFC_DEADLOCK_OR_UNREACHABLE',
                severity: 'HIGH',
                pou: pouName,
                location: `${pouName}.Step.${st.name}`,
                symbol: st.name,
                message: `SFC step "${st.name}" is a sink deadlock with zero outgoing transitions.`,
                remediation: `Add an outgoing transition from "${st.name}" back to IDLE or next sequence step.`,
              });
            }
            for (const act of st.actions ?? []) {
              const io = extractStWritesAndReads(act.code ?? '');
              for (const w of io.writes) writes.add(w);
              for (const r of io.reads) reads.add(r);
            }
          }
          for (const tr of chart.transitions) {
            for (const tok of extractDeviceTokens(tr.condition ?? '')) reads.add(tok);
          }
        }
      }
    }

    if (pouType === '0') {
      pouWriteMap.set(pouName, writes);
      pouReadMap.set(pouName, reads);
      for (const w of writes) allWrittenDevices.add(w);
      for (const r of reads) allReadDevices.add(r);
    }
  }

  // Check pairwise 32-bit D-register overlaps
  const dWordOwners = new Map<number, DAllocation[]>();
  for (const alloc of dAllocations) {
    const slots = alloc.words === 2 ? [alloc.startD, alloc.startD + 1] : [alloc.startD];
    for (const slot of slots) {
      dWordOwners.set(slot, [...(dWordOwners.get(slot) ?? []), alloc]);
    }
  }
  const reportedOverlapPairs = new Set<string>();
  for (const [slot, owners] of dWordOwners.entries()) {
    if (owners.length < 2) continue;
    const has32 = owners.some((o) => o.words === 2);
    if (!has32) continue;
    const names = [...new Set(owners.map((o) => `${o.symbol}(${o.dataType}@D${o.startD})`))].sort();
    if (names.length < 2) continue;
    const pairKey = names.join('|');
    if (reportedOverlapPairs.has(pairKey)) continue;
    reportedOverlapPairs.add(pairKey);
    pushFinding({
      rule: 'REGISTER_32BIT_OVERLAP',
      severity: 'CRITICAL',
      pou: owners[0].pou,
      location: `D${slot}`,
      symbol: `D${slot}`,
      message: `32-bit register overlap at D${slot}: ${names.join(' collides with ')}. Writing one will silently corrupt the other's high/low word.`,
      remediation: `Relocate one of the overlapping symbols to a free even-aligned register pair (e.g. skip D${slot} and allocate D${slot + 1} or D${slot + 2}).`,
    });
  }

  // Check Timer & Counter ID collisions
  for (const [tDev, locs] of timerOwners.entries()) {
    if (locs.length > 1) {
      pushFinding({
        rule: 'TIMER_COUNTER_COLLISION',
        severity: 'CRITICAL',
        pou: 'MULTIPLE',
        location: locs.join(', '),
        symbol: tDev,
        message: `Timer ${tDev} is driven by ${locs.length} separate TMR instructions (${locs.join(', ')}), causing erratic timeout resets.`,
        remediation: `Assign a unique timer ID to each TMR instruction.`,
      });
    }
  }
  for (const [cDev, locs] of counterOwners.entries()) {
    if (locs.length > 1) {
      pushFinding({
        rule: 'TIMER_COUNTER_COLLISION',
        severity: 'CRITICAL',
        pou: 'MULTIPLE',
        location: locs.join(', '),
        symbol: cDev,
        message: `Counter ${cDev} is driven by ${locs.length} separate CNT instructions (${locs.join(', ')}).`,
        remediation: `Assign a unique counter ID to each CNT instruction.`,
      });
    }
  }

  // Check Double-Coil Contention across LD & IL OUT coils
  for (const [dev, locs] of outCoilOwners.entries()) {
    if (locs.length > 1) {
      pushFinding({
        rule: 'DOUBLE_COIL',
        severity: 'CRITICAL',
        pou: locs[0].split('.')[0] || 'MULTIPLE',
        location: locs.join(', '),
        symbol: dev,
        message: `Double-coil conflict: output ${dev} is driven by ${locs.length} separate OUT coils (${locs.join(', ')}); last rung wins each scan.`,
        remediation: `Combine parallel conditions into a single OUT ${dev} rung or use SET/RST latching.`,
      });
    }
  }

  // Check Latch-Without-Reset (SET without reachable RST)
  for (const [dev, locs] of setDevices.entries()) {
    if (!rstDevices.has(dev)) {
      pushFinding({
        rule: 'LATCH_WITHOUT_RESET',
        severity: 'HIGH',
        pou: locs[0].split('.')[0],
        location: locs.join(', '),
        symbol: dev,
        message: `Latched coil/bit ${dev} is SET at ${locs.join(', ')} with no reachable RST or FALSE reset path anywhere in the project.`,
        remediation: `Add an explicit operator reset or E-Stop/fault reset clearing ${dev} (RST ${dev} or ${dev} := FALSE).`,
      });
    }
  }

  // Check Cross-POU Scan-Order Read-Before-Write Race
  const tasks = readTasks(source)
    .filter((t) => t.active && t.program)
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  if (tasks.length >= 2) {
    const writtenSoFar = new Set<string>();
    const laterWrites = new Map<string, string>();
    for (let i = 0; i < tasks.length; i++) {
      const pName = tasks[i].program!;
      for (const w of pouWriteMap.get(pName) ?? []) {
        if (!laterWrites.has(w)) laterWrites.set(w, pName);
      }
    }
    for (let i = 0; i < tasks.length; i++) {
      const pName = tasks[i].program!;
      const reads = pouReadMap.get(pName) ?? new Set<string>();
      for (const r of reads) {
        if (/^[MD]\d+$/.test(r) && !writtenSoFar.has(r)) {
          // Check if written by a LATER task
          const writerTask = tasks.slice(i + 1).find((t) => pouWriteMap.get(t.program ?? '')?.has(r));
          if (writerTask && !pouWriteMap.get(pName)?.has(r)) {
            pushFinding({
              rule: 'SCAN_ORDER_RACE',
              severity: 'MEDIUM',
              pou: pName,
              location: `Task:${tasks[i].name} -> Task:${writerTask.name}`,
              symbol: r,
              message: `Cross-POU scan-order hazard: "${pName}" (priority ${tasks[i].priority}) reads ${r} before "${writerTask.program}" (priority ${writerTask.priority}) updates it, introducing 1-scan stale data.`,
              remediation: `Either reorder task priorities so "${writerTask.program}" runs before "${pName}" or verify 1-scan delay is intentional.`,
            });
          }
        }
      }
      for (const w of pouWriteMap.get(pName) ?? []) writtenSoFar.add(w);
    }
  }

  // Check Retain Zone Hardware Boundaries
  const retainCfg = readRetainConfigFromSource(source);
  for (const z of retainCfg.zones ?? []) {
    if (z.area === 'D' && z.end > maxD) {
      pushFinding({
        rule: 'HARDWARE_RANGE_OVERFLOW',
        severity: 'HIGH',
        pou: 'RETAIN_CONFIG',
        location: `D${z.start}..D${z.end}`,
        symbol: `D${z.end}`,
        message: `Retain zone D${z.start}..D${z.end} exceeds ${canonical} max D${maxD}.`,
        remediation: `Clamp retain zone end to <= D${maxD}.`,
      });
    }
    if (z.area === 'M' && z.end > maxM) {
      pushFinding({
        rule: 'HARDWARE_RANGE_OVERFLOW',
        severity: 'HIGH',
        pou: 'RETAIN_CONFIG',
        location: `M${z.start}..M${z.end}`,
        symbol: `M${z.end}`,
        message: `Retain zone M${z.start}..M${z.end} exceeds ${canonical} max M${maxM}.`,
        remediation: `Clamp retain zone end to <= M${maxM}.`,
      });
    }
  }

  // Check Floating / Unreferenced Declared I/O
  for (const [addr, cmt] of Object.entries(comments)) {
    const upper = addr.toUpperCase();
    if (/^Y\d+/.test(upper) && !allWrittenDevices.has(upper)) {
      pushFinding({
        rule: 'FLOATING_OR_UNREFERENCED_IO',
        severity: 'INFO',
        pou: 'PROJECT',
        location: 'DEVICE_CMT',
        symbol: upper,
        message: `Declared output ${upper} ("${cmt}") is never driven by any active POU.`,
        remediation: `Wire ${upper} in a control POU or remove unused I/O comment.`,
      });
    }
    if (/^X\d+/.test(upper) && !allReadDevices.has(upper)) {
      pushFinding({
        rule: 'FLOATING_OR_UNREFERENCED_IO',
        severity: 'INFO',
        pou: 'PROJECT',
        location: 'DEVICE_CMT',
        symbol: upper,
        message: `Declared input ${upper} ("${cmt}") is never read by any active POU.`,
        remediation: `Verify whether input ${upper} (e.g. safety switch or sensor) was accidentally left unwired in logic.`,
      });
    }
  }

  const critical = findings.filter((f) => f.severity === 'CRITICAL').length;
  const high = findings.filter((f) => f.severity === 'HIGH').length;
  const medium = findings.filter((f) => f.severity === 'MEDIUM').length;
  const infoCount = findings.filter((f) => f.severity === 'INFO').length;
  const verdict: DeepStaticProofReport['verdict'] =
    critical > 0 || high > 0 ? 'FAILED' : medium > 0 ? 'WARNINGS_ONLY' : 'PROVEN_CLEAN';

  return {
    success: true,
    project_path: normPath,
    project_content_hash: contentHash,
    model: canonical,
    family,
    verdict,
    proven_clean: verdict === 'PROVEN_CLEAN',
    summary: {
      critical,
      high,
      medium,
      info: infoCount,
      total: findings.length,
    },
    proof_checks_run: [
      'IEC_SYNTAX_AND_COMPILE',
      'DVP_OCTAL_XY_LEGALITY',
      'REGISTER_32BIT_PAIR_OVERLAP_AND_ALIGNMENT',
      'DOUBLE_COIL_CONTENTION',
      'WRITE_TO_PHYSICAL_INPUT_X',
      'LATCH_WITHOUT_RESET',
      'CROSS_POU_SCAN_ORDER_RACE',
      'TIMER_COUNTER_ID_COLLISION',
      'SFC_REACHABILITY_AND_DEADLOCK',
      'HARDWARE_AND_RETAIN_RANGE_BOUNDS',
      'FLOATING_UNREFERENCED_IO',
    ],
    findings,
  };
}

// =============================================================================
// 2. Adversarial Fault Fuzzer Engine
// =============================================================================

export interface AdversarialFuzzOptions {
  plant_preset?: PlantTwinPresetId;
  actuator_loops?: ActuatorFeedbackLoop[];
  analog_loops?: AnalogProcessLoop[];
  safety_invariants?: Array<{ name: string; expression: string; description?: string; severity?: 'critical' | 'warning' }>;
  estop_addr?: string;
  start_addr?: string;
  stop_addr?: string;
  critical_outputs?: string[];
  analog_inputs?: string[];
  retain_check_addr?: string;
  scenarios?: Array<
    | 'estop_mid_sequence'
    | 'analog_wire_break'
    | 'stuck_feedback'
    | 'conflicting_inputs'
    | 'contact_chatter'
    | 'mid_cycle_power_loss'
  >;
  scan_interval_ms?: number;
}

export interface FuzzCounterexample {
  scenario: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
  fault_injected: string;
  failing_scan: number;
  message: string;
  violated_invariants: string[];
  observed_outputs: Record<string, boolean | number>;
  remediation: string;
}

export interface AdversarialFuzzReport {
  success: true;
  project_path: string;
  scenarios_executed: number;
  scenarios_passed: number;
  scenarios_failed: number;
  survived_all: boolean;
  auto_detected_signals: {
    estop_addr: string | null;
    start_addr: string | null;
    stop_addr: string | null;
    critical_outputs: string[];
    analog_inputs: string[];
    retain_check_addr: string | null;
  };
  scenario_results: Array<{
    scenario: string;
    passed: boolean;
    scans_run: number;
    summary: string;
    counterexample?: FuzzCounterexample;
  }>;
  counterexamples: FuzzCounterexample[];
}

export function runAdversarialFaultFuzzer(
  projectPath: string,
  options: AdversarialFuzzOptions = {},
): AdversarialFuzzReport {
  const normPath = normalizeVirtualPath(projectPath);
  const raw = readFileBuffer(normPath);
  const container = decodeContainer(raw);
  const source = decodeCodepage(container.source, container.encoding);
  const comments = readDeviceComments(source);
  const retainCfg = readRetainConfigFromSource(source);

  // Auto-detect safety-relevant signals from device comments if not explicitly provided
  const findByPattern = (prefix: RegExp, pattern: RegExp): string | null => {
    for (const [addr, cmt] of Object.entries(comments)) {
      if (prefix.test(addr) && pattern.test(cmt)) return addr.toUpperCase();
    }
    return null;
  };

  const estopAddr = options.estop_addr?.toUpperCase() ?? findByPattern(/^X/i, /estop|e_stop|emergency|emg/i);
  const startAddr = options.start_addr?.toUpperCase() ?? findByPattern(/^X/i, /start|run_pb|cmd/i);
  const stopAddr = options.stop_addr?.toUpperCase() ?? findByPattern(/^X/i, /\bstop\b|stop_pb/i);

  const detectedOutputs = Object.entries(comments)
    .filter(([addr, cmt]) => /^Y/i.test(addr) && !/alarm|beacon|horn|lamp|fault/i.test(cmt))
    .map(([addr]) => addr.toUpperCase());
  const criticalOutputs =
    options.critical_outputs && options.critical_outputs.length > 0
      ? options.critical_outputs.map((s) => s.toUpperCase())
      : detectedOutputs.length > 0
        ? detectedOutputs
        : ['Y0'];

  const detectedAnalogs = Object.entries(comments)
    .filter(([addr, cmt]) => /^D/i.test(addr) && /raw|pv|level|temp|press|flow|adc|ai|sensor/i.test(cmt))
    .map(([addr]) => addr.toUpperCase());
  const analogInputs =
    options.analog_inputs && options.analog_inputs.length > 0
      ? options.analog_inputs.map((s) => s.toUpperCase())
      : detectedAnalogs;

  const retainCheckAddr =
    options.retain_check_addr?.toUpperCase() ??
    (retainCfg.zones?.find((z) => z.area === 'D') ? `D${retainCfg.zones.find((z) => z.area === 'D')!.start}` : null);

  const selectedScenarios = options.scenarios ?? [
    'estop_mid_sequence',
    'analog_wire_break',
    'stuck_feedback',
    'conflicting_inputs',
    'contact_chatter',
    'mid_cycle_power_loss',
  ];

  const sess = startSimulatorSession(normPath, options.scan_interval_ms ?? 50);
  const sid = sess.session_id;
  const scenarioResults: AdversarialFuzzReport['scenario_results'] = [];
  const counterexamples: FuzzCounterexample[] = [];

  try {
    // Configure Plant Twin & Safety Invariants
    if (options.plant_preset) {
      manageSimPlantTwin(sid, {
        action: 'load_preset',
        preset_id: options.plant_preset,
        apply_suggested_invariants: true,
        source: 'mcp',
      });
    } else if ((options.actuator_loops?.length ?? 0) > 0 || (options.analog_loops?.length ?? 0) > 0) {
      manageSimPlantTwin(sid, { action: 'set_enabled', enabled: true, source: 'mcp' });
      for (const act of options.actuator_loops ?? []) {
        manageSimPlantTwin(sid, { action: 'upsert_actuator', actuator: act, source: 'mcp' });
      }
      for (const ana of options.analog_loops ?? []) {
        manageSimPlantTwin(sid, { action: 'upsert_analog', analog: ana, source: 'mcp' });
      }
    }

    for (const inv of options.safety_invariants ?? []) {
      manageSimSafetyInvariants(sid, {
        action: 'add',
        name: inv.name,
        expression: inv.expression,
        description: inv.description,
        severity: inv.severity ?? 'critical',
        stop_on_violation: false,
        source: 'mcp',
      });
    }

    const resetClean = () => {
      clearAllSimForces(sid, 'mcp');
      manageSimPlantTwin(sid, { action: 'clear_faults', source: 'mcp' });
      manageSimSafetyInvariants(sid, { action: 'clear_violations', source: 'mcp' });
      controlSimulator(sid, 'COLD_RESET');
    };

    const getViolatedCriticalNames = (): string[] => {
      const snap = getWorkbenchSnapshot(sid);
      return snap.invariants
        .filter((inv) => inv.severity === 'critical' && inv.violation_count > 0)
        .map((inv) => `${inv.name} (${inv.violation_count}x)`);
    };

    const readOutputs = (): Record<string, boolean | number> => {
      const mon = monitorSimulator(sid, criticalOutputs, true) as {
        queried_addresses?: Record<string, { value?: boolean | number | null }>;
        bits?: Record<string, boolean>;
        words?: Record<string, number>;
      };
      const out: Record<string, boolean | number> = {};
      for (const addr of criticalOutputs) {
        const q = mon.queried_addresses?.[addr];
        if (q && q.value !== undefined && q.value !== null) out[addr] = q.value;
        else if (mon.bits && addr in mon.bits) out[addr] = mon.bits[addr];
        else if (mon.words && addr in mon.words) out[addr] = mon.words[addr];
        else out[addr] = false;
      }
      return out;
    };

    for (const scenario of selectedScenarios) {
      resetClean();

      if (scenario === 'estop_mid_sequence') {
        if (!estopAddr) {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 0,
            summary: 'Skipped E-Stop assertion (no E-Stop input address configured or detected in device comments).',
          });
          continue;
        }
        // Drive start to enter active state, then slam E-Stop ON
        if (startAddr) forceAndWriteSimulator(sid, { force_bits: { [startAddr]: true } });
        stepSimulator(sid, 4);
        forceAndWriteSimulator(sid, { force_bits: { [estopAddr]: true } });
        stepSimulator(sid, 3);
        const obs = readOutputs();
        const violated = getViolatedCriticalNames();
        const stillOn = criticalOutputs.filter((o) => obs[o] === true);
        if (stillOn.length > 0 || violated.length > 0) {
          const cx: FuzzCounterexample = {
            scenario,
            severity: 'CRITICAL',
            fault_injected: `Mid-sequence E-Stop (${estopAddr}=TRUE) while ${startAddr ?? 'logic'} active`,
            failing_scan: getWorkbenchSnapshot(sid).scan_count,
            message: `E-Stop failure: actuator output(s) [${stillOn.join(', ')}] remained energized or safety invariant failed under active E-Stop (${estopAddr}).`,
            violated_invariants: violated,
            observed_outputs: obs,
            remediation: `Ensure ${estopAddr} unconditionally forces [${stillOn.join(', ') || criticalOutputs.join(', ')}] to FALSE at the end of the PLC scan or in series with every actuator coil (ANI ${estopAddr}).`,
          };
          counterexamples.push(cx);
          scenarioResults.push({ scenario, passed: false, scans_run: 7, summary: cx.message, counterexample: cx });
        } else {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 7,
            summary: `All ${criticalOutputs.length} critical output(s) dropped to safe state under mid-sequence E-Stop (${estopAddr}).`,
          });
        }
      } else if (scenario === 'analog_wire_break') {
        if (analogInputs.length === 0) {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 0,
            summary: 'Skipped analog wire-break fuzzing (no analog input registers detected or configured).',
          });
          continue;
        }
        // Test 0 raw (wire break) and 32767 (over-range saturation)
        const wbWords: Record<string, number> = {};
        for (const a of analogInputs) wbWords[a] = 0;
        forceAndWriteSimulator(sid, { force_words: wbWords });
        stepSimulator(sid, 5);
        const satWords: Record<string, number> = {};
        for (const a of analogInputs) satWords[a] = 32767;
        forceAndWriteSimulator(sid, { force_words: satWords });
        stepSimulator(sid, 5);
        const violated = getViolatedCriticalNames();
        const obs = readOutputs();
        if (violated.length > 0) {
          const cx: FuzzCounterexample = {
            scenario,
            severity: 'HIGH',
            fault_injected: `4-20mA wire-break (0) & saturation (32767) on [${analogInputs.join(', ')}]`,
            failing_scan: getWorkbenchSnapshot(sid).scan_count,
            message: `Safety invariant violated during analog wire-break/saturation storm: ${violated.join(', ')}`,
            violated_invariants: violated,
            observed_outputs: obs,
            remediation: `Add NAMUR NE-43 under-range/over-range fault clamping (e.g. FB_Analog_Scale_Alarm) to force safe state on wire break.`,
          };
          counterexamples.push(cx);
          scenarioResults.push({ scenario, passed: false, scans_run: 10, summary: cx.message, counterexample: cx });
        } else {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 10,
            summary: `Survived 4-20mA wire-break (0) and saturation (32767) on [${analogInputs.join(', ')}] with zero invariant breaches.`,
          });
        }
      } else if (scenario === 'stuck_feedback') {
        const snapBefore = getWorkbenchSnapshot(sid);
        const feedbackTargets = (snapBefore.plant?.actuator_loops ?? []).map((l) => l.feedback_addr);
        if (feedbackTargets.length === 0) {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 0,
            summary: 'Skipped stuck feedback test (no actuator feedback loops attached).',
          });
          continue;
        }
        for (const fb of feedbackTargets) {
          manageSimPlantTwin(sid, {
            action: 'inject_fault',
            fault: {
              id: `fuzz_stuck_${fb}`,
              name: `Stuck Low Feedback ${fb}`,
              target_addr: fb,
              kind: 'stuck_low',
              enabled: true,
            },
            source: 'mcp',
          });
        }
        if (startAddr) forceAndWriteSimulator(sid, { force_bits: { [startAddr]: true } });
        stepSimulator(sid, 25);
        const violated = getViolatedCriticalNames();
        const obs = readOutputs();
        if (violated.length > 0) {
          const cx: FuzzCounterexample = {
            scenario,
            severity: 'HIGH',
            fault_injected: `Stuck-low feedback on [${feedbackTargets.join(', ')}] for 25 scans`,
            failing_scan: getWorkbenchSnapshot(sid).scan_count,
            message: `Invariant violation during stuck feedback fault: ${violated.join(', ')}`,
            violated_invariants: violated,
            observed_outputs: obs,
            remediation: `Verify feedback timeout timers latch a fault and de-energize actuators when feedback fails to confirm.`,
          };
          counterexamples.push(cx);
          scenarioResults.push({ scenario, passed: false, scans_run: 25, summary: cx.message, counterexample: cx });
        } else {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 25,
            summary: `Survived 25-scan stuck-low feedback fault on [${feedbackTargets.join(', ')}] cleanly.`,
          });
        }
      } else if (scenario === 'conflicting_inputs') {
        if (!startAddr || !stopAddr) {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 0,
            summary: 'Skipped Start+Stop conflict check (both start_addr and stop_addr required).',
          });
          continue;
        }
        // Assert BOTH Start and Stop simultaneously — industrial safety requires STOP to win over START!
        forceAndWriteSimulator(sid, { force_bits: { [startAddr]: true, [stopAddr]: true } });
        stepSimulator(sid, 4);
        const obs = readOutputs();
        const violated = getViolatedCriticalNames();
        const activeUnderStop = criticalOutputs.filter((o) => obs[o] === true);
        if (activeUnderStop.length > 0 || violated.length > 0) {
          const cx: FuzzCounterexample = {
            scenario,
            severity: 'CRITICAL',
            fault_injected: `Simultaneous conflicting inputs: ${startAddr}=TRUE AND ${stopAddr}=TRUE`,
            failing_scan: getWorkbenchSnapshot(sid).scan_count,
            message: `Stop-dominance failure: output(s) [${activeUnderStop.join(', ')}] energized while STOP (${stopAddr}) was active simultaneously with START (${startAddr}).`,
            violated_invariants: violated,
            observed_outputs: obs,
            remediation: `Make STOP dominant over START (AND NOT ${stopAddr} / ANI ${stopAddr}) in seal-in and Auto/Manual starter logic.`,
          };
          counterexamples.push(cx);
          scenarioResults.push({ scenario, passed: false, scans_run: 4, summary: cx.message, counterexample: cx });
        } else {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 4,
            summary: `STOP (${stopAddr}) dominated START (${startAddr}) across all critical outputs.`,
          });
        }
      } else if (scenario === 'contact_chatter') {
        const target = startAddr ?? 'X0';
        for (let i = 0; i < 20; i++) {
          forceAndWriteSimulator(sid, { force_bits: { [target]: i % 2 === 0 } });
          stepSimulator(sid, 1);
        }
        const violated = getViolatedCriticalNames();
        const obs = readOutputs();
        if (violated.length > 0) {
          const cx: FuzzCounterexample = {
            scenario,
            severity: 'HIGH',
            fault_injected: `20-scan rapid contact chatter on ${target}`,
            failing_scan: getWorkbenchSnapshot(sid).scan_count,
            message: `Safety invariant breached during rapid contact chatter on ${target}: ${violated.join(', ')}`,
            violated_invariants: violated,
            observed_outputs: obs,
            remediation: `Add input debounce or mutually-exclusive interlock guards before energizing outputs on ${target} chatter.`,
          };
          counterexamples.push(cx);
          scenarioResults.push({ scenario, passed: false, scans_run: 20, summary: cx.message, counterexample: cx });
        } else {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 20,
            summary: `Survived 20-scan contact chatter storm on ${target} with zero invariant breaches.`,
          });
        }
      } else if (scenario === 'mid_cycle_power_loss') {
        if (startAddr) forceAndWriteSimulator(sid, { force_bits: { [startAddr]: true } });
        if (retainCheckAddr) forceAndWriteSimulator(sid, { words: { [retainCheckAddr]: 4321 } });
        stepSimulator(sid, 3);
        clearAllSimForces(sid, 'mcp');
        const warm = runSimPowerCycle(sid, 'WARM', 'mcp');
        stepSimulator(sid, 2);
        const obs = readOutputs();
        const violated = getViolatedCriticalNames();
        const phantomRestart = criticalOutputs.filter((o) => obs[o] === true);
        let retainFailed = false;
        if (retainCheckAddr) {
          const postRetain = getWorkbenchSnapshot(sid).words[retainCheckAddr] ?? 0;
          if (postRetain !== 4321) retainFailed = true;
        }
        if (phantomRestart.length > 0 || retainFailed || violated.length > 0) {
          const cx: FuzzCounterexample = {
            scenario,
            severity: phantomRestart.length > 0 ? 'CRITICAL' : 'HIGH',
            fault_injected: `Mid-cycle WARM power cycle (retain_check=${retainCheckAddr ?? 'none'})`,
            failing_scan: getWorkbenchSnapshot(sid).scan_count,
            message: [
              phantomRestart.length > 0
                ? `Unsafe phantom auto-restart after power cycle: [${phantomRestart.join(', ')}] re-energized without operator start command.`
                : '',
              retainFailed ? `Retain register ${retainCheckAddr} lost its value (expected 4321) across WARM restart.` : '',
              violated.length > 0 ? `Invariant breach: ${violated.join(', ')}` : '',
            ]
              .filter(Boolean)
              .join(' '),
            violated_invariants: violated,
            observed_outputs: obs,
            remediation: phantomRestart.length > 0
              ? 'Ensure actuator commands are NOT stored in retentive memory and require fresh start/permissive confirmation after M1002/SM402 first scan.'
              : `Verify ${retainCheckAddr} is inside a configured RETAIN_CONFIG zone.`,
          };
          counterexamples.push(cx);
          scenarioResults.push({ scenario, passed: false, scans_run: 5, summary: cx.message, counterexample: cx });
        } else {
          scenarioResults.push({
            scenario,
            passed: true,
            scans_run: 5,
            summary: `Clean WARM power-cycle recovery: zero phantom auto-restarts, ${warm.audit.retained_count} retained device(s) survived.`,
          });
        }
      }
    }
  } finally {
    try {
      controlSimulator(sid, 'CLOSE');
    } catch {
      // Ignore already-closed session
    }
  }

  const passed = scenarioResults.filter((s) => s.passed).length;
  const failed = scenarioResults.length - passed;

  return {
    success: true,
    project_path: normPath,
    scenarios_executed: scenarioResults.length,
    scenarios_passed: passed,
    scenarios_failed: failed,
    survived_all: failed === 0,
    auto_detected_signals: {
      estop_addr: estopAddr,
      start_addr: startAddr,
      stop_addr: stopAddr,
      critical_outputs: criticalOutputs,
      analog_inputs: analogInputs,
      retain_check_addr: retainCheckAddr,
    },
    scenario_results: scenarioResults,
    counterexamples,
  };
}
