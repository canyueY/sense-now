/** Bounded explicit desktop/loopback acquisition, local OCR/ASR, existing index. */
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createScreenFrameSource } from './video-index/adapters/screen-frame-source.js';
import { createLoopbackRecorderAdapter } from './video-index/adapters/loopback-recorder.js';
import { createWitnessedFrameSource } from './video-index/adapters/witnessed-frame-source.js';
import { createAsrAdapter } from './video-index/adapters/asr-adapter.js';
import { createOcrWorker } from './video-index/adapters/ocr-worker.js';
import { createOcrAdapter } from './video-index/adapters/ocr-adapter.js';
import { createUiaSession } from './video-index/adapters/uia-adapter.js';
import { validateManualRegion } from './video-index/capture-source.js';
import { createBuildingManifest } from './video-index/schema.js';
import { buildMultimodalEpisodes } from './video-index/multimodal-episode.js';
import { makeEvidence } from './video-index/evidence-factory.js';
import { encodePng } from './png.js';
import { withAsrPostprocessor } from './evolution/asr-lexicon.js';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const FRAME_FPS = 2;
const MAX_KEYFRAMES = 30;
const OCR_BUDGET_MS = 120000;

// Compare with the last retained RGB frame. A change in one tile can matter
// even when it covers only a small part of the selected desktop region.
function hasVisualChange(before, after, { width, height }, roiWeights) {
  const tileSize = 32;
  for (let y = 0; y < height; y += tileSize) {
    for (let x = 0; x < width; x += tileSize) {
      const right = Math.min(x + tileSize, width);
      const bottom = Math.min(y + tileSize, height);
      const area = (right - x) * (bottom - y);
      const vertical = ['top', 'center', 'bottom'][Math.min(2, Math.floor((y + bottom) * 1.5 / height))];
      const horizontal = ['left', 'main', 'right'][Math.min(2, Math.floor((x + right) * 1.5 / width))];
      const weight = roiWeights?.[`${vertical}_${horizontal}`] ?? (horizontal === 'main' ? roiWeights?.[`${vertical}_center`] : null);
      const sensitivity = Number.isFinite(weight) ? Math.min(2, Math.max(0.5, weight)) : 1;
      const threshold = Math.min(area, Math.max(8, Math.ceil(area * 0.05 / sensitivity)));
      let changed = 0;
      for (let row = y; row < bottom; row += 1) {
        const end = (row * width + right) * 3;
        for (let i = (row * width + x) * 3; i < end; i += 3) {
          if (Math.abs(before[i] - after[i]) >= 24
            || Math.abs(before[i + 1] - after[i + 1]) >= 24
            || Math.abs(before[i + 2] - after[i + 2]) >= 24) {
            changed += 1;
            if (changed >= threshold) return true;
          }
        }
      }
    }
  }
  return false;
}

export function localRecognizers(config = {}) {
  const result = {};
  if (config.ocr?.pythonPath) result.ocr = createOcrWorker({ pythonPath: config.ocr.pythonPath, scriptPath: join(SCRIPTS, 'ocr-runner.py') });
  if (config.asr?.pythonPath && config.asr.modelPath) result.asr = createAsrAdapter({ command: config.asr.pythonPath,
    args: [join(SCRIPTS, 'asr-runner.py'), '--model', config.asr.modelPath], name: 'faster-whisper', timeoutMs: 120000 });
  return result;
}

