import { parseLdNetwork } from './containers.js';
import type { Instruction } from './il2mpu.js';
import { netToIl, parseNetworks } from './mpu2il.js';
import type { FbdDiagram, SfcChart } from './sfcFbd.js';
import {
  CONTENT_WIDTH,
  MARGIN_X,
  PDF_COLORS,
  PdfWriter,
  estimateTextWidth,
  wrapTextLines,
} from './pdfWriter.js';

// =============================================================================
// 1. Deterministic IEC 61131-3 Ladder Diagram AST (Parsed Directly From .isp)
// =============================================================================

export type ContactKind = 'NO' | 'NC' | 'P' | 'N' | 'CMP';

export interface LdContactNode {
  kind: 'contact';
  contactType: ContactKind;
  device: string;
  operandLabel: string;
  comment?: string;
}

export interface LdSeriesNode {
  kind: 'series';
  items: LdExprNode[];
}

export interface LdParallelNode {
  kind: 'parallel';
  branches: LdExprNode[];
}

export type LdExprNode = LdContactNode | LdSeriesNode | LdParallelNode;

export interface LdOutputElement {
  kind: 'coil' | 'box';
  coilType?: 'OUT' | 'SET' | 'RST' | 'PLS' | 'PLF';
  op: string;
  device: string;
  operands: string[];
  comment?: string;
}

export interface StructuredLadderRung {
  index: number;
  netId: string;
  label: string;
  active: boolean;
  bookmark: boolean;
  comment: string;
  conditionTree: LdExprNode | null;
  outputs: LdOutputElement[];
  ilLines: string[];
}

const CONTACT_OPS: Record<string, { mode: 'LD' | 'AND' | 'OR'; contactType: ContactKind }> = {
  LD: { mode: 'LD', contactType: 'NO' },
  LDI: { mode: 'LD', contactType: 'NC' },
  LDP: { mode: 'LD', contactType: 'P' },
  LDF: { mode: 'LD', contactType: 'N' },
  AND: { mode: 'AND', contactType: 'NO' },
  ANI: { mode: 'AND', contactType: 'NC' },
  ANDP: { mode: 'AND', contactType: 'P' },
  ANDF: { mode: 'AND', contactType: 'N' },
  OR: { mode: 'OR', contactType: 'NO' },
  ORI: { mode: 'OR', contactType: 'NC' },
  ORP: { mode: 'OR', contactType: 'P' },
  ORF: { mode: 'OR', contactType: 'N' },
};

const COIL_OPS = new Set(['OUT', 'SET', 'RST', 'PLS', 'PLF']);

function isCompareContactOp(op: string): { mode: 'LD' | 'AND' | 'OR'; cmp: string } | null {
  const m = /^(LD|AND|OR)(D?(?:=|<>|>|<|>=|<=))$/.exec(op);
  if (!m) return null;
  return { mode: m[1] as 'LD' | 'AND' | 'OR', cmp: m[2] };
}

function combineSeries(left: LdExprNode, right: LdExprNode): LdSeriesNode {
  const items: LdExprNode[] = [];
  if (left.kind === 'series') items.push(...left.items);
  else items.push(left);
  if (right.kind === 'series') items.push(...right.items);
  else items.push(right);
  return { kind: 'series', items };
}

function combineParallel(top: LdExprNode, bottom: LdExprNode): LdParallelNode {
  const branches: LdExprNode[] = [];
  if (top.kind === 'parallel') branches.push(...top.branches);
  else branches.push(top);
  if (bottom.kind === 'parallel') branches.push(...bottom.branches);
  else branches.push(bottom);
  return { kind: 'parallel', branches };
}

function lookupComment(dev: string, deviceComments: Record<string, string>): string | undefined {
  const key = dev.trim().toUpperCase();
  return deviceComments[key] || deviceComments[dev.trim()] || undefined;
}

/**
 * Convert parsed IL instructions of a single LD network into a geometric Boolean Ladder AST.
 */
