import { pinyinSimilarity } from '../evolution/pinyin-distance.js';

const BASE_FLAGS = Object.freeze({ origin_verified: false, claim_confidence_delta: 0 });

/**
 * Normalize a frame object `{ width, height, data, channels?, timestampMs? }`
 * into grayscale luma (Uint8Array of length width*height) and RGB channels if available.
 */
function toLuma(frame) {
  const { width, height, data } = frame;
  const count = width * height;
  const channels = frame.channels ?? Math.round(data.length / count);
  if (channels === 1) return data instanceof Uint8Array ? data : Uint8Array.from(data);
  const luma = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    const o = i * channels;
    luma[i] = Math.round(0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2]);
  }
  return luma;
}

function meanLuma(luma) {
  let sum = 0;
  for (let i = 0; i < luma.length; i += 1) sum += luma[i];
  return luma.length ? sum / luma.length : 0;
}

function rgbHistogram(frame, bins = 16) {
  const { width, height, data } = frame;
  const count = width * height;
  const channels = frame.channels ?? Math.round(data.length / count);
  const hist = new Float64Array(bins * 3);
  const scale = bins / 256;
  for (let i = 0; i < count; i += 1) {
    if (channels === 1) {
      const b = Math.min(bins - 1, Math.floor(data[i] * scale));
      hist[b] += 1;
      hist[bins + b] += 1;
      hist[bins * 2 + b] += 1;
    } else {
      const o = i * channels;
      hist[Math.min(bins - 1, Math.floor(data[o] * scale))] += 1;
      hist[bins + Math.min(bins - 1, Math.floor(data[o + 1] * scale))] += 1;
      hist[bins * 2 + Math.min(bins - 1, Math.floor(data[o + 2] * scale))] += 1;
    }
  }
  const norm = count > 0 ? 1 / count : 1;
  for (let i = 0; i < hist.length; i += 1) hist[i] *= norm;
  return hist;
}

function histogramDistance(hA, hB) {
  let sum = 0;
  for (let i = 0; i < hA.length; i += 1) sum += Math.abs(hA[i] - hB[i]);
  return sum / 6; // normalized to [0, 1] across 3 channels (each L1 <= 2)
}

function meanRgbColor(frame) {
  const { width, height, data } = frame;
  const count = width * height;
  const channels = frame.channels ?? Math.round(data.length / count);
  let r = 0; let g = 0; let b = 0;
  for (let i = 0; i < count; i += 1) {
    if (channels === 1) { r += data[i]; g += data[i]; b += data[i]; }
    else { const o = i * channels; r += data[o]; g += data[o + 1]; b += data[o + 2]; }
  }
  return count ? [r / count, g / count, b / count] : [0, 0, 0];
}

/**
 * 1. block_diff_motion_comp:
 * Block-wise pixel diff with global 2D translation motion compensation.
 * Separates global camera pan from genuine local subject motion.
 */
