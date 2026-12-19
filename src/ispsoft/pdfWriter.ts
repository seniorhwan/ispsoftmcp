import zlib from 'node:zlib';

export type PdfFontId = 'F1' | 'F2' | 'F3' | 'F4';

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export const PDF_COLORS = {
  ink: { r: 0.067, g: 0.094, b: 0.153 } as RgbColor, // #111827
  muted: { r: 0.392, g: 0.455, b: 0.545 } as RgbColor, // #64748B
  navy: { r: 0.118, g: 0.227, b: 0.373 } as RgbColor, // #1E3A5F
  navyLight: { r: 0.929, g: 0.949, b: 0.976 } as RgbColor, // #EDF2F9
  border: { r: 0.796, g: 0.835, b: 0.882 } as RgbColor, // #CBD5E1
  zebra: { r: 0.973, g: 0.980, b: 0.988 } as RgbColor, // #F8FAFC
  codeBg: { r: 0.961, g: 0.969, b: 0.980 } as RgbColor, // #F5F7FA
  white: { r: 1, g: 1, b: 1 } as RgbColor,
  rail: { r: 0.094, g: 0.196, b: 0.329 } as RgbColor, // #183254
  wire: { r: 0.176, g: 0.239, b: 0.318 } as RgbColor, // #2D3D51
  emerald: { r: 0.020, g: 0.588, b: 0.412 } as RgbColor, // #059669
  emeraldBg: { r: 0.925, g: 0.992, b: 0.961 } as RgbColor,
  amber: { r: 0.706, g: 0.325, b: 0.035 } as RgbColor, // #B45309
  amberBg: { r: 0.996, g: 0.953, b: 0.780 } as RgbColor,
  crimson: { r: 0.725, g: 0.110, b: 0.110 } as RgbColor, // #B91C1C
  crimsonBg: { r: 0.996, g: 0.949, b: 0.949 } as RgbColor,
  accentBlue: { r: 0.145, g: 0.388, b: 0.922 } as RgbColor, // #2563EB
} as const;

export interface PdfTableColumn {
  header: string;
  width: number;
  align?: 'left' | 'center' | 'right';
  font?: PdfFontId;
}

export interface TocEntry {
  level: 1 | 2;
  title: string;
  pageNumber: number;
}

export interface PdfDocumentMeta {
  title: string;
  author: string;
  subject?: string;
  creator?: string;
  headerRight?: string;
  footerLeft?: string;
}

// A4 Portrait in PDF points (72 pt/in)
export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;
export const MARGIN_X = 38;
export const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
export const HEADER_BOTTOM_Y = 52;
export const FOOTER_TOP_Y = PAGE_HEIGHT - 38;
export const USABLE_BOTTOM_Y = FOOTER_TOP_Y - 12;

interface PageStream {
  ops: string[];
  suppressChrome: boolean;
  sectionLabel: string;
}

function fmt(n: number): string {
  const rounded = Math.round(n * 100) / 100;
  return Number.isFinite(rounded) ? String(rounded) : '0';
}

/**
 * Sanitize arbitrary Unicode text into clean WinAnsi / PDF Type1 printable ASCII
 * so standard PDF fonts (Helvetica, Courier) render crisply across all viewers.
 */
export function sanitizePdfText(raw: unknown): string {
  const s = raw === null || raw === undefined ? '' : String(raw);
  const replaced = s
    .replace(/\u2192|\u2794|\u27A1/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u2191/g, '^')
    .replace(/\u2193/g, 'v')
    .replace(/\u2014|\u2013/g, '-')
    .replace(/\u2018|\u2019/g, "'")
    .replace(/\u201C|\u201D/g, '"')
    .replace(/\u2022/g, '*')
    .replace(/\u2026/g, '...')
    .replace(/\u2264/g, '<=')
    .replace(/\u2265/g, '>=')
    .replace(/\u2260/g, '!=')
    .replace(/\u00B0/g, ' deg ')
    .replace(/\u00D7/g, 'x')
    .replace(/\t/g, '  ')
    .replace(/\r/g, '');
  let out = '';
  for (let i = 0; i < replaced.length; i++) {
    const code = replaced.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out += replaced[i];
    } else if (code === 0x0a) {
      out += '\n';
    } else if (code >= 0xa0 && code <= 0xff) {
      out += replaced[i];
    } else {
      out += '?';
    }
  }
  return out;
}