export function buildRungAstFromIl(
  instructions: Instruction[],
  deviceComments: Record<string, string>,
): { conditionTree: LdExprNode | null; outputs: LdOutputElement[] } {
  const stack: LdExprNode[] = [];
  const outputs: LdOutputElement[] = [];

  for (const [rawOp, rawOperands] of instructions) {
    const op = rawOp.trim().toUpperCase();
    const ops = rawOperands.map((o) => o.trim()).filter(Boolean);
    if (!op || op === 'END' || op === 'NOP' || op === 'MPS' || op === 'MRD' || op === 'MPP') {
      continue;
    }

    const contactInfo = CONTACT_OPS[op];
    if (contactInfo) {
      const dev = ops[0] ?? '?';
      const node: LdContactNode = {
        kind: 'contact',
        contactType: contactInfo.contactType,
        device: dev,
        operandLabel: dev,
        comment: lookupComment(dev, deviceComments),
      };
      if (contactInfo.mode === 'LD' || stack.length === 0) {
        stack.push(node);
      } else if (contactInfo.mode === 'AND') {
        const top = stack.pop()!;
        stack.push(combineSeries(top, node));
      } else {
        const top = stack.pop()!;
        stack.push(combineParallel(top, node));
      }
      continue;
    }

    const cmpInfo = isCompareContactOp(op);
    if (cmpInfo) {
      const label = `${cmpInfo.cmp} ${ops.join(' ')}`.trim();
      const dev = ops[0] ?? label;
      const node: LdContactNode = {
        kind: 'contact',
        contactType: 'CMP',
        device: dev,
        operandLabel: label,
        comment: lookupComment(dev, deviceComments),
      };
      if (cmpInfo.mode === 'LD' || stack.length === 0) {
        stack.push(node);
      } else if (cmpInfo.mode === 'AND') {
        const top = stack.pop()!;
        stack.push(combineSeries(top, node));
      } else {
        const top = stack.pop()!;
        stack.push(combineParallel(top, node));
      }
      continue;
    }

    if (op === 'ANB' && stack.length >= 2) {
      const right = stack.pop()!;
      const left = stack.pop()!;
      stack.push(combineSeries(left, right));
      continue;
    }
    if (op === 'ORB' && stack.length >= 2) {
      const bottom = stack.pop()!;
      const top = stack.pop()!;
      stack.push(combineParallel(top, bottom));
      continue;
    }

    // Output coils vs IEC instruction/function boxes
    if (COIL_OPS.has(op) && ops.length === 1) {
      const dev = ops[0];
      outputs.push({
        kind: 'coil',
        coilType: op as LdOutputElement['coilType'],
        op,
        device: dev,
        operands: ops,
        comment: lookupComment(dev, deviceComments),
      });
    } else {
      const primaryDev = ops[0] ?? '';
      outputs.push({
        kind: 'box',
        op,
        device: primaryDev,
        operands: ops,
        comment: primaryDev ? lookupComment(primaryDev, deviceComments) : undefined,
      });
    }
  }

  let conditionTree: LdExprNode | null = null;
  if (stack.length === 1) {
    conditionTree = stack[0];
  } else if (stack.length > 1) {
    conditionTree = { kind: 'series', items: stack };
  }

  return { conditionTree, outputs };
}

function extractRungComment(rawNetworkText: string): string {
  const m = /\(\s*\r?\n([\s\S]*?)\r?\n\*\)/.exec(rawNetworkText);
  if (!m) return '';
  return m[1]
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('META_IL='))
    .join(' ');
}

/**
 * Parse a single raw `<NETWORK_START>..<NETWORK_END>` body directly from an ISPSoft .isp file.
 */
export function parseStructuredLadderRung(
  rawNetworkBody: string,
  index: number,
  deviceComments: Record<string, string>,
): StructuredLadderRung {
  const parsedProps = parseLdNetwork(rawNetworkBody);
  const active = (parsedProps.properties.NET_ACTIVE ?? 'TRUE').toUpperCase() !== 'FALSE';
  const bookmark = (parsedProps.properties.NET_BOOKMARK ?? 'FALSE').toUpperCase() === 'TRUE';
  const label = (parsedProps.properties.NET_LABEL ?? '').trim();
  const netId = (parsedProps.properties.NET_ID ?? parsedProps.properties.NetworkID ?? String(index)).trim();
  const comment = extractRungComment(rawNetworkBody);

  const wrapped = `<NETWORK_START>\n${rawNetworkBody}\n<NETWORK_END>`;
  let instructions: Instruction[] = [];
  let ilLines: string[] = [];
  try {
    const nets = parseNetworks(wrapped);
    if (nets.length === 1) {
      instructions = netToIl(nets[0]);
      ilLines = instructions.map(([op, ops]) => (ops.length ? `${op} ${ops.join(', ')}` : op));
    }
  } catch {
    ilLines = ['(complex/unparsed LD network)'];
  }

  const { conditionTree, outputs } = buildRungAstFromIl(instructions, deviceComments);
  return {
    index,
    netId,
    label,
    active,
    bookmark,
    comment,
    conditionTree,
    outputs,
    ilLines,
  };
}