export function blockDiffMotionComp(frameA, frameB, options = {}) {
  if (!frameA || !frameB || frameA.width !== frameB.width || frameA.height !== frameB.height) {
    throw new Error('frame_dimensions_mismatch');
  }
  const { width, height } = frameA;
  const lumaA = toLuma(frameA);
  const lumaB = toLuma(frameB);

  const gridCols = options.gridCols ?? 8;
  const gridRows = options.gridRows ?? 6;
  const maxShift = Math.min(options.maxShift ?? 10, Math.floor(Math.min(width, height) / 4));
  const step = Math.max(1, options.searchStep ?? 2);
  const blockThreshold = options.blockThreshold ?? 18;
  const staticThreshold = options.staticThreshold ?? 6;
  const sceneCutThreshold = options.sceneCutThreshold ?? 48;

  function sadForShift(dx, dy) {
    const xStart = Math.max(0, -dx);
    const xEnd = Math.min(width, width - dx);
    const yStart = Math.max(0, -dy);
    const yEnd = Math.min(height, height - dy);
    let sum = 0;
    let pixels = 0;
    for (let y = yStart; y < yEnd; y += 1) {
      const rowA = y * width;
      const rowB = (y + dy) * width + dx;
      for (let x = xStart; x < xEnd; x += 1) {
        sum += Math.abs(lumaA[rowA + x] - lumaB[rowB + x]);
        pixels += 1;
      }
    }
    return pixels ? sum / pixels : 255;
  }

  const rawDiff = sadForShift(0, 0);
  let bestDx = 0;
  let bestDy = 0;
  let bestDiff = rawDiff;

  const isBetterShift = (d, dx, dy) => {
    if (d < bestDiff - 0.25) return true;
    if (Math.abs(d - bestDiff) <= 0.25) {
      return (dx * dx + dy * dy) < (bestDx * bestDx + bestDy * bestDy);
    }
    return false;
  };

  // Coarse search
  for (let dy = -maxShift; dy <= maxShift; dy += step) {
    for (let dx = -maxShift; dx <= maxShift; dx += step) {
      if (dx === 0 && dy === 0) continue;
      const d = sadForShift(dx, dy);
      if (isBetterShift(d, dx, dy)) {
        bestDiff = d;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }
  // Fine 1px refinement around best coarse shift
  if (step > 1) {
    for (let dy = Math.max(-maxShift, bestDy - 1); dy <= Math.min(maxShift, bestDy + 1); dy += 1) {
      for (let dx = Math.max(-maxShift, bestDx - 1); dx <= Math.min(maxShift, bestDx + 1); dx += 1) {
        const d = sadForShift(dx, dy);
        if (isBetterShift(d, dx, dy)) {
          bestDiff = d;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
  }

  // Compute post-compensation block residuals on interior overlap
  const blockW = Math.max(1, Math.floor(width / gridCols));
  const blockH = Math.max(1, Math.floor(height / gridRows));
  const activeBlocks = [];
  for (let r = 0; r < gridRows; r += 1) {
    for (let c = 0; c < gridCols; c += 1) {
      const bx0 = c * blockW;
      const bx1 = c === gridCols - 1 ? width : (c + 1) * blockW;
      const by0 = r * blockH;
      const by1 = r === gridRows - 1 ? height : (r + 1) * blockH;
      let sum = 0;
      let count = 0;
      for (let y = by0; y < by1; y += 1) {
        const ny = y + bestDy;
        if (ny < 0 || ny >= height) continue;
        for (let x = bx0; x < bx1; x += 1) {
          const nx = x + bestDx;
          if (nx < 0 || nx >= width) continue;
          sum += Math.abs(lumaA[y * width + x] - lumaB[ny * width + nx]);
          count += 1;
        }
      }
      const mean = count ? sum / count : 0;
      if (mean >= blockThreshold) {
        activeBlocks.push({ row: r, col: c, meanDiff: Number(mean.toFixed(2)) });
      }
    }
  }

  const shiftMagnitude = Number(Math.hypot(bestDx, bestDy).toFixed(2));
  const totalBlocks = gridCols * gridRows;
  const activeRatio = activeBlocks.length / totalBlocks;
  const panSuppressed = shiftMagnitude >= 2 && rawDiff >= staticThreshold && bestDiff <= rawDiff * 0.45 && activeRatio < 0.25;

  let classification = 'static';
  let isLocalChange = false;
  if (bestDiff >= sceneCutThreshold) {
    classification = 'scene_cut';
    isLocalChange = true;
  } else if (panSuppressed) {
    classification = 'camera_pan';
    isLocalChange = false;
  } else if (activeBlocks.length > 0 && bestDiff >= staticThreshold * 0.5) {
    classification = 'local_motion';
    isLocalChange = true;
  }

  return {
    timestampMs: frameB.timestampMs ?? null,
    rawDiff: Number(rawDiff.toFixed(3)),
    compensatedDiff: Number(bestDiff.toFixed(3)),
    globalShift: { dx: bestDx, dy: bestDy, magnitude: shiftMagnitude },
    activeBlocks,
    panSuppressed,
    isLocalChange,
    classification,
    ...BASE_FLAGS,
  };
}

function meanRgbDiff(frameA, frameB) {
  const { data: a } = frameA;
  const { data: b } = frameB;
  const len = Math.min(a.length, b.length);
  if (!len) return 0;
  let sum = 0;
  for (let i = 0; i < len; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / len;
}

/**
 * 2. shot_boundary:
 * Detects hard cuts and fade transitions using local RGB histogram + content diff,
 * with optional pluggable `pyscenedetect` / `transnetv2` external detector hook.
 */
export async function detectShotBoundaries(frames, options = {}) {
  const list = frames ?? [];
  if (!list.length) return { shots: [], boundaries: [], detector: options.detector ?? 'local', ...BASE_FLAGS };

  if (typeof options.externalDetector === 'function') {
    const ext = await options.externalDetector(list, options);
    if (ext && Array.isArray(ext.boundaries)) {
      return buildShotsFromBoundaries(list, ext.boundaries, ext.detector ?? options.detector ?? 'external');
    }
  }

  const histThreshold = options.histThreshold ?? 0.32;
  const contentThreshold = options.contentThreshold ?? 40;
  const fadeDarkLuma = options.fadeDarkLuma ?? 18;
  const minShotFrames = options.minShotFrames ?? 2;

  const hists = list.map((f) => rgbHistogram(f));
  const lumas = list.map((f) => meanLuma(toLuma(f)));
  const boundaries = [];
  let lastCutIdx = 0;

  for (let i = 1; i < list.length; i += 1) {
    const hDist = histogramDistance(hists[i - 1], hists[i]);
    const motion = blockDiffMotionComp(list[i - 1], list[i], { maxShift: options.maxShift ?? 8 });
    const rgbDiff = meanRgbDiff(list[i - 1], list[i]);
    const contentDelta = Math.max(motion.compensatedDiff, rgbDiff);
    const score = Number((hDist * 0.6 + Math.min(1, contentDelta / 100) * 0.4).toFixed(4));

    const isFadeThroughDark = lumas[i - 1] <= fadeDarkLuma && lumas[i] > fadeDarkLuma + 20 && (i - lastCutIdx) >= minShotFrames;
    const isHardCut = !isFadeThroughDark && ((hDist >= histThreshold && contentDelta >= contentThreshold) || contentDelta >= contentThreshold * 1.45) && !motion.panSuppressed;

    if ((isHardCut || isFadeThroughDark) && (i - lastCutIdx) >= minShotFrames) {
      boundaries.push({
        frameIndex: i,
        timestampMs: list[i].timestampMs ?? i * 500,
        score: isFadeThroughDark ? Number(Math.max(score, 0.5).toFixed(4)) : score,
        kind: isFadeThroughDark ? 'fade' : 'hard_cut',
        detector: options.detector ?? 'local',
        ...BASE_FLAGS,
      });
      lastCutIdx = i;
    }
  }

  return buildShotsFromBoundaries(list, boundaries, options.detector ?? 'local');
}

function buildShotsFromBoundaries(frames, boundaries, detector) {
  const sorted = [...boundaries].sort((a, b) => a.frameIndex - b.frameIndex);
  const shots = [];
  let startIdx = 0;
  let idx = 0;
  for (const b of sorted) {
    if (b.frameIndex <= startIdx || b.frameIndex >= frames.length) continue;
    shots.push({
      shotId: `shot_${String(idx).padStart(3, '0')}`,
      startIndex: startIdx,
      endIndex: b.frameIndex - 1,
      startMs: frames[startIdx].timestampMs ?? startIdx * 500,
      endMs: frames[b.frameIndex - 1].timestampMs ?? (b.frameIndex - 1) * 500,
      transitionType: idx === 0 ? 'start' : sorted[idx - 1].kind,
      ...BASE_FLAGS,
    });
    startIdx = b.frameIndex;
    idx += 1;
  }
  shots.push({
    shotId: `shot_${String(idx).padStart(3, '0')}`,
    startIndex: startIdx,
    endIndex: frames.length - 1,
    startMs: frames[startIdx].timestampMs ?? startIdx * 500,
    endMs: frames[frames.length - 1].timestampMs ?? (frames.length - 1) * 500,
    transitionType: idx === 0 ? 'start' : sorted[idx - 1].kind,
    ...BASE_FLAGS,
  });
  return { shots, boundaries: sorted, detector, ...BASE_FLAGS };
}

/**
 * 3. intra_shot_inflection:
 * Detects lighting shifts and local-region motion peaks inside long shots.
 */
export function detectIntraShotInflections(frames, shots, options = {}) {
  const minShotMs = options.minShotMs ?? 1500;
  const lightingDeltaThreshold = options.lightingDeltaThreshold ?? 22;
  const localDiffThreshold = options.localDiffThreshold ?? 12;
  const inflections = [];

  for (const shot of shots ?? []) {
    const duration = (shot.endMs ?? 0) - (shot.startMs ?? 0);
    if (duration < minShotMs || shot.endIndex - shot.startIndex < 2) continue;

    for (let i = shot.startIndex + 1; i <= shot.endIndex; i += 1) {
      const prev = frames[i - 1];
      const curr = frames[i];
      if (!prev || !curr) continue;
      const lumaDelta = Math.abs(meanLuma(toLuma(curr)) - meanLuma(toLuma(prev)));
      const motion = blockDiffMotionComp(prev, curr, { maxShift: options.maxShift ?? 8 });

      if (lumaDelta >= lightingDeltaThreshold) {
        inflections.push({
          shotId: shot.shotId,
          frameIndex: i,
          timestampMs: curr.timestampMs ?? i * 500,
          kind: 'lighting_shift',
          score: Number((lumaDelta / 255).toFixed(4)),
          lumaDelta: Number(lumaDelta.toFixed(2)),
          activeBlocks: motion.activeBlocks,
          ...BASE_FLAGS,
        });
      } else if (motion.isLocalChange && motion.compensatedDiff >= localDiffThreshold) {
        inflections.push({
          shotId: shot.shotId,
          frameIndex: i,
          timestampMs: curr.timestampMs ?? i * 500,
          kind: 'local_peak',
          score: Number(Math.min(1, motion.compensatedDiff / 100).toFixed(4)),
          compensatedDiff: motion.compensatedDiff,
          activeBlocks: motion.activeBlocks,
          ...BASE_FLAGS,
        });
      }
    }
  }
  return inflections;
}

/**
 * 4. transition_pair:
 * Pairs [Shot A tail frame, Shot B head frame] around each boundary for match-cut analysis.
 */
export function extractTransitionPairs(frames, boundaries) {
  const pairs = [];
  for (let i = 0; i < (boundaries ?? []).length; i += 1) {
    const b = boundaries[i];
    const tailIdx = b.frameIndex - 1;
    const headIdx = b.frameIndex;
    if (tailIdx < 0 || headIdx >= frames.length) continue;
    const tail = frames[tailIdx];
    const head = frames[headIdx];
    const cA = meanRgbColor(tail);
    const cB = meanRgbColor(head);
    const colorDist = Math.hypot(cA[0] - cB[0], cA[1] - cB[1], cA[2] - cB[2]) / Math.hypot(255, 255, 255);
    pairs.push({
      pairId: `tp_${String(i).padStart(3, '0')}`,
      boundaryMs: b.timestampMs ?? head.timestampMs ?? null,
      transitionType: b.kind ?? 'hard_cut',
      tailFrame: { frameIndex: tailIdx, timestampMs: tail.timestampMs ?? null, id: tail.id ?? null },
      headFrame: { frameIndex: headIdx, timestampMs: head.timestampMs ?? null, id: head.id ?? null },
      colorContinuity: Number((1 - colorDist).toFixed(4)),
      ...BASE_FLAGS,
    });
  }
  return pairs;
}

/**
 * 5. uia_ocr_split:
 * Separates bottom subtitle band (deduplicated against ASR/SRT) from in_scene_text
 * (phone screens, books, road signs, tilted props).
 */
export function splitUiaOcrRegions(boxes, frameSize, options = {}) {
  const width = frameSize?.width ?? 1920;
  const height = frameSize?.height ?? 1080;
  const subtitleBandTopRatio = options.subtitleBandTopRatio ?? 0.74;
  const asrUtterances = options.asrUtterances ?? [];
  const subtitles = options.subtitles ?? [];
  const timeWindowMs = options.timeWindowMs ?? 3000;
  const dedupSimilarity = options.dedupSimilarity ?? 0.78;
  const tiltThresholdDeg = options.tiltThresholdDeg ?? 5;

  const speechRefs = [...asrUtterances, ...subtitles].filter((s) => typeof s?.text === 'string' && s.text.trim());
  const subtitleBand = [];
  const inSceneText = [];
  let deduplicatedSubtitleCount = 0;

  for (const box of boxes ?? []) {
    const text = String(box?.text ?? '').trim();
    const bbox = box?.bbox;
    if (!text || !Array.isArray(bbox) || bbox.length !== 4) continue;
    const [x1, y1, x2, y2] = bbox;
    const yCenter = (y1 + y2) / 2;
    const xCenter = (x1 + x2) / 2;
    const boxW = Math.max(1, x2 - x1);
    const boxH = Math.max(1, y2 - y1);
    const angleDeg = Number(box.angleDeg ?? 0);
    const isTilted = Math.abs(angleDeg) >= tiltThresholdDeg;
    const inBottomBand = (yCenter / height) >= subtitleBandTopRatio
      && (xCenter / width) >= 0.15 && (xCenter / width) <= 0.85
      && !isTilted;

    const ts = Number.isFinite(box.timestampMs) ? box.timestampMs : (box.framePtsMs ?? null);

    if (inBottomBand) {
      const matchedSpeech = speechRefs.find((ref) => {
        const start = Number.isFinite(ref.startMs) ? ref.startMs : ref.t_start_ms;
        const end = Number.isFinite(ref.endMs) ? ref.endMs : (ref.t_end_ms ?? start);
        if (ts != null && Number.isFinite(start)) {
          const safeEnd = Number.isFinite(end) ? Math.max(start, end) : start;
          if (ts < start - timeWindowMs || ts > safeEnd + timeWindowMs) return false;
        }
        const a = text.toLowerCase().replace(/\s+/g, '');
        const b = ref.text.toLowerCase().replace(/\s+/g, '');
        if (a === b || b.includes(a) || a.includes(b)) return true;
        return pinyinSimilarity(text, ref.text) >= dedupSimilarity;
      });
      if (matchedSpeech) {
        deduplicatedSubtitleCount += 1;
        subtitleBand.push({
          ...box,
          text,
          regionKind: 'subtitle_band',
          deduplicatedWithSpeech: true,
          ...BASE_FLAGS,
        });
      } else {
        subtitleBand.push({
          ...box,
          text,
          regionKind: 'subtitle_band',
          deduplicatedWithSpeech: false,
          ...BASE_FLAGS,
        });
      }
    } else {
      const isSmall = (boxH / height) < 0.03 || (boxW / width) < 0.08;
      inSceneText.push({
        ...box,
        text,
        regionKind: 'in_scene_text',
        isTilted,
        needsZoom: isTilted || isSmall,
        ...BASE_FLAGS,
      });
    }
  }

  return {
    subtitle_band: subtitleBand,
    in_scene_text: inSceneText,
    deduplicatedSubtitleCount,
    ...BASE_FLAGS,
  };
}
