import { MemorySinkAdapter, memoryAuditHash } from './base.js';
import { sha256 } from '../packet-contract.js';

const PREFIX = '/api/v1/cognition/sensenow';
const strings = (list) => Array.isArray(list) && list.every((item) => typeof item === 'string');
const invalidReceipt = () => new Error('mnemosyne_invalid_receipt');

class HttpError extends Error {
  constructor(status, code) {
    super(`mnemosyne_capture_http_${status}`);
    this.status = status;
    this.code = code;
  }
}

export class MnemosyneNativeAdapter extends MemorySinkAdapter {
  constructor(config) {
    super('mnemosyne-native');
    const { baseUrl, agentId, agentToken, bankId, scope, taskContextId, captureTransport = 'rest' } = config;
    const url = new URL(baseUrl);
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol)
      || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('mnemosyne_loopback_target_required');
    if (![agentId, agentToken, bankId, scope].every((s) => typeof s === 'string' && s.trim())
      || !['rest', 'mcp', 'auto'].includes(captureTransport)
      || (captureTransport !== 'rest' && !(typeof taskContextId === 'string' && taskContextId.trim()))) {
      throw new Error('explicit_mnemosyne_target_required');
    }
    this.url = url;
    this.fetchImpl = config.fetchImpl || fetch;
    this.captureTransport = captureTransport;
    this.bankId = bankId;
    this.scope = scope;
    this.agentId = agentId;
    this.utilityHitReader = config.utilityHitReader;
    this.restHeaders = { 'X-Agent-Id': agentId, 'X-Agent-Token': agentToken };
    this.mcpHeaders = { 'X-Agent-Id': agentId, Authorization: `Bearer ${agentToken}`,
      'X-Task-Context-Id': taskContextId, 'X-Bank-Id': bankId, 'X-Sense-Scope': scope,
      'MCP-Protocol-Version': '2025-06-18', Accept: 'application/json, text/event-stream' };
  }

  async request(path, method, body, headers, signal) {
    let response;
    try {
      const timeout = AbortSignal.timeout(30000);
      response = await this.fetchImpl(new URL(path, this.url), { method, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { 'Content-Type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new Error('mnemosyne_capture_transport_failed'); }
    if (!response.ok) {
      const detail = await response.json?.().catch(() => null);
      throw new HttpError(response.status, detail?.detail?.code === 'capture_revoked' ? 'capture_revoked' : undefined);
    }
    try { return await response.json(); } catch { throw invalidReceipt(); }
  }

  rest(path, method, body, signal) {
    return this.request(PREFIX + path, method, body, this.restHeaders, signal);
  }

  async mcp(name, args, signal) {
    const reply = await this.request('/mcp/sensenow', 'POST', { jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: { ...args, bank_id: this.bankId, scope: this.scope } } }, this.mcpHeaders, signal);
    if (reply?.jsonrpc !== '2.0' || reply.id !== 1 || reply.result?.isError || reply.result?.content?.[0]?.type !== 'text') {
      throw invalidReceipt();
    }
    try { return JSON.parse(reply.result.content[0].text); } catch { throw invalidReceipt(); }
  }

  async emitPacket(packet, authContext) {
    this.checkEmission(packet, authContext);
    const capture = packet.capture;
    if (!capture || packet.root_source_id !== `sense-now:${capture.video_key}`
      || (capture.episode && capture.episode.episodeId !== packet.episode_id)
      || !Array.isArray(capture.evidence) || !capture.evidence.length
      || capture.evidence.some((item) => item.provenance?.root_source_id != null
        && item.provenance.root_source_id !== packet.root_source_id)) throw new Error('native_capture_anchors_required');
    const { signal } = authContext;
    const { episode, video_key, index_version, idempotency_key } = capture;
    const base = { protocol: 'sensenow.capture.v1', video_key, index_version, idempotency_key };
    const writeRest = () => {
      const evidence = capture.evidence.map((item) => {
        const modalities = packet.modalities.filter((row) => row.evidence_id === item.id).map((row) => ({
          modality: row.modality, channel: row.channel, bbox: row.bbox, frame_pts_ms: row.frame_pts_ms,
          t_start_ms: row.t_start_ms, t_end_ms: row.t_end_ms, artifact_sha256: row.artifact_sha256,
          extraction_status: row.extraction_status,
        }));
        const { episode_segments, ...provenance } = item.provenance;
        return { ...item, provenance: { ...provenance, sensenow_packet: { contract_version: packet.contract_version,
          packet_id: packet.packet_id, episode_id: packet.episode_id, root_source_id: packet.root_source_id,
          source_context: packet.source_context, epistemic_flags: packet.epistemic_flags, modalities } } };
      });
      return this.rest('/captures', 'POST', { ...base, bank_id: this.bankId, scope: this.scope, evidence }, signal);
    };
    let transport = episode && this.captureTransport !== 'rest' ? 'mcp' : 'rest';
    let result;
    if (transport === 'mcp') {
      try {
        result = await this.mcp('sensenow_capture', { ...base, episode, userConfirmed: true, evidence: capture.evidence }, signal);
      } catch (error) {
        if (this.captureTransport !== 'auto' || ![404, 405].includes(error.status)) throw error;
        transport = 'rest';
      }
    }
    if (transport === 'rest') result = await writeRest();
    if (result?.saved !== true || !result.run_id || !strings(result.observation_ids) || !result.observation_ids.length
      || !strings(result.evidence_ids) || !result.evidence_ids.length || result.bank_id !== this.bankId
      || result.scope !== this.scope || result.actor_id !== this.agentId || result.auto_verified !== false
      || result.knowledge_activated !== false || result.claim_id != null || result.revoked || result.status === 'STALE'
      || (transport === 'mcp' ? result.origin_verified !== false || result.episode_id !== packet.episode_id
        : result.video_key !== video_key || result.status !== 'NeedsReview'
          || (result.origin_verified != null && result.origin_verified !== false))) throw invalidReceipt();
    return { ...result, saved: true, sinkType: this.sinkType, remoteIds: [result.run_id, ...result.observation_ids, ...result.evidence_ids],
      auditHash: result.payload_sha256 || memoryAuditHash(result), transport, packet_id: packet.packet_id,
      root_source_id: packet.root_source_id, episode_id: packet.episode_id, origin_verified: false, claim_confidence_delta: 0 };
  }

  async read({ runId, itemId, anchorIndex }, { signal } = {}) {
    let result;
    if (this.captureTransport !== 'rest') {
      try { result = await this.mcp('sensenow_read', { run_id: runId, item_id: itemId, anchor_index: anchorIndex }, signal); }
      catch (error) {
        if (itemId !== undefined || this.captureTransport !== 'auto' || ![404, 405].includes(error.status)) throw error;
      }
    }
    if (itemId !== undefined) {
      if (!['audio/wav', 'image/png'].includes(result?.media_type) || result.origin_verified !== false
        || typeof result.content_base64 !== 'string' || sha256(Buffer.from(result.content_base64, 'base64')) !== result.sha256) {
        throw new Error('mnemosyne_invalid_excerpt');
      }
    } else {
      result ??= await this.rest(`/captures/${encodeURIComponent(runId)}`, 'GET', undefined, signal);
      if (result?.run_id !== runId || result.bank_id !== this.bankId || result.scope !== this.scope) throw invalidReceipt();
    }
    return result;
  }

  async revokeSource(rootSourceId, authContext) {
    if (authContext?.userConfirmed !== true) throw new Error('capture_authorization_required');
    const result = await this.rest('/revocations', 'POST', { bank_id: this.bankId, root_source_id: rootSourceId,
      reason: authContext.reason }, authContext.signal);
    if (result?.ok !== true || result.bank_id !== this.bankId || result.root_source_id !== rootSourceId
      || !Number.isSafeInteger(result.revoked_count) || result.revoked_count < 0
      || typeof result.stale_propagated !== 'boolean' || !strings(result.stale_run_ids)) throw invalidReceipt();
    return { revokedCount: result.revoked_count, stalePropagated: result.stale_propagated, staleRunIds: result.stale_run_ids };
  }

  async pullRevokedSources(sinceTs, { signal } = {}) {
    const query = new URLSearchParams({ bank_id: this.bankId });
    if (sinceTs != null) query.set('since', sinceTs);
    const result = await this.rest(`/revocations?${query}`, 'GET', undefined, signal);
    if (result?.ok !== true || result.bank_id !== this.bankId || !strings(result.revoked_root_source_ids)) throw invalidReceipt();
    return { revokedRootSourceIds: result.revoked_root_source_ids };
  }

  async queryCognitivePriors(topicHint, { signal, keywords, limit } = {}) {
    const result = await this.rest('/priors/query', 'POST', { bank_id: this.bankId, topic_hint: topicHint, keywords, limit }, signal);
    if (result?.ok !== true || result.bank_id !== this.bankId || !strings(result.entity_lexicon)
      || !strings(result.active_task_keywords) || !Array.isArray(result.known_claim_summaries)) throw invalidReceipt();
    return { entityLexicon: result.entity_lexicon, activeTaskKeywords: result.active_task_keywords,
      knownClaimSummaries: result.known_claim_summaries };
  }

  async queryUtilityHits(packetIds, { signal } = {}) {
    if (typeof this.utilityHitReader !== 'function') return super.queryUtilityHits();
    return this.utilityHitReader(packetIds, { signal, bankId: this.bankId, scope: this.scope });
  }

  async syncEvolutionEvent(event, { signal } = {}) {
    const { event_id, policy_version, partition_scope, event_type, trigger_decision_ids, source_root_ids,
      patch_diff, reverted_rule_ids } = event;
    const result = await this.rest('/evolution-events', 'POST', { bank_id: this.bankId, event_id, policy_version,
      partition_scope, event_type, trigger_decision_ids, source_root_ids, patch_diff, reverted_rule_ids }, signal);
    if (result?.synced !== true || result.bank_id !== this.bankId || result.actor_id !== this.agentId
      || result.event_id !== event_id || typeof result.policy_episode_id !== 'string'
      || result.auto_verified !== false || result.knowledge_activated !== false) throw invalidReceipt();
    return { synced: true, policyEpisodeId: result.policy_episode_id };
  }
}
