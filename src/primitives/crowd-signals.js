const CROWD_FLAGS = Object.freeze({
  source_kind: 'crowd_signal',
  origin_verified: false,
  claim_confidence_delta: 0,
});

const MOOD_PATTERNS = [
  ['hype', /(?:高能|核能|燃起来|太燃|帅炸|封神|起飞|鸡皮疙瘩|神转场|踩点|牛逼|绝了|太强)/u],
  ['moved', /(?:泪目|破防|哭了|好虐|意难平|刀死|心疼|温柔|治愈|感动|眼泪)/u],
  ['funny', /(?:233+|哈哈+|笑死|草|离谱|绷不住|什么鬼|好活|生草)/iu],
  ['shock', /(?:卧槽|我去|惊了|竟然|没想到|反转|震撼|wc)/iu],
  ['critique', /(?:拉胯|一般|尴尬|违和|抄袭|水军|营销|恰饭|不对吧|假的)/u],
];

const INFO_SIGNAL_RE = /(?:出处|原曲|bgm|配乐|歌名|番名|作品|出自|来自|这是|导演|画师|声优|cv|《[^》]{1,40}》|\b\d{1,2}:\d{2}\b)/iu;
const CONTROVERSY_RE = /(?:听说|好像|估计|瞎猜|胡说|假的|不是吧|我觉得|肯定不是|造谣|乱说|其实不是)/u;

function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/[\s!！?？。.,，~～·…]+/g, ' ')
    .toLowerCase();
}

function classifyMood(text) {
  for (const [mood, re] of MOOD_PATTERNS) {
    if (re.test(text)) return mood;
  }
  if (INFO_SIGNAL_RE.test(text)) return 'info';
  return 'neutral';
}

export function estimateTokens(text) {
  if (typeof text !== 'string' || !text.trim()) return 0;
  // Conservative estimator: each CJK char = 1 token; each ASCII word/number/symbol run = 1 token
  const cjk = (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? []).length;
  const nonCjk = text
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return cjk + nonCjk;
}

function truncateToTokens(text, maxTokens) {
  if (estimateTokens(text) <= maxTokens) return { text, truncated: false, estimatedTokens: estimateTokens(text) };
  const units = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|\s+/gu) ?? [];
  let out = '';
  let tokens = 0;
  for (const unit of units) {
    const isSpace = /^\s+$/.test(unit);
    if (!isSpace && tokens + 1 > maxTokens) break;
    out += unit;
    if (!isSpace) tokens += 1;
  }
  const clean = out.trimEnd();
  return { text: clean, truncated: true, estimatedTokens: estimateTokens(clean) };
}

/**
 * danmaku_analyzer:
 * Zero-LLM local aggregation of full danmaku stream:
 * - spam/flood suppression
 * - 1-second density curve & highlight peaks
 * - mood distribution
 * - 3-tier credibility stratification: crowd_consensus / crowd_mood / crowd_unverified
 */
