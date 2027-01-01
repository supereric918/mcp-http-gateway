/**
 * Local HTTP security guards for DNS rebinding, CSRF Origin checks,
 * and constant-time Bearer token verification.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export const DEFAULT_HOST = '127.0.0.1';
export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const IPV6_HOST_RE = /^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/;
const HOSTNAME_RE = /^([a-zA-Z0-9.-]+)(?::(\d{1,5}))?$/;

function isValidPort(portStr) {
  if (portStr === undefined) return true;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Normalizes an IPv6 literal if possible so `[0:0:0:0:0:0:0:1]` maps to `[::1]`.
 */
export function normalizeHostname(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === '::1') return '[::1]';
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1);
    if (inner === '0:0:0:0:0:0:0:1') return '[::1]';
    return `[${inner}]`;
  }
  return trimmed;
}

/**
 * Returns true if the given host string represents a local loopback address.
 */
export function isLoopbackHost(host) {
  const normalized = normalizeHostname(host);
  return normalized !== null && LOOPBACK_HOSTS.has(normalized);
}

function parseHostEntry(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || /[\s@/\\?#]/.test(value)) return null;
  if (value.startsWith('[')) {
    const match = IPV6_HOST_RE.exec(value);
    if (!match || !isValidPort(match[2])) return null;
    return normalizeHostname(`[${match[1]}]`);
  }
  // Bare IPv6 literal without brackets (e.g. "::1" or "2001:db8::1").
  if (value.includes(':') && value.indexOf(':') !== value.lastIndexOf(':')) {
    return normalizeHostname(`[${value}]`);
  }
  const match = HOSTNAME_RE.exec(value);
  if (!match || !isValidPort(match[2])) return null;
  return normalizeHostname(match[1]);
}

/**
 * Builds the set of allowed Host header hostnames.
 * Loopback addresses are always included; explicit non-wildcard bind hosts
 * and `--allow-host` entries (with optional `:port`) are appended.
 */
export function buildAllowedHosts(bindHost, extraHosts = []) {
  const allowed = new Set(LOOPBACK_HOSTS);
  const normalizedBind = parseHostEntry(bindHost);
  if (normalizedBind && normalizedBind !== '0.0.0.0' && normalizedBind !== '[::]' && normalizedBind !== '::') {
    allowed.add(normalizedBind);
  }
  for (const h of extraHosts) {
    const norm = parseHostEntry(h);
    if (norm) allowed.add(norm);
  }
  return allowed;
}

/**
 * Parses and validates the HTTP `Host` header to defend against DNS rebinding.
 * Rejects missing headers, userinfo smuggling (`localhost@evil.com`),
 * invalid ports, and any hostname outside `allowedHosts`.
 */
export function validateHost(hostHeader, allowedHosts = LOOPBACK_HOSTS) {
  if (typeof hostHeader !== 'string') {
    return { ok: false, reason: 'Missing Host header' };
  }
  const value = hostHeader.trim();
  if (!value || /[\s@/\\?#]/.test(value)) {
    return { ok: false, reason: 'Malformed Host header' };
  }

  let hostname = null;
  let portStr;

  if (value.startsWith('[')) {
    const match = IPV6_HOST_RE.exec(value);
    if (!match) {
      return { ok: false, reason: 'Malformed IPv6 Host header' };
    }
    hostname = normalizeHostname(`[${match[1]}]`);
    portStr = match[2];
  } else {
    const match = HOSTNAME_RE.exec(value);
    if (!match) {
      return { ok: false, reason: 'Malformed Host header' };
    }
    hostname = normalizeHostname(match[1]);
    portStr = match[2];
  }

  if (!hostname || !isValidPort(portStr)) {
    return { ok: false, reason: 'Invalid Host header' };
  }

  if (!allowedHosts.has(hostname)) {
    return { ok: false, reason: `Host "${hostname}" is not allowed` };
  }

  return { ok: true, hostname };
}

/**
 * Normalizes a list of allowed Origin strings from CLI or env vars.
 */
export function normalizeAllowedOrigins(rawOrigins = []) {
  const result = new Set();
  for (const entry of rawOrigins) {
    const trimmed = String(entry || '').trim();
    if (!trimmed) continue;
    if (trimmed === '*') {
      result.add('*');
      continue;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        result.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Invalid entries are ignored here; CLI validation rejects them eagerly.
    }
  }
  return result;
}

/**
 * Validates the HTTP `Origin` header to defend against browser-based CSRF.
 *
 * - Requests without an `Origin` header (CLI, desktop apps, server-to-server) pass.
 * - Opaque `"null"` and non-http(s) origins are rejected unless explicitly listed.
 * - Local loopback origins (`localhost`, `127.0.0.1`, `[::1]`) pass by default.
 * - Non-local origins are rejected unless listed in `allowedOrigins` (or `"*"` is explicit).
 */
export function validateOrigin(originHeader, allowedOrigins = new Set()) {
  if (originHeader === undefined || originHeader === null || originHeader === '') {
    return { ok: true, allowOriginHeader: null };
  }
  if (typeof originHeader !== 'string') {
    return { ok: false, reason: 'Malformed Origin header' };
  }

  const raw = originHeader.trim();
  if (!raw || raw.toLowerCase() === 'null') {
    return { ok: false, reason: 'Null Origin is not allowed' };
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: 'Malformed Origin header' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `Origin protocol "${parsed.protocol}" is not allowed` };
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/' ||
    raw.includes('?') ||
    raw.includes('#')
  ) {
    return { ok: false, reason: 'Malformed Origin header' };
  }

  const normalizedOrigin = parsed.origin.toLowerCase();

  if (allowedOrigins.has('*')) {
    return { ok: true, allowOriginHeader: parsed.origin };
  }

  if (allowedOrigins.has(normalizedOrigin)) {
    return { ok: true, allowOriginHeader: parsed.origin };
  }

  if (isLoopbackHost(parsed.hostname)) {
    return { ok: true, allowOriginHeader: parsed.origin };
  }

  return { ok: false, reason: `Origin "${normalizedOrigin}" is not allowed` };
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Verifies an HTTP `Authorization: Bearer <token>` header in constant time.
 * Both inputs are hashed with SHA-256 before `crypto.timingSafeEqual` so
 * neither token bytes nor token length leak through timing side channels.
 */
export function verifyBearerToken(authHeader, expectedToken) {
  if (!expectedToken) {
    return { ok: true };
  }
  if (typeof authHeader !== 'string') {
    return { ok: false, reason: 'Missing Authorization header' };
  }
  const match = /^Bearer[ ]+(\S+)$/i.exec(authHeader.trim());
  if (!match) {
    return { ok: false, reason: 'Authorization header must use Bearer scheme' };
  }
  const providedDigest = sha256(match[1]);
  const expectedDigest = sha256(expectedToken);
  if (!timingSafeEqual(providedDigest, expectedDigest)) {
    return { ok: false, reason: 'Invalid bearer token' };
  }
  return { ok: true };
}
