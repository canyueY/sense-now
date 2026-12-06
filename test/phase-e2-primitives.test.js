import test from 'node:test';
import assert from 'node:assert/strict';

import {
  blockDiffMotionComp,
  detectShotBoundaries,
  detectIntraShotInflections,
  extractTransitionPairs,
  splitUiaOcrRegions,
  analyzeAudioRhythmMood,
  analyzeDanmaku,
  sampleTopComments,
  estimateTokens,
} from '../src/primitives/index.js';

function makeFrame(width, height, timestampMs, painter) {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = painter(x, y);
      const o = (y * width + x) * 3;
      data[o] = Math.max(0, Math.min(255, Math.round(r)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }
  return { width, height, channels: 3, timestampMs, data };
}

function makeSyntheticPcm16Wav(samples, sampleRate = 16000) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

test('E2 visual: block_diff_motion_comp suppresses pure camera pan and detects local subject motion', () => {
  const W = 64;
  const H = 48;
  // Textured checkerboard/stripe background so raw diff is high under pan
  const bg = (x, y) => {
    const v = ((Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0) ? 180 : 60;
    return [v, v, v];
  };

  const f0 = makeFrame(W, H, 0, (x, y) => bg(x, y));
  // Pure horizontal camera pan by +4px
  const fPan = makeFrame(W, H, 500, (x, y) => bg(x - 4, y));
  const panResult = blockDiffMotionComp(f0, fPan);
  assert.ok(panResult.rawDiff > 25, `expected high rawDiff, got ${panResult.rawDiff}`);
  assert.equal(panResult.globalShift.dx, 4);
  assert.equal(panResult.globalShift.dy, 0);
  assert.equal(panResult.panSuppressed, true);
  assert.equal(panResult.isLocalChange, false);
  assert.equal(panResult.classification, 'camera_pan');
  assert.equal(panResult.origin_verified, false);

  // Genuine local subject appearance (bright square in center)
  const fLocal = makeFrame(W, H, 1000, (x, y) => {
    if (x >= 20 && x < 44 && y >= 14 && y < 34) return [250, 250, 250];
    return bg(x, y);
  });
  const localResult = blockDiffMotionComp(f0, fLocal);
  assert.equal(localResult.panSuppressed, false);
  assert.equal(localResult.isLocalChange, true);
  assert.equal(localResult.classification, 'local_motion');
  assert.ok(localResult.activeBlocks.length > 0);
});

test('E2 visual: shot_boundary, transition_pair, and intra_shot_inflection on synthetic multi-shot fixture', async () => {
  const W = 48;
  const H = 36;
  const solid = (r, g, b) => () => [r, g, b];

  // Shot 0 (0..2500ms): blue scene with a lighting inflection at 1500ms
  // Shot 1 (3000..4500ms): warm red/orange scene (hard cut at frame 6)
  // Fade through black at frame 9 (4500ms) -> Shot 2 bright green at frame 10 (5000ms)
  const frames = [
    makeFrame(W, H, 0, solid(30, 60, 180)),
    makeFrame(W, H, 500, solid(32, 62, 182)),
    makeFrame(W, H, 1000, solid(31, 61, 181)),
    makeFrame(W, H, 1500, solid(65, 95, 220)), // intra-shot lighting shift (+~35 luma, same color family)
    makeFrame(W, H, 2000, solid(66, 96, 221)),
    makeFrame(W, H, 2500, solid(65, 95, 220)),
    makeFrame(W, H, 3000, solid(220, 60, 30)), // hard cut -> Shot 1
    makeFrame(W, H, 3500, solid(218, 58, 32)),
    makeFrame(W, H, 4000, solid(219, 59, 31)),
    makeFrame(W, H, 4500, solid(4, 4, 4)),     // fade to black
    makeFrame(W, H, 5000, solid(40, 200, 70)), // fade in -> Shot 2
    makeFrame(W, H, 5500, solid(42, 198, 72)),
  ];

  const shotRes = await detectShotBoundaries(frames);
  assert.ok(shotRes.boundaries.length >= 2, `expected >= 2 boundaries, got ${shotRes.boundaries.length}`);
  assert.ok(shotRes.boundaries.some((b) => b.frameIndex === 6 && b.kind === 'hard_cut'));
  assert.equal(shotRes.origin_verified, false);

  const pairs = extractTransitionPairs(frames, shotRes.boundaries);
  assert.equal(pairs.length, shotRes.boundaries.length);
  const cutPair = pairs.find((p) => p.headFrame.frameIndex === 6);
  assert.ok(cutPair);
  assert.equal(cutPair.tailFrame.frameIndex, 5);
  assert.equal(cutPair.tailFrame.timestampMs, 2500);
  assert.equal(cutPair.headFrame.timestampMs, 3000);
  assert.equal(cutPair.origin_verified, false);

  const inflections = detectIntraShotInflections(frames, shotRes.shots, { minShotMs: 1500, lightingDeltaThreshold: 20 });
  assert.ok(inflections.some((inf) => inf.frameIndex === 3 && inf.kind === 'lighting_shift'));
  assert.equal(inflections[0].origin_verified, false);

  // Pluggable TransNetV2 external detector interface
  const extRes = await detectShotBoundaries(frames, {
    detector: 'transnetv2',
    externalDetector: async () => ({
      detector: 'transnetv2',
      boundaries: [{ frameIndex: 6, timestampMs: 3000, score: 0.96, kind: 'hard_cut' }],
    }),
  });
  assert.equal(extRes.detector, 'transnetv2');
  assert.equal(extRes.shots.length, 2);
});

test('E2 visual: uia_ocr_split separates bottom subtitle band (with ASR dedup) from in_scene_text', () => {
  const boxes = [
    { text: '欢迎来到新世界', bbox: [400, 920, 1520, 1000], timestampMs: 12000, channel: 'ocr' },
    { text: '新消息：今晚八点见', bbox: [120, 220, 380, 290], timestampMs: 12100, channel: 'ocr', angleDeg: 14 },
    { text: '渋谷駅 出口 B', bbox: [1350, 140, 1620, 200], timestampMs: 12200, channel: 'ocr', angleDeg: 0 },
  ];
  const asrUtterances = [{ startMs: 11000, endMs: 13500, text: '欢迎来到新世界' }];

  const split = splitUiaOcrRegions(boxes, { width: 1920, height: 1080 }, { asrUtterances });
  assert.equal(split.subtitle_band.length, 1);
  assert.equal(split.subtitle_band[0].deduplicatedWithSpeech, true);
  assert.equal(split.deduplicatedSubtitleCount, 1);
  assert.equal(split.in_scene_text.length, 2);
  assert.equal(split.in_scene_text[0].text, '新消息：今晚八点见');
  assert.equal(split.in_scene_text[0].isTilted, true);
  assert.equal(split.in_scene_text[0].needsZoom, true);
  assert.equal(split.origin_verified, false);
});

test('E2 audio: audio_rhythm_mood extracts BPM, beats, swells, pauses, and coarse cues without library guessing', () => {
  const sr = 8000;
  const durationSec = 5;
  const samples = new Float32Array(sr * durationSec);

  // 0..3.0s: 120 BPM (every 0.5s) percussive bursts
  for (let beat = 0; beat < 6; beat += 1) {
    const start = Math.round(beat * 0.5 * sr);
    const amp = beat % 2 === 0 ? 0.9 : 0.45;
    for (let i = 0; i < Math.round(0.08 * sr) && start + i < samples.length; i += 1) {
      const env = Math.exp(-i / (0.02 * sr));
      samples[start + i] += amp * env * Math.sin(2 * Math.PI * 180 * (i / sr));
    }
  }
  // 3.0..3.5s: silence pause (already 0)
  // 3.5..4.8s: smooth RMS swell (warm low-mid sine)
  const swellStart = Math.round(3.5 * sr);
  const swellLen = Math.round(1.3 * sr);
  for (let i = 0; i < swellLen && swellStart + i < samples.length; i += 1) {
    const ramp = (i / swellLen) * 0.5;
    samples[swellStart + i] += ramp * Math.sin(2 * Math.PI * 220 * (i / sr));
  }

  const wav = makeSyntheticPcm16Wav(samples, sr);
  const res = analyzeAudioRhythmMood(wav);
  assert.ok(res.beatPeaks.length >= 4, `expected >= 4 beat peaks, got ${res.beatPeaks.length}`);
  assert.ok(res.bpm && res.bpm >= 105 && res.bpm <= 135, `expected ~120 BPM, got ${res.bpm}`);
  assert.ok(res.pauses.length >= 1, 'expected silence pause detected');
  assert.ok(res.swells.length >= 1, 'expected RMS swell detected');
  assert.ok(res.instrumentFamilyCues.length > 0);
  assert.equal(res.commercialLibraryGuessed, false);
  assert.equal(res.origin_verified, false);
  assert.equal(res.claim_confidence_delta, 0);
});

test('E2 crowd: danmaku_analyzer filters spam and outputs 3-tier credibility with crowd_signal flags', () => {
  const danmaku = [
    // Water-army spam: same user repeats identical text 6 times
    ...Array.from({ length: 6 }, (_, i) => ({ userId: 'spammer_1', timeMs: 2000 + i * 200, text: '刷屏广告加vx' })),
    // Multi-user consensus lore (4 distinct users)
    { userId: 'u1', timeMs: 10100, text: '出处《紫罗兰永恒花园》第10话' },
    { userId: 'u2', timeMs: 10200, text: '出处《紫罗兰永恒花园》第10话' },
    { userId: 'u3', timeMs: 10400, text: '出处《紫罗兰永恒花园》第10话' },
    { userId: 'u4', timeMs: 10600, text: '出处《紫罗兰永恒花园》第10话' },
    // Highlight peak of crowd mood at 10s
    { userId: 'm1', timeMs: 10150, text: '泪目了' },
    { userId: 'm2', timeMs: 10250, text: '泪目了' },
    { userId: 'm3', timeMs: 10350, text: '太燃了神转场' },
    { userId: 'm4', timeMs: 10450, text: '前方高能' },
    // Single-user unverified / controversial claim
    { userId: 'c1', timeMs: 15000, text: '听说这是AI生成的假的吧' },
    { userId: 'c2', timeMs: 20000, text: '出处《另一部冷门番》' },
  ];

  const res = analyzeDanmaku(danmaku);
  assert.equal(res.source_kind, 'crowd_signal');
  assert.equal(res.origin_verified, false);
  assert.equal(res.claim_confidence_delta, 0);
  assert.ok(res.spamFilteredCount >= 5, `expected >= 5 spam filtered, got ${res.spamFilteredCount}`);
  assert.ok(res.highlightPeaks.some((p) => p.startMs === 10000));

  assert.equal(res.tiers.crowd_consensus.length, 1);
  assert.equal(res.tiers.crowd_consensus[0].text, '出处《紫罗兰永恒花园》第10话');
  assert.equal(res.tiers.crowd_consensus[0].uniqueUsers, 4);
  assert.equal(res.tiers.crowd_consensus[0].origin_verified, false);

  assert.ok(res.tiers.crowd_mood.some((m) => m.text === '泪目了'));
  assert.ok(res.tiers.crowd_unverified.some((u) => u.text.includes('听说这是AI生成')));
  assert.ok(res.tiers.crowd_unverified.some((u) => u.text === '出处《另一部冷门番》'));

  for (const tierList of Object.values(res.tiers)) {
    for (const item of tierList) {
      assert.equal(item.source_kind, 'crowd_signal');
      assert.equal(item.origin_verified, false);
      assert.equal(item.claim_confidence_delta, 0);
    }
  }
});

test('E2 crowd: top_comments_sampler caps <= 400 tokens, extracts clues, and stamps crowd_signal', () => {
  const comments = [
    { isPinned: true, likes: 5000, text: '片单与BGM汇总：\n00:15 《紫罗兰永恒花园》\n01:20 《声之形》\nBGM: Violet Snow' },
    ...Array.from({ length: 20 }, (_, i) => ({
      isPinned: false,
      likes: 1000 - i * 30,
      text: `热评第${i + 1}条：00:${String(10 + i).padStart(2, '0')} 这里的动作卡点转场太绝了，配上弦乐渐变直接破防。`.repeat(3),
    })),
  ];

  const sampled = sampleTopComments(comments, { topK: 12, maxTokens: 400 });
  assert.equal(sampled.source_kind, 'crowd_signal');
  assert.equal(sampled.origin_verified, false);
  assert.equal(sampled.claim_confidence_delta, 0);
  assert.equal(sampled.pinnedCount, 1);
  assert.equal(sampled.hotCount, 12);
  assert.ok(sampled.timelineClues.length >= 2);
  assert.ok(sampled.bgmClues.length >= 1);
  assert.ok(sampled.workListClues.length >= 1);
  assert.ok(sampled.estimatedTokens <= 400, `expected <= 400 tokens, got ${sampled.estimatedTokens}`);
  assert.equal(estimateTokens(sampled.summaryText), sampled.estimatedTokens);
});
