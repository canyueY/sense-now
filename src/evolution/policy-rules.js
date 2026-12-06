import { sha256 } from '../packet-contract.js';

const DAY = 86400000;
const POSITIVE = new Set(['confirmed', 'optional_saved']);
const NEGATIVE = new Set(['skipped', 'revoked']);
const TERM = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+/#:-]{0,63}$/u;
const uniq = (values) => [...new Set(values)].sort();
export const termKey = (value) => value.normalize('NFKC').trim().toLowerCase();
export const ruleId = (kind, scope, key) => `rule_${sha256(JSON.stringify([kind, scope, key])).slice(0, 24)}`;

function grouped(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const value = key(row);
    if (!value) continue;
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value).push(row);
  }
  return groups;
}

function rule(kind, scope, key, value, rows, lastHitAt) {
  return { id: ruleId(kind, scope, key), kind, scope, key, value, lastHitAt,
    decisionIds: uniq(rows.map((row) => row.decision_id)), sourceRootIds: uniq(rows.map((row) => row.root_source_id)) };
}

export function policyCandidates(ledger, { scopes, priorTerms, tier0Sources, current, decayDays, now }) {
  const db = ledger.db;
  const expired = (date) => Date.parse(now) - Date.parse(date) >= decayDays * DAY;
  const lastHit = db.prepare('SELECT last_hit_at FROM policy_rule_hits WHERE rule_id = ?');
  const rows = db.prepare(`SELECT d.* FROM capture_decisions d WHERE NOT EXISTS (
    SELECT 1 FROM policy_revoked_sources r WHERE r.root_source_id = d.root_source_id
  ) ORDER BY d.created_at, d.rowid`).all();
  const priorTable = db.prepare('INSERT OR IGNORE INTO policy_prior_terms VALUES (?, ?)');
  const priorSeen = db.prepare('SELECT first_seen_at FROM policy_prior_terms WHERE term = ?');
  const hardRevoked = new Set(rows.filter((row) => row.user_action === 'revoked').map((row) => row.root_source_id));
  const rules = [];

  for (const scope of scopes) {
    const [dimension, ...suffix] = scope.split(':');
    const column = { l1: 'app_or_channel', scene: 'scene_key', topic: 'topic_key', person: 'person_key' }[dimension];
    const decisions = column ? rows.filter((row) => row[column] === suffix.join(':')) : rows;
    if (['global', 'l1', 'scene', 'person'].includes(dimension)) {
      for (const [signature, group] of grouped(decisions, (row) => row.content_signature)) {
        if (group.some((row) => POSITIVE.has(row.user_action))) continue;
        const tail = group.slice(-3);
        if (tail.length !== 3 || !tail.every((row) => NEGATIVE.has(row.user_action))) continue;
        const kind = dimension === 'person' ? 'introOutro' : 'noise';
        const latest = lastHit.get(ruleId(kind, scope, signature))?.last_hit_at ?? tail[2].created_at;
        if (!expired(latest)) rules.push(rule(kind, scope, signature, 0.25, tail, latest));
      }
    }
    if (['global', 'l1', 'scene'].includes(dimension)) {
      const roi = grouped(decisions.filter((row) => POSITIVE.has(row.user_action) && !hardRevoked.has(row.root_source_id)), (row) => row.roi_bucket);
      for (const [bucket, group] of roi) {
        if (!/^(top|center|bottom)_(left|center|main|right)$/.test(bucket)) continue;
        const latest = group.at(-1).created_at;
        const utility = group.reduce((sum, row) => sum + 1 + Math.min(row.retrieval_hits, 50), 0);
        if (!expired(latest)) rules.push(rule('roi', scope, bucket, Math.min(2, 1 + Math.log2(1 + utility) / 8), group, latest));
      }
    }
    if (['global', 'l1', 'topic'].includes(dimension)) {
      const corrected = decisions.filter((row) => row.user_action === 'corrected' && !hardRevoked.has(row.root_source_id))
        .flatMap((row) => JSON.parse(row.corrections_json).map(({ raw, corrected: term }) => ({ ...row, term, raw })));
      const terms = grouped(corrected.filter(({ term }) => TERM.test(term)), ({ term }) => termKey(term));
      if (dimension === 'global') {
        for (const term of priorTerms) {
          if (typeof term !== 'string' || !TERM.test(term)) continue;
          const key = termKey(term);
          priorTable.run(key, now);
          if (!terms.has(key)) terms.set(key, [{ term, prior: true }]);
        }
      }
      const candidates = [];
      for (const [key, group] of terms) {
        const direct = !group[0].prior;
        const id = ruleId('lexicon', scope, key);
        const existing = current.rules[id];
        // A Core echo of an old local term cannot replace its original provenance.
        if (!direct && existing?.decisionIds.length) continue;
        const latest = [direct ? group.at(-1).created_at : priorSeen.get(key)?.first_seen_at,
          lastHit.get(id)?.last_hit_at].filter(Boolean).sort().at(-1);
        if (!expired(latest)) candidates.push({ ...rule('lexicon', scope, key, group.at(-1).term, direct ? group : [], latest),
          aliases: direct ? uniq(group.map(({ raw }) => raw).filter((raw) => TERM.test(raw) && termKey(raw) !== key)) : [] });
      }
      candidates.sort((a, b) => b.decisionIds.length - a.decisionIds.length || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      rules.push(...candidates.slice(0, 40));
    }
  }
  const confirmed = grouped(rows.filter((row) => POSITIVE.has(row.user_action) && !hardRevoked.has(row.root_source_id)), (row) => row.root_source_id);
  for (const [root, { fingerprint }] of tier0Sources) {
    const group = confirmed.get(root);
    if (!group || new Set(group.map(({ packet_id }) => packet_id)).size < 3 || expired(group.at(-1).created_at)) continue;
    const id = ruleId('whitelist', 'global', root);
    const prior = current.rules[id]?.value;
    const value = { status: prior?.status === 'APPROVED' && prior.fingerprint === fingerprint ? 'APPROVED' : 'PROPOSED', fingerprint };
    rules.push(rule('whitelist', 'global', root, value, group, group.at(-1).created_at));
  }
  return rules;
}

export function noiseRule(rules, signature) {
  return rules.findLast((rule) => (rule.kind === 'noise' || rule.kind === 'introOutro') && rule.key === signature);
}

export function tier0Authorized(policy, root, allowlistedRoots) {
  return typeof root === 'string' && allowlistedRoots.has(root)
    && policy.rules[ruleId('whitelist', 'global', root)]?.value.status === 'APPROVED';
}

/** Rule-only extraction. Terms become literal keys, never executable patterns or fact assertions. */
export function ruleOnlyFields(text, keywords) {
  if (typeof text !== 'string') return [];
  return text.split(/[\r\n]+/u).flatMap((line) => {
    const field = /^\s*([^:=：]{1,64})\s*[:=：]\s*(.{1,256})\s*$/u.exec(line);
    return field && Object.hasOwn(keywords, termKey(field[1]))
      ? [{ keyword: keywords[termKey(field[1])], value: field[2].trim(), origin_verified: false, status: 'NeedsReview' }]
      : [];
  });
}
