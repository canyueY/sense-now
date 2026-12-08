const BASE_FLAGS = Object.freeze({
  origin_verified: false,
  claim_confidence_delta: 0,
  commercialLibraryGuessed: false,
});

export function decodePcm16Wav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) throw new Error('invalid_wav_buffer');
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('invalid_wav_header');
  }
  let offset = 12;
  let channels = 0;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (chunkStart + size > buffer.length) throw new Error('invalid_wav_chunk');
    if (id === 'fmt ') {
      if (size < 16) throw new Error('invalid_wav_format_chunk');
      const audioFormat = buffer.readUInt16LE(chunkStart);
      if (audioFormat !== 1) throw new Error('unsupported_wav_format');
      channels = buffer.readUInt16LE(chunkStart + 2);
      sampleRate = buffer.readUInt32LE(chunkStart + 4);
      bitsPerSample = buffer.readUInt16LE(chunkStart + 14);
      if (bitsPerSample !== 16) throw new Error('unsupported_wav_bit_depth');
    } else if (id === 'data') {
      dataOffset = chunkStart;
      dataSize = size;
      break;
    }
    offset = chunkStart + size + (size % 2);
  }
  if (dataOffset < 0 || dataSize <= 0) throw new Error('wav_data_chunk_missing');

  if (!channels || !sampleRate || dataSize % (channels * 2)) throw new Error('invalid_wav_frame_format');
  const frameCount = dataSize / (channels * 2);
  const samples = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      sum += buffer.readInt16LE(dataOffset + (i * channels + ch) * 2) / 32768;
    }
    samples[i] = sum / channels;
  }
  return { samples, sampleRate, channels };
}

function estimateBpm(onsetEnvelope, hopMs, minBpm = 60, maxBpm = 200) {
  const n = onsetEnvelope.length;
  if (n < 8) return { bpm: null, confidence: 0 };
  const minLag = Math.max(1, Math.floor((60000 / maxBpm) / hopMs));
  const maxLag = Math.min(n - 1, Math.ceil((60000 / minBpm) / hopMs));
  if (minLag >= maxLag) return { bpm: null, confidence: 0 };

  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += onsetEnvelope[i];
  mean /= n;

  let energy = 0;
  for (let i = 0; i < n; i += 1) energy += (onsetEnvelope[i] - mean) ** 2;
  if (energy <= 1e-9) return { bpm: null, confidence: 0 };

  let bestLag = minLag;
  let bestScore = -Infinity;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let acc = 0;
    for (let i = 0; i < n - lag; i += 1) {
      acc += (onsetEnvelope[i] - mean) * (onsetEnvelope[i + lag] - mean);
    }
    const norm = acc / energy;
    if (norm > bestScore) {
      bestScore = norm;
      bestLag = lag;
    }
  }
  const bpm = bestScore > 0.08 ? Number((60000 / (bestLag * hopMs)).toFixed(1)) : null;
  return { bpm, confidence: Number(Math.max(0, Math.min(1, bestScore)).toFixed(4)) };
}

/**
 * audio_rhythm_mood:
 * Pure-local audio rhythm, beat/onset peaks, RMS swells/fades/pauses,
 * and coarse instrument-family / mood cues (never guessing commercial sample libraries).
 */
