// Repeated harassment & rude comment monitor + automatic user blocker.
// Tracks strikes per user within a rolling window, surfaces warnings as violations repeat,
// and blocks the user automatically once their strike count reaches the threshold.
// Private-message text is never stored (only timestamps, site, category and reason).
import { maskText } from './profanity.mjs';

export class HarassmentError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_BLOCK_MS = 24 * 60 * 60_000;
const INSTANT_BLOCK_RE = /\b(?:sextortion|non[- ]consensual|ncii|deepfake|morphed?|leak\s+(?:your|her|their)?\s*(?:nudes?|photos?|pics?|videos?)|fake\s+nudes?|know\s+where\s+you\s+live|following\s+you\s+home|rape)\b/i;

/** Normalize a caller/user identifier into a safe monitor key. */
export function normalizeUserKey(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[\r\n\t\0]/g, '').slice(0, 120);
  if (!s) return null;
  return /^(?:user|ip):/.test(s) ? s : `user:${s}`;
}

function emptyRecord(key) {
  return {
    user_key: key,
    incidents: [],
    categories: {},
    sites: [],
    total_incidents: 0,
    auto_blocks: 0,
    blocked_until: null,
    block_reason: null,
    blocked_by: null,
    last_incident_at: null,
  };
}

/**
 * Creates a persistent repeat-harassment monitor and auto-blocker.
 */
