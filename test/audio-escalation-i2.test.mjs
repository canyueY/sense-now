import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AudioRouteLedger, PlaybookEngine, SEED_PLAYBOOKS, resolvePlaybookAudioPolicy } from '../src/playbooks/index.js';
import { buildCapturePacket } from '../src/mnemosyne.js';
import { packetAudioPolicy } from '../src/playbooks/audio-policy.js';
import { sha256 } from '../src/packet-contract.js';
import { writeSilentWav } from '../src/video-index/capture-bundle.js';

const id = 'tech_informational_v1';
const root = 'sense-now:capture:r';
const clean = 'sense-now:capture:clean';
const flags = { origin_verified: false, claim_confidence_delta: 0, status: 'NeedsReview' };

function setup(t, settings = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sn-audio-i2-'));
  const db = join(dir, 'audio.sqlite');
  let ledger = new AudioRouteLedger({ databaseFile: db });
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  let now = Date.parse('2026-12-08T23:59:58Z');
  const clock = () => new Date(now).toISOString();
  const engine = new PlaybookEngine({ audioLedger: ledger, clock });
  engine.evolvePlaybook(id, { audio_escalation: {
    mode: 'on_demand', max_escalation_rate: 1, max_per_session: 100, max_per_day: 100, ...settings,
  } });
  const wavPath = join(dir, 'audio.wav');
  writeSilentWav(wavPath, 100);
  const wav = readFileSync(wavPath);
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE((i % 4 ? 1 : -1) * 7500, i);
  const loadWav = () => wav;
  const route = (overrides = {}, target = engine) => target.routeAudio(id, {
    session_id: 'one', root_source_id: root, t1: true, loadWav, ...overrides,
  });
  return { engine, dir, db, clock, wav, route, get ledger() { return ledger; },
    tick: (delta) => { now += delta; }, reopen: () => {
      ledger.close();
      ledger = new AudioRouteLedger({ databaseFile: db });
      return new PlaybookEngine({ audioLedger: ledger, clock });
    } };
}

test('IR rejects conflicting passthrough and excessive caps without mutation, and hashes only stored spec', () => {
  const owner = new PlaybookEngine();
  const view = owner.getPlaybook(id);
  const before = owner.snapshotHash(id);
  const canonical = (val) => Array.isArray(val) ? val.map(canonical) : val && typeof val === 'object'
    ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, canonical(val[k])])) : val;
  const seed = SEED_PLAYBOOKS.find((p) => p.id === id);
  assert.equal(before, sha256(JSON.stringify(canonical(seed))));
  assert.equal(view.audio_escalation, undefined);
  for (const mode of ['off', 'on_demand']) {
    assert.throws(() => owner.evolvePlaybook(id, {
      audio_passthrough: 'segment_wav', audio_escalation: { mode },
    }), /invalid_audio_escalation_conflict/);
  }
  for (const max_audio_segment_ms of [30001, NaN, 0, null]) {
    assert.throws(() => owner.evolvePlaybook(id, { audio_escalation: { max_audio_segment_ms } }), /invalid_max_audio_segment_ms/);
  }
  assert.throws(() => owner.evolvePlaybook(id, {
    max_audio_segment_ms: 1500, audio_escalation: { max_audio_segment_ms: 1501 },
  }), /invalid_max_audio_segment_ms/);
  for (const fields of [{ mode: 'sometimes' }, { max_escalation_rate: 1.1 }, { rate_min_queries: 0 },
    { max_per_day: 1.5 }, { cooldown_ms: -1 }, { t2_mode: 'asr' }, { rms_dbfs_min: 2 }, { typo: 1 }]) {
    assert.throws(() => resolvePlaybookAudioPolicy({ audio_escalation: fields }), /invalid_/);
  }
  assert.equal(owner.events.length, 0);
  assert.equal(owner.snapshotHash(id), before);
  const supplied = { mode: 'on_demand', t2_mode: 'present' };
  const next = owner.evolvePlaybook(id, { audio_escalation: supplied });
  assert.equal(next.playbook.audio_passthrough, 'off');
  assert.equal(next.sha256, sha256(JSON.stringify(canonical({ ...seed, version: 'v2', audio_escalation: supplied }))));
  supplied.cooldown_ms = 400;
  assert.equal(owner.snapshotHash(id), next.sha256);
  assert.equal(owner.rollbackPlaybook(id, 'v1', { userConfirmed: true }).sha256, before);
});

