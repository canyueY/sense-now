import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createVideoIndexTool } from '../src/video-index-tool.js';
import { createAsrAdapter } from '../src/video-index/adapters/asr-adapter.js';
import { MnemosyneNativeAdapter } from '../src/memory-sinks/mnemosyne-native.js';
import { CaptureDecisionLedger } from '../src/evolution/decision-ledger.js';
import { PartitionManager } from '../src/evolution/partition-manager.js';

const { SN_ACCEPT_DIR: dir, SN_ACCEPT_URL: baseUrl, SN_ACCEPT_TOKEN: agentToken } = process.env;
assert.ok(dir && agentToken && /^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl ?? ''));
const bankId = 'step2-test';
const scope = 'capture/phase-d';
const traffic = [];
const metered = new Map();
const native = { baseUrl, bankId, scope, agentId: 'step2-plugin', agentToken, captureTransport: 'rest',
  fetchImpl: async (url, options) => {
    traffic.push(`${options.method} ${url.pathname}`);
    return fetch(url, options);
  },
  utilityHitReader: async (ids, target) => {
    assert.equal(target.bankId, bankId);
    assert.equal(target.scope, scope);
    return Object.fromEntries(ids.map((id) => [id, metered.get(id) ?? 0]));
  } };
const sink = new MnemosyneNativeAdapter(native);
assert.equal((await sink.syncEvolutionEvent({ event_id: 'seed-lexicon', policy_version: 'fixture',
  partition_scope: 'topic:mnemosyne', event_type: 'EVOLVE', trigger_decision_ids: [], source_root_ids: [],
  patch_diff: { added_lexicon: ['Mnemosyne', 'Tarjan'] } })).synced, true);
const file = join(dir, 'sensenow_evolution.db');
const layers = { global: { roiWeights: { top_left: 1, bottom_right: 1 }, domainLexicon: ['Base'] },
  'l1:ide': { roiWeights: { top_left: 1.25 }, ruleExtractors: { latency: 'global IDE template' } },
  'scene:slide_talk': { roiWeights: { top_left: 1.75 }, domainLexicon: ['WrongDimension'] },
  'topic:mnemosyne': { domainLexicon: ['Tarjan'], ruleExtractors: { latency: 'topic template' } },
  'person:narrator': { speechCorrections: { tarjanx: 'Tarjan' } } };
const hints = { appOrChannel: 'IDE', sceneKey: 'Slide talk', topicKey: '尼莫西尼', topicHint: 'Mnemosyne', personKey: 'Narrator' };
const rows = { 'file:main': 'The demo opens the graph panel.', 'file:duplicate': '主人喜欢听夜航星',
  'file:conflict': 'Mnemosyne retrieval latency is 9 ms.', 'file:skip': 'Intro slides', 'file:correct': 'Tarjanx' };
let whispered = '';
const asrTransport = createAsrAdapter({ runner: async (input) => {
  traffic.push('ASR');
  whispered = JSON.parse(input).initial_prompt;
  return { stdout: '{"utterances":[]}' };
} });
const engine = {
  loadQueryableIndex: () => ({ ok: true, index: { manifest: { indexVersion: 'fixture-v1' } } }),
  getEvidence: ({ videoKey }) => ({ ok: true, evidence: [{ evidenceId: 'sub', kind: 'subtitle', text: rows[videoKey],
    ref: `evidence://${videoKey}/subtitle/sub`, startMs: 100, endMs: 900 }] }),
  store: { videoDir: () => dir },
  indexAdaptive: async ({ indexOptions }) => {
    assert.ok(traffic.at(-1).endsWith('/priors/query'));
    await asrTransport.analyze({ videoKey: 'file:main', initialPrompt: indexOptions.initialPrompt });
    return { ok: true, videoKey: 'file:main', state: 'ready' };
  },
};
const config = { engine, rootDir: dir, mnemosyne: native, evolution: { databaseFile: file, layers, enableAsrLexiconPrompt: true,
  topicAliases: { 尼莫西尼: 'Mnemosyne' } },
  memorySinks: { 'jsonl-export': { file: join(dir, 'packets.jsonl') },
    'generic-mcp': { emitTool: 'store_observation', call: async ({ id }) => ({
      jsonrpc: '2.0', id, result: { structuredContent: { saved: true, remoteIds: ['external-1'] } },
    }) } } };