export function createHarassmentMonitor({
  store = null,
  windowMs = DEFAULT_WINDOW_MS,
  blockDurationMs = DEFAULT_BLOCK_MS,
  warnAt = 2,
  blockAt = 3,
  rudeWeight = 1,
  severeWeight = 2,
  now = () => Date.now(),
} = {}) {
  const loaded = store?.load?.();
  const users = new Map(
    Object.entries(loaded?.users && typeof loaded.users === 'object' ? loaded.users : {})
  );

  const persist = () => {
    if (!store?.save) return;
    const obj = {};
    for (const [k, v] of users) obj[k] = v;
    store.save({ users: obj });
  };

  function prune(rec, currentMs) {
    let changed = false;
    const kept = (rec.incidents || []).filter(i => Number.isFinite(i.ts) && currentMs - i.ts < windowMs);
    if (kept.length !== (rec.incidents || []).length) { rec.incidents = kept; changed = true; }
    if (rec.blocked_until && rec.blocked_until !== 'permanent') {
      const untilMs = Date.parse(rec.blocked_until);
      if (!Number.isFinite(untilMs) || currentMs >= untilMs) {
        rec.blocked_until = null; rec.block_reason = null; rec.blocked_by = null; changed = true;
      }
    }
    return changed;
  }

  function strikeCount(rec) {
    return (rec.incidents || []).reduce((sum, i) => sum + (Number(i.weight) || 1), 0);
  }

  function isBlocked(rec, currentMs) {
    if (!rec?.blocked_until) return false;
    if (rec.blocked_until === 'permanent') return true;
    return currentMs < Date.parse(rec.blocked_until);
  }

  function snapshot(key, rec, currentMs, extra = {}) {
    const strikes = rec ? strikeCount(rec) : 0;
    const blocked = isBlocked(rec, currentMs);
    return {
      user_key: key,
      blocked,
      blocked_until: blocked ? rec.blocked_until : null,
      block_reason: blocked ? rec.block_reason : null,
      blocked_by: blocked ? rec.blocked_by : null,
      strikes,
      warn_at: warnAt,
      block_at: blockAt,
      remaining: blocked ? 0 : Math.max(0, blockAt - strikes),
      warning: !blocked && strikes >= warnAt,
      ...extra,
    };
  }

  function status(rawKey) {
    const key = normalizeUserKey(rawKey);
    if (!key) return snapshot('unknown', null, now());
    const rec = users.get(key);
    const currentMs = now();
    if (rec && prune(rec, currentMs)) persist();
    return snapshot(key, rec, currentMs);
  }

  function record({ userKey, verdict, category, site, postId, reason, text, isPrivate = false, instantBlock = false, dedupeKey = null } = {}) {
    const key = normalizeUserKey(userKey);
    if (!key) throw new HarassmentError('A user key is required.');
    const currentMs = now();
    const rec = users.get(key) || emptyRecord(key);
    const pruned = prune(rec, currentMs);

    if (verdict !== 'rude' && verdict !== 'severe') {
      if (pruned) persist();
      return snapshot(key, users.has(key) ? rec : null, currentMs, { just_blocked: false });
    }
    if (dedupeKey && (rec.incidents || []).some(i => i.dedupe_key === dedupeKey)) {
      if (pruned) persist();
      return snapshot(key, rec, currentMs, { just_blocked: false, deduplicated: true });
    }

    const wasBlocked = isBlocked(rec, currentMs);
    const severeInstant = verdict === 'severe' && (instantBlock || INSTANT_BLOCK_RE.test(`${reason || ''} ${text || ''}`));
    const weight = severeInstant ? Math.max(severeWeight, blockAt) : verdict === 'severe' ? severeWeight : rudeWeight;
    const cat = String(category || (verdict === 'severe' ? 'harassment' : 'rude'));
    const siteName = String(site || 'web');
    const at = new Date(currentMs).toISOString();

    rec.incidents.unshift({
      at,
      ts: currentMs,
      verdict,
      category: cat,
      weight,
      site: siteName,
      post_id: isPrivate ? null : (postId || null),
      ...(dedupeKey ? { dedupe_key: String(dedupeKey).slice(0, 120) } : {}),
      // Never retain private message contents.
      preview: isPrivate ? null : (text ? maskText(String(text).trim().slice(0, 140)) : null),
      reason: reason ? maskText(String(reason).trim().slice(0, 180)) : '',
    });
    rec.incidents.splice(25);
    rec.total_incidents += 1;
    rec.last_incident_at = at;
    rec.categories[cat] = (rec.categories[cat] || 0) + 1;
    if (!rec.sites.includes(siteName)) rec.sites.push(siteName);

    const strikes = strikeCount(rec);
    let justBlocked = false;
    if (!wasBlocked && strikes >= blockAt) {
      rec.blocked_until = new Date(currentMs + blockDurationMs).toISOString();
      rec.block_reason = severeInstant
        ? 'Immediately blocked due to a severe safety threat (sextortion, non-consensual image threat, stalking, or sexual violence threat).'
        : `Automatically blocked after repeated harassment or rude comments (${strikes} of ${blockAt} strikes).`;
      rec.blocked_by = 'auto';
      rec.auto_blocks += 1;
      justBlocked = true;
    }

    users.set(key, rec);
    persist();
    return snapshot(key, rec, currentMs, { just_blocked: justBlocked });
  }

  function block(rawKey, { reason, durationHours } = {}) {
    const key = normalizeUserKey(rawKey);
    if (!key) throw new HarassmentError('User key is required.');
    const currentMs = now();
    const rec = users.get(key) || emptyRecord(key);
    prune(rec, currentMs);
    const hours = durationHours === null || durationHours === undefined || durationHours === '' ? null : Number(durationHours);
    if (hours !== null && (!Number.isFinite(hours) || hours <= 0 || hours > 8760)) {
      throw new HarassmentError('Block duration must be between 1 and 8760 hours, or empty for permanent.');
    }
    rec.blocked_until = hours === null ? 'permanent' : new Date(currentMs + hours * 3600_000).toISOString();
    rec.block_reason = String(reason || '').trim().slice(0, 200) || 'Blocked by a moderator for repeated harassment.';
    rec.blocked_by = 'admin';
    users.set(key, rec);
    persist();
    return snapshot(key, rec, currentMs);
  }

  function unblock(rawKey, { resetStrikes = true } = {}) {
    const key = normalizeUserKey(rawKey);
    if (!key) throw new HarassmentError('User key is required.');
    const rec = users.get(key);
    if (!rec) throw new HarassmentError('No record found for this user.', 404);
    rec.blocked_until = null;
    rec.block_reason = null;
    rec.blocked_by = null;
    if (resetStrikes) rec.incidents = [];
    persist();
    return snapshot(key, rec, now());
  }

  function list() {
    const currentMs = now();
    let changed = false;
    const rows = [];
    for (const [key, rec] of users) {
      if (prune(rec, currentMs)) changed = true;
      const snap = snapshot(key, rec, currentMs);
      rows.push({
        ...snap,
        total_incidents: rec.total_incidents || 0,
        auto_blocks: rec.auto_blocks || 0,
        categories: rec.categories || {},
        sites: rec.sites || [],
        last_incident_at: rec.last_incident_at || null,
        incidents: (rec.incidents || []).slice(0, 10).map(({ ts: _ts, ...rest }) => rest),
      });
    }
    if (changed) persist();
    return rows.sort((a, b) => {
      if (a.blocked !== b.blocked) return a.blocked ? -1 : 1;
      if (b.strikes !== a.strikes) return b.strikes - a.strikes;
      return String(b.last_incident_at || '').localeCompare(String(a.last_incident_at || ''));
    });
  }

  function stats() {
    const rows = list();
    return {
      tracked_users: rows.length,
      blocked_users: rows.filter(r => r.blocked).length,
      warned_users: rows.filter(r => r.warning).length,
      total_incidents: rows.reduce((s, r) => s + r.total_incidents, 0),
    };
  }

  return { status, record, block, unblock, list, stats };
}
