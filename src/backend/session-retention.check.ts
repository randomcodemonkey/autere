/** Retention: stale session files move to deleted-sessions, fresh and
 *  in-use ones stay put, and the archived file keeps its name. */
import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const envRoot = mkdtempSync(join(tmpdir(), 'autere-retention-'));
process.env.AUTERE_PI_ENVS_DIR = envRoot;

const { archiveOldSessions, sessionIdFromFile } = await import('./session-retention.js');

const sessionsDir = join(envRoot, 'admin', 'sessions', '--work--');
const deletedDir = join(envRoot, 'admin', 'deleted-sessions');
mkdirSync(sessionsDir, { recursive: true });

const daysAgo = (name: string, days: number): string => {
  const file = join(sessionsDir, name);
  writeFileSync(file, '{"type":"session"}\n');
  const ts = Date.now() / 1000 - days * 86400;
  utimesSync(file, ts, ts);
  return file;
};

const oldFile = daysAgo('2026-01-01T00-00-00-000Z_01a0old.jsonl', 40);
const freshFile = daysAgo('2026-01-02T00-00-00-000Z_01a0new.jsonl', 1);
const busyFile = daysAgo('2026-01-03T00-00-00-000Z_01a0busy.jsonl', 40);

assert.equal(sessionIdFromFile(oldFile), '01a0old');

const archived = archiveOldSessions('admin', 30, new Set([busyFile]));

assert.deepEqual(archived, ['01a0old'], 'only the stale, unused session is archived');
assert.ok(!existsSync(oldFile), 'archived file left the sessions dir');
assert.ok(existsSync(join(deletedDir, '2026-01-01T00-00-00-000Z_01a0old.jsonl')), 'archived file landed in deleted-sessions');
assert.ok(existsSync(freshFile), 'fresh session was archived');
assert.ok(existsSync(busyFile), 'in-use session was archived');

rmSync(envRoot, { recursive: true, force: true });
console.log('session-retention.check: OK');
