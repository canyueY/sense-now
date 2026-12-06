import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVideoIndexTool } from '../src/video-index-tool.js';
import { MnemosyneNativeAdapter } from '../src/memory-sinks/mnemosyne-native.js';
import { createAsrAdapter } from '../src/video-index/adapters/asr-adapter.js';
import { createOcrWorker } from '../src/video-index/adapters/ocr-worker.js';
import { contentHash, videoKeyOf } from '../src/video-index/ids.js';
import { sha256 } from '../src/packet-contract.js';
import { ruleId } from '../src/evolution/policy-rules.js';
import { compareRollback } from './phase-d-rollback-check.mjs';

const { SN_ACCEPT_DIR: dir, SN_ACCEPT_OUT: out, SN_ACCEPT_URL: baseUrl, SN_ACCEPT_TOKEN: agentToken,
  SN_PLAN, SN_INPUTS, SN_ASR_PYTHON, SN_OCR_PYTHON, SN_ASR_WORKERS } = process.env;
assert.ok(dir && out && agentToken && /^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl ?? ''));
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const save = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + '\n', 'utf8');
const plan = read(SN_PLAN);
const { frames, audio } = read(SN_INPUTS);
const script = dirname(fileURLToPath(import.meta.url));
const videoKey = videoKeyOf({ kind: 'file', path: plan.video });
const root = `sense-now:${videoKey}`;
const byTime = new Map(frames.map((row) => [row.timestampMs, row]));
const evidence = new Map();
const { size, mtimeMs } = statSync(plan.video);
const index = { manifest: { indexVersion: `v3-${plan.hashes.video.slice(0, 16)}` },
  metadata: { path: plan.video, size, mtimeMs, fingerprint: contentHash(`${plan.video}|${size}|${mtimeMs}`) } };
const asr = createAsrAdapter({ name: 'faster-whisper', command: SN_ASR_PYTHON,
  args: [join(script, 'asr-runner.py'), '--model', plan.model, '--deterministic'], timeoutMs: 360000 });
const ocr = createOcrWorker({ pythonPath: SN_OCR_PYTHON, scriptPath: join(script, 'ocr-runner.py') });
const hints = { appOrChannel: 'v3_offscreen', sceneKey: 'slide_talk', topicKey: 'sense_now',
  personKey: 'narrator', topicHint: 'Sense Now' };
const received = [];
const hits = new Map();
const mnemosyne = { baseUrl, agentToken, agentId: 'step4-v3-plugin', bankId: 'step4-v3-test', scope: 'capture/v3',
  captureTransport: 'rest', utilityHitReader: async (ids) => Object.fromEntries(ids.map((id) => [id, hits.get(id) ?? 0])) };
const native = new MnemosyneNativeAdapter(mnemosyne);
let request;
let result;
let physicalReads = 0;
let pairedHeldoutResponses;

function add(kind, id, startMs, endMs, fields) {
  const row = { evidenceId: id, kind, startMs, endMs, ref: `evidence://${videoKey}/${kind}/${id}`, ...fields };
  evidence.set(id, row);
  return row;
}

