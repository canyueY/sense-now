import { applyPostAsrLexicon } from './evolution/asr-lexicon.js';
import { generateSuggestedTermCorrections } from './evolution/term-suggester.js';
import {
  detectShotBoundaries,
  detectIntraShotInflections,
  extractTransitionPairs,
  splitUiaOcrRegions,
  analyzeAudioRhythmMood,
  analyzeDanmaku,
  sampleTopComments,
} from './primitives/index.js';
import { runTwoStageContactSheetVlm } from './visual/index.js';
import { runWorkLookupPipeline } from './enrichment/index.js';

const BASE_FLAGS = Object.freeze({ origin_verified: false, claim_confidence_delta: 0 });

/**
 * Unified Phase E (E1 + E2 + E3) end-to-end reading, summary, enrichment, and playbook pipeline.
 */
export async function runPhaseEPipeline({
  videoKey = 'file:unknown',
  rootSourceId = null,
  frames = [],
  wavBuffer = null,
  audioInput = null,
  utterances = [],
  ocrBoxes = [],
  frameSize = { width: 1920, height: 1080 },
  danmaku = [],
  comments = [],
  localClues = {},
  priorLexicon = [],
  activeLexiconRules = [],
  vlmClient = null,
  traceMoeClient = null,
  webLookupClient = null,
  profileStore = null,
  playbookEngine = null,
  enrichmentMode = 'confirm_after_summary',
  mountArtDirectionLens = false,
  domainOverride = null,
  sceneHint = null,
  preferredPlaybookId = null,
  stage1Options = {},
  stage2Options = {},
} = {}) {
  const startedAt = Date.now();
  const root = rootSourceId ?? `sense-now:${videoKey}`;

  // 1. E2 Local Visual, Audio, and Crowd Primitives
  const shotResult = await detectShotBoundaries(frames);
  const inflections = detectIntraShotInflections(frames, shotResult.shots);
  const transitionPairs = extractTransitionPairs(frames, shotResult.boundaries);
  const ocrSplit = splitUiaOcrRegions(ocrBoxes, frameSize, { asrUtterances: utterances });
  const audioResult = (wavBuffer || audioInput) ? analyzeAudioRhythmMood(wavBuffer ?? audioInput) : null;
  const danmakuResult = danmaku.length ? analyzeDanmaku(danmaku) : null;
  const commentsResult = comments.length ? sampleTopComments(comments) : null;

  // 2. E3 Playbook Selection from real audiovisual features
  const durationSec = frames.length >= 2
    ? Math.max(1, ((frames.at(-1).timestampMs ?? 0) - (frames[0].timestampMs ?? 0)) / 1000)
    : (audioResult?.durationMs ? Math.max(1, audioResult.durationMs / 1000) : 1);
  const cutsPerMin = Number(((shotResult.boundaries.length / durationSec) * 60).toFixed(2));
  const speechMs = utterances.reduce((sum, u) => sum + Math.max(0, (u.endMs ?? u.startMs ?? 0) - (u.startMs ?? 0)), 0);
  const speechDensity = Number(Math.min(1, speechMs / (durationSec * 1000)).toFixed(3));
  const hasProductUiText = ocrSplit.in_scene_text.length > 0;
  const hasSwellsOrFades = Boolean((audioResult?.swells?.length ?? 0) > 0 || (audioResult?.fades?.length ?? 0) > 0);

  const selection = playbookEngine
    ? playbookEngine.selectPlaybook(
        {
          bpm: audioResult?.bpm ?? 0,
          cutsPerMin,
          speechDensity,
          hasProductUiText,
          hasSwellsOrFades,
          sceneHint,
          preferredPlaybookId,
        },
        { mountArtDirectionLens, domainOverride },
      )
    : null;

  const playbook = selection?.playbook ?? null;
  const effectiveEnrichmentMode = enrichmentMode ?? playbook?.enrichmentMode ?? 'confirm_after_summary';

  // 3. E1 Post-ASR Pinyin Lexicon & Summary-Time Term Suggestions
  const postAsr = applyPostAsrLexicon(utterances, activeLexiconRules);
  const visualTextsForTerms = [
    ...ocrSplit.in_scene_text.map((b) => ({ channel: b.channel ?? 'ocr', framePtsMs: b.timestampMs, text: b.text })),
    ...ocrSplit.subtitle_band.map((b) => ({ channel: b.channel ?? 'ocr', framePtsMs: b.timestampMs, text: b.text })),
  ];
  const suggested_term_corrections = generateSuggestedTermCorrections({
    utterances: postAsr.utterances,
    visualTexts: visualTextsForTerms,
    priorLexicon,
    existingRules: activeLexiconRules,
  });

  // 4. Build change-driven candidate frames for E3 Two-Stage Contact Sheet VLM
  const candidateMap = new Map();
  const addFrame = (frameIndex, eventKind, extra = {}) => {
    const f = frames[frameIndex];
    if (!f) return;
    if (!candidateMap.has(frameIndex)) {
      candidateMap.set(frameIndex, { ...f, id: f.id ?? `f_${frameIndex}`, eventKind, ...extra });
    } else if (extra.needsZoom) {
      candidateMap.get(frameIndex).needsZoom = true;
    }
  };

  if (frames.length) addFrame(0, 'shot_boundary', { shotId: shotResult.shots[0]?.shotId });
  for (const b of shotResult.boundaries) {
    addFrame(b.frameIndex, 'shot_boundary', { shotId: `cut_${b.frameIndex}` });
  }
  for (const tp of transitionPairs) {
    addFrame(tp.tailFrame.frameIndex, 'transition_pair', { needsZoom: true });
    addFrame(tp.headFrame.frameIndex, 'transition_pair', { needsZoom: true });
  }
  for (const inf of inflections) {
    addFrame(inf.frameIndex, 'intra_shot_inflection', { shotId: inf.shotId });
  }
  if (danmakuResult?.highlightPeaks?.length && frames.length) {
    for (const peak of danmakuResult.highlightPeaks) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < frames.length; i += 1) {
        const d = Math.abs((frames[i].timestampMs ?? 0) - peak.startMs);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      addFrame(bestIdx, 'danmaku_peak');
    }
  }
  if (audioResult?.beatPeaks?.length && frames.length) {
    for (const beat of audioResult.beatPeaks.filter((p) => p.kind === 'strong').slice(0, 8)) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < frames.length; i += 1) {
        const d = Math.abs((frames[i].timestampMs ?? 0) - beat.timestampMs);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      addFrame(bestIdx, 'beat_peak');
    }
  }

  const orderedCandidates = [...candidateMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, frame]) => frame);

  const vlmResult = await runTwoStageContactSheetVlm({
    candidates: orderedCandidates,
    vlmClient,
    lenses: playbook?.lenses ?? ['fact_summary'],
    enableStage2Zoom: playbook?.vlmPolicy?.enableStage2Zoom ?? true,
    maxVlmCalls: playbook?.vlmPolicy?.maxCalls ?? 2,
    stage1Options,
    stage2Options,
  });

  // 5. E3 Tiered Work Lookup & External Work Profile Card Cache
  const mergedClues = {
    ...localClues,
    workListClues: [
      ...(localClues.workListClues ?? []),
      ...(commentsResult?.workListClues ?? []),
    ],
    crowdConsensus: [
      ...(localClues.crowdConsensus ?? []),
      ...(danmakuResult?.tiers?.crowd_consensus ?? []),
    ],
  };

  const enrichment = await runWorkLookupPipeline({
    localClues: mergedClues,
    representativeFrames: orderedCandidates.slice(0, 2),
    profileStore,
    traceMoeClient,
    webLookupClient,
    enrichmentMode: effectiveEnrichmentMode,
    maxLookupsPerVideo: playbook?.costBudget?.maxWebLookups ?? 2,
  });

  const elapsedMs = Date.now() - startedAt;
  if (playbookEngine && playbook) {
    playbookEngine.recordCostLedger(`run_${videoKey}`, {
      playbookId: playbook.id,
      version: playbook.version,
      vlmCalls: vlmResult.vlmCalls,
      visualTokens: vlmResult.totalVisualTokens,
      commentTokens: commentsResult?.estimatedTokens ?? 0,
      webLookups: enrichment.networkCalls,
      elapsedMs,
    });
  }

  const rawFrameCount = frames.length;
  const stage1Cells = vlmResult.stage1.cellCount;
  const compressionRatio = rawFrameCount > 0
    ? Number((1 - stage1Cells / rawFrameCount).toFixed(4))
    : 0;

  return {
    videoKey,
    root_source_id: root,
    features: { durationSec: Number(durationSec.toFixed(2)), cutsPerMin, speechDensity, bpm: audioResult?.bpm ?? null, hasProductUiText, hasSwellsOrFades },
    playbook: selection,
    e1: { postAsr, suggested_term_corrections },
    e2: {
      shotCount: shotResult.shots.length,
      boundaryCount: shotResult.boundaries.length,
      inflectionCount: inflections.length,
      transitionPairCount: transitionPairs.length,
      ocrSplit,
      audio: audioResult,
      danmaku: danmakuResult,
      comments: commentsResult,
    },
    e3: {
      rawFrameCount,
      changeCandidateCount: orderedCandidates.length,
      stage1Cells,
      compressionRatio,
      vlm: vlmResult,
      enrichment,
    },
    elapsedMs,
    ...BASE_FLAGS,
  };
}
