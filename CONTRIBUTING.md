# Contributing to mcp-http-gateway

Thank you for helping keep `mcp-http-gateway` small, fast, and rock solid.

## Core Principles

1. **Zero runtime dependencies.** Use only built-in Node.js modules (`node:*`).
2. **Secure by default.** Never weaken loopback binding, `Host` validation, `Origin` validation, or constant-time auth without explicit opt-in flags.
3. **Node 20+ compatibility.** Avoid APIs introduced only after Node 20.0.0.
4. **Clean process teardown.** Any lifecycle change must be verified with zero orphan child processes.

## Local Development

```bash
git clone https://github.com/supereric918/mcp-http-gateway.git
cd mcp-http-gateway
npm test
```

## Pull Request Checklist

- Changes stay focused and modular across `src/`.
- New behavior or bug fixes include coverage in `tests/` using `node:test` and `node:assert/strict`.
- `npm test` exits with code `0` and leaves no stray child processes.
- `README.md` and `README.zh-CN.md` remain updated when CLI flags, HTTP endpoints, or security behavior change.
- Documentation contains zero private paths, tokens, or personal environment details.

## License of Contributions

By submitting a pull request, patch, or other contribution to this repository, you agree that your contribution is licensed under the same [MIT License](LICENSE) that covers the project (inbound = outbound).
You represent that you have the right to submit the contribution under these terms and that it contains no secrets or third-party proprietary material.
No separate Contributor License Agreement (CLA) is required.