async function vision(candidates, options) {
  const observed = [];
  const kept = [];
  for (const row of candidates) {
    const png = readFileSync(row.png);
    assert.equal(sha256(png), row.sha256);
    const { timestampMs, i } = row;
    const drop = options.perceptionFrameFilter({ videoKey, timestampMs, sourceKind: 'video_file', reason: 'fixed_2fps', png });
    if (drop) continue;
    kept.push(i);
    const frame = add('frame', `frame-${i}`, timestampMs, timestampMs, { sourceFile: relative(dir, row.png),
      contentHash: `sha256:${row.sha256}`, provenance: { root_source_id: root, region: { width: 640, height: 360 } } });
    if (timestampMs % plan.ocrIntervalMs !== 0) continue;
    const response = await ocr.analyze({ imagePng: png, videoKey });
    if (!response.ok || response.inputSha256 !== row.sha256 || !response.recognizer) {
      throw new Error(`RapidOCR receipt invalid at ${timestampMs}: ${response.reason || 'digest/provider'}`);
    }
    const regions = response.regions.map(({ text, x, y, width, height }) => ({ text, x, y, width, height }));
    const fields = regions.flatMap(({ text }) => options.perceptionTextObserver(text));
    observed.push({ i, timestampMs, regions, fields, recognizer: response.recognizer });
    if (regions.length) {
      const selected = regions.slice(0, 12);
      add('ocr', `ocr-${i}`, timestampMs, timestampMs, { text: selected.map(({ text }) => text).join('\n'),
        provenance: { root_source_id: root, derived_from: [frame.evidenceId], source_sha256: [row.sha256], regions: selected } });
    }
    if (observed.length % 25 === 0) console.log(`${request.name} OCR ${observed.length} frames`);
  }
  return { kept, ocr: observed };
}

async function speech(chunks, options) {
  const responses = [];
  let next = 0;
  const workers = Number(SN_ASR_WORKERS ?? 1);
  assert.ok(Number.isInteger(workers) && workers >= 1 && workers <= 6);
  if (request.name === 'pass2-v2-heldout') {
    assert.ok(pairedHeldoutResponses && !options.initialPrompt);
    responses.push(...pairedHeldoutResponses);
  } else await Promise.all(Array.from({ length: Math.min(workers, chunks.length) }, async () => {
    while (next < chunks.length) {
      const i = next++;
      const row = chunks[i];
      const response = await asr.analyze({ audioPath: row.path, videoKey, vad: 'silero', offsetMs: row.startMs,
        ...(options.initialPrompt ? { initialPrompt: options.initialPrompt } : {}) });
      if (!response.ok || response.inputSha256 !== row.sha256 || !response.recognizer || response.vad?.provider !== 'silero') {
        throw new Error(`Whisper receipt invalid at ${row.startMs}: ${response.reason || response.detail || 'digest/provider'}`);
      }
      console.log(`${request.name} ASR ${row.startMs}-${row.endMs} ${response.utterances.length} utterances`);
      responses[i] = response;
    }
  }));
  if (request.name === 'pass2-v1-heldout') pairedHeldoutResponses = responses;
  return chunks.map((row, i) => {
    const response = responses[i];
    const anchor = add('audio', `audio-${row.startMs}`, row.startMs, row.endMs, {
      contentHash: `sha256:${row.sha256}`, sourceFile: relative(dir, row.path),
      provenance: { root_source_id: root, channel: 'file_audio' },
    });
    const utterances = response.utterances.map((raw, i) => {
      const { startMs, endMs, text, words = [], rawText, correctedWords, lexiconCorrections } = options.asrPostprocess(raw);
      const start = Math.max(row.startMs, startMs);
      const end = Math.min(row.endMs, endMs);
      const fields = options.perceptionTextObserver(text);
      const observed = { startMs: start, endMs: end, text, words, fields,
        ...(rawText !== undefined ? { rawText, correctedWords, lexiconCorrections, origin_verified: false, claim_confidence_delta: 0 } : {}) };
      if (end > start) add('asr', `asr-${row.startMs}-${i}`, start, end, { text: rawText ?? text,
        provenance: { root_source_id: root, channel: 'file_audio', derived_from: [anchor.evidenceId], source_sha256: [row.sha256] } });
      return observed;
    });
    return { startMs: row.startMs, endMs: row.endMs, sha256: row.sha256,
      recognizer: response.recognizer, vad: response.vad, utterances };
  });
}

