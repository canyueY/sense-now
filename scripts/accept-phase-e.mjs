import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { encodePng } from '../src/png.js';
import { buildCapturePacket } from '../src/mnemosyne.js';
import { contentHash, videoKeyOf } from '../src/video-index/ids.js';
import { MnemosyneNativeAdapter } from '../src/memory-sinks/mnemosyne-native.js';
import { ExternalJsonlExportAdapter } from '../src/memory-sinks/jsonl-export.js';
import { createCaptureEvolution } from '../src/evolution/capture-evolution.js';
import { createAsrLexiconCorrector } from '../src/evolution/asr-lexicon.js';
import { ExternalWorkProfileStore, confirmWorkLookups } from '../src/enrichment/index.js';
import { PlaybookEngine } from '../src/playbooks/index.js';
import { runPhaseEPipeline } from '../src/phase-e-pipeline.js';

const workDir = process.env.SN_ACCEPT_DIR;
const coreUrl = process.env.SN_ACCEPT_URL;
const agentToken = process.env.SN_ACCEPT_TOKEN;
const fixtureJson = process.env.SN_PHASE_E_FIXTURES;
assert.ok(workDir && coreUrl && agentToken && fixtureJson, 'missing acceptance env vars');

const fixtures = JSON.parse(readFileSync(fixtureJson, 'utf8'));

function loadRawRgbFrames(rawPath, width, height, fps) {
  const buf = readFileSync(rawPath);
  const frameBytes = width * height * 3;
  const count = Math.floor(buf.length / frameBytes);
  const frames = [];
  for (let i = 0; i < count; i += 1) {
    const slice = buf.subarray(i * frameBytes, (i + 1) * frameBytes);
    frames.push({
      id: `f_${i}`,
      width,
      height,
      channels: 3,
      timestampMs: Math.round((i / fps) * 1000),
      data: slice,
    });
  }
  return frames;
}

function makeSyntheticFrame(id, r, g, b, timestampMs) {
  const width = 48;
  const height = 36;
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 3;
      const stripe = ((x + y) % 9 === 0) ? 24 : 0;
      data[o] = Math.min(255, r + stripe);
      data[o + 1] = Math.min(255, g + (x > 24 ? 18 : 0));
      data[o + 2] = Math.min(255, b + (y > 18 ? 18 : 0));
    }
  }
  return { id, width, height, channels: 3, timestampMs, data };
}

function makeFakeVlm() {
  return {
    async analyze({ stage, sheet, lenses }) {
      return {
        summary: `deterministic_vlm_stage_${stage}_${sheet.grid.label}_${lenses.join('+')}`,
        zoomCellIds: stage === 1 && sheet.cellCount >= 2 ? [1, Math.min(2, sheet.cellCount)] : [],
      };
    },
  };
}

const nativeSink = new MnemosyneNativeAdapter({
  baseUrl: coreUrl,
  agentId: 'phase-e-plugin',
  agentToken,
  bankId: 'phase-e-test',
  scope: 'capture/phase-e',
});
const jsonlSink = new ExternalJsonlExportAdapter({ file: join(workDir, 'phase-e-export.jsonl') });
const evolution = createCaptureEvolution({ databaseFile: join(workDir, 'phase-e-evo.db') });
const profileStore = new ExternalWorkProfileStore({ storeFile: join(workDir, 'work-profiles.json') });
const playbookEngine = new PlaybookEngine();

