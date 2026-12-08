import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { sha256 } from '../packet-contract.js';
import { decodePcm16Wav } from '../primitives/audio-rhythm-mood.js';

const require = createRequire(import.meta.url);
const FLAGS = Object.freeze({ origin_verified: false, claim_confidence_delta: 0, status: 'NeedsReview' });
const APP_ID = 0x534e4152;
const MAX_WAV_BYTES = 2 * 1024 * 1024;
const validID = (id) => typeof id === 'string' && id.trim() && id.length <= 512;

function audioPass(wav, policy, features) {
  if (!Buffer.isBuffer(wav) || wav.length > MAX_WAV_BYTES) return 'invalid_wav';
  let decoded;
  try { decoded = decodePcm16Wav(wav); } catch (error) {
    if (!(error instanceof RangeError) && !/wav_/.test(error.message)) throw error;
    return 'invalid_wav';
  }
  const { samples, sampleRate } = decoded;
  const duration = samples.length * 1000 / sampleRate;
  if (!Number.isFinite(duration) || duration <= 0 || duration > policy.max_audio_segment_ms) return 'wav_duration';
  if (policy.mode === 'always_segment_wav') return null;
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  if (!energy || 10 * Math.log10(energy / samples.length) < policy.rms_dbfs_min) return 'rms';
  if (policy.t2_mode === 'present') return null;
  const { nonspeechEnergyRatio, vadSpeechFraction, asrChars } = features ?? {};
  if (!(nonspeechEnergyRatio >= 0.6 && nonspeechEnergyRatio <= 1
    && vadSpeechFraction >= 0 && vadSpeechFraction <= 0.15
    && Number.isInteger(asrChars) && asrChars >= 0 && asrChars <= 8
    && Number.isFinite(nonspeechEnergyRatio) && Number.isFinite(vadSpeechFraction))) return 'nonspeech';
  return null;
}

export class AudioRouteLedger {
  constructor({ databaseFile }) {
    if (typeof databaseFile !== 'string' || !isAbsolute(databaseFile)) throw new Error('explicit_local_audio_database_required');
    const { DatabaseSync } = require('node:sqlite');
    this.db = new DatabaseSync(databaseFile);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.transaction(() => {
        const { application_id } = this.db.prepare('PRAGMA application_id').get();
        if (application_id !== APP_ID && (application_id || this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())) {
          throw new Error('foreign_audio_database');
        }
        this.db.exec(`
          PRAGMA application_id = ${APP_ID};
          CREATE TABLE IF NOT EXISTS audio_budget (
            playbook_id TEXT, session_id TEXT, day TEXT, queries INTEGER NOT NULL,
            admitted INTEGER NOT NULL, last_at INTEGER,
            PRIMARY KEY (playbook_id, session_id, day)
          );
          CREATE INDEX IF NOT EXISTS audio_budget_day ON audio_budget(playbook_id, day);
          CREATE TABLE IF NOT EXISTS audio_route (
            event_id TEXT PRIMARY KEY, root_source_id TEXT NOT NULL,
            playbook_id TEXT, session_id TEXT, day TEXT, decision TEXT NOT NULL, wav_sha256 TEXT
          );
          CREATE INDEX IF NOT EXISTS audio_route_root ON audio_route(root_source_id);
          CREATE TABLE IF NOT EXISTS audio_wav (
            root_source_id TEXT, wav_sha256 TEXT, wav BLOB NOT NULL,
            PRIMARY KEY (root_source_id, wav_sha256)
          );
          CREATE TABLE IF NOT EXISTS audio_revoked (root_source_id TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS audio_rule_tombstone (
            playbook_id TEXT, rule_id TEXT, PRIMARY KEY (playbook_id, rule_id)
          );
        `);
      });
      this.db.exec('PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON');
      if (this.db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete'
        || this.db.prepare('PRAGMA secure_delete').get().secure_delete !== 1) throw new Error('audio_secure_delete_unavailable');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.db.close(); }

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

  revokedRoots() {
    return this.db.prepare('SELECT root_source_id FROM audio_revoked').all().map((row) => row.root_source_id);
  }

  ruleTombstones(playbookId) {
    return this.db.prepare('SELECT rule_id FROM audio_rule_tombstone WHERE playbook_id = ?')
      .all(playbookId).map((row) => row.rule_id);
  }

