import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sha256 } from '../packet-contract.js';

const EXTERNAL_REF_FLAGS = Object.freeze({
  source_kind: 'external_reference',
  origin_verified: false,
  claim_confidence_delta: 0,
});

function normalizeTitle(title) {
  return String(title ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/[《》「」『』【】"'`]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Reusable External Work Profile Card Store.
 * All cards are strictly marked source_kind='external_reference',
 * origin_verified=false, claim_confidence_delta=0.
 */
export class ExternalWorkProfileStore {
  constructor({ storeFile = null, clock = () => new Date().toISOString() } = {}) {
    this.storeFile = storeFile;
    this.clock = clock;
    this.cards = new Map();
    this.aliasIndex = new Map();
    if (storeFile && existsSync(storeFile)) {
      const parsed = JSON.parse(readFileSync(storeFile, 'utf8'));
      for (const card of parsed.cards ?? []) {
        this._indexCard(card);
      }
    }
  }

  _indexCard(card) {
    const clean = {
      ...card,
      ...EXTERNAL_REF_FLAGS,
    };
    this.cards.set(clean.cardId, clean);
    this.aliasIndex.set(normalizeTitle(clean.canonicalTitle), clean.cardId);
    for (const alias of clean.aliases ?? []) {
      const key = normalizeTitle(alias);
      if (key) this.aliasIndex.set(key, clean.cardId);
    }
  }

  _persist() {
    if (!this.storeFile) return;
    mkdirSync(dirname(this.storeFile), { recursive: true });
    writeFileSync(this.storeFile, JSON.stringify({ version: 1, cards: [...this.cards.values()] }, null, 2), 'utf8');
  }

  findByTitle(title) {
    const key = normalizeTitle(title);
    if (!key) return null;
    const id = this.aliasIndex.get(key);
    if (!id) return null;
    const card = this.cards.get(id);
    if (!card) return null;
    const recalled = {
      ...card,
      hitCount: (card.hitCount ?? 0) + 1,
      lastRecalledAt: this.clock(),
      ...EXTERNAL_REF_FLAGS,
    };
    this.cards.set(id, recalled);
    this._persist();
    return recalled;
  }

  upsert({ canonicalTitle, aliases = [], summary = '', themes = [], sourceChannel = 'web_lookup', metadata = {} }) {
    const key = normalizeTitle(canonicalTitle);
    if (!key) throw new Error('invalid_work_title');
    const existingId = this.aliasIndex.get(key);
    const now = this.clock();
    const cardId = existingId ?? `work_${sha256(key).slice(0, 16)}`;
    const prev = existingId ? this.cards.get(existingId) : null;
    const card = {
      cardId,
      canonicalTitle: String(canonicalTitle).trim(),
      aliases: [...new Set([...(prev?.aliases ?? []), ...aliases.map((a) => String(a).trim()).filter(Boolean)])],
      summary: summary || prev?.summary || '',
      themes: [...new Set([...(prev?.themes ?? []), ...themes])],
      sourceChannel: prev?.sourceChannel ?? sourceChannel,
      metadata: { ...(prev?.metadata ?? {}), ...metadata },
      hitCount: prev?.hitCount ?? 0,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      lastRecalledAt: prev?.lastRecalledAt ?? null,
      ...EXTERNAL_REF_FLAGS,
    };
    this._indexCard(card);
    this._persist();
    return card;
  }

  list() {
    return [...this.cards.values()];
  }
}