// =============================================================================
// 2. Recursive Vector Geometry Layout & Native PDF Drawing for Ladder Rungs
// =============================================================================

const CONTACT_CELL_W = 68;
const CMP_CELL_W = 92;
const BRANCH_ROW_H = 44;
const COIL_COL_W = 76;
const BOX_COL_W = 132;
const OUTPUT_ROW_H = 46;

interface NodeSize {
  width: number;
  height: number;
  wireOffsetY: number; // Y offset from top of node's bounding box to its horizontal signal wire
}

function measureExpr(node: LdExprNode): NodeSize {
  if (node.kind === 'contact') {
    const w = node.contactType === 'CMP' ? CMP_CELL_W : CONTACT_CELL_W;
    return { width: w, height: BRANCH_ROW_H, wireOffsetY: 20 };
  }
  if (node.kind === 'series') {
    const sizes = node.items.map(measureExpr);
    const totalW = sizes.reduce((acc, s) => acc + s.width, 0);
    const maxAbove = Math.max(...sizes.map((s) => s.wireOffsetY));
    const maxBelow = Math.max(...sizes.map((s) => s.height - s.wireOffsetY));
    return { width: totalW, height: maxAbove + maxBelow, wireOffsetY: maxAbove };
  }
  // parallel OR branches
  const branchSizes = node.branches.map(measureExpr);
  const maxW = Math.max(...branchSizes.map((s) => s.width)) + 16; // +16 for left/right branch stubs
  const totalH = branchSizes.reduce((acc, s) => acc + s.height, 0);
  const firstWireY = branchSizes[0]?.wireOffsetY ?? 20;
  return { width: maxW, height: totalH, wireOffsetY: firstWireY };
}

function drawContactSymbol(
  pdf: PdfWriter,
  node: LdContactNode,
  x: number,
  wireY: number,
  cellW: number,
): void {
  const cx = x + cellW / 2;
  const barHalfH = 7;

  // Device/operand label above symbol (avoid duplicating full expression on CMP boxes)
  const rawTopLabel = node.contactType === 'CMP' ? 'CMP' : node.operandLabel;
  const topLabel = wrapTextLines(rawTopLabel, node.contactType === 'CMP' ? 'F2' : 'F4', node.contactType === 'CMP' ? 6.6 : 7.4, cellW - 4, 1)[0] ?? rawTopLabel;
  pdf.drawTextCentered(topLabel, cx, wireY - 17, {
    font: node.contactType === 'CMP' ? 'F2' : 'F4',
    size: node.contactType === 'CMP' ? 6.6 : 7.4,
    color: node.contactType === 'CMP' ? PDF_COLORS.muted : PDF_COLORS.navy,
  });

  if (node.contactType === 'CMP') {
    const boxW = Math.min(cellW - 14, Math.max(46, estimateTextWidth(node.operandLabel, 'F3', 7) + 12));
    const bx = cx - boxW / 2;
    pdf.drawLine(x, wireY, bx, wireY, { color: PDF_COLORS.wire, width: 0.9 });
    pdf.drawLine(bx + boxW, wireY, x + cellW, wireY, { color: PDF_COLORS.wire, width: 0.9 });
    pdf.drawRect(bx, wireY - 8, boxW, 16, {
      fill: PDF_COLORS.navyLight,
      stroke: PDF_COLORS.rail,
      lineWidth: 0.9,
    });
    const inner = wrapTextLines(node.operandLabel, 'F4', 6.8, boxW - 6, 1)[0] ?? node.operandLabel;
    pdf.drawTextCentered(inner, cx, wireY - 3.6, { font: 'F4', size: 6.8, color: PDF_COLORS.navy });
  } else {
    const gap = 11;
    const lx = cx - gap / 2;
    const rx = cx + gap / 2;
    // Left and right connecting wires
    pdf.drawLine(x, wireY, lx, wireY, { color: PDF_COLORS.wire, width: 0.9 });
    pdf.drawLine(rx, wireY, x + cellW, wireY, { color: PDF_COLORS.wire, width: 0.9 });
    // Contact parallel plates | |
    pdf.drawLine(lx, wireY - barHalfH, lx, wireY + barHalfH, { color: PDF_COLORS.rail, width: 1.25 });
    pdf.drawLine(rx, wireY - barHalfH, rx, wireY + barHalfH, { color: PDF_COLORS.rail, width: 1.25 });

    if (node.contactType === 'NC') {
      // Diagonal negation slash /
      pdf.drawLine(lx + 1.5, wireY + barHalfH - 1, rx - 1.5, wireY - barHalfH + 1, {
        color: PDF_COLORS.crimson,
        width: 1.1,
      });
    } else if (node.contactType === 'P' || node.contactType === 'N') {
      pdf.drawTextCentered(node.contactType, cx, wireY - 3.5, {
        font: 'F2',
        size: 7.2,
        color: PDF_COLORS.accentBlue,
      });
    }
  }

  // Device comment neatly wrapped beneath contact
  if (node.comment) {
    const commentLines = wrapTextLines(node.comment, 'F1', 6.3, cellW - 4, 2);
    for (let i = 0; i < commentLines.length; i++) {
      pdf.drawTextCentered(commentLines[i], cx, wireY + 9 + i * 7.2, {
        font: 'F1',
        size: 6.3,
        color: PDF_COLORS.muted,
      });
    }
  }
}

