const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fold = (text) => text.toLowerCase();

export function createAsrLexiconCorrector(rules) {
  const aliases = new Map();
  for (const rule of rules) {
    for (const raw of rule.aliases ?? []) {
      if (!/^(?:[\p{Script=Han}]{3,}|[A-Za-z0-9][A-Za-z0-9 ._+-]{2,63})$/u.test(raw)) continue;
      const key = fold(raw);
      if (!aliases.has(key)) aliases.set(key, rule);
      else if (aliases.get(key)?.value !== rule.value) aliases.set(key, null);
    }
  }
  const terms = [...aliases].filter(([, rule]) => rule).map(([raw]) => raw)
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  if (!terms.length) return (row) => row;
  const pattern = new RegExp(`(?<![A-Za-z0-9_])(?:${terms.map(escape).join('|')})(?![A-Za-z0-9_])`, 'giu');
  return (row) => {
    if (typeof row.text !== 'string' || row.lexiconCorrections) return row;
    const substitutions = [];
    const text = row.text.replace(pattern, (raw, offset, original) => {
      const rule = aliases.get(fold(raw));
      // A Han alias embedded in an ordinal is too ambiguous for automatic correction.
      if (!rule || (/^\p{Script=Han}/u.test(raw) && original[offset - 1] === '第')) return raw;
      substitutions.push({ ruleId: rule.id, raw, corrected: rule.value, start: offset, end: offset + raw.length });
      return rule.value;
    });
    if (!substitutions.length) return row;
    return { ...row, text, rawText: row.text, lexiconCorrections: substitutions,
      ...(row.words?.length ? { correctedWords: projectWords(row, substitutions) } : {}),
      origin_verified: false, claim_confidence_delta: 0 };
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
    projected.push(...row.words.slice(used, first), { text,
      startMs: aligned[first].word.startMs, endMs: aligned[last].word.endMs });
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
