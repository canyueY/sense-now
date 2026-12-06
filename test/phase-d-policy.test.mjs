import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CaptureDecisionLedger } from '../src/evolution/decision-ledger.js';
import { PerceptionPolicyEvolver, PolicyValidationSuite } from '../src/evolution/policy-evolver.js';
import { ruleId, ruleOnlyFields } from '../src/evolution/policy-rules.js';
import { createVideoIndexTool } from '../src/video-index-tool.js';
import { videoKeyOf } from '../src/video-index/ids.js';
import { encodePng } from '../src/png.js';

function temp(t, close = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sensenow-policy-'));
  t.after(() => { close(); rmSync(dir, { recursive: true }); });
  return dir;
}

const base = { app_or_channel: 'file', policy_version: 'v1', content_signature: 'credits_scroll' };
function decisions(ledger, root, action, n, extra = {}) {
  for (let i = 0; i < n; i += 1) ledger.recordDecision({ ...base, root_source_id: root,
    packet_id: `${root}:${action}:${i}`, user_action: action, ...extra });
}

test('fixed policy checks fence proposal-only permissions and rollback restores original bytes', (t) => {
  let ledger;
  const dir = temp(t, () => ledger?.close());
  const file = join(dir, 'trusted.mp4');
  writeFileSync(file, 'fixture');
  const root = `sense-now:${videoKeyOf({ kind: 'file', path: realpathSync(file) })}`;
  ledger = new CaptureDecisionLedger({ databaseFile: join(dir, 'policy.sqlite') });
  const layers = { global: { noiseFilters: { legacy: 0.5 }, roiWeights: { top_left: 1.3 }, domainLexicon: ['Base'],
    ruleExtractors: { value: 'template' } } };
  const evolver = new PerceptionPolicyEvolver(ledger, { layers, tier0Files: [file] });
  const v1 = evolver.active();
  decisions(ledger, 'sense-now:file:credits', 'skipped', 3);
  decisions(ledger, root, 'confirmed', 3, { content_signature: 'valuable', roi_bucket: 'top_left' });
  decisions(ledger, root, 'corrected', 1, { content_signature: 'term',
    corrections: [{ raw: 'Tarian', corrected: 'Tarjan', scope: 'domain_lexicon' }] });
  const evolved = evolver.evolvePolicy('v1', { priorTerms: ['Mnemosyne'] });
  const v2 = evolver.active();
  const proposal = ruleId('whitelist', 'global', root);
  assert.equal(v2.snapshot.rules[proposal].value.status, 'PROPOSED');
  assert.equal(evolver.resolveTier0File(file), null);
  assert.throws(() => evolver.approveProposal(proposal, false), /explicit_confirmation/);
  assert.equal(v2.snapshot.rules[ruleId('noise', 'global', 'credits_scroll')].value, 0.25);
  assert.ok(v2.snapshot.rules[ruleId('roi', 'global', 'top_left')].value > 1);
  assert.ok(v2.snapshot.rules[ruleId('lexicon', 'global', 'tarjan')]);
  assert.ok(v2.snapshot.rules[ruleId('lexicon', 'global', 'mnemosyne')]);
  assert.equal(evolved.event.patch_diff.validation.passed, true);
  assert.equal(evolver.approveProposal(proposal, true).event.event_type, 'PROPOSAL_APPROVE');
  assert.equal(evolver.resolveTier0File(file), realpathSync(file));
  writeFileSync(file, 'changed file');
  assert.equal(evolver.resolveTier0File(file), null);
  const restarted = new PerceptionPolicyEvolver(ledger, { layers, tier0Files: [file] });
  assert.equal(restarted.resolveTier0File(file), null);
  const rollback = evolver.rollbackPolicy('v1');
  assert.equal(rollback.event.event_type, 'VERSION_ROLLBACK');
  assert.equal(evolver.active().bytes, v1.bytes);
  assert.equal(evolver.resolveTier0File(file), null);
  assert.throws(() => evolver.rollbackPolicy('unknown'), /unknown_policy_version/);
  assert.equal(evolver.active().version, 'v1');
});

test('manual and remote tombstones suppress later evolution and historical rollback', async (t) => {
  let ledger;
  ledger = new CaptureDecisionLedger({ databaseFile: join(temp(t, () => ledger?.close()), 'policy.sqlite') });
  const evolver = new PerceptionPolicyEvolver(ledger);
  const root = 'sense-now:file:revoke';
  decisions(ledger, root, 'skipped', 3);
  decisions(ledger, root, 'corrected', 1, { content_signature: 'specific',
    corrections: [{ raw: 'Tarian', corrected: 'Tarjan', scope: 'domain_lexicon' }] });
  const first = evolver.evolvePolicy('v1', { target: 'fixture' });
  const noise = ruleId('noise', 'global', 'credits_scroll');
  const lexicon = ruleId('lexicon', 'global', 'tarjan');
  const reverted = evolver.revertRule(noise, { target: 'fixture' });
  assert.deepEqual(reverted.event.reverted_rule_ids, [noise]);
  assert.equal(evolver.evolvePolicy().changed, false);
  const sink = { pullRevokedSources: async () => ({ revokedRootSourceIds: [root] }),
    syncEvolutionEvent: async ({ event_id }) => ({ synced: true, policyEpisodeId: `episode:${event_id}` }) };
  const cleanup = await evolver.cleanupTaintedRules(sink, { target: 'fixture' });
  assert.equal(cleanup.event.event_type, 'TAINT_CLEANUP');
  assert.ok(cleanup.event.patch_diff.removed.some((row) => row.id === lexicon && row.status === 'TAINTED'));
  assert.ok(cleanup.event.reverted_rule_ids.includes(lexicon));
  assert.equal((await evolver.cleanupTaintedRules(sink)).changed, false);
  evolver.evolvePolicy(undefined, { priorTerms: evolver.admittedPriors(['Tarjan'], []) });
  assert.deepEqual(Object.keys(evolver.effective().snapshot.rules), []);
  evolver.rollbackPolicy(first.version, { target: 'fixture' });
  assert.deepEqual(Object.keys(evolver.effective().snapshot.rules), []);
  assert.deepEqual(await evolver.syncPending(sink, 'wrong-target'), { synced: 0, pending: 0 });
  assert.deepEqual(await evolver.syncPending(sink, 'fixture'), { synced: 4, pending: 0 });
  assert.ok(evolver.events().filter((event) => ['RULE_REVERT', 'TAINT_CLEANUP'].includes(event.event_type))
    .every(({ mnemosyne_episode_id }) => mnemosyne_episode_id?.startsWith('episode:')));
});

