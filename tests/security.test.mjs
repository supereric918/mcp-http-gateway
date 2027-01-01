import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAllowedHosts,
  isLoopbackHost,
  normalizeAllowedOrigins,
  validateHost,
  validateOrigin,
  verifyBearerToken,
} from '../src/security.mjs';
import { negotiateReplayProtocol } from '../src/protocol.mjs';
import { parseArgs } from '../src/cli.mjs';

describe('security guards', () => {
  it('detects loopback hosts accurately', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('LOCALHOST'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('[0:0:0:0:0:0:0:1]'), true);
    assert.equal(isLoopbackHost('0.0.0.0'), false);
    assert.equal(isLoopbackHost('127.0.0.1.evil.com'), false);
    assert.equal(isLoopbackHost('example.com'), false);
  });

  it('validates Host headers against DNS rebinding', () => {
    const allowed = buildAllowedHosts('127.0.0.1');
    assert.equal(validateHost('127.0.0.1:3427', allowed).ok, true);
    assert.equal(validateHost('localhost:3427', allowed).ok, true);
    assert.equal(validateHost('LOCALHOST', allowed).ok, true);
    assert.equal(validateHost('[::1]:3427', allowed).ok, true);
    assert.equal(validateHost(undefined, allowed).ok, false);
    assert.equal(validateHost('evil.example:3427', allowed).ok, false);
    assert.equal(validateHost('127.0.0.1.evil.example:3427', allowed).ok, false);
    assert.equal(validateHost('localhost@evil.example:3427', allowed).ok, false);
    assert.equal(validateHost('127.0.0.1:99999', allowed).ok, false);

    const custom = buildAllowedHosts('0.0.0.0', ['gateway.internal']);
    assert.equal(validateHost('0.0.0.0:3427', custom).ok, false);
    assert.equal(validateHost('gateway.internal:3427', custom).ok, true);

    const withPorts = buildAllowedHosts('0.0.0.0', ['example.com:8080', '[2001:db8::1]:8080', '[::1]:8080', 'bad.example:99999']);
    assert.equal(validateHost('example.com:8080', withPorts).ok, true);
    assert.equal(validateHost('example.com', withPorts).ok, true);
    assert.equal(validateHost('[2001:db8::1]:8080', withPorts).ok, true);
    assert.equal(validateHost('[::1]:8080', withPorts).ok, true);
    assert.equal(validateHost('bad.example:99999', withPorts).ok, false);
    assert.equal(validateHost('bad.example', withPorts).ok, false);
  });

  it('ignores blank env vars and rejects whitespace-only --token', () => {
    assert.throws(() => parseArgs(['--', 'node', 'x.js'], { MCP_GATEWAY_PORT: '' }), /--port/);
    assert.throws(() => parseArgs(['--', 'node', 'x.js'], { MCP_GATEWAY_PORT: '   ' }), /--port/);

    const defaultIdle = parseArgs(['--port', '3427', '--', 'node', 'x.js'], { MCP_GATEWAY_IDLE_SEC: '' });
    assert.equal(defaultIdle.idleSec, 900);

    const fallbackIdle = parseArgs(['--port', '3427', '--', 'node', 'x.js'], {
      MCP_GATEWAY_IDLE_SEC: '   ',
      MCP_IDLE_SEC: '120',
    });
    assert.equal(fallbackIdle.idleSec, 120);

    const zeroIdle = parseArgs(['--port', '3427', '--', 'node', 'x.js'], { MCP_GATEWAY_IDLE_SEC: '0' });
    assert.equal(zeroIdle.idleSec, 0);

    const blankTokenEnv = parseArgs(['--port', '3427', '--', 'node', 'x.js'], { MCP_GATEWAY_TOKEN: '   ' });
    assert.equal(blankTokenEnv.token, '');

    assert.throws(() => parseArgs(['--port', '3427', '--token', '   ', '--', 'node', 'x.js'], {}), /--token/);
    assert.throws(() => parseArgs(['--port', '3427', '--host', '', '--', 'node', 'x.js'], {}), /--host/);
    assert.throws(() => parseArgs(['--port', '3427', '--host', '   ', '--', 'node', 'x.js'], {}), /--host/);
    assert.equal(parseArgs(['--port', '3427', '--host', ' 127.0.0.1 ', '--', 'node', 'x.js'], {}).host, '127.0.0.1');
    assert.throws(() => parseArgs(['--port', '', '--', 'node', 'x.js'], {}), /--port/);
    assert.throws(() => parseArgs(['--port', '3427', '--idle-sec', '   ', '--', 'node', 'x.js'], {}), /--idle-sec/);

    // Tightened --allow-origin validation matches runtime Origin checks.
    assert.equal(parseArgs(['--port', '3427', '--allow-origin', 'https://trusted.example', '--', 'node', 'x.js'], {}).allowOrigins[0], 'https://trusted.example');
    assert.equal(parseArgs(['--port', '3427', '--allow-origin', 'https://trusted.example/', '--', 'node', 'x.js'], {}).allowOrigins[0], 'https://trusted.example/');
    assert.equal(parseArgs(['--port', '3427', '--allow-origin', '*', '--', 'node', 'x.js'], {}).allowOrigins[0], '*');
    for (const badOrigin of [
      'https://trusted.example/sub',
      'https://trusted.example?x=1',
      'https://trusted.example?',
      'https://trusted.example#frag',
      'https://trusted.example#',
      'https://user@trusted.example',
      'ftp://trusted.example',
    ]) {
      assert.throws(() => parseArgs(['--port', '3427', '--allow-origin', badOrigin, '--', 'node', 'x.js'], {}), /--allow-origin/);
    }
  });

  it('validates Origin headers against CSRF', () => {
    const none = normalizeAllowedOrigins([]);
    assert.equal(validateOrigin(undefined, none).ok, true);
    assert.equal(validateOrigin('http://localhost:5173', none).ok, true);
    assert.equal(validateOrigin('http://LOCALHOST:5173/', none).allowOriginHeader, 'http://localhost:5173');
    assert.equal(validateOrigin('http://127.0.0.1:3000', none).ok, true);
    assert.equal(validateOrigin('http://[::1]:3000', none).ok, true);
    assert.equal(validateOrigin('https://evil.example', none).ok, false);
    assert.equal(validateOrigin('null', none).ok, false);
    assert.equal(validateOrigin('file:///tmp/test.html', none).ok, false);
    assert.equal(validateOrigin('http://user@localhost:5173', none).ok, false);
    assert.equal(validateOrigin('http://user:pass@localhost:5173', none).ok, false);
    assert.equal(validateOrigin('http://localhost:5173/path', none).ok, false);
    assert.equal(validateOrigin('http://localhost:5173?x=1', none).ok, false);
    assert.equal(validateOrigin('http://localhost:5173?', none).ok, false);
    assert.equal(validateOrigin('http://localhost:5173#frag', none).ok, false);
    assert.equal(validateOrigin('http://localhost:5173#', none).ok, false);

    const allowed = normalizeAllowedOrigins(['https://trusted.example']);
    const okResult = validateOrigin('https://trusted.example', allowed);
    assert.equal(okResult.ok, true);
    assert.equal(okResult.allowOriginHeader, 'https://trusted.example');
    const normalizedResult = validateOrigin('HTTPS://TRUSTED.EXAMPLE:443/', allowed);
    assert.equal(normalizedResult.ok, true);
    assert.equal(normalizedResult.allowOriginHeader, 'https://trusted.example');
    assert.equal(validateOrigin('https://trusted.example/sub', allowed).ok, false);
    assert.equal(validateOrigin('https://trusted.example.evil.com', allowed).ok, false);
  });

  it('verifies Bearer tokens with constant-time digest comparison', () => {
    assert.equal(verifyBearerToken(undefined, '').ok, true);
    assert.equal(verifyBearerToken(undefined, 'secret-123').ok, false);
    assert.equal(verifyBearerToken('Basic c2VjcmV0', 'secret-123').ok, false);
    assert.equal(verifyBearerToken('Bearer wrong', 'secret-123').ok, false);
    assert.equal(verifyBearerToken('Bearer secret-1234', 'secret-123').ok, false);
    assert.equal(verifyBearerToken('Bearer secret-123', 'secret-123').ok, true);
    assert.equal(verifyBearerToken('bearer secret-123', 'secret-123').ok, true);
  });

  it('negotiates protocol versions downward on initialize replay', () => {
    assert.equal(negotiateReplayProtocol('2025-03-26', '2025-11-25'), '2025-03-26');
    assert.equal(negotiateReplayProtocol('2026-07-28', '2025-11-25'), '2025-11-25');
    assert.equal(negotiateReplayProtocol('2025-11-25', '2025-11-25'), '2025-11-25');
    assert.equal(negotiateReplayProtocol('unknown-ver', '2025-06-18'), '2025-06-18');
  });
});
