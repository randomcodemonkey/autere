// Self-check: scripted tools — parameter resolution from the toolCall
// signature, storage CRUD, and the jailed runner (arguments arrive, the
// result comes back, fs/network/child processes are denied, timeouts kill).
// Run: npx tsx src/backend/scripted-tools.check.ts
import assert from 'node:assert';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function existsSyncOk(path: string, expected: boolean, message: string): void {
  assert.equal(existsSync(path), expected, `${message} (${path})`);
}

const dir = mkdtempSync(join(tmpdir(), 'autere-scripted-tools-check-'));
process.env.AUTERE_DIR = join(dir, 'state');

const {
  listTools, getTool, saveTool, deleteTool, parseToolParams, validateToolInput, runScriptedTool,
  DEFAULT_TOOL_TIMEOUT_MS, MAX_TOOL_TIMEOUT_MS,
} = await import('./scripted-tools.js');

// ── Parameter resolution ──
assert.deepEqual(parseToolParams('function toolCall(a, b = 2) { return a + b; }').params, [
  { name: 'a', required: true },
  { name: 'b', required: false },
]);
assert.deepEqual(parseToolParams('const toolCall = async (x) => x').params, [{ name: 'x', required: true }]);
assert.deepEqual(parseToolParams('const toolCall = x => x').params, [{ name: 'x', required: true }]);
assert.ok(parseToolParams('function somethingElse() {}').error, 'missing toolCall must be rejected');
assert.ok(parseToolParams('function toolCall({ a }) {}').error, 'destructuring must be rejected');
assert.ok(parseToolParams('function toolCall(...rest) {}').error, 'rest arguments must be rejected');
assert.ok(parseToolParams('function toolCall(a, a) {}').error, 'duplicate parameters must be rejected');

// ── Validation + storage ──
assert.ok(validateToolInput({ name: 'a b', description: 'd', script: 'function toolCall() {}' }), 'bad name rejected');
assert.ok(validateToolInput({ name: 'x', description: '', script: 'function toolCall() {}' }), 'empty description rejected');
assert.ok(validateToolInput({ name: 'x', description: 'd', script: 'function toolCall() {}', timeoutMs: MAX_TOOL_TIMEOUT_MS + 1 }), 'timeout over the cap rejected');
assert.ok(validateToolInput({ name: 'x', description: 'd', script: 'function toolCall() {}', allowFs: 'yes' }), 'non-boolean allowFs rejected');
assert.ok(validateToolInput({ name: 'x', description: 'd', script: 'function toolCall() {}', allowNet: 1 }), 'non-boolean allowNet rejected');
assert.equal(validateToolInput({ name: 'x', description: 'd', script: 'function toolCall() {}', allowFs: true, allowNet: true }), null);
assert.equal(validateToolInput({ name: 'x', description: 'd', script: 'function toolCall(a = 1) {}', timeoutMs: 1000 }), null);

const created = saveTool({ name: 'add', description: 'add two numbers', script: 'function toolCall(a, b) { return a + b; }' }, 'admin');
assert.equal(created.created, true);
assert.equal(created.tool.enabled, true);
assert.equal(created.tool.timeoutMs, DEFAULT_TOOL_TIMEOUT_MS);
assert.equal(created.tool.allowFs, false, 'fs access defaults to off');
assert.equal(created.tool.allowNet, false, 'network access defaults to off');
assert.deepEqual(created.tool.params.map((p) => p.name), ['a', 'b']);

const updated = saveTool({ name: 'add', description: 'add', enabled: false, script: 'function toolCall(a, b = 1) { return a + b; }' }, 'admin');
assert.equal(updated.created, false);
assert.equal(updated.tool.enabled, false, 'enabled is updatable');
assert.equal(updated.tool.createdAt, created.tool.createdAt, 'createdAt survives an update');
assert.equal(updated.tool.params[1].required, false);
assert.equal(listTools().length, 1, 'save must not duplicate the name');
assert.equal(getTool('add')?.description, 'add');

// ── Execution ──
const echo = saveTool({
  name: 'echo',
  description: 'echo',
  timeoutMs: 10_000,
  script: [
    'function toolCall(text, times = 1) {',
    '  console.log("working");',
    '  return { text, times };',
    '}',
  ].join('\n'),
}, 'admin').tool;

const out = await runScriptedTool(echo, { text: 'hi' });
assert.deepEqual(out.result, { text: 'hi', times: 1 });
assert.equal(out.output, 'working', 'console output is captured separately');