export function analyzeDanmaku(danmakuList, options = {}) {
  const minConsensusUsers = options.minConsensusUsers ?? 3;
  const maxPerUserSameText = options.maxPerUserSameText ?? 1;
  const maxPerUserBurst = options.maxPerUserBurst ?? 4;
  const burstWindowMs = options.burstWindowMs ?? 5000;
  const peakZThreshold = options.peakZThreshold ?? 1.5;

  const sorted = [...(danmakuList ?? [])]
    .filter((d) => typeof d?.text === 'string' && d.text.trim() && Number.isFinite(d.timeMs) && d.timeMs >= 0)
    .sort((a, b) => a.timeMs - b.timeMs);

  const userTextSeen = new Map();
  const userRecentTimes = new Map();
  const accepted = [];
  let spamFilteredCount = 0;

  for (const item of sorted) {
    const norm = normalizeText(item.text);
    const uid = String(item.userId ?? item.userHash ?? `anon_${item.timeMs}`);
    const userTextKey = `${uid}::${norm}`;
    const prevSame = userTextSeen.get(userTextKey) ?? 0;

    // Suppress repeated identical text by the same user
    if (prevSame >= maxPerUserSameText) {
      spamFilteredCount += 1;
      continue;
    }

    // Suppress rapid burst flooding by the same user
    const recent = (userRecentTimes.get(uid) ?? []).filter((t) => item.timeMs - t <= burstWindowMs);
    if (recent.length >= maxPerUserBurst) {
      spamFilteredCount += 1;
      continue;
    }

    userTextSeen.set(userTextKey, prevSame + 1);
    recent.push(item.timeMs);
    userRecentTimes.set(uid, recent);
    accepted.push({ ...item, _norm: norm, _uid: uid });
  }

  // 1-second density curve
  const buckets = new Map();
  const moodDistribution = { hype: 0, moved: 0, funny: 0, shock: 0, critique: 0, info: 0, neutral: 0 };

  for (const item of accepted) {
    const sec = Math.floor(item.timeMs / 1000);
    if (!buckets.has(sec)) buckets.set(sec, { second: sec, count: 0, users: new Set(), texts: [] });
    const b = buckets.get(sec);
    b.count += 1;
    b.users.add(item._uid);
    b.texts.push(item.text.trim());

    const mood = classifyMood(item.text);
    moodDistribution[mood] = (moodDistribution[mood] ?? 0) + 1;
  }

  const maxSec = buckets.size ? Math.max(...buckets.keys()) : -1;
  const densityCurve = [];
  for (let s = 0; s <= maxSec; s += 1) {
    const b = buckets.get(s);
    densityCurve.push({
      second: s,
      count: b ? b.count : 0,
      uniqueUsers: b ? b.users.size : 0,
    });
  }

  // Highlight peaks via mean + std z-score
  const counts = densityCurve.map((d) => d.count);
  const mean = counts.length ? counts.reduce((a, b) => a + b, 0) / counts.length : 0;
  const variance = counts.length ? counts.reduce((a, c) => a + (c - mean) ** 2, 0) / counts.length : 0;
  const std = Math.sqrt(variance);
  const highlightPeaks = [];

  for (const d of densityCurve) {
    if (d.count < 2) continue;
    const zScore = std > 1e-6 ? (d.count - mean) / std : 0;
    if (zScore >= peakZThreshold) {
      const b = buckets.get(d.second);
      const topKeywords = [...new Set(b?.texts ?? [])].slice(0, 5);
      highlightPeaks.push({
        startMs: d.second * 1000,
        endMs: (d.second + 1) * 1000,
        peakCount: d.count,
        uniqueUsers: d.uniqueUsers,
        zScore: Number(zScore.toFixed(3)),
        topKeywords,
        ...CROWD_FLAGS,
      });
    }
  }

  // 3-tier credibility stratification
  const clusters = new Map();
  for (const item of accepted) {
    const key = item._norm;
    if (!clusters.has(key)) {
      clusters.set(key, {
        text: item.text.trim(),
        norm: key,
        users: new Set(),
        times: [],
        mood: classifyMood(item.text),
        isInfo: INFO_SIGNAL_RE.test(item.text),
        isControversial: CONTROVERSY_RE.test(item.text),
      });
    }
    const c = clusters.get(key);
    c.users.add(item._uid);
    c.times.push(item.timeMs);
  }

  const crowd_consensus = [];
  const crowd_mood = [];
  const crowd_unverified = [];

  for (const c of clusters.values()) {
    const uniqueUsers = c.users.size;
    const entry = {
      text: c.text,
      uniqueUsers,
      count: c.times.length,
      firstSeenMs: Math.min(...c.times),
      lastSeenMs: Math.max(...c.times),
      mood: c.mood,
      ...CROWD_FLAGS,
    };
    if (['hype', 'moved', 'funny', 'shock'].includes(c.mood) && !c.isInfo) {
      crowd_mood.push({ ...entry, tier: 'crowd_mood' });
    } else if (uniqueUsers >= minConsensusUsers && !c.isControversial && c.mood !== 'critique') {
      crowd_consensus.push({ ...entry, tier: 'crowd_consensus' });
    } else {
      crowd_unverified.push({ ...entry, tier: 'crowd_unverified' });
    }
  }

  crowd_consensus.sort((a, b) => b.uniqueUsers - a.uniqueUsers || a.firstSeenMs - b.firstSeenMs);
  crowd_mood.sort((a, b) => b.uniqueUsers - a.uniqueUsers || a.firstSeenMs - b.firstSeenMs);
  crowd_unverified.sort((a, b) => b.uniqueUsers - a.uniqueUsers || a.firstSeenMs - b.firstSeenMs);

  return {
    totalRaw: (danmakuList ?? []).length,
    totalAccepted: accepted.length,
    spamFilteredCount,
    densityCurve,
    highlightPeaks,
    moodDistribution,
    tiers: {
      crowd_consensus,
      crowd_mood,
      crowd_unverified,
    },
    ...CROWD_FLAGS,
  };
}

/**
 * top_comments_sampler:
 * Selects pinned comment(s) + top 10-15 hot comments by likes,
 * extracts timeline ("课代表"), BGM, and work-list clues,
 * and compresses summary strictly within <= 400 tokens.
 */
export function sampleTopComments(comments, options = {}) {
  const topK = Math.min(15, Math.max(1, options.topK ?? 12));
  const maxTokens = Math.min(400, Math.max(32, options.maxTokens ?? 400));

  const valid = (comments ?? []).filter((c) => typeof c?.text === 'string' && c.text.trim());
  const pinned = valid.filter((c) => c.isPinned === true);
  const pinnedSet = new Set(pinned);
  const hot = valid
    .filter((c) => !pinnedSet.has(c))
    .sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0))
    .slice(0, topK);

  const selected = [...pinned, ...hot];
  const timelineClues = [];
  const bgmClues = [];
  const workListClues = [];
  const summaryLines = [];

  for (const c of selected) {
    const rawLines = c.text.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
    const prefix = c.isPinned ? '[置顶]' : `[热评♥${c.likes ?? 0}]`;
    for (const line of rawLines) {
      if (/\b\d{1,2}:\d{2}\b/.test(line)) {
        timelineClues.push({ text: line, likes: c.likes ?? 0, isPinned: Boolean(c.isPinned), ...CROWD_FLAGS });
      }
      if (/(?:bgm|配乐|原曲|歌名|曲目|音乐)/iu.test(line)) {
        bgmClues.push({ text: line, likes: c.likes ?? 0, isPinned: Boolean(c.isPinned), ...CROWD_FLAGS });
      }
      if (/(?:片单|出处|番名|作品|《[^》]{1,40}》)/u.test(line)) {
        workListClues.push({ text: line, likes: c.likes ?? 0, isPinned: Boolean(c.isPinned), ...CROWD_FLAGS });
      }
    }
    summaryLines.push(`${prefix} ${rawLines.join(' ')}`);
  }

  const joined = summaryLines.join('\n');
  const { text: summaryText, truncated, estimatedTokens } = truncateToTokens(joined, maxTokens);

  return {
    selectedCount: selected.length,
    pinnedCount: pinned.length,
    hotCount: hot.length,
    timelineClues,
    bgmClues,
    workListClues,
    summaryText,
    estimatedTokens,
    maxTokens,
    truncated,
    ...CROWD_FLAGS,
  };
}
