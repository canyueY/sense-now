import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { sha256 } from '../packet-contract.js';
import { videoKeyOf } from '../video-index/ids.js';
import { noiseRule, policyCandidates, ruleId, termKey, tier0Authorized } from './policy-rules.js';

const uniq = (values) => [...new Set(values)].sort();
const values = (policy) => Object.values(policy.rules);
const json = JSON.stringify;
const fingerprintOf = (stat) => json([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.birthtimeMs]);

function scopedMap(rules, kinds) {
  const scopes = new Map();
  for (const rule of rules.filter(({ kind }) => kinds.includes(kind))) {
    if (!scopes.has(rule.scope)) scopes.set(rule.scope, new Map());
    scopes.get(rule.scope).set(rule.key, rule.value);
  }
  return Object.fromEntries([...scopes].map(([scope, map]) => [scope, Object.fromEntries(map)]));
}

function materialized(layers, field, rules, kinds) {
  const learned = scopedMap(rules, kinds);
  return Object.fromEntries(uniq([...Object.keys(layers), ...Object.keys(learned)]).map((scope) => {
    const base = layers[scope]?.[field];
    const increment = learned[scope] ?? {};
    return [scope, field === 'domainLexicon' ? [...new Set([...(base ?? []), ...Object.values(increment)])].slice(0, 40)
      : { ...base, ...increment }];
  }));
}

function configuredNoise(layers) {
  return Object.entries(layers).flatMap(([scope, layer]) => ['noiseFilters', 'introOutroFilters'].flatMap((field) =>
    Object.entries(layer[field] ?? {}).flatMap(([key, input]) => {
      const value = typeof input === 'number' ? input : input?.weight;
      const kind = field === 'noiseFilters' ? 'noise' : 'introOutro';
      return Number.isFinite(value) && value > 0 && value < 1
        ? [{ id: ruleId(kind, scope, key), kind, scope, key, value, decisionIds: [], sourceRootIds: [] }] : [];
    })));
}

export function PolicyValidationSuite(policy, allowedRoots) {
  const rules = values(policy);
  const lists = scopedMap(rules, ['lexicon']);
  const checks = {
    uniqueIds: new Set(rules.map(({ id }) => id)).size === rules.length
      && rules.every((row) => row.id === ruleId(row.kind, row.scope, row.key)),
    recognizedKinds: rules.every(({ kind }) => ['noise', 'introOutro', 'roi', 'lexicon', 'whitelist'].includes(kind)),
    roiEnvelope: rules.filter(({ kind }) => kind === 'roi').every(({ value }) => Number.isFinite(value) && value >= 1 && value <= 2),
    recognizedNoiseOnly: !noiseRule(rules, undefined) && !noiseRule(rules, '__validation_high_value__')
      && rules.filter(({ kind }) => kind === 'noise' || kind === 'introOutro').every(({ value }) => value > 0 && value < 1),
    lexiconLimit: Object.values(lists).every((terms) => Object.keys(terms).length <= 40),
    permissionFence: !tier0Authorized(policy, 'sense-now:capture:physical-mic', allowedRoots)
      && rules.filter(({ kind }) => kind === 'whitelist').every((row) => allowedRoots.has(row.key)
        && ['PROPOSED', 'APPROVED'].includes(row.value.status)
        && tier0Authorized(policy, row.key, allowedRoots) === (row.value.status === 'APPROVED')),
  };
  return { suite: 'sensenow.policy.v1', passed: Object.values(checks).every(Boolean), checks };
}

function registeredFiles(sources) {
  const files = new Map();
  for (const path of sources) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('explicit_tier0_file_required');
    const pathname = realpathSync(path);
    const stat = statSync(pathname);
    if (!stat.isFile()) throw new Error('explicit_tier0_file_required');
    const root = `sense-now:${videoKeyOf({ kind: 'file', path: pathname })}`;
    files.set(root, { pathname, fingerprint: fingerprintOf(stat) });
  }
  return files;
}

function serializeEvent(row) {
  return { ...row, trigger_decision_ids: JSON.parse(row.trigger_decision_ids_json), source_root_ids: JSON.parse(row.source_root_ids_json),
    patch_diff: JSON.parse(row.patch_diff_json), reverted_rule_ids: JSON.parse(row.reverted_rule_ids_json ?? '[]') };
}

export class PerceptionPolicyEvolver {
  constructor(ledger, { layers = {}, policyVersion = 'v1', decayDays = 30, tier0Files = [] } = {}) {
    if (!Number.isFinite(decayDays) || decayDays <= 0) throw new Error('invalid_policy_decay');
    this.ledger = ledger;
    this.db = ledger.db;
    this.files = registeredFiles(tier0Files);
    this.allowedRoots = new Set(this.files.keys());
    this.decayDays = decayDays;
    ledger.transaction(() => {
      if (!this.active()) this.insert(policyVersion, null, { layers: structuredClone(layers), rules: {} });
    });
  }