function drawExprTree(
  pdf: PdfWriter,
  node: LdExprNode,
  x: number,
  topY: number,
  allocatedWidth: number,
  wireY: number,
  scaleX: number,
): void {
  if (node.kind === 'contact') {
    const naturalW = (node.contactType === 'CMP' ? CMP_CELL_W : CONTACT_CELL_W) * scaleX;
    drawContactSymbol(pdf, node, x, wireY, naturalW);
    if (allocatedWidth > naturalW + 0.5) {
      pdf.drawLine(x + naturalW, wireY, x + allocatedWidth, wireY, { color: PDF_COLORS.wire, width: 0.9 });
    }
    return;
  }

  if (node.kind === 'series') {
    let curX = x;
    for (const child of node.items) {
      const m = measureExpr(child);
      const childW = m.width * scaleX;
      drawExprTree(pdf, child, curX, wireY - m.wireOffsetY, childW, wireY, scaleX);
      curX += childW;
    }
    if (curX < x + allocatedWidth - 0.5) {
      pdf.drawLine(curX, wireY, x + allocatedWidth, wireY, { color: PDF_COLORS.wire, width: 0.9 });
    }
    return;
  }

  // Parallel OR branches
  const stub = 8 * scaleX;
  const innerX = x + stub;
  const innerRightX = x + allocatedWidth - stub;
  const innerW = Math.max(10, innerRightX - innerX);
  const branchSizes = node.branches.map(measureExpr);

  let curY = topY;
  const branchWireYs: number[] = [];
  for (let i = 0; i < node.branches.length; i++) {
    const bSize = branchSizes[i];
    const bWireY = curY + bSize.wireOffsetY;
    branchWireYs.push(bWireY);
    drawExprTree(pdf, node.branches[i], innerX, curY, innerW, bWireY, scaleX);
    curY += bSize.height;
  }

  // Entry/exit horizontal stubs on main wire + vertical bus bars connecting all branches
  const topBranchY = branchWireYs[0];
  const botBranchY = branchWireYs[branchWireYs.length - 1];
  pdf.drawLine(x, topBranchY, innerX, topBranchY, { color: PDF_COLORS.wire, width: 0.9 });
  pdf.drawLine(innerRightX, topBranchY, x + allocatedWidth, topBranchY, { color: PDF_COLORS.wire, width: 0.9 });
  if (branchWireYs.length > 1) {
    pdf.drawLine(innerX, topBranchY, innerX, botBranchY, { color: PDF_COLORS.rail, width: 1.05 });
    pdf.drawLine(innerRightX, topBranchY, innerRightX, botBranchY, { color: PDF_COLORS.rail, width: 1.05 });
  }
}

