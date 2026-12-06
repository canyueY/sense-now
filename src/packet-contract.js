import { createHash } from 'node:crypto';

export const PACKET_VERSION = 'sensenow.packet.v1';
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const string = (value, limit = 16384) => typeof value === 'string' && value.trim() && value.length <= limit;
const time = (value) => Number.isFinite(value) && value >= 0;
const optional = (value, check) => value == null || check(value);
const action = ['confirmed', 'optional_saved', 'skipped', 'corrected', 'revoked'];

function validModality(row) {
  if (!row || !optional(row.artifact_sha256, hash) || !optional(row.text, string)) return false;
  if (row.modality === 'frame_text' || row.modality === 'frame') {
    const box = row.bbox;
    return time(row.frame_pts_ms) && (box == null || (Array.isArray(box) && box.length === 4
      && box.every(time) && box[2] > box[0] && box[3] > box[1]))
      && (row.modality === 'frame' || (['uia', 'ocr'].includes(row.channel)
        && (row.extraction_status === 'DEFERRED_OCR' || (row.extraction_status === 'COMPLETED' && string(row.text)))));
  }
  return ['speech_asr', 'audio', 'subtitle'].includes(row.modality)
    && optional(row.channel, (channel) => ['system_mix', 'mic_input', 'file_audio'].includes(channel))
    && time(row.t_start_ms) && time(row.t_end_ms) && row.t_end_ms >= row.t_start_ms
    && (row.modality === 'audio' || string(row.text));
}

export function validateGroundedMultimodalPacket(packet) {
  const context = packet?.source_context;
  const flags = packet?.epistemic_flags;
  const decision = packet?.user_decision;
  if (packet?.contract_version !== PACKET_VERSION
    || ![packet.packet_id, packet.root_source_id, packet.episode_id].every((value) => string(value, 512))
    || !['video_file', 'desktop_window', 'live_capture'].includes(context?.source_kind)
    || !optional(context.media_sha256, hash) || !optional(context.app_or_channel, string)
    || !optional(context.window_or_video_title, string)
    || !Array.isArray(packet.modalities) || !packet.modalities.length || packet.modalities.length > 1024
    || !packet.modalities.every(validModality)
    || flags?.origin_verified !== false || typeof flags.source_artifact_verified !== 'boolean'
    || flags.status !== 'NeedsReview' || (flags.claim_confidence_delta ?? 0) !== 0
    || !action.includes(decision?.action) || !optional(decision.reason_tag, string)
    || !optional(decision.decided_at, (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)))
    || !Array.isArray(decision.corrections) || decision.corrections.length > 128
    || !decision.corrections.every((row) => row && [row.raw, row.corrected, row.scope].every((value) => string(value)))) {
    throw new Error('invalid_grounded_multimodal_packet');
  }
  return packet;
}

export function buildGroundedMultimodalPacket(fields) {
  return validateGroundedMultimodalPacket({ ...fields, contract_version: PACKET_VERSION,
    epistemic_flags: { source_artifact_verified: fields.epistemic_flags?.source_artifact_verified === true,
      origin_verified: false, claim_confidence_delta: 0, status: 'NeedsReview' } });
}
