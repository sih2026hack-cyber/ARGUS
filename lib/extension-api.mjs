// The ARGUS browser extension's server side (extension/):
//   Comment moderator: POST /api/ext/check, /api/ext/peek, /api/ext/suggest; GET /api/ext/status?id=
//   Argus Lens:        POST /api/lens/assess (image bytes), /api/lens/assess-video (MP4 bytes)
// The Lens page (/lens) uses the same Lens routes. Model keys never leave the server.
// Every route is rate limited per client, since each check spends model credits.
import { ModeratorError } from '../ai-moderator-plugin/src/index.mjs';
import { normalizeUserKey } from './harassment-monitor.mjs';
import { postInput } from './post-context.mjs';
import { maskText } from './profanity.mjs';

// 'web': the /moderator test page and text checked from the extension's right-click menu.
// 'private': messages on any other site (Gmail, Discord, Telegram, Messenger, unknown sites).
export const EXT_SITES = ['youtube', 'reddit', 'instagram', 'x', 'facebook', 'linkedin', 'instagram_dm', 'whatsapp', 'private', 'web'];
/** Private messages: checked but never stored, never shown to a moderator. */
const PRIVATE_SITES = ['whatsapp', 'instagram_dm', 'private'];
const UNSURE_PRIVATE = "We can't read this one confidently, so it isn't sent. Try rephrasing it more clearly.";
const MAX_COMMENT_CHARS = 2000;
const MAX_IMAGE = 10 * 1024 * 1024, MAX_VIDEO = 20 * 1024 * 1024;

const send = (res, value, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(value)); };

function limiter(perMinute) {
  const hits = new Map();
  return req => {
    const ip = req.socket?.remoteAddress || 'unknown', now = Date.now();
    const recent = (hits.get(ip) || []).filter(t => now - t < 60_000);
    recent.push(now); hits.set(ip, recent);
    if (hits.size > 5000) hits.delete(hits.keys().next().value);
    return recent.length > perMinute;
  };
}

async function readBody(req, max, tooBig) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > max) throw new ModeratorError(tooBig, 413); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function readJson(req) {
  try { return JSON.parse((await readBody(req, 24000, 'Request too large.')).toString('utf8') || '{}'); }
  catch (error) { if (error instanceof ModeratorError) throw error; throw new ModeratorError('Invalid JSON.'); }
}
const commentText = value => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_COMMENT_CHARS) throw new ModeratorError(`Expected a comment of 1-${MAX_COMMENT_CHARS} characters.`);
  return text;
};
const context = value => typeof value === 'string' ? value.slice(0, 500) : undefined;

// The plugin's review states, in the extension's words.
const EXT_STATUS = { waiting: 'pending', approved: 'approved', upheld: 'rejected', expired: 'expired' };

/**
 * plugin: the ARGUS moderator service (createModeratorService), so extension checks appear in
 *   the same decisions list and moderator queue as checks from the dashboard.
 * moderator: the engine, for checks that must not be stored (private messages, typing hints).
 * lens: { assess, assessVideo } from lib/lens.mjs.
 * postContext: the Context Memory engine (lib/post-context.mjs). The extension sends the post a
 *   comment replies to ({ id, title, text }); its stored summary is reused, or made once.
 * Everything shown to the writer passes through maskText (lib/profanity.mjs).
 * Returns handle(req, res, url) → true when it answered.
 */