function drawCoilOutput(
  pdf: PdfWriter,
  out: LdOutputElement,
  boxLeftX: number,
  rightRailX: number,
  wireY: number,
): void {
  const cx = (boxLeftX + rightRailX) / 2;
  const r = 9.5;
  const lx = cx - r;
  const rx = cx + r;

  // Device address above coil
  const devLabel = wrapTextLines(out.device, 'F4', 7.6, rightRailX - boxLeftX - 4, 1)[0] ?? out.device;
  pdf.drawTextCentered(devLabel, cx, wireY - 17, {
    font: 'F4',
    size: 7.6,
    color: PDF_COLORS.navy,
  });

  // Wires to coil and right power rail
  pdf.drawLine(boxLeftX, wireY, lx - 1, wireY, { color: PDF_COLORS.wire, width: 0.9 });
  pdf.drawLine(rx + 1, wireY, rightRailX, wireY, { color: PDF_COLORS.wire, width: 0.9 });

  // Crisp left "(" and right ")" arcs using cubic Bezier curves
  pdf.drawBezier(lx + 2, wireY - 7.5, lx - 3.5, wireY - 3, lx - 3.5, wireY + 3, lx + 2, wireY + 7.5, {
    color: PDF_COLORS.rail,
    width: 1.25,
  });
  pdf.drawBezier(rx - 2, wireY - 7.5, rx + 3.5, wireY - 3, rx + 3.5, wireY + 3, rx - 2, wireY + 7.5, {
    color: PDF_COLORS.rail,
    width: 1.25,
  });

  const innerMarker =
    out.coilType === 'SET'
      ? 'S'
      : out.coilType === 'RST'
        ? 'R'
        : out.coilType === 'PLS'
          ? 'P'
          : out.coilType === 'PLF'
            ? 'N'
            : '';
  if (innerMarker) {
    pdf.drawTextCentered(innerMarker, cx, wireY - 3.8, {
      font: 'F2',
      size: 7.5,
      color: out.coilType === 'RST' ? PDF_COLORS.crimson : PDF_COLORS.emerald,
    });
  }

  if (out.comment) {
    const commentLines = wrapTextLines(out.comment, 'F1', 6.3, rightRailX - boxLeftX - 4, 2);
    for (let i = 0; i < commentLines.length; i++) {
      pdf.drawTextCentered(commentLines[i], cx, wireY + 9 + i * 7.2, {
        font: 'F1',
        size: 6.3,
        color: PDF_COLORS.muted,
      });
    }
  }
}

function drawInstructionBoxOutput(
  pdf: PdfWriter,
  out: LdOutputElement,
  boxLeftX: number,
  rightRailX: number,
  topY: number,
  wireY: number,
): number {
  const padX = 10;
  const bx = boxLeftX + padX;
  const bw = Math.max(76, rightRailX - bx - 10);
  const opLines = out.operands.length > 0 ? out.operands : ['(no operands)'];
  const bodyH = Math.max(18, opLines.length * 9.5 + 6);
  const headerH = 13;
  const totalH = headerH + bodyH;
  const boxTopY = Math.max(topY + 2, wireY - 12);

  // Entry EN wire & exit ENO wire to right rail
  pdf.drawLine(boxLeftX, wireY, bx, wireY, { color: PDF_COLORS.wire, width: 0.9 });
  pdf.drawLine(bx + bw, wireY, rightRailX, wireY, { color: PDF_COLORS.wire, width: 0.9 });

  // Instruction / FB rectangle
  pdf.drawRect(bx, boxTopY, bw, totalH, {
    fill: PDF_COLORS.white,
    stroke: PDF_COLORS.rail,
    lineWidth: 1.0,
  });
  pdf.drawRect(bx, boxTopY, bw, headerH, {
    fill: PDF_COLORS.navy,
    stroke: PDF_COLORS.rail,
    lineWidth: 0.8,
  });
  pdf.drawTextCentered(out.op, bx + bw / 2, boxTopY + 2.8, {
    font: 'F2',
    size: 7.4,
    color: PDF_COLORS.white,
  });

  // Operand pin lines
  for (let i = 0; i < opLines.length; i++) {
    const txt = wrapTextLines(opLines[i], 'F3', 6.8, bw - 10, 1)[0] ?? opLines[i];
    pdf.drawText(txt, bx + 5, boxTopY + headerH + 3 + i * 9.5, {
      font: 'F3',
      size: 6.8,
      color: PDF_COLORS.ink,
    });
  }

  return totalH + 10;
}

/**
 * Draw a complete IEC 61131-3 Ladder Diagram rung directly from parsed `.isp` network AST.
 * Automatically reserves space on the current page or breaks cleanly to the next page so
 * a rung is NEVER split in half.
 */
