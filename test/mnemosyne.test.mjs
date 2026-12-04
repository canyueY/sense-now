import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { buildCapture, buildEpisodeCapture, createMnemosyneBridge } from '../src/mnemosyne.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sensenow-memory-'));
  const videoDir = join(root, 'video');
  mkdirSync(videoDir);
  writeFileSync(join(videoDir, 'frame.png'), Buffer.from('fixture-bytes'));
  const evidence = [{ evidenceId: 'EVID_1', kind: 'frame', ref: 'evidence://file:test/frame/F1',
    startMs: 0, endMs: 0, contentHash: 'sha256:source-rgb', sourceFile: 'frame.png', provenance: { adapter: 'test' } }];
  const engine = { loadQueryableIndex: () => ({ ok: true, index: { manifest: { indexVersion: 'r1' } } }),
    getEvidence: () => ({ ok: true, evidence }), store: { videoDir: () => videoDir,
      resolveEvidenceFile: (_, path) => resolve(videoDir, path) } };
  return { root, videoDir, engine, evidence, args: { videoKey: 'file:test', evidenceIds: ['EVID_1'],
    userConfirmed: true, idempotencyKey: 'once', mnemosyneClaim: 'A candidate.' } };
}

test('capture uses fixed host Bank and scope; caller cannot supply a target or admin token', () => {
  const { engine, args } = fixture();
  const body = buildCapture(engine, { ...args, bankId: 'injected', verified: true }, { bankId: 'test-bank', scope: 'test' });
  assert.equal(body.bank_id, 'test-bank');
  assert.equal(body.evidence[0].index_content_hash, 'sha256:source-rgb');
  assert.equal(Buffer.from(body.evidence[0].content_base64, 'base64').toString(), 'fixture-bytes');
  assert.equal(body.verified, undefined);
  assert.equal(createMnemosyneBridge(null), null);
  assert.throws(() => createMnemosyneBridge({ baseUrl: 'http://example.org', agentId: 'a', agentToken: 'secret', bankId: 'b', scope: 's' }), /loopback/);
});

test('no unscoped export, stale revision, missing selection or invented evidence', () => {
  const { engine, args } = fixture();
  const target = { bankId: 'test-bank', scope: 'test' };
  assert.throws(() => buildCapture(engine, { ...args, userConfirmed: false }, target), /authorization/);
  assert.throws(() => buildCapture(engine, { ...args, idempotencyKey: null }, target), /idempotency/);
  assert.throws(() => buildCapture(engine, { ...args, evidenceIds: [] }, target), /selection/);
  assert.throws(() => buildCapture(engine, { ...args, expectedIndexVersion: 'r2' }, target), /version_conflict/);
  assert.throws(() => buildCapture(engine, { ...args, evidenceIds: ['EVID_missing'] }, target), /missing/);
});

test('host paths escaping the indexed video are rejected before bytes are read', () => {
  const { engine, args, evidence, root } = fixture();
  writeFileSync(join(root, 'outside.png'), 'outside');
  evidence[0].sourceFile = '../outside.png';
  assert.throws(() => buildCapture(engine, args, { bankId: 'b', scope: 's' }), /path_escape/);
});

test('junction/symlink targets outside index are rejected', () => {
  const { engine, args, evidence, root, videoDir } = fixture();
  mkdirSync(join(root, 'outside'));
  writeFileSync(join(root, 'outside', 'frame.png'), 'outside');
  symlinkSync(join(root, 'outside'), join(videoDir, 'escape'), 'junction');
  evidence[0].sourceFile = 'escape/frame.png';
  assert.throws(() => buildCapture(engine, args, { bankId: 'b', scope: 's' }), /path_escape/);
});

