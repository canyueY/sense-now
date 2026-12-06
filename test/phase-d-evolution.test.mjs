import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CaptureDecisionLedger } from '../src/evolution/decision-ledger.js';
import { PartitionManager } from '../src/evolution/partition-manager.js';
import { assessKnownClaims, preparePerception, queryPriming } from '../src/evolution/cognitive-priming.js';
import { ExternalJsonlExportAdapter } from '../src/memory-sinks/jsonl-export.js';
import { GenericMcpSinkAdapter } from '../src/memory-sinks/generic-mcp.js';
import { createAsrAdapter } from '../src/video-index/adapters/asr-adapter.js';
import { createVideoIndexTool } from '../src/video-index-tool.js';

function local(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sensenow-evolution-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

const defaultDecision = { packet_id: 'packet-1', root_source_id: 'source-1', app_or_channel: 'IDE',
  content_signature: 'metric', policy_version: 'v1', user_action: 'confirmed' };

test('20 confirmations and repeated snapshots of 50 hits stay local without double counting or fact promotion', async (t) => {
  const ledger = new CaptureDecisionLedger({ databaseFile: join(local(t), 'sensenow.db') });
  try {
    for (let i = 0; i < 20; i += 1) {
      const row = ledger.recordDecision({ ...defaultDecision, decision_id: `d-${i}`, origin_verified: true, claim_confidence_delta: 10 });
      assert.equal(row.origin_verified, false);
      assert.equal(row.claim_confidence_delta, 0);
    }
    assert.equal(ledger.recordDecision({ ...defaultDecision, decision_id: 'd-0' }).idempotent, true);
    assert.throws(() => ledger.recordDecision({ ...defaultDecision, decision_id: 'd-0', roi_bucket: 'center_main' }), /decision_conflict/);
    let count = 50;
    const sink = { queryUtilityHits: async (ids) => {
      assert.deepEqual(ids, ['packet-1']);
      return { 'packet-1': count, malicious: 999 };
    } };
    for (const snapshot of [50, 50, 47]) {
      count = snapshot;
      assert.deepEqual(await ledger.refreshUtilityHits(sink, ['packet-1', 'packet-1', 'unknown']), {
        retrievalHits: { 'packet-1': 50 }, origin_verified: false, claim_confidence_delta: 0,
      });
    }
    const aggregate = ledger.db.prepare('SELECT COUNT(*) AS decisions, SUM(retrieval_hits) AS hits FROM capture_decisions').get();
    assert.deepEqual({ ...aggregate }, { decisions: 20, hits: 50 });
    ledger.recordDecision({ ...defaultDecision, user_action: 'revoked' });
    assert.deepEqual((await ledger.refreshUtilityHits(sink, ['packet-1'])).retrievalHits, {});
  } finally { ledger.close(); }
});

test('the ledger refuses a foreign SQLite file without altering its schema', (t) => {
  const file = join(local(t), 'foreign.sqlite');
  const unrelated = new DatabaseSync(file);
  try {
    unrelated.exec('CREATE TABLE claims (id TEXT)');
    assert.throws(() => new CaptureDecisionLedger({ databaseFile: file }), /foreign_evolution_database/);
    assert.deepEqual(unrelated.prepare('SELECT name FROM sqlite_schema').all().map(({ name }) => name), ['claims']);
    assert.equal(unrelated.prepare('PRAGMA application_id').get().application_id, 0);
  } finally { unrelated.close(); }
});

test('L2 needs both thresholds and overlays only its own dimension above global and app', (t) => {
  const file = join(local(t), 'sensenow.db');
  const ledger = new CaptureDecisionLedger({ databaseFile: file, clock: () => '2026-12-06T00:00:00.000Z' });
  try {
    const manager = new PartitionManager(ledger, { topicAliases: { '尼莫西尼': 'Mnemosyne' }, layers: {
      global: { roiWeights: { top_left: 1, bottom_right: 1 }, domainLexicon: ['base'], ruleExtractors: { a: 'base' } },
      'l1:ide': { roiWeights: { top_left: 1.25 }, domainLexicon: ['editor'] },
      'scene:slide_talk': { roiWeights: { top_left: 1.5 }, domainLexicon: ['ignored'] },
      'topic:mnemosyne': { ruleExtractors: { a: 'specialized' }, domainLexicon: ['Tarjan'], roiWeights: { top_left: 9 } },
      'person:speaker': { speechCorrections: { mj: 'Mnemosyne' } },
    } });
    const hints = { ...defaultDecision, scene_key: 'Slide Talk', topic_key: '尼莫西尼', person_key: 'Speaker', entityLexicon: ['Mnemosyne'] };
    const run = (id, root, include = hints) => manager.recordDecision({ ...include, decision_id: id, root_source_id: root });
    for (let i = 0; i < 11; i += 1) run(`d${i}`, `source-${i % 2}`);
    assert.deepEqual(manager.resolve(hints).scopes, ['global', 'l1:ide']);
    for (let i = 0; i < 9; i += 1) run(`other${i}`, `source-${i % 3}`, { ...hints, topic_key: 'Rust', person_key: null, scene_key: null });
    assert.ok(!manager.resolve({ ...hints, topic_key: 'Rust' }).scopes.includes('topic:rust'));
    assert.deepEqual(run('last', 'source-3').activatedScopes, ['scene:slide_talk', 'topic:mnemosyne', 'person:speaker']);
    const resolved = manager.resolve(hints);
    assert.deepEqual(resolved.scopes, ['global', 'l1:ide', 'scene:slide_talk', 'topic:mnemosyne', 'person:speaker']);
    assert.deepEqual(resolved.policy.roiWeights, { top_left: 1.5, bottom_right: 1 });
    assert.deepEqual(resolved.policy.domainLexicon, ['base', 'editor', 'Tarjan']);
    assert.deepEqual(resolved.policy.ruleExtractors, { a: 'specialized' });
    assert.deepEqual(resolved.policy.speechCorrections, { mj: 'Mnemosyne' });
    assert.deepEqual(manager.resolve(hints), resolved);
    assert.ok(manager.list().every((bucket) => bucket.last_hit_at === '2026-12-06T00:00:00.000Z'));
    assert.equal([...manager.normalize({ scene_key: '这是一个超过十六个字符的场景用于验证截断' }).scene_key].length, 16);
  } finally { ledger.close(); }
  const reopened = new CaptureDecisionLedger({ databaseFile: file });
  try { assert.equal(new PartitionManager(reopened).list().filter(({ level }) => level === 2).length, 3); }
  finally { reopened.close(); }
});

test('known-claim assessment prefers conflicts, preserves novel material and drops only verified equivalences', () => {
  const packet = (...texts) => ({ modalities: texts.map((text) => ({ text })) });
  const known = [{ claim_id: 'known', verification_status: 'verified', text: 'Mnemosyne retrieval latency is 0.445 ms.' }];
  assert.equal(assessKnownClaims(packet('Mnemosyne retrieval latency: 0.4450 ms'), known).code, 'REDUNDANT_WITH_KNOWN');
  assert.equal(assessKnownClaims(packet('Mnemosyne retrieval latency: 0.445 ms', 'additional distinct finding'), known), null);
  assert.equal(assessKnownClaims(packet('Mnemosyne retrieval latency: 0.445 ms'),
    [{ ...known[0], verification_status: 'unverified' }]), null);
  const conflict = assessKnownClaims(packet('Mnemosyne retrieval latency: 0.445 ms', 'Mnemosyne retrieval latency is 9 ms'), known);
  assert.deepEqual(conflict, { code: 'CONFLICT_CANDIDATE', matches: [{ claimId: 'known', verificationStatus: 'verified' }],
    origin_verified: false, claim_confidence_delta: 0 });
  assert.equal(assessKnownClaims(packet('Mnemosyne retrieval latency before tuning is 9 ms'), known), null);
});

test('external sinks use local priming and the ASR transport emits a bounded initial_prompt', async (t) => {
  const standaloneSinks = [new ExternalJsonlExportAdapter({ file: join(local(t), 'out.jsonl') }),
    new GenericMcpSinkAdapter({ emitTool: 'write', call: () => assert.fail('no remote call for optional priors') })];
  for (const sink of standaloneSinks) {
    const priors = await queryPriming(sink, { topicHint: 'test' });
    assert.deepEqual(priors, { status: 'standalone', entityLexicon: [], activeTaskKeywords: [], knownClaimSummaries: [] });
    assert.equal(preparePerception(priors, { scopes: ['global'], policy: { domainLexicon: ['本地术语'] } }).initialPrompt, '本地术语');
  }
  const adapter = createAsrAdapter({ runner: async (payload) => {
    assert.equal(JSON.parse(payload).initial_prompt, 'Mnemosyne, Tarjan');
    return { stdout: '{"utterances":[]}' };
  } });
  assert.equal((await adapter.analyze({ videoKey: 'file:d', initialPrompt: 'Mnemosyne, Tarjan' })).ok, true);
});

test('tool routes record explicit feedback locally and refuse further submissions after local revocation', async (t) => {
  const dir = local(t);
  const videoKey = 'file:evolution';
  const evidence = [{ evidenceId: 's', ref: `evidence://${videoKey}/subtitle/s`, kind: 'subtitle', text: 'Tarjanx',
    startMs: 2, endMs: 10 }];
  const engine = { loadQueryableIndex: () => ({ ok: true, index: { manifest: { indexVersion: 'r1' } } }),
    getEvidence: () => ({ ok: true, evidence }), store: { videoDir: () => dir } };
  let calls = 0;
  const tool = createVideoIndexTool({ engine, rootDir: dir, defaultMemorySink: 'generic-mcp',
    evolution: { databaseFile: join(dir, 'scratch.db') }, memorySinks: { 'generic-mcp': {
      emitTool: 'store', revokeTool: 'revoke', call: async ({ id, params }) => {
        calls += 1;
        assert.equal(params.name, 'store');
        assert.equal(params.arguments.packet.user_decision.action, 'optional_saved');
        return { jsonrpc: '2.0', id, result: { structuredContent: { saved: true, remoteIds: ['external'] } } };
      },
    } } });
  try {
    const input = { videoKey, evidenceIds: ['s'], idempotencyKey: 'receipt', userConfirmed: true };
    const result = (await tool.execute({ ...input, action: 'mnemosyne_capture', decisionAction: 'optional_saved' })).meta;
    assert.equal(result.decision.user_action, 'optional_saved');
    for (const decisionAction of ['skipped', 'corrected', 'revoked']) {
      const { meta } = await tool.execute({ ...input, action: 'capture_decision', decisionAction, reasonTag: 'test',
        ...(decisionAction === 'corrected' ? { corrections: [{ raw: 'Tarjanx', corrected: 'Tarjan', scope: 'domain_lexicon' }] } : {}) });
      assert.equal(meta.decision.user_action, decisionAction);
      assert.equal(meta.decision.packet_id, result.decision.packet_id);
      assert.equal(meta.origin_verified, false);
      if (decisionAction === 'corrected') assert.equal(JSON.parse(meta.decision.corrections_json)[0].corrected, 'Tarjan');
    }
    assert.equal((await tool.execute({ ...input, action: 'mnemosyne_capture' })).meta.reason, 'source_revoked');
    assert.equal(calls, 1);
  } finally { tool.closeEvolution(); }
});