export function drawLadderRung(
  pdf: PdfWriter,
  rung: StructuredLadderRung,
  opts?: { includeIlFooter?: boolean },
): void {
  const hasBoxes = rung.outputs.some((o) => o.kind === 'box');
  const outColW = hasBoxes ? BOX_COL_W : COIL_COL_W;
  const condSize = rung.conditionTree
    ? measureExpr(rung.conditionTree)
    : { width: 40, height: BRANCH_ROW_H, wireOffsetY: 20 };

  const outputsHeight = Math.max(
    BRANCH_ROW_H,
    rung.outputs.reduce((sum, o) => {
      if (o.kind === 'box') {
        return sum + Math.max(OUTPUT_ROW_H, 28 + Math.max(1, o.operands.length) * 9.5);
      }
      return sum + OUTPUT_ROW_H;
    }, 0),
  );

  const headerH = 16;
  const commentLines = rung.comment ? wrapTextLines(rung.comment, 'F1', 7.4, CONTENT_WIDTH - 16, 3) : [];
  const commentH = commentLines.length > 0 ? commentLines.length * 9.5 + 8 : 0;
  const diagramH = Math.max(condSize.height, outputsHeight) + 12;
  const ilLines = opts?.includeIlFooter !== false && rung.ilLines.length > 0
    ? wrapTextLines(`IL: ${rung.ilLines.join(' ; ')}`, 'F3', 6.6, CONTENT_WIDTH - 14, 3)
    : [];
  const ilH = ilLines.length > 0 ? ilLines.length * 8.5 + 6 : 0;
  const totalRungH = headerH + commentH + diagramH + ilH + 8;

  pdf.ensureSpace(totalRungH);

  const startY = pdf.y;
  const railLeftX = MARGIN_X + 8;
  const railRightX = MARGIN_X + CONTENT_WIDTH - 8;

  // Rung outer card + header bar
  pdf.drawRect(MARGIN_X, startY, CONTENT_WIDTH, headerH, {
    fill: rung.active ? PDF_COLORS.navyLight : PDF_COLORS.amberBg,
    stroke: PDF_COLORS.border,
    lineWidth: 0.5,
  });
  const titleParts = [`Network ${rung.index} (ID ${rung.netId})`];
  if (rung.label) titleParts.push(`Label: ${rung.label}`);
  if (!rung.active) titleParts.push('[DISABLED]');
  if (rung.bookmark) titleParts.push('[BOOKMARK]');
  pdf.drawText(titleParts.join('  |  '), MARGIN_X + 7, startY + 4, {
    font: 'F2',
    size: 8,
    color: rung.active ? PDF_COLORS.navy : PDF_COLORS.amber,
  });

  let curY = startY + headerH;

  // Optional rung comment block
  if (commentLines.length > 0) {
    pdf.drawRect(MARGIN_X, curY, CONTENT_WIDTH, commentH, {
      fill: PDF_COLORS.zebra,
      stroke: PDF_COLORS.border,
      lineWidth: 0.4,
    });
    for (let i = 0; i < commentLines.length; i++) {
      pdf.drawText(commentLines[i], MARGIN_X + 8, curY + 4 + i * 9.5, {
        font: 'F1',
        size: 7.4,
        color: PDF_COLORS.muted,
      });
    }
    curY += commentH;
  }

  // Main vector schematic canvas
  const diagramTopY = curY;
  pdf.drawRect(MARGIN_X, diagramTopY, CONTENT_WIDTH, diagramH, {
    fill: PDF_COLORS.white,
    stroke: PDF_COLORS.border,
    lineWidth: 0.45,
  });

  // Thick vertical left & right power rails
  pdf.drawLine(railLeftX, diagramTopY + 4, railLeftX, diagramTopY + diagramH - 4, {
    color: PDF_COLORS.rail,
    width: 2.0,
  });
  pdf.drawLine(railRightX, diagramTopY + 4, railRightX, diagramTopY + diagramH - 4, {
    color: PDF_COLORS.rail,
    width: 2.0,
  });

  const condAvailW = Math.max(80, railRightX - railLeftX - outColW - 10);
  const scaleX = condSize.width > condAvailW ? condAvailW / condSize.width : 1.0;
  const mainWireY = diagramTopY + 6 + condSize.wireOffsetY;
  const outLeftX = railRightX - outColW;

  // Draw left condition tree (contacts + parallel OR branches)
  if (rung.conditionTree) {
    const drawnCondW = condSize.width * scaleX;
    drawExprTree(pdf, rung.conditionTree, railLeftX, diagramTopY + 6, drawnCondW, mainWireY, scaleX);
    // Horizontal bus connecting condition tree to output column
    if (railLeftX + drawnCondW < outLeftX) {
      pdf.drawLine(railLeftX + drawnCondW, mainWireY, outLeftX, mainWireY, {
        color: PDF_COLORS.wire,
        width: 0.9,
      });
    }
  } else {
    // Unconditional rung (straight rail-to-output wire)
    pdf.drawLine(railLeftX, mainWireY, outLeftX, mainWireY, {
      color: PDF_COLORS.wire,
      width: 0.9,
    });
  }

  // Draw output coils & instruction boxes (supports multiple parallel outputs on a rung)
  if (rung.outputs.length === 0) {
    pdf.drawLine(outLeftX, mainWireY, railRightX, mainWireY, {
      color: PDF_COLORS.wire,
      width: 0.9,
      dash: [3, 2],
    });
    pdf.drawTextCentered('(no output)', (outLeftX + railRightX) / 2, mainWireY - 12, {
      font: 'F1',
      size: 7,
      color: PDF_COLORS.muted,
    });
  } else {
    let outCurY = diagramTopY + 6;
    const outWireYs: number[] = [];
    for (let i = 0; i < rung.outputs.length; i++) {
      const out = rung.outputs[i];
      const oWireY = i === 0 ? mainWireY : outCurY + 20;
      outWireYs.push(oWireY);
      if (out.kind === 'coil') {
        drawCoilOutput(pdf, out, outLeftX, railRightX, oWireY);
        outCurY += OUTPUT_ROW_H;
      } else {
        const usedH = drawInstructionBoxOutput(pdf, out, outLeftX, railRightX, outCurY, oWireY);
        outCurY += Math.max(OUTPUT_ROW_H, usedH);
      }
    }
    if (outWireYs.length > 1) {
      pdf.drawLine(outLeftX, outWireYs[0], outLeftX, outWireYs[outWireYs.length - 1], {
        color: PDF_COLORS.rail,
        width: 1.05,
      });
    }
  }

  curY = diagramTopY + diagramH;

  // Optional IL footnote under rung
  if (ilLines.length > 0) {
    pdf.drawRect(MARGIN_X, curY, CONTENT_WIDTH, ilH, {
      fill: PDF_COLORS.codeBg,
      stroke: PDF_COLORS.border,
      lineWidth: 0.35,
    });
    for (let i = 0; i < ilLines.length; i++) {
      pdf.drawText(ilLines[i], MARGIN_X + 7, curY + 3 + i * 8.5, {
        font: 'F3',
        size: 6.6,
        color: PDF_COLORS.muted,
      });
    }
    curY += ilH;
  }

  pdf.y = curY + 8;
}

