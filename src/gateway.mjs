/**
 * Streamable HTTP server wrapping a single managed stdio MCP child process.
 */

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createChildManager } from './child-process.mjs';
import {
  DEFAULT_HOST,
  buildAllowedHosts,
  isLoopbackHost,
  normalizeAllowedOrigins,
  validateHost,
  validateOrigin,
  verifyBearerToken,
} from './security.mjs';

const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;
const ALLOWED_HEADERS = 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version';
const ALLOWED_METHODS = 'POST, GET, DELETE, OPTIONS';
const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
};

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

export const GATEWAY_VERSION = pkg.version;

function buildCorsHeaders(allowOriginHeader) {
  if (!allowOriginHeader) return { ...BASE_HEADERS };
  return {
    ...BASE_HEADERS,
    'Access-Control-Allow-Origin': allowOriginHeader,
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Allow-Methods': ALLOWED_METHODS,
    Vary: 'Origin',
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sendJson(res, statusCode, payload, { sse = false, headers = BASE_HEADERS } = {}) {
  if (res.writableEnded || res.destroyed) return;
  if (sse) {
    const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    res.writeHead(statusCode, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Length': Buffer.byteLength(body),
      ...headers,
    });
    res.end(body);
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function formatHostForUrl(host) {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

/**
 * Creates an MCP stdio-to-Streamable-HTTP gateway instance.
 */
export function createGateway({
  port,
  host = DEFAULT_HOST,
  name,
  command,
  idleSec = 900,
  token = '',
  allowOrigins = [],
  allowHosts = [],
  initTimeoutMs = 20000,
  rpcTimeoutMs = 120000,
  toolTimeoutMs = 300000,
  killGraceMs = 2000,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  logger,
  stderrWriter,
}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  if (!Array.isArray(command) || command.length === 0) {
    throw new Error('Child command must be a non-empty array');
  }

  let boundPort = port;
  let gatewayName = name || `stdio-${port}`;
  const startedAt = Date.now();
  let activeRequests = 0;

  const log = logger || ((...args) => console.error(`[mcp-http:${gatewayName}]`, ...args));
  const allowedHostsSet = buildAllowedHosts(host, allowHosts);
  const allowedOriginsSet = normalizeAllowedOrigins(allowOrigins);

  const childManager = createChildManager({
    name: gatewayName,
    command,
    idleSec,
    initTimeoutMs,
    rpcTimeoutMs,
    toolTimeoutMs,
    killGraceMs,
    gatewayVersion: GATEWAY_VERSION,
    log,
    stderrWriter: stderrWriter || ((chunk) => process.stderr.write(`[${gatewayName}:child] ${chunk}`)),
  });

  function getHealth() {
    const childStatus = childManager.getStatus();
    return {
      status: 'ok',
      name: gatewayName,
      version: GATEWAY_VERSION,
      port: boundPort,
      uptimeSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
      child: {
        state: childStatus.state,
        pid: childStatus.pid,
        uptimeSec: childStatus.uptimeSec,
        restarts: childStatus.restarts,
      },
      idle: {
        timeoutSec: childStatus.idleTimeoutSec,
        countdownSec: childStatus.idleCountdownSec,
        lastActiveSecAgo: childStatus.lastActiveSecAgo,
      },
      activeRequests,
      pendingRpc: childStatus.pendingRpc,
    };
  }

  const server = createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', `http://${formatHostForUrl(host)}:${boundPort || 80}`);
    } catch {
      sendJson(res, 400, { error: 'Bad request URL' });
      return;
    }

    // 1. DNS Rebinding defense: strictly verify Host header on every request.
    const hostCheck = validateHost(req.headers.host, allowedHostsSet);
    if (!hostCheck.ok) {
      log(`blocked Host header: ${hostCheck.reason}`);
      sendJson(res, 403, { error: `Forbidden: ${hostCheck.reason}` });
      return;
    }

    // 2. CSRF defense: reject non-local Origin unless explicitly allowed.
    const originCheck = validateOrigin(req.headers.origin, allowedOriginsSet);
    if (!originCheck.ok) {
      log(`blocked Origin header: ${originCheck.reason}`);
      sendJson(res, 403, { error: `Forbidden: ${originCheck.reason}` });
      return;
    }

    const corsHeaders = buildCorsHeaders(originCheck.allowOriginHeader);

    // Preflight skips Bearer auth per CORS specification.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    // Health endpoints remain unauthenticated for local probes and expose no secrets.
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/healthz')) {
      sendJson(res, 200, getHealth(), { headers: corsHeaders });
      return;
    }

    if (url.pathname !== '/mcp' && url.pathname !== '/') {
      sendJson(res, 404, { error: 'Not found' }, { headers: corsHeaders });
      return;
    }

    // 3. Optional Bearer token auth (constant-time SHA-256 + timingSafeEqual).
    if (token) {
      const authCheck = verifyBearerToken(req.headers.authorization, token);
      if (!authCheck.ok) {
        log(`blocked unauthorized request: ${authCheck.reason}`);
        sendJson(res, 401, { error: 'Unauthorized' }, {
          headers: {
            ...corsHeaders,
            'WWW-Authenticate': 'Bearer realm="mcp-http-gateway"',
          },
        });
        return;
      }
    }

    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE, OPTIONS', ...corsHeaders });
      res.end();
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(200, corsHeaders);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE, OPTIONS', ...corsHeaders });
      res.end();
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        aborted = true;
        sendJson(res, 413, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Payload too large' },
        }, { headers: corsHeaders });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      aborted = true;
    });

    req.on('end', async () => {
      if (aborted) return;

      const accept = String(req.headers.accept || '');
      const sse = accept.includes('text/event-stream') && !accept.includes('application/json');
      const rawBody = Buffer.concat(chunks).toString('utf8');

      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }, { headers: corsHeaders });
        return;
      }

      if (payload === null || typeof payload !== 'object' || (Array.isArray(payload) && payload.length === 0)) {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        }, { headers: corsHeaders });
        return;
      }

      activeRequests += 1;
      try {
        const ctx = {
          ua: String(req.headers['user-agent'] || ''),
          protocolHeader: String(req.headers['mcp-protocol-version'] || ''),
        };

        if (Array.isArray(payload)) {
          const out = [];
          for (const item of payload) {
            if (!isPlainObject(item)) {
              out.push({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32600, message: 'Invalid Request' },
              });
              continue;
            }
            const resp = await childManager.handleRpc(item, ctx);
            if (resp) out.push(resp);
          }
          if (res.writableEnded || res.destroyed) return;
          if (out.length === 0) {
            res.writeHead(202, corsHeaders);
            res.end();
            return;
          }
          sendJson(res, 200, out, { sse, headers: corsHeaders });
          return;
        }

        const resp = await childManager.handleRpc(payload, ctx);
        if (res.writableEnded || res.destroyed) return;
        if (!resp) {
          res.writeHead(202, corsHeaders);
          res.end();
          return;
        }
        sendJson(res, 200, resp, { sse, headers: corsHeaders });
      } catch (err) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id: Array.isArray(payload) ? null : (payload?.id ?? null),
          error: { code: -32603, message: String(err?.message || err) },
        }, { sse, headers: corsHeaders });
      } finally {
        activeRequests = Math.max(0, activeRequests - 1);
      }
    });
  });

  function start() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          boundPort = addr.port;
          if (!name) gatewayName = `stdio-${boundPort}`;
        }
        const url = `http://${formatHostForUrl(host)}:${boundPort}/mcp`;
        if (!isLoopbackHost(host)) {
          log(`SECURITY WARNING: binding to non-loopback host "${host}".`);
          if (!token) {
            log('SECURITY WARNING: no --token / MCP_GATEWAY_TOKEN configured for non-loopback listener.');
          }
        }
        if (allowedOriginsSet.has('*')) {
          log('SECURITY WARNING: --allow-origin "*" weakens CSRF protection.');
        }
        log(`listening on ${url} (lazy boot, idle sleep after ${idleSec}s${token ? ', bearer auth enabled' : ''})`);
        resolve({ port: boundPort, host, url });
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  async function close() {
    server.closeIdleConnections?.();
    const closeHttp = server.listening
      ? new Promise((resolve) => server.close(() => resolve()))
      : Promise.resolve();
    const stopChild = childManager.shutdown();
    await Promise.allSettled([closeHttp, stopChild]);
  }

  return {
    server,
    start,
    close,
    getHealth,
    childManager,
  };
}

export {
  validateHost,
  validateOrigin,
  verifyBearerToken,
  isLoopbackHost,
  buildAllowedHosts,
} from './security.mjs';

export {
  hasRpcId,
  negotiateReplayProtocol,
  KNOWN_MCP_VERSIONS,
} from './protocol.mjs';
