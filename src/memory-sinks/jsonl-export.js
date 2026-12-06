import { appendFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { MemorySinkAdapter, memoryAuditHash } from './base.js';
import { outboundId, redactOutboundPacket } from '../redaction-gate.js';

export class ExternalJsonlExportAdapter extends MemorySinkAdapter {
  constructor({ file, format = 'packet', secrets = [] } = {}) {
    super('jsonl-export');
    if (typeof file !== 'string' || !isAbsolute(file) || !['packet', 'mem0'].includes(format)) {
      throw new Error('explicit_jsonl_export_target_required');
    }
    this.file = file;
    this.format = format;
    this.secrets = secrets.filter((value) => typeof value === 'string' && value.length);
  }

  async emitPacket(packet, authContext) {
    this.checkEmission(packet, authContext);
    const safe = redactOutboundPacket(packet, this.secrets);
    const row = this.format === 'mem0'
      ? { messages: [{ role: 'user', content: safe.modalities.map((item) => item.text).filter(Boolean).join('\n')
        || `SenseNow evidence ${safe.packet_id}` }], metadata: safe, infer: false }
      : safe;
    await appendFile(this.file, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600, signal: authContext.signal ?? undefined });
    return { saved: true, sinkType: this.sinkType, remoteIds: [safe.packet_id], auditHash: memoryAuditHash(row) };
  }

  async revokeSource(rootSourceId, authContext) {
    if (authContext?.userConfirmed !== true) throw new Error('capture_authorization_required');
    const row = { contract_version: 'sensenow.revocation.v1', root_source_id: outboundId(rootSourceId, this.secrets),
      revoked_at: new Date().toISOString() };
    await appendFile(this.file, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600, signal: authContext.signal ?? undefined });
    return { revokedCount: 0, stalePropagated: false, tombstoneExported: true };
  }
}