// =============================================================================
// 3. Vector SFC (Sequential Function Chart) & FBD Diagram Renderers
// =============================================================================

export function drawSfcChartVector(pdf: PdfWriter, chart: SfcChart): void {
  const stepX = MARGIN_X + 26;
  const stepW = 116;
  const actionX = stepX + stepW + 24;
  const actionW = CONTENT_WIDTH - (actionX - MARGIN_X) - 10;

  for (let i = 0; i < chart.steps.length; i++) {
    const step = chart.steps[i];
    const actions = step.actions ?? [];
    const blockH = Math.max(30, actions.length * 14 + 10);
    const outgoing = chart.transitions.filter((t) =>
      Array.isArray(t.from) ? t.from.includes(step.name) : String(t.from) === step.name,
    );
    const transH = outgoing.length > 0 ? outgoing.length * 22 + 8 : 0;

    pdf.ensureSpace(blockH + transH + 14);
    const y = pdf.y;

    // Step box (double-bordered if initial step per IEC 61131-3)
    pdf.drawRect(stepX, y, stepW, 24, {
      fill: step.initial ? PDF_COLORS.navyLight : PDF_COLORS.white,
      stroke: PDF_COLORS.rail,
      lineWidth: step.initial ? 1.4 : 0.9,
    });
    if (step.initial) {
      pdf.drawRect(stepX + 2.5, y + 2.5, stepW - 5, 19, {
        stroke: PDF_COLORS.rail,
        lineWidth: 0.6,
      });
    }
    pdf.drawTextCentered(step.name, stepX + stepW / 2, y + 7.5, {
      font: 'F2',
      size: 8.4,
      color: PDF_COLORS.navy,
    });

    // Action blocks wired to the right of the step
    if (actions.length > 0) {
      pdf.drawLine(stepX + stepW, y + 12, actionX, y + 12, { color: PDF_COLORS.wire, width: 0.9 });
      let ay = y;
      for (const act of actions) {
        pdf.drawRect(actionX, ay, 24, 14, {
          fill: PDF_COLORS.navy,
          stroke: PDF_COLORS.rail,
          lineWidth: 0.6,
        });
        pdf.drawTextCentered(act.qualifier, actionX + 12, ay + 3.2, {
          font: 'F2',
          size: 7.4,
          color: PDF_COLORS.white,
        });
        pdf.drawRect(actionX + 24, ay, actionW - 24, 14, {
          fill: PDF_COLORS.codeBg,
          stroke: PDF_COLORS.border,
          lineWidth: 0.6,
        });
        const codeText = wrapTextLines(act.code, 'F3', 7.2, actionW - 32, 1)[0] ?? act.code;
        pdf.drawText(codeText, actionX + 28, ay + 3.2, {
          font: 'F3',
          size: 7.2,
          color: PDF_COLORS.ink,
        });
        ay += 15;
      }
    }

    let curY = y + blockH;

    // Outgoing transition crossbars
    const cx = stepX + stepW / 2;
    for (const tr of outgoing) {
      pdf.drawLine(cx, curY - (blockH - 24), cx, curY + 18, { color: PDF_COLORS.rail, width: 1.0 });
      pdf.drawLine(cx - 12, curY + 8, cx + 12, curY + 8, { color: PDF_COLORS.rail, width: 1.8 });
      const toLabel = Array.isArray(tr.to) ? tr.to.join(', ') : String(tr.to);
      const trText = `${tr.name ? `${tr.name}: ` : ''}${tr.condition}  ->  ${toLabel}`;
      const trLine = wrapTextLines(trText, 'F3', 7.3, CONTENT_WIDTH - (cx + 22 - MARGIN_X), 1)[0] ?? trText;
      pdf.drawText(trLine, cx + 18, curY + 3.5, {
        font: 'F3',
        size: 7.3,
        color: PDF_COLORS.accentBlue,
      });
      curY += 22;
    }

    pdf.y = curY + 4;
  }
}

