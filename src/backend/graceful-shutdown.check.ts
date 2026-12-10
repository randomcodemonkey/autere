// Self-check: graceful shutdown records only mid-turn sessions, removes the
// record when read, resumes them at boot, and never retries a broken session
// forever.
// Run: npx tsx src/backend/graceful-shutdown.check.ts
import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'autere-graceful-'));
process.env.AUTERE_DIR = join(root, 'state');
process.env.AUTERE_USERS_FILE = join(root, 'users.json');

const { SHUTDOWN_STATE_FILE, interruptedFrom, recordInterruptedSessions, notifyShutdown, resumeInterruptedSessions, beginShutdown } =
  await import('./graceful-shutdown.js');
const { initUserRegistry } = await import('./users.js');
initUserRegistry({ adminPassword: 'check-password' });

const now = 1_700_000_000_000;
const sessionFile = join(root, 'sessions', 'abc.jsonl');
mkdirSync(join(root, 'sessions'), { recursive: true });
writeFileSync(sessionFile, '');

const fake = (over: any = {}) => ({
  user: 'admin',
  isBusy: true,
  routedSessionFile: () => sessionFile,
  state: { sessionState: { sessionName: 'work' } },
  ...over,
});

// Only mid-turn sessions with a file are recorded.
assert.deepStrictEqual(interruptedFrom([fake({ isBusy: false })], now), []);
assert.deepStrictEqual(interruptedFrom([fake({ routedSessionFile: () => null })], now), []);
assert.deepStrictEqual(interruptedFrom([fake()], now), [
  { user: 'admin', sessionFile, sessionName: 'work', at: now },
]);

// record -> persisted before any waiting.
const record = recordInterruptedSessions({
  allSessions: () => [fake(), fake({ isBusy: false })],
  get: () => undefined,
  getOrCreate: async () => { throw new Error('unused'); },
});
assert.equal(record.length, 1);
assert.equal(JSON.parse(readFileSync(SHUTDOWN_STATE_FILE, 'utf-8')).length, 1, 'record must be on disk');

// Nothing mid-turn: no file left behind.
rmSync(SHUTDOWN_STATE_FILE, { force: true });
assert.deepStrictEqual(recordInterruptedSessions({ allSessions: () => [fake({ isBusy: false })], get: () => undefined, getOrCreate: async () => { throw new Error('unused'); } }), []);
assert.equal(existsSync(SHUTDOWN_STATE_FILE), false, 'empty record must not be written');

// Stop notices go out only to sessions still in the process manager.
const steered: string[] = [];
await notifyShutdown(record, {
  allSessions: () => [],
  get: (user) => (user === 'admin'
    ? { rpc: { steer: async (t: string) => { steered.push(t); }, prompt: async () => {} }, addUserEntry: () => true }
    : undefined),
  getOrCreate: async () => { throw new Error('unused'); },
}, 50);
assert.equal(steered.length, 1);
assert.ok(steered[0].includes('shutting down'), 'stop notice text');

// A hung steer must not hold shutdown past the wait budget.
const started = Date.now();
await notifyShutdown(record, {
  allSessions: () => [],
  get: () => ({ rpc: { steer: () => new Promise<void>(() => {}), prompt: async () => {} }, addUserEntry: () => true }),
  getOrCreate: async () => { throw new Error('unused'); },
}, 50);
assert.ok(Date.now() - started < 1000, 'notifyShutdown must time out');

// Boot resumes: prompt + history entry, record consumed.
writeFileSync(SHUTDOWN_STATE_FILE, JSON.stringify(record));
const prompts: string[] = [];
const entries: string[] = [];
const runtime = { rpc: { steer: async () => {}, prompt: async (t: string) => { prompts.push(t); } }, addUserEntry: (t: string) => { entries.push(t); return true; } };
let spawned = 0;
const pm: any = { allSessions: () => [], get: () => undefined, getOrCreate: async () => { spawned++; return runtime; } };
await resumeInterruptedSessions(pm);
assert.equal(spawned, 1);
assert.equal(prompts.length, 1);
assert.ok(prompts[0].includes('restarted'), 'resume text');
assert.deepStrictEqual(entries, prompts, 'resume message is committed to history');
assert.equal(existsSync(SHUTDOWN_STATE_FILE), false, 'record is consumed by the resume');

// Missing file / unknown user are dropped, not retried.
writeFileSync(SHUTDOWN_STATE_FILE, JSON.stringify([
  { user: 'admin', sessionFile: join(root, 'gone.jsonl'), at: now },
  { user: 'nobody', sessionFile, at: now },
]));
await resumeInterruptedSessions(pm);
assert.equal(spawned, 1, 'nothing spawns for skipped records');
assert.equal(existsSync(SHUTDOWN_STATE_FILE), false);

// A broken session is retried, then given up on.
let failures = 0;
const failing: any = { allSessions: () => [], get: () => undefined, getOrCreate: async () => { failures++; throw new Error('spawn failed'); } };
for (let i = 0; i < 3; i++) {
  if (i === 0) writeFileSync(SHUTDOWN_STATE_FILE, JSON.stringify([{ user: 'admin', sessionFile, at: now }]));
  await resumeInterruptedSessions(failing);
  if (i < 2) assert.equal(existsSync(SHUTDOWN_STATE_FILE), true, `attempt ${i + 1} must be retried`);
}
assert.equal(existsSync(SHUTDOWN_STATE_FILE), false, 'attempt 3 must not be retried again');
assert.equal(failures, 3);

// A corrupt record is ignored, not fatal.
writeFileSync(SHUTDOWN_STATE_FILE, 'not json');
await resumeInterruptedSessions(failing);
assert.equal(existsSync(SHUTDOWN_STATE_FILE), false);

// Once shutdown starts, a boot resume must not spawn (that race spawned a pi
// process the terminate pass had already walked past, so autere never exited).
writeFileSync(SHUTDOWN_STATE_FILE, JSON.stringify([{ user: 'admin', sessionFile, at: now }]));
beginShutdown();
const spawnedBefore = spawned;
await resumeInterruptedSessions(pm);
assert.equal(spawned, spawnedBefore, 'resume must not spawn while shutting down');
assert.equal(existsSync(SHUTDOWN_STATE_FILE), true, 'record survives for the next boot');

console.log('graceful-shutdown.check: OK');
