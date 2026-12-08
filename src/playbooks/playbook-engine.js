import { sha256 } from '../packet-contract.js';
import { PLAYBOOK_AUDIO_POLICY_SCHEMA, resolvePlaybookAudioPolicy } from './audio-policy.js';
import { SEED_PLAYBOOKS } from './seed-playbooks.js';

const BASE_FLAGS = Object.freeze({ origin_verified: false, claim_confidence_delta: 0 });
const DOMAINS = new Set(['WCD', 'PCD']);

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function playbookView(spec) {
  return { ...clone(spec), ...resolvePlaybookAudioPolicy(spec) };
}

function canonicalBytes(spec) {
  const sortKeys = (val) => {
    if (Array.isArray(val)) return val.map(sortKeys);
    if (val && typeof val === 'object') {
      return Object.fromEntries(Object.keys(val).sort().map((k) => [k, sortKeys(val[k])]));
    }
    return val;
  };
  return JSON.stringify(sortKeys(spec));
}

/**
 * Declarative Playbook IR Engine with:
 * - 4 built-in seed playbooks
 * - Pre-watch feature selector (BPM, cut rate, speech/subtitle density, preference)
 * - Cost/token budget ledger
 * - Versioned evolution, single-rule Tombstone revert, cascading taint cleanup, atomic rollback
 * - WCD/PCD domain tagging & CR-20 5-axis restrained expression output
 */
export class PlaybookEngine {
  constructor({ seedPlaybooks = SEED_PLAYBOOKS, clock = () => new Date().toISOString() } = {}) {
    this.clock = clock;
    this.active = new Map();
    this.history = new Map();
    this.tombstones = new Map(); // playbookId -> Set(ruleId)
    this.events = [];
    this.costLedger = [];

    for (const seed of seedPlaybooks) {
      resolvePlaybookAudioPolicy(seed);
      const spec = clone(seed);
      this.active.set(spec.id, spec);
      this.history.set(spec.id, new Map([[spec.version, clone(spec)]]));
      this.tombstones.set(spec.id, new Set());
    }
  }

  getPlaybook(playbookId, version = null) {
    return playbookView(this.#snapshot(playbookId, version));
  }

  #snapshot(playbookId, version) {
    const hist = this.history.get(playbookId);
    if (!hist) throw new Error('unknown_playbook');
    if (version) {
      const found = hist.get(version);
      if (!found) throw new Error('unknown_playbook_version');
      return found;
    }
    return this.active.get(playbookId);
  }