  isRevoked(root) {
    return Boolean(this.db.prepare('SELECT 1 FROM audio_revoked WHERE root_source_id = ?').get(root));
  }

  readWav(root, digest) {
    const row = this.db.prepare(`SELECT blocked.root_source_id AS blocked, cache.wav
      FROM (SELECT ? AS root) input
      LEFT JOIN audio_revoked blocked ON blocked.root_source_id = input.root
      LEFT JOIN audio_wav cache ON cache.root_source_id = input.root AND cache.wav_sha256 = ?
        AND blocked.root_source_id IS NULL`).get(root, digest);
    if (row.blocked) throw new Error('audio_source_revoked');
    return row.wav == null ? null : Buffer.from(row.wav);
  }

  revoke(roots, rules) {
    for (const root of roots) {
      if (!validID(root)) throw new Error('invalid_audio_root');
      this.db.prepare('DELETE FROM audio_wav WHERE root_source_id = ?').run(root);
      this.db.prepare(`UPDATE audio_route SET decision = 'tombstone', playbook_id = NULL,
        session_id = NULL, day = NULL, wav_sha256 = NULL WHERE root_source_id = ?`).run(root);
      this.db.prepare('INSERT OR IGNORE INTO audio_revoked VALUES (?)').run(root);
    }
    for (const [playbook, rule] of rules) {
      this.db.prepare('INSERT OR IGNORE INTO audio_rule_tombstone VALUES (?, ?)').run(playbook, rule);
    }
  }

  route(playbook, policy, { session_id, root_source_id, t1, loadWav, speechFeatures }, at) {
    if (![playbook, session_id, root_source_id].every(validID)) throw new Error('invalid_audio_route_scope');
    const now = new Date(at);
    const ms = now.getTime();
    if (!Number.isFinite(ms)) throw new Error('invalid_audio_route_time');
    const day = now.toISOString().slice(0, 10);
    return this.transaction(() => {
      if (this.isRevoked(root_source_id)) return { admitted: false, reason: 'audio_source_revoked', ...FLAGS };
      const key = [playbook, session_id, day];
      const budget = this.db.prepare(`INSERT INTO audio_budget VALUES (?, ?, ?, 1, 0, NULL)
        ON CONFLICT(playbook_id, session_id, day) DO UPDATE SET queries = queries + 1
        RETURNING queries, admitted`).get(...key);
      const session = this.db.prepare(`SELECT COALESCE(SUM(admitted), 0) AS admitted, MAX(last_at) AS last_at
        FROM audio_budget WHERE playbook_id = ? AND session_id = ?`).get(playbook, session_id);
      const daily = this.db.prepare(`SELECT COALESCE(SUM(admitted), 0) AS admitted
        FROM audio_budget WHERE playbook_id = ? AND day = ?`).get(playbook, day);
      let reason = null;
      if (policy.mode === 'off') reason = 'off';
      else if (policy.mode === 'on_demand' && t1 !== true) reason = 't1';
      else if (policy.mode === 'on_demand' && (policy.max_escalation_rate === 0
        || (budget.queries >= policy.rate_min_queries && budget.admitted + 1 > policy.max_escalation_rate * budget.queries))) reason = 'rate';
      else if (session.admitted >= policy.max_per_session) reason = 'session_budget';
      else if (daily.admitted >= policy.max_per_day) reason = 'day_budget';
      else if (session.last_at != null && ms - session.last_at < policy.cooldown_ms) reason = 'cooldown';
      let digest = null;
      if (!reason) {
        const wav = loadWav?.();
        reason = audioPass(wav, policy, speechFeatures);
        if (!reason) {
          digest = sha256(wav);
          this.db.prepare('INSERT OR IGNORE INTO audio_wav VALUES (?, ?, ?)').run(root_source_id, digest, wav);
          this.db.prepare(`UPDATE audio_budget SET admitted = admitted + 1, last_at = ?
            WHERE playbook_id = ? AND session_id = ? AND day = ?`).run(ms, ...key);
        }
      }
      const event_id = randomUUID();
      this.db.prepare('INSERT INTO audio_route VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(event_id, root_source_id, ...key, reason ?? 'admitted', digest);
      return { admitted: !reason, reason, event_id, ...(digest ? { wav_sha256: digest } : {}), ...FLAGS };
    });
  }
}
