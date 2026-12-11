// Self-check: impersonation is admin-only, memory-only and bound to the
// admin's own login token; the impersonated request resolves to the target
// user (so role checks and per-user stores apply to them), and revoking,
// demoting or deleting either side ends the grant immediately.
// Run: npx tsx src/backend/auth-impersonation.check.ts
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'autere-impersonation-check-'));
process.env.AUTERE_DIR = join(dir, 'state');
process.env.AUTERE_PI_ENVS_DIR = join(dir, 'pi-envs');

const { initUserRegistry, createUser, updateUser, deleteUser } = await import('./users.js');
const {
  addAuthToken, removeAuthToken, getUser, getUserRole, getImpersonation,
  createImpersonation, stopImpersonation, getTokenFromRequest,
} = await import('./auth.js');

initUserRegistry({ adminPassword: 'adminpass' });
assert.equal(createUser({ username: 'bob', password: 'password1', role: 'chat', allowedDirs: [] }), null);
assert.equal(createUser({ username: 'carol', password: 'password1', role: 'control', allowedDirs: [] }), null);
assert.equal(createUser({ username: 'second-admin', password: 'password1', role: 'admin', allowedDirs: [] }), null);

let ADMIN = 'admin-token';
addAuthToken(ADMIN, 'admin');

type Cookies = Record<string, string>;
const req = (cookies: Cookies = {}) => ({
  headers: { cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') },
}) as any;

const start = (token: string, target: string) => createImpersonation(req({ 'autere-token': token }), target);
const grantOf = (started: any) => started.token as string;

// ── admin can impersonate a registered, different user ──
const started = start(ADMIN, 'bob');
assert.ok(!('error' in started), 'an admin must be able to impersonate');
const grant = grantOf(started);
const asBob = req({ 'autere-token': ADMIN, 'autere-impersonate': grant });
assert.equal(getUser(asBob), 'bob', 'impersonated requests resolve to the target');
assert.deepEqual(getImpersonation(asBob), { admin: 'admin', target: 'bob' });
assert.equal(getUserRole(getUser(asBob)!), 'chat', 'role checks use the TARGET role');
const stateKey = getTokenFromRequest(asBob)!;
assert.ok(stateKey.startsWith('impersonation:'), 'impersonated state gets its own key');
assert.ok(!stateKey.includes(ADMIN), "the admin's token must never leak into the target's env files");

// ── the grant is worthless without the admin's own live session ──
assert.equal(getUser(req({ 'autere-impersonate': grant })), null);
assert.equal(getImpersonation(req({ 'autere-impersonate': grant })), null);
addAuthToken('bob-token', 'bob');
const bobWithGrant = req({ 'autere-token': 'bob-token', 'autere-impersonate': grant });
assert.equal(getUser(bobWithGrant), 'bob', "another user's token does not inherit the grant");
assert.equal(getImpersonation(bobWithGrant), null);

// ── non-admins can never start one ──
for (const [token, target] of [['bob-token', 'carol'], ['carol-token', 'bob']] as const) {
  addAuthToken(token, token === 'bob-token' ? 'bob' : 'carol');
  const denied = start(token, target);
  assert.ok('error' in denied, `${token} must not be able to impersonate`);
  assert.equal((denied as any).status, 403);
}

// ── input guards ──
assert.ok('error' in start(ADMIN, 'nobody'), 'unknown users cannot be impersonated');
assert.ok('error' in start(ADMIN, 'admin'), 'impersonating yourself is pointless');
assert.ok('error' in start(ADMIN, ''), 'an empty target must be rejected');

// ── no nesting: start is refused while a grant is active ──
const nested = createImpersonation(asBob, 'carol');
assert.ok('error' in nested);
assert.equal((nested as any).status, 409);

// ── revoking the admin token ends the grant (a login token is never reused) ──
removeAuthToken(ADMIN);
assert.equal(getUser(asBob), null);
addAuthToken('admin-token-2', 'admin');
ADMIN = 'admin-token-2';
assert.equal(getUser(req({ 'autere-token': 'admin-token-2', 'autere-impersonate': grant })), 'admin');
assert.equal(getImpersonation(req({ 'autere-token': 'admin-token-2', 'autere-impersonate': grant })), null, 'a grant cannot survive a new login');

// ── demoting the admin ends the grant ──
const grant2 = grantOf(start(ADMIN, 'carol'));
const asCarol = req({ 'autere-token': ADMIN, 'autere-impersonate': grant2 });
assert.equal(getUser(asCarol), 'carol');
assert.equal(await updateUser('second-admin', 'admin', { role: 'chat' }), null);
assert.equal(getUser(asCarol), 'admin', 'a demoted admin loses impersonation immediately');
assert.equal(getImpersonation(asCarol), null);
assert.equal(await updateUser('second-admin', 'admin', { role: 'admin' }), null);
assert.equal(getImpersonation(asCarol), null, 'the dropped grant stays dropped');

// ── deleting the target ends the grant ──
const grant3 = grantOf(start(ADMIN, 'carol'));
const asCarol3 = req({ 'autere-token': ADMIN, 'autere-impersonate': grant3 });
assert.equal(getUser(asCarol3), 'carol');
assert.equal(deleteUser('admin', 'carol'), null);
assert.equal(getUser(asCarol3), 'admin');
assert.equal(getImpersonation(asCarol3), null);

// ── stopping returns to the admin; only the active grant is dropped ──
const grant4 = grantOf(start(ADMIN, 'bob'));
const asBob4 = req({ 'autere-token': ADMIN, 'autere-impersonate': grant4 });
assert.equal(getUser(asBob4), 'bob');
assert.equal(stopImpersonation(asBob4), true);
assert.equal(getUser(asBob4), 'admin');
assert.equal(getImpersonation(asBob4), null);
assert.equal(stopImpersonation(asBob4), false, 'stopping twice is a no-op');

// ── sanity: an admin request with no grant is unaffected ──
assert.equal(getUser(req({ 'autere-token': ADMIN })), 'admin');
assert.equal(getImpersonation(req({ 'autere-token': ADMIN })), null);

console.log('auth-impersonation.check: ok');