export function drawFbdDiagramVector(pdf: PdfWriter, diagram: FbdDiagram): void {
  const cols = 2;
  const gapX = 18;
  const colW = (CONTENT_WIDTH - gapX) / cols;

  for (let i = 0; i < diagram.blocks.length; i += cols) {
    const pair = diagram.blocks.slice(i, i + cols);
    const maxPins = Math.max(
      ...pair.map((b) => Math.max(Object.keys(b.inputs ?? {}).length, Object.keys(b.outputs ?? {}).length, 1)),
    );
    const boxH = 22 + maxPins * 13 + 8;
    pdf.ensureSpace(boxH + 12);

    const y = pdf.y;
    for (let c = 0; c < pair.length; c++) {
      const blk = pair[c];
      const x = MARGIN_X + c * (colW + gapX);
      const innerX = x + 44;
      const innerW = colW - 88;

      pdf.drawRect(innerX, y, innerW, boxH, {
        fill: PDF_COLORS.white,
        stroke: PDF_COLORS.rail,
        lineWidth: 1.0,
      });
      pdf.drawRect(innerX, y, innerW, 16, {
        fill: PDF_COLORS.navy,
        stroke: PDF_COLORS.rail,
        lineWidth: 0.8,
      });
      pdf.drawTextCentered(`${blk.id}: ${blk.op}`, innerX + innerW / 2, y + 4, {
        font: 'F2',
        size: 7.6,
        color: PDF_COLORS.white,
      });

      const inEntries = Object.entries(blk.inputs ?? {});
      inEntries.forEach(([pin, src], idx) => {
        const py = y + 23 + idx * 13;
        pdf.drawLine(x + 2, py, innerX, py, { color: PDF_COLORS.wire, width: 0.85 });
        const srcTxt = wrapTextLines(String(src), 'F3', 6.5, 40, 1)[0] ?? String(src);
        pdf.drawTextRight(srcTxt, innerX - 3, py - 8, { font: 'F3', size: 6.5, color: PDF_COLORS.muted });
        pdf.drawText(pin, innerX + 4, py - 3.5, { font: 'F2', size: 6.8, color: PDF_COLORS.navy });
      });

      const outEntries = Object.entries(blk.outputs ?? {});
      outEntries.forEach(([pin, dst], idx) => {
        const py = y + 23 + idx * 13;
        pdf.drawLine(innerX + innerW, py, x + colW - 2, py, { color: PDF_COLORS.wire, width: 0.85 });
        pdf.drawTextRight(pin, innerX + innerW - 4, py - 3.5, { font: 'F2', size: 6.8, color: PDF_COLORS.emerald });
        const dstTxt = wrapTextLines(String(dst), 'F3', 6.5, 40, 1)[0] ?? String(dst);
        pdf.drawText(dstTxt, innerX + innerW + 3, py - 8, { font: 'F3', size: 6.5, color: PDF_COLORS.ink });
      });
    }
    pdf.y = y + boxH + 12;
  }
}
