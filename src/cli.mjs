/**
 * CLI argument parser and process entrypoint for `mcp-http-gateway`.
 */

import { GATEWAY_VERSION, createGateway } from './gateway.mjs';
import { DEFAULT_HOST } from './security.mjs';

const SHUTDOWN_FORCE_BUFFER_MS = 500;

export function formatHelp() {
  return `mcp-http-gateway v${GATEWAY_VERSION}
Wrap any stdio MCP server as a hardened local Streamable HTTP endpoint.

Usage:
  mcp-http-gateway --port <port> [options] -- <command> [args...]

Options:
  --port <port>            Port to listen on (0 for ephemeral) [env: MCP_GATEWAY_PORT]
  --host <addr>            Host interface to bind (default: ${DEFAULT_HOST}) [env: MCP_GATEWAY_HOST]
  --name <name>            Server label used in logs and /health [env: MCP_GATEWAY_NAME]
  --idle-sec <sec>         Seconds idle before sleeping child (0 = stay warm, default: 900)
                           [env: MCP_GATEWAY_IDLE_SEC, MCP_IDLE_SEC]
  --token <secret>         Require Authorization: Bearer <secret> on /mcp
                           [env: MCP_GATEWAY_TOKEN] (env var recommended over CLI flag)
  --allow-origin <origin>  Allow a non-local browser Origin (repeatable or comma-separated)
                           [env: MCP_GATEWAY_ALLOW_ORIGIN]
  --allow-host <host>      Allow an extra Host header value (repeatable or comma-separated)
                           [env: MCP_GATEWAY_ALLOW_HOST]
  --init-timeout-ms <ms>   Initialize handshake timeout in ms (default: 20000)
  --rpc-timeout-ms <ms>    Standard RPC timeout in ms (default: 120000)
  --tool-timeout-ms <ms>   tools/call timeout in ms (default: 300000)
  --max-body-bytes <bytes> Maximum HTTP POST body size in bytes (default: 8388608)
  -h, --help               Show this help message and exit
  -v, --version            Show version and exit

Examples:
  mcp-http-gateway --port 3427 --name memory -- npx -y @modelcontextprotocol/server-memory
  mcp-http-gateway --port 3428 --idle-sec 300 -- npx -y @modelcontextprotocol/server-filesystem /path/to/dir
  MCP_GATEWAY_TOKEN="$(openssl rand -hex 24)" mcp-http-gateway --port 3429 -- npx -y @modelcontextprotocol/server-everything
`;
}

function splitList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function nonEmptyEnv(val) {
  if (val === undefined || val === null) return undefined;
  const str = String(val);
  return str.trim() !== '' ? str : undefined;
}

function parseNonNegNumber(raw, flagName) {
  const str = String(raw ?? '').trim();
  const num = str === '' ? NaN : Number(str);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid value for ${flagName}: "${raw}" (expected non-negative number)`);
  }
  return num;
}

function parsePosInt(raw, flagName) {
  const str = String(raw ?? '').trim();
  const num = str === '' ? NaN : Number(str);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Invalid value for ${flagName}: "${raw}" (expected positive integer)`);
  }
  return num;
}

function validateOriginEntry(origin) {
  if (origin === '*') return;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`Invalid --allow-origin value: "${origin}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported --allow-origin protocol: "${origin}" (use http:// or https://)`);
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/' ||
    origin.includes('?') ||
    origin.includes('#')
  ) {
    throw new Error(
      `Invalid --allow-origin value: "${origin}" (must be a bare origin like https://app.example without path, query, fragment, or userinfo)`,
    );
  }
}

