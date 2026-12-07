/** readSessionUsage: incremental aggregate must equal a full parse after
 *  appends, handle partial trailing lines, non-ASCII text and re-pricing.
 *  Run: npx tsx src/backend/session-usage.check.ts */
import assert from 'node:assert';
import { appendFileSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readSessionUsage } from './utils.js';

const dir = mkdtempSync(join(tmpdir(), 'autere-usage-'));
const file = join(dir, 'session.jsonl');
const copy = join(dir, 'copy.jsonl');
const line = (entry: any) => JSON.stringify(entry) + '\n';
const header = { type: 'session', id: 'x', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp' };
const assistant = (model: string, usage: any) => ({ type: 'message', message: { role: 'assistant', model, usage } });
const toolResult = (usage: any) => ({ type: 'message', message: { role: 'toolResult', usage } });
const priced = (m: string | undefined, u: any) => (m === 'a' ? 1 : 2) * (u.input + u.output);

const initial = [
  header,
  assistant('a', { input: 100, output: 10, cost: { total: 0.5 } }), // pi-priced
  assistant('b', { input: 200, output: 20 }),                     // user-priced
  { type: 'compaction', usage: { input: 50, output: 5 } },        // at model b
  toolResult({ input: 7, output: 0 }),                            // tokens only
  { type: 'session_info', name: 'n\u00e4me' },                    // non-ASCII, ignored
  assistant('a', { input: 300, output: 30, cost: { total: 0 } }), // pi cost 0 -> priced
];

writeFileSync(file, initial.map(line).join(''));
const first = readSessionUsage(file, priced);
const expected = {
  tokens: { input: 100 + 200 + 50 + 7 + 300, output: 10 + 20 + 5 + 30, cacheRead: 0, cacheWrite: 0 },
  messageCount: 4,
  requestCount: 3,
  cost: 0.5 + priced('b', { input: 200, output: 20 }) + priced('b', { input: 50, output: 5 }) + priced('a', { input: 300, output: 30 }),
};
assert.deepStrictEqual(first, expected, `initial parse: ${JSON.stringify(first)}`);

// Pricing is applied on read, not cached: changed rates change the cost only
// (linear per-token pricing sums per model exactly as per record did)
const repriced = readSessionUsage(file, (m, u) => 2 * priced(m, u));
assert.strictEqual(repriced.cost, 0.5 + 2 * (expected.cost - 0.5), 'cost re-priced');
assert.deepStrictEqual(repriced.tokens, first.tokens, 'tokens unchanged by pricing');

// Append in two steps, one of them cut mid-line: the partial line is not
// counted until it is complete, and the incremental result equals a fresh parse.
appendFileSync(file, line(assistant('b', { input: 400, output: 40 })));
const half = line(assistant('a', { input: 900, output: 90, cost: { total: 1.25 } }));
appendFileSync(file, half.slice(0, 20));
const mid = readSessionUsage(file, priced);
assert.strictEqual(mid.requestCount, 4, 'partial trailing line ignored');
appendFileSync(file, half.slice(20));
const after = readSessionUsage(file, priced);
copyFileSync(file, copy);
const fresh = readSessionUsage(copy, priced);
assert.deepStrictEqual(after, fresh, 'incremental equals full parse');
assert.strictEqual(after.requestCount, 5);
assert.strictEqual(after.cost, expected.cost + priced('b', { input: 400, output: 40 }) + 1.25);

// Truncated/rewritten file: the cache must not reuse the old aggregate
writeFileSync(file, line(header) + line(assistant('a', { input: 5, output: 5, cost: { total: 0.1 } })));
assert.deepStrictEqual(readSessionUsage(file, priced), {
  tokens: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
  messageCount: 1,
  requestCount: 1,
  cost: 0.1,
});

rmSync(dir, { recursive: true, force: true });
console.log('session-usage.check: OK');
