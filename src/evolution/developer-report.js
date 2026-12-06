import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const TITLES = {
  overview: '读取与先验概览',
  funnel: '筛选与录取漏斗',
  submission: '记忆提交回执',
  evolution: '进化明细',
  attribution: '进化归因统计',
};

export function createDeveloperReporter(config) {
  if (config?.enabled !== true) return null;
  const { outputDir, outputFormat = 'both', shadowPolicyVersion } = config;
  if (typeof outputDir !== 'string' || !isAbsolute(outputDir) || !['markdown', 'json', 'both'].includes(outputFormat)) {
    throw new Error('explicit_developer_report_destination_required');
  }
  return {
    shadowPolicyVersion,
    async write(sections) {
      const runId = `sensenow-read-${randomUUID()}`;
      const report = { schema: 'sensenow.developer-report.v1', runId, ...sections };
      await mkdir(outputDir, { recursive: true });
      const outputs = {};
      const formats = outputFormat === 'both' ? ['markdown', 'json'] : [outputFormat];
      for (const format of formats) {
        const path = join(outputDir, `${runId}.${format === 'markdown' ? 'md' : 'json'}`);
        const markdown = () => [`# SenseNow · ${runId}`, ...Object.entries(TITLES).map(([key, title]) =>
          `## ${title}\n\n${Object.entries(sections[key]).map(([k, v]) =>
            `- **${k}** — ${JSON.stringify(v).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('`', '\\u0060')}`).join('\n')}`)].join('\n\n');
        await writeFile(path + '.tmp', (format === 'json' ? JSON.stringify(report, null, 2) : markdown()) + '\n',
          { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        await rename(path + '.tmp', path);
        outputs[format] = path;
      }
      return { runId, ...outputs };
    },
  };
}

export function createReadTrace(action, startedAt) {
  return { action, startedAt, raw: 0, admitted: 0, dropped: {}, quarantine: [], ruleHits: new Map(),
    lexicalHits: 0, correctionMatches: 0, appliedCorrections: 0, correctionsByRule: new Map(), hitVersions: new Map(), shadow: null };
}

export function reportSections(trace, result, events, completedAt) {
  const meta = result?.meta ?? {};
  const ruleView = (row) => ({ id: row.id, kind: row.kind, scope: row.scope, value: row.kind === 'whitelist' ? row.value.status : row.value,
    ...(row.status ? { status: row.status } : {}) });
  const applied = events.map(({ event_id, event_type, policy_version, mnemosyne_episode_id, patch_diff }) => {
    const diff = { added: (patch_diff.added ?? []).map(ruleView), removed: (patch_diff.removed ?? []).map(ruleView),
      updated: (patch_diff.updated ?? []).map(({ before, after }) => ({ before: ruleView(before), after: ruleView(after) })),
      ...(patch_diff.before && patch_diff.after ? { approval: { before: ruleView(patch_diff.before), after: ruleView(patch_diff.after) } } : {}),
      ...(patch_diff.restored_sha256 ? { rollback: { from: patch_diff.from, to: patch_diff.to, sha256: patch_diff.restored_sha256 } } : {}) };
    return { eventId: event_id, type: event_type, version: policy_version, policyEpisodeId: mnemosyne_episode_id ?? null, diff };
  });
  return {
    overview: { action: trace.action, startedAt: trace.startedAt, completedAt, success: meta.ok !== false && !trace.failed,
      policyVersion: trace.policyVersion ?? null, partitionScopes: trace.priors?.partitionScopes ?? [],
      priorStatus: trace.priors?.status ?? 'not_requested', entityCount: trace.priors?.entityLexicon.length ?? 0,
      taskKeywordCount: trace.priors?.activeTaskKeywords.length ?? 0, knownClaimCount: trace.priors?.knownClaimSummaries.length ?? 0 },
    funnel: { raw: trace.raw, dropped: trace.dropped, admitted: trace.admitted, quarantined: trace.quarantine.length,
      topRejected: trace.quarantine.slice(0, 5).map(({ itemId, ruleId }) => ({ itemId, ruleId })) },
    submission: { sinkType: meta.sinkType ?? null, saved: meta.saved === true, coreRunId: meta.run_id ?? null,
      remoteIds: meta.remoteIds ?? [], recognitionReview: meta.review?.code ?? null,
      originVerified: meta.origin_verified ?? false, claimConfidenceDelta: meta.claim_confidence_delta ?? 0,
      sameSourceRoot: meta.root_source_id ?? null, tier0ReadAuthorized: trace.tier0ReadAuthorized === true },
    evolution: { decisionIds: meta.decision ? [meta.decision.decision_id] : [], events: applied },
    attribution: { byRule: [...trace.ruleHits].map(([ruleId, hits]) => ({ ruleId, hits })),
      redundantWithKnown: trace.dropped.REDUNDANT_WITH_KNOWN ?? 0, lexicalHits: trace.lexicalHits, correctionMatches: trace.correctionMatches,
      appliedAsrCorrections: trace.appliedCorrections, asrCorrectionsByRule: Object.fromEntries(trace.correctionsByRule),
      ...(trace.shadow ? { shadowDryRun: { ...trace.shadow, activeRaw: trace.raw, activeAdmitted: trace.admitted } } : {}) },
  };
}