// The fixture supplies time-windowed file decoding to the normal plugin tool. Capture admission,
// policy, review, report, ASR/OCR adapters and the REST sink all use the production code.
const engine = {
  loadQueryableIndex: () => ({ ok: true, index }),
  getEvidence: ({ evidenceIds }) => ({ ok: true, evidence: evidenceIds.map((id) => evidence.get(id)).filter(Boolean) }),
  store: { videoDir: () => dir, resolveEvidenceFile: (_, path) => join(dir, path) },
  async indexAdaptive({ source, indexOptions }) {
    assert.equal(source.path, plan.video);
    physicalReads += 1;
    const inside = ({ timestampMs }) => timestampMs >= request.from && timestampMs < request.to;
    const candidates = frames.filter(inside);
    const chunks = audio.filter((row) => row.startMs >= request.from && row.endMs <= request.to);
    const [visual, recognized] = await Promise.all([vision(candidates, indexOptions), speech(chunks, indexOptions)]);
    result = { intervalMs: [request.from, request.to], policyPrompt: indexOptions.initialPrompt || '',
      candidates: candidates.map(({ png, ...row }) => row), ...visual, audio: recognized };
    return { ok: true, videoKey, state: 'ready' };
  },
};
const tool = createVideoIndexTool({ engine, rootDir: dir, mnemosyne,
  developerMode: { enabled: true, outputFormat: 'both', outputDir: join(out, 'developer-reports'), shadowPolicyVersion: 'v1' },
  evolution: { databaseFile: join(dir, 'policy.sqlite'), tier0Files: [plan.video],
    classifyFrame: ({ timestampMs }) => byTime.get(timestampMs)?.visualRepeat ? 'visual_repeat' : 'visual_change' },
  ctx: { attachments: { async saveImage({ data }) {
    received.push(sha256(data));
    return { attachmentId: 'isolated-preview' };
  } } },
});
const act = async (action, args = {}) => (await tool.execute({ action, ...hints, ...args })).meta;
const active = () => act('evolution_status');
const screen = [];
const events = [];

function receipt(result) {
  assert.equal(result.sync?.pending, 0);
  assert.ok(result.event?.mnemosyne_episode_id);
  events.push({ type: result.event.event_type, localVersion: result.version, id: result.event.mnemosyne_episode_id });
  return result;
}

async function pass(name, from, to) {
  request = { name, from, to };
  const response = await act('index', { source: 'file', path: plan.video, durationMs: to - from, rebuild: true });
  if (!response.ok || !response.developerReport) throw new Error(`${name} read failed: ${JSON.stringify(response)}`);
  const canonical = JSON.stringify(result);
  const report = { name, canonicalSha256: sha256(canonical), developerReport: response.developerReport, ...result };
  save(`${name}.json`, report);
  screen.push({ name, canonicalSha256: report.canonicalSha256, developerReport: response.developerReport });
  return { canonical, report };
}

function sourceSelection(start, end) {
  const overlap = ({ startMs, endMs }) => Math.min(endMs, end) - Math.max(startMs, start);
  const candidates = [...evidence.values()].filter((row) => row.kind === 'asr' && overlap(row) > 0)
    .sort((a, b) => overlap(b) - overlap(a) || a.startMs - b.startMs);
  assert.ok(candidates.length, `no real ASR evidence for training range ${start}–${end}`);
  const speech = candidates[0];
  return [speech.provenance.derived_from[0], speech.evidenceId];
}

