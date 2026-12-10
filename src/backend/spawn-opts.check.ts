/** Spawn opts: partial persists merge, so the per-session model survives
 *  workdir updates (and vice versa) and a file-less session keeps its label
 *  across a workdir respawn. Run: npx tsx src/backend/spawn-opts.check.ts */
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'autere-spawn-'));
process.env.AUTERE_DIR = join(root, 'autere');
process.env.AUTERE_PI_ENVS_DIR = join(root, 'pi-envs');
mkdirSync(join(root, 'pi-envs', 'alice'), { recursive: true });

const { ProcessManager, spawnOpts } = await import('./process-manager.js');
const { sandboxContainerName } = await import('./rpc-client.js');
const { createSessionStub } = await import('./sessions.js');
// The stub hardcodes pi's session file format version (the runtime pi is a
// global CLI; importing the devDependency in backend code breaks the image).
const { CURRENT_SESSION_VERSION } = await import('@earendil-works/pi-coding-agent');

const pm = new ProcessManager({});
const file = '/sessions/s1.jsonl';

pm.persistSpawnOpts('alice', file, { cwd: '/work', workdirs: ['/work'] });
pm.persistSpawnOpts('alice', file, { model: 'openai/gpt-5' });
pm.persistSpawnOpts('alice', file, { cwd: '/other' });

assert.deepStrictEqual(spawnOpts('alice', file), {
  cwd: '/other',
  workdirs: ['/work'],
  model: 'openai/gpt-5',
}, 'each partial persist keeps the other fields');

// A label persists like any other field and is cleared by an explicit empty.
pm.persistSpawnOpts('alice', file, { sessionName: 'Refactor auth' });
assert.strictEqual(spawnOpts('alice', file).sessionName, 'Refactor auth');
pm.persistSpawnOpts('alice', file, { sessionName: undefined });
assert.strictEqual(spawnOpts('alice', file).sessionName, undefined, 'cleared label survives the merge');

// Container name derives from the label; free text is sanitized and a session
// file suffix keeps sessions with the same label apart.
assert.strictEqual(sandboxContainerName('[ui] - 8.12.2026 14:51', null), 'autere-ui-8-12-2026-14-51');
assert.strictEqual(
  sandboxContainerName('Refactor auth', '/s/2026-01-01T00-00-00-000Z_01a25623-2b76-7762-8aab-b101d67a8c4a.jsonl'),
  'autere-refactor-auth-d67a8c4a');
assert.strictEqual(sandboxContainerName(undefined, file), undefined, 'unnamed session keeps docker\'s generated name');
assert.strictEqual(sandboxContainerName('   ', file), undefined);

// A respawned, still message-less session keeps its pi session id: the stub
// header pins the id from the file name (pi invents a fresh one otherwise)
// and carries the label.
const stubFile = join(root, 'sessions', '--work--', '2026-01-01T00-00-00-000Z_01a25623-2b76-7762-8aab-b101d67a8c4a.jsonl');
assert.ok(createSessionStub(stubFile, 'Named', '/home/autere/work/x'), 'stub written');
const stubLines = readFileSync(stubFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
assert.strictEqual(stubLines[0].type, 'session');
assert.strictEqual(stubLines[0].id, '01a25623-2b76-7762-8aab-b101d67a8c4a');
assert.strictEqual(stubLines[0].cwd, '/home/autere/work/x');
assert.strictEqual(stubLines[0].version, CURRENT_SESSION_VERSION, 'bump SESSION_FILE_VERSION in sessions.ts');
assert.strictEqual(stubLines[1].type, 'session_info');
assert.strictEqual(stubLines[1].name, 'Named');
assert.ok(createSessionStub(stubFile, 'Second'), 'existing file is not an error');
assert.strictEqual(JSON.parse(readFileSync(stubFile, 'utf-8').split('\n')[1]).name, 'Named', 'an existing session file is never overwritten');
assert.strictEqual(createSessionStub(join(root, 'sessions', 'no-id.jsonl'), 'x'), false, 'no id in the name = no stub (caller falls back to --name)');

rmSync(root, { recursive: true, force: true });
console.log('spawn-opts.check: OK');
