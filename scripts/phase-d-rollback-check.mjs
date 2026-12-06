import { isDeepStrictEqual } from 'node:util';
import { sha256 } from '../src/packet-contract.js';

export function compareRollback(before, after) {
  const stamp = new Set(['startMs', 'endMs']);
  const required = ['intervalMs', 'policyPrompt', 'candidates', 'kept', 'ocr'];
  const times = [];
  const stable = (run) => ({
    ...Object.fromEntries(required.map((key) => [key, run[key]])),
    audio: run.audio.map(({ utterances, ...clip }) => ({ ...clip,
      utterances: utterances.map((row) => {
        const { words, correctedWords, ...rest } = row;
        const stableWords = (list) => list?.map(({ startMs, endMs, ...word }) => word);
        return { ...Object.fromEntries(Object.entries(rest).filter(([key]) => !stamp.has(key))),
          words: stableWords(words), correctedWords: stableWords(correctedWords) };
      }) })),
  });
  function clocks(a, b, path) {
    if (!a || !b) return;
    for (const key of stamp) {
      const deltaMs = Math.abs(a[key] - b[key]);
      if (deltaMs !== 0) times.push({ path: [...path, key], before: a[key] ?? null, after: b[key] ?? null,
        deltaMs: Number.isFinite(deltaMs) ? deltaMs : null });
    }
  }
  before.audio.forEach(({ utterances }, i) => utterances.forEach((row, j) => {
    const peer = after.audio[i]?.utterances[j];
    const path = ['audio', i, 'utterances', j];
    clocks(row, peer, path);
    for (const key of ['words', 'correctedWords']) {
      row[key]?.forEach((word, k) => clocks(word, peer?.[key]?.[k], [...path, key, k]));
    }
  }));
  const rawHashes = [before, after].map((run) => sha256(JSON.stringify(run)));
  const stableHashes = [before, after].map((run) => sha256(JSON.stringify(stable(run))));
  const unmatched = required.filter((key) => !isDeepStrictEqual(before[key], after[key]));
  if (!isDeepStrictEqual(stable(before).audio, stable(after).audio)) unmatched.push('audio');
  const stableBytesIdentical = stableHashes[0] === stableHashes[1];
  const maxDeltaMs = times.some(({ deltaMs }) => deltaMs === null) ? null : Math.max(0, ...times.map(({ deltaMs }) => deltaMs));
  return { stableBytesIdentical, stableHashes, rawHashes, timeDifferenceCount: times.length, maxDeltaMs,
    timeDifferences: times, differingStrictSections: unmatched,
    passed: stableBytesIdentical && maxDeltaMs !== null && maxDeltaMs <= 20 };
}