  snapshotHash(playbookId, version = null) {
    // Resolve defaults in views only so snapshots created before this extension retain their hashes.
    return sha256(canonicalBytes(this.#snapshot(playbookId, version)));
  }

  listPlaybooks() {
    return [...this.active.values()].map(playbookView);
  }

  /**
   * Select the most suitable Playbook IR from pre-watch audiovisual features and history preferences.
   */
  selectPlaybook(features = {}, options = {}) {
    const {
      bpm = 0,
      cutsPerMin = 0,
      speechDensity = 0,
      subtitleDensity = 0,
      hasProductUiText = false,
      hasSwellsOrFades = false,
      sceneHint = null,
      preferredPlaybookId = null,
    } = features;

    let selectedId = 'tech_informational_v1';
    let selectionReason = 'default_tech_informational';

    if (preferredPlaybookId && this.active.has(preferredPlaybookId)) {
      selectedId = preferredPlaybookId;
      selectionReason = 'history_preference';
    } else if (sceneHint && [...this.active.values()].some((p) => p.sceneKey === sceneHint)) {
      selectedId = [...this.active.values()].find((p) => p.sceneKey === sceneHint).id;
      selectionReason = `scene_hint:${sceneHint}`;
    } else if (speechDensity >= 0.45 || subtitleDensity >= 0.5) {
      selectedId = 'tech_informational_v1';
      selectionReason = 'high_speech_or_subtitle_density';
    } else if (hasProductUiText && cutsPerMin >= 8) {
      selectedId = 'product_teaser_v1';
      selectionReason = 'product_ui_and_teaser_pacing';
    } else if (bpm >= 120 && cutsPerMin >= 20) {
      selectedId = 'anime_amv_action_v1';
      selectionReason = 'high_bpm_and_rapid_cuts';
    } else if (hasSwellsOrFades || (cutsPerMin >= 5 && speechDensity < 0.35)) {
      selectedId = 'anime_amv_lyrical_v1';
      selectionReason = 'lyrical_swells_and_low_speech';
    }

    const spec = this.getPlaybook(selectedId);
    if (options.mountArtDirectionLens === true && !spec.lenses.includes('art_direction_lens')) {
      spec.lenses.push('art_direction_lens');
    }
    if (options.domainOverride && DOMAINS.has(options.domainOverride)) {
      spec.domain = options.domainOverride;
    }

    return {
      playbook: spec,
      selectionReason,
      domain: spec.domain,
      expressionHints: spec.expressionHints,
      ...BASE_FLAGS,
    };
  }

  recordCostLedger(runId, metrics = {}) {
    const entry = {
      runId,
      playbookId: metrics.playbookId ?? 'unknown',
      version: metrics.version ?? 'v1',
      vlmCalls: metrics.vlmCalls ?? 0,
      visualTokens: metrics.visualTokens ?? 0,
      commentTokens: metrics.commentTokens ?? 0,
      webLookups: metrics.webLookups ?? 0,
      elapsedMs: metrics.elapsedMs ?? 0,
      recordedAt: this.clock(),
      ...BASE_FLAGS,
    };
    this.costLedger.push(entry);
    return entry;
  }

  getCostLedger() {
    return this.costLedger.map((e) => clone(e));
  }

  /**
   * Controlled Playbook evolution: creates next version v(N+1), enforces Tombstones,
   * and records causal provenance (triggerDecisionIds + sourceRootIds).
   */
  evolvePlaybook(playbookId, patch = {}, { triggerDecisionIds = [], sourceRootIds = [], reason = 'evolve' } = {}) {
    const current = this.active.get(playbookId);
    if (!current) throw new Error('unknown_playbook');
    const hist = this.history.get(playbookId);
    const tombstones = this.tombstones.get(playbookId);

    const nextNum = hist.size + 1;
    const nextVersion = `v${nextNum}`;
    const next = clone(current);
    next.version = nextVersion;

    for (const field of Object.keys(PLAYBOOK_AUDIO_POLICY_SCHEMA)) {
      if (Object.hasOwn(patch, field) && patch[field] !== undefined) next[field] = patch[field];
    }
    resolvePlaybookAudioPolicy(next);

    if (patch.vlmPolicy && typeof patch.vlmPolicy === 'object') {
      const mergedVlm = { ...next.vlmPolicy, ...patch.vlmPolicy };
      mergedVlm.maxCalls = Math.min(2, Math.max(1, mergedVlm.maxCalls ?? 2));
      next.vlmPolicy = mergedVlm;
    }
    if (Array.isArray(patch.lenses)) {
      next.lenses = [...new Set(patch.lenses)];
    }
    if (patch.enrichmentMode) {
      next.enrichmentMode = patch.enrichmentMode;
    }
    if (patch.rules && typeof patch.rules === 'object') {
      for (const [ruleId, ruleVal] of Object.entries(patch.rules)) {
        if (tombstones.has(ruleId)) continue; // Tombstone prevents resurrection
        next.rules[ruleId] = {
          ...(typeof ruleVal === 'object' ? ruleVal : { value: ruleVal }),
          ruleId,
          triggerDecisionIds: [...new Set(triggerDecisionIds)],
          sourceRootIds: [...new Set(sourceRootIds)],
          ...BASE_FLAGS,
        };
      }
    }

    hist.set(nextVersion, clone(next));
    this.active.set(playbookId, next);
    const event = {
      eventId: `pbe_${sha256(JSON.stringify([playbookId, nextVersion, this.events.length])).slice(0, 16)}`,
      playbookId,
      fromVersion: current.version,
      toVersion: nextVersion,
      eventType: 'EVOLVE',
      triggerDecisionIds: [...new Set(triggerDecisionIds)],
      sourceRootIds: [...new Set(sourceRootIds)],
      reason,
      createdAt: this.clock(),
      ...BASE_FLAGS,
    };
    this.events.push(event);
    return { playbook: playbookView(next), event, sha256: this.snapshotHash(playbookId), ...BASE_FLAGS };
  }

  /**
   * Single-rule Tombstone revert (prevents re-introduction on subsequent evolutions).
   */
  revertPlaybookRule(playbookId, ruleId, { userConfirmed, reason = 'manual_revert' } = {}) {
    if (userConfirmed !== true) throw new Error('playbook_mutation_requires_confirmation');
    const current = this.active.get(playbookId);
    if (!current) throw new Error('unknown_playbook');
    const hist = this.history.get(playbookId);
    const tombstones = this.tombstones.get(playbookId);
    tombstones.add(ruleId);

    const nextVersion = `v${hist.size + 1}`;
    const next = clone(current);
    next.version = nextVersion;
    const existed = Object.hasOwn(next.rules, ruleId);
    delete next.rules[ruleId];

    hist.set(nextVersion, clone(next));
    this.active.set(playbookId, next);
    const event = {
      eventId: `pbe_${sha256(JSON.stringify([playbookId, nextVersion, ruleId])).slice(0, 16)}`,
      playbookId,
      fromVersion: current.version,
      toVersion: nextVersion,
      eventType: 'RULE_REVERT',
      revertedRuleIds: [ruleId],
      existed,
      reason,
      createdAt: this.clock(),
      ...BASE_FLAGS,
    };
    this.events.push(event);
    return { playbook: playbookView(next), event, reverted: existed, ...BASE_FLAGS };
  }

  /**
   * Cascading taint cleanup when Mnemosyne revokes one or more root_source_id values.
   */
  cleanupTaintedPlaybooks(revokedRootSourceIds = []) {
    const revokedSet = new Set(revokedRootSourceIds);
    const cleaned = [];
    for (const [playbookId, current] of this.active.entries()) {
      const taintedRuleIds = [];
      for (const [ruleId, rule] of Object.entries(current.rules ?? {})) {
        const roots = rule.sourceRootIds ?? [];
        if (roots.length > 0 && roots.every((r) => revokedSet.has(r))) {
          taintedRuleIds.push(ruleId);
        }
      }
      if (!taintedRuleIds.length) continue;
      const hist = this.history.get(playbookId);
      const tombstones = this.tombstones.get(playbookId);
      const nextVersion = `v${hist.size + 1}`;
      const next = clone(current);
      next.version = nextVersion;
      for (const rid of taintedRuleIds) {
        delete next.rules[rid];
        tombstones.add(rid);
      }
      hist.set(nextVersion, clone(next));
      this.active.set(playbookId, next);
      const event = {
        eventId: `pbe_${sha256(JSON.stringify([playbookId, nextVersion, 'TAINT_CLEANUP'])).slice(0, 16)}`,
        playbookId,
        fromVersion: current.version,
        toVersion: nextVersion,
        eventType: 'TAINT_CLEANUP',
        revertedRuleIds: taintedRuleIds,
        revokedRootSourceIds: [...revokedSet],
        createdAt: this.clock(),
        ...BASE_FLAGS,
      };
      this.events.push(event);
      cleaned.push({ playbookId, taintedRuleIds, toVersion: nextVersion, event });
    }
    return { cleaned, totalCleanedRules: cleaned.reduce((s, c) => s + c.taintedRuleIds.length, 0), ...BASE_FLAGS };
  }

  /**
   * Atomic rollback to any historical version (100% byte-identical restoration).
   */
  rollbackPlaybook(playbookId, targetVersion, { userConfirmed, reason = 'rollback' } = {}) {
    if (userConfirmed !== true) throw new Error('playbook_mutation_requires_confirmation');
    const hist = this.history.get(playbookId);
    if (!hist) throw new Error('unknown_playbook');
    const target = hist.get(targetVersion);
    if (!target) throw new Error('unknown_playbook_version');

    const prevVersion = this.active.get(playbookId).version;
    const restored = clone(target);
    this.active.set(playbookId, restored);
    const event = {
      eventId: `pbe_${sha256(JSON.stringify([playbookId, prevVersion, targetVersion, this.events.length])).slice(0, 16)}`,
      playbookId,
      fromVersion: prevVersion,
      toVersion: targetVersion,
      eventType: 'VERSION_ROLLBACK',
      reason,
      createdAt: this.clock(),
      ...BASE_FLAGS,
    };
    this.events.push(event);
    return {
      playbook: playbookView(restored),
      event,
      sha256: this.snapshotHash(playbookId),
      ...BASE_FLAGS,
    };
  }

  /**
   * Format output with explicit WCD/PCD domain tag & CR-20 5-axis restrained expression hints.
   */
  formatPlaybookOutput({ playbook, briefHighlights = [], fullBreakdown = '', userAskedForDetail = false } = {}) {
    const domain = DOMAINS.has(playbook?.domain) ? playbook.domain : 'PCD';
    const conciseDefault = domain === 'PCD' && userAskedForDetail !== true;
    const renderedText = conciseDefault
      ? briefHighlights.slice(0, 3).join(' ')
      : (fullBreakdown || briefHighlights.join('\n'));
    return {
      playbookId: playbook?.id ?? 'unknown',
      playbookVersion: playbook?.version ?? 'v1',
      domain,
      restrainedMode: conciseDefault,
      expressionHints: playbook?.expressionHints ?? {},
      renderedText,
      ...BASE_FLAGS,
    };
  }
}