  active() {
    const row = this.db.prepare("SELECT policy_version FROM perception_policies WHERE status = 'ACTIVE'").get();
    return row ? this.load(row.policy_version) : null;
  }

  load(version) {
    const row = this.db.prepare('SELECT snapshot_json FROM perception_policy_snapshots WHERE policy_version = ?').get(version);
    if (!row) throw new Error('unknown_policy_version');
    return { version, snapshot: JSON.parse(row.snapshot_json), bytes: row.snapshot_json };
  }

  insert(version, parent, snapshot) {
    const validation = PolicyValidationSuite(snapshot, this.allowedRoots);
    if (!validation.passed) throw new Error('policy_validation_failed');
    const rules = values(snapshot);
    const now = this.ledger.clock();
    this.db.prepare(`INSERT INTO perception_policies (policy_version, parent_version, status,
      noise_filters_json, roi_weights_json, domain_lexicon_json, rule_extractors_json, whitelist_proposals_json,
      validation_report_json, last_hit_at, created_at, activated_at) VALUES (?, ?, 'VALIDATED', ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`)
      .run(version, parent, json(materialized(snapshot.layers, 'noiseFilters', rules, ['noise', 'introOutro'])),
        json(materialized(snapshot.layers, 'roiWeights', rules, ['roi'])),
        json(materialized(snapshot.layers, 'domainLexicon', rules, ['lexicon'])), json({ base: Object.fromEntries(Object.entries(snapshot.layers).map(([scope, layer]) =>
          [scope, layer.ruleExtractors ?? {}])), keywordFields: scopedMap(rules, ['lexicon']) }),
        json(scopedMap(rules, ['whitelist'])), json(validation), now);
    this.db.prepare('INSERT INTO perception_policy_snapshots VALUES (?, ?)').run(version, json(snapshot));
    this.activate(version, 'ARCHIVED');
    return version;
  }

  activate(version, previousStatus) {
    this.db.prepare("UPDATE perception_policies SET status = ? WHERE status = 'ACTIVE'").run(previousStatus);
    this.db.prepare("UPDATE perception_policies SET status = 'ACTIVE', activated_at = ? WHERE policy_version = ?").run(this.ledger.clock(), version);
  }

  nextVersion() {
    const { longest } = this.db.prepare("SELECT MAX(CAST(SUBSTR(policy_version, 2) AS INTEGER)) AS longest FROM perception_policies WHERE policy_version GLOB 'v[0-9]*'").get();
    return `v${(longest ?? 0) + 1}`;
  }

  events({ limit = 25, version } = {}) {
    return this.db.prepare(`SELECT * FROM evolution_events ${version ? 'WHERE policy_version = ?' : ''} ORDER BY rowid DESC LIMIT ?`)
      .all(...(version ? [version, limit] : [limit])).map(serializeEvent);
  }

  writeEvent(type, version, diff, { changed = [], tombstones = [], roots = [], target = null } = {}) {
    const id = `evo_${randomUUID()}`;
    const scopes = uniq(changed.map((row) => row.scope));
    const decisionIds = uniq(changed.flatMap((row) => row.decisionIds));
    const sourceRoots = uniq([...roots, ...changed.flatMap((row) => row.sourceRootIds)]);
    this.db.prepare(`INSERT INTO evolution_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`).run(id, version,
      scopes.length === 1 ? scopes[0] : 'global', type, json(decisionIds), json(sourceRoots), json(diff), json(tombstones), this.ledger.clock());
    if (target) this.db.prepare('INSERT INTO policy_event_outbox VALUES (?, ?)').run(id, target);
    return serializeEvent(this.db.prepare('SELECT * FROM evolution_events WHERE event_id = ?').get(id));
  }

