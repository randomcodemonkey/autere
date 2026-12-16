/** Agent-created sessions may only reuse the requesting session's workdirs. */
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'autere-agent-workdirs-'));
process.env.AUTERE_DIR = join(root, 'state');
process.env.AUTERE_PI_ENVS_DIR = join(root, 'envs');
process.env.AUTERE_USERS_FILE = join(root, 'users.json');

const { initUserRegistry, updateUser } = await import('./users.js');
const { workdirsForActor } = await import('./session-workdirs.js');

initUserRegistry({ adminPassword: 'admin-password' });
const allowed = join(root, 'allowed');
const repo = join(allowed, 'repo');
const sub = join(repo, 'sub');
const other = join(allowed, 'other');
mkdirSync(sub, { recursive: true });
mkdirSync(other, { recursive: true });
await updateUser('admin', { allowedDirs: [{ path: allowed, access: 'rw' }] });

const actor = [repo];
assert.deepStrictEqual(workdirsForActor('admin', [], actor), { workdirs: [repo] }, 'empty inherits the requesting session workdirs');
assert.deepStrictEqual(workdirsForActor('admin', [repo, repo], actor), { workdirs: [repo] }, 'allowed workdir accepted and deduped');
const outside = workdirsForActor('admin', [other], actor);
assert.strictEqual(outside.status, 403);
assert.match(outside.error || '', /not one of the requesting session's workdirs/, 'other allowed dir is still rejected');
const nested = workdirsForActor('admin', [sub], actor);
assert.strictEqual(nested.status, 403, 'a subdirectory is not a requesting-session workdir');
const empty = workdirsForActor('admin', [''], actor);
assert.strictEqual(empty.status, 400, 'empty workdir entry rejected');
assert.strictEqual(workdirsForActor('admin', [], []).workdirs, undefined, 'host requesting session inherits no workdirs');

rmSync(root, { recursive: true, force: true });
console.log('session-workdirs.check: OK');
