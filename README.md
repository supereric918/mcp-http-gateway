<div align="center">

**English** &nbsp;|&nbsp; **[👉 简体中文文档 (Chinese)](README.zh-CN.md)**

# `mcp-http-gateway`

**Good MCP tools shouldn't require duplicate configs or eat your RAM alive in the background.**

*Zero runtime dependencies (pure Node.js `node:*`) · Single-flight shared child · 23 ms median cold wake · Full process-group idle sleep to 0 MB RAM · Built-in `Host` / `Origin` / timing-safe Bearer security.*

[![Node.js >=20](https://img.shields.io/badge/node-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-0ea5e9)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-f59e0b)](LICENSE)
[![CI](https://github.com/supereric918/mcp-http-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/supereric918/mcp-http-gateway/actions/workflows/ci.yml)

<br>

<img src="assets/hero-en.jpg" alt="mcp-http-gateway — Shared local MCP without idle RAM bloat" width="900">

<br><br>

<img src="assets/demo-en.gif" alt="mcp-http-gateway animated workflow: shared local pool, 23ms cold wake, and 0 MB idle sleep" width="900">

</div>

---

## Why This Exists

Most heavy AI users now run several clients side by side on the same laptop—Claude Desktop, Claude Code, Cursor, VS Code, OpenCode, Antigravity—while most local MCP servers still speak one-off `stdio`. The cleanest local pattern is straightforward: **consolidate any local `stdio` MCP server behind one shared HTTP endpoint so you configure once, share everywhere, wake on demand, and sleep back to zero RAM when idle.**

Without a gateway in front, running local Model Context Protocol (MCP) tools across multiple AI clients breaks down in two predictable ways:

1. **Sandboxed clients cannot spawn `stdio` servers — and un-sandboxed ones spawn too many.** Locked-down desktop apps fail with `exit 127/126` when launching external `stdio` scripts. Meanwhile, the RAM math adds up fast: **4 AI clients × 5 `stdio` MCP servers = 20 resident Node/Python subprocess trees quietly burning 2–4 GB of RAM all day.** With `mcp-http-gateway`, all clients share **1 lazy child** that wakes in `23 ms` and drops back to **0 MB** when idle.
2. **Existing wrappers ship heavy dependency graphs for a problem Node already solves.** You should not need 80 packages just to pipe JSON-RPC lines over `127.0.0.1`.

`mcp-http-gateway` fixes both in pure Node.js ESM (`node:*` built-ins only):

- **Shared single child**: Multiple clients connect to one `http://127.0.0.1:<port>/mcp` endpoint. Single-flight initialization keeps fragile `stdio` servers from seeing duplicate `initialize` calls.
- **Lazy boot & idle sleep**: Zero child RAM until the first RPC arrives (`23 ms` median cold wake on a local mock stdio server; `0.3 ms` warm RPC). Once idle for `--idle-sec`, the entire process group is terminated cleanly (`SIGTERM` → grace → `SIGKILL`), then transparently re-spawned on the next call.
- **Local security built in**: Strict `127.0.0.1` binding, DNS rebinding `Host` validation, CSRF `Origin` enforcement (rejecting malformed origins and echoing normalized origins only), redacted child-spawn logs, byte-accurate payload limits, and optional SHA-256 + `crypto.timingSafeEqual` Bearer auth.

---

## Architecture

```text
  Claude Desktop ─┐
  OpenCode       ─┼─▶  http://127.0.0.1:3427/mcp  (Streamable HTTP: JSON / SSE)
  Cursor         ─┤       │
  Antigravity    ─┘       ├─ 1. Host header guard      (DNS rebinding -> 403)
                          ├─ 2. Origin header guard    (CSRF           -> 403)
                          ├─ 3. Bearer token check     (timingSafeEq   -> 401)
                          ├─ 4. /health & /healthz     (state & idle countdown)
                          ▼
                   Single-Flight Child Manager
                     • ID multiplexing (gw-1, gw-2, ...)
                     • Cached initialize replay & version negotiation
                     • Detached POSIX process group cleanup
                          │
                          ▼ stdin / stdout (NDJSON JSON-RPC 2.0)
                   [ stdio MCP Server ]  ── idle timer ──▶ sleeping (0 MB RAM)
```

### Child Lifecycle

```mermaid
stateDiagram-v2
    [*] --> sleeping: gateway starts (0 MB child RAM)
    sleeping --> starting: first RPC / initialize arrives
    starting --> running: handshake ok + notifications/initialized
    starting --> sleeping: handshake failed or timed out
    running --> running: RPC multiplexed + idle timer reset
    running --> stopping: idle timeout / SIGINT / SIGTERM
    stopping --> sleeping: process group exited (zero orphans)
```

---

## 30-Second Quick Start

> **No terminal? Let your AI agent wire it up for you.**  
> Paste this into Claude Code, Cursor, Antigravity, or OpenCode:  
> `Read https://github.com/supereric918/mcp-http-gateway, wrap my local stdio MCP server on a free loopback port with idle sleep enabled, and verify /health returns ok.`

> **Try this right after installing (see lazy wake & 0 MB sleep live):**  
> Ask your agent: `Point both my Claude Code and Cursor configs to this local gateway URL, then query /health so I can see the child state and idle sleep countdown.` Multiple clients share one endpoint, and idle children drop cleanly to 0 MB RAM.

Requires **Node.js >= 20.0.0**. Process-tree teardown currently supports **macOS/Linux** (POSIX process groups); Windows process-tree teardown is not implemented yet — PRs welcome. Zero runtime dependencies when running from GitHub or source.

> **Package status:** Run directly from GitHub via `npx -y github:supereric918/mcp-http-gateway`. A scoped npm release (`@supereric918/mcp-http-gateway`) is planned (bare `mcp-http-gateway` is already taken on npmjs).

```bash
# Wrap the official MCP Memory server on port 3427 (sleeps after 15 min idle)
npx -y github:supereric918/mcp-http-gateway --port 3427 --name memory -- npx -y @modelcontextprotocol/server-memory
```

Check health while asleep:

```bash
curl -s http://127.0.0.1:3427/health
```

```json
{
  "status": "ok",
  "name": "memory",
  "version": "1.0.0",
  "port": 3427,
  "uptimeSec": 4.2,
  "child": {
    "state": "sleeping",
    "pid": null,
    "uptimeSec": 0,
    "restarts": 0
  },
  "idle": {
    "timeoutSec": 900,
    "countdownSec": null,
    "lastActiveSecAgo": null
  },
  "activeRequests": 0,
  "pendingRpc": 0
}
```

Wake it with a real JSON-RPC call:

```bash
curl -s http://127.0.0.1:3427/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

More examples:

```bash
# Filesystem server with aggressive 5-minute idle sleep
npx -y github:supereric918/mcp-http-gateway --port 3428 --name fs --idle-sec 300 -- \
  npx -y @modelcontextprotocol/server-filesystem /path/to/workspace

# Everything demo server protected with a Bearer token (via env var)
MCP_GATEWAY_TOKEN="$(openssl rand -hex 24)" \
npx -y github:supereric918/mcp-http-gateway --port 3429 --name everything -- \
  npx -y @modelcontextprotocol/server-everything
```

Or run directly from source:

```bash
git clone https://github.com/supereric918/mcp-http-gateway.git
cd mcp-http-gateway
node bin/mcp-http-gateway.mjs --port 3427 --name memory -- npx -y @modelcontextprotocol/server-memory
```

---

## Features

- **Zero runtime dependencies** — pure Node.js ESM built on `node:http`, `node:child_process`, `node:crypto`, `node:fs`, and `node:path`.
- **Single-flight `initialize` replay** — concurrent cold starts spawn a single child; subsequent clients receive cached `initialize` results without crashing `stdio` servers that forbid double initialization.
- **Downward protocol version negotiation** — if a newer client connects first (e.g., `2026-07-28`), older SDK clients (e.g., `2025-03-26` or `2024-11-05`) receive their compatible protocol version on replay.
- **Automatic fallback handshake** — cold wakes triggered by non-`initialize` calls negotiate using `MCP-Protocol-Version` (default `2025-03-26`) with automatic single fallback to `2024-11-05`.
- **Request ID multiplexing** — outbound RPC IDs are rewritten (`gw-1`, `gw-2`, ...) and restored per caller so concurrent clients using `id: 1` never collide.
- **Streamable HTTP support (stateless subset)** — serves `POST /mcp` (and `/`), JSON-RPC batch arrays, `202 Accepted` for notifications, `DELETE /mcp`, `405` on `GET /mcp`, and SSE responses when `Accept: text/event-stream` is requested.
- **Zero-orphan teardown** — spawns children in detached POSIX process groups and tears down the full tree (`SIGTERM` → grace timeout → `SIGKILL`).
- **Observability** — `/health` and `/healthz` report gateway uptime, child state (`sleeping` / `starting` / `running` / `stopping`), restart count, live idle countdown, and active request count.

---

## Client Configuration Examples

Assume your gateway is listening on `http://127.0.0.1:3427/mcp`.

### Claude Code (CLI)

```bash
# Project / local scope
claude mcp add --transport http memory http://127.0.0.1:3427/mcp

# User-wide scope with Bearer auth enabled
claude mcp add --transport http --scope user memory http://127.0.0.1:3427/mcp \
  --header "Authorization: Bearer <token>"
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "memory": {
      "type": "http",
      "url": "http://127.0.0.1:3427/mcp"
    }
  }
}
```

### Cursor (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "memory": {
      "url": "http://127.0.0.1:3427/mcp"
    }
  }
}
```

> **Note:** VS Code uses the top-level `"servers"` key with `"type": "http"`, whereas Cursor uses `"mcpServers"` with `"url"`. Both accept an optional `"headers": { "Authorization": "Bearer <token>" }` object when auth is enabled.

### OpenCode (`opencode.jsonc`)

```jsonc
{
  "mcp": {
    "memory": {
      "type": "remote",
      "url": "http://127.0.0.1:3427/mcp",
      "enabled": true
    }
  }
}
```

### Antigravity (`~/.gemini/config/mcp_config.json`)

```json
{
  "mcpServers": {
    "memory": {
      "serverUrl": "http://127.0.0.1:3427/mcp"
    }
  }
}
```

### Claude Desktop (`claude_desktop_config.json`)

Claude Desktop's local config launches `stdio` transports. To share the same gateway endpoint (with idle sleep and auth), bridge via `mcp-remote`:

```json
{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://127.0.0.1:3427/mcp"]
    }
  }
}
```

> **Tip:** When `--token` / `MCP_GATEWAY_TOKEN` is enabled, pass `Authorization: Bearer <token>` via your client's headers configuration (or `--header` for `mcp-remote`).

---

## CLI Options & Environment Variables

| Option | Env Variable | Default | Description |
| --- | --- | --- | --- |
| `--port <port>` | `MCP_GATEWAY_PORT` | *(required)* | TCP port (`0` allocates an ephemeral port) |
| `--host <addr>` | `MCP_GATEWAY_HOST` | `127.0.0.1` | Bind interface (rejects blank values); non-loopback prints security warning |
| `--name <name>` | `MCP_GATEWAY_NAME` | `stdio-<port>` | Label used in stderr logs and `/health` |
| `--idle-sec <sec>` | `MCP_GATEWAY_IDLE_SEC` / `MCP_IDLE_SEC` | `900` | Seconds idle before sleeping child (`0` disables sleep) |
| `--token <secret>` | `MCP_GATEWAY_TOKEN` | *(off)* | Require `Authorization: Bearer <secret>` on `/mcp` |
| `--allow-origin <origin>` | `MCP_GATEWAY_ALLOW_ORIGIN` | *(loopback only)* | Extra allowed `Origin` (repeatable or comma-separated) |
| `--allow-host <host>` | `MCP_GATEWAY_ALLOW_HOST` | *(loopback + bind)* | Extra allowed `Host` header (repeatable or comma-separated) |
| `--init-timeout-ms <ms>` | — | `20000` | Child `initialize` handshake timeout |
| `--rpc-timeout-ms <ms>` | — | `120000` | Standard JSON-RPC request timeout |
| `--tool-timeout-ms <ms>` | — | `300000` | Timeout for `tools/call` |
| `--max-body-bytes <bytes>` | — | `8388608` | Strict UTF-8 byte cap for HTTP POST bodies (8 MiB) |
| `-h, --help` | — | — | Print help and exit |
| `-v, --version` | — | — | Print version and exit |

---

## HTTP Endpoints

| Method | Path | Auth | Behavior |
| --- | --- | --- | --- |
| `POST` | `/mcp`, `/` | Optional Bearer | Forward JSON-RPC message or batch array; returns JSON, SSE, or `202` |
| `GET` | `/mcp`, `/` | Optional Bearer | `405 Method Not Allowed` (stateless gateway, no server push) |
| `DELETE` | `/mcp`, `/` | Optional Bearer | `200 OK` (acknowledges session termination) |
| `OPTIONS` | any | Skipped (preflight) | `204 No Content` for allowed `Origin`s |
| `GET` | `/health`, `/healthz` | None (Host/Origin guarded) | Returns uptime, child state, PID, idle countdown, active requests |

---

## Security Model

Local MCP gateways sit directly in front of powerful file, browser, and database tools. `mcp-http-gateway` ships hardened defaults instead of wildcard CORS:

1. **Loopback-only binding**: Defaults strictly to `127.0.0.1` and rejects blank `--host` values. Exposing `0.0.0.0` or a LAN IP requires explicit `--host` and emits a prominent warning on stderr.
2. **DNS Rebinding protection**: Every request validates `Host` against `localhost`, `127.0.0.1`, `[::1]`, explicit non-wildcard bind hosts, and `--allow-host`. Smuggled values like `localhost@evil.com` or `127.0.0.1.evil.com` return `403`.
3. **CSRF / Origin enforcement**: Requests with non-local `Origin` headers (including opaque `null`, `file://`, or malformed origins carrying userinfo, query strings, fragments, or non-root paths) return `403` unless explicitly allowlisted via `--allow-origin`. Allowed origins echo normalized `parsed.origin` with `Vary: Origin` — never wildcard `*`.
4. **Constant-time Bearer auth**: When `MCP_GATEWAY_TOKEN` is set, both the incoming token and expected token are hashed with SHA-256 before `crypto.timingSafeEqual`, preventing both content and length timing leaks. Prefer the environment variable over `--token` so secrets stay out of `ps` output.
5. **Byte-accurate body caps & response hygiene**: Request size limits count actual UTF-8 bytes (`413` on overflow) and all responses set `X-Content-Type-Options: nosniff`.
6. **Token isolation & redacted spawn logs**: Business environment variables pass through to the child process while `MCP_GATEWAY_TOKEN` is explicitly stripped before `spawn`. Stderr spawn logs record only executable basename and argument count (e.g., `spawning child: node (3 args)`) so API keys or credentials passed as flags never leak into logs.