test('validation aborts a bad policy transaction and lexical utility decays without recognition hits', (t) => {
  let now = '2026-12-01T00:00:00.000Z';
  let ledger;
  ledger = new CaptureDecisionLedger({ databaseFile: join(temp(t, () => ledger?.close()), 'policy.sqlite'), clock: () => now });
  const evolver = new PerceptionPolicyEvolver(ledger, { decayDays: 2 });
  const bad = '__validation_high_value__';
  decisions(ledger, 'noise', 'skipped', 3, { content_signature: bad });
  assert.throws(() => evolver.evolvePolicy('v1'), /policy_validation_failed/);
  assert.equal(evolver.active().version, 'v1');
  assert.equal(evolver.events().length, 0);
  const id = ruleId('noise', 'global', bad);
  assert.equal(PolicyValidationSuite({ rules: { [id]: { id, kind: 'noise', key: bad, scope: 'global', value: 0.25 } } },
    new Set()).passed, false);
  now = '2026-12-04T00:00:00.000Z';
  evolver.evolvePolicy('v1', { priorTerms: ['Tarjan', 'Mnemosyne'] });
  const observed = ruleId('lexicon', 'global', 'tarjan');
  now = '2026-12-05T00:00:00.000Z';
  evolver.markRuleHits([observed], evolver.active().version);
  now = '2026-12-06T00:00:00.000Z';
  assert.deepEqual(Object.keys(evolver.effective().snapshot.rules), [observed]);
  assert.deepEqual(ruleOnlyFields('Tarjan: topology\nunrelated: other', { tarjan: 'Tarjan' }),
    [{ keyword: 'Tarjan', value: 'topology', origin_verified: false, status: 'NeedsReview' }]);
});

test('developer read reports five blocks and a read-only shadow, and quarantine recovery returns a real PNG and protects future reads', async (t) => {
  const dir = temp(t);
  const file = join(dir, 'policy.sqlite');
  const evolution = { databaseFile: file };
  const setup = new CaptureDecisionLedger(evolution);
  decisions(setup, 'sense-now:file:fixture', 'skipped', 3);
  setup.close();
  const png = encodePng(Buffer.alloc(12 * 12 * 3, 123), 12, 12);
  let delivered = 0;
  const engine = { indexAdaptive: async ({ indexOptions }) => {
    for (let i = 0; i < 4; i += 1) indexOptions.perceptionFrameFilter({ videoKey: 'file:fixture',
      timestampMs: i * 500, sourceKind: 'video_file', png });
    return { ok: true, videoKey: 'file:fixture', state: 'ready' };
  } };
  const tool = createVideoIndexTool({ engine, rootDir: dir, evolution,
    developerMode: { enabled: true, outputDir: join(dir, 'reports'), outputFormat: 'both', shadowPolicyVersion: 'v1' },
    ctx: { attachments: { async saveImage({ data }) { delivered += 1; assert.deepEqual(data, png); return { attachmentId: 'preview' }; } } } });
  try {
    await tool.execute({ action: 'evolve_policy' });
    const opts = { action: 'index', path: join(dir, 'fixture.mp4'), contentSignature: 'credits_scroll' };
    const first = (await tool.execute(opts)).meta.developerReport;
    const report = JSON.parse(readFileSync(first.json, 'utf8'));
    const markdown = readFileSync(first.markdown, 'utf8');
    assert.deepEqual(Object.keys(report), ['schema', 'runId', 'overview', 'funnel', 'submission', 'evolution', 'attribution']);
    for (const title of ['读取与先验概览', '筛选与录取漏斗', '记忆提交回执', '进化明细', '进化归因统计']) assert.ok(markdown.includes(`## ${title}`));
    assert.equal(report.funnel.quarantined, 3);
    assert.equal(report.funnel.admitted, 1);
    assert.equal(report.attribution.shadowDryRun.admitted, 4);
    const item = (await tool.execute({ action: 'quarantine_list' })).meta.items[0];
    assert.equal(item.preview_available, 1);
    await assert.rejects(tool.execute({ action: 'quarantine_rescue', quarantineItemId: item.item_id }), /explicit_confirmation/);
    const rescue = await tool.execute({ action: 'quarantine_rescue', quarantineItemId: item.item_id, userConfirmed: true });
    assert.equal(rescue.images[0].attachmentId, 'preview');
    assert.equal(rescue.meta.event.patch_diff.reason, 'quarantine_rescue');
    assert.equal(delivered, 1);
    await tool.execute({ action: 'evolve_policy' });
    const after = JSON.parse(readFileSync((await tool.execute(opts)).meta.developerReport.json, 'utf8'));
    assert.equal(after.funnel.admitted, 4);
    assert.equal(after.funnel.quarantined, 0);
  } finally { tool.closeEvolution(); }
});
