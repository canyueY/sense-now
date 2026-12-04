import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../scripts/witnessed-frame.py', import.meta.url));
const MAX_FRAME_LINE = 3_700_000;

export function createWitnessedFrameSource({ pythonPath = 'python', scriptPath = SCRIPT, fps = 2 } = {}) {
  return {
    start({ region, onFrame }) {
      const { x, y, width, height } = region;
      const args = [scriptPath, x, y, x + width, y + height, '--fps', fps].map(String);
      const child = spawn(pythonPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let buffer = '';
      let frameCount = 0;
      let stopped = false;
      const closed = new Promise((resolve) => {
        child.once('close', resolve);
        child.once('error', resolve);
      });
      child.stdout.setEncoding('ascii');
      child.stdout.on('data', (chunk) => {
        if (stopped) return;
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (line.length > MAX_FRAME_LINE) {
            child.kill();
            return;
          }
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            child.kill();
            return;
          }
          if (!row || row.width !== width || row.height !== height || typeof row.rgb !== 'string'
            || !Number.isSafeInteger(row.capturedAt) || !Number.isSafeInteger(row.captureStart)
            || row.captureStart > row.capturedAt) continue;
          const buf = Buffer.from(row.rgb, 'base64');
          if (buf.length !== width * height * 3) continue;
          const foregroundHwnd = typeof row.foregroundHwnd === 'string' && /^\d+$/.test(row.foregroundHwnd)
            ? row.foregroundHwnd : null;
          frameCount += 1;
          onFrame({ buf, width, height, foregroundHwnd, capturedAt: row.capturedAt, captureStart: row.captureStart });
        }
        if (buffer.length > MAX_FRAME_LINE) child.kill();
      });
      return {
        get frameCount() { return frameCount; },
        async stop() {
          stopped = true;
          child.kill();
          await closed;
        },
      };
    },
  };
}