test('present accepts speech or absent ASR, strict nonspeech applies original gates', (t) => {
  const { engine, route, wav } = setup(t);
  const speech = { nonspeechEnergyRatio: 0.1, vadSpeechFraction: 0.9, asrChars: 80 };
  assert.equal(route({ speechFeatures: speech }).admitted, true);
  assert.equal(route().admitted, true);
  const silent = Buffer.from(wav);
  silent.fill(0, 44);
  assert.equal(route({ loadWav: () => silent }).reason, 'rms');
  assert.equal(route({ loadWav: () => wav.subarray(0, 100) }).reason, 'invalid_wav');
  assert.equal(route({ t1: false, loadWav: () => assert.fail('unexpected read') }).reason, 't1');
  engine.evolvePlaybook(id, { audio_escalation: { mode: 'on_demand', t2_mode: 'nonspeech', max_escalation_rate: 1 } });
  assert.equal(route({ speechFeatures: speech }).reason, 'nonspeech');
  assert.equal(route().reason, 'nonspeech');
  assert.equal(route({ speechFeatures: { nonspeechEnergyRatio: 0.8, vadSpeechFraction: 0.1, asrChars: 1 } }).admitted, true);
});

test('always mode allows a bounded silent WAV, while off and rate zero avoid opening it', (t) => {
  const { engine, route, wav } = setup(t, { max_escalation_rate: 0 });
  assert.equal(route({ loadWav: () => assert.fail('budget denied read') }).reason, 'rate');
  const always = engine.evolvePlaybook(id, { audio_escalation: {
    mode: 'always_segment_wav', max_audio_segment_ms: 100,
  } }).playbook;
  assert.deepEqual(packetAudioPolicy(always), { audio_passthrough: 'segment_wav', max_audio_segment_ms: 100 });
  assert.equal(always.audio_passthrough, 'off');
  const silent = Buffer.from(wav);
  silent.fill(0, 44);
  assert.equal(route({ t1: false, loadWav: () => silent }).admitted, true);
  engine.evolvePlaybook(id, { audio_escalation: { mode: 'off' } });
  assert.equal(route({ loadWav: () => assert.fail('off read') }).reason, 'off');
});

test('ledger enforces rate, cooldown, session and UTC-day scopes without Playbook mutation', (t) => {
  const { engine, route, tick, ledger } = setup(t, { max_escalation_rate: 0.5, rate_min_queries: 2,
    max_per_session: 2, max_per_day: 2, cooldown_ms: 1000 });
  const before = engine.snapshotHash(id);
  const admitted = route();
  assert.deepEqual(Object.fromEntries(Object.keys(flags).map((key) => [key, admitted[key]])), flags);
  assert.equal(route().reason, 'rate');
  assert.equal(route().reason, 'rate');
  assert.equal(route().reason, 'cooldown');
  tick(1000);
  assert.equal(route().admitted, true);
  assert.equal(route({ session_id: 'two' }).reason, 'day_budget');
  tick(1000);
  assert.equal(route().reason, 'session_budget');
  assert.equal(route({ session_id: 'two' }).admitted, true);
  assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM audio_budget').get().n, 4);
  assert.equal(engine.snapshotHash(id), before);
  assert.equal(engine.events.length, 1);
});

