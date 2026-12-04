import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOcrWorker } from '../src/video-index/adapters/ocr-worker.js';

test('OCR requests share one worker and cancellation prevents late response reuse', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ocr-worker-test-'));
  const script = join(dir, 'worker.cjs');
  writeFileSync(script, [
    "const rl = require('node:readline').createInterface({input: process.stdin});",
    "let ordinal = 0;",
    "rl.on('line', (line) => {",
    "  const request = JSON.parse(line);",
    "  const score = ++ordinal;",
    "  const result = { regions: [{ text: String(score), x:0, y:0, width:1, height:1 }] };",
    "  setTimeout(() => console.log(JSON.stringify({id: request.id, result})), request.pause || 0);",
    "});",
  ].join('\n'));
  const worker = createOcrWorker({ pythonPath: process.execPath, scriptPath: script });
  t.after(() => { worker.stop(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal((await worker.analyze({})).regions[0].text, '1');
  assert.equal((await worker.analyze({})).regions[0].text, '2');
  const control = new AbortController();
  const pending = worker.analyze({ pause: 500 }, { signal: control.signal });
  control.abort();
  assert.equal((await pending).ok, false);
  assert.equal((await worker.analyze({})).regions[0].text, '1');
});
