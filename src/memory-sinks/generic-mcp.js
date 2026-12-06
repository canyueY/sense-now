import { randomUUID } from 'node:crypto';
import { MemorySinkAdapter, memoryAuditHash } from './base.js';
import { outboundId, redactOutboundPacket } from '../redaction-gate.js';

export class GenericMcpSinkAdapter extends MemorySinkAdapter {
  constructor({ call, emitTool, revokeTool, utilityTool, secrets = [] } = {}) {
    super('generic-mcp');
    if (typeof call !== 'function' || typeof emitTool !== 'string' || !emitTool.trim()) {
      throw new Error('explicit_generic_mcp_target_required');
    }
    this.call = call;
    this.emitTool = emitTool;
    this.revokeTool = revokeTool;
    this.utilityTool = utilityTool;
    this.secrets = secrets.filter((value) => typeof value === 'string' && value.length);
  }

  async invoke(name, args, signal) {
    const id = randomUUID();
    const reply = await this.call({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name, arguments: args } }, { signal });
    if (reply?.jsonrpc !== '2.0' || reply.id !== id || reply.error || !reply.result || reply.result.isError) {
      throw new Error('generic_mcp_invalid_receipt');
    }
    if (reply.result.structuredContent) return reply.result.structuredContent;
    try {
      const content = reply.result.content?.[0];
      return content?.type === 'text' ? JSON.parse(content.text) : {};
    } catch { throw new Error('generic_mcp_invalid_receipt'); }
  }

  async emitPacket(packet, authContext) {
    this.checkEmission(packet, authContext);
    const safe = redactOutboundPacket(packet, this.secrets);
    const result = await this.invoke(this.emitTool, { packet: safe }, authContext.signal);
    if (result?.saved !== true || !Array.isArray(result.remoteIds) || !result.remoteIds.every((id) => typeof id === 'string')) {
      throw new Error('generic_mcp_invalid_receipt');
    }
    return { saved: true, sinkType: this.sinkType, remoteIds: result.remoteIds, auditHash: memoryAuditHash(safe) };
  }

  async revokeSource(rootSourceId, authContext) {
    if (!this.revokeTool) return super.revokeSource();
    if (authContext?.userConfirmed !== true) throw new Error('capture_authorization_required');
    const result = await this.invoke(this.revokeTool, { root_source_id: outboundId(rootSourceId, this.secrets) }, authContext.signal);
    if (!Number.isSafeInteger(result?.revokedCount) || result.revokedCount < 0 || typeof result.stalePropagated !== 'boolean') {
      throw new Error('generic_mcp_invalid_receipt');
    }
    return result;
  }

  async queryUtilityHits(packetIds, { signal } = {}) {
    if (!this.utilityTool) return super.queryUtilityHits();
    const ids = packetIds.map((id) => outboundId(id, this.secrets));
    const result = await this.invoke(this.utilityTool, { packet_ids: ids }, signal);
    return Object.fromEntries(ids.filter((id) => Number.isSafeInteger(result?.[id]) && result[id] >= 0)
      .map((id) => [id, result[id]]));
  }
}
