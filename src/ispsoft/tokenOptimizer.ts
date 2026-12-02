import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDiskWorkspaceRoot } from './workspace.js';

export const CHARS_PER_TOKEN_EST = 3.7;
export const DEFAULT_SOFT_MAX_RESPONSE_TOKENS = 1500;
export const MIN_SOFT_MAX_RESPONSE_TOKENS = 200;
export const MAX_SOFT_MAX_RESPONSE_TOKENS = 25000;

const ARTIFACT_DIR_NAME = '.mcp_artifacts';
const ARTIFACT_ID_RE = /^art_[a-f0-9]{16}$/;
const MAX_ARTIFACTS = 50;
const MAX_ARTIFACT_TOTAL_BYTES = 10 * 1024 * 1024;
const ARTIFACT_TTL_MS = 30 * 60 * 1000;

interface ArtifactMeta {
  id: string;
  tool: string;
  bytes: number;
  tokens_est: number;
  created_at: number;
  last_accessed: number;
  disk_path: string;
}

const artifactIndex = new Map<string, ArtifactMeta>();

export function estimateTokensFromString(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / CHARS_PER_TOKEN_EST));
}

export function estimateTokens(value: unknown): number {
  if (typeof value === 'string') return estimateTokensFromString(value);
  try {
    return estimateTokensFromString(JSON.stringify(value));
  } catch {
    return 0;
  }
}

export function resolveSoftMaxResponseTokens(override?: number): number {
  const envVal = Number(process.env.ISPSOFT_MCP_MAX_RESPONSE_TOKENS);
  const base =
    typeof override === 'number' && Number.isFinite(override)
      ? override
      : Number.isFinite(envVal) && envVal > 0
        ? envVal
        : DEFAULT_SOFT_MAX_RESPONSE_TOKENS;
  return Math.max(MIN_SOFT_MAX_RESPONSE_TOKENS, Math.min(MAX_SOFT_MAX_RESPONSE_TOKENS, Math.round(base)));
}

export function compressDescription(desc: string, maxLen = 110): string {
  const clean = (desc || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const firstSentence = clean.split(/(?<=[.!?])\s+/)[0];
  if (firstSentence && firstSentence.length <= maxLen && firstSentence.length >= 24) {
    return firstSentence;
  }
  return clean.slice(0, maxLen - 1).trimEnd() + '…';
}

export function compressSchema(schema: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 12) {
    return schema;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'description') {
      if (depth === 0 && typeof v === 'string' && v.trim()) {
        out[k] = compressDescription(v, 90);
      } else if (depth === 1 && typeof v === 'string' && v.length <= 64) {
        out[k] = v.trim();
      }
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const nextProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        nextProps[pk] =
          pv && typeof pv === 'object' && !Array.isArray(pv)
            ? compressSchema(pv as Record<string, unknown>, depth + 1)
            : pv;
      }
      out[k] = nextProps;
      continue;
    }
    if (k === 'items' && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = compressSchema(v as Record<string, unknown>, depth + 1);
      continue;
    }
    if (k === 'additionalProperties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const ap = compressSchema(v as Record<string, unknown>, depth + 1);
      if (Object.keys(ap).length === 0 && typeof (v as Record<string, unknown>).description === 'string') {
        out[k] = { description: compressDescription(String((v as Record<string, unknown>).description), 40) };
      } else {
        out[k] = ap;
      }
      continue;
    }
    out[k] = v;
  }
  return out;
}

function setNestedProjected(target: Record<string, unknown>, segments: string[], value: unknown): void {
  if (segments.length === 0 || value === undefined) return;
  const [head, ...rest] = segments;
  if (head.endsWith('[]')) {
    const key = head.slice(0, -2);
    if (!Array.isArray(value)) {
      target[key] = value;
      return;
    }
    if (!Array.isArray(target[key])) {
      target[key] = value.map(() => ({}));
    }
    const destArr = target[key] as unknown[];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (rest.length === 0) {
        destArr[i] = item;
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        if (!destArr[i] || typeof destArr[i] !== 'object' || Array.isArray(destArr[i])) {
          destArr[i] = {};
        }
        const extracted = extractPathValue(item as Record<string, unknown>, rest);
        if (extracted !== undefined) {
          setNestedProjected(destArr[i] as Record<string, unknown>, rest, extracted);
        }
      }
    }
    return;
  }

  if (rest.length === 0) {
    target[head] = value;
    return;
  }
  if (!target[head] || typeof target[head] !== 'object' || Array.isArray(target[head])) {
    target[head] = {};
  }
  setNestedProjected(target[head] as Record<string, unknown>, rest, value);
}

