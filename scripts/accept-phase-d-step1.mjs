import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCapturePacket } from '../src/mnemosyne.js';
import { MnemosyneNativeAdapter } from '../src/memory-sinks/mnemosyne-native.js';
import { ExternalJsonlExportAdapter } from '../src/memory-sinks/jsonl-export.js';
import { sha256 } from '../src/packet-contract.js';
import { encodePng } from '../src/png.js';
import { contentHash, videoKeyOf } from '../src/video-index/ids.js';

const { SN_ACCEPT_DIR: dir, SN_ACCEPT_URL: baseUrl, SN_ACCEPT_TOKEN: agentToken,
  SN_ACCEPT_OTHER_TOKEN: otherToken } = process.env;
assert.ok(dir && agentToken && otherToken && /^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl ?? ''));
const bankId = 'phase-d-test';
const scope = 'capture/phase-d';
const agentId = 'phase-d-plugin';
const video = join(dir, 'phase-d-input.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=white:s=16x16:r=1',
  '-t', '5', '-an', '-c:v', 'libx264', video], { windowsHide: true });
const videoKey = videoKeyOf({ kind: 'file', path: video });
const png = encodePng(Buffer.alloc(16 * 16 * 3, 255), 16, 16);
const wav = Buffer.alloc(44 + 16000);
wav.write('RIFF');
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(16000, 40);
const indexDir = join(dir, 'index');
mkdirSync(indexDir);
writeFileSync(join(indexDir, 'source.png'), png);
writeFileSync(join(indexDir, 'source.wav'), wav);
const root = `sense-now:${videoKey}`;
const { size, mtimeMs } = statSync(video);
const index = { manifest: { indexVersion: 'fixture-v1' }, metadata: { path: video, size, mtimeMs, title: 'Phase D',
  fingerprint: contentHash(`${video}|${size}|${mtimeMs}`) } };
const secret = 'phase-d-fixture-token';
const evidence = [0, 4000].flatMap((time, i) => [
  { evidenceId: `frame${i}`, kind: 'frame', startMs: time, endMs: time, contentHash: contentHash(png),
    sourceFile: 'source.png', provenance: { root_source_id: root, region: { width: 16, height: 16 } } },
  { evidenceId: `ocr${i}`, kind: 'ocr', startMs: time, endMs: time, text: `P95: 0.445 ms; Bearer ${secret}`,
    provenance: { root_source_id: root, derived_from: [`frame${i}`], source_sha256: [sha256(png)],
      regions: [{ text: `P95: 0.445 ms; Bearer ${secret}`, x: 1, y: 2, width: 5, height: 6 }] } },
  { evidenceId: `audio${i}`, kind: 'audio', startMs: time, endMs: time + 1000, contentHash: contentHash(wav),
    sourceFile: 'source.wav', provenance: { root_source_id: root, channel: 'file_audio' } },
  { evidenceId: `asr${i}`, kind: 'asr', startMs: time + 100, endMs: time + 800, text: 'Mnemosyne recall',
    provenance: { root_source_id: root, channel: 'file_audio', derived_from: [`audio${i}`], source_sha256: [sha256(wav)] } },
]).map((row) => ({ ...row, ref: `evidence://${videoKey}/${row.kind}/${row.evidenceId}` }));
const engine = { loadQueryableIndex: () => ({ ok: true, index }),
  getEvidence: ({ evidenceIds }) => ({ ok: true, evidence: evidence.filter((row) => evidenceIds.includes(row.evidenceId)) }),
  store: { videoDir: () => indexDir, resolveEvidenceFile: (_, file) => join(indexDir, file) } };
const packetAt = (i) => buildCapturePacket(engine, { videoKey, evidenceIds: ['frame', 'ocr', 'audio', 'asr'].map((id) => id + i),
  userConfirmed: true, idempotencyKey: `clip-${i}` });
