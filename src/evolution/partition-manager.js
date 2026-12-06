import { sha256 } from '../packet-contract.js';

const DIMENSIONS = {
  scene: { column: 'scene_key', fields: ['roiWeights', 'noiseFilters'] },
  topic: { column: 'topic_key', fields: ['domainLexicon', 'ruleExtractors'] },
  person: { column: 'person_key', fields: ['speechCorrections', 'introOutroFilters'] },
};
const POLICY_FIELDS = Object.values(DIMENSIONS).flatMap(({ fields }) => fields);
const clean = (value) => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '') : '';

function keyword(value, limit = 16) {
  const normalized = clean(value);
  const characters = Array.from(normalized);
  if (characters.length <= limit) return normalized || null;
  const prefix = characters.slice(0, limit - 7).join('').replace(/_$/, '');
  return `${prefix}_${sha256(normalized).slice(0, 6)}`;
}

function normalizeTopic(topic, hint, entityLexicon, aliases) {
  const supplied = clean(topic);
  const alias = aliases.get(supplied);
  const canonical = entityLexicon.find((entry) => clean(entry) === clean(alias ?? topic));
  if (canonical || alias || supplied) return keyword(canonical ?? alias ?? topic);
  const inHint = `_${clean(hint)}_`;
  const matches = entityLexicon.filter((name) => {
    const term = clean(name);
    return term && (inHint.includes(`_${term}_`) || (/\p{Script=Han}/u.test(term) && inHint.includes(term)));
  });
  return keyword(matches.sort((a, b) => Array.from(a).length - Array.from(b).length || (a < b ? -1 : a > b ? 1 : 0))[0]);
}

function combine(policy, overlay, fields) {
  for (const key of fields) {
    if (key === 'domainLexicon' && Array.isArray(overlay?.[key])) {
      policy[key] = [...new Set([...policy[key], ...overlay[key]])];
    } else if (key !== 'domainLexicon' && overlay?.[key] && typeof overlay[key] === 'object' && !Array.isArray(overlay[key])) {
      policy[key] = { ...policy[key], ...overlay[key] };
    }
  }
}

export class PartitionManager {
  constructor(ledger, { minSources = 3, minDecisions = 10, topicAliases = {}, layers = {} } = {}) {
    if (![minSources, minDecisions].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('invalid_partition_thresholds');
    this.ledger = ledger;
    this.minSources = minSources;
    this.minDecisions = minDecisions;
    this.aliases = new Map(Object.entries(topicAliases).map(([alias, value]) => [clean(alias), value]));
    this.layers = layers;
  }

  normalize({ app_or_channel, scene_key, topic_key, person_key, topicHint, entityLexicon = [] } = {}) {
    return {
      app_or_channel: keyword(app_or_channel, 64) ?? 'unknown',
      scene_key: keyword(scene_key),
      topic_key: normalizeTopic(topic_key, topicHint, entityLexicon, this.aliases),
      person_key: keyword(person_key),
    };
  }

  recordDecision(input) {
    const dimensions = this.normalize(input);
    return this.ledger.transaction(() => {
      const row = this.ledger.recordDecision({ ...input, ...dimensions });
      const insert = this.ledger.db.prepare('INSERT OR IGNORE INTO capture_partitions VALUES (?, ?, ?, NULL)');
      const activated = [];
      if (row.idempotent) return { ...row, activatedScopes: activated };
      const now = row.created_at;
      if (dimensions.app_or_channel !== 'unknown') insert.run(`l1:${dimensions.app_or_channel}`, 1, now);
      if (row.user_action !== 'revoked' && !this.ledger.isRevoked(row.root_source_id)) {
        for (const [dimension, { column }] of Object.entries(DIMENSIONS)) {
          const key = row[column];
          if (key == null) continue;
          const counts = this.ledger.db.prepare(`SELECT COUNT(*) AS decisions, COUNT(DISTINCT d.root_source_id) AS sources
            FROM capture_decisions d WHERE d.${column} = ? AND NOT EXISTS (SELECT 1 FROM capture_decisions r
              WHERE r.root_source_id = d.root_source_id AND r.user_action = 'revoked')`).get(key);
          const scope = `${dimension}:${key}`;
          if (counts.sources >= this.minSources && counts.decisions >= this.minDecisions
            && insert.run(scope, 2, now).changes) activated.push(scope);
        }
      }
      return { ...row, activatedScopes: activated };
    });
  }

  resolve(input, { touch = true, layers = this.layers } = {}) {
    const keys = this.normalize(input);
    const scopes = ['global'];
    const db = this.ledger.db;
    const has = db.prepare('SELECT 1 FROM capture_partitions WHERE partition_scope = ?');
    const policy = Object.fromEntries(POLICY_FIELDS.map((field) => [field, field === 'domainLexicon' ? [] : {}]));
    combine(policy, layers.global, POLICY_FIELDS);
    const appScope = `l1:${keys.app_or_channel}`;
    if (keys.app_or_channel !== 'unknown' && (has.get(appScope) || Object.hasOwn(layers, appScope))) {
      scopes.push(appScope);
      combine(policy, layers[appScope], POLICY_FIELDS);
    }
    for (const [dimension, { column, fields }] of Object.entries(DIMENSIONS)) {
      if (keys[column] == null) continue;
      const scope = `${dimension}:${keys[column]}`;
      if (!has.get(scope)) continue;
      scopes.push(scope);
      combine(policy, layers[scope], fields);
    }
    if (touch) this.ledger.transaction(() => {
      const now = this.ledger.clock();
      if (scopes.includes(appScope)) db.prepare('INSERT OR IGNORE INTO capture_partitions VALUES (?, 1, ?, NULL)').run(appScope, now);
      const hit = db.prepare('UPDATE capture_partitions SET last_hit_at = ? WHERE partition_scope = ? AND (last_hit_at IS NULL OR last_hit_at < ?)');
      for (const scope of scopes) hit.run(now, scope, now);
    });
    return { keys, scopes, policy };
  }

  list() {
    return this.ledger.db.prepare('SELECT * FROM capture_partitions ORDER BY level, partition_scope').all();
  }
}