  effective(version) {
    const loaded = version ? this.load(version) : this.active();
    const blocked = new Set(this.db.prepare('SELECT rule_id FROM policy_rule_tombstones').all().map(({ rule_id }) => rule_id));
    const protectedSignatures = new Set(this.db.prepare('SELECT signature FROM policy_counterexamples').all().map(({ signature }) => signature));
    const hits = new Map(this.db.prepare('SELECT rule_id, last_hit_at FROM policy_rule_hits').all().map((row) => [row.rule_id, row.last_hit_at]));
    const cutoff = Date.parse(this.ledger.clock()) - this.decayDays * 86400000;
    const allowed = (rule) => !blocked.has(rule.id)
      && (!(rule.kind === 'noise' || rule.kind === 'introOutro') || !protectedSignatures.has(rule.key));
    return { ...loaded, configuredNoise: configuredNoise(loaded.snapshot.layers).filter(allowed),
      snapshot: { ...loaded.snapshot, rules: Object.fromEntries(values(loaded.snapshot).filter(allowed)
      .filter((rule) => !['noise', 'introOutro', 'lexicon'].includes(rule.kind)
        || Math.max(Date.parse(rule.lastHitAt), Date.parse(hits.get(rule.id) ?? rule.lastHitAt)) > cutoff)
      .map((rule) => [rule.id, rule])) } };
  }

  evolvePolicy(currentPolicy, { priorTerms = [], target } = {}) {
    return this.ledger.transaction(() => {
      const current = this.active();
      if (currentPolicy != null && currentPolicy !== current.version) throw new Error('policy_version_conflict');
      const scopes = this.db.prepare('SELECT partition_scope FROM capture_partitions ORDER BY level, partition_scope').all()
        .map(({ partition_scope }) => partition_scope);
      const effective = this.effective().snapshot;
      const blocked = new Set(this.db.prepare('SELECT rule_id FROM policy_rule_tombstones').all().map(({ rule_id }) => rule_id));
      const protectedSignatures = new Set(this.db.prepare('SELECT signature FROM policy_counterexamples').all().map(({ signature }) => signature));
      const candidates = policyCandidates(this.ledger, { scopes, priorTerms, tier0Sources: this.files, current: effective,
        decayDays: this.decayDays, now: this.ledger.clock() });
      const next = candidates.filter(({ id, key, kind }) => !blocked.has(id)
        && (!(kind === 'noise' || kind === 'introOutro') || !protectedSignatures.has(key))).sort((a, b) => a.id.localeCompare(b.id));
      const snapshot = { layers: current.snapshot.layers, rules: Object.fromEntries(next.map((row) => [row.id, row])) };
      const added = next.filter((row) => !current.snapshot.rules[row.id]);
      const removed = values(current.snapshot).filter((row) => !snapshot.rules[row.id]);
      const updated = next.filter((row) => current.snapshot.rules[row.id] && ['value', 'aliases', 'decisionIds', 'sourceRootIds']
        .some((field) => json(row[field]) !== json(current.snapshot.rules[row.id][field])));
      if (!added.length && !removed.length && !updated.length) return { version: current.version, changed: false };
      const version = this.insert(this.nextVersion(), current.version, snapshot);
      const validation = PolicyValidationSuite(snapshot, this.allowedRoots);
      const event = this.writeEvent('EVOLVE', version, { parent: current.version, added, removed,
        updated: updated.map((after) => ({ before: current.snapshot.rules[after.id], after })),
        added_lexicon: uniq(added.filter(({ kind, decisionIds }) => kind === 'lexicon' && decisionIds.length).map(({ value }) => value)), validation },
      { changed: [...added, ...removed, ...updated], target });
      return { version, changed: true, event };
    });
  }

  removeRules(current, rules, type, reason, { target, roots = [], extra = {} } = {}) {
    const tombstones = rules.map(({ id }) => id);
    const excluded = new Set(tombstones);
    const snapshot = { ...current.snapshot, rules: Object.fromEntries(values(current.snapshot)
      .filter(({ id }) => !excluded.has(id)).map((rule) => [rule.id, rule])) };
    const version = rules.length ? this.insert(this.nextVersion(), current.version, snapshot) : current.version;
    const event = this.writeEvent(type, version, { parent: current.version, reason,
      removed: rules.map((row) => ({ ...row, ...(type === 'TAINT_CLEANUP' ? { status: 'TAINTED' } : {}) })),
      ...extra }, { changed: rules, tombstones, roots, target });
    const write = this.db.prepare('INSERT OR IGNORE INTO policy_rule_tombstones VALUES (?, ?, ?)');
    for (const id of tombstones) write.run(id, reason, event.event_id);
    return { version, changed: true, event };
  }

  revertRule(id, { target } = {}) {
    return this.ledger.transaction(() => {
      const current = this.active();
      const effective = this.effective();
      const rule = effective.snapshot.rules[id] ?? effective.configuredNoise.find((row) => row.id === id);
      if (!rule) {
        if (this.db.prepare('SELECT 1 FROM policy_rule_tombstones WHERE rule_id = ?').get(id)) return { version: current.version, changed: false };
        throw new Error('unknown_active_policy_rule');
      }
      return this.removeRules(current, [rule], 'RULE_REVERT', 'manual_revert', { target });
    });
  }