export function analyzeAudioRhythmMood(input, options = {}) {
  let samples;
  let sampleRate;
  if (Buffer.isBuffer(input)) {
    ({ samples, sampleRate } = decodePcm16Wav(input));
  } else if (input?.wavBuffer) {
    ({ samples, sampleRate } = decodePcm16Wav(input.wavBuffer));
  } else if (input?.samples && Number.isFinite(input.sampleRate)) {
    samples = input.samples instanceof Float32Array ? input.samples : Float32Array.from(input.samples);
    sampleRate = input.sampleRate;
  } else {
    throw new Error('invalid_audio_input');
  }

  const hopMs = options.hopMs ?? 50;
  const hopSamples = Math.max(1, Math.round((sampleRate * hopMs) / 1000));
  const frameCount = Math.floor(samples.length / hopSamples);
  const durationMs = Math.round((samples.length / sampleRate) * 1000);

  if (frameCount === 0) {
    return {
      durationMs,
      bpm: null,
      bpmConfidence: 0,
      beatPeaks: [],
      rmsCurve: [],
      swells: [],
      fades: [],
      pauses: [],
      moodCues: ['calm_ambient'],
      instrumentFamilyCues: [],
      ...BASE_FLAGS,
    };
  }

  const rmsCurve = [];
  const onsetEnv = new Float64Array(frameCount);
  let totalZcr = 0;
  let activeFrames = 0;
  let maxRms = 0;
  let sumRms = 0;

  for (let f = 0; f < frameCount; f += 1) {
    const start = f * hopSamples;
    const end = Math.min(samples.length, start + hopSamples);
    let sq = 0;
    let zc = 0;
    for (let i = start; i < end; i += 1) {
      const v = samples[i];
      sq += v * v;
      if (i > start && ((samples[i - 1] >= 0 && v < 0) || (samples[i - 1] < 0 && v >= 0))) zc += 1;
    }
    const len = end - start;
    const rms = Math.sqrt(sq / len);
    const zcr = zc / Math.max(1, len - 1);
    const timestampMs = f * hopMs;
    rmsCurve.push({ timestampMs, rms: Number(rms.toFixed(5)) });
    if (rms > maxRms) maxRms = rms;
    sumRms += rms;
    if (rms > 0.015) {
      totalZcr += zcr;
      activeFrames += 1;
    }
    if (f > 0) {
      onsetEnv[f] = Math.max(0, rms - rmsCurve[f - 1].rms);
    }
  }

  const meanRms = sumRms / frameCount;
  const meanZcr = activeFrames ? totalZcr / activeFrames : 0;

  // Peak picking on onset envelope
  let meanOnset = 0;
  let maxOnset = 0;
  for (let i = 0; i < frameCount; i += 1) {
    meanOnset += onsetEnv[i];
    if (onsetEnv[i] > maxOnset) maxOnset = onsetEnv[i];
  }
  meanOnset /= frameCount;

  const onsetThreshold = Math.max(0.02, meanOnset * 2.2);
  const strongThreshold = Math.max(onsetThreshold * 1.45, maxOnset * 0.65);
  const beatPeaks = [];
  const minPeakGapFrames = Math.max(2, Math.round(180 / hopMs));
  let lastPeakFrame = -minPeakGapFrames;

  for (let i = 1; i < frameCount - 1; i += 1) {
    const val = onsetEnv[i];
    if (val >= onsetThreshold && val >= onsetEnv[i - 1] && val >= onsetEnv[i + 1] && (i - lastPeakFrame) >= minPeakGapFrames) {
      beatPeaks.push({
        timestampMs: i * hopMs,
        strength: Number((maxOnset > 0 ? val / maxOnset : 0).toFixed(4)),
        kind: val >= strongThreshold ? 'strong' : 'weak',
        ...BASE_FLAGS,
      });
      lastPeakFrame = i;
    }
  }

  const { bpm, confidence: bpmConfidence } = estimateBpm(onsetEnv, hopMs);

  // Detect RMS swells (sustained rise), fades (sustained drop), and pauses (sudden quiet drop)
  const swells = [];
  const fades = [];
  const pauses = [];
  const win = Math.max(4, Math.round(400 / hopMs));
  const quietThreshold = Math.max(0.008, meanRms * 0.22);

  // Pauses: drop from active energy to near-silence for >= 200ms
  let pauseStart = -1;
  let hadEnergyBefore = false;
  for (let i = 0; i < frameCount; i += 1) {
    const r = rmsCurve[i].rms;
    if (r >= quietThreshold * 2) hadEnergyBefore = true;
    if (hadEnergyBefore && r <= quietThreshold) {
      if (pauseStart < 0) pauseStart = i;
    } else if (pauseStart >= 0) {
      const dur = (i - pauseStart) * hopMs;
      if (dur >= 200) {
        pauses.push({ startMs: pauseStart * hopMs, endMs: i * hopMs, durationMs: dur, ...BASE_FLAGS });
      }
      pauseStart = -1;
    }
  }

  // Swells and fades using sliding slope over `win` frames
  for (let i = 0; i + win < frameCount; i += win) {
    const r0 = rmsCurve[i].rms;
    const rMid = rmsCurve[i + Math.floor(win / 2)].rms;
    const r1 = rmsCurve[i + win].rms;
    const delta = r1 - r0;
    if (delta >= 0.08 && rMid >= r0 - 0.02 && r1 >= rMid - 0.02) {
      swells.push({
        startMs: i * hopMs,
        endMs: (i + win) * hopMs,
        deltaRms: Number(delta.toFixed(4)),
        ...BASE_FLAGS,
      });
    } else if (delta <= -0.08 && rMid <= r0 + 0.02 && r1 <= rMid + 0.02) {
      fades.push({
        startMs: i * hopMs,
        endMs: (i + win) * hopMs,
        deltaRms: Number(delta.toFixed(4)),
        ...BASE_FLAGS,
      });
    }
  }

  // Coarse instrument family & mood cues (honest boundary: families/moods only, never sample libraries)
  const instrumentFamilyCues = [];
  const strongCount = beatPeaks.filter((p) => p.kind === 'strong').length;
  const beatsPerSec = durationMs > 0 ? beatPeaks.length / (durationMs / 1000) : 0;

  if (strongCount >= 2 && beatsPerSec >= 1.2) instrumentFamilyCues.push('percussion_heavy');
  if (meanZcr < 0.08 && activeFrames > 0) instrumentFamilyCues.push('warm_strings_or_piano');
  else if (meanZcr >= 0.16) instrumentFamilyCues.push('bright_synth_or_guitar');
  else if (activeFrames > 0) instrumentFamilyCues.push('acoustic_midrange');

  const moodCues = [];
  if (bpm && bpm >= 120 && strongCount >= 2) moodCues.push('energetic_driving');
  if (swells.length > 0 || fades.length > 0) moodCues.push('lyrical_gentle');
  if (pauses.length > 0 && strongCount >= 1) moodCues.push('dramatic_contrast');
  if (!moodCues.length) moodCues.push(meanRms < 0.05 ? 'calm_ambient' : 'steady_midtempo');

  return {
    durationMs,
    bpm,
    bpmConfidence,
    beatPeaks,
    rmsCurve,
    swells,
    fades,
    pauses,
    moodCues,
    instrumentFamilyCues,
    ...BASE_FLAGS,
  };
}
