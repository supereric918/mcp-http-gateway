#!/usr/bin/env node
/**
 * Minimal mock stdio MCP server for integration tests.
 * - Echoes tools/list and tools/call (echo, get_pid, delayed_echo)
 * - Rejects duplicate `initialize` calls to prove gateway single-flight replay
 * - Reports its own PID so tests verify sleep/wake/no-orphan invariants
 */

import readline from 'node:readline';

const SERVER_PROTOCOL_VERSION = process.env.MOCK_MCP_PROTOCOL_VERSION || '2025-11-25';
const REJECT_VERSION = process.env.MOCK_MCP_REJECT_VERSION || '';
let initialized = false;
let initCount = 0;

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = msg;

  // Notifications carry no id.
  if (id === undefined || id === null) {
    return;
  }

  if (method === 'initialize') {
    if (REJECT_VERSION && params?.protocolVersion === REJECT_VERSION) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unsupported protocol version: ${REJECT_VERSION}` },
      });
      return;
    }
    if (initialized) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Server already initialized' },
      });
      return;
    }
    initialized = true;
    initCount += 1;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: SERVER_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp-server', version: '1.0.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'echo',
            description: 'Echoes input text alongside child PID and init count.',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
          },
          {
            name: 'get_pid',
            description: 'Returns the child process PID.',
            inputSchema: { type: 'object', properties: {} },
          },
          {
            name: 'delayed_echo',
            description: 'Waits briefly before echoing text.',
            inputSchema: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                delayMs: { type: 'number' },
              },
              required: ['text'],
            },
          },
        ],
      },
    });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};

    if (toolName === 'echo') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                echo: args.text ?? '',
                pid: process.pid,
                initCount,
              }),
            },
          ],
        },
      });
      return;
    }

    if (toolName === 'get_pid') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: String(process.pid) }],
        },
      });
      return;
    }

    if (toolName === 'delayed_echo') {
      const delayMs = Math.min(Math.max(Number(args.delayMs) || 30, 0), 2000);
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String(args.text ?? '') }],
          },
        });
      }, delayMs);
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown tool: ${toolName}` },
    });
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
});

process.on('SIGTERM', () => {
  process.exit(0);
});
