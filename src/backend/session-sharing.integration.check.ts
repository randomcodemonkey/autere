/**
 * Route-level integration check for session sharing (no pi process needed):
 * explicit-share authorization, no user-existence oracle, shared list/history/
 * room chat, owner-only mutations, revocation, and shared asset scoping.
 */
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'autere-share-int-'));
process.env.AUTERE_DIR = join(root, 'autere');
process.env.AUTERE_PI_ENVS_DIR = join(root, 'pi-envs');
process.env.AUTERE_USERS_FILE = join(root, 'users.json');
process.env.AUTERE_SANDBOX_IMAGE = 'off';
process.env.AUTERE_PROVIDER = '9router';

const { resolveAuth } = await import('./auth.js');
resolveAuth({ getFlag: (name: string) => name === 'autere-auth' ? true : name === 'autere-password' ? 'admin-password' : null } as any);
const { createUser } = await import('./users.js');
const { getPiEnvDir } = await import('./pi-env.js');
const { ProcessManager } = await import('./process-manager.js');
const { createMonitorServer } = await import('./routes.js');
const { recordUserAuthor } = await import('./session-room.js');

assert.equal(createUser({ username: 'bob', password: 'bob-password', role: 'chat', allowedDirs: [], mustChangePassword: false }), null);
assert.equal(createUser({ username: 'carol', password: 'carol-password', role: 'chat', allowedDirs: [], mustChangePassword: false }), null);

function seedSession(owner: string, id: string, name: string, text: string): string {
  const dir = join(getPiEnvDir(owner), 'sessions');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  const now = new Date().toISOString();
  writeFileSync(file, [
    JSON.stringify({ type: 'session', version: 3, id, timestamp: now }),
    JSON.stringify({ type: 'session_info', id: 'i1', timestamp: now, name }),
    JSON.stringify({ type: 'message', id: 'm1', timestamp: now, message: { role: 'user', content: [{ type: 'text', text }] } }),
    JSON.stringify({ type: 'message', id: 'm2', timestamp: now, message: { role: 'assistant', content: [{ type: 'text', text: 'ack' }] } }),
  ].join('\n') + '\n');
  return file;
}

