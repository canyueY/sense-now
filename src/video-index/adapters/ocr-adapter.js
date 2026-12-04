/**
 * ocr-adapter.js — 外部命令 OCR；未配置时明确 unavailable，不伪造。
 */

import { createAsrAdapter } from './asr-adapter.js';
import { spawnBounded } from '../bounded-stdio.js';

/** 复用外部命令协议形状，字段为 regions 而非 utterances。 */
export function createOcrAdapter(opts = {}) {
  const base = createAsrAdapter({
    ...opts,
    name: opts.name || 'ocr-external',
  });
  return {
    name: base.name,
    version: base.version || '1',
    available() {
      if (!opts.command && !opts.runner) {
        return { ok: false, reason: 'unavailable', detail: 'no OCR command configured' };
      }
      return { ok: true };
    },
    async analyze(input, ctx = {}) {
      const avail = this.available();
      if (!avail.ok) {
        return { ok: false, reason: 'unavailable', detail: avail.detail, regions: [] };
      }
      // 若提供 runner，期望返回 { regions: [{ text, x, y, width, height, confidence? }] }
      try {
        const payload = { ...input };
        if (Buffer.isBuffer(payload.imagePng)) {
          payload.imageBase64 = payload.imagePng.toString('base64');
          delete payload.imagePng;
        }
        const raw = opts.runner
          ? await opts.runner(JSON.stringify(payload), ctx)
          : await spawnBounded(opts.command, opts.args || [], { stdinText: JSON.stringify(payload), signal: ctx.signal,
            timeoutMs: Math.min(120000, Math.max(1000, Number(opts.timeoutMs) || 30000)),
            maxStdoutBytes: 512000, maxStderrBytes: 256000 });
        if (!raw) {
          return { ok: false, reason: 'unavailable', detail: 'OCR runner missing', regions: [] };
        }
        if (raw.code != null && raw.code !== 0) return { ok: false, reason: 'nonzero_exit', regions: [] };
        const parsed = typeof raw === 'string' ? JSON.parse(raw.stdout || raw) : JSON.parse(raw.stdout || '{}');
        if (!Array.isArray(parsed.regions)) {
          return { ok: false, reason: 'invalid_schema', detail: 'regions required', regions: [] };
        }
        const coordinates = ['x', 'y', 'width', 'height'];
        // Existing in-process subtitle providers may return text without bounding boxes.
        if (parsed.regions.length > 256 || parsed.regions.some((r) => typeof r?.text !== 'string' || r.text.length > 8000
          || ((!opts.runner || coordinates.some((key) => key in r)) && !coordinates.every((key) => Number.isFinite(r[key]))))) {
          return { ok: false, reason: 'invalid_schema', regions: [] };
        }
        return { ok: true, regions: parsed.regions, recognizer: parsed.recognizer || null, inputSha256: parsed.input_sha256 || null };
      } catch (e) {
        return { ok: false, reason: 'failed', detail: e.message, regions: [] };
      }
    },
  };
}
