const BASE_FLAGS = Object.freeze({ origin_verified: false, claim_confidence_delta: 0 });

const EVENT_PRIORITY = {
  in_scene_text: 5,
  transition_pair: 4,
  danmaku_peak: 4,
  beat_peak: 3,
  intra_shot_inflection: 3,
  shot_boundary: 2,
  sample: 1,
};

export const ZH_VISUAL_LEXICON = Object.freeze({
  shotScale: ['特写', '近景', '中景', '远景', '全景'],
  lighting: ['逆光', '暗调', '高光', '明朗', '强对比'],
  palette: ['冷蓝', '暖金', '绯红', '森绿', '黑白'],
  mood: ['压抑', '燃情', '温柔', '静谧', '张力'],
  composition: ['居中', '对称', '留白', '动感', '细节'],
});

function normalizeVector(vec) {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm <= 1e-12) return Float32Array.from(vec);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] / norm;
  return out;
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom <= 1e-12 ? 0 : Number((dot / denom).toFixed(6));
}

function frameStats(frame) {
  const { width, height, data } = frame;
  const count = width * height;
  const channels = frame.channels ?? Math.round(data.length / count);
  let rSum = 0; let gSum = 0; let bSum = 0;
  let lumaSum = 0; let lumaSqSum = 0;
  let satSum = 0; let edgeSum = 0;
  let centerEdge = 0; let centerCount = 0;

  // 2x2 quadrant RGB means (12 dims) + 6 global stats = 18 dims -> padded/extended to 24 dims
  const quad = new Float64Array(12);
  const quadN = new Float64Array(4);
  const midX = width / 2;
  const midY = height / 2;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      const o = idx * channels;
      const r = data[o];
      const g = channels === 1 ? r : data[o + 1];
      const b = channels === 1 ? r : data[o + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

      rSum += r; gSum += g; bSum += b;
      lumaSum += luma; lumaSqSum += luma * luma;
      satSum += sat;

      const q = (y >= midY ? 2 : 0) + (x >= midX ? 1 : 0);
      quad[q * 3] += r;
      quad[q * 3 + 1] += g;
      quad[q * 3 + 2] += b;
      quadN[q] += 1;

      if (x > 0) {
        const prevO = (idx - 1) * channels;
        const pr = data[prevO];
        const pg = channels === 1 ? pr : data[prevO + 1];
        const pb = channels === 1 ? pr : data[prevO + 2];
        const diff = (Math.abs(r - pr) + Math.abs(g - pg) + Math.abs(b - pb)) / 3;
        edgeSum += diff;
        if (x >= width * 0.25 && x <= width * 0.75 && y >= height * 0.25 && y <= height * 0.75) {
          centerEdge += diff;
          centerCount += 1;
        }
      }
    }
  }

  const n = Math.max(1, count);
  const meanR = rSum / n;
  const meanG = gSum / n;
  const meanB = bSum / n;
  const meanLuma = lumaSum / n;
  const lumaStd = Math.sqrt(Math.max(0, lumaSqSum / n - meanLuma * meanLuma));
  const meanSat = satSum / n;
  const edgeEnergy = edgeSum / n;
  const centerEdgeEnergy = centerCount ? centerEdge / centerCount : edgeEnergy;

  for (let q = 0; q < 4; q += 1) {
    const qn = Math.max(1, quadN[q]);
    quad[q * 3] /= qn * 255;
    quad[q * 3 + 1] /= qn * 255;
    quad[q * 3 + 2] /= qn * 255;
  }

  return {
    meanR, meanG, meanB, meanLuma, lumaStd, meanSat, edgeEnergy, centerEdgeEnergy, quad,
  };
}

/**
 * Local numeric embedding for fast visual semantic dedup.
 * Accepts optional pluggable CLIP/SigLIP `embedder(frame)`.
 */
export async function embedFrameVector(frame, options = {}) {
  if (typeof options.embedder === 'function') {
    const ext = await options.embedder(frame);
    return normalizeVector(ext);
  }
  if (Array.isArray(frame?.embedding) || frame?.embedding instanceof Float32Array) {
    return normalizeVector(frame.embedding);
  }
  const s = frameStats(frame);
  const vec = new Float32Array(24);
  for (let i = 0; i < 12; i += 1) vec[i] = s.quad[i];
  vec[12] = s.meanR / 255;
  vec[13] = s.meanG / 255;
  vec[14] = s.meanB / 255;
  vec[15] = s.meanLuma / 255;
  vec[16] = s.lumaStd / 128;
  vec[17] = s.meanSat;
  vec[18] = Math.min(1, s.edgeEnergy / 64);
  vec[19] = Math.min(1, s.centerEdgeEnergy / 64);
  vec[20] = (s.meanR - s.meanB) / 255;
  vec[21] = (s.meanG - s.meanB) / 255;
  vec[22] = Math.abs(s.quad[0] - s.quad[9]); // top-left vs bottom-right contrast
  vec[23] = Math.abs(s.quad[3] - s.quad[6]); // top-right vs bottom-left contrast
  return normalizeVector(vec);
}