const ADMIN_ID = 'aaaa1111-1111-1111-1111-111111111111';
const BOB_ID = 'bbbb2222-2222-2222-2222-222222222222';
const adminFile = seedSession('admin', ADMIN_ID, 'Admin secret', 'admin private message');
const bobFile = seedSession('bob', BOB_ID, 'Bob own', 'bob private message');
recordUserAuthor('admin', ADMIN_ID, { id: 'am1', author: 'admin', text: 'admin private message', ts: Date.now() });
// Fake history image in admin's env uploads.
const imgName = 'hist-0123456789abcdef.png';
mkdirSync(join(getPiEnvDir('admin'), 'uploads'), { recursive: true });
writeFileSync(join(getPiEnvDir('admin'), 'uploads', imgName), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

const PORT = 41000 + Math.floor(Math.random() * 8000);
process.env.AUTERE_BACKEND_URL = `http://127.0.0.1:${PORT}`;
const pm = new ProcessManager({ resumeLastSession: false });
createMonitorServer(PORT, pm);

const base = `http://127.0.0.1:${PORT}`;
async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/api/v1/auth/status`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('backend did not start');
}
await waitUp();

async function login(user: string, password: string): Promise<string> {
  const r = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user, password }),
  });
  const body: any = await r.json();
  assert.equal(body.success, true, `login ${user}: ${body.error}`);
  return body.token;
}
const adminToken = await login('admin', 'admin-password');
const bobToken = await login('bob', 'bob-password');
const carolToken = await login('carol', 'carol-password');

async function api(token: string, method: string, path: string, body?: any): Promise<{ status: number; body: any }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json: any = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, body: json };
}

// ── Unshared session is inaccessible to bob/carol ──
{
  const list = await api(bobToken, 'GET', '/api/v1/sessions');
  assert.equal(list.body.success, true);
  assert.ok(!list.body.data.some((s: any) => s.id === ADMIN_ID), 'unshared session visible in list');
  const hist = await api(bobToken, 'GET', `/api/v1/sessions/${ADMIN_ID}/history`);
  assert.equal(hist.status, 404, 'unshared history must 404');
  const boot = await api(bobToken, 'GET', `/api/v1/bootstrap?sessionId=${ADMIN_ID}`);
  assert.equal(boot.body.data?.sessionState ?? null, null, 'unshared bootstrap leaked session state');
  assert.ok(!JSON.stringify(boot.body).includes('admin private message'), 'unshared content leaked');
  const chat = await api(bobToken, 'POST', '/api/v1/session/chat', { sessionId: ADMIN_ID, message: 'sneak' });
  assert.equal(chat.body.success, false, 'unshared chat accepted');
  const shareGet = await api(bobToken, 'GET', `/api/v1/session/share?sessionId=${ADMIN_ID}`);
  assert.equal(shareGet.body.success, false);
  const sharePut = await api(bobToken, 'PUT', '/api/v1/session/share', { sessionId: ADMIN_ID, users: ['bob'] });
  assert.equal(sharePut.body.success, false, 'non-owner shared a session');
  const asset = await fetch(`${base}/api/v1/images/${imgName}?sessionId=${ADMIN_ID}`, { headers: { Authorization: `Bearer ${bobToken}` } });
  assert.equal(asset.status, 404, 'unshared asset reachable');
}

// ── Owner shares; nonexistent/valid usernames produce identical responses ──
{
  const one = await api(adminToken, 'PUT', '/api/v1/session/share', { sessionId: ADMIN_ID, users: ['carol', 'nobody-here', 'bob', 'admin', 'bad name!'] });
  assert.equal(one.body.success, true);
  assert.deepEqual(one.body.data, { owner: 'admin', participants: ['carol', 'nobody-here', 'bob'] }, 'no existence error/list, owner/invalid dropped');
  assert.deepEqual(Object.keys(one.body.data).sort(), ['owner', 'participants'], 'response must not leak granted/existence internals');
  const get = await api(adminToken, 'GET', `/api/v1/session/share?sessionId=${ADMIN_ID}`);
  assert.deepEqual(get.body.data.participants, ['carol', 'nobody-here', 'bob'], 'typed names echoed without existence check');
}

// ── Shared participants can list, read history (with author), bootstrap, chat ──
{
  const list = await api(bobToken, 'GET', '/api/v1/sessions');
  const entry = list.body.data.find((s: any) => s.id === ADMIN_ID);
  assert.ok(entry, 'shared session missing from bob list');
  assert.equal(entry.owner, 'admin');
  assert.equal(entry.shared, true);
  assert.equal(entry.cwd, null, 'shared list hides owner cwd');

  const hist = await api(bobToken, 'GET', `/api/v1/sessions/${ADMIN_ID}/history`);
  assert.equal(hist.body.success, true);
  const userMsg = hist.body.data.find((e: any) => e.role === 'user');
  assert.equal(userMsg?.text, 'admin private message');
  assert.equal(userMsg?.author, 'admin', 'author name did not survive history read');

  const boot = await api(bobToken, 'GET', `/api/v1/bootstrap?sessionId=${ADMIN_ID}`);
  assert.equal(boot.body.success, true);
  assert.equal(boot.body.data.sessionState.sessionId, ADMIN_ID);
  assert.equal(boot.body.data.sessionState.owner, 'admin');
  assert.equal(boot.body.data.sessionState.shared, true);
  assert.deepEqual(boot.body.data.extensions, [], 'owner extension data exposed to guest');
  assert.ok(boot.body.data.expired !== true);

  const asset = await fetch(`${base}/api/v1/images/${imgName}?sessionId=${ADMIN_ID}`, { headers: { Authorization: `Bearer ${bobToken}` } });
  assert.equal(asset.status, 200, 'shared history asset not served');

  const chat = await api(bobToken, 'POST', '/api/v1/session/chat', { sessionId: ADMIN_ID, message: 'hello people' });
  assert.equal(chat.body.success, true);
  assert.equal(chat.body.data.author, 'bob');
  assert.equal(chat.body.data.text, 'hello people');
  const chat2 = await api(carolToken, 'POST', '/api/v1/session/chat', { sessionId: ADMIN_ID, message: 'hi bob' });
  assert.equal(chat2.body.success, true);
  const boot2 = await api(bobToken, 'GET', `/api/v1/bootstrap?sessionId=${ADMIN_ID}`);
  assert.deepEqual(boot2.body.data.roomLog.map((m: any) => [m.author, m.text]), [['bob', 'hello people'], ['carol', 'hi bob']]);
  // Human chat must never be appended to pi's session file.
  const rawSession = readFileSync(adminFile, 'utf-8');
  assert.ok(!rawSession.includes('hello people'), 'human chat reached pi session history');
  const rawBob = readFileSync(bobFile, 'utf-8');
  assert.ok(!rawBob.includes('hello people'));
}

// ── Guest cannot call share management or owner-only session mutations ──
{
  const getShare = await api(bobToken, 'GET', `/api/v1/session/share?sessionId=${ADMIN_ID}`);
  assert.equal(getShare.status, 403, 'guest read share list');
  const putShare = await api(bobToken, 'PUT', '/api/v1/session/share', { sessionId: ADMIN_ID, users: ['bob'] });
  assert.equal(putShare.status, 403, 'guest changed share list');
  for (const [method, path, body] of [
    ['POST', '/api/v1/session/abort', { sessionId: ADMIN_ID }],
    ['POST', '/api/v1/session/restart', { sessionId: ADMIN_ID }],
    ['POST', '/api/v1/session/compact', { sessionId: ADMIN_ID }],
    ['PUT', '/api/v1/session/name', { sessionId: ADMIN_ID, name: 'pwned' }],
    ['PUT', '/api/v1/session/model', { sessionId: ADMIN_ID, provider: 'x', modelId: 'y' }],
    ['PUT', '/api/v1/session/persona', { sessionId: ADMIN_ID, personaId: null }],
    ['POST', '/api/v1/session/extension-ui', { sessionId: ADMIN_ID, id: 'x', confirmed: true }],
    ['PUT', '/api/v1/session/workdirs', { sessionId: ADMIN_ID, workdirs: [] }],
    ['POST', '/api/v1/agui/activity', { sessionId: ADMIN_ID, content: {} }],
    ['DELETE', `/api/v1/sessions/${ADMIN_ID}`, undefined],
  ] as const) {
    const r = await api(bobToken, method, path, body);
    assert.notEqual(r.body.success, true, `guest owner-only call succeeded: ${method} ${path}`);
  }
  // Guest cannot use the owner's session via the owner-only messaging links route.
  const links = await api(bobToken, 'PUT', '/api/v1/session/links', { sessionId: ADMIN_ID, peers: [] });
  assert.equal(links.body.success, true, 'links route only writes bob scope'); // must not touch admin links
  // Admin session was not renamed/mutated.
  const hist = await api(bobToken, 'GET', `/api/v1/sessions/${ADMIN_ID}/history`);
  assert.ok(!JSON.stringify(hist.body).includes('pwned'));
}

// ── Future account with previously-nonexistent shared name gets no access ──
{
  assert.equal(createUser({ username: 'nobody-here', password: 'nobody-password', role: 'chat', allowedDirs: [], mustChangePassword: false }), null);
  const nobodyToken = await login('nobody-here', 'nobody-password');
  const list = await api(nobodyToken, 'GET', '/api/v1/sessions');
  assert.ok(!list.body.data.some((s: any) => s.id === ADMIN_ID), 'future account inherited failed share');
  const hist = await api(nobodyToken, 'GET', `/api/v1/sessions/${ADMIN_ID}/history`);
  assert.equal(hist.status, 404);
}

// ── Revocation: bob loses access immediately; carol keeps it ──
{
  const beforeRevoke = await api(bobToken, 'GET', `/api/v1/sessions/${ADMIN_ID}/history`);
  assert.equal(beforeRevoke.body.success, true);
  const revoke = await api(adminToken, 'PUT', '/api/v1/session/share', { sessionId: ADMIN_ID, users: ['carol'] });
  assert.equal(revoke.body.success, true);
  const bobList = await api(bobToken, 'GET', '/api/v1/sessions');
  assert.ok(!bobList.body.data.some((s: any) => s.id === ADMIN_ID), 'revoked share still listed');
  const bobHist = await api(bobToken, 'GET', `/api/v1/sessions/${ADMIN_ID}/history`);
  assert.equal(bobHist.status, 404);
  const bobChat = await api(bobToken, 'POST', '/api/v1/session/chat', { sessionId: ADMIN_ID, message: 'after revoke' });
  assert.equal(bobChat.body.success, false);
  const bobAsset = await fetch(`${base}/api/v1/images/${imgName}?sessionId=${ADMIN_ID}`, { headers: { Authorization: `Bearer ${bobToken}` } });
  assert.equal(bobAsset.status, 404);
  const carolHist = await api(carolToken, 'GET', `/api/v1/sessions/${ADMIN_ID}/history`);
  assert.equal(carolHist.body.success, true);
  const adminFileStill = readFileSync(adminFile, 'utf-8');
  assert.ok(adminFileStill.includes('admin private message'));
  assert.ok(!adminFileStill.includes('after revoke'));
}

// ── Owner empty share list stops all guest access ──
{
  const clear = await api(adminToken, 'PUT', '/api/v1/session/share', { sessionId: ADMIN_ID, users: [] });
  assert.equal(clear.body.success, true);
  assert.deepEqual(clear.body.data.participants, []);
  const carolHist = await api(carolToken, 'GET', `/api/v1/sessions/${ADMIN_ID}/history`);
  assert.equal(carolHist.status, 404);
  const adminGet = await api(adminToken, 'GET', `/api/v1/session/share?sessionId=${ADMIN_ID}`);
  assert.deepEqual(adminGet.body.data.participants, []);
}

// Share sidecars live under the owner env, never exposed as owner files.
assert.ok(existsSync(join(getPiEnvDir('admin'), 'session-chat', `${ADMIN_ID}.jsonl`)));
rmSync(root, { recursive: true, force: true });
console.log('session-sharing.integration.check: OK');
process.exit(0);
