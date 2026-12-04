import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createOcrAdapter } from '../src/video-index/adapters/ocr-adapter.js';
import { createLoopbackRecorderAdapter } from '../src/video-index/adapters/loopback-recorder.js';
import { createVideoIndexTool } from '../src/video-index-tool.js';
import { captureLive, localRecognizers } from '../src/live-perception.js';
import { createVideoIndexEngine } from '../src/video-index/video-index-engine.js';
import { contentHash } from '../src/video-index/ids.js';
import { buildCapture } from '../src/mnemosyne.js';

test('OCR command is really executed with image JSON and a bounded result', async () => {
  const script = "let text='';process.stdin.on('data',x=>text+=x);process.stdin.on('end',()=>{const q=JSON.parse(text);console.log(JSON.stringify({regions:[{text:q.imageBase64,x:0,y:0,width:1,height:1}],recognizer:{provider:'unit-fixture'},input_sha256:'fixture'}));});";
  const adapter = createOcrAdapter({ command: process.execPath, args: ['-e', script] });
  const result = await adapter.analyze({ imagePng: Buffer.from('bytes') });
  assert.equal(result.ok, true);
  assert.equal(result.regions[0].text, Buffer.from('bytes').toString('base64'));
  assert.equal(result.recognizer.provider, 'unit-fixture');
});

test('OCR malformed output, nonzero exit and cancellation never become recognized text', async () => {
  for (const code of ["console.log('{}')", "process.exit(3)"]) {
    const result = await createOcrAdapter({ command: process.execPath, args: ['-e', code] }).analyze({});
    assert.equal(result.ok, false);
    assert.deepEqual(result.regions, []);
  }
  const control = new AbortController();
  const pending = createOcrAdapter({ command: process.execPath, args: ['-e', 'setInterval(()=>{},100)'] }).analyze({}, { signal: control.signal });
  setTimeout(() => control.abort(), 100);
  const canceled = await pending;
  assert.equal(canceled.ok, false);
});

test('loopback stop sends a graceful command and waits for the final flush/streams', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loopback-control-test-'));
  const script = join(dir, 'recorder.cjs');
  writeFileSync(script, "if(process.argv.includes('--check')){console.log('{\"ok\":true}');}else{process.stdin.on('data',()=>{console.log(JSON.stringify({type:'segment',file:'unit.wav',sampleCount:1,sampleRate:16000}));console.log('{\"type\":\"stop\",\"flushed\":true}');process.exit(0);});}");
  const recorder = createLoopbackRecorderAdapter({ pythonPath: process.execPath, scriptPath: script });
  assert.equal((await recorder.start({ outDir: dir })).ok, true);
  const result = await recorder.stop();
  assert.equal(result.flushed, true);
  assert.equal(result.segments.length, 1);
  assert.equal(recorder.status, 'stopped');
});

test('invalid or unauthorized live capture never starts a device or creates a Bank write', async () => {
  const valid = { userConfirmed: true, region: { x: 0, y: 0, width: 100, height: 100 }, durationSec: 1 };
  for (const change of [{ userConfirmed: false }, { durationSec: 30 }, { region: { x: 0, y: 0, width: 4000, height: 2000 } }, { captureAudio: 'yes' }]) {
    await assert.rejects(captureLive({}, { ...valid, ...change }));
  }
  assert.deepEqual(localRecognizers({}), {});
  await assert.rejects(captureLive({}, { ...valid, captureMic: true }), /live_mic_authorization_required/);
  await assert.rejects(captureLive({}, { ...valid, captureMic: true, micConfirmed: 'true' }), /live_mic_authorization_required/);
});

