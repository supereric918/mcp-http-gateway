import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { basename } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGateway } from '../src/gateway.mjs';
import { createChildManager } from '../src/child-process.mjs';

const MOCK_SERVER = fileURLToPath(new URL('./mock-mcp-server.mjs', import.meta.url));
const CLI_BIN = fileURLToPath(new URL('../bin/mcp-http-gateway.mjs', import.meta.url));
const SILENT_LOG = () => {};
const SILENT_STDERR = () => {};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function httpRequest({ port, path = '/mcp', method = 'POST', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined
      ? null
      : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = {
      ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      ...headers,
    };

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          // Non-JSON response (e.g. SSE or empty 202/204).
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });

    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('mcp-http-gateway end-to-end', () => {
  it('lazy-starts child, handles initialize/list/call, replays init, and shuts down cleanly', async (t) => {
    const gw = createGateway({
      port: 0,
      name: 'test-basic',
      command: [process.execPath, MOCK_SERVER],
      idleSec: 30,
      logger: SILENT_LOG,
      stderrWriter: SILENT_STDERR,
    });
    const { port } = await gw.start();
    t.after(() => gw.close());

    // 1. Before any RPC arrives, child must remain sleeping.
    const coldHealth = await httpRequest({ port, path: '/health', method: 'GET' });
    assert.equal(coldHealth.status, 200);
    assert.equal(coldHealth.json.status, 'ok');
    assert.equal(coldHealth.json.child.state, 'sleeping');
    assert.equal(coldHealth.json.child.pid, null);
    assert.equal(coldHealth.json.activeRequests, 0);
    assert.equal(typeof coldHealth.json.uptimeSec, 'number');
    assert.equal(coldHealth.json.idle.countdownSec, null);

    // 2. First initialize wakes the child.
    const initResp = await httpRequest({
      port,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'client-a', version: '1.0.0' },
        },
      },
    });
    assert.equal(initResp.status, 200);
    assert.equal(initResp.json.id, 1);
    assert.equal(initResp.json.result.protocolVersion, '2025-11-25');

    // Duplicate notifications/initialized is swallowed with 202.
    const notifResp = await httpRequest({
      port,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    assert.equal(notifResp.status, 202);

    // 3. Second client initialize replays cached result and negotiates downward.
    const replayResp = await httpRequest({
      port,
      body: {
        jsonrpc: '2.0',
        id: 'c2-init',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'client-b', version: '1.0.0' },
        },
      },
    });
    assert.equal(replayResp.status, 200);
    assert.equal(replayResp.json.id, 'c2-init');
    assert.equal(replayResp.json.result.protocolVersion, '2025-03-26');

    // 4. tools/list and tools/call succeed against the single warm child.
    const listResp = await httpRequest({
      port,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    assert.equal(listResp.status, 200);
    assert.ok(listResp.json.result.tools.some((tool) => tool.name === 'echo'));

    const callResp = await httpRequest({
      port,
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'echo', arguments: { text: 'hello gateway' } },
      },
    });
    assert.equal(callResp.status, 200);
    const echoPayload = JSON.parse(callResp.json.result.content[0].text);
    assert.equal(echoPayload.echo, 'hello gateway');
    assert.equal(echoPayload.initCount, 1);
    const childPid = echoPayload.pid;
    assert.equal(isPidAlive(childPid), true);

    // 5. Warm /health reports running state and active idle countdown.
    const warmHealth = await httpRequest({ port, path: '/health', method: 'GET' });
    assert.equal(warmHealth.json.child.state, 'running');
    assert.equal(warmHealth.json.child.pid, childPid);
    assert.ok(warmHealth.json.idle.countdownSec > 0 && warmHealth.json.idle.countdownSec <= 30);

    // /healthz alias matches /health.
    const healthz = await httpRequest({ port, path: '/healthz', method: 'GET' });
    assert.equal(healthz.status, 200);
    assert.equal(healthz.json.child.pid, childPid);

    // 6. SSE negotiation works when Accept requests text/event-stream only.
    const sseResp = await httpRequest({
      port,
      headers: { Accept: 'text/event-stream' },
      body: { jsonrpc: '2.0', id: 4, method: 'ping' },
    });
    assert.equal(sseResp.status, 200);
    assert.match(String(sseResp.headers['content-type']), /text\/event-stream/);
    assert.match(sseResp.text, /^event: message\ndata: \{.*"id":4.*\}\n\n$/);

    // 7. JSON-RPC batch arrays and HTTP method rules.
    const batchResp = await httpRequest({
      port,
      body: [
        { jsonrpc: '2.0', id: 'b1', method: 'ping' },
        { jsonrpc: '2.0', id: 'b2', method: 'tools/call', params: { name: 'get_pid' } },
      ],
    });
    assert.equal(batchResp.status, 200);
    assert.equal(batchResp.json.length, 2);
    assert.equal(batchResp.json[0].id, 'b1');
    assert.equal(batchResp.json[1].result.content[0].text, String(childPid));

    const getMcp = await httpRequest({ port, path: '/mcp', method: 'GET' });
    assert.equal(getMcp.status, 405);
    const delMcp = await httpRequest({ port, path: '/mcp', method: 'DELETE' });
    assert.equal(delMcp.status, 200);

    // 8. After close(), child process must be gone (zero orphans).
    await gw.close();
    await waitFor(() => !isPidAlive(childPid), 3000);
  });

  it('multiplexes concurrent cold-start requests onto a single child process', async (t) => {
    const gw = createGateway({
      port: 0,
      name: 'test-concurrent',
      command: [process.execPath, MOCK_SERVER],
      idleSec: 30,
      logger: SILENT_LOG,
      stderrWriter: SILENT_STDERR,
    });
    const { port } = await gw.start();
    t.after(() => gw.close());

    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((id) =>
        httpRequest({
          port,
          body: {
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name: 'echo', arguments: { text: `msg-${id}` } },
          },
        }),
      ),
    );

    const pids = new Set();
    for (const [idx, resp] of responses.entries()) {
      assert.equal(resp.status, 200);
      assert.equal(resp.json.id, idx + 1);
      const parsed = JSON.parse(resp.json.result.content[0].text);
      assert.equal(parsed.echo, `msg-${idx + 1}`);
      pids.add(parsed.pid);
    }
    assert.equal(pids.size, 1);

    const [solePid] = pids;
    await gw.close();
    await waitFor(() => !isPidAlive(solePid), 3000);
  });

  it('sleeps idle child automatically and seamlessly re-wakes on next request', async (t) => {
    const gw = createGateway({
      port: 0,
      name: 'test-idle',
      command: [process.execPath, MOCK_SERVER],
      idleSec: 0.35,
      logger: SILENT_LOG,
      stderrWriter: SILENT_STDERR,
    });
    const { port } = await gw.start();
    t.after(() => gw.close());

    // First call wakes child pid1.
    const first = await httpRequest({
      port,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_pid' } },
    });
    assert.equal(first.status, 200);
    const pid1 = Number(first.json.result.content[0].text);
    assert.equal(isPidAlive(pid1), true);

    // Wait for idle sleep to terminate pid1 and flip /health back to sleeping.
    await waitFor(async () => {
      const health = await httpRequest({ port, path: '/health', method: 'GET' });
      return health.json.child.state === 'sleeping' && !isPidAlive(pid1);
    }, 4000);

    // Next request transparently re-spawns a fresh child pid2.
    const second = await httpRequest({
      port,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_pid' } },
    });
    assert.equal(second.status, 200);
    const pid2 = Number(second.json.result.content[0].text);
    assert.notEqual(pid2, pid1);
    assert.equal(isPidAlive(pid2), true);

    await gw.close();
    await waitFor(() => !isPidAlive(pid2), 3000);
  });

  it('blocks illegal Host, cross-site Origin, and invalid Bearer tokens', async (t) => {
    const token = 'test-secret-token-xyz';
    const gw = createGateway({
      port: 0,
      name: 'test-security',
      command: [process.execPath, MOCK_SERVER],
      idleSec: 30,
      token,
      allowOrigins: ['https://trusted.example'],
      logger: SILENT_LOG,
      stderrWriter: SILENT_STDERR,
    });
    const { port } = await gw.start();
    t.after(() => gw.close());

    // Illegal Host -> 403
    const badHost = await httpRequest({
      port,
      headers: { Host: `evil.example:${port}` },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(badHost.status, 403);

    // Subdomain spoofing Host -> 403
    const spoofHost = await httpRequest({
      port,
      headers: { Host: `127.0.0.1.evil.example:${port}` },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(spoofHost.status, 403);

    // Cross-site Origin -> 403
    const badOrigin = await httpRequest({
      port,
      headers: { Origin: 'https://evil.example' },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(badOrigin.status, 403);

    // Null Origin -> 403
    const nullOrigin = await httpRequest({
      port,
      headers: { Origin: 'null' },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(nullOrigin.status, 403);

    // Missing Bearer token -> 401
    const noToken = await httpRequest({
      port,
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(noToken.status, 401);
    assert.match(String(noToken.headers['www-authenticate']), /^Bearer /);

    // Wrong Bearer token -> 401
    const wrongToken = await httpRequest({
      port,
      headers: { Authorization: 'Bearer wrong-token' },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(wrongToken.status, 401);

    // Allowed Origin preflight succeeds without Authorization header.
    const preflight = await httpRequest({
      port,
      method: 'OPTIONS',
      headers: { Origin: 'https://trusted.example' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'https://trusted.example');

    // Valid Bearer token + allowed Origin -> 200
    const authed = await httpRequest({
      port,
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://trusted.example',
      },
      body: { jsonrpc: '2.0', id: 9, method: 'ping' },
    });
    assert.equal(authed.status, 200);
    assert.equal(authed.json.id, 9);
    assert.equal(authed.headers['access-control-allow-origin'], 'https://trusted.example');
    assert.equal(authed.headers['x-content-type-options'], 'nosniff');

    // Local Origin also succeeds with valid token.
    const localOrigin = await httpRequest({
      port,
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'http://localhost:5173',
      },
      body: { jsonrpc: '2.0', id: 10, method: 'ping' },
    });
    assert.equal(localOrigin.status, 200);
    assert.equal(localOrigin.headers['access-control-allow-origin'], 'http://localhost:5173');

    // Security rejections above must never expose child info or keep child booted unnecessarily.
    const health = await httpRequest({ port, path: '/health', method: 'GET' });
    assert.equal(health.status, 200);
    assert.equal(health.json.child.state, 'running');
  });

  it('enforces byte-accurate payload limit for multi-byte UTF-8 bodies', async (t) => {
    const gw = createGateway({
      port: 0,
      name: 'test-limit',
      command: [process.execPath, MOCK_SERVER],
      maxBodyBytes: 64,
      logger: SILENT_LOG,
      stderrWriter: SILENT_STDERR,
    });
    const { port } = await gw.start();
    t.after(() => gw.close());

    // 30 Chinese chars = ~90 UTF-8 bytes (> 64 bytes even though string.length < 64).
    const payload = JSON.stringify({ text: '测'.repeat(30) });
    assert.ok(payload.length < 64);
    assert.ok(Buffer.byteLength(payload) > 64);

    const resp = await httpRequest({ port, body: payload });
    assert.equal(resp.status, 413);
  });

  it('supports CLI --help, --version, and clean SIGTERM exit with zero orphan child', async () => {
    const runBin = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [CLI_BIN, ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d; });
        child.stderr.on('data', (d) => { stderr += d; });
        child.on('exit', (code) => resolve({ code, stdout, stderr }));
      });

    const help = await runBin(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);

    const ver = await runBin(['--version']);
    assert.equal(ver.code, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

    const bad = await runBin(['--unknown']);
    assert.equal(bad.code, 2);

    // Spawn CLI on ephemeral port, capture bound port from stderr, wake child, then SIGTERM.
    const cli = spawn(
      process.execPath,
      [CLI_BIN, '--port', '0', '--name', 'cli-e2e', '--', process.execPath, MOCK_SERVER],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let cliStderr = '';
    cli.stderr.on('data', (d) => { cliStderr += d; });

    await waitFor(() => /listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.test(cliStderr), 4000);
    const port = Number(cliStderr.match(/listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/)[1]);

    const resp = await httpRequest({
      port,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_pid' } },
    });
    assert.equal(resp.status, 200);
    const childPid = Number(resp.json.result.content[0].text);
    assert.equal(isPidAlive(childPid), true);

    const exitPromise = new Promise((resolve) => cli.on('exit', (code) => resolve(code)));
    cli.kill('SIGTERM');
    const exitCode = await exitPromise;
    assert.equal(exitCode, 0);
    await waitFor(() => !isPidAlive(childPid), 3000);

    // Ephemeral port without --name should log stdio-<boundPort> on SIGTERM.
    const unnamed = spawn(
      process.execPath,
      [CLI_BIN, '--port', '0', '--', process.execPath, MOCK_SERVER],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let unnamedStderr = '';
    unnamed.stderr.on('data', (d) => { unnamedStderr += d; });
    await waitFor(() => /listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/.test(unnamedStderr), 4000);
    const unnamedPort = Number(unnamedStderr.match(/listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp/)[1]);
    const unnamedExit = new Promise((resolve) => unnamed.on('exit', (code) => resolve(code)));
    unnamed.kill('SIGTERM');
    assert.equal(await unnamedExit, 0);
    assert.match(unnamedStderr, new RegExp(`\\[mcp-http:stdio-${unnamedPort}\\] received SIGTERM`));
  });

  it('strips MCP_GATEWAY_TOKEN from child environment while preserving other vars', async (t) => {
    const prevToken = process.env.MCP_GATEWAY_TOKEN;
    const prevPass = process.env.TEST_CHILD_PASSTHROUGH;
    process.env.MCP_GATEWAY_TOKEN = 'secret-gateway-token-do-not-leak';
    process.env.TEST_CHILD_PASSTHROUGH = 'keep-me';
    t.after(() => {
      if (prevToken === undefined) delete process.env.MCP_GATEWAY_TOKEN;
      else process.env.MCP_GATEWAY_TOKEN = prevToken;
      if (prevPass === undefined) delete process.env.TEST_CHILD_PASSTHROUGH;
      else process.env.TEST_CHILD_PASSTHROUGH = prevPass;
    });

    const envProbeScript = [
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  const m = JSON.parse(line);",
      "  if (m.id === undefined || m.id === null) return;",
      "  if (m.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'env-probe', version: '1.0.0' } } }) + '\\n');",
      "  } else {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { hasToken: Object.prototype.hasOwnProperty.call(process.env, 'MCP_GATEWAY_TOKEN'), passthrough: process.env.TEST_CHILD_PASSTHROUGH || null } }) + '\\n');",
      "  }",
      "});",
    ].join('\n');

    const gw = createGateway({
      port: 0,
      name: 'test-env-strip',
      token: process.env.MCP_GATEWAY_TOKEN,
      command: [process.execPath, '-e', envProbeScript],
      logger: SILENT_LOG,
      stderrWriter: SILENT_STDERR,
    });
    const { port } = await gw.start();
    t.after(() => gw.close());

    const resp = await httpRequest({
      port,
      headers: { Authorization: 'Bearer secret-gateway-token-do-not-leak' },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.json.result.hasToken, false);
    assert.equal(resp.json.result.passthrough, 'keep-me');
  });

  it('rejects empty JSON-RPC batch arrays with 400/-32600 and validates batch items', async (t) => {
    const gw = createGateway({
      port: 0,
      name: 'test-batch',
      command: [process.execPath, MOCK_SERVER],
      logger: SILENT_LOG,
      stderrWriter: SILENT_STDERR,
    });
    const { port } = await gw.start();
    t.after(() => gw.close());

    const emptyBatch = await httpRequest({ port, body: [] });
    assert.equal(emptyBatch.status, 400);
    assert.equal(emptyBatch.json.error.code, -32600);
    assert.equal(emptyBatch.json.error.message, 'Invalid Request');

    const mixedBatch = await httpRequest({
      port,
      body: [
        null,
        123,
        [],
        { jsonrpc: '2.0', id: 'ok-1', method: 'ping' },
      ],
    });
    assert.equal(mixedBatch.status, 200);
    assert.equal(mixedBatch.json.length, 4);
    assert.equal(mixedBatch.json[0].error.code, -32600);
    assert.equal(mixedBatch.json[1].error.code, -32600);
    assert.equal(mixedBatch.json[2].error.code, -32600);
    assert.equal(mixedBatch.json[3].id, 'ok-1');
    assert.deepEqual(mixedBatch.json[3].result, {});
  });

  it('kills child and rejects pending RPC when stdout buffer overflows without newline', async (t) => {
    const floodScript = "process.stdin.resume(); process.stdin.once('data', () => { process.stdout.write('x'.repeat(4096)); });";
    const manager = createChildManager({
      name: 'test-stdout-cap',
      command: [process.execPath, '-e', floodScript],
      maxStdoutBufferBytes: 1024,
      initTimeoutMs: 3000,
      log: SILENT_LOG,
      stderrWriter: SILENT_STDERR,
    });
    t.after(() => manager.shutdown());

    await assert.rejects(
      () => manager.handleRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      }),
      /stdout buffer exceeded 1024 bytes/,
    );
    await waitFor(() => manager.getStatus().state === 'sleeping', 3000);
  });

  it('redacts child command arguments and full path from spawn logs', async (t) => {
    const logs = [];
    const secretArg = 'super-secret-api-key-999';
    const gw = createGateway({
      port: 0,
      name: 'test-redact',
      command: [process.execPath, MOCK_SERVER, '--api-key', secretArg],
      logger: (...args) => logs.push(args.join(' ')),
      stderrWriter: SILENT_STDERR,
    });
    const { port } = await gw.start();
    t.after(() => gw.close());

    const resp = await httpRequest({
      port,
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(resp.status, 200);

    const spawnLine = logs.find((line) => line.startsWith('spawning child:'));
    assert.ok(spawnLine, 'expected a spawning child log line');
    assert.equal(spawnLine, `spawning child: ${basename(process.execPath)} (3 args)`);
    assert.ok(!logs.some((line) => line.includes(secretArg)), 'secret arg must never appear in logs');
    assert.ok(!logs.some((line) => line.includes(MOCK_SERVER)), 'full script path must never appear in logs');
  });
});