export function parseArgs(argv, env = process.env) {
  const sep = argv.indexOf('--');
  const preArgs = sep >= 0 ? argv.slice(0, sep) : argv;
  const command = sep >= 0 ? argv.slice(sep + 1) : [];

  const envPort = nonEmptyEnv(env.MCP_GATEWAY_PORT);
  const envIdle = nonEmptyEnv(env.MCP_GATEWAY_IDLE_SEC) ?? nonEmptyEnv(env.MCP_IDLE_SEC);
  const envToken = nonEmptyEnv(env.MCP_GATEWAY_TOKEN);

  const options = {
    help: false,
    version: false,
    port: envPort !== undefined ? Number(envPort) : undefined,
    host: nonEmptyEnv(env.MCP_GATEWAY_HOST) ?? DEFAULT_HOST,
    name: nonEmptyEnv(env.MCP_GATEWAY_NAME),
    idleSec: envIdle ?? 900,
    token: envToken ?? '',
    allowOrigins: splitList(env.MCP_GATEWAY_ALLOW_ORIGIN),
    allowHosts: splitList(env.MCP_GATEWAY_ALLOW_HOST),
    initTimeoutMs: 20000,
    rpcTimeoutMs: 120000,
    toolTimeoutMs: 300000,
    maxBodyBytes: 8 * 1024 * 1024,
    command,
  };

  for (let i = 0; i < preArgs.length; i += 1) {
    const token = preArgs[i];
    if (token === '-h' || token === '--help') {
      options.help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      options.version = true;
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    const readValue = () => {
      if (inlineVal !== undefined) return inlineVal;
      if (i + 1 >= preArgs.length) {
        throw new Error(`Missing value for flag ${flag}`);
      }
      i += 1;
      return preArgs[i];
    };

    switch (flag) {
      case '--port': {
        const rawPort = readValue();
        options.port = rawPort.trim() === '' ? NaN : Number(rawPort);
        break;
      }
      case '--host': {
        const rawHost = readValue();
        if (rawHost.trim() === '') {
          throw new Error('Invalid --host value (must not be empty or whitespace-only)');
        }
        options.host = rawHost.trim();
        break;
      }
      case '--name':
        options.name = readValue();
        break;
      case '--idle-sec':
        options.idleSec = readValue();
        break;
      case '--token': {
        const rawToken = readValue();
        if (rawToken.trim() === '') {
          throw new Error('Invalid --token value (must not be empty or whitespace-only)');
        }
        options.token = rawToken;
        break;
      }
      case '--allow-origin':
        options.allowOrigins.push(...splitList(readValue()));
        break;
      case '--allow-host':
        options.allowHosts.push(...splitList(readValue()));
        break;
      case '--init-timeout-ms':
        options.initTimeoutMs = parsePosInt(readValue(), '--init-timeout-ms');
        break;
      case '--rpc-timeout-ms':
        options.rpcTimeoutMs = parsePosInt(readValue(), '--rpc-timeout-ms');
        break;
      case '--tool-timeout-ms':
        options.toolTimeoutMs = parsePosInt(readValue(), '--tool-timeout-ms');
        break;
      case '--max-body-bytes':
        options.maxBodyBytes = parsePosInt(readValue(), '--max-body-bytes');
        break;
      default:
        throw new Error(`Unknown option: ${token}`);
    }
  }

  if (options.help || options.version) {
    return options;
  }

  if (sep < 0 || options.command.length === 0) {
    throw new Error('Missing child command after "--" separator');
  }
  if (options.port === undefined || !Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error('Missing or invalid --port (expected integer 0-65535)');
  }
  options.idleSec = parseNonNegNumber(options.idleSec, '--idle-sec');
  for (const origin of options.allowOrigins) {
    validateOriginEntry(origin);
  }

  return options;
}

export async function runCli(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}\n`);
    console.error('Run "mcp-http-gateway --help" for usage.');
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    process.stdout.write(formatHelp());
    return;
  }

  if (options.version) {
    process.stdout.write(`${GATEWAY_VERSION}\n`);
    return;
  }

  const killGraceMs = 2000;
  const gateway = createGateway({
    port: options.port,
    host: options.host,
    name: options.name,
    command: options.command,
    idleSec: options.idleSec,
    token: options.token,
    allowOrigins: options.allowOrigins,
    allowHosts: options.allowHosts,
    initTimeoutMs: options.initTimeoutMs,
    rpcTimeoutMs: options.rpcTimeoutMs,
    toolTimeoutMs: options.toolTimeoutMs,
    killGraceMs,
    maxBodyBytes: options.maxBodyBytes,
  });

  let shuttingDown = false;
  let activeLabel = options.name || String(options.port);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.error(`[mcp-http:${activeLabel}] received ${sig}; shutting down`);
      const forceTimer = setTimeout(() => process.exit(0), killGraceMs + SHUTDOWN_FORCE_BUFFER_MS);
      forceTimer.unref();
      gateway.close().finally(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      });
    });
  }

  try {
    const { port: boundPort } = await gateway.start();
    if (!options.name) {
      activeLabel = `stdio-${boundPort}`;
    }
  } catch (err) {
    console.error(`Error: failed to start gateway: ${err.message}`);
    process.exitCode = 1;
  }
}
