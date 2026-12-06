import { sha256 } from '../packet-contract.js';
import { englishPhoneticVariants, syllableSequenceDistance, toPinyinSyllables } from './pinyin-distance.js';
import { termKey } from './policy-rules.js';

const HAN_SPAN_RE = /[\p{Script=Han}]{2,}/gu;
const ASCII_TERM_RE = /\b[A-Za-z][A-Za-z0-9_+-]{2,31}\b/g;
const STOP_ASCII = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'are', 'was', 'were',
  'not', 'but', 'all', 'can', 'had', 'her', 'one', 'our', 'out', 'you', 'use', 'using',
  'http', 'https', 'www', 'com', 'org', 'net', 'true', 'false', 'null', 'json', 'text',
]);

function extractCandidateTermsFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const terms = [];
  const seen = new Set();
  for (const m of text.matchAll(ASCII_TERM_RE)) {
    const token = m[0];
    const key = token.toLowerCase();
    if (STOP_ASCII.has(key) || seen.has(key)) continue;
    // Prefer technical/proper terms: CamelCase, ALLCAPS, digits, or length >= 5
    const looksTechnical = /[A-Z].*[a-z]|[A-Z]{3,}|[0-9]|[_+-]/.test(token) || token.length >= 5;
    if (!looksTechnical) continue;
    seen.add(key);
    terms.push(token);
  }
  return terms;
}

function targetVariants(term) {
  const clean = String(term || '').trim();
  if (!clean) return [];
  if (/^[A-Za-z0-9 ._+-]+$/.test(clean)) {
    return englishPhoneticVariants(clean).filter((seq) => seq.length >= 2);
  }
  const seq = toPinyinSyllables(clean);
  return seq.length >= 2 ? [seq] : [];
}

function utteranceOverlapsFrame(utterance, framePtsMs, windowMs) {
  if (!Number.isFinite(framePtsMs)) return true;
  const start = Number.isFinite(utterance.startMs) ? utterance.startMs : utterance.t_start_ms;
  const end = Number.isFinite(utterance.endMs) ? utterance.endMs : (utterance.t_end_ms ?? start);
  if (!Number.isFinite(start)) return true;
  const safeEnd = Number.isFinite(end) ? Math.max(start, end) : start;
  return framePtsMs >= start - windowMs && framePtsMs <= safeEnd + windowMs;
}

