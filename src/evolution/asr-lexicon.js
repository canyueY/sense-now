import { pinyinDistance, toPinyinSyllables, syllableSequenceDistance } from './pinyin-distance.js';

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fold = (text) => text.toLowerCase();
const HAN_SPAN_RE = /[\p{Script=Han}]+/gu;
const HAN_ONLY_RE = /^[\p{Script=Han}]{2,}$/u;
const VALID_ALIAS_RE = /^(?:[\p{Script=Han}]{2,}|[A-Za-z0-9][A-Za-z0-9 ._+-]{2,63})$/u;

export function createAsrLexiconCorrector(rules, options = {}) {
  const pinyinEnabled = options.pinyinMatch !== false;
  const maxPinyinDistance = Number.isFinite(options.maxPinyinDistance) ? options.maxPinyinDistance : 0.34;
  const maxShortHanDistance = Number.isFinite(options.maxShortHanDistance) ? options.maxShortHanDistance : 0.18;

  const aliases = new Map();
  const hanPhoneticTargets = [];
  for (const rule of rules ?? []) {
    for (const raw of rule.aliases ?? []) {
      if (typeof raw !== 'string' || !VALID_ALIAS_RE.test(raw)) continue;
      const key = fold(raw);
      if (!aliases.has(key)) aliases.set(key, rule);
      else if (aliases.get(key)?.value !== rule.value) aliases.set(key, null);
    }
  }

  const validEntries = [...aliases].filter(([, rule]) => rule);
  const terms = validEntries.map(([raw]) => raw)
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));

  if (pinyinEnabled) {
    const byPinyinKey = new Map();
    for (const [raw, rule] of validEntries) {
      if (!HAN_ONLY_RE.test(raw)) continue;
      const syllables = toPinyinSyllables(raw);
      if (syllables.length < 2) continue;
      const pyKey = syllables.join(' ');
      if (!byPinyinKey.has(pyKey)) byPinyinKey.set(pyKey, { raw, rule, syllables, charLen: Array.from(raw).length });
      else if (byPinyinKey.get(pyKey)?.rule?.value !== rule.value) byPinyinKey.set(pyKey, null);
    }
    for (const entry of byPinyinKey.values()) {
      if (entry) hanPhoneticTargets.push(entry);
    }
    hanPhoneticTargets.sort((a, b) => b.charLen - a.charLen || (a.raw < b.raw ? -1 : 1));
  }

  if (!terms.length && !hanPhoneticTargets.length) return (row) => row;
  const pattern = terms.length
    ? new RegExp(`(?<![A-Za-z0-9_])(?:${terms.map(escape).join('|')})(?![A-Za-z0-9_])`, 'giu')
    : null;

  return (row) => {
    if (typeof row?.text !== 'string' || row.lexiconCorrections) return row;
    const original = row.text;
    const substitutions = [];

    if (pattern) {
      pattern.lastIndex = 0;
      let m;
      while ((m = pattern.exec(original)) !== null) {
        const raw = m[0];
        const offset = m.index;
        const rule = aliases.get(fold(raw));
        // A Han alias embedded in an ordinal is too ambiguous for automatic correction.
        if (!rule || (/^\p{Script=Han}/u.test(raw) && original[offset - 1] === '第')) continue;
        substitutions.push({
          ruleId: rule.id,
          raw,
          corrected: rule.value,
          start: offset,
          end: offset + raw.length,
          matchKind: 'exact',
          pinyinDistance: 0,
        });
      }
    }

    if (pinyinEnabled && hanPhoneticTargets.length) {
      const occupied = (start, end) => substitutions.some((s) => start < s.end && end > s.start);
      HAN_SPAN_RE.lastIndex = 0;
      let spanMatch;
      while ((spanMatch = HAN_SPAN_RE.exec(original)) !== null) {
        const spanText = spanMatch[0];
        const spanOffset = spanMatch.index;
        const chars = Array.from(spanText);
        const charOffsets = [];
        let codeUnitPos = spanOffset;
        for (const ch of chars) {
          charOffsets.push(codeUnitPos);
          codeUnitPos += ch.length;
        }
        charOffsets.push(codeUnitPos);

        const spanSyllables = chars.map((ch) => toPinyinSyllables(ch)[0] ?? ch);
        for (let i = 0; i < chars.length;) {
          let best = null;
          for (const target of hanPhoneticTargets) {
            const len = target.charLen;
            if (i + len > chars.length) continue;
            const start = charOffsets[i];
            const end = charOffsets[i + len];
            if (occupied(start, end)) continue;
            if (original[start - 1] === '第') continue;
            const candidateRaw = original.slice(start, end);
            if (fold(candidateRaw) === fold(target.rule.value)) continue;
            const candSyllables = spanSyllables.slice(i, i + len);
            const dist = Number(syllableSequenceDistance(candSyllables, target.syllables).toFixed(4));
            const threshold = len <= 2 ? maxShortHanDistance : maxPinyinDistance;
            if (dist <= threshold) {
              if (!best || dist < best.pinyinDistance || (dist === best.pinyinDistance && len > best.charLen)) {
                best = {
                  ruleId: target.rule.id,
                  raw: candidateRaw,
                  corrected: target.rule.value,
                  start,
                  end,
                  charLen: len,
                  matchKind: 'pinyin',
                  pinyinDistance: dist,
                };
              }
            }
          }
          if (best) {
            const { charLen, ...sub } = best;
            substitutions.push(sub);
            i += charLen;
          } else {
            i += 1;
          }
        }
      }
    }

    if (!substitutions.length) return row;
    substitutions.sort((a, b) => a.start - b.start);

    let text = '';
    let cursor = 0;
    for (const sub of substitutions) {
      text += original.slice(cursor, sub.start) + sub.corrected;
      cursor = sub.end;
    }
    text += original.slice(cursor);

    const exact = substitutions.filter((s) => s.matchKind === 'exact').length;
    const pinyin = substitutions.filter((s) => s.matchKind === 'pinyin').length;

    return {
      ...row,
      text,
      rawText: original,
      lexiconCorrections: substitutions,
      lexiconAudit: { total: substitutions.length, exact, pinyin },
      ...(row.words?.length ? { correctedWords: projectWords(row, substitutions) } : {}),
      origin_verified: false,
      claim_confidence_delta: 0,
    };
  };
}

