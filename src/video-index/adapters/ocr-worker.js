import { spawn } from 'node:child_process';
import { createOcrAdapter } from './ocr-adapter.js';

export function createOcrWorker({ pythonPath, scriptPath, timeoutMs = 60_000 } = {}) {
  let child;
  let pending;
  let buffer = '';
  let nextId = 0;

  function stop(reason = new Error('OCR worker stopped')) {
    const process = child;
    child = undefined;
    buffer = '';
    process?.kill();
    pending?.finish(reason);
  }

  function start() {
    const process = spawn(pythonPath, [scriptPath, '--worker'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    child = process;
    const fail = () => { if (child === process) stop(new Error('OCR worker exited')); };
    process.on('error', fail);
    process.on('close', fail);
    process.stdin.on('error', fail);
    process.stdout.setEncoding('utf8');
    process.stdout.on('data', (chunk) => {
      if (child !== process) return;
      buffer += chunk;
      if (buffer.length > 512_000) return stop(new Error('OCR response exceeds protocol budget'));
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try {
        const response = JSON.parse(buffer.slice(0, end));
        if (buffer.slice(end + 1).trim() || !pending || response.id !== pending.id) {
          throw new Error('unexpected OCR response');
        }
        buffer = '';
        pending.finish(response.error ? new Error(response.error) : null, response.result);
      } catch (error) {
        stop(error);
      }
    });
  }

  function runner(payload, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(new Error('OCR cancelled'));
    if (pending) return Promise.reject(new Error('OCR worker busy'));
    const id = ++nextId;
    const line = JSON.stringify({ ...JSON.parse(payload), id });
    if (Buffer.byteLength(line) > 5_600_000) return Promise.reject(new Error('OCR request too large'));
    if (!child) start();
    return new Promise((resolve, reject) => {
      const abort = () => stop(new Error('OCR cancelled'));
      const timer = setTimeout(() => stop(new Error('OCR timeout')), timeoutMs);
      const finish = (error, result) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        pending = undefined;
        if (error) reject(error);
        else resolve(JSON.stringify(result));
      };
      pending = { id, finish };
      signal?.addEventListener('abort', abort, { once: true });
      child.stdin.write(line + '\n');
    });
  }

  return { ...createOcrAdapter({ name: 'rapidocr-onnxruntime', runner }), stop };
}
