import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  MCP_PROTOCOL_VERSION,
  SERVER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  handleSingleRpc,
  handleSingleRpcAsync,
  readLlmsIndexText,
} from './mcpServer.js';
import { MCP_TOOLS, getToolsForMode } from './tools.js';
import { resetWorkspaceMemoryCacheForTests, seedDefaultWorkspace } from './workspace.js';

const ROOT = process.cwd();

test('MCP 2026-07-28 initialize negotiates all supported versions, returns enriched serverInfo, and dynamic 103-tool instructions', () => {
  assert.equal(MCP_PROTOCOL_VERSION, '2026-07-28');
  for (const ver of ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
    assert.ok(SUPPORTED_PROTOCOL_VERSIONS.has(ver));
    const res = handleSingleRpc({
      jsonrpc: '2.0',
      id: `init-${ver}`,
      method: 'initialize',
      params: { protocolVersion: ver },
    });
    assert.equal(res.status, 200);
    const result = (res.body as { result: Record<string, unknown> }).result;
    assert.equal(result.protocolVersion, ver);
    const serverInfo = result.serverInfo as Record<string, unknown>;
    assert.equal(serverInfo.name, 'ispsoft');
    assert.equal(serverInfo.version, SERVER_VERSION);
    assert.equal(typeof serverInfo.title, 'string');
    assert.equal(typeof serverInfo.description, 'string');
    const instructions = String(result.instructions ?? '');
    assert.ok(instructions.includes(`${MCP_TOOLS.length} underlying PLC tools`), 'Instructions must cite live tool count');
    assert.ok(instructions.includes('ispsoft_propose_live_change'), 'Instructions must mention Zero-Trust OT proposal flow');
    assert.ok(!instructions.includes('94 underlying'), 'Stale 94-tool count must not appear');
  }

  // Unknown future/invalid version falls back cleanly to latest supported protocolVersion
  const fallback = handleSingleRpc({
    jsonrpc: '2.0',
    id: 'init-fallback',
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  });
  assert.equal(((fallback.body as { result: Record<string, unknown> }).result).protocolVersion, '2026-07-28');
});

test('MCP 2026-07-28 stateless server/discover and per-request _meta work without prior initialize', async () => {
  const disc = handleSingleRpc({
    jsonrpc: '2.0',
    id: 'disc-1',
    method: 'server/discover',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'stateless-client', version: '1.0.0' },
      },
    },
  });
  assert.equal(disc.status, 200);
  const result = (disc.body as { result: Record<string, unknown> }).result;
  assert.equal(result.protocolVersion, '2026-07-28');
  assert.ok(Array.isArray(result.supportedProtocolVersions));
  assert.ok((result.supportedProtocolVersions as string[]).includes('2026-07-28'));
  assert.ok(result.cache && typeof (result.cache as { ttlMs: number }).ttlMs === 'number');
  assert.equal(typeof result.instructions, 'string');

  // Stateless tools/list with per-request _meta
  const listRes = handleSingleRpc({
    jsonrpc: '2.0',
    id: 'list-stateless',
    method: 'tools/list',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      },
    },
  });
  assert.equal(listRes.status, 200);
  const tools = ((listRes.body as { result: { tools: unknown[] } }).result).tools;
  assert.equal(tools.length, 5);

  // Malformed per-request protocolVersion in _meta is rejected with -32602 for both sync and async paths
  const badMeta = handleSingleRpc({
    jsonrpc: '2.0',
    id: 'bad-meta',
    method: 'tools/list',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': 12345,
      },
    },
  });
  assert.equal(((badMeta.body as { error: { code: number } }).error).code, -32602);

  const badAsyncMeta = await handleSingleRpcAsync({
    jsonrpc: '2.0',
    id: 'bad-async-meta',
    method: 'tools/call',
    params: {
      name: 'ispsoft_invoke',
      arguments: { tool: 'ispsoft_safety_status', args: {} },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': 999,
      },
    },
  });
  assert.equal(((badAsyncMeta.body as { error: { code: number } }).error).code, -32602);

  const badAsyncJsonRpc = await handleSingleRpcAsync({
    jsonrpc: '1.0',
    id: 'bad-async-rpc',
    method: 'tools/call',
    params: {
      name: 'ispsoft_invoke',
      arguments: { tool: 'ispsoft_safety_status', args: {} },
    },
  });
  assert.equal(((badAsyncJsonRpc.body as { error: { code: number } }).error).code, -32600);
});