function extractPathValue(source: unknown, segments: string[]): unknown {
  let cur: unknown = source;
  for (let i = 0; i < segments.length; i++) {
    if (cur === null || cur === undefined) return undefined;
    const seg = segments[i];
    if (seg.endsWith('[]')) {
      const key = seg.slice(0, -2);
      if (typeof cur !== 'object' || Array.isArray(cur)) return undefined;
      return (cur as Record<string, unknown>)[key];
    }
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
      continue;
    }
    if (typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function projectFields(payload: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const cleanFields = fields
    .map((f) => String(f ?? '').trim())
    .filter((f) => f.length > 0 && f.length <= 128 && !f.includes('__proto__') && !f.includes('constructor'));
  if (cleanFields.length === 0) return payload;

  const out: Record<string, unknown> = {};
  // Always keep core error envelope flags so projected errors stay unambiguous
  if (payload.success === false) {
    out.success = false;
    if (payload.error_code !== undefined) out.error_code = payload.error_code;
    if (payload.error !== undefined) out.error = payload.error;
  }

  for (const fieldPath of cleanFields) {
    const segments = fieldPath.split('.').filter(Boolean);
    if (segments.length === 0) continue;
    if (segments[0].endsWith('[]')) {
      const key = segments[0].slice(0, -2);
      const arrVal = payload[key];
      if (arrVal !== undefined) {
        setNestedProjected(out, segments, arrVal);
      }
      continue;
    }
    const wildcardIdx = segments.findIndex((s) => s.endsWith('[]'));
    if (wildcardIdx > 0) {
      const prefix = segments.slice(0, wildcardIdx);
      const suffix = segments.slice(wildcardIdx);
      const holder = extractPathValue(payload, prefix);
      if (holder && typeof holder === 'object' && !Array.isArray(holder)) {
        const subKey = suffix[0].slice(0, -2);
        const arrVal = (holder as Record<string, unknown>)[subKey];
        if (arrVal !== undefined) {
          let cursor = out;
          for (const p of prefix) {
            if (!cursor[p] || typeof cursor[p] !== 'object' || Array.isArray(cursor[p])) {
              cursor[p] = {};
            }
            cursor = cursor[p] as Record<string, unknown>;
          }
          setNestedProjected(cursor, suffix, arrVal);
        }
      }
      continue;
    }
    const val = extractPathValue(payload, segments);
    if (val !== undefined) {
      setNestedProjected(out, segments, val);
    }
  }
  return out;
}

export function compactPayload(
  value: unknown,
  opts: { stripNulls?: boolean; stripEmptyObjects?: boolean; compressErrors?: boolean } = {},
  depth = 0,
): unknown {
  const stripNulls = opts.stripNulls ?? true;
  const stripEmptyObjects = opts.stripEmptyObjects ?? true;
  const compressErrors = opts.compressErrors ?? true;

  if (depth > 24 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => compactPayload(item, opts, depth + 1));
  }

  const obj = value as Record<string, unknown>;

  // Compress verbose standardized error envelopes on top-level failures (saves ~350 tokens/error)
  if (depth === 0 && compressErrors && obj.success === false && obj.error_detail && typeof obj.error_detail === 'object') {
    const compactErr: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'error_detail' || k === 'recovery_actions') continue;
      if (v === undefined) continue;
      if (stripNulls && v === null) continue;
      compactErr[k] = compactPayload(v, opts, depth + 1);
    }
    const actions = Array.isArray(obj.recovery_actions) ? obj.recovery_actions : [];
    const topAction = actions[0] as Record<string, unknown> | undefined;
    if (topAction && typeof topAction.suggested_tool === 'string') {
      compactErr.next_tool = topAction.suggested_tool;
    }
    return compactErr;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (stripNulls && v === null) continue;
    const compacted = compactPayload(v, opts, depth + 1);
    if (
      stripEmptyObjects &&
      depth > 0 &&
      compacted !== null &&
      typeof compacted === 'object' &&
      !Array.isArray(compacted) &&
      Object.keys(compacted as Record<string, unknown>).length === 0
    ) {
      continue;
    }
    out[k] = compacted;
  }
  return out;
}

