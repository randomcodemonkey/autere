/** Spawn opts: partial persists merge, so the per-session model survives
 *  workdir updates (and vice versa) and a file-less session keeps its label
 *  across a workdir respawn. Run: npx tsx src/backend/spawn-opts.check.ts */
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'autere-spawn-'));
process.env.AUTERE_DIR = join(root, 'autere');
process.env.AUTERE_PI_ENVS_DIR = join(root, 'pi-envs');
mkdirSync(join(root, 'pi-envs', 'alice'), { recursive: true });

const { ProcessManager, spawnOpts } = await import('./process-manager.js');
const { sandboxContainerName } = await import('./rpc-client.js');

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

rmSync(root, { recursive: true, force: true });
console.log('spawn-opts.check: OK');
