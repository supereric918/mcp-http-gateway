/**
 * Managed stdio MCP child process with lazy boot, single-flight initialization
 * replay, downward protocol negotiation, request ID multiplexing, idle sleep,
 * and process-group teardown.
 */

import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import {
  DEFAULT_PROTOCOL_VERSION,
  FALLBACK_PROTOCOL_VERSION,
  hasRpcId,
  makeFallbackInitParams,
  negotiateReplayProtocol,
} from './protocol.mjs';

const DEFAULT_INIT_TIMEOUT_MS = 20000;
const DEFAULT_RPC_TIMEOUT_MS = 120000;
const DEFAULT_TOOL_TIMEOUT_MS = 300000;
const DEFAULT_NOTIFY_TIMEOUT_MS = 30000;
const DEFAULT_KILL_GRACE_MS = 2000;
export const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;

function signalProcessGroup(proc, sig) {
  if (process.platform !== 'win32' && proc.pid) {
    try {
      process.kill(-proc.pid, sig);
      return;
    } catch (err) {
      if (err?.code === 'ESRCH') return;
    }
  }
  try {
    proc.child.kill(sig);
  } catch {
    // Process already exited.
  }
}

export function createChildManager({
  name,
  command,
  idleSec = 900,
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  maxStdoutBufferBytes = MAX_STDOUT_BUFFER_BYTES,
  gatewayVersion = '1.0.0',
  log = (...args) => console.error(`[mcp-http:${name}]`, ...args),
  stderrWriter = (chunk) => process.stderr.write(`[${name}:child] ${chunk}`),
}) {
  const idleMs = Math.round(idleSec * 1000);

  let active = null;
  let stoppingPromise = null;
  let bootPromise = null;
  let restarts = 0;
  let shuttingDown = false;
  let lastActiveAt = 0;
  let idleTimer = null;
  let idleTimerStartedAt = null;
  let reqSeq = 0;
  let lastInitParams = null;
  let lastInitResult = null;
  let swallowInitializedCount = 0;

  function touchActivity() {
    lastActiveAt = Date.now();
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    idleTimerStartedAt = null;
  }

  function scheduleIdleTimer(proc) {
    clearIdleTimer();
    if (idleMs <= 0 || shuttingDown) return;
    if (!proc || active !== proc || proc.stopping || !proc.initialized) return;
    if (bootPromise || proc.pending.size > 0) return;

    idleTimerStartedAt = Date.now();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      idleTimerStartedAt = null;
      if (shuttingDown || active !== proc || proc.stopping || bootPromise || proc.pending.size > 0) {
        return;
      }
      log(`idle for ${idleSec}s; sleeping child pid=${proc.pid}`);
      stopProc(proc, { idle: true });
    }, idleMs);
    idleTimer.unref();
  }

  function rejectAllPending(proc, message) {
    for (const [id, entry] of proc.pending) {
      clearTimeout(entry.timer);
      proc.pending.delete(id);
      entry.reject(new Error(message));
    }
  }

  function stopProc(proc, { idle = false } = {}) {
    if (!proc) return Promise.resolve();
    if (proc.stopping) return proc.exitPromise;

    proc.stopping = true;
    if (idle) proc.idleStopping = true;
    if (active === proc) {
      active = null;
      clearIdleTimer();
    }
    rejectAllPending(proc, idle ? 'Child process put to sleep due to inactivity' : 'Child process is stopping');

    try {
      proc.child.stdin?.end();
    } catch {
      // Stdin may already be destroyed.
    }
    signalProcessGroup(proc, 'SIGTERM');

    proc.killTimer = setTimeout(() => {
      proc.killTimer = null;
      log(`child pid=${proc.pid} did not exit within ${killGraceMs}ms; sending SIGKILL`);
      signalProcessGroup(proc, 'SIGKILL');
    }, killGraceMs);
    proc.killTimer.unref();

    const prev = stoppingPromise;
    const current = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() => proc.exitPromise);
    stoppingPromise = current;
    current.finally(() => {
      if (stoppingPromise === current) stoppingPromise = null;
    });
    return proc.exitPromise;
  }

  function spawnChild() {
    log(`spawning child: ${basename(String(command[0]))} (${Math.max(0, command.length - 1)} args)`);
    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const childEnv = { ...process.env };
    delete childEnv.MCP_GATEWAY_TOKEN;

    const child = spawn(command[0], command.slice(1), {
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    const proc = {
      child,
      pid: child.pid ?? null,
      startedAt: Date.now(),
      pending: new Map(),
      buf: '',
      bufBytes: 0,
      initialized: false,
      stopping: false,
      idleStopping: false,
      exitPromise,
      killTimer: null,
    };

    let exited = false;
    function finishExit(reason, unexpectedError = false) {
      if (exited) return;
      exited = true;

      if (proc.killTimer) {
        clearTimeout(proc.killTimer);
        proc.killTimer = null;
      }
      if (active === proc) {
        active = null;
        clearIdleTimer();
      }

      const shouldCountRestart = !proc.idleStopping && !shuttingDown && (unexpectedError || !proc.stopping);
      proc.stopping = true;
      swallowInitializedCount = 0;
      if (shouldCountRestart) {
        restarts += 1;
      }
      rejectAllPending(proc, reason);
      resolveExit();
    }

    child.on('error', (err) => {
      log(`child error: ${err.message}`);
      finishExit(`Child process error (${err.message})`, true);
    });

    child.stdin.on('error', (err) => {
      log(`stdin error (${err.code || err.message})`);
      if (!proc.stopping) stopProc(proc, { idle: false });
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (proc.stopping) return;
      proc.buf += chunk;
      proc.bufBytes += Buffer.byteLength(chunk, 'utf8');
      if (proc.bufBytes > maxStdoutBufferBytes) {
        const msg = `Child stdout buffer exceeded ${maxStdoutBufferBytes} bytes`;
        proc.buf = '';
        proc.bufBytes = 0;
        log(msg);
        rejectAllPending(proc, msg);
        stopProc(proc, { idle: false });
        return;
      }

      let drained = false;
      let idx;
      while ((idx = proc.buf.indexOf('\n')) >= 0) {
        drained = true;
        const line = proc.buf.slice(0, idx).trim();
        proc.buf = proc.buf.slice(idx + 1);
        if (!line) continue;

        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          log('ignoring non-JSON stdout line:', line.slice(0, 120));
          continue;
        }

        const key = hasRpcId(msg) ? String(msg.id) : null;
        if (key !== null && proc.pending.has(key)) {
          const entry = proc.pending.get(key);
          proc.pending.delete(key);
          clearTimeout(entry.timer);
          touchActivity();
          scheduleIdleTimer(proc);
          entry.resolve(entry.restoreOrigId ? { ...msg, id: entry.origId } : msg);
        } else if (key === null) {
          log('child notification:', msg.method || JSON.stringify(msg).slice(0, 120));
        }
      }
      if (drained) {
        proc.bufBytes = proc.buf ? Buffer.byteLength(proc.buf, 'utf8') : 0;
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => stderrWriter(chunk));

    child.on('exit', (code, sig) => {
      if (proc.idleStopping) {
        log(`child slept pid=${proc.pid} code=${code} sig=${sig}`);
      } else if (shuttingDown) {
        log(`child exited during shutdown pid=${proc.pid} code=${code} sig=${sig}`);
      } else {
        log(`child exited pid=${proc.pid} code=${code} sig=${sig} (will lazy-restart on next request)`);
      }
      finishExit(`Child process exited (code=${code} sig=${sig})`);
    });

    return proc;
  }

  /**
   * Synchronously registers the RPC in `proc.pending` and writes to stdin,
   * eliminating the microtask race where the idle timer could kill the child
   * right before a queued write lands.
   */
  function writeRpc(proc, msg, { timeoutMs = rpcTimeoutMs, restoreOrigId = true } = {}) {
    if (!proc || proc.stopping || !proc.child.stdin || proc.child.stdin.destroyed || !proc.child.stdin.writable) {
      return Promise.reject(new Error('Child process is unavailable'));
    }

    touchActivity();
    clearIdleTimer();

    if (!hasRpcId(msg)) {
      const line = `${JSON.stringify(msg)}\n`;
      return new Promise((resolve, reject) => {
        try {
          proc.child.stdin.write(line, (err) => {
            scheduleIdleTimer(proc);
            if (err) reject(err);
            else resolve(null);
          });
        } catch (err) {
          scheduleIdleTimer(proc);
          reject(err);
        }
      });
    }

    const gwId = `gw-${++reqSeq}`;
    const wireLine = `${JSON.stringify({ ...msg, id: gwId })}\n`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!proc.pending.has(gwId)) return;
        proc.pending.delete(gwId);
        scheduleIdleTimer(proc);
        reject(new Error(`Upstream did not respond within ${timeoutMs}ms`));
      }, timeoutMs);

      proc.pending.set(gwId, {
        origId: msg.id,
        restoreOrigId,
        resolve,
        reject,
        timer,
      });

      try {
        proc.child.stdin.write(wireLine, (err) => {
          if (!err) return;
          const entry = proc.pending.get(gwId);
          if (!entry) return;
          proc.pending.delete(gwId);
          clearTimeout(entry.timer);
          scheduleIdleTimer(proc);
          entry.reject(err);
        });
      } catch (err) {
        const entry = proc.pending.get(gwId);
        if (entry) {
          proc.pending.delete(gwId);
          clearTimeout(entry.timer);
        }
        scheduleIdleTimer(proc);
        reject(err);
      }
    });
  }

  async function waitForStopClear() {
    while (stoppingPromise) {
      await stoppingPromise.catch(() => {});
    }
    if (shuttingDown) {
      throw new Error('Gateway is shutting down');
    }
  }

  function launchSingleFlight(clientInitMsg, protocolHeader) {
    const promise = (async () => {
      // Client woke the gateway with `initialize`: forward it as the sole handshake.
      if (clientInitMsg) {
        await waitForStopClear();
        const proc = spawnChild();
        active = proc;
        let resp;
        try {
          resp = await writeRpc(proc, clientInitMsg, {
            timeoutMs: initTimeoutMs,
            restoreOrigId: true,
          });
        } catch (err) {
          await stopProc(proc, { idle: false });
          throw err;
        }
        if (resp?.error) {
          await stopProc(proc, { idle: false });
          const err = new Error(resp.error.message || 'initialize failed');
          err.rpcResponse = resp;
          throw err;
        }
        lastInitParams = clientInitMsg.params ?? {};
        lastInitResult = resp?.result ?? {};
        try {
          await writeRpc(proc, { jsonrpc: '2.0', method: 'notifications/initialized' }, { timeoutMs: 5000 });
        } catch (err) {
          await stopProc(proc, { idle: false });
          throw err;
        }
        swallowInitializedCount += 1;
        proc.initialized = true;
        return { proc, initResp: resp };
      }

      // Non-initialize request woke the gateway: replay cached params, or negotiate.
      let candidates;
      if (lastInitParams) {
        candidates = [lastInitParams];
      } else {
        const preferred = (protocolHeader || '').trim() || DEFAULT_PROTOCOL_VERSION;
        candidates = preferred === FALLBACK_PROTOCOL_VERSION
          ? [makeFallbackInitParams(FALLBACK_PROTOCOL_VERSION, gatewayVersion)]
          : [
              makeFallbackInitParams(preferred, gatewayVersion),
              makeFallbackInitParams(FALLBACK_PROTOCOL_VERSION, gatewayVersion),
            ];
      }

      let lastErrMsg = 'automatic handshake failed';
      for (let idx = 0; idx < candidates.length; idx += 1) {
        const params = candidates[idx];
        await waitForStopClear();
        const proc = spawnChild();
        active = proc;
        let resp;
        try {
          resp = await writeRpc(
            proc,
            { jsonrpc: '2.0', id: 'init', method: 'initialize', params },
            { timeoutMs: initTimeoutMs, restoreOrigId: false },
          );
        } catch (err) {
          await stopProc(proc, { idle: false });
          throw err;
        }
        if (resp?.error) {
          lastErrMsg = resp.error.message || JSON.stringify(resp.error);
          log(`auto-initialize rejected (protocolVersion=${params.protocolVersion}): ${lastErrMsg}`);
          await stopProc(proc, { idle: false });
          if (idx + 1 < candidates.length) {
            log(`retrying handshake with fallback version ${candidates[idx + 1].protocolVersion}`);
            continue;
          }
          throw new Error(`Automatic handshake failed: ${lastErrMsg}`);
        }
        lastInitParams = params;
        lastInitResult = resp?.result ?? {};
        try {
          await writeRpc(proc, { jsonrpc: '2.0', method: 'notifications/initialized' }, { timeoutMs: 5000 });
        } catch (err) {
          await stopProc(proc, { idle: false });
          throw err;
        }
        proc.initialized = true;
        return { proc, initResp: null };
      }
      throw new Error(`Automatic handshake failed: ${lastErrMsg}`);
    })();

    bootPromise = promise;
    promise.then(
      ({ proc }) => {
        if (bootPromise === promise) bootPromise = null;
        scheduleIdleTimer(proc);
      },
      () => {
        if (bootPromise === promise) bootPromise = null;
      },
    );
    return promise;
  }

  async function handleRpc(msg, { ua = '', protocolHeader = '' } = {}) {
    const method = msg?.method || '';
    const tool = msg?.params?.name ? ` ${msg.params.name}` : '';
    log(`<- ${msg?.id ?? '-'} ${method}${tool} ua="${ua}"`);

    // Notifications never wake a sleeping child. Also swallow duplicate
    // `notifications/initialized` already emitted by the gateway.
    if (!hasRpcId(msg)) {
      if (method === 'notifications/initialized' && swallowInitializedCount > 0) {
        swallowInitializedCount -= 1;
        return null;
      }
      if (!active && !bootPromise) {
        log(`child sleeping; ignoring notification ${method}`);
        return null;
      }
      if (bootPromise) {
        const booted = await bootPromise.catch(() => null);
        if (!booted) return null;
        if (method === 'notifications/initialized' && swallowInitializedCount > 0) {
          swallowInitializedCount -= 1;
          return null;
        }
      }
      const proc = active;
      if (!proc || proc.stopping || !proc.initialized) return null;
      return writeRpc(proc, msg, { timeoutMs: DEFAULT_NOTIFY_TIMEOUT_MS });
    }

    // Handle `initialize` with single-flight protection and replay negotiation.
    if (method === 'initialize') {
      while (bootPromise) {
        await bootPromise.catch(() => null);
      }
      if (active && !active.stopping && active.initialized && lastInitResult !== null) {
        touchActivity();
        scheduleIdleTimer(active);
        swallowInitializedCount += 1;
        const negotiated = negotiateReplayProtocol(
          msg?.params?.protocolVersion,
          lastInitResult?.protocolVersion,
        );
        const replayResult = (lastInitResult && typeof lastInitResult === 'object')
          ? { ...lastInitResult, protocolVersion: negotiated }
          : lastInitResult;
        return { jsonrpc: '2.0', id: msg.id, result: replayResult };
      }
      try {
        const { initResp } = await launchSingleFlight(msg, protocolHeader);
        return initResp;
      } catch (err) {
        if (err?.rpcResponse) return err.rpcResponse;
        throw err;
      }
    }

    // Regular RPC calls: wake lazily if sleeping. Do not auto-retry failed writes
    // beyond a single race against a concurrently exiting child.
    const timeoutMs = method === 'tools/call' ? toolTimeoutMs : rpcTimeoutMs;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ready = active;
      if (ready && !ready.stopping && ready.initialized) {
        return writeRpc(ready, msg, { timeoutMs });
      }
      const { proc } = await (bootPromise || launchSingleFlight(null, protocolHeader));
      if (proc && active === proc && !proc.stopping && proc.initialized) {
        return writeRpc(proc, msg, { timeoutMs });
      }
    }
    throw new Error('Child process unavailable after wake-up; please retry');
  }

  function getStatus() {
    const now = Date.now();
    const proc = active;
    let state = 'sleeping';
    if (proc) {
      if (proc.stopping) state = 'stopping';
      else if (proc.initialized) state = 'running';
      else state = 'starting';
    } else if (bootPromise) {
      state = 'starting';
    } else if (stoppingPromise) {
      state = 'stopping';
    }

    let idleCountdownSec = null;
    if (state === 'running' && idleMs > 0 && idleTimerStartedAt !== null) {
      const remainingMs = Math.max(0, idleTimerStartedAt + idleMs - now);
      idleCountdownSec = Number((remainingMs / 1000).toFixed(1));
    }

    return {
      state,
      pid: proc?.pid ?? null,
      uptimeSec: proc?.startedAt ? Number(((now - proc.startedAt) / 1000).toFixed(2)) : 0,
      restarts,
      pendingRpc: proc?.pending.size ?? 0,
      idleTimeoutSec: idleSec,
      idleCountdownSec,
      lastActiveSecAgo: lastActiveAt ? Number(((now - lastActiveAt) / 1000).toFixed(2)) : null,
    };
  }

  async function shutdown() {
    shuttingDown = true;
    clearIdleTimer();
    const stopChild = active ? stopProc(active, { idle: false }) : (stoppingPromise || Promise.resolve());
    await Promise.allSettled([stopChild]);
  }

  return {
    handleRpc,
    getStatus,
    shutdown,
  };
}
