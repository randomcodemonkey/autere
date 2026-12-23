/** Session sharing ACL: explicit grants only, no username-existence oracle. */
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'autere-shares-'));
process.env.AUTERE_DIR = join(root, 'autere');
process.env.AUTERE_PI_ENVS_DIR = join(root, 'pi-envs');
process.env.AUTERE_USERS_FILE = join(root, 'users.json');

const { initUserRegistry, createUser } = await import('./users.js');
initUserRegistry({ adminPassword: 'admin-password' });
assert.equal(createUser({ username: 'bob', password: 'bob-password', role: 'chat', allowedDirs: [] }), null);
assert.equal(createUser({ username: 'carol', password: 'carol-password', role: 'chat', allowedDirs: [] }), null);

const {
  setSessionShare, getSessionShare, sessionParticipants, canAccessSession,
  sharedSessionsFor, forgetSessionShare, forgetUserShares, reloadSessionShares,
} = await import('./session-shares.js');

const OWNER = 'admin';
const SID = 'aaaa1111-0000';
const FILE = '/x/sessions/aaaa1111-0000.jsonl';

// ── explicit grants only ──
assert.equal(canAccessSession('bob', OWNER, SID, FILE), false, 'unshared session must be inaccessible');
assert.equal(canAccessSession(OWNER, OWNER, SID, FILE), true, 'owner always has access');
assert.equal(canAccessSession('anonymous', OWNER, SID, FILE), false);

const created = setSessionShare(OWNER, SID, FILE, ['bob', 'ghost', 'carol', 'admin', 'x', 'bad name!']);
assert.equal(created.ok, true);
if (!created.ok) throw new Error('share failed');
// Existing and non-existent usernames look identical in the stored/returned
// participant list (no "no such user" error, no user list).
assert.deepEqual(created.record?.participants, ['bob', 'ghost', 'carol'], 'valid names kept, owner/invalid dropped');
assert.equal(canAccessSession('bob', OWNER, SID, FILE), true);
assert.equal(canAccessSession('carol', OWNER, SID, FILE), true);
assert.equal(canAccessSession('ghost', OWNER, SID, FILE), false, 'non-existent user gets no access');

// A later account with a previously non-existent shared name must NOT inherit
// the failed share ("if it does not exist nothing happens").
assert.equal(createUser({ username: 'ghost', password: 'ghost-password', role: 'chat', allowedDirs: [] }), null);
assert.equal(canAccessSession('ghost', OWNER, SID, FILE), false, 'later-created account must not inherit old share');
assert.deepEqual(sharedSessionsFor('ghost'), []);
// Re-sharing now that the account exists grants it.
const reShare = setSessionShare(OWNER, SID, FILE, ['bob', 'ghost']);
assert.equal(reShare.ok, true);
assert.equal(canAccessSession('ghost', OWNER, SID, FILE), true, 're-share after existence grants access');

// No oracle in the response: the participant list echoes typed names equally.
const oracleA = setSessionShare(OWNER, 'oracle-a', null, ['bob']);
const oracleB = setSessionShare(OWNER, 'oracle-b', null, ['definitely-not-a-user']);
assert.equal(oracleA.ok, true);
assert.equal(oracleB.ok, true);
if (oracleA.ok && oracleB.ok) {
  assert.deepEqual(oracleA.record?.participants, ['bob']);
  assert.deepEqual(oracleB.record?.participants, ['definitely-not-a-user']);
  assert.deepEqual(Object.keys(oracleA.record ?? {}).sort(), Object.keys(oracleB.record ?? {}).sort());
}

// ── reverse lookup and isolation ──
assert.ok(sharedSessionsFor('bob').some((r) => r.owner === OWNER && r.sessionId === SID));
assert.ok(!sharedSessionsFor('bob').some((r) => r.owner === 'carol'));
assert.ok(!sharedSessionsFor(OWNER).some((r) => r.owner === OWNER && r.sessionId === SID), 'owner does not list own share as shared-with-me');

// Session-id drift: lookup by the stable session file still resolves.
assert.equal(canAccessSession('bob', OWNER, 'drifted-id', FILE), true, 'sessionFile alias lookup');
assert.deepEqual(sessionParticipants(OWNER, SID, FILE).sort(), ['bob', 'ghost']);

// Replacing the list revokes removed users; emptying removes the record.
const replaced = setSessionShare(OWNER, SID, FILE, ['carol']);
assert.equal(replaced.ok, true);
assert.equal(canAccessSession('bob', OWNER, SID, FILE), false, 'removed participant lost access');
assert.equal(canAccessSession('carol', OWNER, SID, FILE), true);
const emptied = setSessionShare(OWNER, SID, FILE, []);
assert.equal(emptied.ok, true);
assert.equal(getSessionShare(OWNER, SID, FILE), null);
assert.equal(canAccessSession('carol', OWNER, SID, FILE), false);

// ── validation ──
assert.equal(setSessionShare(OWNER, SID, FILE, 'not-an-array').ok, false);
assert.equal(setSessionShare(OWNER, SID, FILE, Array.from({ length: 51 }, (_, i) => `user${i}`)).ok, false);
assert.equal(setSessionShare(OWNER, 'bad id with spaces', FILE, ['bob']).ok, false);

// ── persistence + cleanup ──
setSessionShare(OWNER, SID, FILE, ['bob']);
reloadSessionShares();
assert.equal(canAccessSession('bob', OWNER, SID, FILE), true, 'ACL persisted to disk');
forgetSessionShare(OWNER, SID, FILE);
assert.equal(canAccessSession('bob', OWNER, SID, FILE), false, 'deleted session share dropped');

setSessionShare(OWNER, SID, FILE, ['bob', 'carol']);
forgetUserShares('bob');
assert.equal(canAccessSession('bob', OWNER, SID, FILE), false, 'deleted user grant removed');
assert.equal(canAccessSession('carol', OWNER, SID, FILE), true, 'other grant preserved');

// Cross-owner records stay isolated by owner.
setSessionShare('bob', SID, '/x/bob-file.jsonl', ['carol']);
assert.equal(canAccessSession('carol', 'bob', SID, '/x/bob-file.jsonl'), true);
assert.equal(canAccessSession('carol', OWNER, SID, FILE), true);
assert.equal(canAccessSession('bob', OWNER, SID, FILE), false, 'no grant on the other owner');
setSessionShare('bob', SID, '/x/bob-file.jsonl', []);
assert.equal(canAccessSession('carol', 'bob', SID, '/x/bob-file.jsonl'), false);
assert.equal(canAccessSession('carol', OWNER, SID, FILE), true, 'removing one owner share leaves the other intact');

rmSync(root, { recursive: true, force: true });
console.log('session-shares.check: OK');