  rollbackPolicy(version, { target } = {}) {
    return this.ledger.transaction(() => {
      const current = this.active();
      const restored = this.load(version);
      if (current.version === version) return { version, changed: false };
      this.activate(version, 'ROLLED_BACK');
      const event = this.writeEvent('VERSION_ROLLBACK', version, { from: current.version, to: version,
        from_sha256: sha256(current.bytes), restored_sha256: sha256(restored.bytes) }, { target });
      return { version, changed: true, event };
    });
  }

  approveProposal(id, userConfirmed, { target } = {}) {
    if (userConfirmed !== true) throw new Error('proposal_approval_requires_explicit_confirmation');
    return this.ledger.transaction(() => {
      const current = this.active();
      const rule = this.effective().snapshot.rules[id];
      const file = rule && this.files.get(rule.key);
      if (!rule || rule.kind !== 'whitelist' || !file || this.isRevoked(rule.key)
        || rule.value.fingerprint !== file.fingerprint || fingerprintOf(statSync(file.pathname)) !== file.fingerprint) {
        throw new Error('unknown_eligible_proposal');
      }
      if (rule.value.status === 'APPROVED') return { version: current.version, changed: false };
      const approved = { ...rule, value: { ...rule.value, status: 'APPROVED' } };
      const version = this.insert(this.nextVersion(), current.version, { ...current.snapshot, rules: { ...current.snapshot.rules, [id]: approved } });
      const event = this.writeEvent('PROPOSAL_APPROVE', version, { before: rule, after: approved, userConfirmed: true }, { changed: [rule], target });
      return { version, changed: true, event };
    });
  }

  isRevoked(root) {
    return this.ledger.isRevoked(root) || Boolean(this.db.prepare('SELECT 1 FROM policy_revoked_sources WHERE root_source_id = ?').get(root));
  }

