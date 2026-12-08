import { validateGroundedMultimodalPacket } from './packet-contract.js';

const REDACTED = '[REDACTED]';
const patterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gi,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g,
  /\b(?:[\w-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|authorization|cookie))["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
  /\b[\w+.-]+:\/\/[^\s/@]+(?::[^\s/@]+)?@/gi,
  /(?:\b[A-Z]:[\\/]|\\\\|\/(?:home|Users)\/)[^\r\n"'<>|]+/gi,
];

function scrub(value, secrets) {
  if (value == null) return value;
  let safe = value;
  for (const pattern of patterns) safe = safe.replace(pattern, REDACTED);
  for (const secret of secrets) safe = safe.replaceAll(secret, REDACTED);
  return safe;
}

export function outboundId(value, secrets = []) {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_.:-]{1,512}$/u.test(value) || scrub(value, secrets) !== value) {
    throw new Error('unsafe_outbound_id');
  }
  return value;
}

/** Build an allowlisted transport view. Anchors, binary media and host metadata stay local. */
export function redactOutboundPacket(packet, secrets = []) {
  validateGroundedMultimodalPacket(packet);
  const clean = (text) => scrub(text, secrets);
  const { source_context: context, epistemic_flags: flags, user_decision: decision } = packet;
  return {
    contract_version: packet.contract_version,
    packet_id: outboundId(packet.packet_id, secrets),
    root_source_id: outboundId(packet.root_source_id, secrets),
    episode_id: outboundId(packet.episode_id, secrets),
    source_context: { source_kind: context.source_kind, app_or_channel: clean(context.app_or_channel) ?? null,
      window_or_video_title: clean(context.window_or_video_title) ?? null, media_sha256: context.media_sha256 ?? null },
    modalities: packet.modalities.map((row) => row.modality === 'frame' || row.modality === 'frame_text'
      ? { modality: row.modality, channel: row.modality === 'frame_text' ? row.channel : null, text: clean(row.text) ?? null,
        bbox: row.bbox ?? null, frame_pts_ms: row.frame_pts_ms, artifact_sha256: row.artifact_sha256 ?? null,
        extraction_status: row.modality === 'frame_text' ? row.extraction_status : null }
      : { modality: row.modality, channel: row.channel ?? null, text: clean(row.text) ?? null,
        t_start_ms: row.t_start_ms, t_end_ms: row.t_end_ms, artifact_sha256: row.artifact_sha256 ?? null,
        ...(row.audio_segment ? { audio_segment: { ...row.audio_segment } } : {}) }),
    epistemic_flags: { source_artifact_verified: flags.source_artifact_verified,
      origin_verified: false, claim_confidence_delta: 0, status: 'NeedsReview' },
    user_decision: { action: decision.action, reason_tag: clean(decision.reason_tag) ?? null,
      corrections: decision.corrections.map((row) => ({ raw: clean(row.raw), corrected: clean(row.corrected), scope: clean(row.scope) })),
      decided_at: clean(decision.decided_at) ?? null },
  };
}
