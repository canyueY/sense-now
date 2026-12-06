import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CaptureDecisionLedger } from '../src/evolution/decision-ledger.js';
import { ruleId } from '../src/evolution/policy-rules.js';
import { MnemosyneNativeAdapter } from '../src/memory-sinks/mnemosyne-native.js';
import { createVideoIndexTool } from '../src/video-index-tool.js';
import { videoKeyOf } from '../src/video-index/ids.js';

const { SN_ACCEPT_DIR: dir, SN_ACCEPT_URL: baseUrl, SN_ACCEPT_TOKEN: agentToken, SN_REPORT_DIR: reports } = process.env;
assert.ok(dir && agentToken && reports && /^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl ?? ''));
const mp4 = join(dir, 'stage3-synthetic.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12',
  '-t', '8', '-an', '-c:v', 'libx264', '-threads', '1', mp4], { windowsHide: true });
const path = realpathSync(mp4);
const videoKey = videoKeyOf({ kind: 'file', path });
const root = `sense-now:${videoKey}`;
const subtitle = join(dir, 'fixture.srt');
writeFileSync(subtitle, '1\n00:00:00,100 --> 00:00:02,500\nTarjan: topology\n', 'utf8');
const evolution = {
  databaseFile: join(dir, 'sensenow_evolution.db'), tier0Files: [path],
  layers: { global: { noiseFilters: { baseline: 0.75 }, roiWeights: { top_left: 1 },
    domainLexicon: ['Base'], ruleExtractors: { timing: 'literal-v1' } } },
};
const local = new CaptureDecisionLedger(evolution);
function seed(source, action, signature, count, extra = {}) {
  for (let i = 0; i < count; i += 1) local.recordDecision({ root_source_id: source,
    packet_id: `${source}:${action}:${i}`, app_or_channel: 'file', content_signature: signature, user_action: action,
    policy_version: 'v1', ...extra });
}
seed('sense-now:file:manual-fixture', 'skipped', 'manual_noise', 3);
seed('sense-now:file:quarantine-fixture', 'skipped', 'credits_scroll', 3);
seed(root, 'confirmed', 'high_value', 3, { roi_bucket: 'top_left' });
seed(root, 'corrected', 'term', 1, { corrections: [{ raw: 'Tarian', corrected: 'Tarjan', scope: 'domain_lexicon' }] });
local.close();

const mnemosyne = { baseUrl, agentToken, agentId: 'step3-plugin', bankId: 'step3-test', scope: 'capture/phase-d', captureTransport: 'rest' };
const native = new MnemosyneNativeAdapter(mnemosyne);
await native.syncEvolutionEvent({ event_id: 'fixture-priors', policy_version: 'fixture', partition_scope: 'global', event_type: 'EVOLVE',
  trigger_decision_ids: [], source_root_ids: [], patch_diff: { added_lexicon: ['Mnemosyne'] } });
const receivedImages = [];
const tool = createVideoIndexTool({ rootDir: join(dir, 'video-index'), mnemosyne, evolution,
  developerMode: { enabled: true, outputFormat: 'both', outputDir: reports, shadowPolicyVersion: 'v1' },
  ctx: { attachments: { async saveImage({ data }) { receivedImages.push(data.subarray(0, 8).toString('hex')); return { attachmentId: 'fixture-recovered' }; } } } });
const act = async (action, args = {}) => (await tool.execute({ action, ...args })).meta;
const active = () => act('evolution_status');
const events = [];
function synced(result) {
  assert.ok(result.event.mnemosyne_episode_id);
  assert.equal(result.sync.pending, 0);
  events.push({ policyEpisodeId: result.event.mnemosyne_episode_id, eventType: result.event.event_type });
  return result;
}