---

## Programmatic API

Install directly from GitHub:

```bash
npm install github:supereric918/mcp-http-gateway
```

> **Note:** Publishing to npm as `@supereric918/mcp-http-gateway` is planned (bare `mcp-http-gateway` is already taken on npmjs).

```js
import { createGateway } from 'mcp-http-gateway';

const gateway = createGateway({
  port: 3427,
  name: 'memory',
  idleSec: 300,
  token: process.env.MCP_GATEWAY_TOKEN,
  command: ['npx', '-y', '@modelcontextprotocol/server-memory'],
});

const { url } = await gateway.start();
console.log(`MCP ready at ${url}`);

// Graceful shutdown terminates the entire child process group.
await gateway.close();
```

---

## How It Compares

| Dimension | Per-Client `stdio` Config | Heavy npm MCP Proxies | **`mcp-http-gateway`** |
|---|---|---|---|
| **Multi-client sharing** | Duplicate configs & duplicate child trees | Always-on child without idle reaping | **Configure once, share `http://127.0.0.1:<port>/mcp` across every client** |
| **Sandboxed desktop apps** | Fails with `exit 127/126` | Extra runtime dependency tree | **Standard Streamable HTTP works across sandboxes** |
| **Idle RAM footprint** | Multiple idle runtimes sit in memory | Child stays resident indefinitely | **Process-group reap to 0 MB after `--idle-sec`; 23 ms median cold wake** |
| **Dependencies & security** | Local pipe only, cannot share | Dozens of transitive npm packages | **0 dependencies; built-in `Host`/`Origin` guards + timing-safe Bearer auth** |

