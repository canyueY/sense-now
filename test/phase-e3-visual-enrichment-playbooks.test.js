import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  chooseAdaptiveGrid,
  composeContactSheet,
  runTwoStageContactSheetVlm,
  visualSemanticDedup,
  zhVisualTagger,
} from '../src/visual/index.js';
import {
  ExternalWorkProfileStore,
  runWorkLookupPipeline,
  confirmWorkLookups,
} from '../src/enrichment/index.js';
import { PlaybookEngine, SEED_PLAYBOOKS } from '../src/playbooks/index.js';

function makeColorFrame(id, r, g, b, extra = {}) {
  const width = 32;
  const height = 24;
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 3;
      const stripe = ((x + y) % 7 === 0) ? 20 : 0;
      data[o] = Math.min(255, r + stripe);
      data[o + 1] = Math.min(255, g + (x > 16 ? 15 : 0));
      data[o + 2] = Math.min(255, b + (y > 12 ? 15 : 0));
    }
  }
  return { id, width, height, channels: 3, timestampMs: extra.timestampMs ?? 0, data, ...extra };
}

test('E3 visual: semantic dedup + zh_visual_tagger + adaptive 5x5 / 2x3 (0 wasted black cells) + <=2 VLM calls', async () => {
  // 1. Semantic dedup drops near-identical frame in same shot and keeps higher-priority event
  const fA = makeColorFrame('fA', 40, 80, 200, { shotId: 's1', eventKind: 'sample', timestampMs: 1000 });
  const fB = makeColorFrame('fB', 40, 80, 200, { shotId: 's1', eventKind: 'in_scene_text', timestampMs: 1200, needsZoom: true });
  const fC = makeColorFrame('fC', 210, 50, 40, { shotId: 's2', eventKind: 'shot_boundary', timestampMs: 3000 });
  const dedup = await visualSemanticDedup([fA, fB, fC]);
  assert.equal(dedup.kept.length, 2);
  assert.equal(dedup.dedupCount, 1);
  assert.equal(dedup.kept[0].id, 'fB');
  assert.equal(dedup.origin_verified, false);

  const tagged = await zhVisualTagger(fA);
  assert.ok(tagged.tags.length >= 3 && tagged.tags.length <= 5, `expected 3-5 tags, got ${tagged.tags}`);
  assert.equal(tagged.origin_verified, false);

  // 2. 28 distinct frames -> Stage 1 caps at 5x5 (25 cells, 0 wasted black cells)
  const manyFrames = Array.from({ length: 28 }, (_, i) =>
    makeColorFrame(`k_${i}`, (i * 37) % 240, (i * 73) % 240, (i * 113) % 240, {
      shotId: `shot_${i}`,
      timestampMs: i * 1000,
      eventKind: i === 5 ? 'transition_pair' : (i === 10 ? 'in_scene_text' : 'shot_boundary'),
      needsZoom: i === 10,
    }),
  );

  const calls = [];
  const fakeVlm = {
    async analyze({ stage, sheet, lenses }) {
      calls.push({ stage, grid: sheet.grid.label, cells: sheet.cellCount, lenses });
      return {
        summary: stage === 1 ? 'stage1 global summary' : 'stage2 detail zoom',
        zoomCellIds: stage === 1 ? [6, 11] : [],
      };
    },
  };

  const twoStage = await runTwoStageContactSheetVlm({
    candidates: manyFrames,
    vlmClient: fakeVlm,
    lenses: ['match_cut_lens'],
    enableStage2Zoom: true,
    maxVlmCalls: 2,
    stage1Options: { width: 320, height: 180 },
    stage2Options: { width: 256, height: 144 },
  });

  assert.equal(twoStage.stage1.grid.label, '5x5');
  assert.equal(twoStage.stage1.cellCount, 25);
  assert.equal(twoStage.stage1.wastedBlackCells, 0);
  assert.ok(twoStage.stage2, 'expected stage 2 zoom sheet');
  assert.equal(twoStage.stage2.wastedBlackCells, 0);
  assert.ok(twoStage.vlmCalls <= 2, `expected <= 2 VLM calls, got ${twoStage.vlmCalls}`);
  assert.equal(twoStage.vlmCalls, 2);
  assert.equal(twoStage.origin_verified, false);
  assert.equal(twoStage.claim_confidence_delta, 0);
  assert.equal(twoStage.stage1.response.origin_verified, false);

  // 3. 5 frames -> shrinks to 2x3 with 0 wasted black cells and valid PNG signature
  const fiveSheet = await composeContactSheet(manyFrames.slice(0, 5), { width: 300, height: 160 });
  assert.equal(fiveSheet.grid.label, '2x3');
  assert.equal(fiveSheet.cellCount, 5);
  assert.equal(fiveSheet.wastedBlackCells, 0);
  assert.equal(chooseAdaptiveGrid(5).wastedBlackCells, 0);
  assert.equal(fiveSheet.png[0], 0x89);
  assert.equal(fiveSheet.png[1], 0x50);
  assert.equal(fiveSheet.png[2], 0x4e);
  assert.equal(fiveSheet.png[3], 0x47);
});