test('live capture retains a mid-session change and binds each reading to its PNG and the same source', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'sensenow-keyframes-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const engine = createVideoIndexEngine({ rootDir });
  const region = { x: 0, y: 0, width: 64, height: 64 };
  const initial = Buffer.alloc(64 * 64 * 3);
  const noise = Buffer.from(initial);
  noise[2] = 255;
  const changed = Buffer.from(initial);
  // Change only blue in one small patch, below a 5% whole-frame threshold.
  for (let y = 8; y < 16; y += 1) {
    for (let x = 8; x < 16; x += 1) changed[(y * 64 + x) * 3 + 2] = 255;
  }
  const samples = [initial, initial, noise, changed, changed, initial];
  let ocrCalls = 0;
  let stopped = false;
  const result = await captureLive(engine, { userConfirmed: true, region, durationSec: 1 }, {}, {
    frameSource: {
      start({ onFrame }) {
        const reusedBuffer = Buffer.alloc(initial.length);
        for (const sample of samples) {
          sample.copy(reusedBuffer);
          onFrame({ buf: reusedBuffer });
        }
        return { frameCount: samples.length, async stop() { stopped = true; } };
      },
    },
    recognizers: {
      ocr: {
        async analyze({ imagePath }) {
          assert.equal(stopped, true);
          ocrCalls += 1;
          return { ok: true, inputSha256: contentHash(readFileSync(imagePath)).slice(7),
            recognizer: { provider: 'unit-fixture', version: '1' },
            regions: ocrCalls === 2 ? [{ text: 'intermediate', x: 8, y: 8, width: 8, height: 8 }] : [] };
        },
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.savedToMnemosyne, false);
  assert.equal(ocrCalls, 3);
  const { metadata, evidenceIndex } = engine.store.loadIndex(result.videoKey);
  const { capture } = metadata;
  assert.equal(capture.frames_sampled, 6);
  assert.equal(capture.frames_retained, 3);
  const frames = evidenceIndex.filter((row) => row.kind === 'frame');
  assert.equal(frames.length, 3);
  assert.equal(frames[0].contentHash, frames[2].contentHash);
  assert.notEqual(frames[0].contentHash, frames[1].contentHash);
  assert.equal(new Set(frames.map((row) => row.evidenceId)).size, 3);
  assert.ok(frames[0].startMs < frames[1].startMs && frames[1].startMs < frames[2].startMs);
  const reading = evidenceIndex.find((row) => row.kind === 'ocr');
  assert.equal(reading.text, 'intermediate');
  assert.deepEqual(reading.provenance.derived_from, [frames[1].evidenceId]);
  assert.deepEqual(reading.provenance.source_sha256, [frames[1].contentHash.slice(7)]);
  for (const frame of frames) {
    const png = readFileSync(engine.store.resolveEvidenceFile(result.videoKey, frame.sourceFile));
    assert.equal(contentHash(png), frame.contentHash);
  }
  const body = buildCapture(engine, { ...result, userConfirmed: true, idempotencyKey: 'fixture',
    expectedIndexVersion: result.indexVersion }, { bankId: 'test', scope: 'test' });
  const root = `sense-now:${result.videoKey}`;
  assert.equal(capture.root_source_id, root);
  assert.deepEqual(new Set(body.evidence.map((row) => row.provenance.root_source_id)), new Set([root]));
});

test('retained frames try UIA during capture and use OCR only for a missing snapshot', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'sensenow-uia-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const engine = createVideoIndexEngine({ rootDir });
  const region = { x: 0, y: 0, width: 16, height: 16 };
  let snapshots = 0;
  let ocrCalls = 0;
  let stopped = false;
  const result = await captureLive(engine, { userConfirmed: true, region, durationSec: 1 }, {}, {
    frameSource: {
      start({ onFrame }) {
        for (const hwnd of ['101', '101', '202']) onFrame({ buf: Buffer.alloc(16 * 16 * 3), foregroundHwnd: hwnd });
        return { frameCount: 3, stop() { stopped = true; } };
      },
    },
    uiaSessionFactory: () => ({
      snapshot({ region: input, foregroundHwnd }) {
        assert.deepEqual(input, region);
        assert.equal(stopped, false);
        snapshots += 1;
        return Promise.resolve(snapshots === 1
          ? { status: 'ready', foregroundHwnd, controls: [{ controlPath: '/50032[0]/50020[2]', text: '设置' }] }
          : { status: 'ready', foregroundHwnd: '101', controls: [{ controlPath: '/50032[0]/50020[2]', text: '旧窗口' }] });
      },
      stop() {},
    }),
    recognizers: {
      ocr: { async analyze({ imagePath }) {
        assert.equal(stopped, true);
        ocrCalls += 1;
        return { ok: true, recognizer: { version: '1' }, inputSha256: contentHash(readFileSync(imagePath)).slice(7),
          regions: [{ text: '后备文字' }] };
      } },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(snapshots, 2);
  assert.equal(ocrCalls, 1);
  assert.deepEqual(result.textChannels, { uia: 1, ocr: 1 });
  assert.equal(result.uiaStatuses.foreground_changed, 1);
  const body = buildCapture(engine, { ...result, userConfirmed: true, idempotencyKey: 'fixture' }, { bankId: 'test', scope: 'test' });
  const [first, uia, second, ocr] = body.evidence;
  assert.equal(uia.text, '设置');
  assert.equal(uia.provenance.channel, 'uia');
  assert.equal(uia.provenance.controls[0].controlPath, '/50032[0]/50020[2]');
  assert.equal(uia.provenance.paired_frame_id, first.id);
  assert.equal(uia.provenance.paired_frame_sha256, first.sha256);
  assert.equal(ocr.provenance.channel, 'ocr');
  assert.deepEqual(ocr.provenance.source_sha256, [second.sha256]);
});

test('equal audio tracks keep separate evidence IDs and Silero ranges refer to each original WAV', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'sensenow-mic-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const engine = createVideoIndexEngine({ rootDir });
  const region = { x: 0, y: 0, width: 16, height: 16 };
  const wav = Buffer.alloc(44 + 32000);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(32000, 40);
  const file = 'seg_00000.wav';
  const wallStart = Date.now() / 1000;
  const result = await captureLive(engine,
    { userConfirmed: true, region, durationSec: 1, captureMic: true, micConfirmed: true, captureAudio: true }, {}, {
      frameSource: { start({ onFrame }) {
        onFrame({ buf: Buffer.alloc(16 * 16 * 3), foregroundHwnd: '101' });
        return { frameCount: 1, stop() {} };
      } },
      uiaSessionFactory: () => ({ snapshot: async () => ({ status: 'ready', foregroundHwnd: '101', controls: [{ text: 'frame', controlPath: '/50020[0]' }] }), stop() {} }),
      recorderFactory: ({ channel }) => ({
        check: async () => ({ ok: true }),
        async start({ outDir }) {
          assert.equal(outDir.endsWith(channel), true);
          mkdirSync(outDir, { recursive: true });
          writeFileSync(join(outDir, file), wav);
          return { ok: true };
        },
        stop: async () => ({ ok: true, flushed: true, endpoint: channel, segments: [{ file, sampleCount: 16000, sampleRate: 16000, wallStart }] }),
      }),
      recognizers: { asr: { async analyze({ audioPath, offsetMs, vad }) {
        assert.equal(vad, 'silero');
        assert.equal(offsetMs, 0);
        assert.deepEqual(readFileSync(audioPath), wav);
        return { ok: true, recognizer: { version: '1' }, inputSha256: contentHash(wav).slice(7),
          utterances: [{ text: 'same transcript', startMs: 250, endMs: 490 }],
          vad: { provider: 'silero', spans: [{ startMs: 200, endMs: 500 }] } };
      } } },
    });
  assert.equal(result.ok, true);
  assert.deepEqual(result.audioChannels, ['system_mix', 'mic_input']);
  const tool = createVideoIndexTool({ engine, rootDir });
  const indexed = await tool.route({ action: 'multimodal_episodes', videoKey: result.videoKey });
  assert.deepEqual(indexed.meta.episodes.map(({ episodeId }) => episodeId), result.episodeIds);
  assert.deepEqual(indexed.meta.episodes.flatMap(({ audio }) => audio.map(({ channel }) => channel)),
    ['system_mix', 'mic_input']);
  await assert.rejects(() => tool.route({ action: 'multimodal_episodes' }), /explicit_capture_key_required/);
  const { evidenceIndex } = engine.store.loadIndex(result.videoKey);
  const audio = evidenceIndex.filter(({ kind }) => kind === 'audio');
  const asr = evidenceIndex.filter(({ kind }) => kind === 'asr');
  assert.equal(new Set([...audio, ...asr].map(({ evidenceId }) => evidenceId)).size, 4);
  for (const [index, recording] of audio.entries()) {
    const source = engine.store.resolveEvidenceFile(result.videoKey, recording.sourceFile);
    assert.equal(recording.contentHash, contentHash(readFileSync(source)));
    assert.equal(asr[index].provenance.channel, recording.provenance.channel);
    assert.deepEqual(asr[index].provenance.source_sha256, [recording.contentHash.slice(7)]);
    assert.deepEqual(asr[index].provenance.derived_from, [recording.evidenceId]);
  }
});