try {
  const v1 = await active();
  const training = await pass('pass1-v1-train', 0, plan.splitMs);
  console.log('Pass 1 complete. Submitting the predeclared training feedback.');
  // Distinct frame/time selections are feedback on one V3 source, never additional source roots.
  const repeats = frames.filter((frame) => frame.visualRepeat && frame.timestampMs < plan.splitMs).slice(0, 3);
  assert.equal(repeats.length, 3);
  const decisions = [];
  for (const { i } of repeats) {
    const meta = await act('capture_decision', { videoKey, evidenceIds: [`frame-${i}`], idempotencyKey: `skip-${i}`,
      userConfirmed: true, decisionAction: 'skipped', reasonTag: 'visual_repeat', contentSignature: 'visual_repeat' });
    decisions.push(meta.decision);
  }
  for (const [n, [start, end]] of [[10000, 54000], [85000, 112000], [122000, 148000]].entries()) {
    // Each confirmation includes real source WAV + recognition and, when available, an aligned screen pair.
    const ids = sourceSelection(start, end);
    const ocrRow = [...evidence.values()].find((row) => row.kind === 'ocr' && row.startMs >= start && row.endMs <= end);
    if (ocrRow) ids.push(...ocrRow.provenance.derived_from, ocrRow.evidenceId);
    const saved = await act('mnemosyne_capture', { videoKey, evidenceIds: ids, idempotencyKey: `confirmed-${n}`,
      userConfirmed: true, contentSignature: 'core_tutorial', reasonTag: 'core_window', roiBucket: n < 2 ? 'center_main' : 'top_left' });
    assert.ok(saved.saved && saved.origin_verified === false && saved.claim_confidence_delta === 0);
    decisions.push(saved.decision);
    console.log(`Training confirmation ${n + 1}/3 reached Core`);
    for (let i = 0; i < [20, 20, 10][n]; i += 1) {
      assert.equal((await native.read({ runId: saved.run_id })).run_id, saved.run_id);
      hits.set(saved.packet_id, (hits.get(saved.packet_id) ?? 0) + 1);
    }
  }
  for (const [i, item] of plan.trainingCorrections.entries()) {
    const from = Math.max(0, item.referenceStartMs - 5000);
    const to = Math.min(plan.splitMs, item.referenceEndMs + 6000);
    const row = await act('capture_decision', { videoKey, evidenceIds: sourceSelection(from, to), idempotencyKey: `correction-${i}`,
      userConfirmed: true, decisionAction: 'corrected', reasonTag: 'simulated_term_feedback', contentSignature: 'term_fix',
      corrections: [{ raw: item.simulatedRaw, corrected: item.term, scope: 'domain_lexicon' }] });
    decisions.push(row.decision);
  }
  // This additional simulated confirmation is conditional on an exact product-name misreading
  // in the pre-declared training subtitle cue at 121.44 s. No held-out text is read here.
  const trainingAlias = training.report.audio.flatMap(({ utterances }) => utterances)
    .find(({ text, startMs, endMs }) => startMs < 126080 && endMs > 121440 && /三次[闹鬧]的/.test(text));
  assert.ok(trainingAlias, 'the training-side Sense Now alias is absent');
  const alias = trainingAlias.text.match(/三次[闹鬧](?=的)/)[0];
  const aliasFeedback = (await act('capture_decision', { videoKey,
    evidenceIds: sourceSelection(trainingAlias.startMs, trainingAlias.endMs), idempotencyKey: 'train-observed-product-alias',
    userConfirmed: true, decisionAction: 'corrected', reasonTag: 'train_observed_term_fix', contentSignature: 'term_fix',
    corrections: [{ raw: alias, corrected: 'Sense Now', scope: 'domain_lexicon' }] })).meta;
  decisions.push(aliasFeedback.decision);
  const utility = await act('capture_utility', { packetIds: [...hits.keys()] });
  assert.equal(Object.values(utility.retrievalHits).reduce((a, b) => a + b, 0), 50);
  assert.equal(new Set(decisions.map(({ root_source_id }) => root_source_id)).size, 1);
  assert.ok(decisions.every(({ scene_key, topic_key, person_key, activatedScopes }) => scene_key === 'slide_talk'
    && topic_key === 'sense_now' && person_key === 'narrator' && !activatedScopes.length));
  save('feedback.json', { decisions, utility, trainingCorrections: plan.trainingCorrections, trainingObservedAlias: alias,
    partitions: { roots: 1, minSources: 3, minDecisions: 10, activeScopes: ['global', 'l1:v3_offscreen'] } });
  const evolved = receipt(await act('evolve_policy', { policyVersion: v1.version }));
  console.log(`Feedback committed. ${evolved.version} passed validation and synced to Core.`);
  const v2 = await active();
  assert.equal(evolved.version, 'v2');
  assert.equal(evolved.event.patch_diff.validation.passed, true);
  const proposal = v2.policy.rules[ruleId('whitelist', 'global', root)];
  assert.equal(proposal.value.status, 'PROPOSED');
  const attemptsBefore = physicalReads;
  assert.equal((await act('index', { path: plan.video, useTier0: true })).reason, 'tier0_approval_required');
  assert.equal(physicalReads, attemptsBefore);
  await assert.rejects(act('approve_proposal', { proposalId: proposal.id, userConfirmed: false }), /explicit_confirmation/);

  receipt(await act('rollback_policy', { policyVersion: v1.version, userConfirmed: true }));
  const before = await pass('pass2-v1-heldout', plan.splitMs, plan.endMs);
  receipt(await act('rollback_policy', { policyVersion: v2.version, userConfirmed: true }));
  const after = await pass('pass2-v2-heldout', plan.splitMs, plan.endMs);
  assert.equal(after.report.policyPrompt, '');
  assert.equal(before.report.policyPrompt, '');
  const item = (await act('quarantine_list')).items.find((row) => row.preview_available === 1);
  assert.ok(item);
  const oneRule = ruleId('roi', 'global', 'top_left');
  receipt(await act('revert_rule', { ruleId: oneRule, userConfirmed: true }));
  await act('evolve_policy');
  assert.equal((await active()).policy.rules[oneRule], undefined);
  receipt(await act('quarantine_rescue', { quarantineItemId: item.item_id, userConfirmed: true }));
  assert.equal(received.length, 1);
  assert.equal(received[0], byTime.get(item.locator.timestampMs).sha256);
  assert.equal((await active()).policy.rules[ruleId('noise', 'global', 'visual_repeat')], undefined);
  const revoked = await native.revokeSource(root, { userConfirmed: true, reason: 'v3_phase_d_acceptance' });
  assert.ok(revoked.stalePropagated && revoked.staleRunIds.length === 3);
  for (const runId of revoked.staleRunIds) await assert.rejects(native.read({ runId }), { status: 403, code: 'capture_revoked' });
  const cleanup = receipt(await act('cleanup_tainted_rules'));
  assert.ok(cleanup.event.reverted_rule_ids.length > 0);
  await act('evolve_policy');
  assert.ok(cleanup.event.reverted_rule_ids.every((id) => (cleanup.event.patch_diff.removed.some((row) => row.id === id && row.status === 'TAINTED'))));
  const cleaned = await active();
  assert.ok(cleanup.event.reverted_rule_ids.every((id) => cleaned.policy.rules[id] === undefined));
  receipt(await act('rollback_policy', { policyVersion: v1.version, userConfirmed: true }));
  const restored = await active();
  assert.equal(restored.sha256, v1.sha256);
  const replay = await pass('rollback-v1-heldout', plan.splitMs, plan.endMs);
  const rollback = compareRollback(JSON.parse(before.canonical), JSON.parse(replay.canonical));
  save('rollback-diff.json', rollback);
  save('governance.json', { root, stages: screen, initialPolicy: v1, evolvedPolicy: v2, restoredPolicy: restored,
    validation: evolved.event.patch_diff.validation, sourceCount: 1, proposedUnapprovedAttempts: 1, unapprovedReads: 0,
    manualRuleRevived: false, recoveredPngSHA256: received[0], quarantineRescue: item.item_id,
    taintedRules: cleanup.event.reverted_rule_ids, taintedRulesRevived: 0, revokedCoreRunIds: revoked.staleRunIds,
    rereadStatus: 403, rollback, events });
  assert.ok(rollback.passed, 'rollback strict text/artifact or timestamp gate failed');
} finally {
  tool.closeEvolution();
  ocr.stop();
}