/**
 * visual_semantic_dedup:
 * Uses numeric vectors for fast intra-shot / neighbor semantic deduplication.
 */
export async function visualSemanticDedup(frames, options = {}) {
  const list = frames ?? [];
  const similarityThreshold = options.similarityThreshold ?? 0.96;
  const sameShotOnly = options.sameShotOnly !== false;

  const kept = [];
  const dropped = [];

  for (const frame of list) {
    const vector = await embedFrameVector(frame, options);
    const prio = EVENT_PRIORITY[frame.eventKind] ?? 1;
    let dupIndex = -1;

    for (let i = kept.length - 1; i >= 0; i -= 1) {
      const prev = kept[i];
      if (sameShotOnly && frame.shotId && prev.frame.shotId && frame.shotId !== prev.frame.shotId) {
        continue;
      }
      const sim = cosineSimilarity(vector, prev.vector);
      if (sim >= similarityThreshold) {
        dupIndex = i;
        break;
      }
    }

    if (dupIndex >= 0) {
      const existing = kept[dupIndex];
      const existingPrio = EVENT_PRIORITY[existing.frame.eventKind] ?? 1;
      if (prio > existingPrio) {
        dropped.push({ frame: existing.frame, replacedBy: frame.id ?? frame.timestampMs, reason: 'semantic_dedup_lower_priority' });
        kept[dupIndex] = { frame, vector };
      } else {
        dropped.push({ frame, duplicateOf: existing.frame.id ?? existing.frame.timestampMs, reason: 'semantic_dedup' });
      }
    } else {
      kept.push({ frame, vector });
    }
  }

  return {
    kept: kept.map(({ frame, vector }) => ({ ...frame, embedding: Array.from(vector) })),
    dropped,
    dedupCount: dropped.length,
    ...BASE_FLAGS,
  };
}

/**
 * zh_visual_tagger:
 * Assigns 3-5 concise Chinese visual tags (景别/光影/色调/情绪/构图) before handing to Agent/VLM.
 * Supports optional CLIP zero-shot `tagScorer(frame, lexicon)`.
 */
export async function zhVisualTagger(frame, options = {}) {
  if (typeof options.tagScorer === 'function') {
    const custom = await options.tagScorer(frame, ZH_VISUAL_LEXICON);
    const tags = [...new Set(custom)].slice(0, 5);
    return { tags, tagLine: tags.join('·'), ...BASE_FLAGS };
  }

  const s = frameStats(frame);
  const tags = [];

  // 1. 光影 (lighting)
  if (s.meanLuma < 75) tags.push('暗调');
  else if (s.lumaStd > 58) tags.push('强对比');
  else if (s.meanLuma > 185) tags.push('高光');
  else tags.push('明朗');

  // 2. 色调 (palette)
  if (s.meanSat < 0.14) tags.push('黑白');
  else if (s.meanB > s.meanR + 22 && s.meanB > s.meanG + 10) tags.push('冷蓝');
  else if (s.meanR > s.meanB + 30 && s.meanG > s.meanB + 15) tags.push('暖金');
  else if (s.meanR > s.meanG + 28 && s.meanR > s.meanB + 28) tags.push('绯红');
  else if (s.meanG > s.meanR + 18 && s.meanG > s.meanB + 18) tags.push('森绿');

  // 3. 景别 / 构图 (shotScale / composition)
  if (s.centerEdgeEnergy > s.edgeEnergy * 1.35 && s.centerEdgeEnergy > 10) tags.push('特写');
  else if (s.edgeEnergy < 6) tags.push('留白');
  else if (s.edgeEnergy > 24) tags.push('动感');
  else tags.push('中景');

  // 4. 情绪 (mood)
  if (s.meanLuma < 75 && s.meanB >= s.meanR) tags.push('静谧');
  else if (s.meanR > s.meanB + 25 && s.lumaStd > 35) tags.push('燃情');
  else if (s.lumaStd > 50) tags.push('张力');
  else tags.push('温柔');

  const finalTags = [...new Set(tags)].slice(0, 5);
  return {
    tags: finalTags,
    tagLine: finalTags.join('·'),
    ...BASE_FLAGS,
  };
}
