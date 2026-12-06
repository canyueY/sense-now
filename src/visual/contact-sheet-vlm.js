import { encodePng } from '../png.js';
import { BACKGROUND, BADGE_FG, drawGlyphs, fillRect, SEAM } from '../sheet.js';
import { visualSemanticDedup, zhVisualTagger } from './semantic-dedup-tagger.js';

const BASE_FLAGS = Object.freeze({ origin_verified: false, claim_confidence_delta: 0 });

/**
 * Choose adaptive grid dimensions capped at maxRows x maxCols (default 5x5 = 25).
 * Uses variable-width row packing so wastedBlackCells is strictly 0 for every count >= 1.
 */
export function chooseAdaptiveGrid(count, { maxCols = 5, maxRows = 5 } = {}) {
  const n = Math.min(Math.max(0, count), maxCols * maxRows);
  if (n === 0) return { rows: 0, cols: 0, label: '0x0', rowCounts: [], wastedBlackCells: 0 };
  if (n === 1) return { rows: 1, cols: 1, label: '1x1', rowCounts: [1], wastedBlackCells: 0 };
  if (n === 2) return { rows: 1, cols: 2, label: '1x2', rowCounts: [2], wastedBlackCells: 0 };
  if (n <= 4) return { rows: 2, cols: 2, label: '2x2', rowCounts: n === 3 ? [2, 1] : [2, 2], wastedBlackCells: 0 };
  if (n <= 6) return { rows: 2, cols: 3, label: '2x3', rowCounts: n === 5 ? [3, 2] : [3, 3], wastedBlackCells: 0 };
  if (n <= 8) return { rows: 2, cols: 4, label: '2x4', rowCounts: n === 7 ? [4, 3] : [4, 4], wastedBlackCells: 0 };
  if (n === 9) return { rows: 3, cols: 3, label: '3x3', rowCounts: [3, 3, 3], wastedBlackCells: 0 };

  const cols = Math.min(maxCols, Math.ceil(Math.sqrt(n)));
  const rows = Math.min(maxRows, Math.ceil(n / cols));
  const rowCounts = [];
  let rem = n;
  for (let r = 0; r < rows; r += 1) {
    const leftRows = rows - r;
    const take = Math.ceil(rem / leftRows);
    rowCounts.push(take);
    rem -= take;
  }
  return { rows, cols, label: `${rows}x${cols}`, rowCounts, wastedBlackCells: 0 };
}

function blitCoverRgb(dst, dstW, dstH, dx, dy, dw, dh, frame) {
  const srcW = frame.width;
  const srcH = frame.height;
  const src = frame.data;
  const ch = frame.channels ?? Math.round(src.length / (srcW * srcH));
  const scale = Math.max(dw / srcW, dh / srcH);
  const cropW = dw / scale;
  const cropH = dh / scale;
  const ox = (srcW - cropW) / 2;
  const oy = (srcH - cropH) / 2;

  for (let y = 0; y < dh; y += 1) {
    const sy = Math.min(srcH - 1, Math.max(0, Math.floor(oy + (y / dh) * cropH)));
    const py = dy + y;
    if (py < 0 || py >= dstH) continue;
    for (let x = 0; x < dw; x += 1) {
      const sx = Math.min(srcW - 1, Math.max(0, Math.floor(ox + (x / dw) * cropW)));
      const px = dx + x;
      if (px < 0 || px >= dstW) continue;
      const si = (sy * srcW + sx) * ch;
      const di = (py * dstW + px) * 3;
      dst[di] = src[si];
      dst[di + 1] = ch === 1 ? src[si] : src[si + 1];
      dst[di + 2] = ch === 1 ? src[si] : src[si + 2];
    }
  }
}

/**
 * Compose an adaptive RGB24 + PNG contact sheet with 0 wasted black cells
 * and a structured change index + concise Chinese visual tags per cell.
 */
export async function composeContactSheet(frames, options = {}) {
  const maxCols = options.maxCols ?? 5;
  const maxRows = options.maxRows ?? 5;
  const maxCells = maxCols * maxRows;
  const selected = (frames ?? []).slice(0, maxCells);
  const grid = chooseAdaptiveGrid(selected.length, { maxCols, maxRows });

  if (!selected.length) {
    return {
      png: null,
      width: 0,
      height: 0,
      grid,
      cellCount: 0,
      wastedBlackCells: 0,
      estimatedVisualTokens: 0,
      changeIndex: [],
      ...BASE_FLAGS,
    };
  }

  const width = options.width ?? 1600;
  const height = options.height ?? 900;
  const rgb = Buffer.alloc(width * height * 3);
  fillRect(rgb, width, height, 0, 0, width, height, BACKGROUND, 1);

  const cellH = Math.floor((height - SEAM * (grid.rows - 1)) / grid.rows);
  const changeIndex = [];
  let cursor = 0;

  for (let r = 0; r < grid.rows; r += 1) {
    const countInRow = grid.rowCounts[r];
    const cellW = Math.floor((width - SEAM * (countInRow - 1)) / countInRow);
    const y = r * (cellH + SEAM);
    const actualH = r === grid.rows - 1 ? height - y : cellH;

    for (let c = 0; c < countInRow; c += 1) {
      const frame = selected[cursor];
      const x = c * (cellW + SEAM);
      const actualW = c === countInRow - 1 ? width - x : cellW;

      blitCoverRgb(rgb, width, height, x, y, actualW, actualH, frame);
      const badge = String(cursor + 1).padStart(2, '0');
      fillRect(rgb, width, height, x + 2, y + 2, 28, 16, [0, 0, 0], 0.65);
      drawGlyphs(rgb, width, height, badge, x + 5, y + 5, 1, BADGE_FG);

      const tagged = frame.zhTags ? { tags: frame.zhTags, tagLine: frame.zhTags.join('·') }
        : await zhVisualTagger(frame, options);

      changeIndex.push({
        cellId: cursor + 1,
        row: r,
        col: c,
        frameId: frame.id ?? `frame_${cursor + 1}`,
        timestampMs: frame.timestampMs ?? null,
        eventKind: frame.eventKind ?? 'sample',
        zhTags: tagged.tags,
        tagLine: tagged.tagLine,
        needsZoom: Boolean(frame.needsZoom),
        ...BASE_FLAGS,
      });
      cursor += 1;
    }
  }

  const png = encodePng(rgb, width, height, { level: options.pngLevel ?? 1 });
  // Conservative VLM visual token estimate (~1000-1500 for 1600x900)
  const estimatedVisualTokens = Math.round((width * height) / 1100);

  return {
    png,
    width,
    height,
    grid,
    cellCount: selected.length,
    wastedBlackCells: 0,
    estimatedVisualTokens,
    changeIndex,
    ...BASE_FLAGS,
  };
}