const tool = createVideoIndexTool(config);
try {
  const probe = await tool.execute({ action: 'index', path: join(dir, 'synthetic.mp4'), ...hints });
  assert.deepEqual(probe.meta.priming.entityLexicon, ['Mnemosyne', 'Tarjan']);
  assert.ok(probe.meta.priming.activeTaskKeywords.includes(scope));
  assert.equal(whispered, 'Mnemosyne, Tarjan, Base');
  assert.equal(probe.meta.priming.status, 'coordinated');
  const base = { ...hints, action: 'mnemosyne_capture', videoKey: 'file:main', evidenceIds: ['sub'],
    idempotencyKey: 'sense-step2', decisionId: 'confirmed-0', userConfirmed: true };
  const saved = (await tool.execute(base)).meta;
  assert.equal(saved.saved, true);
  assert.equal(saved.origin_verified, false);
  assert.equal(saved.claim_confidence_delta, 0);
  for (let i = 1; i < 20; i += 1) {
    const feedback = (await tool.execute({ ...base, action: 'capture_decision',
      decisionAction: 'confirmed', decisionId: `confirmed-${i}` })).meta;
    assert.equal(feedback.decision.packet_id, saved.packet_id);
    assert.equal(feedback.origin_verified, false);
    assert.equal(feedback.claim_confidence_delta, 0);
  }
  for (let i = 0; i < 50; i += 1) {
    assert.equal((await sink.read({ runId: saved.run_id })).run_id, saved.run_id);
    metered.set(saved.packet_id, i + 1);
  }
  for (let i = 0; i < 2; i += 1) {
    const utility = (await tool.execute({ action: 'capture_utility', packetIds: [saved.packet_id] })).meta;
    assert.deepEqual(utility, { retrievalHits: { [saved.packet_id]: 50 }, origin_verified: false, claim_confidence_delta: 0 });
  }
  const writes = () => traffic.filter((item) => item.endsWith('POST /api/v1/cognition/sensenow/captures')).length;
  const before = writes();
  const duplicate = (await tool.execute({ ...base, videoKey: 'file:duplicate', topicHint: '夜航星', idempotencyKey: 'duplicate' })).meta;
  const conflict = (await tool.execute({ ...base, videoKey: 'file:conflict', idempotencyKey: 'conflict' })).meta;
  assert.equal(duplicate.review.code, 'REDUNDANT_WITH_KNOWN');
  assert.equal(conflict.review.code, 'CONFLICT_CANDIDATE');
  assert.equal(duplicate.saved, false);
  assert.equal(conflict.saved, false);
  assert.equal(writes(), before);

  const local = new CaptureDecisionLedger({ databaseFile: file });
  try {
    const manager = new PartitionManager(local, config.evolution);
    const partition = { app_or_channel: 'IDE', scene_key: 'Slide talk', topic_key: 'Mnemosyne', person_key: 'Narrator' };
    assert.deepEqual(manager.resolve(partition).scopes, ['global', 'l1:ide']);
    await tool.execute({ ...base, action: 'capture_decision', videoKey: 'file:skip', idempotencyKey: 'skip',
      decisionAction: 'skipped', decisionId: 'skip-1', reasonTag: 'credits', contentSignature: 'credits_scroll', roiBucket: 'top_left' });
    assert.equal(manager.list().filter(({ level }) => level === 2).length, 0);
    const corrected = (await tool.execute({ ...base, action: 'capture_decision', videoKey: 'file:correct', idempotencyKey: 'correct',
      decisionAction: 'corrected', decisionId: 'correct-1', corrections: [{ raw: 'Tarjanx', corrected: 'Tarjan', scope: 'domain_lexicon' }] })).meta;
    const resolved = manager.resolve(partition);
    assert.deepEqual(corrected.decision.activatedScopes, ['scene:slide_talk', 'topic:mnemosyne', 'person:narrator']);
    assert.deepEqual(resolved.policy.roiWeights, { top_left: 1.75, bottom_right: 1 });
    assert.deepEqual(resolved.policy.domainLexicon, ['Base', 'Tarjan']);
    assert.equal(resolved.policy.ruleExtractors.latency, 'topic template');
    assert.deepEqual(resolved, manager.resolve(partition));
    const state = local.db.prepare(`SELECT COUNT(*) AS confirmations, SUM(retrieval_hits) AS retrievalHits
      FROM capture_decisions WHERE root_source_id = ? AND user_action = 'confirmed'`).get(saved.root_source_id);
    assert.deepEqual({ ...state }, { confirmations: 20, retrievalHits: 50 });
    assert.equal(local.db.prepare('SELECT COUNT(*) AS n FROM capture_assessments').get().n, 2);
    assert.ok(manager.list().filter(({ level }) => level === 2).every(({ last_hit_at }) => last_hit_at));
    const standalone = {};
    for (const name of ['jsonl-export', 'generic-mcp']) {
      // This synthetic host exercises the two external paths without using Core for priming.
      engine.indexAdaptive = async ({ indexOptions }) => {
        assert.equal(indexOptions.initialPrompt, 'Base, Tarjan');
        return { ok: true, videoKey: 'file:main', state: 'ready' };
      };
      const prior = (await tool.execute({ action: 'index', memorySink: name, path: 'fixture.mp4', ...hints })).meta.priming;
      assert.equal(prior.status, 'standalone');
      assert.equal(prior.knownClaimCount, 0);
      assert.deepEqual(prior.entityLexicon, []);
      const external = (await tool.execute({ ...base, videoKey: 'file:duplicate', memorySink: name,
        idempotencyKey: name, decisionId: name })).meta;
      assert.equal(external.saved, true);
      assert.equal(external.origin_verified, false);
      standalone[name] = { priming: prior.status, saved: external.saved };
    }
    console.log(JSON.stringify({ ...state, runId: saved.run_id, observationIds: saved.observation_ids,
      evidenceIds: saved.evidence_ids, originVerified: saved.origin_verified, claimConfidenceDelta: saved.claim_confidence_delta,
      priorTerms: probe.meta.priming.entityLexicon, asrPrompt: whispered, duplicate: duplicate.review.code,
      conflict: conflict.review.code, assessmentWritesToCore: writes() - before, scopes: resolved.scopes,
      roiTopLeft: resolved.policy.roiWeights.top_left, standalone }));
  } finally { local.close(); }
} finally { tool.closeEvolution(); }
