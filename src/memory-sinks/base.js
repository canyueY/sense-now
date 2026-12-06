import { sha256, validateGroundedMultimodalPacket } from '../packet-contract.js';

export const memoryAuditHash = (value) => sha256(JSON.stringify(value));

export class MemorySinkAdapter {
  constructor(sinkType) {
    this.sinkType = sinkType;
  }

  checkEmission(packet, authContext) {
    validateGroundedMultimodalPacket(packet);
    if (authContext?.userConfirmed !== true || !['confirmed', 'optional_saved', 'corrected'].includes(packet.user_decision.action)) {
      throw new Error('capture_authorization_required');
    }
  }

  async emitPacket() { throw new Error('memory_sink_emit_not_supported'); }
  async revokeSource() { return { revokedCount: 0, stalePropagated: false, supported: false }; }
  async queryUtilityHits() { return {}; }
  async queryCognitivePriors() { return { entityLexicon: [], activeTaskKeywords: [], knownClaimSummaries: [] }; }
  async syncEvolutionEvent() { return { synced: false, policyEpisodeId: null }; }
  async pullRevokedSources() { return { revokedRootSourceIds: [] }; }
}