await assert.rejects(runScriptedTool(echo, { text: 'hi', nope: 1 }), /unknown argument/, 'unknown args are refused');
await assert.rejects(runScriptedTool(echo, {}), /missing required argument\(s\) for "echo": text/);

// The jail: no filesystem, no child processes, no network.
const jailed = saveTool({
  name: 'jail',
  description: 'jail',
  script: [
    'async function toolCall() {',
    '  const denied = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || "error"; } };',
    '  const fsCode = await denied(async () => (await import("node:fs")).readFileSync("/etc/passwd"));',
    '  const cpCode = await denied(async () => (await import("node:child_process")).execSync("true"));',
    '  const netCode = await denied(() => fetch("http://127.0.0.1:1"));',
    '  return { fsCode, cpCode, netCode, envKeys: Object.keys(process.env).length };',
    '}',
  ].join('\n'),
}, 'admin').tool;
const jail = (await runScriptedTool(jailed, {})).result as any;
assert.equal(jail.fsCode, 'ERR_ACCESS_DENIED', `fs must be denied, got ${jail.fsCode}`);
assert.equal(jail.cpCode, 'ERR_ACCESS_DENIED', `child processes must be denied, got ${jail.cpCode}`);
assert.ok(jail.netCode, 'network must be denied');
assert.equal(jail.envKeys, 0, 'the tool process starts with an empty environment');
assert.ok((await runScriptedTool(jailed, {})), 'the defaults stay jailed after an fs/net tool ran');

// Opt-in filesystem access is confined to an empty, throwaway directory.
const fsTool = saveTool({
  name: 'fs',
  description: 'fs',
  allowFs: true,
  script: [
    'async function toolCall() {',
    '  const fs = await import("node:fs");',
    '  const cwd = process.cwd();',
    '  try { fs.readFileSync("/etc/passwd"); return { cwd, hostRead: "ALLOWED" }; } catch (e) { }',
    '  fs.mkdirSync("nested");',
    '  fs.writeFileSync("nested/a.txt", "hello");',
    '  return { cwd, hostRead: "denied", file: fs.readFileSync("nested/a.txt", "utf8"), entries: fs.readdirSync(".").sort() };',
    '}',
  ].join('\n'),
}, 'admin').tool;
const fsRun = await runScriptedTool(fsTool, {});
const fsResult = fsRun.result as any;
assert.equal(fsResult.hostRead, 'denied', 'the host filesystem must stay unreachable');
assert.equal(fsResult.file, 'hello', 'the tool may use its own sandbox directory');
assert.deepEqual(fsResult.entries, ['nested']);
existsSyncOk(fsResult.cwd, false, 'the sandbox directory is removed after the run');

// Opt-in network access reaches the outside world (here: a local server).
const server = createServer((_req, res) => { res.end('pong'); });
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as any).port;
try {
  const netTool = saveTool({
    name: 'net',
    description: 'net',
    allowNet: true,
    script: `async function toolCall() { const res = await fetch("http://127.0.0.1:${port}/"); return { status: res.status, body: await res.text() }; }`,
  }, 'admin').tool;
  assert.deepEqual((await runScriptedTool(netTool, {})).result, { status: 200, body: 'pong' });
} finally {
  server.close();
}

// Heavy console output never loses the result marker (it is written last).
const chatty = saveTool({
  name: 'chatty',
  description: 'chatty',
  script: 'function toolCall() { for (let i = 0; i < 20_000; i++) console.log("x".repeat(50)); return "done"; }',
}, 'admin').tool;
assert.equal((await runScriptedTool(chatty, {})).result, 'done');

// A thrown error reaches the caller with its message.
const broken = saveTool({ name: 'broken', description: 'broken', script: 'function toolCall() { throw new Error("boom"); }' }, 'admin').tool;
await assert.rejects(runScriptedTool(broken, {}), /boom/);

// The timeout kills the process.
const slow = saveTool({ name: 'slow', description: 'slow', timeoutMs: 1000, script: 'async function toolCall() { await new Promise((r) => setTimeout(r, 60_000)); return 1; }' }, 'admin').tool;
const t0 = Date.now();
await assert.rejects(runScriptedTool(slow, {}), /timed out after 1s/);
assert.ok(Date.now() - t0 < 10_000, 'the timeout must actually kill the process');

// ── Delete ──
assert.equal(deleteTool('add'), true);
assert.equal(getTool('add'), undefined);
assert.equal(deleteTool('add'), false, 'deleting twice reports no such tool');
assert.equal(listTools().length, 7);

console.log('scripted-tools.check: ok');