---

## FAQ

**How can Claude Desktop, Cursor, Claude Code, OpenCode, and Antigravity share one local `stdio` MCP server?**  
Wrap the `stdio` command once with `mcp-http-gateway` on `http://127.0.0.1:<port>/mcp` and point every client at that URL. Single-flight handshake caching safely shares one child process across all clients.

**Why do sandboxed desktop AI clients fail with `exit 127` or `exit 126` on `stdio` MCP tools?**  
Sandboxed apps often lack access to your shell `PATH` or cannot spawn external binaries directly. Talking to `mcp-http-gateway` over local Streamable HTTP avoids subprocess spawning inside the client sandbox.

**Does idle sleep break `stdio` MCP servers that expect a single `initialize` handshake?**  
No. On idle timeout the gateway reaps the entire child process group cleanly, and on the next incoming RPC it transparently respawns the child and re-runs single-flight initialization.

**Is exposing a local HTTP MCP endpoint on `127.0.0.1` safe against DNS rebinding or CSRF?**  
Yes—`mcp-http-gateway` binds strictly to `127.0.0.1`, validates `Host` against DNS rebinding (`403`), enforces `Origin` against browser CSRF (`403`), and supports optional constant-time SHA-256 Bearer authentication.

---

## SuperEric · 赛博大表哥 (supereric918) Open-Source Series

