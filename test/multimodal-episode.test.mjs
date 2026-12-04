import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMultimodalEpisodes } from '../src/video-index/multimodal-episode.js';
import { validateAsrOutput } from '../src/video-index/adapters/asr-adapter.js';

const root_source_id = 'sense-now:capture:test';
const frameHash = 'a'.repeat(64);
const wavHash = 'b'.repeat(64);
const visual = '库存：12 件';
const spoken = '库存: 13 件';

function row(evidenceId, kind, startMs, endMs, contentHash, { text, ...provenance } = {}) {
  return { evidenceId, kind, startMs, endMs, contentHash, text, ref: `evidence://${evidenceId}`, provenance: { root_source_id, ...provenance } };
}

const evidence = [
  row('frame', 'frame', 2100, 2100, `sha256:${frameHash}`, { region: { width: 120, height: 80 } }),
  row('ocr', 'ocr', 2100, 2100, 'ocr-hash', { text: visual, derived_from: ['frame'], source_sha256: [frameHash],
    regions: [{ text: visual, x: 9, y: 12, width: 90, height: 75 }] }),
  row('uia', 'uia', 2100, 2100, 'uia-hash', { text: visual, paired_frame_id: 'frame', paired_frame_sha256: frameHash,
    controls: [{ start: 0, end: visual.length, controlPath: '/fixture/body' }] }),
  row('wav', 'audio', 300, 4100, `sha256:${wavHash}`, { wallStart: 10, channel: 'mic_input' }),
  row('asr', 'asr', 2000, 4060, 'asr-hash', { text: spoken, derived_from: ['wav'], source_sha256: [wavHash] }),
];
const utterance = { text: spoken, evidenceId: 'asr', startMs: 2000, endMs: 2200,
  words: [{ text: '13', startMs: 2080, endMs: 2110 }, { text: 'invalid', startMs: 1500, endMs: 1600 }] };

test('rebuild preserves pixel/word anchoring and emits only review candidates', () => {
  const [episode] = buildMultimodalEpisodes(root_source_id, evidence, [utterance]);
  assert.equal(episode.status, 'observed');
  assert.equal(episode.schemaVersion, 1);
  assert.equal(episode.frames[0].contentHash, `sha256:${frameHash}`);
  assert.deepEqual(episode.screen[0].parts[0].bbox, [9, 12, 99, 80]);
  assert.equal(episode.screen[1].parts[0].controlPath, '/fixture/body');
  assert.deepEqual(episode.audio[0].wavRange, { startMs: 1700, endMs: 1900 });
  assert.deepEqual(episode.audio[0].words, [{ text: '13', startMs: 1780, endMs: 1810 }]);
  assert.equal(episode.audio[0].source.contentHash, `sha256:${wavHash}`);
  assert.equal(episode.conflicts.length, 2);
  for (const candidate of episode.conflicts) {
    assert.equal(candidate.status, 'NeedsReview');
    assert.equal(candidate.verified, false);
    assert.equal(candidate.screen.value, 12);
    assert.equal(candidate.audio.value, 13);
  }
  assert.equal(buildMultimodalEpisodes(root_source_id, evidence, [utterance])[0].episodeId, episode.episodeId);
});

test('wrong hashes, wrong root, nonmatching field or unit, and cross-window pairs fail closed', () => {
  const malformed = structuredClone(evidence);
  malformed[1].provenance.source_sha256 = ['wrong'];
  malformed[2].provenance.root_source_id = 'other';
  const [episode] = buildMultimodalEpisodes(root_source_id, malformed, [utterance]);
  assert.deepEqual(episode.screen, []);
  assert.deepEqual(episode.conflicts, []);
  const alternatives = ['余额: 13 件', '库存: 13 元', '库存: 12 件'];
  for (const text of alternatives) {
    assert.deepEqual(buildMultimodalEpisodes(root_source_id, evidence, [{ ...utterance, text }])[0].conflicts, []);
  }
  const later = buildMultimodalEpisodes(root_source_id, evidence, [{ ...utterance, startMs: 4005, endMs: 4050 }]);
  assert.equal(later.length, 2);
  assert.ok(later.every((episode) => episode.conflicts.length === 0));
  const wrongWav = structuredClone(evidence);
  wrongWav[4].provenance.source_sha256 = ['wrong'];
  assert.deepEqual(buildMultimodalEpisodes(root_source_id, wrongWav, [utterance])[0].audio, []);
});

test('ASR adapter carries only valid words and applies the actual source offset', () => {
  const output = validateAsrOutput({ utterances: [{ text: spoken, startMs: 100, endMs: 400,
    words: [{ text: '13', startMs: 160, endMs: 250 }, { text: 'bad', startMs: 150, endMs: 401 }] }] },
  { videoKey: 'capture:test', offsetMs: 500 });
  assert.equal(output.ok, true);
  assert.deepEqual(output.utterances[0].words, [{ text: '13', startMs: 660, endMs: 750 }]);
});
