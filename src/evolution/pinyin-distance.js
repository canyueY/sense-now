import { HAN_TO_PINYIN } from './pinyin-table.js';

const HAN_RE = /\p{Script=Han}/u;

const FUZZY_EQUIVALENCES = [
  [/^zh/, 'z'],
  [/^ch/, 'c'],
  [/^sh/, 's'],
  [/^l/, 'n'],
  [/^h/, 'f'],
  [/ang$/, 'an'],
  [/eng$/, 'en'],
  [/ing$/, 'in'],
];

const KNOWN_EN_PHONETICS = new Map([
  ['mnemosyne', [['ni', 'mo', 'xi', 'ni'], ['mo', 'ni', 'mo', 'xi', 'ni'], ['mi', 'ni', 'mo', 'si', 'ni']]],
  ['tarjan', [['ta', 'yang'], ['ta', 'zhan'], ['ta', 'jian'], ['ta', 'er', 'zhan']]],
  ['wasapi', [['wa', 'sa', 'pi'], ['wa', 'sa', 'bi']]],
  ['whisper', [['wei', 'si', 'pa'], ['wei', 'si', 'bo'], ['hui', 'si', 'pa']]],
  ['sensenow', [['sen', 'si', 'nao'], ['san', 'si', 'nao']]],
  ['pyscenedetect', [['pai', 'si', 'di', 'tai', 'ke'], ['pai', 'xin', 'di', 'tai']]],
  ['transnetv2', [['chuan', 'si', 'nai', 'te'], ['te', 'ran', 'si', 'nai', 'te']]],
  ['librosa', [['li', 'bu', 'luo', 'sa'], ['lai', 'bu', 'luo', 'sa']]],
]);

function normalizeFuzzy(syl) {
  let out = syl.toLowerCase();
  for (const [pattern, replacement] of FUZZY_EQUIVALENCES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function charEditDistance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let curr = new Array(n + 1);
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

export function syllableDistance(a, b) {
  const sa = String(a || '').toLowerCase();
  const sb = String(b || '').toLowerCase();
  if (sa === sb) return 0;
  if (!sa || !sb) return 1;
  if (normalizeFuzzy(sa) === normalizeFuzzy(sb)) return 0.12;
  const raw = charEditDistance(sa, sb) / Math.max(sa.length, sb.length);
  const fuzzy = charEditDistance(normalizeFuzzy(sa), normalizeFuzzy(sb))
    / Math.max(normalizeFuzzy(sa).length, normalizeFuzzy(sb).length);
  return Math.min(raw, fuzzy + 0.12);
}

export function toPinyinSyllables(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const syllables = [];
  let ascii = '';
  const flushAscii = () => {
    if (!ascii) return;
    syllables.push(...approximateEnglishSyllables(ascii));
    ascii = '';
  };
  for (const ch of text) {
    if (HAN_RE.test(ch)) {
      flushAscii();
      syllables.push(HAN_TO_PINYIN.get(ch) ?? ch);
    } else if (/[A-Za-z0-9]/.test(ch)) {
      ascii += ch.toLowerCase();
    } else {
      flushAscii();
    }
  }
  flushAscii();
  return syllables;
}

export function approximateEnglishSyllables(word) {
  const clean = String(word || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean) return [];
  const known = KNOWN_EN_PHONETICS.get(clean);
  if (known) return known[0].slice();
  const normalized = clean
    .replace(/^mn/, 'n')
    .replace(/ph/g, 'f')
    .replace(/sh/g, 'xi')
    .replace(/ch/g, 'qi')
    .replace(/sy/g, 'xi')
    .replace(/cy/g, 'xi')
    .replace(/y/g, 'i')
    .replace(/v/g, 'w')
    .replace(/e$/, '');
  const parts = normalized.match(/[^aeiou0-9]*[aeiou]+(?:n|ng|r)?|[0-9]+|[^aeiou0-9]+/g);
  return parts?.length ? parts : [clean];
}

export function englishPhoneticVariants(word) {
  const clean = String(word || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!clean) return [];
  const known = KNOWN_EN_PHONETICS.get(clean);
  const approx = approximateEnglishSyllables(clean);
  return known ? [...known, approx] : [approx];
}

export function syllableSequenceDistance(seqA, seqB) {
  const m = seqA.length;
  const n = seqB.length;
  if (!m && !n) return 0;
  if (!m || !n) return 1;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let curr = new Array(n + 1);
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const sub = syllableDistance(seqA[i - 1], seqB[j - 1]);
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + sub);
    }
    [prev, curr] = [curr, prev];
  }
  return Math.min(1, prev[n] / Math.max(m, n));
}

export function pinyinDistance(a, b) {
  const strA = String(a || '').trim();
  const strB = String(b || '').trim();
  if (!strA && !strB) return 0;
  if (!strA || !strB) return 1;
  const aIsAscii = /^[A-Za-z0-9 ._+-]+$/.test(strA);
  const bIsAscii = /^[A-Za-z0-9 ._+-]+$/.test(strB);
  const seqA = toPinyinSyllables(strA);
  const seqB = toPinyinSyllables(strB);
  let best = syllableSequenceDistance(seqA, seqB);
  if (aIsAscii !== bIsAscii) {
    const enWord = aIsAscii ? strA : strB;
    const hanSeq = aIsAscii ? seqB : seqA;
    for (const variant of englishPhoneticVariants(enWord)) {
      const dist = syllableSequenceDistance(hanSeq, variant);
      if (dist < best) best = dist;
    }
  }
  return Number(best.toFixed(4));
}

export function pinyinSimilarity(a, b) {
  return Number((1 - pinyinDistance(a, b)).toFixed(4));
}
