import { sha256 } from '../packet-contract.js';
import { CaptureDecisionLedger, DECISION_ACTIONS } from './decision-ledger.js';
import { PartitionManager } from './partition-manager.js';
import { assessKnownClaims, preparePerception, queryPriming } from './cognitive-priming.js';
import { PerceptionPolicyEvolver } from './policy-evolver.js';
import { noiseRule, ruleOnlyFields, termKey } from './policy-rules.js';
import { createDeveloperReporter, createReadTrace, reportSections } from './developer-report.js';
import { createAsrLexiconCorrector } from './asr-lexicon.js';
import { confirmSuggestedTermCorrection, generateSuggestedTermCorrections } from './term-suggester.js';

const flags = { origin_verified: false, claim_confidence_delta: 0 };
const sceneBySignature = new Map([['slide_table', 'slide_talk'], ['code_terminal', 'terminal']]);

export function captureApp(packet) {
  if (packet.source_context.app_or_channel) return packet.source_context.app_or_channel;
  if (packet.source_context.source_kind !== 'video_file') return 'desktop';
  return packet.root_source_id.startsWith('sense-now:bilibili:') ? 'bilibili' : 'file';
}

export function createCaptureEvolution(config, developerMode, { playbookEngine } = {}) {
  if (!config?.databaseFile) return null;
  const ledger = new CaptureDecisionLedger(config);
  let partitions, evolver, reporter;
  try {
    partitions = new PartitionManager(ledger, config);
    evolver = new PerceptionPolicyEvolver(ledger, config);
    reporter = createDeveloperReporter(developerMode);
  }
  catch (error) { ledger.close(); throw error; }

  function dimensions(args, app, priming) {
    const topicHint = typeof args.topicHint === 'string' ? args.topicHint.trim().slice(0, 256) : undefined;
    return { app_or_channel: args.appOrChannel ?? app, scene_key: args.sceneKey ?? sceneBySignature.get(args.contentSignature), topic_key: args.topicKey,
      person_key: args.personKey, topicHint, entityLexicon: priming?.entityLexicon };
  }

  function project(priors, keys, version, touch) {
    const { snapshot, configuredNoise, version: policyVersion } = evolver.effective(version);
    const partition = partitions.resolve({ ...keys, entityLexicon: priors.entityLexicon }, { touch, layers: snapshot.layers });
    const rules = partition.scopes.flatMap((scope) => [...configuredNoise, ...Object.values(snapshot.rules)].filter((rule) => rule.scope === scope));
    const lexicon = [...new Map(rules.filter(({ kind }) => kind === 'lexicon').map((rule) => [rule.key, rule])).values()].slice(0, 40);
    const livePriors = { ...priors, entityLexicon: evolver.admittedPriors(priors.entityLexicon, rules) };
    const prepared = preparePerception(livePriors, partition, config.roiFocusByKeyword);
    const keywords = Object.fromEntries(lexicon.map(({ key, value }) => [key, value]));
    const learned = Object.fromEntries(rules.filter(({ kind }) => kind === 'roi').map(({ key, value }) => [key, value]));
    prepared.roiWeights = { ...prepared.roiWeights, ...learned };
    return { ...prepared, rules, lexicon, keywords, policyVersion,
      initialPrompt: config.enableAsrLexiconPrompt === true
        ? preparePerception({ ...livePriors, entityLexicon: [...Object.values(keywords), ...livePriors.entityLexicon] }, partition).initialPrompt
        : '' };
  }

  async function prime(args, sink, app, signal, trace) {
    signal?.throwIfAborted();
    const keys = dimensions(args, app);
    const priors = await queryPriming(sink, { topicHint: keys.topicHint ?? args.topicKey, keywords: args.priorKeywords, signal });
    signal?.throwIfAborted();
    const context = project(priors, keys, undefined, true);
    if (trace) {
      trace.policyVersion = context.policyVersion;
      trace.priors = context;
      if (reporter?.shadowPolicyVersion) {
        try {
          trace.shadowContext = project(priors, keys, reporter.shadowPolicyVersion, false);
          trace.shadow = { version: reporter.shadowPolicyVersion, raw: 0, dropped: 0, admitted: 0,
            initialPromptChanged: context.initialPrompt !== trace.shadowContext.initialPrompt,
            roiChanged: JSON.stringify(context.roiWeights) !== JSON.stringify(trace.shadowContext.roiWeights) };
        } catch (error) {
          if (error.message !== 'unknown_policy_version') throw error;
          trace.shadow = { version: reporter.shadowPolicyVersion, status: 'unknown_policy_version' };
        }
      }
    }
    return context;
  }

  function decisionInput(packet, args, sink, priming, action) {
    const decided = packet.user_decision;
    const dims = dimensions(args, captureApp(packet), priming);
    const id = args.decisionId ?? sha256(JSON.stringify([sink.sinkType, packet.packet_id, action]));
    const existing = ledger.db.prepare('SELECT policy_version FROM capture_decisions WHERE decision_id = ?').get(id);
    return {
      ...dims,
      decision_id: id,
      packet_id: packet.packet_id, root_source_id: packet.root_source_id,
      user_action: action, reason_tag: decided.reason_tag, corrections: decided.corrections,
      created_at: decided.decided_at, content_signature: args.contentSignature
        ?? [...new Set(packet.modalities.map(({ modality }) => modality))].sort().join('+'),
      roi_bucket: args.roiBucket, policy_version: existing?.policy_version ?? priming.policyVersion,
    };
  }

  function assess(packet, sink, priming) {
    const review = assessKnownClaims(packet, priming.knownClaimSummaries);
    if (review) ledger.recordAssessment(packet.packet_id, sink.sinkType, review);
    return review;
  }

  function withDecision(packet, args, action) {
    if (!DECISION_ACTIONS.includes(action)) throw new Error('invalid_user_action');
    return { ...packet, user_decision: { action, reason_tag: args.reasonTag ?? null,
      corrections: args.corrections ?? [], decided_at: args.decidedAt ?? null } };
  }

  function evaluation(context, args, trace) {
    const counter = new Map();
    const shadowCounter = new Map();
    const pending = [];
    function filterFrame(frame) {
      const signature = config.classifyFrame?.({ videoKey: frame.videoKey, timestampMs: frame.timestampMs,
        reason: frame.reason, sourceKind: frame.sourceKind }) ?? args.contentSignature;
      function select(rules, counters) {
        const rule = noiseRule(rules, signature);
        if (!rule) return undefined;
        const count = counters.get(rule.id) ?? 0;
        counters.set(rule.id, count + 1);
        const keep = Math.min(99, Math.max(1, Math.round(rule.value * 100)));
        return (count * keep) % 100 < keep ? undefined : rule;
      }
      const rule = select(context.rules, counter);
      trace.raw += 1;
      if (rule) {
        trace.dropped.POLICY_NOISE = (trace.dropped.POLICY_NOISE ?? 0) + 1;
        hit(trace, rule.id);
        const item = { rule, version: context.policyVersion, rootSourceId: `sense-now:${frame.videoKey}`, signature,
          locator: { videoKey: frame.videoKey, timestampMs: frame.timestampMs }, png: frame.png };
        pending.push(item);
        if (pending.length > 64) pending[pending.length - 65].png = null;
        if (pending.length > 256) pending.shift();
      } else trace.admitted += 1;
      if (trace.shadowContext) {
        const shadowDrop = select(trace.shadowContext.rules, shadowCounter);
        trace.shadow.raw += 1;
        trace.shadow[shadowDrop ? 'dropped' : 'admitted'] += 1;
      }
      return Boolean(rule);
    }
    function commit() {
      for (const item of pending) trace.quarantine.push(evolver.quarantine(item));
      pending.length = 0;
    }
    return { filterFrame, commit };
  }

  function hit(trace, id) {
    trace.ruleHits.set(id, (trace.ruleHits.get(id) ?? 0) + 1);
  }

  function observeText(context, text, trace) {
    if (!text) return [];
    const normalized = termKey(text);
    for (const rule of context.lexicon) {
      const corrections = rule.aliases?.filter((alias) => normalized.includes(termKey(alias))).length ?? 0;
      if (corrections || normalized.includes(rule.key)) {
        hit(trace, rule.id);
        trace.lexicalHits += 1;
        trace.correctionMatches += corrections;
      }
    }
    return ruleOnlyFields(text, context.keywords);
  }

  function asrPostprocessor(context, trace) {
    const correct = createAsrLexiconCorrector(context.lexicon);
    return (row) => {
      const result = correct(row);
      for (const change of result === row ? [] : result.lexiconCorrections) {
        if (trace) {
          hit(trace, change.ruleId);
          trace.appliedCorrections += 1;
          const key = change.ruleId;
          trace.correctionsByRule.set(key, (trace.correctionsByRule.get(key) ?? 0) + 1);
        }
      }
      return result;
    };
  }

  function targetFor(sink) {
    return sink?.sinkType === 'mnemosyne-native' ? sha256(JSON.stringify([sink.url.origin, sink.agentId, sink.bankId, sink.scope])) : null;
  }

  async function cleanupTainted(sink, options) {
    const result = await evolver.cleanupTaintedRules(sink, options);
    if (playbookEngine) {
      const roots = ledger.db.prepare('SELECT root_source_id FROM policy_revoked_sources').all();
      playbookEngine.cleanupTaintedPlaybooks(roots.map(({ root_source_id }) => root_source_id));
    }
    return result;
  }

  async function operate(action, args, sink, signal) {
    const target = targetFor(sink);
    let result;
    if (action === 'evolve_policy') {
      if (target) await cleanupTainted(sink, { signal, target });
      const prior = await queryPriming(sink, { topicHint: args.topicHint, signal });
      result = evolver.evolvePolicy(args.policyVersion, { priorTerms: evolver.admittedPriors(prior.entityLexicon,
        Object.values(evolver.effective().snapshot.rules)), target });
    } else if (action === 'approve_proposal') {
      result = evolver.approveProposal(args.proposalId, args.userConfirmed, { target });
    } else if (action === 'cleanup_tainted_rules') {
      result = await cleanupTainted(sink, { signal, target });
    } else if (action === 'evolution_status') {
      const active = evolver.effective(args.policyVersion);
      return { version: active.version, policy: active.snapshot, sha256: sha256(active.bytes), events: evolver.events({ version: active.version }) };
    } else if (action === 'quarantine_list') {
      return { items: evolver.quarantineItems() };
    } else if (action === 'quarantine_rescue') {
      result = evolver.rescueQuarantine(args.quarantineItemId, args.userConfirmed, { target });
    } else {
      if (args.userConfirmed !== true) throw new Error('policy_mutation_requires_explicit_confirmation');
      result = action === 'revert_rule' ? evolver.revertRule(args.ruleId, { target }) : evolver.rollbackPolicy(args.policyVersion, { target });
    }
    const sync = await evolver.syncPending(sink, target, { signal });
    if (result.event && sync.synced) {
      result.event.mnemosyne_episode_id = ledger.db.prepare('SELECT mnemosyne_episode_id FROM evolution_events WHERE event_id = ?')
        .get(result.event.event_id).mnemosyne_episode_id;
    }
    return { ...result, sync };
  }

  return {
    prime, assess, withDecision, flags, evaluation, observeText, asrPostprocessor, operate,
    resolveTier0File: (path) => evolver.resolveTier0File(path),
    beginRead: (action) => createReadTrace(action, ledger.clock()),
    async finishRead(trace, result) {
      if (trace.policyVersion) evolver.markRuleHits([...trace.ruleHits.keys()], trace.policyVersion);
      if (!reporter) return null;
      const events = trace.policyVersion ? evolver.events({ version: trace.policyVersion, limit: 5 }) : [];
      return reporter.write(reportSections(trace, result, events, ledger.clock()));
    },
    validateDecision: (...args) => {
      const input = decisionInput(...args);
      ledger.prepareDecision({ ...input, ...partitions.normalize(input) });
    },
    record: (...args) => partitions.recordDecision(decisionInput(...args)),
    suggestTermCorrections: ({ utterances, visualTexts, priorLexicon, windowMs, maxSuggestions } = {}) => {
      const active = evolver.effective();
      const existingRules = Object.values(active.snapshot.rules).filter((r) => r.kind === 'lexicon');
      return generateSuggestedTermCorrections({
        utterances, visualTexts, priorLexicon, existingRules, windowMs, maxSuggestions,
      });
    },
    confirmTermCorrection: ({ suggestion, userConfirmed, decisionMeta = {} } = {}) => {
      const active = evolver.effective();
      return confirmSuggestedTermCorrection({
        ledger,
        partitions,
        suggestion,
        userConfirmed,
        decisionMeta: { policyVersion: active.version, ...decisionMeta },
      });
    },
    close: () => ledger.close(),
    isRevoked: (rootSourceId) => evolver.isRevoked(rootSourceId),
    refreshUtilityHits: (sink, packetIds, signal) => ledger.refreshUtilityHits(sink, packetIds, { signal }),
  };
}

export function summarizePriming(context) {
  return {
    status: context.status, entityLexicon: context.entityLexicon, activeTaskKeywords: context.activeTaskKeywords,
    knownClaimCount: context.knownClaimSummaries.length, partitionScopes: context.partitionScopes,
  };
}