const first = await packetAt(0);
const second = await packetAt(1);
const auth = { userConfirmed: true };
assert.equal(first.source_context.media_sha256, sha256(readFileSync(video)));
assert.equal(second.root_source_id, first.root_source_id);
assert.notEqual(second.episode_id, first.episode_id);
const native = new MnemosyneNativeAdapter({ baseUrl, agentId, agentToken, bankId, scope });
const file = join(dir, 'packets.jsonl');
const local = new ExternalJsonlExportAdapter({ file });
const [one, localReceipt] = await Promise.all([native.emitPacket(first, auth), local.emitPacket(first, auth)]);
const two = await native.emitPacket(second, auth);
assert.equal((await native.emitPacket(first, auth)).run_id, one.run_id);
assert.equal((await native.read({ runId: one.run_id })).run_id, one.run_id);
const raw = readFileSync(file, 'utf8');
assert.ok(!raw.includes(secret));
const out = JSON.parse(raw);
assert.equal(out.packet_id, one.packet_id);
assert.equal(localReceipt.saved, true);
assert.equal(out.source_context.media_sha256, first.source_context.media_sha256);
assert.deepEqual(out.modalities.find((row) => row.channel === 'ocr').bbox, [1, 2, 6, 8]);
assert.deepEqual(out.modalities.filter((row) => row.modality === 'speech_asr').map((row) => [row.t_start_ms, row.t_end_ms]), [[100, 800]]);
assert.equal(out.root_source_id, root);
assert.equal(out.epistemic_flags.origin_verified, false);
assert.equal(one.origin_verified, false);
assert.equal(one.claim_confidence_delta, 0);

const event = { event_id: 'integration-evolve', policy_version: 'v2', partition_scope: 'topic:mnemosyne', event_type: 'EVOLVE',
  trigger_decision_ids: ['dec-a'], source_root_ids: [root], patch_diff: { added_lexicon: ['Mnemosyne', 'Tarjan'] } };
const sync = await native.syncEvolutionEvent(event);
assert.equal(sync.synced, true);
assert.deepEqual(await native.syncEvolutionEvent(event), sync);
await assert.rejects(native.syncEvolutionEvent({ ...event, policy_version: 'v3' }), { status: 409 });
const priors = await native.queryCognitivePriors('Mnemosyne', { keywords: ['latency'], limit: 5 });
assert.deepEqual(priors.entityLexicon, ['Mnemosyne', 'Tarjan']);
assert.ok(priors.activeTaskKeywords.includes('capture/phase-d'));
assert.ok(priors.knownClaimSummaries.every((row) => row.verification_status === 'unverified'));
const other = new MnemosyneNativeAdapter({ baseUrl, agentId: 'other-plugin', agentToken: otherToken, bankId, scope });
await assert.rejects(other.queryCognitivePriors('Mnemosyne'), { status: 404 });
await assert.rejects(native.revokeSource(root, {}), /authorization_required/);
// The isolated host registers the fixture cards before the plugin invokes revocation.
await fetch(new URL('/test/derived-cards', baseUrl), { method: 'POST', body: root }).then((res) => assert.equal(res.status, 200));
const revoked = await native.revokeSource(root, { ...auth, reason: 'fixture_revoked' });
assert.deepEqual(new Set(revoked.staleRunIds), new Set([one.run_id, two.run_id]));
assert.deepEqual({ count: revoked.revokedCount, stale: revoked.stalePropagated }, { count: 8, stale: true });
for (const runId of [one.run_id, two.run_id]) await assert.rejects(native.read({ runId }), { status: 403, code: 'capture_revoked' });
assert.deepEqual(await native.pullRevokedSources(), { revokedRootSourceIds: [root] });
assert.deepEqual(await native.pullRevokedSources('2099-01-01T00:00:00+00:00'), { revokedRootSourceIds: [] });
console.log(JSON.stringify({ root, runs: [one.run_id, two.run_id], mediaSha256: first.source_context.media_sha256,
  revokedEvidence: revoked.revokedCount, staleRuns: revoked.staleRunIds.length, rereadStatus: 403,
  priorTerms: priors.entityLexicon, policyEpisode: sync.policyEpisodeId }));