async function indexAudioTrack(track, { videoKey, root_source_id, startedAt, dir, asr, signal, evidence, utterances, initialPrompt }) {
  const { channel, recording } = track;
  const segment = recording?.segments?.[0];
  if (!recording?.ok || !recording.flushed || !segment || !/^seg_\d{5}\.wav$/.test(segment.file)
    || !Number.isSafeInteger(segment.sampleCount) || segment.sampleCount <= 0 || segment.sampleRate !== 16000) {
    const reason = recording?.failureReason === 'data_discontinuity' ? 'data_discontinuity' : 'no_flushed_audio';
    return { capture: 'unavailable', asr: 'unavailable', error: `${channel}_${reason}` };
  }
  const sourceFile = `${track.folder}/${segment.file}`;
  const audioPath = join(dir, sourceFile);
  let wav;
  try {
    wav = readFileSync(audioPath);
  } catch {
    return { capture: 'unavailable', asr: 'unavailable', error: `${channel}_wav_unavailable` };
  }
  const durationMs = Math.round(segment.sampleCount / segment.sampleRate * 1000);
  const wallOffset = Number.isFinite(segment.wallStart) ? Math.round(segment.wallStart * 1000 - Date.parse(startedAt)) : 0;
  const startMs = Math.max(0, wallOffset);
  const audio = makeEvidence({ videoKey, kind: 'audio', startMs, endMs: startMs + durationMs, buf: wav, sourceFile, identityChannel: channel,
    provenance: { adapter: channel === 'mic_input' ? 'wasapi-mic' : 'wasapi-loopback', version: '1',
      channel, audioScope: channel, startedAt, root_source_id, endpoint_id: recording.endpoint ?? null,
      ...(channel === 'system_mix' ? { render_device: recording.endpoint ?? track.device?.deviceId ?? null } : {}),
      wallStart: segment.wallStart, wallEnd: segment.wallEnd, sampleRate: segment.sampleRate, sampleCount: segment.sampleCount,
      capture_backend: recording.backend ?? null, native_sample_rate: segment.nativeSampleRate ?? null,
      native_channels: segment.nativeChannels ?? null, native_sample_count: segment.nativeSampleCount ?? null,
      timestamp_basis: 'WAV sample offsets anchored to recorder wallStart; no video-player mapping' } });
  evidence.push(audio);

  const result = await asr.analyze({ audioPath, videoKey, vad: 'silero', offsetMs: startMs, initialPrompt }, { signal });
  const sha256 = audio.contentHash.slice(7);
  const spans = result.vad?.spans;
  const validSpans = result.vad?.provider === 'silero' && Array.isArray(spans) && spans.every((span, index) =>
    Number.isInteger(span?.startMs) && Number.isInteger(span.endMs) && span.startMs >= (spans[index - 1]?.endMs ?? 0)
    && span.endMs > span.startMs && span.endMs <= durationMs);
  if (!result.ok || !result.recognizer || result.inputSha256 !== sha256 || !validSpans) {
    return { capture: 'ready', asr: 'unavailable', error: `${channel}_asr_${result.reason || 'receipt_missing'}` };
  }

  const segments = result.utterances ?? [];
  if (!segments.length && !spans.length) return { capture: 'ready', asr: 'skipped', reason: 'no_speech' };
  if (!segments.length || segments.some((u) => !spans.some((span) => u.startMs >= startMs + span.startMs
    && u.endMs <= startMs + span.endMs && u.endMs > u.startMs))) {
    return { capture: 'ready', asr: 'degraded', error: `${channel}_asr_text_or_time_missing` };
  }
  const text = segments.map((u) => u.rawText ?? u.text).join(' ');
  const reading = makeEvidence({ videoKey, kind: 'asr', startMs: segments[0].startMs, endMs: segments.at(-1).endMs, text, identityChannel: channel,
    provenance: { adapter: 'faster-whisper', version: result.recognizer.version, recognizer: result.recognizer,
      channel, audioScope: channel, root_source_id, derived_from: [audio.evidenceId], source_sha256: [sha256],
      vad: { provider: 'silero', time_basis: 'wav_start', spans } } });
  reading.text = text;
  evidence.push(reading);
  for (const { text, startMs, endMs, words, rawText, lexiconCorrections, correctedWords } of segments) {
    utterances.push({ text, startMs, endMs, source: 'asr', modality: 'asr', channel, words, evidenceId: reading.evidenceId,
      ...(rawText !== undefined ? { rawText, lexiconCorrections, correctedWords, origin_verified: false, claim_confidence_delta: 0 } : {}) });
  }
  return { capture: 'ready', asr: 'ready' };
}

