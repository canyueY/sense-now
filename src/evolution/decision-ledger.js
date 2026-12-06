import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

const require = createRequire(import.meta.url);
const APPLICATION_ID = 0x534e4556; // SNEV
export const DECISION_ACTIONS = ['confirmed', 'optional_saved', 'skipped', 'corrected', 'revoked'];
const FIELDS = ['decision_id', 'packet_id', 'root_source_id', 'app_or_channel', 'scene_key', 'topic_key', 'person_key',
  'content_signature', 'roi_bucket', 'user_action', 'reason_tag', 'corrections_json', 'policy_version', 'created_at'];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS capture_decisions (
  decision_id TEXT PRIMARY KEY, packet_id TEXT NOT NULL, root_source_id TEXT NOT NULL,
  app_or_channel TEXT NOT NULL, scene_key TEXT, topic_key TEXT, person_key TEXT,
  content_signature TEXT NOT NULL, roi_bucket TEXT, user_action TEXT NOT NULL
    CHECK (user_action IN ('confirmed','optional_saved','skipped','corrected','revoked')),
  reason_tag TEXT, corrections_json TEXT, retrieval_hits INTEGER NOT NULL DEFAULT 0 CHECK (retrieval_hits >= 0),
  policy_version TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS capture_decisions_packet ON capture_decisions(packet_id, user_action);
CREATE INDEX IF NOT EXISTS capture_decisions_root ON capture_decisions(root_source_id, user_action);
CREATE INDEX IF NOT EXISTS capture_decisions_scene ON capture_decisions(scene_key, root_source_id);
CREATE INDEX IF NOT EXISTS capture_decisions_topic ON capture_decisions(topic_key, root_source_id);
CREATE INDEX IF NOT EXISTS capture_decisions_person ON capture_decisions(person_key, root_source_id);
CREATE TABLE IF NOT EXISTS perception_policies (
  policy_version TEXT PRIMARY KEY, parent_version TEXT, partition_scope TEXT NOT NULL DEFAULT 'global',
  status TEXT NOT NULL, noise_filters_json TEXT NOT NULL, roi_weights_json TEXT NOT NULL, domain_lexicon_json TEXT NOT NULL,
  rule_extractors_json TEXT NOT NULL, whitelist_proposals_json TEXT NOT NULL, validation_report_json TEXT, last_hit_at TEXT,
  created_at TEXT NOT NULL, activated_at TEXT
);
CREATE TABLE IF NOT EXISTS evolution_events (
  event_id TEXT PRIMARY KEY, policy_version TEXT NOT NULL, partition_scope TEXT NOT NULL, event_type TEXT NOT NULL,
  trigger_decision_ids_json TEXT NOT NULL, source_root_ids_json TEXT NOT NULL, patch_diff_json TEXT NOT NULL,
  reverted_rule_ids_json TEXT, mnemosyne_episode_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS capture_partitions (
  partition_scope TEXT PRIMARY KEY, level INTEGER NOT NULL, created_at TEXT NOT NULL, last_hit_at TEXT
);
CREATE TABLE IF NOT EXISTS capture_assessments (
  packet_id TEXT NOT NULL, sink_type TEXT NOT NULL, proposal_code TEXT NOT NULL, review_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL, PRIMARY KEY (packet_id, sink_type, proposal_code)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_perception_policy ON perception_policies(status) WHERE status = 'ACTIVE';
CREATE TABLE IF NOT EXISTS perception_policy_snapshots (policy_version TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS policy_rule_tombstones (rule_id TEXT PRIMARY KEY, reason TEXT NOT NULL, event_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS policy_rule_hits (rule_id TEXT PRIMARY KEY, last_hit_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS policy_prior_terms (term TEXT PRIMARY KEY, first_seen_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS policy_counterexamples (signature TEXT PRIMARY KEY, item_id TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS policy_revoked_sources (root_source_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS policy_event_outbox (event_id TEXT PRIMARY KEY, target TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS capture_quarantine (
  item_id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, policy_version TEXT NOT NULL, root_source_id TEXT NOT NULL,
  signature TEXT NOT NULL, locator_json TEXT NOT NULL, png BLOB, created_at TEXT NOT NULL, rescued_at TEXT
);
`;

function text(value, key, { nullable = false, max = 512 } = {}) {
  if (value == null && nullable) return null;
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > max) throw new Error(`invalid_${key}`);
  return value;
}

function corrections(value = []) {
  if (!Array.isArray(value) || value.length > 128) throw new Error('invalid_corrections');
  return JSON.stringify(value.map((row) => ({
    raw: text(row?.raw, 'correction_raw'), corrected: text(row?.corrected, 'correction_corrected'),
    scope: text(row?.scope, 'correction_scope'),
  })));
}

export class CaptureDecisionLedger {
  constructor({ databaseFile, clock = () => new Date().toISOString() } = {}) {
    if (typeof databaseFile !== 'string' || !isAbsolute(databaseFile)) throw new Error('explicit_local_evolution_database_required');
    let DatabaseSync;
    try { ({ DatabaseSync } = require('node:sqlite')); }
    catch (error) {
      if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      throw new Error('evolution_sqlite_requires_node_22_13');
    }
    this.clock = clock;
    this.db = new DatabaseSync(databaseFile);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.transaction(() => {
        const id = this.db.prepare('PRAGMA application_id').get().application_id;
        const schema = this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
        if (id !== APPLICATION_ID && (id !== 0 || schema)) throw new Error('foreign_evolution_database');
        this.db.exec(SCHEMA);
        this.db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
        this.db.prepare("INSERT OR IGNORE INTO capture_partitions VALUES ('global', 0, ?, NULL)").run(this.clock());
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction(operation) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close() { this.db.close(); }

  prepareDecision(input) {
    if (!DECISION_ACTIONS.includes(input.user_action)) throw new Error('invalid_user_action');
    if (input.created_at != null && !Number.isFinite(Date.parse(input.created_at))) throw new Error('invalid_created_at');
    const row = {
      decision_id: text(input.decision_id ?? randomUUID(), 'decision_id'),
      packet_id: text(input.packet_id, 'packet_id'),
      root_source_id: text(input.root_source_id, 'root_source_id'),
      app_or_channel: text(input.app_or_channel, 'app_or_channel'),
      scene_key: text(input.scene_key, 'scene_key', { nullable: true, max: 16 }),
      topic_key: text(input.topic_key, 'topic_key', { nullable: true, max: 16 }),
      person_key: text(input.person_key, 'person_key', { nullable: true, max: 16 }),
      content_signature: text(input.content_signature, 'content_signature'),
      roi_bucket: text(input.roi_bucket, 'roi_bucket', { nullable: true }),
      user_action: input.user_action,
      reason_tag: text(input.reason_tag, 'reason_tag', { nullable: true }),
      corrections_json: corrections(input.corrections),
      policy_version: text(input.policy_version, 'policy_version'),
      created_at: input.created_at == null ? this.clock() : new Date(input.created_at).toISOString(),
    };
    const stored = this.db.prepare('SELECT * FROM capture_decisions WHERE decision_id = ?').get(row.decision_id);
    if (stored && FIELDS.some((key) => (key !== 'created_at' || input.created_at != null) && stored[key] !== row[key])) {
      throw new Error('capture_decision_conflict');
    }
    return row;
  }

  recordDecision(input) {
    const row = this.prepareDecision(input);
    const result = this.db.prepare(`INSERT INTO capture_decisions (${FIELDS.join(', ')})
      VALUES (${FIELDS.map(() => '?').join(', ')}) ON CONFLICT(decision_id) DO NOTHING`).run(...FIELDS.map((key) => row[key]));
    const stored = this.db.prepare('SELECT * FROM capture_decisions WHERE decision_id = ?').get(row.decision_id);
    return { ...stored, idempotent: result.changes === 0, origin_verified: false, claim_confidence_delta: 0 };
  }

  async refreshUtilityHits(sink, packetIds, authContext = {}) {
    if (!Array.isArray(packetIds) || packetIds.length > 500) throw new Error('invalid_utility_packet_ids');
    const ids = [...new Set(packetIds.map((id) => text(id, 'packet_id')))];
    const candidate = this.db.prepare(`SELECT d.decision_id FROM capture_decisions d WHERE d.packet_id = ?
      AND d.user_action IN ('confirmed', 'optional_saved') AND NOT EXISTS (
        SELECT 1 FROM capture_decisions r WHERE r.root_source_id = d.root_source_id AND r.user_action = 'revoked'
      ) ORDER BY d.rowid LIMIT 1`);
    const eligible = ids.filter((id) => candidate.get(id));
    const totals = eligible.length ? await sink.queryUtilityHits(eligible, authContext) : {};
    authContext.signal?.throwIfAborted();
    const update = this.db.prepare('UPDATE capture_decisions SET retrieval_hits = MAX(retrieval_hits, ?) WHERE decision_id = ? RETURNING retrieval_hits');
    const updated = this.transaction(() => Object.fromEntries(eligible.flatMap((id) => {
      const count = Object.hasOwn(totals ?? {}, id) ? totals[id] : null;
      const decision = candidate.get(id);
      return decision && Number.isSafeInteger(count) && count >= 0
        ? [[id, update.get(count, decision.decision_id).retrieval_hits]] : [];
    })));
    return { retrievalHits: updated, origin_verified: false, claim_confidence_delta: 0 };
  }

  isRevoked(rootSourceId) {
    return Boolean(this.db.prepare("SELECT 1 FROM capture_decisions WHERE root_source_id = ? AND user_action = 'revoked' LIMIT 1").get(rootSourceId));
  }

  recordAssessment(packetId, sinkType, review) {
    this.db.prepare(`INSERT INTO capture_assessments VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(packet_id, sink_type, proposal_code) DO UPDATE SET review_json = excluded.review_json`)
      .run(packetId, sinkType, review.code, JSON.stringify(review), this.clock());
  }
}