try {
  // 1. Real Video 1: SenseNow V3 Technical Walkthrough (real decoded frames + real WAV)
  const v3Frames = loadRawRgbFrames(fixtures.v3.rawRgbPath, fixtures.v3.width, fixtures.v3.height, fixtures.v3.fps);
  const v3Wav = readFileSync(fixtures.v3.wavPath);
  const v3Res = await runPhaseEPipeline({
    videoKey: 'file:sensenow-v3',
    frames: v3Frames,
    wavBuffer: v3Wav,
    utterances: [
      { startMs: 12000, endMs: 18000, text: '今天演示尼莫西妮配合塔洋算法实现证据闭合检索' },
      { startMs: 25000, endMs: 32000, text: '系统严格遵守效用不等于真值的核心不变量' },
    ],
    ocrBoxes: [
      { text: 'Mnemosyne Evidence-Closure Retrieval', bbox: [180, 120, 1200, 190], timestampMs: 15000, channel: 'ocr' },
      { text: 'Tarjan SCC Graph Verification', bbox: [180, 220, 980, 280], timestampMs: 15500, channel: 'ocr' },
      { text: '今天演示尼莫西妮配合塔洋算法', bbox: [320, 930, 1600, 1010], timestampMs: 15000, channel: 'ocr' },
    ],
    priorLexicon: ['WASAPI'],
    vlmClient: makeFakeVlm(),
    profileStore,
    playbookEngine,
    sceneHint: 'tech_tutorial',
    stage1Options: { width: 640, height: 360 },
    stage2Options: { width: 480, height: 270 },
  });

  // Verify E1 term suggestions stay PROPOSED until explicitly confirmed, then activate
  const mnemoSug = v3Res.e1.suggested_term_corrections.find((s) => s.suggested === 'Mnemosyne');
  assert.ok(mnemoSug && mnemoSug.status === 'PROPOSED' && mnemoSug.origin_verified === false);
  evolution.confirmTermCorrection({
    suggestion: mnemoSug,
    userConfirmed: true,
    decisionMeta: { rootSourceId: v3Res.root_source_id, appOrChannel: 'file' },
  });
  await evolution.operate('evolve_policy', {}, null);
  const primedAfterE1 = await evolution.prime({ appOrChannel: 'file' }, null, 'file');
  assert.equal(primedAfterE1.initialPrompt, ''); // Chinese Whisper initial_prompt stays off
  const postFix = createAsrLexiconCorrector(primedAfterE1.lexicon)({
    startMs: 1000, endMs: 3000, text: '再次测试尼莫西尼后处理纠偏',
  });
  assert.equal(postFix.text, '再次测试Mnemosyne后处理纠偏');

  // 2. Real Video 2: EndfieldHUD Artistic PV / Product Teaser (real decoded frames + real WAV)
  const pvFrames = loadRawRgbFrames(fixtures.pv.rawRgbPath, fixtures.pv.width, fixtures.pv.height, fixtures.pv.fps);
  const pvWav = readFileSync(fixtures.pv.wavPath);
  const pvRes = await runPhaseEPipeline({
    videoKey: 'file:endfield-hud-pv',
    frames: pvFrames,
    wavBuffer: pvWav,
    ocrBoxes: [
      { text: 'ENDFIELD HUD // MODULE PRE-LINK', bbox: [140, 180, 820, 250], timestampMs: 5000, channel: 'ocr', angleDeg: 8 },
    ],
    vlmClient: makeFakeVlm(),
    profileStore,
    playbookEngine,
    mountArtDirectionLens: true,
    stage1Options: { width: 640, height: 360 },
    stage2Options: { width: 480, height: 270 },
  });
  assert.equal(pvRes.playbook.playbook.id, 'product_teaser_v1');
  assert.ok(pvRes.playbook.playbook.lenses.includes('art_direction_lens'));
  assert.equal(pvRes.e3.vlm.stage1.wastedBlackCells, 0);
  assert.ok(pvRes.e3.vlm.vlmCalls <= 2);

  // 3. Synthetic AMV Action + AMV Lyrical (covers remaining 2 seed playbooks, danmaku 3-tier, Mode B & 0-network reuse)
  let webLookupCalls = 0;
  const fakeWeb = {
    async lookupWork({ title }) {
      webLookupCalls += 1;
      return {
        canonicalTitle: title,
        aliases: ['Violet Evergarden'],
        summary: '自动手记人偶题材经典动画作品。',
        themes: ['书信', '治愈', '告别'],
      };
    },
  };
  const amvFrames = Array.from({ length: 12 }, (_, i) =>
    makeSyntheticFrame(`amv_${i}`, (i * 53) % 230, (i * 97) % 230, (i * 131) % 230, i * 1000),
  );
  const amvDanmaku = [
    ...Array.from({ length: 5 }, (_, i) => ({ userId: 'bot_1', timeMs: 1000 + i * 200, text: '水军刷屏推广' })),
    { userId: 'u1', timeMs: 5100, text: '出处《紫罗兰永恒花园》' },
    { userId: 'u2', timeMs: 5200, text: '出处《紫罗兰永恒花园》' },
    { userId: 'u3', timeMs: 5300, text: '出处《紫罗兰永恒花园》' },
    { userId: 'm1', timeMs: 5150, text: '泪目了' },
    { userId: 'm2', timeMs: 5250, text: '燃起来了神转场' },
    { userId: 'c1', timeMs: 8000, text: '听说这是AI假的吧' },
  ];
  const amvComments = [
    { isPinned: true, likes: 3200, text: '片单：00:05 《紫罗兰永恒花园》\nBGM: Violet Snow' },
    ...Array.from({ length: 18 }, (_, i) => ({ isPinned: false, likes: 500 - i * 10, text: `热评${i}: 00:0${i % 9} 情绪转场太绝了。`.repeat(4) })),
  ];

  // Video A (AMV Action): Mode B -> 0 web calls before confirmation
  const amvAction = await runPhaseEPipeline({
    videoKey: 'file:amv-action-1',
    frames: amvFrames,
    danmaku: amvDanmaku,
    comments: amvComments,
    vlmClient: makeFakeVlm(),
    webLookupClient: fakeWeb,
    profileStore,
    playbookEngine,
    sceneHint: 'anime_amv_action',
    stage1Options: { width: 480, height: 270 },
    stage2Options: { width: 320, height: 180 },
  });
  assert.equal(amvAction.playbook.playbook.id, 'anime_amv_action_v1');
  assert.equal(amvAction.e3.enrichment.networkCalls, 0);
  assert.equal(webLookupCalls, 0);
  assert.ok(amvAction.e2.danmaku.spamFilteredCount >= 4);
  assert.equal(amvAction.e2.danmaku.tiers.crowd_consensus.length, 1);
  assert.ok(amvAction.e2.comments.estimatedTokens <= 400);

  // User confirms work lookup -> 1 web call, cached as external_reference
  const confirmedWork = await confirmWorkLookups({
    suggestions: amvAction.e3.enrichment.suggested_work_lookups,
    userConfirmed: true,
    webLookupClient: fakeWeb,
    profileStore,
  });
  assert.equal(confirmedWork.networkCalls, 1);
  assert.equal(webLookupCalls, 1);
  assert.equal(confirmedWork.fetchedCards[0].origin_verified, false);
  assert.equal(confirmedWork.fetchedCards[0].source_kind, 'external_reference');

  // Video B (AMV Lyrical): same work appears again -> 0 network calls, direct WorkProfileStore recall!
  const amvLyrical = await runPhaseEPipeline({
    videoKey: 'file:amv-lyrical-2',
    frames: amvFrames.slice(0, 5),
    localClues: { explicitTitles: ['Violet Evergarden'] },
    vlmClient: makeFakeVlm(),
    webLookupClient: fakeWeb,
    profileStore,
    playbookEngine,
    sceneHint: 'anime_amv_lyrical',
    stage1Options: { width: 480, height: 270 },
  });
  assert.equal(amvLyrical.playbook.playbook.id, 'anime_amv_lyrical_v1');
  assert.equal(amvLyrical.e3.vlm.stage1.grid.label, '2x3');
  assert.equal(amvLyrical.e3.vlm.stage1.wastedBlackCells, 0);
  assert.equal(amvLyrical.e3.enrichment.networkCalls, 0);
  assert.equal(webLookupCalls, 1); // still 1 -> 0 new web calls!
  assert.equal(amvLyrical.e3.enrichment.recalledCards.length, 1);

  // 4. Real Isolated Core Write (multi-sink) + Revocation STALE + Playbook Taint Cleanup + Tombstone + 100% Atomic Rollback
  const sampleFrame = pvFrames[0];
  const samplePng = encodePng(sampleFrame.data, sampleFrame.width, sampleFrame.height, { level: 1 });
  const pvVideoKey = videoKeyOf({ kind: 'file', path: fixtures.pv.videoPath });
  const pvRoot = `sense-now:${pvVideoKey}`;
  const indexDir = join(workDir, 'pv-index');
  mkdirSync(indexDir, { recursive: true });
  writeFileSync(join(indexDir, 'pv_frame_0.png'), samplePng);
  const pvStat = statSync(fixtures.pv.videoPath);
  const pvIndex = {
    manifest: { indexVersion: 'e4-r1' },
    metadata: {
      path: fixtures.pv.videoPath,
      size: pvStat.size,
      mtimeMs: pvStat.mtimeMs,
      title: 'EndfieldHUD PV',
      fingerprint: contentHash(`${fixtures.pv.videoPath}|${pvStat.size}|${pvStat.mtimeMs}`),
    },
  };
  const pvEvidence = [
    {
      evidenceId: 'EVID_pv_0',
      kind: 'frame',
      startMs: 0,
      endMs: 0,
      contentHash: contentHash(samplePng),
      sourceFile: 'pv_frame_0.png',
      ref: `evidence://${pvVideoKey}/frame/EVID_pv_0`,
      provenance: { root_source_id: pvRoot, region: { width: sampleFrame.width, height: sampleFrame.height } },
    },
  ];
  const pvEngine = {
    loadQueryableIndex: () => ({ ok: true, index: pvIndex }),
    getEvidence: ({ evidenceIds }) => ({ ok: true, evidence: pvEvidence.filter((e) => evidenceIds.includes(e.evidenceId)) }),
    store: { videoDir: () => indexDir, resolveEvidenceFile: (_, f) => join(indexDir, f) },
  };
  const packet = await buildCapturePacket(pvEngine, {
    videoKey: pvVideoKey,
    evidenceIds: ['EVID_pv_0'],
    userConfirmed: true,
    idempotencyKey: 'phase-e-pv-cap-1',
  });

  const auth = { userConfirmed: true };
  const coreReceipt = await nativeSink.emitPacket(packet, auth);
  const jsonlReceipt = await jsonlSink.emitPacket(packet, auth);
  assert.equal(coreReceipt.saved, true);
  assert.equal(jsonlReceipt.saved, true);
  assert.equal(coreReceipt.origin_verified, false);
  assert.equal(coreReceipt.claim_confidence_delta, 0);

  // Evolve playbook with provenance pointing to pvRoot, then test Tombstone + Taint Cleanup + Rollback
  const pbV1Hash = playbookEngine.snapshotHash('product_teaser_v1', 'v1');
  playbookEngine.evolvePlaybook(
    'product_teaser_v1',
    { rules: { pv_taint_rule: { weight: 1.4 }, pv_manual_revert: { weight: 0.3 } } },
    { triggerDecisionIds: ['dec_pv_1'], sourceRootIds: [pvRoot] },
  );
  playbookEngine.revertPlaybookRule('product_teaser_v1', 'pv_manual_revert', { userConfirmed: true });
  // Attempt to resurrect tombstoned rule
  playbookEngine.evolvePlaybook(
    'product_teaser_v1',
    { rules: { pv_manual_revert: { weight: 0.9 } } },
    { triggerDecisionIds: ['dec_pv_2'], sourceRootIds: ['sense-now:other'] },
  );
  const tombstonedResurrected = Object.hasOwn(playbookEngine.getPlaybook('product_teaser_v1').rules, 'pv_manual_revert');
  assert.equal(tombstonedResurrected, false);

  // Revoke pvRoot on REAL Core -> pullRevokedSources -> cleanupTaintedPlaybooks
  const revRes = await nativeSink.revokeSource(pvRoot, { ...auth, reason: 'phase_e_revocation_test' });
  assert.equal(revRes.stalePropagated, true);
  const pulled = await nativeSink.pullRevokedSources();
  assert.ok(pulled.revokedRootSourceIds.includes(pvRoot));

  const taintRes = playbookEngine.cleanupTaintedPlaybooks(pulled.revokedRootSourceIds);
  assert.equal(taintRes.totalCleanedRules, 1);
  assert.equal(Object.hasOwn(playbookEngine.getPlaybook('product_teaser_v1').rules, 'pv_taint_rule'), false);

  // Atomic rollback to v1 -> 100% SHA-256 identical
  const rollbackRes = playbookEngine.rollbackPlaybook('product_teaser_v1', 'v1', { userConfirmed: true });
  assert.equal(rollbackRes.sha256, pbV1Hash);

  // Verify Core capture reread returns 403 after revocation
  await assert.rejects(nativeSink.read({ runId: coreReceipt.run_id }), { status: 403, code: 'capture_revoked' });

  console.log(JSON.stringify({
    ok: true,
    v3: {
      sha256: fixtures.v3.sha256,
      rawFrames2fps: v3Res.e3.rawFrameCount,
      changeCandidates: v3Res.e3.changeCandidateCount,
      stage1Grid: v3Res.e3.vlm.stage1.grid.label,
      stage1Cells: v3Res.e3.stage1Cells,
      wastedBlackCells: v3Res.e3.vlm.stage1.wastedBlackCells,
      compressionRatio: v3Res.e3.compressionRatio,
      vlmCalls: v3Res.e3.vlm.vlmCalls,
      visualTokens: v3Res.e3.vlm.totalVisualTokens,
      shots: v3Res.e2.shotCount,
      boundaries: v3Res.e2.boundaryCount,
      audioBpm: v3Res.e2.audio?.bpm ?? null,
      e1Suggestions: v3Res.e1.suggested_term_corrections.length,
      e1PostAsrFixed: postFix.text,
      playbookId: v3Res.playbook.playbook.id,
    },
    pv: {
      sha256: fixtures.pv.sha256,
      rawFrames2fps: pvRes.e3.rawFrameCount,
      changeCandidates: pvRes.e3.changeCandidateCount,
      stage1Grid: pvRes.e3.vlm.stage1.grid.label,
      stage1Cells: pvRes.e3.stage1Cells,
      stage2Grid: pvRes.e3.vlm.stage2?.grid?.label ?? null,
      wastedBlackCells: pvRes.e3.vlm.stage1.wastedBlackCells,
      compressionRatio: pvRes.e3.compressionRatio,
      vlmCalls: pvRes.e3.vlm.vlmCalls,
      visualTokens: pvRes.e3.vlm.totalVisualTokens,
      shots: pvRes.e2.shotCount,
      boundaries: pvRes.e2.boundaryCount,
      transitionPairs: pvRes.e2.transitionPairCount,
      inflections: pvRes.e2.inflectionCount,
      audioBpm: pvRes.e2.audio?.bpm ?? null,
      beatPeaks: pvRes.e2.audio?.beatPeaks?.length ?? 0,
      swells: pvRes.e2.audio?.swells?.length ?? 0,
      pauses: pvRes.e2.audio?.pauses?.length ?? 0,
      playbookId: pvRes.playbook.playbook.id,
      lenses: pvRes.playbook.playbook.lenses,
    },
    amvReuse: {
      actionPlaybook: amvAction.playbook.playbook.id,
      lyricalPlaybook: amvLyrical.playbook.playbook.id,
      lyricalGrid: amvLyrical.e3.vlm.stage1.grid.label,
      modeBPreConfirmWebCalls: amvAction.e3.enrichment.networkCalls,
      postConfirmWebCalls: confirmedWork.networkCalls,
      secondVideoReuseWebCalls: amvLyrical.e3.enrichment.networkCalls,
      recalledCardsCount: amvLyrical.e3.enrichment.recalledCards.length,
      danmakuSpamFiltered: amvAction.e2.danmaku.spamFilteredCount,
      danmakuConsensusCount: amvAction.e2.danmaku.tiers.crowd_consensus.length,
      commentsEstimatedTokens: amvAction.e2.comments.estimatedTokens,
    },
    coreGovernance: {
      rootSourceId: pvRoot,
      runId: coreReceipt.run_id,
      claimId: coreReceipt.claim_id,
      jsonlSaved: jsonlReceipt.saved,
      rereadStatusAfterRevoke: 403,
      taintCleanedRules: taintRes.totalCleanedRules,
      tombstonedResurrected,
      rollbackByteIdentical: rollbackRes.sha256 === pbV1Hash,
    },
  }, null, 2));
} finally {
  evolution.close();
}
