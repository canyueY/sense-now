/** Explicit, bounded SenseNow -> Core bridge. No default Bank or admin token. */
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { buildGroundedMultimodalPacket, sha256 } from './packet-contract.js';
import { MnemosyneNativeAdapter } from './memory-sinks/mnemosyne-native.js';
import { packetAudioPolicy } from './playbooks/audio-policy.js';
import { decodePcm16Wav } from './primitives/audio-rhythm-mood.js';
import { contentHash, videoKeyOf } from './video-index/ids.js';
import { buildMultimodalEpisodes, frameBox } from './video-index/multimodal-episode.js';

const sha = (data) => createHash('sha256').update(data).digest('hex');

function revisionOf(view) {
  const version = view.index?.manifest?.indexVersion;
  return view.layout === 'chunk_catalog'
    ? `${version}:${sha(JSON.stringify({ catalog: view.catalog, revisions: (view.loadedChunks || []).map((c) => c.manifest?.revision) }))}`
    : version;
}

export function buildCapture(engine, args, target, episode = null, playbookEngine = null) {
  if (args.userConfirmed !== true) throw new Error('capture_authorization_required');
  if (!args.idempotencyKey || typeof args.idempotencyKey !== 'string') throw new Error('idempotency_key_required');
  const selected = args.evidenceIds;
  const maxItems = episode ? 24 : 8;
  const range = Number.isFinite(args.startMs) && Number.isFinite(args.endMs)
    && args.startMs >= 0 && args.endMs >= args.startMs && args.endMs - args.startMs <= 60000;
  if ((!Array.isArray(selected) || !selected.length) && !range) throw new Error('explicit_evidence_selection_required');
  if (selected && (!Array.isArray(selected) || selected.length > maxItems || new Set(selected).size !== selected.length)) throw new Error('capture_evidence_budget');
  const view = engine.loadQueryableIndex(args.videoKey, { startMs: args.startMs, endMs: args.endMs });
  if (!view.ok || !view.index?.manifest?.indexVersion) throw new Error('capture_index_unavailable');
  const manifest = view.index.manifest;
  const indexVersion = revisionOf(view);
  if (args.expectedIndexVersion && indexVersion !== args.expectedIndexVersion) throw new Error('capture_index_version_conflict');
  const got = engine.getEvidence({ videoKey: args.videoKey, evidenceIds: selected || [], startMs: args.startMs, endMs: args.endMs });
  if (!got.ok || !got.evidence.length || got.evidence.length > maxItems) throw new Error('capture_evidence_budget');
  if (selected && selected.some((id) => !got.evidence.some((e) => e.evidenceId === id))) throw new Error('capture_evidence_missing');
  const dir = realpathSync(engine.store.videoDir(args.videoKey));
  let total = 0;
  const evidence = got.evidence.map((e) => {
    const item = { id: e.evidenceId, ref: e.ref, kind: e.kind, start_ms: e.startMs, end_ms: e.endMs,
      index_content_hash: e.contentHash ?? null, provenance: e.provenance || {} };
    let data;
    if (e.kind === 'audio' && playbookEngine?.isAudioRevoked(`sense-now:${args.videoKey}`)) {
      throw new Error('audio_source_revoked');
    }
    if (e.kind === 'frame' || e.kind === 'audio') {
      if (!e.sourceFile) throw new Error('capture_frame_bytes_unavailable');
      const file = realpathSync(engine.store.resolveEvidenceFile(args.videoKey, e.sourceFile));
      const rel = relative(dir, file);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('capture_path_escape');
      if (statSync(file).size > 2 * 1024 * 1024) throw new Error('capture_byte_budget');
      data = readFileSync(file);
      item.content_base64 = data.toString('base64');
    } else if (e.kind === 'subtitle' || e.kind === 'asr' || e.kind === 'ocr' || e.kind === 'uia') {
      const records = [...(view.index.subtitles || []), ...(view.index.subtitleSegments || []), ...(view.index.utterances || [])];
      const record = records.find((r) => r.evidenceId === e.evidenceId || r.evidenceIds?.includes(e.evidenceId));
      const text = e.text ?? record?.rawText ?? record?.text;
      if (typeof text !== 'string' || !text.trim() || text.length > 16000) throw new Error('capture_text_unavailable');
      item.text = text;
      data = Buffer.from(text, 'utf8');
    } else throw new Error('capture_evidence_kind_unsupported');
    total += data.length;
    if (data.length > 2 * 1024 * 1024 || total > 8 * 1024 * 1024) throw new Error('capture_byte_budget');
    if (episode && e.kind === 'asr') {
      item.provenance = { ...item.provenance, episode_segments: episode.audio.filter((part) => part.evidenceId === e.evidenceId)
        .map(({ text, startMs, endMs, words, source }) => ({ text, startMs, endMs, words: words.map((word) => ({
          text: word.text, startMs: word.startMs + source.startMs, endMs: word.endMs + source.startMs,
        })) })) };
    }
    item.sha256 = sha(data);
    return item;
  });
  if (revisionOf(engine.loadQueryableIndex(args.videoKey, { startMs: args.startMs, endMs: args.endMs })) !== indexVersion) throw new Error('capture_index_changed_during_read');
  return { protocol: 'sensenow.capture.v1', bank_id: target.bankId, scope: target.scope,
    video_key: args.videoKey, index_version: indexVersion, idempotency_key: args.idempotencyKey,
    ...(episode ? { episode: { episodeId: episode.episodeId, startMs: episode.startMs }, userConfirmed: true }
      : { claim: args.mnemosyneClaim || null }), evidence };
}