test('revocation atomically deletes WAV bytes, strips route rows and permanently masks historical rules', (t) => {
  const env = setup(t);
  const { engine, wav, route, db } = env;
  const first = route();
  assert.equal(first.wav_sha256, sha256(wav));
  const second = route({ session_id: 'two' });
  const other = route({ root_source_id: clean });
  const historical = engine.evolvePlaybook(id, { rules: { old: true } }, { sourceRootIds: [root] });
  const next = engine.evolvePlaybook(id, { rules: { old: 'replacement' } }, { sourceRootIds: [clean] });
  assert.deepEqual(engine.readAudio(root, first.wav_sha256), wav);
  assert.equal(readFileSync(db).includes(wav), true);
  env.ledger.db.exec(`CREATE TRIGGER simulate_failure BEFORE UPDATE ON audio_route
    BEGIN SELECT RAISE(ABORT,'injected failure'); END;`);
  assert.throws(() => engine.cleanupTaintedPlaybooks([root]), /injected failure/);
  assert.equal(engine.snapshotHash(id), next.sha256);
  assert.deepEqual(engine.readAudio(root, first.wav_sha256), wav);
  env.ledger.db.exec('DROP TRIGGER simulate_failure');
  assert.equal(engine.cleanupTaintedPlaybooks([root]).totalCleanedRules, 1);
  const removed = env.ledger.db.prepare('SELECT * FROM audio_route WHERE root_source_id = ?').all(root);
  assert.deepEqual(removed.map((row) => row.event_id).sort(), [first.event_id, second.event_id].sort());
  for (const row of removed) {
    assert.deepEqual({ ...row }, { event_id: row.event_id, root_source_id: root, decision: 'tombstone',
      playbook_id: null, session_id: null, day: null, wav_sha256: null });
  }
  assert.equal(env.ledger.db.prepare('SELECT count(*) AS n FROM audio_wav WHERE root_source_id = ?').get(root).n, 0);
  assert.deepEqual(engine.readAudio(clean, other.wav_sha256), wav);
  assert.throws(() => engine.readAudio(root, first.wav_sha256), /audio_source_revoked/);
  assert.equal(route({ loadWav: () => assert.fail('revoked read') }).reason, 'audio_source_revoked');
  const restored = engine.rollbackPlaybook(id, historical.playbook.version, { userConfirmed: true });
  assert.equal(restored.sha256, historical.sha256);
  assert.equal(restored.playbook.rules.old, undefined);
  assert.equal(engine.getPlaybook(id, historical.playbook.version).rules.old, undefined);
  assert.equal(engine.cleanupTaintedPlaybooks([clean]).totalCleanedRules, 0);
  assert.equal(readFileSync(db).includes(wav), false);
  assert.equal(readFileSync(db).includes(Buffer.from(first.wav_sha256)), false);
  const reopened = env.reopen();
  assert.throws(() => reopened.readAudio(root, first.wav_sha256), /audio_source_revoked/);
  assert.equal(reopened.evolvePlaybook(id, { rules: { old: true, second: true } }, {
    sourceRootIds: [root],
  }).playbook.rules.second, undefined);
});

test('capture refuses revoked audio before resolving the source file', async (t) => {
  const { engine } = setup(t);
  engine.cleanupTaintedPlaybooks([root]);
  const index = {
    loadQueryableIndex: () => ({ ok: true, index: { manifest: { indexVersion: 'v1' } } }),
    getEvidence: () => ({ ok: true, evidence: [{ kind: 'audio', evidenceId: 'wav', sourceFile: 'audio.wav' }] }),
    store: { videoDir: () => tmpdir(), resolveEvidenceFile: () => assert.fail('revoked audio read') },
  };
  await assert.rejects(buildCapturePacket(index, {
    videoKey: 'capture:r', evidenceIds: ['wav'], userConfirmed: true, idempotencyKey: 'case',
  }, { playbookEngine: engine }), /audio_source_revoked/);
});
