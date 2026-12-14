// Routes for Provenance & Ownership and Identity & Accountability.
//   Anyone (and the extension):
//     POST /api/provenance/match     { phash, sha256? }  → registered images that look like this one
//     GET  /api/provenance/item?id=  → a record with what it was made from and what was made from it
//     POST /api/provenance/register  { phash, sha256?, title, creator, creator_account?, license, source_url?, parent_id? }
//     GET  /api/identity/lookup?platform=&handle=&name=  → credentials and look-alike warnings for an author
//     POST /api/identity/verify      { credential }      → is this credential genuine, current and unrevoked?
//     GET  /api/identity/issuer      → this server's public key, to check signatures yourself
//     POST /api/evidence/export      → signed tamper-evident report for takedowns/cybercrime
//   Admin only (header x-argus-admin: <admin key>):
//     GET  /api/admin/credentials, POST /api/admin/issue, POST /api/admin/revoke { id }, GET /api/admin/registry
//     GET  /api/admin/harassment, POST /api/admin/block, POST /api/admin/unblock
import crypto from 'node:crypto';
import { RegistryError } from './provenance-registry.mjs';
import { IdentityError } from './identity.mjs';
import { HarassmentError } from './harassment-monitor.mjs';

const send = (res, value, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(value)); };
class ApiError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

async function readJson(req) {
  let value = '';
  for await (const chunk of req) { value += chunk; if (value.length > 32000) throw new ApiError('Request too large.', 413); }
  try { return JSON.parse(value || '{}'); } catch { throw new ApiError('Invalid JSON.'); }
}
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

/** registry: lib/provenance-registry.mjs; identity: lib/identity.mjs; signer: lib/signing.mjs; harassmentMonitor: lib/harassment-monitor.mjs; adminKey: string. */
export function createTrustApi({ registry, identity, signer, harassmentMonitor = null, adminKey, perMinute = 60 }) {
  const limited = limiter(perMinute);
  const admin = req => adminKey && same(req.headers['x-argus-admin'] || '', adminKey);

  return async function handle(req, res, url) {
    const route = url.pathname;
    if (!/^\/api\/(?:provenance|identity|admin|evidence)\//.test(route)) return false;
    try {
      if (limited(req)) throw new ApiError('Too many requests — wait a minute and try again.', 429);
      const get = req.method === 'GET', post = req.method === 'POST';
      // Provenance
      if (route === '/api/provenance/match' && post) return send(res, registry.match(await readJson(req))), true;
      if (route === '/api/provenance/item' && get) return send(res, registry.lineage(url.searchParams.get('id'))), true;
      if (route === '/api/provenance/register' && post) return send(res, registry.register(await readJson(req)), 201), true;
      // Identity
      if (route === '/api/identity/lookup' && get) return send(res, identity.lookup(url.searchParams.get('platform'), url.searchParams.get('handle'), url.searchParams.get('name') || '')), true;
      if (route === '/api/identity/verify' && post) return send(res, identity.verify((await readJson(req)).credential)), true;
      if (route === '/api/identity/issuer' && get) return send(res, { id: signer.id, verificationMethod: signer.method, publicKeyJwk: signer.publicJwk }), true;
      // Signed evidence bundle for victims / moderators
      if (route === '/api/evidence/export' && post) {
        const body = await readJson(req);
        const cap = (v, n = 300) => (typeof v === 'string' ? v.trim().slice(0, n) : null);
        const bundle = signer.sign({
          type: 'ArgusEvidenceBundle',
          evidence_id: 'EVID-' + crypto.randomBytes(6).toString('hex').toUpperCase(),
          captured_at: new Date().toISOString(),
          kind: ['lens', 'harassment', 'impersonation'].includes(body.kind) ? body.kind : 'other',
          site: cap(body.site, 40),
          url: cap(body.url, 500),
          author: cap(body.author, 100),
          verdict: cap(body.verdict, 40),
          category: cap(body.category, 40),
          label: cap(body.label, 80),
          reason: cap(body.reason, 400),
          summary: cap(body.summary, 400),
          sha256: cap(body.sha256, 80),
          phash: cap(body.phash, 40),
          content_id: cap(body.content_id, 40),
          signs: Array.isArray(body.signs) ? body.signs.slice(0, 6).map(s => ({ what: cap(s?.what, 80), why: cap(s?.why, 240) })) : [],
          provenance_matches: Array.isArray(body.provenance_matches)
            ? body.provenance_matches.slice(0, 3).map(m => ({ content_id: cap(m?.content_id, 40), title: cap(m?.title, 120), creator: cap(m?.creator, 80), license: cap(m?.license, 40), relation: cap(m?.relation, 40), similarity: Number(m?.similarity) || null }))
            : [],
          harassment: body.harassment && typeof body.harassment === 'object' ? {
            user_key: cap(body.harassment.user_key, 120),
            strikes: Number(body.harassment.strikes) || 0,
            blocked: Boolean(body.harassment.blocked),
            blocked_until: cap(body.harassment.blocked_until, 40),
            block_reason: cap(body.harassment.block_reason, 240),
          } : null,
        });
        return send(res, { bundle, issuer: signer.id, publicKeyJwk: signer.publicJwk }), true;
      }
      // Admin
      if (route.startsWith('/api/admin/')) {
        if (!admin(req)) throw new ApiError('Admin key required.', 401);
        if (route === '/api/admin/credentials' && get) return send(res, { credentials: identity.list() }), true;
        if (route === '/api/admin/issue' && post) return send(res, identity.issue(await readJson(req)), 201), true;
        if (route === '/api/admin/revoke' && post) return send(res, identity.revoke((await readJson(req)).id)), true;
        if (route === '/api/admin/registry' && get) return send(res, { items: registry.recent(100) }), true;
        if (route === '/api/admin/harassment' && get && harassmentMonitor) return send(res, { offenders: harassmentMonitor.list(), stats: harassmentMonitor.stats() }), true;
        if (route === '/api/admin/block' && post && harassmentMonitor) {
          const input = await readJson(req);
          return send(res, harassmentMonitor.block(input.user_key, { reason: input.reason, durationHours: input.duration_hours })), true;
        }
        if (route === '/api/admin/unblock' && post && harassmentMonitor) {
          const input = await readJson(req);
          return send(res, harassmentMonitor.unblock(input.user_key, { resetStrikes: input.reset_strikes !== false })), true;
        }
      }
      return send(res, { error: 'Not found' }, 404), true;
    } catch (error) {
      const known = error instanceof ApiError || error instanceof RegistryError || error instanceof IdentityError || error instanceof HarassmentError;
      if (!known) console.error(error);
      return send(res, { error: known ? error.message : 'The request could not be processed.' }, known ? error.status : 500), true;
    }
  };
}
