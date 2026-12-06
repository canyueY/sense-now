import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pinyinDistance, toPinyinSyllables } from '../src/evolution/pinyin-distance.js';
import { applyPostAsrLexicon, createAsrLexiconCorrector } from '../src/evolution/asr-lexicon.js';
import { generateSuggestedTermCorrections } from '../src/evolution/term-suggester.js';
import { createCaptureEvolution } from '../src/evolution/capture-evolution.js';

test('E1: pinyin-distance post-ASR corrects homophone/near-homophone terms losslessly with audit counts', () => {
  assert.deepEqual(toPinyinSyllables('尼莫西尼'), ['ni', 'mo', 'xi', 'ni']);
  assert.equal(pinyinDistance('尼莫西尼', '尼莫西妮'), 0);
  assert.ok(pinyinDistance('尼莫西尼', '米莫西尼') <= 0.34);
  assert.equal(pinyinDistance('塔扬', '塔洋'), 0);

  const rules = [
    { id: 'rule_mnemo', kind: 'lexicon', key: 'mnemosyne', value: 'Mnemosyne', aliases: ['尼莫西尼'] },
    { id: 'rule_tarjan', kind: 'lexicon', key: 'tarjan', value: 'Tarjan', aliases: ['塔扬'] },
  ];

  const utterances = [
    { id: 'u1', startMs: 1000, endMs: 4000, text: '今天介绍尼莫西妮的证据闭合检索和塔洋强连通算法' },
    { id: 'u2', startMs: 5000, endMs: 8000, text: '刚才提到的米莫西尼不会修改事实置信度' },
    { id: 'u3', startMs: 9000, endMs: 11000, text: '这是第塔洋次尝试，不应误改序数前缀' },
  ];

  const { utterances: out, audit, origin_verified, claim_confidence_delta } = applyPostAsrLexicon(utterances, rules);
  assert.equal(origin_verified, false);
  assert.equal(claim_confidence_delta, 0);

  assert.equal(out[0].text, '今天介绍Mnemosyne的证据闭合检索和Tarjan强连通算法');
  assert.equal(out[0].rawText, utterances[0].text);
  assert.equal(out[0].lexiconCorrections.length, 2);
  assert.equal(out[0].lexiconCorrections[0].matchKind, 'pinyin');
  assert.equal(out[0].lexiconCorrections[0].pinyinDistance, 0);
  assert.equal(out[0].lexiconAudit.pinyin, 2);
  assert.equal(out[0].origin_verified, false);
  assert.equal(out[0].claim_confidence_delta, 0);

  assert.equal(out[1].text, '刚才提到的Mnemosyne不会修改事实置信度');
  assert.equal(out[1].rawText, utterances[1].text);
  assert.equal(out[1].lexiconCorrections[0].matchKind, 'pinyin');

  // Ordinal guard protects "第塔洋"
  assert.equal(out[2].text, utterances[2].text);
  assert.equal(out[2].lexiconCorrections, undefined);

  assert.equal(audit.totalSubstitutions, 3);
  assert.equal(audit.pinyinCount, 3);
  assert.equal(audit.exactCount, 0);
  assert.equal(audit.byRule.rule_mnemo, 2);
  assert.equal(audit.byRule.rule_tarjan, 1);
});