test('Tool error responses include concise plain-English summary alongside structured error envelope', () => {
  const prevWorkDir = process.env.ISPSOFT_WORK_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-err-summary-'));
  try {
    process.env.ISPSOFT_WORK_DIR = tmpDir;
    resetWorkspaceMemoryCacheForTests();
    seedDefaultWorkspace();

    const errRes = handleSingleRpc({
      jsonrpc: '2.0',
      id: 'err-1',
      method: 'tools/call',
      params: {
        name: 'ispsoft_inspect_project',
        arguments: { project_path: '/workspace/does_not_exist_xyz.isp' },
      },
    });
    const result = (errRes.body as { result: { isError: boolean; content: Array<{ text: string }> } }).result;
    assert.equal(result.isError, true);
    const parsed = JSON.parse(result.content[0].text) as Record<string, unknown>;
    assert.equal(typeof parsed.summary, 'string');
    assert.ok((parsed.summary as string).includes('NOT_FOUND'));
    assert.ok((parsed.summary as string).includes('Next step:'));
  } finally {
    resetWorkspaceMemoryCacheForTests();
    if (prevWorkDir === undefined) delete process.env.ISPSOFT_WORK_DIR;
    else process.env.ISPSOFT_WORK_DIR = prevWorkDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ispsoft://llms.txt resource, GET /llms.txt, and GET /.well-known/mcp/server-card.json stay discoverable even with auth enabled', async () => {
  const resList = handleSingleRpc({ jsonrpc: '2.0', id: 'rl-1', method: 'resources/list', params: {} });
  const resources = ((resList.body as { result: { resources: Array<{ uri: string }> } }).result).resources;
  assert.ok(resources.some((r) => r.uri === 'ispsoft://llms.txt'));

  const resRead = handleSingleRpc({
    jsonrpc: '2.0',
    id: 'rr-1',
    method: 'resources/read',
    params: { uri: 'ispsoft://llms.txt' },
  });
  const contents = ((resRead.body as { result: { contents: Array<{ mimeType: string; text: string }> } }).result).contents;
  assert.equal(contents[0].mimeType, 'text/markdown');
  assert.ok(contents[0].text.includes('ispsoft_discover_tools'));
  assert.equal(contents[0].text, readLlmsIndexText());

  const prevAuth = process.env.ISPSOFT_MCP_AUTH_TOKEN;
  process.env.ISPSOFT_MCP_AUTH_TOKEN = 'secret-test-bearer-token';
  const { app } = await import('../../server.js');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const llmsHttp = await fetch(`http://127.0.0.1:${port}/llms.txt`);
    assert.equal(llmsHttp.status, 200);
    assert.match(llmsHttp.headers.get('content-type') ?? '', /text\/markdown/);
    const llmsBody = await llmsHttp.text();
    assert.ok(llmsBody.includes('Zero-Trust OT'));

    const cardHttp = await fetch(`http://127.0.0.1:${port}/.well-known/mcp/server-card.json`);
    assert.equal(cardHttp.status, 200);
    const card = (await cardHttp.json()) as Record<string, unknown>;
    assert.equal(card.protocolVersion, '2026-07-28');
    assert.equal((card.serverInfo as Record<string, unknown>).name, 'ispsoft');
    assert.equal(typeof card.instructions, 'string');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevAuth === undefined) delete process.env.ISPSOFT_MCP_AUTH_TOKEN;
    else process.env.ISPSOFT_MCP_AUTH_TOKEN = prevAuth;
  }
});

