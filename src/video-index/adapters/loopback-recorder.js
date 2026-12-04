/**
 * loopback-recorder.js — 启动 scripts/loopback-recorder.py（可选依赖）。
 */

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { spawnBounded, killProcessTree } from '../bounded-stdio.js';
import { spawn } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LOOPBACK_SCRIPT = join(HERE, '..', '..', '..', 'scripts', 'loopback-recorder.py');

export function createLoopbackRecorderAdapter({
  pythonPath = process.env.DSH_LOOPBACK_PYTHON || 'python',
  scriptPath = process.env.DSH_LOOPBACK_RUNNER || DEFAULT_LOOPBACK_SCRIPT,
  checkProcess = null,
  env = process.env,
  deviceId = null,
  channel = 'system_mix',
} = {}) {
  const channelArgs = channel === 'mic_input' ? ['--mic-input'] : [];
  let availability = null;
  let child = null;
  let segments = [];
  let listeners = [];
  let status = 'idle';
  let flushed = false;
  let lastError = null;
  let failureReason = null;
  let stderrTail = '';
  let exitCode = null;
  let endpoint = null;
  let backend = null;

  async function check() {
    if (availability) return availability;
    const invoke = checkProcess || ((file, args) => spawnBounded(file, args, {
      timeoutMs: 15_000,
      env,
    }));
    try {
      const r = await invoke(pythonPath, [scriptPath, '--check', ...channelArgs]);
      const line = String(r.stdout || '').trim().split('\n').pop() || '{}';
      let info;
      try { info = JSON.parse(line); } catch { info = {}; }
      if (r.code !== 0 || info.ok === false) {
        availability = {
          ok: false,
          reason: 'unavailable',
          detail: info.detail || `loopback check exit ${r.code}`,
        };
      } else {
        availability = { ok: true, ...info };
      }
    } catch (e) {
      availability = { ok: false, reason: 'unavailable', detail: e.message };
    }
    return availability;
  }

  function onSegment(fn) {
    listeners.push(fn);
    return () => { listeners = listeners.filter((x) => x !== fn); };
  }

  async function start({ outDir, durationSec = null, continuous = true, signal } = {}) {
    const avail = await check();
    if (signal?.aborted) return { ok: false, reason: 'cancelled' };
    if (!avail.ok) {
      return { ok: false, reason: 'unavailable', detail: avail.detail };
    }
    if (child) return { ok: true, already: true };
    mkdirSync(outDir, { recursive: true });
    segments = [];
    status = 'recording';
    flushed = false;
    lastError = null;
    failureReason = null;
    stderrTail = '';
    exitCode = null;
    endpoint = null;
    backend = null;
    const args = [scriptPath, '--out', outDir, ...channelArgs];
    if (deviceId != null) args.push('--device', String(deviceId));
    if (continuous) args.push('--continuous');
    if (durationSec != null) args.push('--duration', String(durationSec));
    child = spawn(pythonPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });
    let buf = '';
    child.stdin.on('error', () => {});
    child.stderr.on('data', (data) => { stderrTail = (stderrTail + String(data)).slice(-4000); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.length > 512_000) buf = buf.slice(-256_000);
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'start' && ev.channel === channel) {
            endpoint = ev.deviceId || null;
            backend = ev.backend || null;
          }
          if (ev.type === 'stop') flushed = ev.flushed === true;
          if (ev.type === 'error' && ev.recoverable !== true) failureReason = ev.reason || null;
          if (ev.type === 'error') lastError = `${ev.reason || 'error'}: ${ev.detail || ''}`.slice(0, 1000);
          if (ev.type === 'segment') {
            segments.push(ev);
            for (const fn of listeners) {
              try { fn(ev); } catch { /* ignore */ }
            }
          }
        } catch { /* ignore bad line */ }
      }
    });
    child.on('error', (error) => { lastError = error.message; });
    child.on('close', (code) => {
      exitCode = code;
      status = 'stopped';
      child = null;
    });
    return { ok: true, pid: child.pid };
  }

  async function stop({ gracefulMs = 5_000 } = {}) {
    if (!child?.pid) {
      status = 'stopped';
      return { ok: exitCode === 0, segments: [...segments], flushed, error: lastError || stderrTail, exitCode, endpoint, backend, failureReason };
    }
    const pid = child.pid;
    try { child.stdin.end('stop\n'); } catch { /* forced-stop timer remains */ }
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        killProcessTree(pid);
        resolve();
      }, gracefulMs);
      child.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
    status = 'stopped';
    child = null;
    return { ok: exitCode === 0, segments: [...segments], flushed, error: lastError || stderrTail, exitCode, endpoint, backend, failureReason };
  }

  return {
    check,
    start,
    stop,
    onSegment,
    get status() { return status; },
    get segments() { return [...segments]; },
    available: check,
  };
}