test('E3 enrichment: Mode B default makes 0 web calls before confirmation, then caches card for 0-network reuse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sensenow-e3-work-'));
  try {
    const store = new ExternalWorkProfileStore({ storeFile: join(dir, 'work-cards.json') });
    let webCalls = 0;
    const fakeWeb = {
      async lookupWork({ title }) {
        webCalls += 1;
        return {
          canonicalTitle: title,
          aliases: ['Violet Evergarden'],
          summary: '关于自动手记人偶与理解爱意的经典动画作品。',
          themes: ['书信', '治愈', '告别'],
        };
      },
    };

    // Video 1: default Mode B ('confirm_after_summary') -> 0 network calls, outputs PROPOSED
    const pass1 = await runWorkLookupPipeline({
      localClues: { workListClues: [{ text: '00:15 出处《紫罗兰永恒花园》' }] },
      profileStore: store,
      webLookupClient: fakeWeb,
    });
    assert.equal(pass1.enrichmentMode, 'confirm_after_summary');
    assert.equal(pass1.status, 'AWAITING_CONFIRMATION');
    assert.equal(pass1.networkCalls, 0);
    assert.equal(webCalls, 0);
    assert.equal(pass1.suggested_work_lookups.length, 1);
    assert.equal(pass1.suggested_work_lookups[0].status, 'PROPOSED');
    assert.equal(pass1.suggested_work_lookups[0].source_kind, 'external_reference');
    assert.equal(pass1.suggested_work_lookups[0].origin_verified, false);

    // Unconfirmed lookup MUST be rejected
    await assert.rejects(
      () => confirmWorkLookups({ suggestions: pass1.suggested_work_lookups, userConfirmed: false, webLookupClient: fakeWeb, profileStore: store }),
      /work_lookup_confirmation_required/,
    );
    assert.equal(webCalls, 0);

    // User confirms -> 1 web lookup, persisted as reusable External Work Profile Card
    const confirmed = await confirmWorkLookups({
      suggestions: pass1.suggested_work_lookups,
      userConfirmed: true,
      webLookupClient: fakeWeb,
      profileStore: store,
    });
    assert.equal(confirmed.networkCalls, 1);
    assert.equal(webCalls, 1);
    assert.equal(confirmed.fetchedCards.length, 1);
    assert.equal(confirmed.fetchedCards[0].source_kind, 'external_reference');
    assert.equal(confirmed.fetchedCards[0].origin_verified, false);
    assert.equal(confirmed.fetchedCards[0].claim_confidence_delta, 0);

    // Video 2: encounters the same work (even via English alias) -> 0 network calls, instant cache recall!
    const pass2 = await runWorkLookupPipeline({
      localClues: { explicitTitles: ['Violet Evergarden'] },
      profileStore: store,
      webLookupClient: fakeWeb,
    });
    assert.equal(pass2.status, 'CACHE_RECALLED');
    assert.equal(pass2.networkCalls, 0);
    assert.equal(webCalls, 1);
    assert.equal(pass2.recalledCards.length, 1);
    assert.equal(pass2.recalledCards[0].canonicalTitle, '紫罗兰永恒花园');
    assert.equal(pass2.recalledCards[0].source_kind, 'external_reference');
    assert.equal(pass2.recalledCards[0].origin_verified, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E3 enrichment: trace.moe-mcp receives 33-dim numeric features only (no raw image) & unconfirmed source is honest', async () => {
  const frame = makeColorFrame('tm_1', 100, 120, 180, { timestampMs: 5000 });
  let seenPayload = null;
  const fakeTraceMoe = {
    async searchByFeatures(payload) {
      seenPayload = payload;
      return null; // not found
    },
  };

  const res = await runWorkLookupPipeline({
    localClues: {},
    representativeFrames: [frame],
    traceMoeClient: fakeTraceMoe,
    enrichmentMode: 'confirm_after_summary',
  });
  assert.ok(seenPayload, 'expected trace.moe-mcp to be called');
  assert.equal(seenPayload.features.length, 33);
  assert.equal(seenPayload.rawImageOmitted, true);
  assert.equal('png' in seenPayload, false);
  assert.equal('imageBase64' in seenPayload, false);
  assert.equal(res.status, 'UNCONFIRMED_SOURCE');
  assert.equal(res.label, '未确认出处');
  assert.equal(res.origin_verified, false);
});

