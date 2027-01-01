/**
 * MCP JSON-RPC helpers and protocol version negotiation.
 */

export const KNOWN_MCP_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
  '2026-07-28',
]);

export const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
export const FALLBACK_PROTOCOL_VERSION = '2024-11-05';
export const REPLAY_FALLBACK_VERSION = '2025-06-18';

/**
 * Returns true if the parsed JSON-RPC message carries a non-null id
 * (i.e. it is a request expecting a response rather than a notification).
 */
export function hasRpcId(msg) {
  return (
    msg !== null &&
    typeof msg === 'object' &&
    !Array.isArray(msg) &&
    Object.prototype.hasOwnProperty.call(msg, 'id') &&
    msg.id !== null &&
    msg.id !== undefined
  );
}

/**
 * Downward-negotiates protocolVersion when replaying a cached `initialize`
 * result to another client sharing the same warm stdio child process.
 *
 * Prevents a newer client connecting first (e.g. 2026-07-28) from forcing
 * an unsupported version onto an older SDK client (e.g. <= 2025-11-25).
 */
export function negotiateReplayProtocol(clientVersion, serverVersion) {
  const req = typeof clientVersion === 'string' ? clientVersion.trim() : '';
  const srv = typeof serverVersion === 'string' ? serverVersion.trim() : '';
  if (req && KNOWN_MCP_VERSIONS.has(req)) {
    if (!srv || !KNOWN_MCP_VERSIONS.has(srv) || req <= srv) {
      return req;
    }
  }
  return srv || req || REPLAY_FALLBACK_VERSION;
}

/**
 * Builds fallback `initialize` parameters when a non-initialize RPC wakes
 * a sleeping child process without a cached client handshake.
 */
export function makeFallbackInitParams(protocolVersion, gatewayVersion = '1.0.0') {
  return {
    protocolVersion,
    capabilities: {},
    clientInfo: {
      name: 'mcp-http-gateway',
      version: gatewayVersion,
    },
  };
}