  resolveTier0File(path) {
    if (typeof path !== 'string' || !isAbsolute(path)) return null;
    let actual;
    try { actual = realpathSync(path); } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
      throw error;
    }
    const root = `sense-now:${videoKeyOf({ kind: 'file', path: actual })}`;
    const registered = this.files.get(root);
    const policy = this.effective().snapshot;
    if (!registered || this.isRevoked(root) || !tier0Authorized(policy, root, this.allowedRoots)) return null;
    const stat = statSync(actual);
    const approved = policy.rules[ruleId('whitelist', 'global', root)];
    return approved.value.fingerprint === registered.fingerprint && registered.fingerprint === fingerprintOf(stat)
      ? registered.pathname : null;
  }

  async cleanupTaintedRules(sink, { signal, target } = {}) {
    if (!sink) return { version: this.active().version, changed: false };
    const { revokedRootSourceIds: ids } = await sink.pullRevokedSources(undefined, { signal });
    signal?.throwIfAborted();
    return this.ledger.transaction(() => {
      const write = this.db.prepare('INSERT OR IGNORE INTO policy_revoked_sources VALUES (?)');
      const added = uniq(ids).filter((root) => write.run(root).changes > 0);
      const current = this.active();
      if (!added.length) return { version: current.version, changed: false };
      const clearPreview = this.db.prepare('UPDATE capture_quarantine SET png = NULL WHERE root_source_id = ?');
      for (const root of added) clearPreview.run(root);
      const blocked = new Set(this.db.prepare('SELECT root_source_id FROM policy_revoked_sources').all().map(({ root_source_id }) => root_source_id));
      const activeRules = values(this.effective().snapshot);
      // Include dormant historical rules so rollback cannot restore a revoked derivation.
      const historical = this.db.prepare('SELECT snapshot_json FROM perception_policy_snapshots').all()
        .flatMap(({ snapshot_json }) => values(JSON.parse(snapshot_json)));
      const tainted = new Map();
      for (const rule of [...historical, ...activeRules]) {
        if (rule.sourceRootIds.some((root) => added.includes(root))
          && rule.sourceRootIds.filter((root) => blocked.has(root)).length > rule.sourceRootIds.length / 2) tainted.set(rule.id, rule);
      }
      return this.removeRules(current, [...tainted.values()], 'TAINT_CLEANUP', 'source_revoked', { roots: added, target });
    });
  }

  markRuleHits(ids, version) {
    const unique = uniq(ids);
    if (!unique.length) return;
    const now = this.ledger.clock();
    this.ledger.transaction(() => {
      const write = this.db.prepare(`INSERT INTO policy_rule_hits VALUES (?, ?) ON CONFLICT(rule_id)
        DO UPDATE SET last_hit_at = MAX(last_hit_at, excluded.last_hit_at)`);
      for (const id of unique) write.run(id, now);
      this.db.prepare('UPDATE perception_policies SET last_hit_at = ? WHERE policy_version = ?').run(now, version);
    });
  }

  admittedPriors(terms, activeRules) {
    const managed = this.db.prepare(`SELECT DISTINCT json_extract(r.value, '$.key') AS term
      FROM perception_policy_snapshots p, json_each(p.snapshot_json, '$.rules') r
      WHERE json_extract(r.value, '$.kind') = 'lexicon'`).all();
    const active = new Set(activeRules.filter(({ kind }) => kind === 'lexicon').map(({ key }) => key));
    const retired = new Set(managed.map(({ term }) => term).filter((term) => !active.has(term)));
    return terms.filter((term) => !retired.has(termKey(term)));
  }

  quarantine({ rule, version, rootSourceId, signature, locator, png = null }) {
    const id = `quarantine_${sha256(json([rootSourceId, signature, locator])).slice(0, 32)}`;
    this.db.prepare(`INSERT OR IGNORE INTO capture_quarantine
      (item_id, rule_id, policy_version, root_source_id, signature, locator_json, png, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, rule.id, version, rootSourceId, signature, json(locator), png?.byteLength <= 1024 * 1024 ? png : null, this.ledger.clock());
    this.db.prepare(`UPDATE capture_quarantine SET png = NULL WHERE png IS NOT NULL AND item_id NOT IN
      (SELECT item_id FROM capture_quarantine WHERE png IS NOT NULL ORDER BY rowid DESC LIMIT 64)`).run();
    return { itemId: id, ruleId: rule.id, signature };
  }

  quarantineItems() {
    return this.db.prepare(`SELECT item_id, rule_id, policy_version, root_source_id, signature, locator_json, created_at, rescued_at,
      png IS NOT NULL AS preview_available FROM capture_quarantine ORDER BY rowid DESC LIMIT 100`).all()
      .map(({ locator_json, ...row }) => ({ ...row, locator: JSON.parse(locator_json) }));
  }

  rescueQuarantine(itemId, userConfirmed, { target } = {}) {
    if (userConfirmed !== true) throw new Error('quarantine_rescue_requires_explicit_confirmation');
    return this.ledger.transaction(() => {
      const item = this.db.prepare('SELECT * FROM capture_quarantine WHERE item_id = ?').get(itemId);
      if (!item || this.isRevoked(item.root_source_id)) throw new Error('quarantine_item_unavailable');
      const current = this.active();
      const recovered = { itemId, signature: item.signature, locator: JSON.parse(item.locator_json),
        preview: item.png ? Buffer.from(item.png) : null };
      if (item.rescued_at) return { version: current.version, changed: false, ...recovered };
      this.db.prepare('UPDATE capture_quarantine SET rescued_at = ? WHERE item_id = ?').run(this.ledger.clock(), itemId);
      this.db.prepare('INSERT OR IGNORE INTO policy_counterexamples VALUES (?, ?, ?)').run(item.signature, itemId, this.ledger.clock());
      const rules = values(current.snapshot).filter(({ key, kind }) => key === item.signature && (kind === 'noise' || kind === 'introOutro'));
      const recorded = this.removeRules(current, rules, 'RULE_REVERT', 'quarantine_rescue', { target, roots: [item.root_source_id],
        extra: { quarantine_item_id: itemId, counterexample: item.signature } });
      return { ...recorded, ...recovered };
    });
  }

  async syncPending(sink, target, { signal } = {}) {
    if (!target || !sink) return { synced: 0, pending: 0 };
    const pending = this.db.prepare(`SELECT e.* FROM evolution_events e JOIN policy_event_outbox o USING (event_id)
      WHERE o.target = ? AND e.mnemosyne_episode_id IS NULL ORDER BY e.rowid`).all(target);
    let synced = 0;
    for (const row of pending) {
      signal?.throwIfAborted();
      try {
        const result = await sink.syncEvolutionEvent(serializeEvent(row), { signal });
        if (!result.synced || !result.policyEpisodeId) break;
        synced += Number(this.db.prepare('UPDATE evolution_events SET mnemosyne_episode_id = ? WHERE event_id = ? AND mnemosyne_episode_id IS NULL')
          .run(result.policyEpisodeId, row.event_id).changes);
      } catch {
        signal?.throwIfAborted();
        break;
      }
    }
    return { synced, pending: pending.length - synced };
  }
}

export function evolvePolicy(ledger, currentPolicy, options = {}) {
  return new PerceptionPolicyEvolver(ledger, options).evolvePolicy(currentPolicy, options);
}
