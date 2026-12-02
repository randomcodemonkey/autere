/** Spawn opts: partial persists merge, so the per-session model survives
 *  workdir updates (and vice versa). Run: npx tsx src/backend/spawn-opts.check.ts */
import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'autere-spawn-'));
process.env.AUTERE_DIR = join(root, 'autere');
process.env.AUTERE_PI_ENVS_DIR = join(root, 'pi-envs');
mkdirSync(join(root, 'pi-envs', 'alice'), { recursive: true });

const { ProcessManager, spawnOpts } = await import('./process-manager.js');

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

rmSync(root, { recursive: true, force: true });
console.log('spawn-opts.check: OK');