function episodeFixture() {
  const { engine, evidence } = fixture();
  const root = 'sense-now:capture:test';
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  const sha256 = hash('fixture-bytes');
  evidence[0] = { ...evidence[0], ref: 'evidence://capture:test/frame/EVID_1', contentHash: `sha256:${sha256}`,
    provenance: { root_source_id: root, region: { width: 20, height: 20 } } };
  evidence.push({ evidenceId: 'ocr', kind: 'ocr', text: 'Count: 1 item', startMs: 0, endMs: 0,
    ref: 'evidence://capture:test/ocr/ocr', provenance: { root_source_id: root, derived_from: ['EVID_1'],
      source_sha256: [sha256], regions: [{ text: 'Count: 1 item', x: 1, y: 1, width: 10, height: 9 }] } });
  engine.store.loadIndex = () => ({ manifest: { indexVersion: 'r1' }, evidenceIndex: evidence,
    metadata: { capture: { root_source_id: root } }, utterances: [] });
  const args = { episodeId: hash(JSON.stringify([root, 0, 4000])), videoKey: 'capture:test',
    userConfirmed: true, idempotencyKey: 'episode-fixture' };
  return { engine, args };
}

test('episode requires confirmation and sends original frame plus OCR to its configured MCP scope', async () => {
  const { engine, args } = episodeFixture();
  assert.throws(() => buildEpisodeCapture(engine, { ...args, userConfirmed: false }, { bankId: 'b', scope: 's' }), /authorization/);
  const bridge = createMnemosyneBridge({ baseUrl: 'http://127.0.0.1:9', agentId: 'agent', agentToken: 'private-secret',
    bankId: 'b', scope: 's', taskContextId: 'task',
    fetchImpl: async (endpoint, options) => {
      const message = JSON.parse(options.body);
      assert.equal(endpoint.pathname, '/mcp/sensenow');
      assert.equal(options.headers.Authorization, 'Bearer private-secret');
      assert.equal(options.headers['X-Task-Context-Id'], 'task');
      assert.equal(options.redirect, 'error');
      const body = message.params.arguments;
      assert.deepEqual(body.evidence.map(({ kind }) => kind), ['frame', 'ocr']);
      assert.equal(body.bank_id, 'b');
      assert.equal(body.scope, 's');
      assert.equal(body.userConfirmed, true);
      const data = { saved: true, run_id: 'receipt', bank_id: 'b', scope: 's', actor_id: 'agent',
        episode_id: args.episodeId, observation_ids: ['obs'], evidence_ids: ['EVID_1', 'ocr'],
        origin_verified: false, auto_verified: false, knowledge_activated: false };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {
        content: [{ type: 'text', text: JSON.stringify(data) }],
      } }));
    } });
  assert.equal((await bridge.capture(engine, args)).run_id, 'receipt');
});

test('server failure or cancellation never becomes a saved receipt and never leaks credentials', async () => {
  const { engine, args } = episodeFixture();
  for (const status of [403, 409, 503]) {
    const bridge = createMnemosyneBridge({ baseUrl: 'http://127.0.0.1:9', agentId: 'agent', agentToken: 'private-secret', bankId: 'b', scope: 's', taskContextId: 'task',
      fetchImpl: async (_, options) => {
        assert.equal(options.headers.Authorization, 'Bearer private-secret');
        assert.equal(options.redirect, 'error');
        return { ok: false, status };
      } });
    await assert.rejects(bridge.capture(engine, args), (e) => e.message === `mnemosyne_capture_http_${status}` && !e.message.includes('secret'));
  }
  const canceled = createMnemosyneBridge({ baseUrl: 'http://127.0.0.1:9', agentId: 'agent', agentToken: 'private-secret', bankId: 'b', scope: 's', taskContextId: 'task',
    fetchImpl: async () => { throw new Error('private-secret in an untrusted transport error'); } });
  await assert.rejects(canceled.capture(engine, args), (e) => e.message === 'mnemosyne_capture_transport_failed');
});

test('index changing while reading evidence is rejected before any HTTP write', () => {
  const { engine, args } = fixture();
  let calls = 0;
  engine.loadQueryableIndex = () => ({ ok: true, index: { manifest: { indexVersion: ++calls === 1 ? 'r1' : 'r2' } } });
  assert.throws(() => buildCapture(engine, args, { bankId: 'b', scope: 's' }), /changed_during_read/);
});