/**
 * contact_sheet_vlm:
 * Event-driven two-stage VLM scheduler with hard call budget (<= 2 VLM calls per video).
 */
export async function runTwoStageContactSheetVlm({
  candidates = [],
  vlmClient,
  lenses = ['fact_summary'],
  enableStage2Zoom = true,
  maxVlmCalls = 2,
  stage1Options = {},
  stage2Options = {},
  dedupOptions = {},
} = {}) {
  const callCap = Math.min(2, Math.max(1, maxVlmCalls));
  const deduped = await visualSemanticDedup(candidates, dedupOptions);
  const stage1Sheet = await composeContactSheet(deduped.kept, {
    maxCols: 5,
    maxRows: 5,
    width: stage1Options.width ?? 1600,
    height: stage1Options.height ?? 900,
    ...stage1Options,
  });

  let vlmCalls = 0;
  let totalVisualTokens = 0;
  let stage1Response = null;
  let stage2Sheet = null;
  let stage2Response = null;

  if (stage1Sheet.cellCount > 0 && vlmClient && vlmCalls < callCap) {
    vlmCalls += 1;
    totalVisualTokens += stage1Sheet.estimatedVisualTokens;
    stage1Response = await vlmClient.analyze({
      stage: 1,
      lenses,
      sheet: stage1Sheet,
      changeIndex: stage1Sheet.changeIndex,
    });
  }

  // Stage 2: optional on-demand 2x2 / 1x2 high-res zoom (max 1 call)
  if (enableStage2Zoom && vlmClient && vlmCalls < callCap && stage1Sheet.cellCount > 0) {
    const requestedCellIds = Array.isArray(stage1Response?.zoomCellIds) ? stage1Response.zoomCellIds : [];
    const zoomFrames = [];
    const picked = new Set();

    for (const cid of requestedCellIds) {
      const idx = cid - 1;
      if (idx >= 0 && idx < deduped.kept.length && !picked.has(idx)) {
        zoomFrames.push(deduped.kept[idx]);
        picked.add(idx);
      }
      if (zoomFrames.length >= 4) break;
    }

    if (zoomFrames.length < 4) {
      for (let i = 0; i < deduped.kept.length && zoomFrames.length < 4; i += 1) {
        const f = deduped.kept[i];
        if (!picked.has(i) && (f.needsZoom || f.eventKind === 'transition_pair' || f.eventKind === 'in_scene_text')) {
          zoomFrames.push(f);
          picked.add(i);
        }
      }
    }

    if (zoomFrames.length > 0) {
      stage2Sheet = await composeContactSheet(zoomFrames, {
        maxCols: 2,
        maxRows: 2,
        width: stage2Options.width ?? 1280,
        height: stage2Options.height ?? 720,
        ...stage2Options,
      });
      vlmCalls += 1;
      totalVisualTokens += stage2Sheet.estimatedVisualTokens;
      stage2Response = await vlmClient.analyze({
        stage: 2,
        lenses,
        sheet: stage2Sheet,
        changeIndex: stage2Sheet.changeIndex,
      });
    }
  }

  return {
    vlmCalls,
    maxVlmCalls: callCap,
    totalVisualTokens,
    dedupCount: deduped.dedupCount,
    stage1: {
      grid: stage1Sheet.grid,
      cellCount: stage1Sheet.cellCount,
      wastedBlackCells: stage1Sheet.wastedBlackCells,
      changeIndex: stage1Sheet.changeIndex,
      response: stage1Response ? { ...stage1Response, ...BASE_FLAGS } : null,
    },
    stage2: stage2Sheet
      ? {
          grid: stage2Sheet.grid,
          cellCount: stage2Sheet.cellCount,
          wastedBlackCells: stage2Sheet.wastedBlackCells,
          changeIndex: stage2Sheet.changeIndex,
          response: stage2Response ? { ...stage2Response, ...BASE_FLAGS } : null,
        }
      : null,
    ...BASE_FLAGS,
  };
}
