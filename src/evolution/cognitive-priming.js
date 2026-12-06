const SAFE_TERM = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+/#:-]{0,63}$/u;
const INACTIVE = new Set(['retracted', 'rejected', 'superseded', 'revoked', 'stale', 'archived', 'expired']);

function terms(values) {
  return Array.isArray(values) ? [...new Set(values.filter((x) => typeof x === 'string')
    .map((x) => x.normalize('NFKC').trim()).filter((x) => SAFE_TERM.test(x)))].slice(0, 40) : [];
}

export function buildInitialPrompt(lexicon) {
  const selected = [];
  let length = 0;
  for (const term of terms(lexicon)) {
    if (length + term.length + 2 > 384) break;
    selected.push(term);
    length += term.length + 2;
  }
  return selected.join(', ');
}

export async function queryPriming(sink, { topicHint, keywords, signal } = {}) {
  let result;
  let status = 'standalone';
  if (sink) {
    try {
      result = await sink.queryCognitivePriors(topicHint, { signal, keywords: terms(keywords).slice(0, 20) });
      if (sink.sinkType === 'mnemosyne-native') status = 'coordinated';
    } catch (error) {
      signal?.throwIfAborted();
      if (sink.sinkType !== 'mnemosyne-native') throw error;
      status = 'unavailable';
    }
  }
  return {
    status,
    entityLexicon: terms(result?.entityLexicon),
    activeTaskKeywords: terms(result?.activeTaskKeywords).slice(0, 20),
    knownClaimSummaries: (Array.isArray(result?.knownClaimSummaries) ? result.knownClaimSummaries.slice(0, 50) : [])
      .filter((claim) => typeof claim?.text === 'string' && typeof claim.claim_id === 'string'
        && !INACTIVE.has(String(claim.lifecycle).toLowerCase()) && !INACTIVE.has(String(claim.verification_status).toLowerCase())),
  };
}

export function preparePerception(priming, partition, roiFocusByKeyword = {}) {
  const roiWeights = { ...partition?.policy.roiWeights };
  for (const keyword of priming.activeTaskKeywords) {
    if (Object.hasOwn(roiFocusByKeyword, keyword)) Object.assign(roiWeights, roiFocusByKeyword[keyword]);
  }
  return { ...priming, initialPrompt: buildInitialPrompt([...priming.entityLexicon, ...(partition?.policy.domainLexicon ?? [])]),
    roiWeights, partitionScopes: partition?.scopes ?? [] };
}

function normalized(text) {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').replace(/[.!。！]+$/u, '').trim();
}

function decimal(text) {
  const [whole, fraction] = text.replace(/^[+-]/, '').split('.');
  const body = (whole.replace(/^0+(?=\d)/, '') || '0') + (fraction ? `.${fraction}`.replace(/0+$/, '').replace(/\.$/, '') : '');
  return text.startsWith('-') && body !== '0' ? `-${body}` : body;
}

function quantity(text) {
  const parsed = /^(.+?)(?:\s+is\s+|\s+was\s+|\s*[=:]\s*|(?:为|是))([+-]?\d+(?:\.\d+)?)\s*([\p{L}µμ%°/][\p{L}µμ%°/\d.-]{0,15})?$/iu.exec(text);
  if (!parsed) return null;
  const [, label, value, unit = ''] = parsed;
  // Comparisons are limited to one directly stated value with an identical qualified field and unit.
  if (/(?:\b(?:not|or|between|below|above|under|over|less|more|before|after|at least|at most)\b|不|约|大于|小于|至少|至多)/iu.test(label)) return null;
  return { key: label.trim().toLowerCase(), value: decimal(value), unit };
}

function negation(text) {
  const en = /^(.*?)\s+(is|are|was|were)\s+(not\s+)?(.+)$/iu.exec(text);
  if (en && !/^(?:only|just|necessarily|always)\b/i.test(en[4])) {
    return { key: `${en[1]} ${en[2]} ${en[4]}`.toLowerCase(), negative: Boolean(en[3]) };
  }
  const zh = /^(.*?)(不是|并非|是)(.+)$/u.exec(text);
  return zh ? { key: `${zh[1]}是${zh[3]}`, negative: zh[2] !== '是' } : null;
}

export function assessKnownClaims(packet, knownClaims) {
  const observed = [...new Set(packet.modalities.flatMap(({ text }) => typeof text === 'string' ? [normalized(text)] : []).filter(Boolean))];
  const prior = knownClaims.map((claim) => {
    const text = normalized(claim.text);
    return { claim, text, quantity: quantity(text), negation: negation(text) };
  });
  const duplicates = new Set();
  const conflicts = new Map();
  let covered = 0;
  for (const text of observed) {
    const value = quantity(text);
    const polarity = negation(text);
    let matched = false;
    for (const known of prior) {
      const sameField = value && known.quantity && value.key === known.quantity.key && value.unit === known.quantity.unit;
      const disagreement = (sameField && value.value !== known.quantity.value)
        || (polarity && known.negation && polarity.key === known.negation.key && polarity.negative !== known.negation.negative);
      if (disagreement) {
        conflicts.set(known.claim.claim_id, { claimId: known.claim.claim_id,
          verificationStatus: known.claim.verification_status ?? 'unknown' });
      }
      if (known.claim.verification_status === 'verified' && Array.from(text).length >= 8
        && (text === known.text || (sameField && value.value === known.quantity.value))) {
        duplicates.add(known.claim.claim_id);
        matched = true;
      }
    }
    if (matched) covered += 1;
  }
  const flags = { origin_verified: false, claim_confidence_delta: 0 };
  if (conflicts.size) return { code: 'CONFLICT_CANDIDATE', matches: [...conflicts.values()], ...flags };
  if (covered > 0 && covered === observed.length) return { code: 'REDUNDANT_WITH_KNOWN',
    matches: [...duplicates].map((claimId) => ({ claimId, verificationStatus: 'verified' })), ...flags };
  return null;
}
