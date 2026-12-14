// Unit and end-to-end tests for repeated harassment monitoring and automatic user blocking.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarassmentMonitor } from '../lib/harassment-monitor.mjs';

// ---- Unit tests ----
let clock = 1_700_000_000_000;
let savedState = null;
const mon = createHarassmentMonitor({
  store: { load: () => savedState, save: v => { savedState = v; } },
  windowMs: 7 * 24 * 3600_000,
  blockDurationMs: 24 * 3600_000,
  warnAt: 2,
  blockAt: 3,
  now: () => clock,
});

// Clean comments do not count as strikes.
let s = mon.record({ userKey: 'alice', verdict: 'clean', category: 'clean', site: 'youtube', text: 'Great video!' });
assert.equal(s.strikes, 0);
assert.equal(s.blocked, false);
assert.equal(s.warning, false);

// 1st rude comment -> 1 strike, no warning yet.
s = mon.record({ userKey: 'alice', verdict: 'rude', category: 'insult', site: 'youtube', reason: 'Insults the creator.', text: 'you are dumb' });
assert.equal(s.strikes, 1);
assert.equal(s.warning, false);
assert.equal(s.blocked, false);

// 2nd rude comment -> 2 strikes, warning triggered.
s = mon.record({ userKey: 'alice', verdict: 'rude', category: 'harassment', site: 'instagram', reason: 'Repeated personal attack.', text: 'leave the internet' });
assert.equal(s.strikes, 2);
assert.equal(s.warning, true);
assert.equal(s.remaining, 1);
assert.equal(s.blocked, false);

// 3rd rude comment -> 3 strikes -> automatically blocked.
s = mon.record({ userKey: 'alice', verdict: 'rude', category: 'harassment', site: 'instagram', reason: 'Harassment.', text: 'nobody wants you here' });
assert.equal(s.strikes, 3);
assert.equal(s.blocked, true);
assert.equal(s.just_blocked, true);
assert.equal(s.blocked_by, 'auto');
assert.ok(s.blocked_until);

// Severe harassment weighs 2 strikes: two severe comments block a user.
s = mon.record({ userKey: 'bob', verdict: 'severe', category: 'sexual', site: 'whatsapp', reason: 'Unwanted sexual harassment.', text: 'secret dm text', isPrivate: true });
assert.equal(s.strikes, 2);
assert.equal(s.warning, true);
assert.equal(s.blocked, false);
s = mon.record({ userKey: 'bob', verdict: 'severe', category: 'threat', site: 'whatsapp', reason: 'Threat.', text: 'secret dm threat', isPrivate: true });
assert.equal(s.strikes, 4);
assert.equal(s.blocked, true);
assert.equal(s.just_blocked, true);

// Private DM text must never be stored in incidents.
const bobEntry = mon.list().find(u => u.user_key === 'user:bob');
assert.ok(bobEntry);
assert.ok(bobEntry.incidents.every(i => i.preview === null), 'private message text is never stored');

// State reloads cleanly across restarts.
const reloaded = createHarassmentMonitor({ store: { load: () => savedState, save: v => { savedState = v; } }, now: () => clock });
assert.equal(reloaded.status('alice').blocked, true);

// Admin unblock clears block and strikes.
const afterUnblock = reloaded.unblock('alice');
assert.equal(afterUnblock.blocked, false);
assert.equal(afterUnblock.strikes, 0);

// Block expires automatically after blockDurationMs.
clock += 25 * 3600_000;
assert.equal(reloaded.status('bob').blocked, false, 'temporary block expires after 24h');

// Strikes expire outside rolling windowMs.
clock += 8 * 24 * 3600_000;
assert.equal(reloaded.status('bob').strikes, 0, 'old strikes expire after windowMs');

// Sextortion / NCII threat triggers immediate 1-strike auto-block.
const instant = reloaded.record({ userKey: 'extorter', verdict: 'severe', category: 'harassment', site: 'instagram', reason: 'Non-consensual image blackmail.', text: 'I will leak your photos unless you pay' });
assert.equal(instant.blocked, true, 'sextortion/NCII threat blocks in 1 strike');
assert.equal(instant.just_blocked, true);