function escapePdfLiteral(text: string): string {
  return sanitizePdfText(text)
    .replace(/\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Fast, conservative character-width estimator for Helvetica (F1/F2) and Courier (F3/F4).
 */
export function estimateTextWidth(text: string, font: PdfFontId, size: number): number {
  const clean = sanitizePdfText(text).replace(/\n/g, ' ');
  if (font === 'F3' || font === 'F4') {
    return clean.length * size * 0.6;
  }
  const scale = font === 'F2' ? 1.12 : 1.0;
  let units = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if ('ilI.,;:\'!|[]() '.includes(ch)) units += 0.28;
    else if ('fjrt-/\\'.includes(ch)) units += 0.34;
    else if ('MW@#%&'.includes(ch)) units += 0.85;
    else if (ch >= 'A' && ch <= 'Z') units += 0.67;
    else if (ch >= '0' && ch <= '9') units += 0.56;
    else units += 0.53;
  }
  return units * size * scale;
}

export function wrapTextLines(text: string, font: PdfFontId, size: number, maxWidth: number, maxLines?: number): string[] {
  const safeWidth = Math.max(12, maxWidth);
  const paragraphs = sanitizePdfText(text).split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    if (!para.trim()) {
      lines.push('');
      continue;
    }
    const words = para.split(/\s+/);
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (estimateTextWidth(candidate, font, size) <= safeWidth) {
        current = candidate;
      } else if (!current) {
        // Prefer breaking long identifiers cleanly on _, /, -, . before hard-splitting chars
        const parts = word.split(/(?<=[_\-/.])/);
        let chunk = '';
        for (const part of parts) {
          if (estimateTextWidth(chunk + part, font, size) <= safeWidth) {
            chunk += part;
          } else if (chunk) {
            lines.push(chunk);
            if (estimateTextWidth(part, font, size) <= safeWidth) {
              chunk = part;
            } else {
              chunk = '';
              for (const ch of part) {
                if (estimateTextWidth(chunk + ch, font, size) > safeWidth && chunk) {
                  lines.push(chunk);
                  chunk = ch;
                } else {
                  chunk += ch;
                }
              }
            }
          } else {
            for (const ch of part) {
              if (estimateTextWidth(chunk + ch, font, size) > safeWidth && chunk) {
                lines.push(chunk);
                chunk = ch;
              } else {
                chunk += ch;
              }
            }
          }
        }
        current = chunk;
      } else {
        lines.push(current);
        if (estimateTextWidth(word, font, size) <= safeWidth) {
          current = word;
        } else {
          const parts = word.split(/(?<=[_\-/.])/);
          let chunk = '';
          for (const part of parts) {
            if (estimateTextWidth(chunk + part, font, size) <= safeWidth) {
              chunk += part;
            } else if (chunk) {
              lines.push(chunk);
              chunk = estimateTextWidth(part, font, size) <= safeWidth ? part : '';
              if (!chunk) {
                for (const ch of part) {
                  if (estimateTextWidth(chunk + ch, font, size) > safeWidth && chunk) {
                    lines.push(chunk);
                    chunk = ch;
                  } else {
                    chunk += ch;
                  }
                }
              }
            } else {
              for (const ch of part) {
                if (estimateTextWidth(chunk + ch, font, size) > safeWidth && chunk) {
                  lines.push(chunk);
                  chunk = ch;
                } else {
                  chunk += ch;
                }
              }
            }
          }
          current = chunk;
        }
      }
    }
    if (current) lines.push(current);
  }

  if (lines.length === 0) lines.push('');
  if (maxLines && lines.length > maxLines) {
    const sliced = lines.slice(0, maxLines);
    const last = sliced[maxLines - 1];
    sliced[maxLines - 1] = last.length > 3 ? `${last.slice(0, Math.max(1, last.length - 3))}...` : '...';
    return sliced;
  }
  return lines;
}