### Wave 1 — Live Now

| Repository | What It Does | License |
|---|---|---|
| [`nomos`](https://github.com/supereric918/nomos) | ~9 KB agent-native operating protocol: 8 red lines, CTO stop gate & self-built user profile | `MIT` |
| [`amber`](https://github.com/supereric918/amber) | Multi-agent shared memory & registry MCP server (PostgreSQL 17 + pgvector) with DB-enforced tamper resistance | `AGPL-3.0 + Commercial` |
| **[`mcp-http-gateway`](https://github.com/supereric918/mcp-http-gateway)** | Zero-dependency `stdio` → Streamable HTTP MCP gateway with **lazy wake + idle sleep to 0 MB child RAM** *(this repo)* | `MIT` |
| [`html-deck-to-pdf`](https://github.com/supereric918/html-deck-to-pdf) | Exact 16:9 HTML slide decks to offline PDFs with Poppler layout lint & font subsetting | `MIT` |
| [`visual-qa`](https://github.com/supereric918/visual-qa) | 4-viewport visual QA contact sheet & 9 deterministic DOM/optical checks in ~2.5s warm | `MIT` |

### Coming Next

- **`bbridge`** — Human-in-the-loop safe browser MCP for real signed-in workflows
- **`camera-tuner`** — Lightweight macOS menu-bar UVC camera color & natural-skin tuner
- **`quota-widget`** — Native macOS widget tracking remaining AI subscription quotas

**[Follow SuperEric · 赛博大表哥 (@supereric918)](https://github.com/supereric918)** on GitHub to catch the next drop.

---

## Contributing & License

If `mcp-http-gateway` freed up gigabytes of idle MCP RAM or got a sandboxed desktop client talking to your favorite `stdio` tool, **leave a ⭐ Star** so other builders can find clean, zero-dependency MCP infrastructure.

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) (inbound = outbound MIT) and [SECURITY.md](SECURITY.md).

<div align="center">

Built by **SuperEric · 赛博大表哥** ([supereric918](https://github.com/supereric918) · `supereric918@gmail.com`) · MIT License

</div>
