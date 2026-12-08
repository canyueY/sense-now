import { createHash } from 'node:crypto';
import { PLAYBOOK_AUDIO_POLICY_SCHEMA, resolvePlaybookAudioPolicy } from './playbooks/audio-policy.js';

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

function validAudioSegment(row, policy) {
  if (row == null) return false;
  if (!Object.hasOwn(row, 'audio_segment')) {
    return row.modality !== 'audio' || policy?.audio_passthrough !== 'segment_wav';
  }
  const segment = row.audio_segment;
  const max = policy?.max_audio_segment_ms ?? PLAYBOOK_AUDIO_POLICY_SCHEMA.max_audio_segment_ms.maximum;
  return row.modality === 'audio' && policy?.audio_passthrough !== 'off'
    && segment != null && typeof segment === 'object' && Object.keys(segment).length === 5
    && hash(segment.wav_sha256) && segment.origin_verified === false
    && segment.start_ms === row.t_start_ms && segment.end_ms === row.t_end_ms
    && time(segment.duration_ms) && segment.duration_ms > 0 && segment.duration_ms <= max
    && segment.end_ms - segment.start_ms <= max
    && Math.abs(segment.end_ms - segment.start_ms - segment.duration_ms) <= 1e-6
    && (row.artifact_sha256 == null || row.artifact_sha256.toLowerCase() === segment.wav_sha256.toLowerCase());
}

export function validateGroundedMultimodalPacket(packet, { playbook } = {}) {
  const context = packet?.source_context;
  const flags = packet?.epistemic_flags;
  const decision = packet?.user_decision;
  const policy = playbook === undefined ? undefined : resolvePlaybookAudioPolicy(playbook);
  if (packet?.contract_version !== PACKET_VERSION
    || ![packet.packet_id, packet.root_source_id, packet.episode_id].every((value) => string(value, 512))
    || !['video_file', 'desktop_window', 'live_capture'].includes(context?.source_kind)
    || !optional(context.media_sha256, hash) || !optional(context.app_or_channel, string)
    || !optional(context.window_or_video_title, string)
    || !Array.isArray(packet.modalities) || !packet.modalities.length || packet.modalities.length > 1024
    || !packet.modalities.every((row) => validModality(row) && validAudioSegment(row, policy))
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

export function buildGroundedMultimodalPacket(fields, { playbook } = {}) {
  const policy = resolvePlaybookAudioPolicy(playbook);
  const modalities = Array.isArray(fields.modalities) ? fields.modalities.map((row) => {
    if (row == null || !Object.hasOwn(row, 'audio_segment')) return row;
    const { audio_segment, ...modality } = row;
    if (policy.audio_passthrough === 'off') return modality;
    if (audio_segment == null || typeof audio_segment !== 'object') return row;
    const { wav_sha256, start_ms, end_ms, duration_ms } = audio_segment;
    return { ...modality, audio_segment: { wav_sha256, start_ms, end_ms, duration_ms, origin_verified: false } };
  }) : fields.modalities;
  return validateGroundedMultimodalPacket({ ...fields, contract_version: PACKET_VERSION,
    modalities,
    epistemic_flags: { source_artifact_verified: fields.epistemic_flags?.source_artifact_verified === true,
      origin_verified: false, claim_confidence_delta: 0, status: 'NeedsReview' } }, { playbook: policy });
}