try {
  const baseline = await active();
  const v2 = synced(await act('evolve_policy', { policyVersion: 'v1' }));
  const rules = (await active()).policy.rules;
  const proposal = ruleId('whitelist', 'global', root);
  const manual = ruleId('noise', 'global', 'manual_noise');
  const credits = ruleId('noise', 'global', 'credits_scroll');
  const tainted = ruleId('lexicon', 'global', 'tarjan');
  assert.equal(rules[proposal].value.status, 'PROPOSED');
  assert.ok(rules[credits] && rules[manual] && rules[tainted]);
  const opts = { source: 'file', path, durationMs: 8000, execution: 'sync', capabilities: { asr: 'off', diarization: 'off' },
    subtitlePath: subtitle, contentSignature: 'credits_scroll', useTier0: true };
  assert.equal((await act('index', opts)).reason, 'tier0_approval_required');
  assert.equal(tool.engine.loadQueryableIndex(videoKey).ok, false);
  await assert.rejects(act('approve_proposal', { proposalId: proposal, userConfirmed: false }), /explicit_confirmation/);
  synced(await act('approve_proposal', { proposalId: proposal, userConfirmed: true }));
  const captured = await act('index', opts);
  assert.ok(captured.ok && captured.developerReport?.json && captured.developerReport?.markdown);
  const report = JSON.parse(readFileSync(captured.developerReport.json, 'utf8'));
  assert.equal(report.submission.tier0ReadAuthorized, true);
  assert.ok(report.funnel.quarantined > 0 && report.funnel.admitted > 0);
  assert.equal(report.funnel.raw, report.funnel.quarantined + report.funnel.admitted);
  assert.equal(report.attribution.shadowDryRun.dropped, 0);
  assert.equal(report.attribution.shadowDryRun.activeRaw, report.funnel.raw);
  assert.ok(report.attribution.byRule.some(({ ruleId: id, hits }) => id === credits && hits === report.funnel.quarantined));
  assert.equal(Object.keys(report).length - 2, 5);
  assert.equal((readFileSync(captured.developerReport.markdown, 'utf8').match(/^## /gm) ?? []).length, 5);
  const quarantine = await act('quarantine_list');
  const rescuedId = quarantine.items[0].item_id;
  synced(await act('quarantine_rescue', { quarantineItemId: rescuedId, userConfirmed: true }));
  assert.deepEqual(receivedImages, ['89504e470d0a1a0a']);
  assert.equal((await active()).policy.rules[credits], undefined);
  const reread = await act('index', { ...opts, rebuild: true });
  const after = JSON.parse(readFileSync(reread.developerReport.json, 'utf8'));
  assert.equal(after.funnel.quarantined, 0);
  assert.equal(after.funnel.raw, after.funnel.admitted);

  synced(await act('revert_rule', { ruleId: manual, userConfirmed: true }));
  await act('evolve_policy');
  assert.equal((await active()).policy.rules[manual], undefined);
  const fixtureIndex = { manifest: { indexVersion: 'integration-claim-free' } };
  const fixtureEvidence = { evidenceId: 'probe', kind: 'subtitle', text: 'Tarjan: topology\nTarian',
    ref: `evidence://${videoKey}/subtitle/probe`, startMs: 100, endMs: 200 };
  const source = { loadQueryableIndex: () => ({ ok: true, index: fixtureIndex }), getEvidence: () => ({ ok: true, evidence: [fixtureEvidence] }),
    store: { videoDir: () => dir } };
  const submissionTool = createVideoIndexTool({ engine: source, rootDir: dir, evolution, mnemosyne,
    developerMode: { enabled: true, outputFormat: 'both', outputDir: reports } });
  let receipt;
  try {
    receipt = (await submissionTool.execute({ action: 'mnemosyne_capture', videoKey, evidenceIds: ['probe'],
      userConfirmed: true, idempotencyKey: 'stage3-taint-fixture' })).meta;
  } finally { submissionTool.closeEvolution(); }
  assert.equal(receipt.origin_verified, false);
  assert.equal(receipt.claim_confidence_delta, 0);
  assert.deepEqual(receipt.ruleOnlyFields, [{ keyword: 'Tarjan', value: 'topology', origin_verified: false, status: 'NeedsReview' }]);
  const captureReport = JSON.parse(readFileSync(receipt.developerReport.json, 'utf8'));
  assert.equal(captureReport.submission.coreRunId, receipt.run_id);
  assert.equal(captureReport.attribution.lexicalHits, 1);
  assert.equal(captureReport.attribution.correctionMatches, 1);
  assert.equal((await native.revokeSource(root, { userConfirmed: true, reason: 'fixture_revoked' })).revokedCount, 1);
  await assert.rejects(native.read({ runId: receipt.run_id }), { status: 403, code: 'capture_revoked' });
  const cleanup = synced(await act('cleanup_tainted_rules'));
  assert.equal(cleanup.event.event_type, 'TAINT_CLEANUP');
  assert.ok(cleanup.event.patch_diff.removed.some((row) => row.id === tainted && row.status === 'TAINTED'));
  await act('evolve_policy');
  const latest = await active();
  assert.ok([tainted, manual, credits].every((id) => latest.policy.rules[id] === undefined));
  assert.equal((await act('index', opts)).reason, 'tier0_approval_required');
  synced(await act('rollback_policy', { policyVersion: 'v1', userConfirmed: true }));
  const restored = await active();
  assert.deepEqual(restored.policy, baseline.policy);
  assert.equal(restored.sha256, baseline.sha256);
  assert.equal(v2.event.patch_diff.validation.passed, true);
  console.log(JSON.stringify({ initialVersion: baseline.version, evolvedVersion: v2.version, restoredVersion: restored.version,
    baselineSha256: baseline.sha256, restoredSha256: restored.sha256, unapprovedReads: 0, admittedFrames: report.funnel.admitted,
    quarantinedFrames: report.funnel.quarantined, afterRescueDroppedFrames: after.funnel.quarantined, shadowDroppedFrames: report.attribution.shadowDryRun.dropped,
    recoveredImages: receivedImages.length, taintedRules: cleanup.event.reverted_rule_ids.length, revertedRulesReappeared: 0,
    rereadAfterRevocation: 403, developerReport: captured.developerReport, submissionReport: receipt.developerReport,
    lexicalHits: captureReport.attribution.lexicalHits, correctionMatches: captureReport.attribution.correctionMatches,
    evidenceRunId: receipt.run_id, events }));
} finally {
  tool.engine.close();
  tool.closeEvolution();
}
