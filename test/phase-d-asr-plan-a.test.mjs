import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAsrLexiconCorrector, withAsrPostprocessor } from '../src/evolution/asr-lexicon.js';
import { createCaptureEvolution } from '../src/evolution/capture-evolution.js';
import { compareRollback } from '../scripts/phase-d-rollback-check.mjs';

test('post-ASR lexicon uses literal approved variants and preserves original source and times', async () => {
  const raw = { text: '这是三次闹，第三次闹。Sensnau / Xsensnau', startMs: 0, endMs: 500,
    words: [{ text: '三', startMs: 100, endMs: 140 }, { text: '次', startMs: 140, endMs: 180 },
      { text: '闹，', startMs: 180, endMs: 220 }] };
  const correct = createAsrLexiconCorrector([{ id: 'r1', value: 'Sense Now', aliases: ['三次闹', 'Sensnau'] },
    { id: 'r2', value: 'A', aliases: ['abc'] }, { id: 'r3', value: 'B', aliases: ['ABC'] }]);
  const evidence = [{ text: raw.text }];
  const adapter = withAsrPostprocessor({ analyze: async () => ({ ok: true, utterances: [raw], evidence }) }, correct);
  const result = await adapter.analyze({});
  const row = result.utterances[0];
  assert.equal(row.text, '这是Sense Now，第三次闹。Sense Now / Xsensnau');
  assert.equal(row.rawText, raw.text);
  assert.equal(row.words, raw.words);
  assert.deepEqual(row.correctedWords, [{ text: 'Sense Now，', startMs: 100, endMs: 220 }]);
  assert.equal(row.lexiconCorrections.length, 2);
  assert.equal(row.origin_verified, false);
  assert.equal(row.claim_confidence_delta, 0);
  assert.equal(result.evidence, evidence);
  assert.equal(correct(row), row);
  assert.equal(correct({ text: 'ABC' }).text, 'ABC');
});

test('Whisper lexicon prompts require explicit opt-in while priors remain available', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sn-plan-a-policy-'));
  try {
    for (const optIn of [undefined, false, true]) {
      const evolution = createCaptureEvolution({ databaseFile: join(dir, 'ledger.sqlite'), enableAsrLexiconPrompt: optIn,
        layers: { global: { domainLexicon: ['Sense Now'] } } });
      try {
        const context = await evolution.prime({}, null, 'file');
        assert.equal(context.initialPrompt, optIn === true ? 'Sense Now' : '');
      } finally { evolution.close(); }
    }
  } finally { rmSync(dir, { recursive: true }); }
});

test('rollback gate tolerates only word and sentence time drift up to 20 ms', () => {
  const before = { intervalMs: [0, 50], policyPrompt: '', candidates: [1, 2], kept: [1], ocr: [{ text: 'stable' }],
    audio: [{ vad: { spans: [{ startMs: 0, endMs: 50 }] }, utterances: [{ text: 'ab', startMs: 0, endMs: 50,
      words: [{ text: 'ab', startMs: 0, endMs: 50 }] }] }] };
  const after = structuredClone(before);
  after.audio[0].utterances[0].words[0].endMs = 30;
  assert.equal(compareRollback(before, after).passed, true);
  assert.equal(compareRollback(before, after).timeDifferenceCount, 1);
  after.audio[0].utterances[0].words[0].endMs = 29;
  assert.equal(compareRollback(before, after).passed, false);
  after.audio[0].utterances[0].words[0].endMs = 50;
  after.audio[0].utterances[0].text = 'ac';
  assert.equal(compareRollback(before, after).stableBytesIdentical, false);
  after.audio[0].utterances[0].text = 'ab';
  const word = after.audio[0].utterances[0].words.pop();
  const missing = compareRollback(before, after);
  assert.equal(missing.passed, false);
  assert.equal(missing.uncomparableTimeFieldCount, 2);
  assert.deepEqual(missing.timeDifferences[1], {
    path: ['audio', 0, 'utterances', 0, 'words', 0, 'endMs'], before: 50, after: null, deltaMs: null,
  });
  after.audio[0].utterances[0].words.push(word);
  word.endMs = null;
  assert.equal(compareRollback(before, after).passed, false);
  word.endMs = 50;
  after.audio[0].vad.spans[0].startMs = 1;
  assert.equal(compareRollback(before, after).passed, false);
});