function episodeCapture(engine, args, target, playbookEngine) {
  if (args.userConfirmed !== true) throw new Error('capture_authorization_required');
  if (args.mnemosyneClaim) throw new Error('claim_proposal_requires_governed_workflow');
  if (!/^[a-f0-9]{64}$/.test(args.episodeId ?? '')) throw new Error('explicit_episode_required');
  const { manifest, metadata, evidenceIndex, utterances } = engine.store.loadIndex(args.videoKey);
  const root = `sense-now:${args.videoKey}`;
  const episode = metadata.capture?.root_source_id === root
    && buildMultimodalEpisodes(root, evidenceIndex, utterances).find((item) => item.episodeId === args.episodeId);
  if (!episode) throw new Error('episode_unavailable');
  if (args.expectedIndexVersion && args.expectedIndexVersion !== manifest.indexVersion) throw new Error('capture_index_version_conflict');
  const required = [...episode.frames.map((row) => row.evidenceId),
    ...episode.screen.map((row) => row.evidenceId),
    ...episode.audio.flatMap((row) => [row.source.evidenceId, row.evidenceId])];
  const body = buildCapture(engine, { ...args, evidenceIds: [...new Set(required)], startMs: undefined, endMs: undefined,
    expectedIndexVersion: manifest.indexVersion }, target, episode, playbookEngine);
  return { body, metadata, episode };
}

export function buildEpisodeCapture(engine, args, target, { playbookEngine } = {}) {
  return episodeCapture(engine, args, target, playbookEngine).body;
}

async function mediaHash(metadata, videoKey, signal) {
  if (!videoKey.startsWith('file:') || !metadata?.path) return null;
  const { path, size, mtimeMs, fingerprint } = metadata;
  if (videoKeyOf({ kind: 'file', path }) !== videoKey || fingerprint !== contentHash(`${path}|${size}|${mtimeMs}`)) return null;
  const before = statSync(path);
  if (!before.isFile() || before.size !== size || before.mtimeMs !== mtimeMs) throw new Error('capture_media_changed');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal: signal ?? undefined })) hash.update(chunk);
  const after = statSync(path);
  if (after.ino !== before.ino || after.size !== size || after.mtimeMs !== mtimeMs) throw new Error('capture_media_changed');
  return hash.digest('hex');
}

function captureModalities(body, episode, audioPolicy) {
  const anchorById = new Map(body.evidence.map((item) => [item.id, item]));
  return body.evidence.flatMap((item) => {
    const p = item.provenance;
    const evidence_id = item.id;
    if (item.kind === 'frame') return [{ evidence_id, modality: 'frame', frame_pts_ms: item.start_ms, artifact_sha256: item.sha256 }];
    if (item.kind === 'ocr' || item.kind === 'uia') {
      const screen = episode?.screen.find((row) => row.evidenceId === evidence_id);
      const anchor = anchorById.get(p.paired_frame_id ?? p.derived_from?.[0]);
      const regions = Array.isArray(p.regions) ? p.regions.filter((region) => typeof region?.text === 'string' && region.text.trim()) : [];
      const parts = screen?.parts ?? (regions.length
        ? regions.map((region) => ({ text: region.text, bbox: frameBox(region, anchor?.provenance?.region) }))
        : [{ text: item.text, bbox: p.bbox }]);
      return parts.map((part) => ({ evidence_id, modality: 'frame_text', channel: item.kind,
        text: part.text, bbox: part.bbox ?? null, frame_pts_ms: item.start_ms,
        artifact_sha256: anchor?.sha256 ?? null, extraction_status: 'COMPLETED' }));
    }
    if (item.kind === 'asr') {
      const segments = episode?.audio.filter((row) => row.evidenceId === evidence_id);
      return (segments?.length ? segments : [{ text: item.text, startMs: item.start_ms, endMs: item.end_ms, channel: p.channel }])
        .map((row) => ({ evidence_id, modality: 'speech_asr', channel: row.channel ?? null, text: row.text,
          t_start_ms: row.startMs, t_end_ms: row.endMs,
          artifact_sha256: anchorById.get(row.source?.evidenceId ?? p.derived_from?.[0])?.sha256 ?? null }));
    }
    const modality = { evidence_id, modality: item.kind, channel: item.kind === 'audio' ? p.channel ?? null : null,
      text: item.text ?? null, t_start_ms: item.start_ms, t_end_ms: item.end_ms, artifact_sha256: item.sha256 };
    if (item.kind === 'audio' && audioPolicy.audio_passthrough === 'segment_wav') {
      const duration_ms = item.end_ms - item.start_ms;
      const { samples, sampleRate } = decodePcm16Wav(Buffer.from(item.content_base64, 'base64'));
      const wavDurationMs = samples.length / sampleRate * 1000;
      if (!Number.isFinite(wavDurationMs) || wavDurationMs <= 0 || wavDurationMs > audioPolicy.max_audio_segment_ms) {
        throw new Error('invalid_audio_segment_duration');
      }
      modality.audio_segment = { wav_sha256: item.sha256, start_ms: item.start_ms, end_ms: item.end_ms, duration_ms };
    }
    return [modality];
  });
}

