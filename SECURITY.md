# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 1.x     | Yes       |

## Reporting a Vulnerability

If you discover a security vulnerability in `mcp-http-gateway` (for example, a Host/Origin bypass, authentication timing flaw, request smuggling edge case, or orphan process privilege issue), please report it privately before opening a public issue.

- **Email:** `supereric918@gmail.com`
- **Subject prefix:** `[SECURITY] mcp-http-gateway:`

Please include:
1. A clear description of the issue and affected version.
2. Minimal reproduction steps or proof-of-concept request.
3. Expected versus actual behavior.

You can expect an acknowledgment within 72 hours and a coordinated fix or disclosure timeline once the issue is reproduced.

## Security Defaults & Hardening Notes

- The gateway binds strictly to `127.0.0.1` unless `--host` (or `MCP_GATEWAY_HOST`) is explicitly overridden.
- `Host` headers are validated against loopback addresses (`localhost`, `127.0.0.1`, `[::1]`) plus explicit non-wildcard bind hosts and `--allow-host` entries to prevent DNS rebinding.
- Requests carrying an `Origin` header are rejected with `403` unless the origin is local loopback or explicitly permitted via `--allow-origin`.
- Enabling `--token` / `MCP_GATEWAY_TOKEN` protects `/mcp` and `/` with SHA-256 + `crypto.timingSafeEqual` Bearer token verification. Prefer the environment variable over the CLI flag to avoid exposing secrets in local process listings.
- `MCP_GATEWAY_TOKEN` is stripped from the spawned child process environment so the gateway auth token is not leaked to wrapped stdio servers.
- `/health` and `/healthz` intentionally remain unauthenticated for local probes and never return command arguments, environment variables, or tokens.