export function applyPostAsrLexicon(utterances, rules, options = {}) {
  const correct = createAsrLexiconCorrector(rules, options);
  const byRule = {};
  let totalSubstitutions = 0;
  let exactCount = 0;
  let pinyinCount = 0;
  const processed = (utterances ?? []).map((row) => {
    const out = correct(row);
    if (out !== row && Array.isArray(out.lexiconCorrections)) {
      for (const sub of out.lexiconCorrections) {
        totalSubstitutions += 1;
        if (sub.matchKind === 'pinyin') pinyinCount += 1;
        else exactCount += 1;
        byRule[sub.ruleId] = (byRule[sub.ruleId] ?? 0) + 1;
      }
    }
    return out;
  });
  return {
    utterances: processed,
    audit: { totalSubstitutions, exactCount, pinyinCount, byRule },
    origin_verified: false,
    claim_confidence_delta: 0,
  };
}

function projectWords(row, substitutions) {
  let cursor = 0;
  const aligned = row.words.map((word) => {
    const start = row.text.indexOf(word.text, cursor);
    if (start >= 0) cursor = start + word.text.length;
    return { word, start, end: start + word.text.length };
  });
  const groups = [];
  for (const change of substitutions) {
    const first = aligned.findIndex(({ start, end }) => start >= 0 && start <= change.start && end > change.start);
    const last = aligned.findIndex(({ start, end }) => start >= 0 && start < change.end && end >= change.end);
    if (first < 0 || last < first) continue;
    const previous = groups.at(-1);
    if (previous && first <= previous.last) {
      previous.last = last;
      previous.changes.push(change);
    } else groups.push({ first, last, changes: [change] });
  }
  const projected = [];
  let used = 0;
  for (const { first, last, changes } of groups) {
    let at = aligned[first].start;
    let text = '';
    for (const change of changes) {
      text += row.text.slice(at, change.start) + change.corrected;
      at = change.end;
    }
    text += row.text.slice(at, aligned[last].end);
    projected.push(...row.words.slice(used, first), {
      text,
      startMs: aligned[first].word.startMs,
      endMs: aligned[last].word.endMs,
    });
    used = last + 1;
  }
  return [...projected, ...row.words.slice(used)];
}

export function withAsrPostprocessor(adapter, postprocess) {
  if (!postprocess) return adapter;
  return Object.assign(Object.create(adapter), {
    async analyze(input, options) {
      const result = await adapter.analyze(input, options);
      return result.ok && result.utterances ? { ...result, utterances: result.utterances.map(postprocess) } : result;
    },
  });
}

export { pinyinDistance };