export function createExtensionApi({ plugin, moderator, lens, postContext = null, harassmentMonitor = null, checksPerMinute = 20, lensPerMinute = 10 }) {
  const commentLimited = limiter(checksPerMinute), lensLimited = limiter(lensPerMinute);

  const senderKey = (req, input) =>
    normalizeUserKey(input?.userId || req.headers['x-argus-user']) || `ip:${req.socket?.remoteAddress || 'unknown'}`;

  const blockedPayload = (mStatus, extra = {}) => ({
    id: null,
    allowed: false,
    verdict: 'blocked',
    blocked: true,
    label: 'Blocked for repeated harassment',
    reason: mStatus.block_reason || 'You are temporarily blocked due to repeated harassment or rude comments.',
    suggestion: null,
    harassment: mStatus,
    ...extra,
  });

  async function check(input, req) {
    const text = commentText(input.text), site = input.site;
    if (!EXT_SITES.includes(site)) throw new ModeratorError(`Expected site: ${EXT_SITES.join(' | ')}.`);
    const userKey = senderKey(req, input);
    if (harassmentMonitor) {
      const mStatus = harassmentMonitor.status(userKey);
      if (mStatus.blocked) return blockedPayload(mStatus);
    }
    const isPrivate = PRIVATE_SITES.includes(site);
    if (isPrivate) {
      const r = await moderator.moderate(text, { replyingTo: context(input.replyingTo) });
      const hStatus = harassmentMonitor
        ? harassmentMonitor.record({ userKey, verdict: r.verdict, category: r.category, site, reason: r.reason, text, isPrivate: true })
        : null;
      if (hStatus?.blocked) {
        return blockedPayload(hStatus, { original_verdict: r.verdict, original_reason: maskText(r.reason) });
      }
      return {
        id: null, allowed: r.allowed, verdict: r.verdict, reason: r.verdict === 'unsure' ? UNSURE_PRIVATE : maskText(r.reason),
        label: r.label ?? null, suggestion: r.suggestion ?? null, ...(hStatus ? { harassment: hStatus } : {}),
      };
    }
    // Context Memory: the post's stored summary, or one made now and kept for later comments.
    const post = postInput(site, input.post);
    const ctx = post && postContext ? await postContext.get(post).catch(() => null) : null;
    const item = await plugin.check(text, context(input.replyingTo), { postContext: ctx });
    item.site = site; item.post_id = post?.id ?? null; // shown in the decisions list and reviewer screen
    const hStatus = harassmentMonitor
      ? harassmentMonitor.record({ userKey, verdict: item.verdict, category: item.category, site, postId: post?.id, reason: item.reason, text, isPrivate: false })
      : null;
    const contextOut = ctx ? { topic: maskText(ctx.topic), summary: maskText(ctx.summary), sensitivity: ctx.sensitivity, reused: ctx.reused } : null;
    if (hStatus?.blocked) {
      return blockedPayload(hStatus, {
        id: item.verdict === 'unavailable' ? null : item.id,
        original_verdict: item.verdict,
        original_reason: maskText(item.reason),
        context: contextOut,
      });
    }
    return {
      id: item.verdict === 'unavailable' ? null : item.id, allowed: item.allowed, verdict: item.verdict, score: item.score ?? null, relevance: item.relevance ?? null, reason: maskText(item.reason), label: item.label ?? null, suggestion: item.suggestion ?? null,
      context: contextOut,
      ...(hStatus ? { harassment: hStatus } : {}),
    };
  }

  async function status(id) {
    try { return { status: EXT_STATUS[(await plugin.status(id)).status] || 'none' }; }
    catch { return { status: 'none' }; }
  }

  return async function handle(req, res, url) {
    const route = url.pathname;
    if (!route.startsWith('/api/ext/') && !route.startsWith('/api/lens/')) return false;
    try {
      if (route === '/api/ext/status' && req.method === 'GET') return send(res, await status(url.searchParams.get('id') || '')), true;
      if (route === '/api/ext/harassment' && req.method === 'GET') {
        const key = senderKey(req, { userId: url.searchParams.get('userId') || '' });
        return send(res, harassmentMonitor ? harassmentMonitor.status(key) : { user_key: key, blocked: false, strikes: 0, warn_at: 2, block_at: 3, remaining: 3, warning: false }), true;
      }
      if (req.method !== 'POST') return send(res, { error: 'Not found' }, 404), true;
      if (route.startsWith('/api/ext/')) {
        if (commentLimited(req)) throw new ModeratorError('Too many checks — wait a minute and try again.', 429);
        const input = await readJson(req);
        if (route === '/api/ext/check') return send(res, await check(input, req)), true;
        if (route === '/api/ext/peek') {
          if (harassmentMonitor) {
            const mStatus = harassmentMonitor.status(senderKey(req, input));
            if (mStatus.blocked) return send(res, { verdict: 'blocked', blocked: true, label: 'Blocked for repeated harassment', reason: mStatus.block_reason, harassment: mStatus }), true;
          }
          // The live hint while typing: verdict only, nothing stored, nothing sent to moderators.
          // Uses the post's context only if it is already stored; never summarises for a hint.
          const post = postInput(input.site, input.post);
          const r = await moderator.moderate(commentText(input.text), { suggest: false, postContext: post && postContext ? postContext.peek(post) : null });
          return send(res, { verdict: r.verdict, reason: maskText(r.reason), label: r.label ?? null }), true;
        }
        if (route === '/api/ext/suggest') {
          if (harassmentMonitor) {
            const mStatus = harassmentMonitor.status(senderKey(req, input));
            if (mStatus.blocked) return send(res, { suggestion: null, blocked: true, reason: mStatus.block_reason, harassment: mStatus }), true;
          }
          // A better way to say a rude draft, made only when the writer asks for it.
          const post = postInput(input.site, input.post);
          const r = await moderator.moderate(commentText(input.text), { replyingTo: context(input.replyingTo), postContext: post && postContext ? postContext.peek(post) : null });
          return send(res, { suggestion: r.verdict === 'rude' ? r.suggestion : null, reason: maskText(r.reason) }), true;
        }
        if (route === '/api/ext/scan-incoming') {
          const site = EXT_SITES.includes(input.site) ? input.site : 'web';
          if (PRIVATE_SITES.includes(site)) return send(res, { results: [] }), true;
          const items = (Array.isArray(input.comments) ? input.comments : []).slice(0, 15);
          const post = postInput(site, input.post);
          const ctx = post && postContext ? postContext.peek(post) : null;
          const results = [];
          for (const entry of items) {
            const text = typeof entry?.text === 'string' ? entry.text.trim().slice(0, MAX_COMMENT_CHARS) : '';
            if (!text) continue;
            const authorRaw = typeof entry?.author === 'string' ? entry.author.trim().replace(/^@/, '').slice(0, 80) : '';
            const authorKey = authorRaw ? normalizeUserKey(`${site}:${authorRaw}`) : null;
            let aStatus = harassmentMonitor && authorKey ? harassmentMonitor.status(authorKey) : null;
            if (aStatus?.blocked) {
              results.push({ id: entry.id ?? null, hide: true, verdict: 'blocked', label: 'Repeat harasser blocked', reason: aStatus.block_reason, author_strikes: aStatus.strikes, author_blocked: true });
              continue;
            }
            const r = await moderator.moderate(text, { suggest: false, postContext: ctx });
            if (harassmentMonitor && authorKey && (r.verdict === 'rude' || r.verdict === 'severe')) {
              const dedupeKey = `${site}:${authorRaw}:${text.toLowerCase().replace(/\s+/g, ' ').slice(0, 64)}`;
              aStatus = harassmentMonitor.record({ userKey: authorKey, verdict: r.verdict, category: r.category, site, postId: post?.id, reason: r.reason, text, isPrivate: false, dedupeKey });
            }
            const hide = r.verdict === 'rude' || r.verdict === 'severe' || Boolean(aStatus?.blocked);
            results.push({
              id: entry.id ?? null,
              hide,
              verdict: aStatus?.blocked ? 'blocked' : r.verdict,
              label: r.label ?? (aStatus?.blocked ? 'Repeat harasser blocked' : null),
              reason: maskText(r.reason),
              author_strikes: aStatus?.strikes ?? 0,
              author_blocked: Boolean(aStatus?.blocked),
            });
          }
          return send(res, { results }), true;
        }
      }
      if (route === '/api/lens/assess' || route === '/api/lens/assess-video') {
        if (lensLimited(req)) throw new ModeratorError('Too many checks — wait a minute and try again.', 429);
        const video = route.endsWith('video');
        const bytes = await readBody(req, video ? MAX_VIDEO : MAX_IMAGE, video ? 'Videos up to 20 MB.' : 'Images up to 10 MB.');
        if (!bytes.length) throw new ModeratorError(`No ${video ? 'video' : 'image'} was sent.`);
        try { return send(res, await (video ? lens.assessVideo : lens.assess)(bytes)), true; }
        catch (error) { console.error(error); throw new ModeratorError(`Lens could not check this ${video ? 'video' : 'image'}.`, 500); }
      }
      return send(res, { error: 'Not found' }, 404), true;
    } catch (error) {
      send(res, { error: error instanceof ModeratorError ? error.message : 'The request could not be processed.' }, error.status || 500);
      return true;
    }
  };
}
