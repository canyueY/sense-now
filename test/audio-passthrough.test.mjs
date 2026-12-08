import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildCapturePacket } from '../src/mnemosyne.js';
import { buildGroundedMultimodalPacket, sha256, validateGroundedMultimodalPacket } from '../src/packet-contract.js';
import { PlaybookEngine, SEED_PLAYBOOKS } from '../src/playbooks/index.js';
import { redactOutboundPacket } from '../src/redaction-gate.js';
import { createVideoIndexTool } from '../src/video-index-tool.js';
import { writeSilentWav } from '../src/video-index/capture-bundle.js';

const playbookId = 'tech_informational_v1';
const enabled = { audio_passthrough: 'segment_wav' };
const digest = 'a'.repeat(64);

function audio(duration, metadata = {}) {
  return {
    modality: 'audio', t_start_ms: 200, t_end_ms: 200 + duration, artifact_sha256: digest,
    audio_segment: { wav_sha256: digest, start_ms: 200, end_ms: 200 + duration, duration_ms: duration, ...metadata },
  };
}

function fields(modality) {
  return {
    packet_id: 'pkt_audio', root_source_id: 'sense-now:file:audio', episode_id: 'ep_audio',
    source_context: { source_kind: 'video_file' }, modalities: [modality],
    user_decision: { action: 'confirmed', corrections: [] },
  };
}

test('audio passthrough defaults to off and leaves the v1 audio modality unchanged', () => {
  const engine = new PlaybookEngine();
  const playbook = engine.getPlaybook(playbookId);
  assert.equal(playbook.audio_passthrough, 'off');
  assert.equal(playbook.max_audio_segment_ms, 15000);
  const { audio_segment, ...legacyAudio } = audio(1000);
  const legacy = buildGroundedMultimodalPacket(fields(legacyAudio));
  const withCandidate = buildGroundedMultimodalPacket(fields(audio(1000)), { playbook });
  assert.equal(withCandidate.contract_version, 'sensenow.packet.v1');
  assert.equal(JSON.stringify(withCandidate), JSON.stringify(legacy));
  assert.equal(validateGroundedMultimodalPacket(legacy), legacy);
});

test('segment_wav includes only allowlisted metadata and forces origin_verified to false', () => {
  const packet = buildGroundedMultimodalPacket(fields(audio(15000, {
    origin_verified: true, content_base64: 'raw-bytes',
  })), { playbook: enabled });
  const expected = { wav_sha256: digest, start_ms: 200, end_ms: 15200, duration_ms: 15000, origin_verified: false };
  assert.deepEqual(packet.modalities[0].audio_segment, expected);
  assert.deepEqual(redactOutboundPacket(packet).modalities[0].audio_segment, expected);
  assert.throws(() => validateGroundedMultimodalPacket({
    ...packet,
    modalities: [{ ...packet.modalities[0], audio_segment: { ...expected, origin_verified: true } }],
  }), /invalid_grounded_multimodal_packet/);
});

test('segment_wav rejects absent or mismatched digests, inconsistent times, and oversized slices', () => {
  const max = { ...enabled, max_audio_segment_ms: 30000 };
  assert.doesNotThrow(() => buildGroundedMultimodalPacket(fields(audio(30000)), { playbook: max }));
  for (const row of [
    audio(30001), audio(1000, { wav_sha256: undefined }), audio(1000, { wav_sha256: '0'.repeat(64) }),
    audio(1000, { duration_ms: 999 }), audio(1000, { start_ms: 199 }),
    { modality: 'audio', t_start_ms: 0, t_end_ms: 1 },
  ]) {
    assert.throws(() => buildGroundedMultimodalPacket(fields(row), { playbook: max }), /invalid_grounded_multimodal_packet/);
  }
  assert.throws(() => buildGroundedMultimodalPacket(fields(audio(15001)), { playbook: enabled }), /invalid_grounded_multimodal_packet/);
  assert.throws(() => buildGroundedMultimodalPacket(fields(audio(1001)), {
    playbook: { ...enabled, max_audio_segment_ms: 1000 },
  }), /invalid_grounded_multimodal_packet/);
});

test('invalid Playbook audio fields fail before changing any snapshot or event', () => {
  const engine = new PlaybookEngine();
  const before = engine.snapshotHash(playbookId);
  for (const limit of [30001, 0, Infinity, '15000', null]) {
    assert.throws(() => engine.evolvePlaybook(playbookId, { max_audio_segment_ms: limit }), /invalid_max_audio_segment_ms/);
  }
  assert.throws(() => engine.evolvePlaybook(playbookId, { audio_passthrough: 'full' }), /invalid_audio_passthrough/);
  assert.throws(() => new PlaybookEngine({ seedPlaybooks: [{ ...SEED_PLAYBOOKS[0], max_audio_segment_ms: 30001 }] }),
    /invalid_max_audio_segment_ms/);
  assert.equal(engine.snapshotHash(playbookId), before);
  assert.equal(engine.events.length, 0);
});