test('Official MCP Registry server.json, package.json mcpName, llms.txt, and Agent Skill are consistent', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    name: string;
    mcpName: string;
    version: string;
    files: string[];
    scripts: Record<string, string>;
  };
  const srv = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf8')) as {
    $schema: string;
    name: string;
    title: string;
    description: string;
    version: string;
    repository: { url: string; source: string };
    packages: Array<{
      registryType: string;
      identifier: string;
      version: string;
      transport: { type: string };
      environmentVariables?: Array<{ name: string; format?: string }>;
    }>;
  };

  // Validate against official MCP Registry 2025-12-11 ServerDetail schema limits
  assert.match(srv.$schema, /^https:\/\/static\.modelcontextprotocol\.io\/schemas\//);
  assert.match(srv.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  assert.ok(srv.name.length >= 3 && srv.name.length <= 200);
  assert.ok(srv.title.length >= 1 && srv.title.length <= 100);
  assert.ok(srv.description.length >= 1 && srv.description.length <= 100, `server.json description must be <= 100 chars (got ${srv.description.length})`);
  assert.equal(srv.name, pkg.mcpName, 'package.json#mcpName must match server.json#name for Registry ownership verification');
  assert.equal(srv.version, pkg.version);
  assert.equal(srv.version, SERVER_VERSION);
  assert.equal(srv.repository.source, 'github');
  assert.match(srv.repository.url, /^https:\/\//);
  assert.equal(srv.packages[0]?.registryType, 'npm');
  assert.equal(srv.packages[0]?.identifier, pkg.name);
  assert.equal(srv.packages[0]?.version, pkg.version);
  assert.equal(srv.packages[0]?.transport?.type, 'stdio');
  const validFormats = new Set(['string', 'number', 'boolean', 'filepath']);
  for (const envVar of srv.packages[0]?.environmentVariables ?? []) {
    assert.ok(envVar.name.length > 0);
    if (envVar.format !== undefined) assert.ok(validFormats.has(envVar.format), `Invalid format: ${envVar.format}`);
  }

  assert.ok(pkg.files.includes('server.json'));
  assert.ok(pkg.files.includes('llms.txt'));
  assert.ok(pkg.files.includes('skills/'));
  assert.ok(typeof pkg.scripts.inspect === 'string' && pkg.scripts.inspect.includes('@modelcontextprotocol/inspector'));

  const skillPath = path.join(ROOT, 'skills/delta-ispsoft-plc/SKILL.md');
  const skillText = fs.readFileSync(skillPath, 'utf8');
  assert.ok(skillText.startsWith('---\nname: delta-ispsoft-plc\n'));
  assert.ok(fs.existsSync(path.join(ROOT, 'skills/delta-ispsoft-plc/references/ot-safety-playbook.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'skills/delta-ispsoft-plc/references/tool-recipes.md')));

  // Every ispsoft_* tool cited in llms.txt, README.md, and Agent Skill docs MUST exist in the real tool catalog
  const registeredTools = new Set<string>([
    ...MCP_TOOLS.map((t) => t.name),
    ...getToolsForMode('gateway').map((t) => t.name),
  ]);
  const docPaths = [
    'llms.txt',
    'README.md',
    'skills/delta-ispsoft-plc/SKILL.md',
    'skills/delta-ispsoft-plc/references/ot-safety-playbook.md',
    'skills/delta-ispsoft-plc/references/tool-recipes.md',
    'skills/verify-ispsoft-mcp/SKILL.md',
    'skills/verify-ispsoft-mcp/references/feature-map.md',
  ];
  for (const rel of docPaths) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const cited = new Set([...text.matchAll(/\b(ispsoft_[a-z0-9_]+)\b/g)].map((m) => m[1]));
    const unknown = [...cited].filter((name) => !registeredTools.has(name));
    assert.deepEqual(unknown, [], `Unknown tool name(s) cited in ${rel}: ${unknown.join(', ')}`);
  }
});

test('Spawned stdio.ts transport maintains strict stdout JSON-RPC byte purity across handshake, discovery, resources, and tool errors', async () => {
  const tmpWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-stdio-purity-ws-'));
  const tmpSafetyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ispsoft-stdio-purity-ot-'));
  const tsxBin = path.join(ROOT, 'node_modules/.bin/tsx');
  try {
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'server/discover', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ispsoft://llms.txt' } },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'ispsoft_inspect_project', arguments: { project_path: '/workspace/missing_purity.isp' } },
      },
    ];

    const stdoutText = await new Promise<string>((resolve, reject) => {
      const child = spawn(tsxBin, ['stdio.ts'], {
        cwd: ROOT,
        env: {
          ...process.env,
          ISPSOFT_WORK_DIR: tmpWorkDir,
          ISPSOFT_OT_SAFETY_DIR: tmpSafetyDir,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        err += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`stdio.ts exited with code ${code}; stderr=${err}`));
        else resolve(out);
      });

      for (const m of messages) {
        child.stdin.write(JSON.stringify(m) + '\n');
      }
      child.stdin.end();
    });

    const lines = stdoutText.split('\n').filter((l) => l.length > 0);
    assert.equal(lines.length, 5, `Expected exactly 5 JSON-RPC responses on stdout, got ${lines.length}: ${stdoutText}`);
    const parsed = lines.map((line) => {
      const obj = JSON.parse(line) as Record<string, unknown>;
      assert.equal(obj.jsonrpc, '2.0');
      return obj;
    });
    assert.equal(parsed[0].id, 1);
    assert.equal((parsed[0].result as Record<string, unknown>).protocolVersion, '2026-07-28');
    assert.equal(parsed[1].id, 2);
    assert.equal((parsed[1].result as Record<string, unknown>).protocolVersion, '2026-07-28');
    assert.equal(parsed[2].id, 3);
    assert.equal(((parsed[2].result as { tools: unknown[] }).tools).length, 5);
    assert.equal(parsed[3].id, 4);
    assert.ok(((parsed[3].result as { contents: Array<{ text: string }> }).contents[0].text).includes('ispsoft-mcp'));
    assert.equal(parsed[4].id, 5);
    assert.equal((parsed[4].result as { isError: boolean }).isError, true);
  } finally {
    fs.rmSync(tmpWorkDir, { recursive: true, force: true });
    fs.rmSync(tmpSafetyDir, { recursive: true, force: true });
  }
});