export function paginatePayload(
  payload: Record<string, unknown>,
  opts: { arrayField?: string; cursor?: string; limit?: number },
): Record<string, unknown> {
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.max(1, Math.min(200, Math.round(opts.limit)))
      : 20;
  let offset = 0;
  if (typeof opts.cursor === 'string' && opts.cursor.trim()) {
    const parsed = Number.parseInt(opts.cursor.replace(/^off_/, ''), 10);
    if (Number.isInteger(parsed) && parsed >= 0) offset = parsed;
  }

  let targetKey = opts.arrayField?.trim() || '';
  if (!targetKey) {
    let bestLen = -1;
    for (const [k, v] of Object.entries(payload)) {
      if (Array.isArray(v) && v.length > bestLen) {
        bestLen = v.length;
        targetKey = k;
      }
    }
  }

  if (!targetKey || !Array.isArray(payload[targetKey])) {
    return payload;
  }

  const fullArr = payload[targetKey] as unknown[];
  const total = fullArr.length;
  const slice = fullArr.slice(offset, offset + limit);
  const hasMore = offset + slice.length < total;
  return {
    ...payload,
    [targetKey]: slice,
    _pagination: {
      field: targetKey,
      offset,
      limit,
      returned: slice.length,
      total,
      has_more: hasMore,
      ...(hasMore ? { next_cursor: `off_${offset + slice.length}` } : {}),
    },
  };
}