export async function buildCapturePacket(engine, args, { signal, playbook, playbookEngine } = {}) {
  if (args.mnemosyneClaim) throw new Error('claim_proposal_requires_governed_workflow');
  const audioPolicy = packetAudioPolicy(playbook);
  const target = {};
  const { body, metadata, episode } = args.episodeId ? episodeCapture(engine, args, target, playbookEngine) : {
    body: buildCapture(engine, args, target, null, playbookEngine),
    metadata: engine.loadQueryableIndex(args.videoKey, { startMs: args.startMs, endMs: args.endMs }).index?.metadata,
  };
  const root = `sense-now:${body.video_key}`;
  if (body.evidence.some((item) => item.provenance.root_source_id != null && item.provenance.root_source_id !== root)) {
    throw new Error('capture_source_root_mismatch');
  }
  const anchors = body.evidence.filter((item) => item.kind === 'frame' || item.kind === 'audio');
  const anchorHashes = new Map(anchors.map((item) => [item.id, item.sha256]));
  const anchorsVerified = anchors.length > 0
    && anchors.every((item) => item.index_content_hash === `sha256:${item.sha256}`)
    && body.evidence.every(({ kind, provenance: p }) => {
      if (kind === 'uia') return anchorHashes.has(p.paired_frame_id) && anchorHashes.get(p.paired_frame_id) === p.paired_frame_sha256;
      if (kind !== 'ocr' && kind !== 'asr') return true;
      return Array.isArray(p.derived_from) && p.derived_from.length > 0
        && p.derived_from.every((id, i) => anchorHashes.has(id) && anchorHashes.get(id) === p.source_sha256?.[i]);
    });
  const episodeId = episode?.episodeId ?? sha256(JSON.stringify([root, body.index_version,
    body.evidence.map((row) => row.id).sort()]));
  const sourceKind = metadata?.capture ? 'live_capture' : body.video_key.startsWith('capture:') ? 'desktop_window' : 'video_file';
  const mediaSha = await mediaHash(metadata, body.video_key, signal);
  if (playbookEngine?.isAudioRevoked(root) && body.evidence.some((item) => item.kind === 'audio')) {
    throw new Error('audio_source_revoked');
  }
  return buildGroundedMultimodalPacket({
    packet_id: `pkt_${sha256(JSON.stringify([root, episodeId, body.index_version, body.idempotency_key]))}`,
    root_source_id: root,
    episode_id: episodeId,
    source_context: { source_kind: sourceKind, app_or_channel: metadata?.capture?.app ?? metadata?.owner ?? null,
      window_or_video_title: metadata?.title ?? null, media_sha256: mediaSha },
    modalities: captureModalities(body, episode, audioPolicy),
    epistemic_flags: { source_artifact_verified: anchorsVerified },
    user_decision: { action: 'confirmed', reason_tag: null, corrections: [], decided_at: null },
    capture: { video_key: body.video_key, index_version: body.index_version, idempotency_key: body.idempotency_key,
      episode: body.episode, evidence: body.evidence },
  }, { playbook: audioPolicy });
}

export function createMnemosyneBridge(config) {
  if (!config) return null;
  const adapter = new MnemosyneNativeAdapter({ ...config,
    captureTransport: config.captureTransport ?? (config.taskContextId ? 'auto' : 'rest') });
  adapter.capture = async (engine, args, { signal, playbook, playbookEngine } = {}) => adapter.emitPacket(
    await buildCapturePacket(engine, args, { signal, playbook, playbookEngine }), { userConfirmed: args.userConfirmed, signal });
  return adapter;
}