export function generateSuggestedTermCorrections({
  utterances = [],
  visualTexts = [],
  priorLexicon = [],
  existingRules = [],
  windowMs = 8000,
  maxSuggestions = 20,
  maxPinyinDistance = 0.35,
  maxShortHanDistance = 0.18,
} = {}) {
  const existingAliasPairs = new Set();
  for (const rule of existingRules ?? []) {
    const valKey = termKey(rule.value ?? '');
    for (const alias of rule.aliases ?? []) {
      existingAliasPairs.add(`${termKey(alias)}=>${valKey}`);
    }
  }

  // Build candidate targets: { term, evidenceFramePtsMs, sourceChannel, variants }
  const targets = [];
  for (const vt of visualTexts ?? []) {
    const pts = Number.isFinite(vt.framePtsMs) ? vt.framePtsMs
      : (Number.isFinite(vt.timestampMs) ? vt.timestampMs : null);
    const channel = vt.channel ?? 'ocr';
    const explicit = Array.isArray(vt.terms) ? vt.terms : [];
    const extracted = extractCandidateTermsFromText(vt.text ?? '');
    for (const term of [...explicit, ...extracted]) {
      const variants = targetVariants(term);
      if (variants.length) targets.push({ term, evidenceFramePtsMs: pts, sourceChannel: channel, variants });
    }
  }
  for (const prior of priorLexicon ?? []) {
    if (typeof prior !== 'string' || !prior.trim()) continue;
    const variants = targetVariants(prior);
    if (variants.length) targets.push({ term: prior.trim(), evidenceFramePtsMs: null, sourceChannel: 'prior_lexicon', variants });
  }

  const bestByPair = new Map();

  for (const target of targets) {
    for (const utt of utterances ?? []) {
      const text = typeof utt?.rawText === 'string' ? utt.rawText : utt?.text;
      if (typeof text !== 'string' || !text.trim()) continue;
      if (!utteranceOverlapsFrame(utt, target.evidenceFramePtsMs, windowMs)) continue;
      if (text.toLowerCase().includes(target.term.toLowerCase())) continue;

      HAN_SPAN_RE.lastIndex = 0;
      let spanMatch;
      while ((spanMatch = HAN_SPAN_RE.exec(text)) !== null) {
        const chars = Array.from(spanMatch[0]);
        const spanSyllables = chars.map((ch) => toPinyinSyllables(ch)[0] ?? ch);

        for (const variant of target.variants) {
          const targetLen = variant.length;
          const windowLens = targetLen >= 4 ? [targetLen, targetLen - 1, targetLen + 1] : [targetLen];
          for (const winLen of windowLens) {
            if (winLen < 2 || winLen > chars.length) continue;
            for (let i = 0; i <= chars.length - winLen; i += 1) {
              const raw = chars.slice(i, i + winLen).join('');
              if (termKey(raw) === termKey(target.term)) continue;
              const pairKey = `${termKey(raw)}=>${termKey(target.term)}`;
              if (existingAliasPairs.has(pairKey)) continue;

              const candSyl = spanSyllables.slice(i, i + winLen);
              const dist = Number(syllableSequenceDistance(candSyl, variant).toFixed(4));
              const threshold = winLen <= 2 ? maxShortHanDistance : maxPinyinDistance;
              if (dist > threshold) continue;

              const confidence = Number(Math.max(0.05, Math.min(0.99, 1 - dist * 1.15)).toFixed(4));
              const prev = bestByPair.get(pairKey);
              if (!prev || dist < prev.pinyinDistance || (dist === prev.pinyinDistance && target.evidenceFramePtsMs != null && prev.evidenceFramePtsMs == null)) {
                const startMs = Number.isFinite(utt.startMs) ? utt.startMs : (utt.t_start_ms ?? null);
                const endMs = Number.isFinite(utt.endMs) ? utt.endMs : (utt.t_end_ms ?? startMs);
                bestByPair.set(pairKey, {
                  suggestionId: `tsug_${sha256(JSON.stringify([raw, target.term])).slice(0, 16)}`,
                  raw,
                  suggested: target.term,
                  evidenceFramePtsMs: target.evidenceFramePtsMs,
                  utteranceStartMs: startMs,
                  utteranceEndMs: endMs,
                  sourceChannel: target.sourceChannel,
                  pinyinDistance: dist,
                  confidence,
                  status: 'PROPOSED',
                  origin_verified: false,
                  claim_confidence_delta: 0,
                });
              }
            }
          }
        }
      }
    }
  }

  return [...bestByPair.values()]
    .sort((a, b) => b.confidence - a.confidence || a.pinyinDistance - b.pinyinDistance || (a.raw < b.raw ? -1 : 1))
    .slice(0, Math.max(1, maxSuggestions));
}

export function confirmSuggestedTermCorrection({
  ledger,
  partitions,
  suggestion,
  userConfirmed,
  decisionMeta = {},
} = {}) {
  if (userConfirmed !== true) throw new Error('term_confirmation_required');
  if (!suggestion || typeof suggestion.raw !== 'string' || !suggestion.raw.trim()
    || typeof suggestion.suggested !== 'string' || !suggestion.suggested.trim()) {
    throw new Error('invalid_term_suggestion');
  }
  if (suggestion.status !== 'PROPOSED') throw new Error('term_suggestion_not_proposed');

  const input = {
    decision_id: decisionMeta.decisionId ?? `dec_${sha256(JSON.stringify([decisionMeta.rootSourceId ?? 'local', suggestion.raw, suggestion.suggested])).slice(0, 20)}`,
    packet_id: decisionMeta.packetId ?? `pkt_${suggestion.suggestionId}`,
    root_source_id: decisionMeta.rootSourceId ?? 'sense-now:term-confirmation',
    app_or_channel: decisionMeta.appOrChannel ?? 'file',
    scene_key: decisionMeta.sceneKey ?? null,
    topic_key: decisionMeta.topicKey ?? null,
    person_key: decisionMeta.personKey ?? null,
    content_signature: decisionMeta.contentSignature ?? 'speech_asr',
    roi_bucket: decisionMeta.roiBucket ?? null,
    user_action: 'corrected',
    reason_tag: decisionMeta.reasonTag ?? 'term_fix',
    corrections: [{ raw: suggestion.raw, corrected: suggestion.suggested, scope: 'domain_lexicon' }],
    policy_version: decisionMeta.policyVersion ?? 'v1',
    created_at: decisionMeta.createdAt,
  };

  const decision = partitions
    ? partitions.recordDecision(input)
    : ledger.recordDecision(input);

  return {
    confirmed: true,
    decision,
    suggestion: { ...suggestion, status: 'CONFIRMED' },
    origin_verified: false,
    claim_confidence_delta: 0,
  };
}
