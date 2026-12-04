import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../scripts/uia-runner.py', import.meta.url));
const FRAME_WINDOW_MS = 450;
const MAX_LINE_LENGTH = 100_000;
const FALLBACK_STATUSES = new Set([
  'stale_frame', 'no_foreground_window', 'region_outside_foreground', 'foreground_changed', 'provider_unavailable', 'no_text',
  'editor_region_unavailable',
]);

export function createUiaSession({ pythonPath = 'python', scriptPath = SCRIPT } = {}) {
  const child = spawn(pythonPath, [scriptPath], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let buffer = '';
  let stopped = false;
  let nextId = 0;

  function stop() {
    if (stopped) return;
    stopped = true;
    child.kill();
    for (const finish of pending.values()) finish({ status: 'unavailable' });
  }

  child.on('error', stop);
  child.on('close', stop);
  child.stdin.on('error', stop);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_LINE_LENGTH) return stop();
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      try {
        const result = JSON.parse(line);
        const controls = result.controls;
        const valid = Array.isArray(controls) && controls.length > 0 && controls.length <= 32
          && controls.every((row) => typeof row?.text === 'string' && row.text.trim() && row.text.length <= 512
            && typeof row.controlPath === 'string' && /^(\/\d+\[\d+\]){1,21}$/.test(row.controlPath));
        pending.get(result.id)?.(result.status === 'ready'
          ? (valid ? result : { status: 'invalid_receipt' })
          : { status: FALLBACK_STATUSES.has(result.status) ? result.status : 'invalid_receipt' });
      } catch {
        stop();
      }
    }
  });

  return {
    snapshot({ region, capturedAt, foregroundHwnd }) {
      if (stopped) return Promise.resolve({ status: 'unavailable' });
      const id = ++nextId;
      return new Promise((resolve) => {
        const finish = (result) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(Date.now() >= expiresAt ? { status: 'stale_frame' } : result);
        };
        const expiresAt = capturedAt + FRAME_WINDOW_MS;
        const timer = setTimeout(() => finish({ status: 'stale_frame' }), Math.max(0, expiresAt - Date.now()));
        pending.set(id, finish);
        child.stdin.write(JSON.stringify({ id, region, expiresAt, foregroundHwnd }) + '\n');
      });
    },
    stop,
  };
}
