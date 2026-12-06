import { createHash } from 'node:crypto';

const WINDOW_MS = 4000;

function anchor(row) {
  return { evidenceId: row.evidenceId, ref: row.ref, contentHash: row.contentHash,
    startMs: row.startMs, endMs: row.endMs };
}

export function frameBox(region, frameRegion) {
  const { x, y, width, height } = region;
  if (![x, y, width, height, frameRegion?.width, frameRegion?.height].every(Number.isFinite)) return null;
  const box = [Math.max(0, Math.floor(x)), Math.max(0, Math.floor(y)),
    Math.min(frameRegion.width, Math.ceil(x + width)), Math.min(frameRegion.height, Math.ceil(y + height))];
  return box[2] > box[0] && box[3] > box[1] ? box : null;
}

function screenParts(reading, frame) {
  const source = anchor(frame);
  if (reading.kind === 'uia') {
    return (reading.provenance.controls ?? []).flatMap(({ start, end, controlPath }) => {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > reading.text.length) return [];
      return [{ text: reading.text.slice(start, end), start, end, controlPath, source }];
    });
  }
  let start = 0;
  return (reading.provenance.regions ?? []).map((region) => {
    const end = start + region.text.length;
    const part = { text: region.text, start, end, source, bbox: frameBox(region, frame.provenance.region) };
    start = end + 1;
    return part;
  }).filter((part) => part.bbox && reading.text.slice(part.start, part.end) === part.text);
}

function numericField(text) {
  const match = /^([\p{L}][\p{L}\p{N}_ -]{0,39})\s*[:=]\s*(-?\d+(?:\.\d+)?)(?:\s*([\p{L}%°]+))?$/u.exec(text.normalize('NFKC').trim());
  if (!match) return null;
  const value = Number(match[2]);
  // Avoid precision changes for long identifiers and large counters.
  if (!Number.isFinite(value) || match[2].replace(/[^0-9]/g, '').length > 15) return null;
  return { field: match[1].toLowerCase().trim().replace(/\s+/g, ' '), value, unit: (match[3] || '').toLowerCase() };
}

function findConflicts(episode) {
  const audio = episode.audio.map((item) => ({ item, field: numericField(item.text) })).filter(({ field }) => field);
  const conflicts = new Map();
  for (const screen of episode.screen) {
    for (const part of screen.parts) {
      const visible = numericField(part.text);
      if (!visible) continue;
      for (const { item, field } of audio) {
        if (field.field !== visible.field || field.unit !== visible.unit || field.value === visible.value) continue;
        const key = JSON.stringify([screen.evidenceId, part.start, item.evidenceId, item.startMs]);
        conflicts.set(key, { type: 'cross_modal_numeric_disagreement', status: 'NeedsReview', verified: false,
          field: visible.field, unit: visible.unit,
          screen: { ...part, evidenceId: screen.evidenceId, value: visible.value },
          audio: { ...item, value: field.value } });
      }
    }
  }
  return [...conflicts.values()];
}

/** Rebuild a local episode projection from source-bound observations. */
export function buildMultimodalEpisodes(rootSourceId, evidence, utterances) {
  const rows = new Map(evidence.filter((row) => row.provenance?.root_source_id === rootSourceId)
    .map((row) => [row.evidenceId, row]));
  const groups = new Map();
  function windowAt(ms) {
    const startMs = Math.floor(ms / WINDOW_MS) * WINDOW_MS;
    if (!groups.has(startMs)) {
      const id = createHash('sha256').update(JSON.stringify([rootSourceId, startMs, WINDOW_MS])).digest('hex');
      groups.set(startMs, { kind: 'MultimodalEpisode', schemaVersion: 1, episodeId: id, root_source_id: rootSourceId,
        status: 'observed', startMs, endMs: startMs + WINDOW_MS, frames: [], screen: [], audio: [] });
    }
    return groups.get(startMs);
  }
  for (const row of rows.values()) {
    if (row.kind === 'frame') windowAt(row.startMs).frames.push(anchor(row));
    if (row.kind !== 'ocr' && row.kind !== 'uia') continue;
    const p = row.provenance;
    const frame = rows.get(p.paired_frame_id ?? p.derived_from?.[0]);
    const hash = p.paired_frame_sha256 ?? p.source_sha256?.[0];
    if (frame?.kind !== 'frame' || frame.startMs !== row.startMs || frame.contentHash !== `sha256:${hash}`) continue;
    const parts = screenParts(row, frame);
    if (parts.length) windowAt(row.startMs).screen.push({ ...anchor(row), kind: row.kind, parts });
  }
  for (const utterance of utterances) {
    const row = rows.get(utterance.evidenceId);
    const wav = rows.get(row?.provenance?.derived_from?.[0]);
    const { startMs, endMs, text } = utterance;
    if (row?.kind !== 'asr' || wav?.kind !== 'audio' || wav.contentHash !== `sha256:${row.provenance.source_sha256?.[0]}`
      || !Number.isFinite(wav.provenance.wallStart) || !Number.isInteger(startMs) || !Number.isInteger(endMs)
      || startMs < Math.max(row.startMs, wav.startMs) || endMs > Math.min(row.endMs, wav.endMs) || endMs <= startMs) continue;
    const source = anchor(wav);
    const range = { startMs: startMs - wav.startMs, endMs: endMs - wav.startMs };
    windowAt(startMs).audio.push({ ...anchor(row), startMs, endMs, text: utterance.rawText ?? text,
      channel: wav.provenance.channel, source, wavRange: range,
      words: (utterance.words ?? []).map((word) => ({ text: word.text, startMs: word.startMs - wav.startMs,
        endMs: word.endMs - wav.startMs })).filter((word) => word.startMs >= range.startMs && word.endMs <= range.endMs
          && word.endMs > word.startMs) });
  }
  return [...groups.values()].sort((a, b) => a.startMs - b.startMs)
    .map((episode) => ({ ...episode, conflicts: findConflicts(episode) }));
}