test('E3 playbooks: 4 seed playbooks, feature selection, WCD/PCD + CR-20, Tombstone, taint cleanup, and 100% atomic rollback', () => {
  assert.equal(SEED_PLAYBOOKS.length, 4);
  const engine = new PlaybookEngine();

  // Feature-based selection across all 4 archetypes
  const selTech = engine.selectPlaybook({ speechDensity: 0.7, cutsPerMin: 3 });
  assert.equal(selTech.playbook.id, 'tech_informational_v1');
  assert.equal(selTech.domain, 'WCD');

  const selAction = engine.selectPlaybook({ bpm: 145, cutsPerMin: 35, speechDensity: 0.1 });
  assert.equal(selAction.playbook.id, 'anime_amv_action_v1');
  assert.equal(selAction.domain, 'PCD');

  const selLyrical = engine.selectPlaybook({ bpm: 82, cutsPerMin: 10, speechDensity: 0.1, hasSwellsOrFades: true });
  assert.equal(selLyrical.playbook.id, 'anime_amv_lyrical_v1');
  assert.equal(selLyrical.domain, 'PCD');

  const selProduct = engine.selectPlaybook(
    { hasProductUiText: true, cutsPerMin: 14, speechDensity: 0.15 },
    { mountArtDirectionLens: true },
  );
  assert.equal(selProduct.playbook.id, 'product_teaser_v1');
  assert.equal(selProduct.domain, 'WCD');
  assert.ok(selProduct.playbook.lenses.includes('art_direction_lens'));

  // CR-20 restrained output in PCD vs full breakdown on demand
  const pcdConcise = engine.formatPlaybookOutput({
    playbook: selAction.playbook,
    briefHighlights: ['第12秒刀光卡点转场很利落。', '鼓点骤停后的眼神特写情绪张力拉满。'],
    fullBreakdown: '长篇专业逐帧拆解...',
    userAskedForDetail: false,
  });
  assert.equal(pcdConcise.domain, 'PCD');
  assert.equal(pcdConcise.restrainedMode, true);
  assert.ok(!pcdConcise.renderedText.includes('长篇专业逐帧拆解'));
  assert.equal(pcdConcise.origin_verified, false);
  assert.equal(pcdConcise.claim_confidence_delta, 0);

  // Cost ledger
  engine.recordCostLedger('run_1', { playbookId: 'anime_amv_action_v1', version: 'v1', vlmCalls: 2, visualTokens: 2100 });
  assert.equal(engine.getCostLedger().length, 1);

  // Governance: evolve -> Tombstone revert -> prevent resurrection -> taint cleanup -> atomic rollback to v1
  const v1Hash = engine.snapshotHash('anime_amv_action_v1', 'v1');
  const v2 = engine.evolvePlaybook(
    'anime_amv_action_v1',
    { rules: { beat_boost_1: { weight: 1.5 }, noise_skip_2: { weight: 0.2 } } },
    { triggerDecisionIds: ['dec_1'], sourceRootIds: ['sense-now:vid_a'] },
  );
  assert.equal(v2.playbook.version, 'v2');
  assert.notEqual(v2.sha256, v1Hash);

  // Single-rule Tombstone revert prevents beat_boost_1 from resurrecting
  const rev = engine.revertPlaybookRule('anime_amv_action_v1', 'beat_boost_1', { userConfirmed: true });
  assert.equal(rev.reverted, true);
  assert.equal(Object.hasOwn(rev.playbook.rules, 'beat_boost_1'), false);

  const v4 = engine.evolvePlaybook(
    'anime_amv_action_v1',
    { rules: { beat_boost_1: { weight: 2.0 } } },
    { triggerDecisionIds: ['dec_2'], sourceRootIds: ['sense-now:vid_b'] },
  );
  assert.equal(Object.hasOwn(v4.playbook.rules, 'beat_boost_1'), false, 'Tombstoned rule must not resurrect');

  // Cascading taint cleanup when sense-now:vid_a is revoked
  const taint = engine.cleanupTaintedPlaybooks(['sense-now:vid_a']);
  assert.equal(taint.totalCleanedRules, 1);
  assert.equal(Object.hasOwn(engine.getPlaybook('anime_amv_action_v1').rules, 'noise_skip_2'), false);

  // Atomic rollback to v1 restores 100% byte-identical snapshot
  assert.throws(() => engine.rollbackPlaybook('anime_amv_action_v1', 'v1', { userConfirmed: false }), /playbook_mutation_requires_confirmation/);
  const rolled = engine.rollbackPlaybook('anime_amv_action_v1', 'v1', { userConfirmed: true });
  assert.equal(rolled.playbook.version, 'v1');
  assert.equal(rolled.sha256, v1Hash);
  assert.equal(rolled.origin_verified, false);
  assert.equal(rolled.claim_confidence_delta, 0);
});
