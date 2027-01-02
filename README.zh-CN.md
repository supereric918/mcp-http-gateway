<div align="center">

[English](README.md) &nbsp;|&nbsp; **简体中文**

# `mcp-http-gateway` · MCP 中枢

**好用的 MCP，不该反复配置、更不该成为压垮你电脑内存的罪魁。**

*零第三方依赖（0 npm 包）· 单飞握手共享单一子进程 · 23 ms 中位冷唤醒 · 空闲自动整树回收至 0 MB 内存 · 本地防 DNS Rebinding / CSRF / 恒定时间 Bearer 三道安全防线。*

[![Node.js >=20](https://img.shields.io/badge/node-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-0ea5e9)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-f59e0b)](LICENSE)
[![CI](https://github.com/supereric918/mcp-http-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/supereric918/mcp-http-gateway/actions/workflows/ci.yml)

<br>

<img src="assets/hero-zh.jpg" alt="MCP 中枢 · mcp-http-gateway — 好用的 MCP，不该成为压垮电脑内存的罪魁" width="900">

<br><br>

<img src="assets/demo-zh.gif" alt="MCP 中枢动态演示：多客户端共享连接池、23ms 冷唤醒与闲时 0 MB 自动休眠" width="900">

</div>

---

## 为什么做这个工具

现在很多重度 AI 用户都会在同一台电脑上同时装几个客户端（Claude Desktop、Claude Code、Cursor、VS Code、OpenCode、Antigravity），但绝大多数本地 MCP 服务默认只走 `stdio` 一次性进程。跑久了就会发现一个通用常识：**把本地 `stdio` MCP 收拢成单一共享 HTTP 入口——一次配置、全端复用、用时唤醒、闲时休眠，是最省心也最省资源的本地跑法。**

不包这层网关时，同时用多个 AI 客户端接本地 MCP 服务会撞上两个死结：

1. **沙箱客户端拉不起 `stdio`，没进沙箱的客户端又会拉起一堆重复进程。** 受限桌面端运行外部 `stdio` 脚本直接报 `exit 127/126`；同时内存账非常惊人：**4 个 AI 客户端 × 5 个本地 `stdio` MCP = 20 套常驻 Node/Python 子进程树，挂在后台白吃 2–4 GB 内存。** 过 `mcp-http-gateway` 后，全端共用 **1 个按需唤醒子进程**，`23 ms` 冷唤醒、闲时彻底释放至 **0 MB**。
2. **为了包一层本地 `127.0.0.1` 转发去拖几十个 npm 依赖，太重了。**

`mcp-http-gateway` 用纯粹的 Node.js ESM（仅调用 `node:*` 内置模块）干净利落打通这两个卡点：

- **多端共享单一子进程**：所有客户端统一连向 `http://127.0.0.1:<port>/mcp`。单飞握手缓存让只允许一次 `initialize` 的脆弱 `stdio` 服务稳如磐石。
- **冷启动懒拉起 + 空闲自动休眠**：没请求时子进程压根不存在（0 MB 占用）；本地 mock stdio 服务实测冷唤醒中位 **23 ms**（热调用 **0.3 ms**）。空闲满 `--idle-sec` 秒后按整个进程组彻底回收（`SIGTERM` → 宽限期 → `SIGKILL`），下次请求进来按需自动唤醒。
- **出厂即带本地安全防线**：默认锁死 `127.0.0.1`，内置防 DNS Rebinding 的 `Host` 校验、防跨站 CSRF 的 `Origin` 拦截（拒绝畸形 `Origin` 并仅回显规范化结果）、子进程启动日志脱敏、按 UTF-8 真实字节计数的包体上限，以及可选的 SHA-256 + `crypto.timingSafeEqual` Bearer 令牌鉴权。

---

## 架构总览

```text
  Claude Desktop ─┐
  OpenCode       ─┼─▶  http://127.0.0.1:3427/mcp  (Streamable HTTP: JSON / SSE)
  Cursor         ─┤       │
  Antigravity    ─┘       ├─ 1. Host 头严格校验       (防 DNS Rebinding -> 403)
                          ├─ 2. Origin 头严格校验     (防跨站 CSRF      -> 403)
                          ├─ 3. Bearer 令牌恒定时间验 (防时序攻击       -> 401)
                          ├─ 4. /health 与 /healthz   (子进程状态与休眠倒计时)
                          ▼
                   单飞子进程管理器
                     • RPC ID 重写复用 (gw-1, gw-2, ...)
                     • initialize 缓存回放与协议版本向下协商
                     • 独立 POSIX 进程组整树回收（零孤儿进程）
                          │
                          ▼ stdin / stdout (NDJSON JSON-RPC 2.0)
                   [ stdio MCP 服务 ]  ── 空闲超时 ──▶ sleeping (0 MB 内存)
```

### 子进程生命周期

```mermaid
stateDiagram-v2
    [*] --> sleeping: 网关启动 (子进程 0 MB)
    sleeping --> starting: 首个 RPC / initialize 到达
    starting --> running: 握手成功 + 已代发 notifications/initialized
    starting --> sleeping: 握手失败或超时
    running --> running: 并发复用 + 重置空闲计时
    running --> stopping: 空闲超时 / SIGINT / SIGTERM
    stopping --> sleeping: 进程组彻底退出 (零孤儿残留)
```

---

## 30 秒快速上手

> **不会敲命令行？直接把下面这句话发给你的 Claude Code / Cursor / Antigravity / OpenCode：**  
> `请阅读 https://github.com/supereric918/mcp-http-gateway，把我常用的本地 stdio MCP 包成共享 HTTP 端口并开启空闲休眠，然后验证 /health 正常返回。`

> **装完立刻试这 1 句话（直观感受 0 MB 休眠与秒醒）：**  
> 让 AI 执行完后问它：`把我现在打开的 Claude Code 和 Cursor 都切到这个本地网关地址，然后查一次 /health 给我看子进程状态和空闲回收倒计时` —— 多端共用 1 个地址，不用时子进程彻底退出释放内存。

环境要求：**Node.js >= 20.0.0**。进程树回收目前支持 **macOS/Linux**（POSIX 进程组）；Windows 进程树清理暂未实现，欢迎 PR。零第三方依赖，直接通过 GitHub 或源码运行即可。

> **安装说明**：可直接通过 GitHub 一行命令 `npx -y github:supereric918/mcp-http-gateway` 运行；后续计划发布至 npm 作用域包 `@supereric918/mcp-http-gateway`（无作用域的 `mcp-http-gateway` 已被 npmjs 占用）。

```bash
# 把官方 MCP Memory 服务包在 3427 端口（默认空闲 15 分钟自动休眠）
npx -y github:supereric918/mcp-http-gateway --port 3427 --name memory -- npx -y @modelcontextprotocol/server-memory
```

查看休眠状态下的健康端点：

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

发一条真实 JSON-RPC 请求触发懒唤醒：

```bash
curl -s http://127.0.0.1:3427/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

更多常用场景：

```bash
# 文件系统 MCP 服务：空闲 5 分钟即刻休眠
npx -y github:supereric918/mcp-http-gateway --port 3428 --name fs --idle-sec 300 -- \
  npx -y @modelcontextprotocol/server-filesystem /path/to/workspace

# 开启 Bearer 鉴权（推荐通过环境变量传密钥，避免暴露在进程命令行列表里）
MCP_GATEWAY_TOKEN="$(openssl rand -hex 24)" \
npx -y github:supereric918/mcp-http-gateway --port 3429 --name everything -- \
  npx -y @modelcontextprotocol/server-everything
```

源码直跑：

```bash
git clone https://github.com/supereric918/mcp-http-gateway.git
cd mcp-http-gateway
node bin/mcp-http-gateway.mjs --port 3427 --name memory -- npx -y @modelcontextprotocol/server-memory
```

---

## 核心特性

- **绝对零运行时依赖**：只用 Node.js 内置模块（`node:http`、`node:child_process`、`node:crypto`、`node:fs`、`node:path`）。
- **单飞 `initialize` 缓存回放**：多个客户端冷启动并发撞进来只会拉起一个子进程；后续客户端直接拿到缓存结果，避免触发部分 `stdio` 服务重复初始化报错。
- **协议版本向下协商**：即使新版本客户端先连进来（如 `2026-07-28`），后来的旧版 SDK 客户端（如 `2025-03-26`、`2024-11-05`）也会自动拿到其兼容的 `protocolVersion`。
- **非 `initialize` 唤醒自动回退**：由 `tools/list` 等普通请求触发冷启动时，优先取 `MCP-Protocol-Version` 请求头（默认 `2025-03-26`），被拒后自动回退一次 `2024-11-05`。
- **并发请求 ID 隔离**：发往子进程的 RPC ID 自动重写为 `gw-1`、`gw-2`...，回包精准还原调用方原始 ID，多个客户端同时发 `id: 1` 依然互不串线。
- **Streamable HTTP 无状态子集（stateless subset）**：支持 `POST /mcp`（兼容 `/`）、JSON-RPC 批量数组、通知返回 `202 Accepted`、`DELETE /mcp`、`GET /mcp` 返回 `405`，以及按 `Accept: text/event-stream` 输出 SSE。
- **进程组级零孤儿回收**：POSIX 下以独立进程组拉起子进程，休眠或退出时整树发送 `SIGTERM`，超时补发 `SIGKILL`，杜绝 `npx` 留下孙子进程残留。
- **透明观测**：`/health` 与 `/healthz` 返回网关运行时长、子进程状态（`sleeping` / `starting` / `running` / `stopping`）、PID、重启次数、空闲倒计时与当前活跃请求数。

---

## 主流客户端接入示例

以下假设网关监听在 `http://127.0.0.1:3427/mcp`。

### Claude Code（命令行）

```bash
# 当前项目 / 本地作用域
claude mcp add --transport http memory http://127.0.0.1:3427/mcp

# 全局用户作用域并附带 Bearer 鉴权头
claude mcp add --transport http --scope user memory http://127.0.0.1:3427/mcp \
  --header "Authorization: Bearer <token>"
```

### VS Code（`.vscode/mcp.json`）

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

### Cursor（`~/.cursor/mcp.json`）

```json
{
  "mcpServers": {
    "memory": {
      "url": "http://127.0.0.1:3427/mcp"
    }
  }
}
```

> **差异说明**：VS Code 顶层字段为 `"servers"` 且需写 `"type": "http"`；Cursor 顶层字段为 `"mcpServers"` + `"url"`。开启鉴权时两者均可在对象中添加 `"headers": { "Authorization": "Bearer <token>" }`。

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

Claude Desktop 本地配置文件原生只拉起 `stdio` 服务；配合 `mcp-remote` 即可复用同一个带空闲休眠与鉴权的网关端点：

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

> **提示**：开启 `--token` / `MCP_GATEWAY_TOKEN` 后，请在客户端请求头配置中添加 `Authorization: Bearer <token>`（使用 `mcp-remote` 时可配 `--header`）。

---

## CLI 参数与环境变量

| 参数 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--port <port>` | `MCP_GATEWAY_PORT` | *(必填)* | 监听端口（传 `0` 自动分配临时空闲端口） |
| `--host <addr>` | `MCP_GATEWAY_HOST` | `127.0.0.1` | 绑定网卡地址（拒绝空值/纯空白）；非回环地址会在 stderr 打安全告警 |
| `--name <name>` | `MCP_GATEWAY_NAME` | `stdio-<port>` | 日志前缀与 `/health` 中的服务名 |
| `--idle-sec <sec>` | `MCP_GATEWAY_IDLE_SEC` / `MCP_IDLE_SEC` | `900` | 空闲多少秒后休眠回收子进程（传 `0` 常驻） |
| `--token <secret>` | `MCP_GATEWAY_TOKEN` | *(关闭)* | 在 `/mcp` 启用 `Authorization: Bearer <secret>` 鉴权 |
| `--allow-origin <origin>` | `MCP_GATEWAY_ALLOW_ORIGIN` | *(仅限本地)* | 额外放行的浏览器 `Origin`（可重复或逗号分隔） |
| `--allow-host <host>` | `MCP_GATEWAY_ALLOW_HOST` | *(仅回环+绑定值)* | 额外放行的 `Host` 头（可重复或逗号分隔） |
| `--init-timeout-ms <ms>` | — | `20000` | `initialize` 握手超时时间（毫秒） |
| `--rpc-timeout-ms <ms>` | — | `120000` | 普通 RPC 超时时间（毫秒） |
| `--tool-timeout-ms <ms>` | — | `300000` | `tools/call` 工具调用超时时间（毫秒） |
| `--max-body-bytes <bytes>` | — | `8388608` | HTTP POST 最大请求体字节数（严格按 UTF-8 字节计数，默认 8 MiB） |
| `-h, --help` | — | — | 打印帮助信息并退出 |
| `-v, --version` | — | — | 打印版本号并退出 |

---

## HTTP 端点

| 方法 | 路径 | 鉴权 | 行为 |
| --- | --- | --- | --- |
| `POST` | `/mcp`、`/` | 可选 Bearer | 转发 JSON-RPC 消息或批量数组；返回 JSON、SSE 或 `202` |
| `GET` | `/mcp`、`/` | 可选 Bearer | `405 Method Not Allowed`（无状态网关，不主动推送） |
| `DELETE` | `/mcp`、`/` | 可选 Bearer | `200 OK`（确认会话终止） |
| `OPTIONS` | 任意路径 | 跳过（预检） | 已放行 `Origin` 返回 `204 No Content` |
| `GET` | `/health`、`/healthz` | 无（受 Host/Origin 防护） | 返回运行时长、子进程状态、PID、空闲倒计时与活跃请求数 |

---

## 安全模型

本地 MCP 网关直接连接文件、浏览器、数据库等高权限工具。`mcp-http-gateway` 默认关紧大门，杜绝危险的 `Access-Control-Allow-Origin: *`：

1. **默认绑定 `127.0.0.1`**：拒绝空白 `--host` 参数；想要暴露到 `0.0.0.0` 或局域网地址必须显式传 `--host`，启动时会打印醒目的安全告警。
2. **防 DNS Rebinding**：所有请求强制校验 `Host` 头，默认只放行 `localhost`、`127.0.0.1`、`[::1]`（外加显式非通配绑定地址和 `--allow-host`）。诸如 `127.0.0.1.evil.com`、`localhost@evil.com` 的畸形头一律返回 `403`。
3. **防跨站 CSRF**：携带非本地 `Origin`（含 `null`、`file://`，或携带用户名密码、查询参数、锚点、非根路径的畸形头）的请求一律返回 `403`，除非通过 `--allow-origin` 显式放行。放行时仅回显规范化后的 `parsed.origin` 并附带 `Vary: Origin`。
4. **恒定时间 Bearer 鉴权**：启用 `MCP_GATEWAY_TOKEN` 后，先对传入令牌和预期令牌各做一次 SHA-256，再用 `crypto.timingSafeEqual` 比对，同步堵住内容与长度两类时序侧信道。日常使用建议优先传环境变量 `MCP_GATEWAY_TOKEN`，避免密钥出现在系统进程列表里。
5. **真实字节限流与响应头卫生**：包体上限按 UTF-8 实际字节计算（超限返回 `413`），所有响应附带 `X-Content-Type-Options: nosniff`。
6. **令牌隔离与启动日志脱敏**：子进程所需的业务环境变量直接透传，同时在 `spawn` 前显式剔除 `MCP_GATEWAY_TOKEN`，防止网关令牌泄漏进子进程；启动子进程日志仅打印可执行文件名与参数个数（例如 `spawning child: node (3 args)`），绝不把参数里的密钥写进 stderr。

---

## 编程式调用

先直接从 GitHub 安装：

```bash
npm install github:supereric918/mcp-http-gateway
```

> **提示**：后续计划发布至 npm 作用域包 `@supereric918/mcp-http-gateway`（无作用域的 `mcp-http-gateway` 已被 npmjs 占用）。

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

// 优雅退出并清理整个子进程组
await gateway.close();
```

---

## 与常见 MCP 接法的对比

| 维度 | 各客户端分别配 `stdio` | 常规重依赖 MCP 代理 | **`mcp-http-gateway`** |
|---|---|---|---|
| **多端共享与配置** | 每个 AI 客户端重复配置、各自拉进程 | 常驻运行，未做空闲回收 | **一次启动，全端共享同一 `http://127.0.0.1:<port>/mcp` 入口** |
| **受限桌面端 / 沙箱** | 直接报 `exit 127/126` 连不上 | 需额外部署依赖栈 | **直接通过标准 Streamable HTTP 接入** |
| **空闲内存占用** | 多套常驻子进程树长期占内存 | 子进程常驻不释放 | **空闲满 `--idle-sec` 自动整树回收至 0 MB，来请求 23 ms 中位冷唤醒** |
| **第三方依赖与安全** | 无 HTTP 安全问题但无法共享 | 引入几十个 npm 包 | **0 第三方依赖；内置 `Host` / `Origin` 防护与恒定时间 Bearer 鉴权** |

---

## 常见问题（FAQ）

**如何让 Claude Desktop、Cursor、Claude Code、OpenCode 和 Antigravity 共用同一个本地 `stdio` MCP？**  
用 `mcp-http-gateway` 把该 `stdio` 命令包成一个本地 HTTP 端口（如 `http://127.0.0.1:3427/mcp`），再在各客户端配置同一个 URL 即可；单飞握手缓存会安全复用唯一子进程。

**为什么部分桌面 AI 客户端连本地 `stdio` MCP 会报 `exit 127` / `exit 126`？**  
受限沙箱环境无法直接继承你的 shell `PATH` 或拉起外部子进程。改成通过本网关暴露的本地 Streamable HTTP 端口连接即可绕开沙箱进程限制。

**空闲自动休眠会把只允许一次 `initialize` 握手的 MCP 服务搞挂吗？**  
不会。空闲超时后会按整个进程组彻底退出，下次有请求进来时网关会透明重启子进程并由单飞握手逻辑自动重新完成初始化。

**在本地 `127.0.0.1` 开 HTTP 端口会不会被网页 CSRF 或 DNS Rebinding 攻击？**  
内置了三道默认防线：强制监听 `127.0.0.1`、严格校验 `Host` 头防 DNS Rebinding（异常返回 `403`）、严格拦截跨站 `Origin`（返回 `403`），并支持开启恒定时间比对的 Bearer Token 鉴权。

---

## 赛博大表哥（supereric918）开源系列

### Wave 1 — 已发布

| 仓库 | 中文名与定位 | 协议 |
|---|---|---|
| [`nomos`](https://github.com/supereric918/nomos/blob/main/README.zh-CN.md) | **约法** · 给 Agent 的 ~9 KB 运行协议：8 条红线、CTO 叫停门与自动建档 | `MIT` |
| [`amber`](https://github.com/supereric918/amber/blob/main/README.zh-CN.md) | **琥珀** · 多 Agent 共享记忆与资产中枢（PostgreSQL 17 + pgvector），数据库层防篡改 | `AGPL-3.0 + Commercial` |
| **[`mcp-http-gateway`](https://github.com/supereric918/mcp-http-gateway/blob/main/README.zh-CN.md)** | **MCP 中枢** · 零依赖 `stdio` → Streamable HTTP 共享网关，按需唤醒、闲时 0 MB 休眠 *（当前项目）* | `MIT` |
| [`html-deck-to-pdf`](https://github.com/supereric918/html-deck-to-pdf/blob/main/README.zh-CN.md) | **一稿过** · AI 写 HTML 演示稿导出 16:9 满版离线 PDF + 版式体检 + 字体裁剪 | `MIT` |
| [`visual-qa`](https://github.com/supereric918/visual-qa/blob/main/README.zh-CN.md) | **眼见为实** · ~2.5 秒出 4 视口拼图 + 9 项 DOM/光学验收，防 AI 盲交 | `MIT` |

### 下一站预告（Coming Next）

- **`bbridge`** — 复用真实登录态、带人工审批闸的安全浏览器 MCP
- **`camera-tuner`** — 姐妹友好的 macOS 外接 USB 摄像头调色与自然气色预设小工具
- **`quota-widget`** — 原生 macOS AI 订阅剩余额度小组件

**[关注赛博大表哥（@supereric918）](https://github.com/supereric918)**（全网同名），第一时间拿到下一弹更新通知。

---

## 参与贡献与协议

如果 `mcp-http-gateway` 帮你省下了好几个 G 的常驻僵尸进程内存，或者终于打通了被沙箱拦死的桌面端 MCP 工具，欢迎顺手点颗 **⭐ Star**，让更多开发者用上干净零依赖的本地 MCP 基建。

欢迎提交 Issue 与 PR，详见 [CONTRIBUTING.md](CONTRIBUTING.md)（贡献采用入站即出站 Inbound = Outbound MIT 协议）与 [SECURITY.md](SECURITY.md)。

<div align="center">

作者：**赛博大表哥 · SuperEric**（[supereric918](https://github.com/supereric918) · `supereric918@gmail.com`）· MIT 协议

</div>