export async function captureLive(engine, args, config = {}, {
  signal, ffmpegPath = 'ffmpeg', frameSource, recognizers, uiaSessionFactory, recorderFactory = createLoopbackRecorderAdapter, prime,
} = {}) {
  if (args.userConfirmed !== true) throw new Error('live_capture_authorization_required');
  const region = validateManualRegion(args.region);
  if (region.x < 0 || region.y < 0 || region.width > 1280 || region.height > 720) throw new Error('live_capture_region_budget');
  const durationSec = args.durationSec ?? 4;
  if (!Number.isInteger(durationSec) || durationSec < 1 || durationSec > 15) throw new Error('live_capture_duration_budget');
  if (args.captureAudio !== undefined && typeof args.captureAudio !== 'boolean') throw new Error('invalid_capture_audio');
  if (args.captureMic !== undefined && typeof args.captureMic !== 'boolean') throw new Error('invalid_capture_mic');
  if (args.captureMic && args.micConfirmed !== true) throw new Error('live_mic_authorization_required');
  if (signal?.aborted) throw new Error('live_capture_cancelled');
  const priming = await prime?.();
  if (signal?.aborted) throw new Error('live_capture_cancelled');
  const videoKey = `capture:${randomUUID()}`;
  const root_source_id = `sense-now:${videoKey}`;
  const indexVersion = randomUUID();
  const store = engine.store;
  const { dir } = store.beginStaging(videoKey);
  const frames = [];
  const evidence = [], utterances = [];
  const tracks = [
    { channel: 'system_mix', enabled: args.captureAudio, device: config.loopback, capability: 'audioCapture' },
    { channel: 'mic_input', enabled: args.captureMic, device: config.mic, capability: 'micCapture' },
  ].filter((track) => track.enabled);
  const audioChannels = tracks.map(({ channel }) => channel);
  const audioScope = audioChannels.length === 2 ? 'separate_system_mix_and_mic_input' : audioChannels[0] || 'none';
  const capabilities = {
    frameCapture: 'pending', uia: 'pending', ocr: 'skipped', asr: tracks.length ? 'pending' : 'disabled',
    audioCapture: args.captureAudio ? 'pending' : 'disabled', micCapture: args.captureMic ? 'pending' : 'disabled',
  };
  const errors = [];
  const source = frameSource || (process.platform === 'win32' && config.uia?.enabled !== false
    ? createWitnessedFrameSource({ pythonPath: config.uia?.pythonPath || config.ocr?.pythonPath || 'python', fps: FRAME_FPS })
    : createScreenFrameSource({ ffmpegPath, width: region.width, height: region.height, fps: FRAME_FPS, engine: 'gdigrab' }));
  const makeUia = uiaSessionFactory ?? (process.platform === 'win32' && config.uia?.enabled !== false ? createUiaSession : null);
  let uiaSession;
  let ocrWorker;
  let handle = null;
  let stopPromise = null;
  function stop() {
    if (!stopPromise) stopPromise = (async () => {
      await Promise.allSettled([
        Promise.resolve().then(() => handle?.stop()),
        ...tracks.map(async (track) => { track.recording = await track.recorder?.stop(); }),
      ]);
    })();
    return stopPromise;
  }
  const canceled = () => { uiaSession?.stop(); void stop(); };
  signal?.addEventListener('abort', canceled, { once: true });
  try {
    for (const track of tracks) {
      track.recorder = recorderFactory({
        pythonPath: track.device?.pythonPath || 'python', deviceId: track.device?.deviceId || null, channel: track.channel,
      });
      track.folder = `evidence/audio/${track.channel}`;
    }
    await Promise.all(tracks.map((track) => track.recorder.check()));
    if (signal?.aborted) throw new Error('live_capture_cancelled');
    uiaSession = makeUia?.({ pythonPath: config.uia?.pythonPath || config.ocr?.pythonPath || 'python' });
    const start = performance.now();
    const startedAt = new Date().toISOString();
    handle = source.start({ region, onFrame(frame) {
      if (frames.length >= MAX_KEYFRAMES || frame.buf.length !== region.width * region.height * 3) return;
      const previous = frames.at(-1);
      const foregroundHwnd = frame.foregroundHwnd ?? null;
      if (previous && previous.foregroundHwnd === foregroundHwnd && !hasVisualChange(previous.buf, frame.buf, region, priming?.roiWeights)) return;
      const capturedAt = frame.capturedAt ?? Date.now();
      const timestampMs = Math.max(frame.capturedAt == null ? Math.round(performance.now() - start)
        : capturedAt - Date.parse(startedAt), (previous?.timestampMs ?? -1) + 1);
      const uia = foregroundHwnd && uiaSession
        ? uiaSession.snapshot({ region, capturedAt, foregroundHwnd })
        : uiaSession ? Promise.resolve({ status: 'unbound_frame' }) : undefined;
      frames.push({ buf: Buffer.from(frame.buf), timestampMs, uia, foregroundHwnd,
        capturedAt, captureStart: frame.captureStart ?? null });
    } });
    await Promise.all(tracks.map(async (track) => {
      const result = await track.recorder.start({ outDir: join(dir, track.folder), durationSec, continuous: false, signal });
      if (!result.ok) {
        capabilities[track.capability] = 'unavailable';
        errors.push(`${track.channel}_unavailable`);
      }
    }));
    writeFileSync(join(dir, 'capture-start.json'), JSON.stringify({ videoKey, startedAt, durationSec, audioScope, audioChannels }));
    await new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(); };
      const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(new Error('live_capture_cancelled')); };
      const timer = setTimeout(done, Math.max(0, durationSec * 1000 - (performance.now() - start)));
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
    await stop();
    // Acquisition has stopped before recognition starts. Consumers must not
    // infer this boundary from a wall-clock delay or recognition completion.
    writeFileSync(join(dir, 'capture-finished.json'), JSON.stringify({ videoKey,
      finishedAt: new Date().toISOString(), frameCount: handle.frameCount,
      retainedFrameTimesMs: frames.map((frame) => frame.timestampMs) }));
    if (signal?.aborted) throw new Error('live_capture_cancelled');
    if (!frames.length) throw new Error('live_frame_unavailable');
    capabilities.frameCapture = 'ready';
    const snapshots = await Promise.all(frames.map((frame) => frame.uia));
    uiaSession?.stop();
    const local = localRecognizers(config);
    ocrWorker = local.ocr;
    const providers = { ocr: createOcrAdapter({}), asr: createAsrAdapter({}), ...local, ...recognizers };
    const ocrDeadline = AbortSignal.timeout(OCR_BUDGET_MS);
    const ocrSignal = signal ? AbortSignal.any([signal, ocrDeadline]) : ocrDeadline;
    const ocrErrors = new Set();
    let ocrCompleted = 0;
    let ocrAttempts = 0;
    let admittedFrames = 0;
    const textChannels = { uia: 0, ocr: 0 };
    const uiaStatuses = {};
    for (const [index, frame] of frames.entries()) {
      if (signal?.aborted) throw new Error('live_capture_cancelled');
      const png = encodePng(frame.buf, region.width, region.height);
      if (priming?.filterFrame?.({ videoKey, timestampMs: frame.timestampMs, sourceKind: 'live_capture', reason: 'adaptive_tile', png })) continue;
      admittedFrames += 1;
      const ev = makeEvidence({ videoKey, kind: 'frame', startMs: frame.timestampMs, endMs: frame.timestampMs,
        buf: png, provenance: { adapter: 'screen-frame-source', version: '1', engine: frame.captureStart === null ? 'gdigrab' : 'witnessed-rgb',
          foregroundHwnd: frame.foregroundHwnd, captureStart: frame.captureStart, capturedAt: frame.capturedAt,
          startedAt, region, audioScope: 'none', root_source_id } });
      ev.sourceFile = `evidence/frames/${ev.evidenceId}.png`;
      store.writeBinary(videoKey, ev.sourceFile, png);
      evidence.push(ev);
      const snapshot = snapshots[index];
      const status = snapshot?.status === 'ready' && snapshot.foregroundHwnd !== frame.foregroundHwnd
        ? 'foreground_changed' : snapshot?.status || 'disabled';
      uiaStatuses[status] = (uiaStatuses[status] || 0) + 1;
      if (status === 'ready') {
        let text = '';
        const controls = snapshot.controls.map(({ text: label, controlPath }) => {
          if (text) text += '\n';
          const start = text.length;
          text += label;
          return { controlPath, start, end: text.length };
        });
        const reading = makeEvidence({ videoKey, kind: 'uia', startMs: frame.timestampMs, endMs: frame.timestampMs, text,
          provenance: { adapter: 'windows-uia', version: '1', channel: 'uia', controls,
            paired_frame_id: ev.evidenceId, paired_frame_sha256: ev.contentHash.slice(7), audioScope: 'none', root_source_id } });
        reading.text = text;
        evidence.push(reading);
        utterances.push({ text, startMs: frame.timestampMs, endMs: frame.timestampMs,
          source: 'uia', modality: 'uia', evidenceId: reading.evidenceId });
        textChannels.uia += 1;
        continue;
      }
      ocrAttempts += 1;
      if (ocrDeadline.aborted) {
        ocrErrors.add('ocr_capture_budget');
        continue;
      }
      const result = await providers.ocr.analyze({ imagePath: join(dir, ev.sourceFile), videoKey }, { signal: ocrSignal });
      if (signal?.aborted) throw new Error('live_capture_cancelled');
      if (ocrDeadline.aborted) {
        ocrErrors.add('ocr_capture_budget');
        continue;
      }
      if (!result.ok || !result.recognizer || result.inputSha256 !== ev.contentHash.slice(7)) {
        ocrErrors.add(`ocr_${result.reason || 'receipt_missing'}`);
        continue;
      }
      ocrCompleted += 1;
      const text = result.regions.map((r) => r.text).join('\n');
      if (text) {
        const reading = makeEvidence({ videoKey, kind: 'ocr', startMs: frame.timestampMs, endMs: frame.timestampMs, text,
          provenance: { adapter: 'rapidocr-onnxruntime', version: result.recognizer.version, recognizer: result.recognizer, channel: 'ocr',
            derived_from: [ev.evidenceId], source_sha256: [ev.contentHash.slice(7)], regions: result.regions,
            audioScope: 'none', root_source_id } });
        reading.text = text;
        evidence.push(reading);
        utterances.push({ text, startMs: frame.timestampMs, endMs: frame.timestampMs,
          source: 'ocr', modality: 'ocr', evidenceId: reading.evidenceId });
        textChannels.ocr += 1;
      }
    }
    if (ocrCompleted && !textChannels.uia && !textChannels.ocr) ocrErrors.add('ocr_no_text');
    capabilities.uia = !uiaSession ? 'disabled' : textChannels.uia === admittedFrames ? 'ready'
      : textChannels.uia ? 'degraded' : 'unavailable';
    if (ocrAttempts) capabilities.ocr = !ocrCompleted && !ocrErrors.has('ocr_receipt_missing') && !ocrErrors.has('ocr_capture_budget')
      ? 'unavailable' : ocrErrors.size ? 'degraded' : 'ready';
    errors.push(...ocrErrors);
    const audioResults = {};
    for (const track of tracks) {
      if (signal?.aborted) throw new Error('live_capture_cancelled');
      const result = capabilities[track.capability] === 'unavailable' ? { capture: 'unavailable', asr: 'unavailable' }
        : await indexAudioTrack(track, { videoKey, root_source_id, startedAt, dir,
          asr: withAsrPostprocessor(providers.asr, priming?.asrPostprocess), signal, evidence, utterances,
          initialPrompt: priming?.initialPrompt });
      capabilities[track.capability] = result.capture;
      audioResults[track.channel] = result;
      if (result.error) errors.push(result.error);
    }
    if (tracks.length) {
      const states = new Set(Object.values(audioResults).map((track) => track.asr));
      capabilities.asr = states.size === 1 ? [...states][0]
        : states.has('unavailable') || states.has('degraded') ? 'degraded' : 'ready';
    }
    if (signal?.aborted) throw new Error('live_capture_cancelled');
    const policyFields = priming?.onText ? utterances.flatMap(({ text }) => priming.onText(text)) : [];
    const manifest = createBuildingManifest({ videoKey, source: { kind: 'capture' }, indexVersion });
    manifest.status = errors.length ? 'degraded' : 'ready';
    manifest.capabilities = { ...manifest.capabilities, storyboard: 'ready', ...capabilities };
    manifest.counts.evidence = evidence.length;
    manifest.counts.utterances = utterances.length;
    const episodes = buildMultimodalEpisodes(root_source_id, evidence, utterances);
    store.commit(videoKey, { manifest, evidenceIndex: evidence, utterances, metadata: {
      capture: { startedAt, endedAt: new Date().toISOString(), durationSec, region, capabilities, errors,
        audioScope, audioChannels, audioResults, textChannels, uiaStatuses, root_source_id,
        frame_sampling: 'adaptive_tile_rgb_difference', frame_sample_fps: FRAME_FPS,
        frames_sampled: handle.frameCount, frames_retained: admittedFrames,
        ...(policyFields.length ? { rule_only_fields: policyFields } : {}) } } });
    return { ok: !errors.length, videoKey, indexVersion, capabilities, errors, evidenceIds: evidence.map((e) => e.evidenceId),
      episodeIds: episodes.map((episode) => episode.episodeId),
      conflictCount: episodes.reduce((total, episode) => total + episode.conflicts.length, 0),
      savedToMnemosyne: false, sourceMode: 'desktop_capture', audioScope, audioChannels, audioResults, textChannels, uiaStatuses,
      ...(policyFields.length ? { ruleOnlyFields: policyFields } : {}) };
  } catch (error) {
    await stop();
    store.abortStaging(videoKey);
    throw error;
  } finally {
    ocrWorker?.stop();
    uiaSession?.stop();
    signal?.removeEventListener('abort', canceled);
  }
}