function getArtifactDir(): string {
  const root = getDiskWorkspaceRoot();
  const dir = path.resolve(root, ARTIFACT_DIR_NAME);
  if (!dir.startsWith(root + path.sep)) {
    throw new Error('Artifact directory escapes workspace root');
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveArtifactDiskPath(artifactId: string): string {
  if (!ARTIFACT_ID_RE.test(artifactId)) {
    throw new Error(`Invalid artifact_id format: ${artifactId}`);
  }
  const dir = getArtifactDir();
  const full = path.resolve(dir, `${artifactId}.json`);
  if (!full.startsWith(dir + path.sep)) {
    throw new Error('Artifact path escapes artifact store boundary');
  }
  return full;
}

function pruneArtifactStore(now = Date.now()): void {
  let totalBytes = 0;
  for (const [id, meta] of artifactIndex.entries()) {
    if (now - meta.last_accessed > ARTIFACT_TTL_MS || !fs.existsSync(meta.disk_path)) {
      try {
        if (fs.existsSync(meta.disk_path)) fs.unlinkSync(meta.disk_path);
      } catch {
        // best-effort cleanup
      }
      artifactIndex.delete(id);
    } else {
      totalBytes += meta.bytes;
    }
  }

  if (artifactIndex.size > MAX_ARTIFACTS || totalBytes > MAX_ARTIFACT_TOTAL_BYTES) {
    const oldestFirst = [...artifactIndex.values()].sort((a, b) => a.last_accessed - b.last_accessed);
    for (const meta of oldestFirst) {
      if (artifactIndex.size <= MAX_ARTIFACTS && totalBytes <= MAX_ARTIFACT_TOTAL_BYTES) break;
      try {
        if (fs.existsSync(meta.disk_path)) fs.unlinkSync(meta.disk_path);
      } catch {
        // best-effort cleanup
      }
      artifactIndex.delete(meta.id);
      totalBytes -= meta.bytes;
    }
  }
}

export function storeSpilloverArtifact(
  payload: unknown,
  toolName: string,
): { artifact_id: string; bytes: number; tokens_est: number } {
  pruneArtifactStore();
  const serialized = JSON.stringify(payload);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  const tokensEst = estimateTokensFromString(serialized);
  const id = `art_${crypto.randomBytes(8).toString('hex')}`;
  const diskPath = resolveArtifactDiskPath(id);

  const tmpPath = `${diskPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, diskPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }

  const now = Date.now();
  artifactIndex.set(id, {
    id,
    tool: toolName,
    bytes,
    tokens_est: tokensEst,
    created_at: now,
    last_accessed: now,
    disk_path: diskPath,
  });
  pruneArtifactStore(now);
  return { artifact_id: id, bytes, tokens_est: tokensEst };
}

function summarizeValueForPreview(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    return value.length > 240 ? `${value.slice(0, 237)}...` : value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [];
    const sampleCount = depth === 0 ? 3 : 2;
    return {
      _array_length: value.length,
      _sample: value.slice(0, sampleCount).map((item) => summarizeValueForPreview(item, depth + 1)),
    };
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (depth >= 2) {
      return { _keys: entries.slice(0, 8).map(([k]) => k), _key_count: entries.length };
    }
    const out: Record<string, unknown> = {};
    const limit = depth === 0 ? 24 : 10;
    for (const [k, v] of entries.slice(0, limit)) {
      out[k] = summarizeValueForPreview(v, depth + 1);
    }
    if (entries.length > limit) {
      out._omitted_keys = entries.length - limit;
    }
    return out;
  }
  return String(value);
}

export function spillPayloadIfOversized(
  payload: Record<string, unknown>,
  opts: { maxTokens: number; toolName: string },
): {
  spilled: boolean;
  artifactId?: string;
  payload: Record<string, unknown>;
  rawTokens: number;
  emittedTokens: number;
} {
  const rawSerialized = JSON.stringify(payload);
  const rawTokens = estimateTokensFromString(rawSerialized);
  if (rawTokens <= opts.maxTokens) {
    return {
      spilled: false,
      payload,
      rawTokens,
      emittedTokens: rawTokens,
    };
  }

  const stored = storeSpilloverArtifact(payload, opts.toolName);
  const preview = summarizeValueForPreview(payload, 0) as Record<string, unknown>;
  let envelope: Record<string, unknown> = {
    success: typeof payload.success === 'boolean' ? payload.success : true,
    _spilled: true,
    artifact_id: stored.artifact_id,
    tool: opts.toolName,
    raw_tokens_est: rawTokens,
    max_tokens: opts.maxTokens,
    top_keys: Object.keys(payload),
    preview,
    read_hint: {
      tool: 'ispsoft_read_artifact',
      arguments: { artifact_id: stored.artifact_id, offset: 0, limit: 20 },
    },
  };

  // Ensure the spillover envelope itself stays well within the soft budget
  let emittedTokens = estimateTokens(envelope);
  if (emittedTokens > opts.maxTokens) {
    const minimalScalars: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload)) {
      if (typeof v === 'boolean' || typeof v === 'number') {
        minimalScalars[k] = v;
      } else if (typeof v === 'string') {
        minimalScalars[k] = v.length > 120 ? `${v.slice(0, 117)}...` : v;
      } else if (Array.isArray(v)) {
        minimalScalars[k] = `[Array(${v.length})]`;
      } else if (v && typeof v === 'object') {
        minimalScalars[k] = `{Object(${Object.keys(v as Record<string, unknown>).length} keys)}`;
      }
    }
    envelope = {
      success: typeof payload.success === 'boolean' ? payload.success : true,
      _spilled: true,
      artifact_id: stored.artifact_id,
      tool: opts.toolName,
      raw_tokens_est: rawTokens,
      max_tokens: opts.maxTokens,
      summary: minimalScalars,
      read_hint: {
        tool: 'ispsoft_read_artifact',
        arguments: { artifact_id: stored.artifact_id, json_path: '', offset: 0, limit: 20 },
      },
    };
    emittedTokens = estimateTokens(envelope);
  }

  return {
    spilled: true,
    artifactId: stored.artifact_id,
    payload: envelope,
    rawTokens,
    emittedTokens,
  };
}

function navigateJsonPath(root: unknown, jsonPath?: string): unknown {
  if (!jsonPath || !jsonPath.trim()) return root;
  const cleaned = jsonPath.trim().replace(/^\$\.?/, '');
  if (!cleaned) return root;
  const tokens: string[] = [];
  const re = /([^.[\]]+)|\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    tokens.push(m[1] ?? m[2]);
  }
  let cur: unknown = root;
  for (const tok of tokens) {
    if (cur === null || cur === undefined) return undefined;
    if (tok === '__proto__' || tok === 'constructor' || tok === 'prototype') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(tok);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[tok];
    } else {
      return undefined;
    }
  }
  return cur;
}

export function listStoredArtifacts(): Array<{
  artifact_id: string;
  tool: string;
  bytes: number;
  tokens_est: number;
}> {
  pruneArtifactStore();
  return [...artifactIndex.values()]
    .sort((a, b) => b.created_at - a.created_at)
    .map((m) => ({
      artifact_id: m.id,
      tool: m.tool,
      bytes: m.bytes,
      tokens_est: m.tokens_est,
    }));
}

export function readArtifactSlice(opts: {
  artifact_id?: string;
  action?: 'read' | 'list';
  json_path?: string;
  offset?: number;
  limit?: number;
  search?: string;
  fields?: string[];
}): Record<string, unknown> {
  if (opts.action === 'list' || !opts.artifact_id) {
    const items = listStoredArtifacts();
    return { success: true, count: items.length, artifacts: items };
  }

  const id = String(opts.artifact_id).trim();
  const diskPath = resolveArtifactDiskPath(id);
  if (!fs.existsSync(diskPath)) {
    return {
      success: false,
      error_code: 'NOT_FOUND',
      error: `Artifact not found or expired: ${id}`,
    };
  }

  const meta = artifactIndex.get(id);
  if (meta) meta.last_accessed = Date.now();

  const rawText = fs.readFileSync(diskPath, 'utf8');
  const parsed = JSON.parse(rawText) as unknown;
  const target = navigateJsonPath(parsed, opts.json_path);
  if (target === undefined) {
    return {
      success: false,
      error_code: 'NOT_FOUND',
      error: `Path '${opts.json_path}' not found inside artifact ${id}`,
      available_top_keys:
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? Object.keys(parsed as Record<string, unknown>)
          : [],
    };
  }

  const offset = typeof opts.offset === 'number' && Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0;
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.max(1, Math.min(200, Math.floor(opts.limit))) : 20;
  const searchNeedle = typeof opts.search === 'string' && opts.search.trim() ? opts.search.trim().toLowerCase() : '';

  if (Array.isArray(target)) {
    let working = target;
    if (searchNeedle) {
      working = target.filter((item) => JSON.stringify(item).toLowerCase().includes(searchNeedle));
    }
    let slice = working.slice(offset, offset + limit);
    if (Array.isArray(opts.fields) && opts.fields.length > 0) {
      slice = slice.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? projectFields(item as Record<string, unknown>, opts.fields!)
          : item,
      );
    }
    const hasMore = offset + slice.length < working.length;
    return {
      success: true,
      artifact_id: id,
      json_path: opts.json_path || '$',
      kind: 'array',
      total: working.length,
      offset,
      limit,
      returned: slice.length,
      has_more: hasMore,
      ...(hasMore ? { next_offset: offset + slice.length } : {}),
      items: slice,
    };
  }

  if (typeof target === 'string') {
    const charLimit = Math.max(200, Math.min(8000, limit * 100));
    const slice = target.slice(offset, offset + charLimit);
    const hasMore = offset + slice.length < target.length;
    return {
      success: true,
      artifact_id: id,
      json_path: opts.json_path || '$',
      kind: 'string',
      total_chars: target.length,
      offset,
      returned_chars: slice.length,
      has_more: hasMore,
      ...(hasMore ? { next_offset: offset + slice.length } : {}),
      text: slice,
    };
  }

  if (target && typeof target === 'object') {
    const obj = target as Record<string, unknown>;
    if (Array.isArray(opts.fields) && opts.fields.length > 0) {
      return {
        success: true,
        artifact_id: id,
        json_path: opts.json_path || '$',
        kind: 'object',
        data: projectFields(obj, opts.fields),
      };
    }
    let keys = Object.keys(obj);
    if (searchNeedle) {
      keys = keys.filter(
        (k) => k.toLowerCase().includes(searchNeedle) || JSON.stringify(obj[k]).toLowerCase().includes(searchNeedle),
      );
    }
    const sliceKeys = keys.slice(offset, offset + limit);
    const partial: Record<string, unknown> = {};
    for (const k of sliceKeys) {
      partial[k] = obj[k];
    }
    const hasMore = offset + sliceKeys.length < keys.length;
    return {
      success: true,
      artifact_id: id,
      json_path: opts.json_path || '$',
      kind: 'object',
      total_keys: keys.length,
      offset,
      limit,
      has_more: hasMore,
      ...(hasMore ? { next_offset: offset + sliceKeys.length } : {}),
      data: partial,
    };
  }

  return {
    success: true,
    artifact_id: id,
    json_path: opts.json_path || '$',
    kind: typeof target,
    value: target,
  };
}
