/** Explicit, bounded SenseNow -> Core bridge. No default Bank or admin token. */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { buildMultimodalEpisodes } from './video-index/multimodal-episode.js';

const sha = (data) => createHash('sha256').update(data).digest('hex');

function revisionOf(view) {
  const version = view.index?.manifest?.indexVersion;
  return view.layout === 'chunk_catalog'
    ? `${version}:${sha(JSON.stringify({ catalog: view.catalog, revisions: (view.loadedChunks || []).map((c) => c.manifest?.revision) }))}`
    : version;
}

export function buildCapture(engine, args, target, episode = null) {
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
      const text = e.text ?? records.find((r) => r.evidenceId === e.evidenceId || r.evidenceIds?.includes(e.evidenceId))?.text;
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

export function buildEpisodeCapture(engine, args, target) {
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
  return buildCapture(engine, { ...args, evidenceIds: [...new Set(required)], startMs: undefined, endMs: undefined,
    expectedIndexVersion: manifest.indexVersion }, target, episode);
}

export function createMnemosyneBridge(config) {
  if (!config) return null;
  const { baseUrl, agentId, agentToken, bankId, scope, taskContextId } = config;
  const url = new URL(baseUrl);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol)
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('mnemosyne_loopback_target_required');
  if (![baseUrl, agentId, agentToken, bankId, scope, taskContextId].every((s) => typeof s === 'string' && s.trim())) {
    throw new Error('explicit_mnemosyne_target_required');
  }
  async function invoke(name, args, signal) {
    let response;
    try {
      response = await (config.fetchImpl || fetch)(new URL('/mcp/sensenow', url), {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-06-18', 'X-Agent-Id': agentId, Authorization: `Bearer ${agentToken}`,
          'X-Task-Context-Id': taskContextId, 'X-Bank-Id': bankId, 'X-Sense-Scope': scope },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name,
          arguments: { ...args, bank_id: bankId, scope } } }),
      });
    } catch { throw new Error('mnemosyne_capture_transport_failed'); }
    if (!response.ok) throw new Error(`mnemosyne_capture_http_${response.status}`);
    const reply = await response.json();
    if (reply.jsonrpc !== '2.0' || reply.id !== 1 || reply.result?.isError || reply.result?.content?.[0]?.type !== 'text') {
      throw new Error('mnemosyne_invalid_receipt');
    }
    return JSON.parse(reply.result.content[0].text);
  }
  return {
    async capture(engine, args, { signal } = {}) {
      const body = buildEpisodeCapture(engine, args, { bankId, scope });
      const result = await invoke('sensenow_capture', body, signal);
      if (result.saved !== true || !result.run_id || !result.observation_ids?.length || !result.evidence_ids?.length
        || result.bank_id !== bankId || result.scope !== scope || result.actor_id !== agentId
        || result.episode_id !== args.episodeId || result.origin_verified !== false
        || result.auto_verified !== false || result.knowledge_activated !== false) throw new Error('mnemosyne_invalid_receipt');
      return result;
    },
    async read({ runId, itemId, anchorIndex }, { signal } = {}) {
      const result = await invoke('sensenow_read', { run_id: runId, item_id: itemId, anchor_index: anchorIndex }, signal);
      if (itemId !== undefined) {
        if (!['audio/wav', 'image/png'].includes(result.media_type) || result.origin_verified !== false
          || typeof result.content_base64 !== 'string' || sha(Buffer.from(result.content_base64, 'base64')) !== result.sha256) {
          throw new Error('mnemosyne_invalid_excerpt');
        }
      } else if (result.run_id !== runId || result.bank_id !== bankId || result.scope !== scope) {
        throw new Error('mnemosyne_invalid_receipt');
      }
      return result;
    },
  };
}
