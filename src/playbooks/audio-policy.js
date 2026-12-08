const LIMIT = Object.freeze({ type: 'number', exclusiveMinimum: 0, maximum: 30000, default: 15000 });
const MODES = Object.freeze(['off', 'always_segment_wav', 'on_demand']);
const T2_MODES = Object.freeze(['present', 'nonspeech']);
const FIELDS = Object.freeze({
  mode: [MODES, 'off'],
  max_escalation_rate: [[0, 1], 0.15],
  rate_min_queries: [[1, Number.MAX_SAFE_INTEGER, true], 8],
  max_audio_segment_ms: [[Number.MIN_VALUE, LIMIT.maximum], 8000],
  cooldown_ms: [[0, Number.MAX_SAFE_INTEGER, true], 0],
  max_per_session: [[0, Number.MAX_SAFE_INTEGER, true], 8],
  max_per_day: [[0, Number.MAX_SAFE_INTEGER, true], 32],
  t2_mode: [T2_MODES, 'present'],
  rms_dbfs_min: [[-120, 0], -35],
});

export const PLAYBOOK_AUDIO_POLICY_SCHEMA = Object.freeze({
  audio_passthrough: Object.freeze({ enum: Object.freeze(['off', 'segment_wav']), default: 'off' }),
  max_audio_segment_ms: LIMIT,
  audio_escalation: Object.freeze({ type: 'object', modes: MODES, t2Modes: T2_MODES }),
});

export function resolvePlaybookAudioPolicy(playbook = {}) {
  const { audio_passthrough: modeSchema } = PLAYBOOK_AUDIO_POLICY_SCHEMA;
  const { audio_passthrough = modeSchema.default, max_audio_segment_ms = LIMIT.default } = playbook;
  if (!modeSchema.enum.includes(audio_passthrough)) throw new Error('invalid_audio_passthrough');
  if (!Number.isFinite(max_audio_segment_ms) || max_audio_segment_ms <= 0 || max_audio_segment_ms > LIMIT.maximum) {
    throw new Error('invalid_max_audio_segment_ms');
  }
  const policy = { audio_passthrough, max_audio_segment_ms };
  if (!Object.hasOwn(playbook, 'audio_escalation')) return policy;
  const block = playbook.audio_escalation;
  if (!block || typeof block !== 'object' || Array.isArray(block)
    || Object.keys(block).some((key) => !Object.hasOwn(FIELDS, key))) throw new Error('invalid_audio_escalation');
  const resolved = Object.fromEntries(Object.entries(FIELDS).map(([key, [allowed, fallback]]) => {
    const value = Object.hasOwn(block, key) ? block[key] : key === 'max_audio_segment_ms'
      ? Math.min(fallback, max_audio_segment_ms) : key === 'rms_dbfs_min' && block.t2_mode === 'nonspeech' ? -25 : fallback;
    const valid = typeof allowed[0] === 'string' ? allowed.includes(value) : Number.isFinite(value)
      && value >= allowed[0] && value <= allowed[1] && (!allowed[2] || Number.isSafeInteger(value));
    if (!valid) throw new Error(`invalid_${key}`);
    return [key, value];
  }));
  if (audio_passthrough === 'segment_wav' && resolved.mode !== 'always_segment_wav') {
    throw new Error('invalid_audio_escalation_conflict');
  }
  if (Object.hasOwn(playbook, 'max_audio_segment_ms') && resolved.max_audio_segment_ms > max_audio_segment_ms) {
    throw new Error('invalid_max_audio_segment_ms');
  }
  return { ...policy, max_audio_segment_ms: Math.max(max_audio_segment_ms, resolved.max_audio_segment_ms),
    audio_escalation: resolved };
}

// A runtime packet view never mutates the stored Playbook or implies an on-demand admission.
export function packetAudioPolicy(playbook) {
  const policy = resolvePlaybookAudioPolicy(playbook);
  if (!policy.audio_escalation) return policy;
  const { mode, max_audio_segment_ms } = policy.audio_escalation;
  return { audio_passthrough: mode === 'always_segment_wav' ? 'segment_wav' : 'off', max_audio_segment_ms };
}