// Deduplication prevents double-counting the exact same incoming comment scan.
const d1 = reloaded.record({ userKey: 'troll', verdict: 'rude', category: 'insult', site: 'youtube', text: 'loser', dedupeKey: 'yt:troll:loser' });
const d2 = reloaded.record({ userKey: 'troll', verdict: 'rude', category: 'insult', site: 'youtube', text: 'loser', dedupeKey: 'yt:troll:loser' });
assert.equal(d1.strikes, 1);
assert.equal(d2.strikes, 1, 'duplicate comment scan does not double-count strikes');

// ---- End-to-end against server.mjs ----
let modelCalls = 0;
const fake = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  modelCalls++;
  res.setHeader('Content-Type', 'application/json');
  const parsed = JSON.parse(body || '{}');
  const userMsg = parsed.messages?.[1]?.content || '';
  const sys = parsed.messages?.[0]?.content || '';
  if (sys.includes('proposed civil rewrite')) {
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ faithful: true }) } }] }));
  }
  if (!sys.includes('content-safety scorer')) {
    return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ rewrite: 'I disagree with this.' }) } }] }));
  }
  const isRude = /idiot|harass|ugly/i.test(userMsg);
  const verdict = isRude
    ? { meaning: '', sure: true, score: 0.65, category: 'harassment', reason: 'Targets and harasses a person.', coarse: false }
    : { meaning: '', sure: true, score: 0.05, category: 'clean', reason: 'Respectful comment.', coarse: false };
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) } }] }));
});
await new Promise(r => fake.listen(8798, '127.0.0.1', r));

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'argus-harassment-test-'));
const ADMIN = 'test-admin-key', EXT = 'test-ext-key';
const child = spawn(process.execPath, ['server.mjs'], {
  cwd: new URL('..', import.meta.url),
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    PORT: '8797',
    ARGUS_DATA_DIR: temp,
    SUPABASE_URL: '',
    SUPABASE_SERVICE_ROLE_KEY: '',
    NEBIUS_API_KEY: '',
    MODEL_API_KEY: '',
    MINIMAX_API_KEY: 'fake',
    MINIMAX_BASE_URL: 'http://127.0.0.1:8798/minimax',
    ARGUS_ADMIN_SECRET: ADMIN,
    ARGUS_EXTENSION_KEY: EXT,
  },
});
const base = 'http://localhost:8797';
const ext = { Origin: 'chrome-extension://abcdefghijklmnop', 'x-extension-key': EXT };
const admin = { 'x-argus-admin': ADMIN, 'x-moderator-admin': ADMIN };
const callJson = (route, body, headers = ext) =>
  fetch(base + route, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Test server did not start')), 10000);
    child.once('exit', c => reject(new Error('Test server exited ' + c)));
    child.stdout.once('data', () => { clearTimeout(timer); resolve(); });
  });

  // 1st and 2nd rude attempts accumulate strikes and warn; 3rd blocks the user.
  const r1 = await callJson('/api/ext/check', { text: 'you are an idiot', site: 'youtube', userId: 'harasser-1' }).then(r => r.json());
  assert.equal(r1.verdict, 'rude');
  assert.equal(r1.harassment.strikes, 1);
  assert.equal(r1.harassment.warning, false);

  const r2 = await callJson('/api/ext/check', { text: 'you are ugly', site: 'youtube', userId: 'harasser-1' }).then(r => r.json());
  assert.equal(r2.verdict, 'rude');
  assert.equal(r2.harassment.strikes, 2);
  assert.equal(r2.harassment.warning, true);
  assert.equal(r2.harassment.remaining, 1);

  const r3 = await callJson('/api/ext/check', { text: 'stop posting idiot', site: 'youtube', userId: 'harasser-1' }).then(r => r.json());
  assert.equal(r3.verdict, 'blocked');
  assert.equal(r3.allowed, false);
  assert.equal(r3.blocked, true);
  assert.equal(r3.harassment.strikes, 3);

  // Blocked user cannot post even a clean comment, and peek/suggest return blocked without calling the LLM.
  const callsBeforeBlocked = modelCalls;
  const r4 = await callJson('/api/ext/check', { text: 'Nice video!', site: 'youtube', userId: 'harasser-1' }).then(r => r.json());
  assert.equal(r4.verdict, 'blocked');
  assert.equal(r4.allowed, false);
  const peek = await callJson('/api/ext/peek', { text: 'Hello', site: 'youtube', userId: 'harasser-1' }).then(r => r.json());
  assert.equal(peek.verdict, 'blocked');
  assert.equal(peek.blocked, true);
  const suggest = await callJson('/api/ext/suggest', { text: 'Hello', site: 'youtube', userId: 'harasser-1' }).then(r => r.json());
  assert.equal(suggest.blocked, true);
  assert.equal(suggest.suggestion, null);
  assert.equal(modelCalls, callsBeforeBlocked, 'blocked user does not spend model calls');

  // Admin sees the offender and can unblock them, allowing clean comments again.
  const dash = await callJson('/api/admin/harassment', null, admin).then(r => r.json());
  assert.equal(dash.stats.blocked_users, 1);
  assert.equal(dash.offenders[0].user_key, 'user:harasser-1');

  const unblocked = await callJson('/api/admin/unblock', { user_key: 'harasser-1' }, admin).then(r => r.json());
  assert.equal(unblocked.blocked, false);
  assert.equal(unblocked.strikes, 0);

  const cleanAfter = await callJson('/api/ext/check', { text: 'Nice video!', site: 'youtube', userId: 'harasser-1' }).then(r => r.json());
  assert.equal(cleanAfter.allowed, true);
  assert.equal(cleanAfter.verdict, 'clean');

  // Admin can manually block a user too.
  const manual = await callJson('/api/admin/block', { user_key: 'harasser-2', reason: 'Manual safety block', duration_hours: 12 }, admin).then(r => r.json());
  assert.equal(manual.blocked, true);
  const rManual = await callJson('/api/ext/check', { text: 'Hello', site: 'youtube', userId: 'harasser-2' }).then(r => r.json());
  assert.equal(rManual.verdict, 'blocked');

  // Incoming comment shield: scans batch, hides rude comments, deduplicates re-scans, and tracks author strikes.
  const scan1 = await callJson('/api/ext/scan-incoming', {
    site: 'youtube',
    comments: [
      { id: 'c1', author: '@nicefan', text: 'Lovely voice!' },
      { id: 'c2', author: '@troll_handle', text: 'you are ugly and an idiot' },
    ],
  }).then(r => r.json());
  assert.equal(scan1.results[0].hide, false);
  assert.equal(scan1.results[1].hide, true);
  assert.equal(scan1.results[1].author_strikes, 1);

  // Re-scanning the exact same comment does not add another strike.
  const scanRepeat = await callJson('/api/ext/scan-incoming', {
    site: 'youtube',
    comments: [{ id: 'c2', author: '@troll_handle', text: 'you are ugly and an idiot' }],
  }).then(r => r.json());
  assert.equal(scanRepeat.results[0].author_strikes, 1);

  // Signed evidence bundle export returns a signed ArgusEvidenceBundle.
  const evid = await callJson('/api/evidence/export', {
    kind: 'lens', site: 'instagram', verdict: 'likely_ai', category: 'morphing_deepfake',
    reason: 'Face-swap seam detected.', summary: 'Possible morphed portrait.',
    signs: [{ what: 'jawline', why: 'Lighting mismatch.' }],
  }).then(r => r.json());
  assert.match(evid.bundle.evidence_id, /^EVID-/);
  assert.equal(evid.bundle.type, 'ArgusEvidenceBundle');
  assert.ok(evid.bundle.proof?.proofValue);
  assert.equal(evid.publicKeyJwk?.kty, 'OKP');

  console.log('Harassment monitor and user-blocking checks passed; no real APIs contacted.');
} finally {
  child.kill();
  await new Promise(r => (child.exitCode !== null ? r() : child.once('exit', r)));
  fake.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