function pdfDateString(date: Date): string {
  const pad = (v: number) => String(v).padStart(2, '0');
  return `D:${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

/**
 * Pure-Node PDF 1.4 Vector Document Writer (zero external dependencies, zlib FlateDecode streams).
 * Uses intuitive top-down coordinates (y=0 at top of A4 page) converted internally to PDF coordinates.
 */
export class PdfWriter {
  private pages: PageStream[] = [];
  private activePageIdx = -1;
  private cursorY = HEADER_BOTTOM_Y;
  private currentSection = '';
  private tocEntries: TocEntry[] = [];
  private tocPageIndices: number[] = [];
  readonly meta: PdfDocumentMeta;

  constructor(meta: PdfDocumentMeta) {
    this.meta = meta;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  get currentPageNumber(): number {
    return this.activePageIdx + 1;
  }

  get y(): number {
    return this.cursorY;
  }

  set y(val: number) {
    this.cursorY = val;
  }

  get remainingHeight(): number {
    return Math.max(0, USABLE_BOTTOM_Y - this.cursorY);
  }

  setSectionLabel(label: string): void {
    this.currentSection = label;
    if (this.activePageIdx >= 0 && !this.pages[this.activePageIdx].sectionLabel) {
      this.pages[this.activePageIdx].sectionLabel = label;
    }
  }

  addPage(options?: { suppressChrome?: boolean; sectionLabel?: string }): number {
    const sectionLabel = options?.sectionLabel ?? this.currentSection;
    const page: PageStream = {
      ops: [],
      suppressChrome: options?.suppressChrome === true,
      sectionLabel,
    };
    this.pages.push(page);
    this.activePageIdx = this.pages.length - 1;
    this.cursorY = options?.suppressChrome ? MARGIN_X : HEADER_BOTTOM_Y + 8;
    return this.activePageIdx;
  }

  /**
   * Reserve a blank Table-of-Contents page to be populated in pass 2 once exact page numbers are known.
   */
  reserveTocPage(): number {
    const idx = this.addPage({ suppressChrome: false, sectionLabel: 'Table of Contents' });
    this.tocPageIndices.push(idx);
    return idx;
  }

  recordToc(level: 1 | 2, title: string): void {
    if (this.activePageIdx < 0) return;
    this.tocEntries.push({
      level,
      title: sanitizePdfText(title),
      pageNumber: this.activePageIdx + 1,
    });
  }

  ensureSpace(requiredHeight: number, nextSectionLabel?: string): boolean {
    if (this.activePageIdx < 0) {
      this.addPage({ sectionLabel: nextSectionLabel });
      return true;
    }
    if (this.cursorY + requiredHeight > USABLE_BOTTOM_Y) {
      this.addPage({ sectionLabel: nextSectionLabel ?? this.currentSection });
      return true;
    }
    return false;
  }

  private emit(op: string, targetPageIdx = this.activePageIdx): void {
    if (targetPageIdx < 0 || targetPageIdx >= this.pages.length) {
      this.addPage();
      targetPageIdx = this.activePageIdx;
    }
    this.pages[targetPageIdx].ops.push(op);
  }

  private pdfY(topY: number): number {
    return PAGE_HEIGHT - topY;
  }

  private setStroke(color: RgbColor, pageIdx = this.activePageIdx): void {
    this.emit(`${fmt(color.r)} ${fmt(color.g)} ${fmt(color.b)} RG`, pageIdx);
  }

  private setFill(color: RgbColor, pageIdx = this.activePageIdx): void {
    this.emit(`${fmt(color.r)} ${fmt(color.g)} ${fmt(color.b)} rg`, pageIdx);
  }

  drawLine(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    opts?: { color?: RgbColor; width?: number; dash?: [number, number]; pageIdx?: number },
  ): void {
    const pIdx = opts?.pageIdx ?? this.activePageIdx;
    this.emit('q', pIdx);
    this.setStroke(opts?.color ?? PDF_COLORS.ink, pIdx);
    this.emit(`${fmt(opts?.width ?? 0.75)} w`, pIdx);
    if (opts?.dash) {
      this.emit(`[${fmt(opts.dash[0])} ${fmt(opts.dash[1])}] 0 d`, pIdx);
    }
    this.emit(`${fmt(x1)} ${fmt(this.pdfY(y1))} m ${fmt(x2)} ${fmt(this.pdfY(y2))} l S`, pIdx);
    this.emit('Q', pIdx);
  }

  drawRect(
    x: number,
    y: number,
    w: number,
    h: number,
    opts?: { fill?: RgbColor; stroke?: RgbColor; lineWidth?: number; pageIdx?: number },
  ): void {
    const pIdx = opts?.pageIdx ?? this.activePageIdx;
    const py = this.pdfY(y + h);
    this.emit('q', pIdx);
    if (opts?.fill) this.setFill(opts.fill, pIdx);
    if (opts?.stroke) {
      this.setStroke(opts.stroke, pIdx);
      this.emit(`${fmt(opts.lineWidth ?? 0.6)} w`, pIdx);
    }
    const mode = opts?.fill && opts?.stroke ? 'B' : opts?.fill ? 'f' : 'S';
    this.emit(`${fmt(x)} ${fmt(py)} ${fmt(w)} ${fmt(h)} re ${mode}`, pIdx);
    this.emit('Q', pIdx);
  }

  /**
   * Draw a smooth cubic Bezier curve in top-down coordinates (used for Ladder Diagram coils `--( )--`).
   */
  drawBezier(
    x0: number,
    y0: number,
    cx1: number,
    cy1: number,
    cx2: number,
    cy2: number,
    x3: number,
    y3: number,
    opts?: { color?: RgbColor; width?: number; pageIdx?: number },
  ): void {
    const pIdx = opts?.pageIdx ?? this.activePageIdx;
    this.emit('q', pIdx);
    this.setStroke(opts?.color ?? PDF_COLORS.ink, pIdx);
    this.emit(`${fmt(opts?.width ?? 1.0)} w`, pIdx);
    this.emit(
      `${fmt(x0)} ${fmt(this.pdfY(y0))} m ${fmt(cx1)} ${fmt(this.pdfY(cy1))} ${fmt(cx2)} ${fmt(this.pdfY(cy2))} ${fmt(x3)} ${fmt(this.pdfY(y3))} c S`,
      pIdx,
    );
    this.emit('Q', pIdx);
  }

  drawText(
    text: string,
    x: number,
    yTop: number,
    opts?: { font?: PdfFontId; size?: number; color?: RgbColor; pageIdx?: number },
  ): void {
    const pIdx = opts?.pageIdx ?? this.activePageIdx;
    const font = opts?.font ?? 'F1';
    const size = opts?.size ?? 9;
    const color = opts?.color ?? PDF_COLORS.ink;
    // Baseline positioned nicely below yTop
    const baselineY = this.pdfY(yTop + size * 0.82);
    this.emit('q', pIdx);
    this.setFill(color, pIdx);
    this.emit(`BT /${font} ${fmt(size)} Tf 1 0 0 1 ${fmt(x)} ${fmt(baselineY)} Tm (${escapePdfLiteral(text)}) Tj ET`, pIdx);
    this.emit('Q', pIdx);
  }

  drawTextCentered(
    text: string,
    centerX: number,
    yTop: number,
    opts?: { font?: PdfFontId; size?: number; color?: RgbColor; pageIdx?: number },
  ): void {
    const font = opts?.font ?? 'F1';
    const size = opts?.size ?? 9;
    const w = estimateTextWidth(text, font, size);
    this.drawText(text, centerX - w / 2, yTop, opts);
  }

  drawTextRight(
    text: string,
    rightX: number,
    yTop: number,
    opts?: { font?: PdfFontId; size?: number; color?: RgbColor; pageIdx?: number },
  ): void {
    const font = opts?.font ?? 'F1';
    const size = opts?.size ?? 9;
    const w = estimateTextWidth(text, font, size);
    this.drawText(text, rightX - w, yTop, opts);
  }

  drawBadge(
    label: string,
    x: number,
    yTop: number,
    opts?: { bg?: RgbColor; fg?: RgbColor; border?: RgbColor; size?: number },
  ): number {
    const size = opts?.size ?? 7.5;
    const textW = estimateTextWidth(label, 'F2', size);
    const padX = 5;
    const w = textW + padX * 2;
    const h = size + 5;
    this.drawRect(x, yTop, w, h, {
      fill: opts?.bg ?? PDF_COLORS.navyLight,
      stroke: opts?.border ?? PDF_COLORS.border,
      lineWidth: 0.5,
    });
    this.drawText(label, x + padX, yTop + 2.2, {
      font: 'F2',
      size,
      color: opts?.fg ?? PDF_COLORS.navy,
    });
    return w;
  }

  drawSectionHeader(sectionNum: string, title: string, subtitle?: string): void {
    const blockH = subtitle ? 44 : 30;
    this.ensureSpace(blockH + 36, `${sectionNum}. ${title}`);
    this.setSectionLabel(`${sectionNum}. ${title}`);
    this.recordToc(1, `${sectionNum}. ${title}`);

    const y = this.cursorY;
    this.drawRect(MARGIN_X, y, CONTENT_WIDTH, 24, { fill: PDF_COLORS.navy });
    this.drawText(`${sectionNum}. ${title}`, MARGIN_X + 10, y + 6.5, {
      font: 'F2',
      size: 11.5,
      color: PDF_COLORS.white,
    });
    this.cursorY = y + 28;
    if (subtitle) {
      const subLines = wrapTextLines(subtitle, 'F1', 8.5, CONTENT_WIDTH);
      for (const line of subLines) {
        this.drawText(line, MARGIN_X, this.cursorY, { font: 'F1', size: 8.5, color: PDF_COLORS.muted });
        this.cursorY += 11;
      }
      this.cursorY += 4;
    } else {
      this.cursorY += 4;
    }
  }

  drawSubHeader(title: string, opts?: { badge?: string; recordInToc?: boolean }): void {
    this.ensureSpace(34);
    if (opts?.recordInToc) {
      this.recordToc(2, title);
    }
    const y = this.cursorY;
    this.drawRect(MARGIN_X, y, CONTENT_WIDTH, 18, {
      fill: PDF_COLORS.navyLight,
      stroke: PDF_COLORS.border,
      lineWidth: 0.5,
    });
    this.drawRect(MARGIN_X, y, 3.5, 18, { fill: PDF_COLORS.navy });
    this.drawText(title, MARGIN_X + 9, y + 4.5, {
      font: 'F2',
      size: 9.5,
      color: PDF_COLORS.navy,
    });
    if (opts?.badge) {
      const bw = estimateTextWidth(opts.badge, 'F2', 7.5) + 10;
      this.drawBadge(opts.badge, MARGIN_X + CONTENT_WIDTH - bw - 4, y + 2.8, {
        bg: PDF_COLORS.white,
        fg: PDF_COLORS.navy,
        border: PDF_COLORS.border,
        size: 7.5,
      });
    }
    this.cursorY = y + 23;
  }

  drawKeyValueGrid(entries: Array<[string, string]>, cols = 2): void {
    const colW = CONTENT_WIDTH / cols;
    const rowH = 18;
    for (let i = 0; i < entries.length; i += cols) {
      this.ensureSpace(rowH + 2);
      const y = this.cursorY;
      for (let c = 0; c < cols; c++) {
        const pair = entries[i + c];
        if (!pair) continue;
        const x = MARGIN_X + c * colW;
        this.drawRect(x, y, colW, rowH, {
          fill: i % (cols * 2) === 0 ? PDF_COLORS.zebra : PDF_COLORS.white,
          stroke: PDF_COLORS.border,
          lineWidth: 0.4,
        });
        const labelW = Math.min(116, colW * 0.45);
        const labelText = wrapTextLines(pair[0], 'F2', 7.6, labelW - 10, 1)[0] ?? pair[0];
        this.drawText(labelText, x + 5, y + 5, { font: 'F2', size: 7.6, color: PDF_COLORS.muted });
        const valAvailW = colW - labelW - 8;
        const valSize = estimateTextWidth(pair[1], 'F3', 7.6) <= valAvailW ? 7.6 : 6.7;
        const valLines = wrapTextLines(pair[1], 'F3', valSize, valAvailW, 1);
        this.drawText(valLines[0] ?? '', x + labelW, y + 5.2, { font: 'F3', size: valSize, color: PDF_COLORS.ink });
      }
      this.cursorY = y + rowH;
    }
    this.cursorY += 8;
  }

  drawTable(
    columns: PdfTableColumn[],
    rows: string[][],
    opts?: { fontSize?: number; emptyMessage?: string },
  ): void {
    const fontSize = opts?.fontSize ?? 7.8;
    const lineH = fontSize + 2.8;
    const headerH = 18;

    if (rows.length === 0) {
      this.ensureSpace(22);
      this.drawRect(MARGIN_X, this.cursorY, CONTENT_WIDTH, 18, {
        fill: PDF_COLORS.zebra,
        stroke: PDF_COLORS.border,
        lineWidth: 0.4,
      });
      this.drawText(opts?.emptyMessage ?? 'None defined in project.', MARGIN_X + 8, this.cursorY + 5, {
        font: 'F1',
        size: 8.2,
        color: PDF_COLORS.muted,
      });
      this.cursorY += 24;
      return;
    }

    const drawHeader = () => {
      const y = this.cursorY;
      let x = MARGIN_X;
      this.drawRect(MARGIN_X, y, CONTENT_WIDTH, headerH, {
        fill: PDF_COLORS.navy,
        stroke: PDF_COLORS.navy,
        lineWidth: 0.5,
      });
      for (const col of columns) {
        const maxHdrW = Math.max(12, col.width - 6);
        const hdrSize = estimateTextWidth(col.header, 'F2', fontSize) <= maxHdrW ? fontSize : Math.max(6.2, fontSize - 0.8);
        const hdrText = wrapTextLines(col.header, 'F2', hdrSize, maxHdrW, 1)[0] ?? col.header;
        if (col.align === 'right') {
          this.drawTextRight(hdrText, x + col.width - 4, y + 5, { font: 'F2', size: hdrSize, color: PDF_COLORS.white });
        } else if (col.align === 'center') {
          this.drawTextCentered(hdrText, x + col.width / 2, y + 5, { font: 'F2', size: hdrSize, color: PDF_COLORS.white });
        } else {
          this.drawText(hdrText, x + 4, y + 5, { font: 'F2', size: hdrSize, color: PDF_COLORS.white });
        }
        x += col.width;
      }
      this.cursorY = y + headerH;
    };

    this.ensureSpace(headerH + lineH + 10);
    drawHeader();

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx];
      const wrappedCells = columns.map((col, cIdx) =>
        wrapTextLines(row[cIdx] ?? '', col.font ?? 'F1', fontSize, col.width - 8, 4),
      );
      const maxLines = Math.max(1, ...wrappedCells.map((lines) => lines.length));
      const rowH = maxLines * lineH + 6;

      if (this.cursorY + rowH > USABLE_BOTTOM_Y) {
        this.addPage({ sectionLabel: this.currentSection });
        drawHeader();
      }

      const y = this.cursorY;
      const bg = rIdx % 2 === 1 ? PDF_COLORS.zebra : PDF_COLORS.white;
      this.drawRect(MARGIN_X, y, CONTENT_WIDTH, rowH, {
        fill: bg,
        stroke: PDF_COLORS.border,
        lineWidth: 0.35,
      });

      let x = MARGIN_X;
      for (let cIdx = 0; cIdx < columns.length; cIdx++) {
        const col = columns[cIdx];
        if (cIdx > 0) {
          this.drawLine(x, y, x, y + rowH, { color: PDF_COLORS.border, width: 0.35 });
        }
        const cellLines = wrappedCells[cIdx];
        const font = col.font ?? 'F1';
        for (let lIdx = 0; lIdx < cellLines.length; lIdx++) {
          const ly = y + 3.5 + lIdx * lineH;
          if (col.align === 'right') {
            this.drawTextRight(cellLines[lIdx], x + col.width - 4, ly, { font, size: fontSize, color: PDF_COLORS.ink });
          } else if (col.align === 'center') {
            this.drawTextCentered(cellLines[lIdx], x + col.width / 2, ly, { font, size: fontSize, color: PDF_COLORS.ink });
          } else {
            this.drawText(cellLines[lIdx], x + 4, ly, { font, size: fontSize, color: PDF_COLORS.ink });
          }
        }
        x += col.width;
      }
      this.cursorY = y + rowH;
    }
    this.cursorY += 10;
  }

  drawCodeBlock(title: string, sourceText: string, opts?: { fontSize?: number }): void {
    const fontSize = opts?.fontSize ?? 7.6;
    const lineH = fontSize + 2.6;
    const gutterW = 28;
    const rawLines = sanitizePdfText(sourceText).split('\n');
    const wrapped: Array<{ lineNo: string; text: string }> = [];
    for (let i = 0; i < rawLines.length; i++) {
      const sub = wrapTextLines(rawLines[i], 'F3', fontSize, CONTENT_WIDTH - gutterW - 14);
      for (let s = 0; s < sub.length; s++) {
        wrapped.push({ lineNo: s === 0 ? String(i + 1) : '', text: sub[s] });
      }
    }
    if (wrapped.length === 0) wrapped.push({ lineNo: '1', text: '(empty)' });

    const headerH = 16;
    const drawTitleBar = (continued: boolean) => {
      const y = this.cursorY;
      this.drawRect(MARGIN_X, y, CONTENT_WIDTH, headerH, {
        fill: PDF_COLORS.navyLight,
        stroke: PDF_COLORS.border,
        lineWidth: 0.45,
      });
      this.drawText(continued ? `${title} (continued)` : title, MARGIN_X + 6, y + 4, {
        font: 'F2',
        size: 8,
        color: PDF_COLORS.navy,
      });
      this.cursorY = y + headerH;
    };

    this.ensureSpace(headerH + lineH * 3 + 8);
    drawTitleBar(false);

    let idx = 0;
    while (idx < wrapped.length) {
      const avail = USABLE_BOTTOM_Y - this.cursorY - 6;
      const maxFit = Math.max(1, Math.floor(avail / lineH));
      const chunk = wrapped.slice(idx, idx + maxFit);
      const boxH = chunk.length * lineH + 8;
      const y = this.cursorY;

      this.drawRect(MARGIN_X, y, CONTENT_WIDTH, boxH, {
        fill: PDF_COLORS.codeBg,
        stroke: PDF_COLORS.border,
        lineWidth: 0.45,
      });
      this.drawLine(MARGIN_X + gutterW, y, MARGIN_X + gutterW, y + boxH, {
        color: PDF_COLORS.border,
        width: 0.4,
      });

      for (let c = 0; c < chunk.length; c++) {
        const ly = y + 4 + c * lineH;
        if (chunk[c].lineNo) {
          this.drawTextRight(chunk[c].lineNo, MARGIN_X + gutterW - 4, ly, {
            font: 'F3',
            size: fontSize - 0.6,
            color: PDF_COLORS.muted,
          });
        }
        this.drawText(chunk[c].text, MARGIN_X + gutterW + 6, ly, {
          font: 'F3',
          size: fontSize,
          color: PDF_COLORS.ink,
        });
      }

      this.cursorY = y + boxH;
      idx += chunk.length;
      if (idx < wrapped.length) {
        this.addPage({ sectionLabel: this.currentSection });
        drawTitleBar(true);
      }
    }
    this.cursorY += 10;
  }

  private populateTocPages(): void {
    if (this.tocPageIndices.length === 0) return;
    const pageIdx = this.tocPageIndices[0];
    let y = HEADER_BOTTOM_Y + 10;
    this.drawRect(MARGIN_X, y, CONTENT_WIDTH, 24, { fill: PDF_COLORS.navy, pageIdx });
    this.drawText('Table of Contents', MARGIN_X + 10, y + 6.5, {
      font: 'F2',
      size: 12,
      color: PDF_COLORS.white,
      pageIdx,
    });
    y += 34;

    const maxEntries = Math.floor((USABLE_BOTTOM_Y - y - 16) / 14);
    const displayEntries = this.tocEntries.slice(0, maxEntries);
    for (const entry of displayEntries) {
      const indent = entry.level === 2 ? 16 : 0;
      const font: PdfFontId = entry.level === 1 ? 'F2' : 'F1';
      const size = entry.level === 1 ? 9.5 : 8.5;
      const color = entry.level === 1 ? PDF_COLORS.navy : PDF_COLORS.ink;
      const pageStr = String(entry.pageNumber);
      const titleMaxW = CONTENT_WIDTH - indent - 42;
      const titleLine = wrapTextLines(entry.title, font, size, titleMaxW, 1)[0] ?? entry.title;

      this.drawText(titleLine, MARGIN_X + indent, y, { font, size, color, pageIdx });
      const titleEndX = MARGIN_X + indent + estimateTextWidth(titleLine, font, size) + 5;
      const pageStartX = MARGIN_X + CONTENT_WIDTH - estimateTextWidth(pageStr, 'F2', size) - 5;
      if (pageStartX > titleEndX + 8) {
        this.drawLine(titleEndX, y + size * 0.72, pageStartX, y + size * 0.72, {
          color: PDF_COLORS.border,
          width: 0.5,
          dash: [1.5, 2.5],
          pageIdx,
        });
      }
      this.drawTextRight(pageStr, MARGIN_X + CONTENT_WIDTH, y, { font: 'F2', size, color, pageIdx });
      y += entry.level === 1 ? 15.5 : 13;
    }

    if (this.tocEntries.length > displayEntries.length) {
      this.drawText(
        `... plus ${this.tocEntries.length - displayEntries.length} additional subsection(s).`,
        MARGIN_X,
        y + 4,
        { font: 'F1', size: 8, color: PDF_COLORS.muted, pageIdx },
      );
    }
  }

  private stampHeadersAndFooters(): void {
    const total = this.pages.length;
    for (let i = 0; i < total; i++) {
      const p = this.pages[i];
      if (p.suppressChrome) continue;
      // Header bar
      this.drawText(this.meta.title, MARGIN_X, 24, {
        font: 'F2',
        size: 8.5,
        color: PDF_COLORS.navy,
        pageIdx: i,
      });
      if (p.sectionLabel) {
        this.drawTextRight(p.sectionLabel, MARGIN_X + CONTENT_WIDTH, 24, {
          font: 'F1',
          size: 8,
          color: PDF_COLORS.muted,
          pageIdx: i,
        });
      } else if (this.meta.headerRight) {
        this.drawTextRight(this.meta.headerRight, MARGIN_X + CONTENT_WIDTH, 24, {
          font: 'F1',
          size: 8,
          color: PDF_COLORS.muted,
          pageIdx: i,
        });
      }
      this.drawLine(MARGIN_X, 40, MARGIN_X + CONTENT_WIDTH, 40, {
        color: PDF_COLORS.navy,
        width: 0.9,
        pageIdx: i,
      });

      // Footer bar
      this.drawLine(MARGIN_X, FOOTER_TOP_Y - 2, MARGIN_X + CONTENT_WIDTH, FOOTER_TOP_Y - 2, {
        color: PDF_COLORS.border,
        width: 0.6,
        pageIdx: i,
      });
      this.drawText(this.meta.footerLeft ?? 'Delta ISPSoft Engineering Dossier', MARGIN_X, FOOTER_TOP_Y + 4, {
        font: 'F1',
        size: 7.5,
        color: PDF_COLORS.muted,
        pageIdx: i,
      });
      this.drawTextRight(`Page ${i + 1} of ${total}`, MARGIN_X + CONTENT_WIDTH, FOOTER_TOP_Y + 4, {
        font: 'F2',
        size: 7.8,
        color: PDF_COLORS.navy,
        pageIdx: i,
      });
    }
  }

  /**
   * Finalize TOC, page headers/footers, compress content streams, and emit a valid PDF 1.4 binary Buffer.
   */
  build(): { bytes: Buffer; pageCount: number } {
    if (this.pages.length === 0) {
      this.addPage();
    }
    this.populateTocPages();
    this.stampHeadersAndFooters();

    // Object ID allocation:
    // 1 = Catalog, 2 = Pages, 3..6 = Fonts (F1..F4), 7 = Info
    // For each page i (0..N-1): pageObj = 8 + i*2, contentObj = 9 + i*2
    const objects: Array<{ id: number; body: Buffer }> = [];
    const totalPages = this.pages.length;
    const pageKids = this.pages.map((_, i) => `${8 + i * 2} 0 R`).join(' ');

    objects.push({
      id: 1,
      body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'),
    });
    objects.push({
      id: 2,
      body: Buffer.from(`<< /Type /Pages /Kids [${pageKids}] /Count ${totalPages} >>`, 'ascii'),
    });
    objects.push({
      id: 3,
      body: Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', 'ascii'),
    });
    objects.push({
      id: 4,
      body: Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>', 'ascii'),
    });
    objects.push({
      id: 5,
      body: Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>', 'ascii'),
    });
    objects.push({
      id: 6,
      body: Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>', 'ascii'),
    });

    const nowDate = pdfDateString(new Date());
    const infoDict = [
      '<<',
      `  /Title (${escapePdfLiteral(this.meta.title)})`,
      `  /Author (${escapePdfLiteral(this.meta.author)})`,
      `  /Subject (${escapePdfLiteral(this.meta.subject ?? 'Delta ISPSoft PLC Engineering Documentation')})`,
      `  /Creator (${escapePdfLiteral(this.meta.creator ?? 'ispsoft-mcp PDF Dossier Engine')})`,
      `  /Producer (ispsoft-mcp Pure-Node Vector PDF 1.4)`,
      `  /CreationDate (${nowDate})`,
      '>>',
    ].join('\n');
    objects.push({ id: 7, body: Buffer.from(infoDict, 'latin1') });

    for (let i = 0; i < totalPages; i++) {
      const pageObjId = 8 + i * 2;
      const contentObjId = 9 + i * 2;
      const pageDict = [
        '<<',
        '  /Type /Page',
        '  /Parent 2 0 R',
        `  /MediaBox [0 0 ${fmt(PAGE_WIDTH)} ${fmt(PAGE_HEIGHT)}]`,
        '  /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >>',
        `  /Contents ${contentObjId} 0 R`,
        '>>',
      ].join('\n');
      objects.push({ id: pageObjId, body: Buffer.from(pageDict, 'ascii') });

      const rawStream = Buffer.from(this.pages[i].ops.join('\n') + '\n', 'latin1');
      const compressed = zlib.deflateSync(rawStream, { level: 6 });
      const streamObj = Buffer.concat([
        Buffer.from(`<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'ascii'),
        compressed,
        Buffer.from('\nendstream', 'ascii'),
      ]);
      objects.push({ id: contentObjId, body: streamObj });
    }

    // Serialize PDF with exact byte offsets for xref table
    const chunks: Buffer[] = [];
    const header = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary');
    chunks.push(header);
    let offset = header.length;

    const offsets: number[] = new Array(objects.length + 1).fill(0);
    for (const obj of objects) {
      offsets[obj.id] = offset;
      const head = Buffer.from(`${obj.id} 0 obj\n`, 'ascii');
      const tail = Buffer.from('\nendobj\n', 'ascii');
      chunks.push(head, obj.body, tail);
      offset += head.length + obj.body.length + tail.length;
    }

    const xrefOffset = offset;
    const xrefLines: string[] = [`xref`, `0 ${objects.length + 1}`, `0000000000 65535 f `];
    for (let id = 1; id <= objects.length; id++) {
      xrefLines.push(`${String(offsets[id]).padStart(10, '0')} 00000 n `);
    }
    const trailer = [
      xrefLines.join('\n'),
      'trailer',
      `<< /Size ${objects.length + 1} /Root 1 0 R /Info 7 0 R >>`,
      'startxref',
      String(xrefOffset),
      '%%EOF\n',
    ].join('\n');
    chunks.push(Buffer.from(trailer, 'ascii'));

    return {
      bytes: Buffer.concat(chunks),
      pageCount: totalPages,
    };
  }
}
