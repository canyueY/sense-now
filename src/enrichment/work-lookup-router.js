import { sha256 } from '../packet-contract.js';

export const ENRICHMENT_MODES = Object.freeze(['off', 'confirm_after_summary', 'auto_capped']);

const EXTERNAL_REF_FLAGS = Object.freeze({
  source_kind: 'external_reference',
  origin_verified: false,
  claim_confidence_delta: 0,
});

const TITLE_BOOKMARK_RE = /《([^》]{1,40})》/gu;

export function extractWorkTitlesFromLocalClues(localClues = {}) {
  const titles = [];
  const seen = new Set();
  const add = (raw, source) => {
    const clean = String(raw ?? '').trim().replace(/[《》「」『』]/g, '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    titles.push({ title: clean, source });
  };

  for (const explicit of localClues.explicitTitles ?? []) add(explicit, 'explicit');

  const textSources = [
    ['description', localClues.description ?? ''],
    ...((localClues.workListClues ?? []).map((c) => ['top_comments', typeof c === 'string' ? c : c.text ?? ''])),
    ...((localClues.crowdConsensus ?? []).map((c) => ['crowd_consensus', typeof c === 'string' ? c : c.text ?? ''])),
  ];

  for (const [source, text] of textSources) {
    if (typeof text !== 'string' || !text) continue;
    TITLE_BOOKMARK_RE.lastIndex = 0;
    let m;
    while ((m = TITLE_BOOKMARK_RE.exec(text)) !== null) {
      add(m[1], source);
    }
  }
  return titles;
}

/**
 * Extract a privacy-preserving 33-dim numeric color-layout feature vector locally
 * for trace.moe-mcp (never sends raw PNG/image bytes).
 */
export function extractLocal33dFeature(frame) {
  const { width, height, data } = frame;
  const ch = frame.channels ?? Math.round(data.length / (width * height));
  const bins = new Float64Array(33);
  const cols = 11;
  const cellW = Math.max(1, width / cols);
  const counts = new Float64Array(cols);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const c = Math.min(cols - 1, Math.floor(x / cellW));
      const o = (y * width + x) * ch;
      bins[c * 3] += data[o];
      bins[c * 3 + 1] += ch === 1 ? data[o] : data[o + 1];
      bins[c * 3 + 2] += ch === 1 ? data[o] : data[o + 2];
      counts[c] += 1;
    }
  }
  const vec = [];
  for (let c = 0; c < cols; c += 1) {
    const n = Math.max(1, counts[c]) * 255;
    vec.push(
      Number((bins[c * 3] / n).toFixed(4)),
      Number((bins[c * 3 + 1] / n).toFixed(4)),
      Number((bins[c * 3 + 2] / n).toFixed(4)),
    );
  }
  return vec; // length 33
}

/**
 * Tiered Work Lookup Router:
 * 0. Zero-network recall from ExternalWorkProfileStore
 * 1. Local clues (description / pinned comments / crowd_consensus)
 * 2. Pluggable trace.moe-mcp (33-dim local numeric features ONLY, never raw image)
 * 3. Controlled web lookup gated by enrichmentMode (default: 'confirm_after_summary' / Mode B)
 */
