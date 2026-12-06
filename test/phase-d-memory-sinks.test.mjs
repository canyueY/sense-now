import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGroundedMultimodalPacket, validateGroundedMultimodalPacket } from '../src/packet-contract.js';
import { ExternalJsonlExportAdapter } from '../src/memory-sinks/jsonl-export.js';
import { GenericMcpSinkAdapter } from '../src/memory-sinks/generic-mcp.js';
import { createVideoIndexTool } from '../src/video-index-tool.js';

const confirmed = { userConfirmed: true };
const digest = 'a'.repeat(64);

function packet() {
  return buildGroundedMultimodalPacket({
    packet_id: 'pkt_step1', root_source_id: 'sense-now:capture:fixture', episode_id: 'ep_test',
    source_context: { source_kind: 'live_capture', app_or_channel: 'test',
      window_or_video_title: 'Bearer example_token', media_sha256: digest },
    modalities: [{ modality: 'frame_text', channel: 'ocr', text: 'LATENCY: 0.445 ms; api-key="private key"',
      bbox: [1, 2, 3, 4], frame_pts_ms: 9, artifact_sha256: digest, extraction_status: 'COMPLETED' },
    { modality: 'speech_asr', channel: 'system_mix', text: 'Correction code: rawTestSecret',
      t_start_ms: 8, t_end_ms: 12, artifact_sha256: digest }],
    user_decision: { action: 'corrected', reason_tag: 'token=secretReason', decided_at: '2026-12-06T00:25:00+08:00',
      corrections: [{ raw: 'sk-dummy12345678', corrected: 'Mnemosyne', scope: 'lexicon' }] },
    epistemic_flags: { source_artifact_verified: true, origin_verified: true, claim_confidence_delta: 10 },
    capture: { evidence: [{ content_base64: 'ineligible-bytes', provenance: { token: 'ineligible-provenance' } }] },
  });
}

test('packet integrity and decisions cannot promote truth; malformed coordinates and time ranges fail validation', () => {
  const original = packet();
  assert.deepEqual(original.epistemic_flags, { origin_verified: false, source_artifact_verified: true,
    claim_confidence_delta: 0, status: 'NeedsReview' });
  for (const flags of [{ origin_verified: true }, { claim_confidence_delta: 1 }]) {
    assert.throws(() => validateGroundedMultimodalPacket({ ...original,
      epistemic_flags: { ...original.epistemic_flags, ...flags } }), /invalid_grounded/);
  }
  for (const modality of [{ ...original.modalities[0], bbox: [4, 0, 1, 2] },
    { ...original.modalities[1], t_end_ms: 2 }]) {
    assert.throws(() => validateGroundedMultimodalPacket({ ...original, modalities: [modality] }), /invalid_grounded/);
  }
});

test('JSONL/Mem0 export strips secrets and native payload, retains hashes/locators and emits a tombstone', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sensenow-jsonl-'));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, 'output.jsonl');
  const sink = new ExternalJsonlExportAdapter({ file, format: 'mem0', secrets: ['rawTestSecret'] });
  const original = packet();
  await assert.rejects(sink.emitPacket(original, {}), /authorization_required/);
  await assert.rejects(sink.emitPacket({ ...original, root_source_id: 'sk-sensitiveroot' }, confirmed), /unsafe_outbound_id/);
  const receipt = await sink.emitPacket(original, confirmed);
  assert.deepEqual(receipt.remoteIds, [original.packet_id]);
  assert.match(receipt.auditHash, /^[a-f0-9]{64}$/);
  assert.equal((await sink.revokeSource(original.root_source_id, confirmed)).tombstoneExported, true);
  const raw = await readFile(file, 'utf8');
  assert.doesNotMatch(raw, /example_token|private key|rawTestSecret|secretReason|sk-dummy|ineligible-/);
  const [row, revoked] = raw.trimEnd().split('\n').map(JSON.parse);
  assert.equal(row.infer, false);
  assert.equal(row.metadata.epistemic_flags.origin_verified, false);
  assert.equal(row.metadata.source_context.media_sha256, digest);
  assert.equal(row.metadata.modalities[1].t_end_ms, 12);
  assert.deepEqual(row.metadata.modalities[0].bbox, [1, 2, 3, 4]);
  assert.equal(revoked.root_source_id, original.root_source_id);
  assert.match(original.modalities[1].text, /rawTestSecret/);
});

test('generic MCP gates outbound packets and reports absent optional capabilities honestly', async () => {
  let requests = 0;
  const original = packet();
  const sink = new GenericMcpSinkAdapter({ emitTool: 'store_observation', secrets: ['rawTestSecret'], call: async (request) => {
    requests += 1;
    assert.equal(request.method, 'tools/call');
    assert.equal(request.params.name, 'store_observation');
    const safe = request.params.arguments.packet;
    assert.equal(safe.root_source_id, original.root_source_id);
    assert.equal(safe.epistemic_flags.origin_verified, false);
    assert.doesNotMatch(JSON.stringify(safe), /rawTestSecret|ineligible-|private key/);
    return { jsonrpc: '2.0', id: request.id, result: { structuredContent: { saved: true, remoteIds: ['obs_mcp'] } } };
  } });
  assert.equal((await sink.emitPacket(original, confirmed)).sinkType, 'generic-mcp');
  assert.deepEqual(await sink.queryUtilityHits([original.packet_id]), {});
  assert.deepEqual(await sink.queryCognitivePriors('test'), { entityLexicon: [], activeTaskKeywords: [], knownClaimSummaries: [] });
  assert.deepEqual(await sink.syncEvolutionEvent({}), { synced: false, policyEpisodeId: null });
  assert.deepEqual(await sink.pullRevokedSources(), { revokedRootSourceIds: [] });
  assert.equal((await sink.revokeSource(original.root_source_id, confirmed)).stalePropagated, false);
  assert.equal(requests, 1);
  const failed = new GenericMcpSinkAdapter({ emitTool: 'store_observation', call: async ({ id }) => ({
    jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'remote rejection' }] },
  }) });
  await assert.rejects(failed.emitPacket(original, confirmed), /invalid_receipt/);
});

test('explicitly configured external sink works through the historical mnemosyne_capture action without Core', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sensenow-route-'));
  t.after(() => rm(dir, { recursive: true }));
  const videoKey = 'file:step1-fixture';
  const evidence = [{ evidenceId: 'sub', kind: 'subtitle', text: 'token:TopSecret', startMs: 1, endMs: 2,
    ref: `evidence://${videoKey}/subtitle/sub` }];
  const engine = { loadQueryableIndex: () => ({ ok: true, index: { manifest: { indexVersion: 'r1' } } }),
    getEvidence: () => ({ ok: true, evidence }), store: { videoDir: () => dir } };
  const file = join(dir, 'out.jsonl');
  const tool = createVideoIndexTool({ engine, rootDir: dir, defaultMemorySink: 'jsonl-export',
    memorySinks: { 'jsonl-export': { file } } });
  const args = { action: 'mnemosyne_capture', videoKey, evidenceIds: ['sub'], idempotencyKey: 'step1',
    userConfirmed: true };
  assert.equal((await tool.execute(args)).meta.sinkType, 'jsonl-export');
  const exported = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(exported.modalities[0].text, '[REDACTED]');
  assert.equal(exported.root_source_id, `sense-now:${videoKey}`);
  assert.equal((await tool.execute({ ...args, memorySink: 'generic-mcp' })).meta.saved, false);
  await assert.rejects(tool.execute({ ...args, userConfirmed: false }), /authorization_required/);
});