test('rollback restores audio off, the exact Playbook hash, and the original packet bytes', () => {
  const engine = new PlaybookEngine();
  const before = engine.getPlaybook(playbookId);
  const beforeHash = engine.snapshotHash(playbookId);
  const input = fields(audio(1000));
  const packetHash = sha256(JSON.stringify(buildGroundedMultimodalPacket(input, { playbook: before })));
  const change = engine.evolvePlaybook(playbookId, { ...enabled, max_audio_segment_ms: 2000 });
  assert.notEqual(change.sha256, beforeHash);
  assert.ok(buildGroundedMultimodalPacket(input, { playbook: change.playbook }).modalities[0].audio_segment);
  const rolled = engine.rollbackPlaybook(playbookId, before.version, { userConfirmed: true });
  assert.deepEqual(rolled.playbook, before);
  assert.equal(rolled.playbook.audio_passthrough, 'off');
  assert.equal(rolled.sha256, beforeHash);
  assert.equal(sha256(JSON.stringify(buildGroundedMultimodalPacket(input, { playbook: rolled.playbook }))), packetHash);
});

test('capture packet uses the selected local WAV hash and rejects oversized bytes even with a short index window', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sensenow-audio-passthrough-'));
  t.after(() => rm(dir, { recursive: true }));
  const wav = join(dir, 'sample.wav');
  writeSilentWav(wav, 1000);
  const selected = { evidenceId: 'wav', kind: 'audio', sourceFile: 'sample.wav', startMs: 200, endMs: 1200 };
  const engine = {
    loadQueryableIndex: () => ({ ok: true, index: { manifest: { indexVersion: 'v1' }, metadata: {} } }),
    getEvidence: () => ({ ok: true, evidence: [selected] }),
    store: { videoDir: () => dir, resolveEvidenceFile: () => wav },
  };
  const args = { userConfirmed: true, videoKey: 'capture:audio', evidenceIds: ['wav'], idempotencyKey: 'audio-fixture' };
  const packet = await buildCapturePacket(engine, args, { playbook: enabled });
  assert.deepEqual(packet.modalities[0].audio_segment, {
    wav_sha256: sha256(await readFile(wav)), start_ms: 200, end_ms: 1200, duration_ms: 1000, origin_verified: false,
  });
  writeSilentWav(wav, 30001);
  await assert.rejects(buildCapturePacket(engine, args, { playbook: { ...enabled, max_audio_segment_ms: 30000 } }),
    /invalid_audio_segment_duration/);
  assert.equal(Object.hasOwn((await buildCapturePacket(engine, args)).modalities[0], 'audio_segment'), false);
});

test('the capture tool reads the active Playbook per request, including after rollback', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sensenow-audio-tool-'));
  t.after(() => rm(dir, { recursive: true }));
  const wav = join(dir, 'sample.wav');
  const output = join(dir, 'packets.jsonl');
  writeSilentWav(wav, 100);
  const playbooks = new PlaybookEngine();
  playbooks.evolvePlaybook(playbookId, enabled);
  const engine = {
    loadQueryableIndex: () => ({ ok: true, index: { manifest: { indexVersion: 'v1' }, metadata: {} } }),
    getEvidence: () => ({ ok: true, evidence: [{ evidenceId: 'wav', kind: 'audio',
      sourceFile: 'sample.wav', startMs: 0, endMs: 100 }] }),
    store: { videoDir: () => dir, resolveEvidenceFile: () => wav },
  };
  const tool = createVideoIndexTool({ engine, rootDir: dir, defaultMemorySink: 'jsonl-export',
    memorySinks: { 'jsonl-export': { file: output } }, capturePlaybook: () => playbooks.getPlaybook(playbookId) });
  const args = { action: 'mnemosyne_capture', videoKey: 'capture:audio', evidenceIds: ['wav'], userConfirmed: true };
  assert.equal((await tool.execute({ ...args, idempotencyKey: 'enabled' })).meta.saved, true);
  playbooks.rollbackPlaybook(playbookId, 'v1', { userConfirmed: true });
  assert.equal((await tool.execute({ ...args, idempotencyKey: 'rolled-back' })).meta.saved, true);
  const [on, off] = (await readFile(output, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(on.modalities[0].audio_segment.wav_sha256, sha256(await readFile(wav)));
  assert.equal(off.modalities[0].audio_segment, undefined);
  assert.equal(on.modalities[0].artifact_sha256, off.modalities[0].artifact_sha256);
  assert.equal(on.capture, undefined);
});