test('E1: summary-time suggested_term_corrections stays PROPOSED until explicit confirmation, then takes effect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sensenow-e1-'));
  try {
    const evolution = createCaptureEvolution({ databaseFile: join(dir, 'evo.db') });
    try {
      const utterances = [
        { startMs: 14000, endMs: 18500, text: '我们可以看到尼莫西妮配合塔洋算法实现毫秒级检索' },
        { startMs: 40000, endMs: 43000, text: '远处的普通口播不包含该术语' },
      ];
      const visualTexts = [
        { channel: 'ocr', framePtsMs: 15420, text: 'Mnemosyne Evidence-Closure Retrieval 0.445 ms' },
        { channel: 'uia', framePtsMs: 16200, text: 'Tarjan SCC Graph Verification' },
      ];

      // 1. Generate suggestions (pure, read-only)
      const suggestions = evolution.suggestTermCorrections({
        utterances,
        visualTexts,
        priorLexicon: ['WASAPI'],
        windowMs: 8000,
      });

      const mnemoSug = suggestions.find((s) => s.suggested === 'Mnemosyne');
      const tarjanSug = suggestions.find((s) => s.suggested === 'Tarjan');
      assert.ok(mnemoSug, 'expected Mnemosyne suggestion');
      assert.ok(tarjanSug, 'expected Tarjan suggestion');
      assert.equal(mnemoSug.raw, '尼莫西妮');
      assert.equal(mnemoSug.evidenceFramePtsMs, 15420);
      assert.equal(mnemoSug.status, 'PROPOSED');
      assert.equal(mnemoSug.origin_verified, false);
      assert.equal(mnemoSug.claim_confidence_delta, 0);
      assert.equal(tarjanSug.raw, '塔洋');
      assert.equal(tarjanSug.status, 'PROPOSED');

      // 2. Before user confirmation: lexicon change MUST be 0 and Whisper initial_prompt MUST remain empty
      const beforeStatus = await evolution.operate('evolution_status', {}, null);
      const beforeLexicon = Object.values(beforeStatus.policy.rules).filter((r) => r.kind === 'lexicon');
      assert.equal(beforeLexicon.length, 0);

      assert.throws(() => {
        evolution.confirmTermCorrection({ suggestion: mnemoSug, userConfirmed: false });
      }, /term_confirmation_required/);

      // 3. Explicit user confirmation records action='corrected' -> evolve_policy activates lexicon rule
      const confirmed = evolution.confirmTermCorrection({
        suggestion: mnemoSug,
        userConfirmed: true,
        decisionMeta: { rootSourceId: 'sense-now:file:v3-demo', appOrChannel: 'file' },
      });
      assert.equal(confirmed.confirmed, true);
      assert.equal(confirmed.suggestion.status, 'CONFIRMED');
      assert.equal(confirmed.origin_verified, false);
      assert.equal(confirmed.claim_confidence_delta, 0);

      await evolution.operate('evolve_policy', {}, null);
      const afterStatus = await evolution.operate('evolution_status', {}, null);
      const afterLexicon = Object.values(afterStatus.policy.rules).filter((r) => r.kind === 'lexicon');
      assert.ok(afterLexicon.length >= 1);
      assert.ok(afterLexicon.every((r) => r.value === 'Mnemosyne'));

      // Verify primed context keeps initialPrompt empty by default (no Chinese Whisper initial_prompt injection)
      const primed = await evolution.prime({ appOrChannel: 'file' }, null, 'file');
      assert.equal(primed.initialPrompt, '');

      // 4. Subsequent ASR utterance with a different homophone ('尼莫西尼') is now automatically corrected
      const post = createAsrLexiconCorrector(primed.lexicon);
      const fixed = post({ startMs: 1000, endMs: 3000, text: '欢迎使用尼莫西尼系统' });
      assert.equal(fixed.text, '欢迎使用Mnemosyne系统');
      assert.equal(fixed.rawText, '欢迎使用尼莫西尼系统');
      assert.equal(fixed.origin_verified, false);
      assert.equal(fixed.claim_confidence_delta, 0);
    } finally {
      evolution.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('E1: standalone generateSuggestedTermCorrections respects time window', () => {
  const suggestions = generateSuggestedTermCorrections({
    utterances: [{ startMs: 1000, endMs: 3000, text: '这里提到尼莫西妮' }],
    visualTexts: [{ channel: 'ocr', framePtsMs: 60000, text: 'Mnemosyne' }],
    windowMs: 5000,
  });
  assert.equal(suggestions.length, 0);
});
