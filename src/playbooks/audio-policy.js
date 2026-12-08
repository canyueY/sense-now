export const PLAYBOOK_AUDIO_POLICY_SCHEMA = Object.freeze({
  audio_passthrough: Object.freeze({ enum: Object.freeze(['off', 'segment_wav']), default: 'off' }),
  max_audio_segment_ms: Object.freeze({ type: 'number', exclusiveMinimum: 0, maximum: 30000, default: 15000 }),
});

export function resolvePlaybookAudioPolicy(playbook = {}) {
  const { audio_passthrough: modeSchema, max_audio_segment_ms: limitSchema } = PLAYBOOK_AUDIO_POLICY_SCHEMA;
  const { audio_passthrough = modeSchema.default, max_audio_segment_ms = limitSchema.default } = playbook;
  if (!modeSchema.enum.includes(audio_passthrough)) throw new Error('invalid_audio_passthrough');
  if (!Number.isFinite(max_audio_segment_ms) || max_audio_segment_ms <= limitSchema.exclusiveMinimum
    || max_audio_segment_ms > limitSchema.maximum) {
    throw new Error('invalid_max_audio_segment_ms');
  }
  return { audio_passthrough, max_audio_segment_ms };
}