export async function runWorkLookupPipeline({
  localClues = {},
  representativeFrames = [],
  profileStore,
  traceMoeClient = null,
  webLookupClient = null,
  enrichmentMode = 'confirm_after_summary',
  maxLookupsPerVideo = 2,
} = {}) {
  if (!ENRICHMENT_MODES.includes(enrichmentMode)) {
    throw new Error('invalid_enrichment_mode');
  }
  const cap = Math.max(0, maxLookupsPerVideo);
  const candidates = extractWorkTitlesFromLocalClues(localClues);

  const recalledCards = [];
  const unresolvedCandidates = [];
  let traceMoeCalls = 0;
  let webNetworkCalls = 0;

  // Step 0 & 1: Check local clues against cached ExternalWorkProfileStore (0 network)
  for (const cand of candidates) {
    const cached = profileStore?.findByTitle(cand.title) ?? null;
    if (cached) {
      recalledCards.push({ ...cached, recalledFromCache: true });
    } else {
      unresolvedCandidates.push(cand);
    }
  }

  // Step 2: Optional trace.moe-mcp (feature-only, no raw image bytes) if still unresolved and not 'off'
  if (enrichmentMode !== 'off' && !unresolvedCandidates.length && !recalledCards.length && traceMoeClient && representativeFrames.length) {
    const frame = representativeFrames[0];
    const features33d = extractLocal33dFeature(frame);
    traceMoeCalls += 1;
    const match = await traceMoeClient.searchByFeatures({
      features: features33d,
      featureDim: 33,
      framePtsMs: frame.timestampMs ?? null,
      rawImageOmitted: true,
    });
    if (match?.title) {
      const cached = profileStore?.findByTitle(match.title) ?? null;
      if (cached) {
        recalledCards.push({ ...cached, recalledFromCache: true, matchedVia: 'trace_moe_mcp' });
      } else {
        unresolvedCandidates.push({ title: match.title, source: 'trace_moe_mcp', similarity: match.similarity ?? null });
      }
    }
  }

  // No clues found anywhere -> honest UNCONFIRMED_SOURCE
  if (!recalledCards.length && !unresolvedCandidates.length) {
    return {
      enrichmentMode,
      status: 'UNCONFIRMED_SOURCE',
      label: '未确认出处',
      recalledCards: [],
      fetchedCards: [],
      suggested_work_lookups: [],
      traceMoeCalls,
      networkCalls: 0,
      ...EXTERNAL_REF_FLAGS,
    };
  }

  // Mode 'off': return only zero-network cache recalls, zero suggestions, zero web calls
  if (enrichmentMode === 'off') {
    return {
      enrichmentMode,
      status: recalledCards.length ? 'CACHE_RECALLED' : 'ENRICHMENT_OFF',
      recalledCards,
      fetchedCards: [],
      suggested_work_lookups: [],
      traceMoeCalls,
      networkCalls: 0,
      ...EXTERNAL_REF_FLAGS,
    };
  }

  // Mode B (default): 'confirm_after_summary' -> zero web calls, output PROPOSED suggestions
  if (enrichmentMode === 'confirm_after_summary') {
    const suggested_work_lookups = unresolvedCandidates.slice(0, cap).map((cand) => ({
      lookupId: `wl_${sha256(cand.title.toLowerCase()).slice(0, 16)}`,
      title: cand.title,
      sourceClue: cand.source,
      status: 'PROPOSED',
      ...EXTERNAL_REF_FLAGS,
    }));
    return {
      enrichmentMode,
      status: suggested_work_lookups.length ? 'AWAITING_CONFIRMATION' : 'CACHE_RECALLED',
      recalledCards,
      fetchedCards: [],
      suggested_work_lookups,
      traceMoeCalls,
      networkCalls: 0,
      ...EXTERNAL_REF_FLAGS,
    };
  }

  // Mode C: 'auto_capped' -> execute up to maxLookupsPerVideo web lookups
  const fetchedCards = [];
  for (const cand of unresolvedCandidates.slice(0, cap)) {
    if (!webLookupClient) break;
    webNetworkCalls += 1;
    const fetched = await webLookupClient.lookupWork({ title: cand.title, sourceClue: cand.source });
    if (fetched) {
      const card = profileStore
        ? profileStore.upsert({
            canonicalTitle: fetched.canonicalTitle ?? cand.title,
            aliases: [cand.title, ...(fetched.aliases ?? [])],
            summary: fetched.summary ?? '',
            themes: fetched.themes ?? [],
            sourceChannel: 'web_lookup',
          })
        : { canonicalTitle: fetched.canonicalTitle ?? cand.title, summary: fetched.summary ?? '', ...EXTERNAL_REF_FLAGS };
      fetchedCards.push(card);
    }
  }

  return {
    enrichmentMode,
    status: (recalledCards.length + fetchedCards.length) ? 'ENRICHED' : 'UNCONFIRMED_SOURCE',
    recalledCards,
    fetchedCards,
    suggested_work_lookups: [],
    traceMoeCalls,
    networkCalls: webNetworkCalls,
    ...EXTERNAL_REF_FLAGS,
  };
}

/**
 * Execute user-confirmed work lookups (Mode B step 2) and store reusable External Work Profile Cards.
 */
export async function confirmWorkLookups({
  suggestions = [],
  userConfirmed,
  webLookupClient,
  profileStore,
  maxLookupsPerVideo = 2,
} = {}) {
  if (userConfirmed !== true) throw new Error('work_lookup_confirmation_required');
  const cap = Math.max(0, maxLookupsPerVideo);
  const recalledCards = [];
  const fetchedCards = [];
  let networkCalls = 0;

  for (const sug of suggestions) {
    if (sug?.status !== 'PROPOSED' || !sug?.title) continue;
    const cached = profileStore?.findByTitle(sug.title) ?? null;
    if (cached) {
      recalledCards.push({ ...cached, recalledFromCache: true });
      continue;
    }
    if (networkCalls >= cap || !webLookupClient) break;
    networkCalls += 1;
    const fetched = await webLookupClient.lookupWork({ title: sug.title, sourceClue: sug.sourceClue });
    if (fetched) {
      const card = profileStore
        ? profileStore.upsert({
            canonicalTitle: fetched.canonicalTitle ?? sug.title,
            aliases: [sug.title, ...(fetched.aliases ?? [])],
            summary: fetched.summary ?? '',
            themes: fetched.themes ?? [],
            sourceChannel: 'web_lookup',
          })
        : { canonicalTitle: fetched.canonicalTitle ?? sug.title, summary: fetched.summary ?? '', ...EXTERNAL_REF_FLAGS };
      fetchedCards.push(card);
    }
  }

  return {
    confirmed: true,
    networkCalls,
    recalledCards,
    fetchedCards,
    ...EXTERNAL_REF_FLAGS,
  };
}
