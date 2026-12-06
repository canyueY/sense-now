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
    for (const key of stamp) {
      const before = a?.[key] ?? null;
      const after = b?.[key] ?? null;
      const deltaMs = Number.isFinite(before) && Number.isFinite(after) ? Math.abs(before - after) : null;
      if (deltaMs !== 0) times.push({ path: [...path, key], before, after, deltaMs });
    }
  }
  function compareRows(left = [], right = [], compare) {
    for (let i = 0; i < Math.max(left.length, right.length); i++) compare(left[i], right[i], i);
  }
  compareRows(before.audio, after.audio, (left, right, i) => {
    compareRows(left?.utterances, right?.utterances, (row, peer, j) => {
      const path = ['audio', i, 'utterances', j];
      clocks(row, peer, path);
      for (const key of ['words', 'correctedWords']) {
        compareRows(row?.[key], peer?.[key], (word, other, k) => clocks(word, other, [...path, key, k]));
      }
    });
  });
  const rawHashes = [before, after].map((run) => sha256(JSON.stringify(run)));
  const stableHashes = [before, after].map((run) => sha256(JSON.stringify(stable(run))));
  const unmatched = required.filter((key) => !isDeepStrictEqual(before[key], after[key]));
  if (!isDeepStrictEqual(stable(before).audio, stable(after).audio)) unmatched.push('audio');
  const stableBytesIdentical = stableHashes[0] === stableHashes[1];
  const uncomparableTimeFieldCount = times.filter(({ deltaMs }) => deltaMs === null).length;
  const maxDeltaMs = Math.max(0, ...times.map(({ deltaMs }) => deltaMs ?? 0));
  return { stableBytesIdentical, stableHashes, rawHashes, timeDifferenceCount: times.length, uncomparableTimeFieldCount, maxDeltaMs,
    timeDifferences: times, differingStrictSections: unmatched,
    passed: stableBytesIdentical && uncomparableTimeFieldCount === 0 && maxDeltaMs <= 20 };
}
