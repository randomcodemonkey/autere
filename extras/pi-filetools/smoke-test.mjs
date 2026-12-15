// Smoke test for bash edit detection: run with
//   node --experimental-strip-types smoke-test.mjs
// Verifies: chat cards cap at 10 + summary line, JSONL records all,
// .git paths ignored everywhere.
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const assert = (cond, msg) => { if (!cond) { console.error("FAIL: " + msg); process.exit(1); } };

const work = mkdtempSync(join(tmpdir(), "filetools-test-"));
const agentDir = join(work, "agent");
mkdirSync(join(agentDir, "file-changes"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
// workdir lives under /tmp — override the default ignore so test files count
// (pg/pgdata exercise the segment matcher; neither appears in the tmpdir name)
process.env.EDIT_IGNORE_PATHS = agentDir + ":pg:pgdata:/home/autere/pgdata";
process.chdir(work);

// Import the extension (TypeScript); fall back to esbuild when this node
// lacks --experimental-strip-types support
let ext;
try {
  ({ default: ext } = await import(join(__dirname, "index.ts")));
} catch (err) {
  if (err.code !== "ERR_NO_TYPESCRIPT" && err.code !== "ERR_UNKNOWN_FILE_EXTENSION") throw err;
  const out = join(__dirname, ".index.compiled.mjs");
  const typebox = join(__dirname, "..", "..", "node_modules", "typebox");
  const r = spawnSync("npx", ["esbuild", join(__dirname, "index.ts"), "--format=esm", "--bundle", "--packages=external", `--alias:typebox=${typebox}`, `--outfile=${out}`], { cwd: join(__dirname, "..", "..") });
  if (r.status !== 0) { console.error(r.stderr.toString()); process.exit(1); }
  ({ default: ext } = await import(out));
  rmSync(out, { force: true });
}

const entries = [];
const handlers = {};
const pi = {
  on: (name, fn) => { (handlers[name] = handlers[name] || []).push(fn); },
  appendEntry: (type, data) => entries.push({ type, data }),
  registerTool: () => {},
};

ext(pi);

const fire = (name, event, ctx) => (handlers[name] || []).forEach((fn) => fn(event, ctx));

// session_start wires the JSONL path
fire("session_start", {}, { sessionManager: { getSessionFile: () => join(work, "session-test.jsonl") } });

const fireBash = (id, command, mutate) => {
  fire("tool_execution_start", { toolName: "bash", toolCallId: id, args: { command } }, {});
  mutate();
  fire("tool_execution_end", { toolName: "bash", toolCallId: id }, {});
};

// ── Case 1: 15 files at once + a write into .git ──
entries.length = 0;
fireBash("c1", "for i in $(seq 1 15); do echo x > /tmp/out-$i; done; echo git > " + join(work, ".git/config"), () => {
  mkdirSync(join(work, ".git"), { recursive: true });
  writeFileSync(join(work, ".git", "config"), "gitstuff");
  for (let i = 1; i <= 15; i++) writeFileSync(join(work, `f${i}.txt`), `content ${i}\n`);
});

const cards = entries.filter((e) => e.type === "file_change");
assert(cards.length === 11, `expected 10 cards + 1 summary, got ${cards.length}`);
const summaries = cards.filter((c) => c.data.change === "summary");
assert(summaries.length === 1, "expected exactly 1 summary");
assert(summaries[0].data.diff === "15 files modified at once, omitting edit messages", `bad summary text: ${summaries[0].data.diff}`);
assert(cards.filter((c) => c.data.change !== "summary").length === 10, "expected 10 chat cards");
const jsonl = readFileSync(join(agentDir, "file-changes", "session-test.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
assert(jsonl.length === 15, `expected 15 JSONL entries, got ${jsonl.length}`);
assert(!jsonl.some((e) => e.path.includes(".git")), ".git write leaked into JSONL");
assert(!entries.some((e) => JSON.stringify(e).includes(".git")), ".git write leaked into chat");

// ── Case 2: small batch — no summary ──
entries.length = 0;
fireBash("c2", "echo more", () => {
  writeFileSync(join(work, "f1.txt"), "changed\n");
  writeFileSync(join(work, "small.txt"), "hi\n");
  // f1 was recorded in case 1; bump its mtime 5s ahead so the change is
  // newer than the case-1 ledger entry (a real second edit is seconds
  // apart, the guard window is ±2s)
  const st = statSync(join(work, "f1.txt"));
  utimesSync(join(work, "f1.txt"), st.atime, new Date(Date.now() + 5000));
});
const cards2 = entries.filter((e) => e.type === "file_change");
assert(cards2.length === 2, `expected 2 cards, got ${cards2.length}`);
assert(!cards2.some((c) => c.data.change === "summary"), "no summary for small batch");
const jsonl2 = readFileSync(join(agentDir, "file-changes", "session-test.jsonl"), "utf-8").trim().split("\n");
assert(jsonl2.length === 17, `expected 17 JSONL lines total, got ${jsonl2.length}`);

console.log("smoke-test OK: 15-change batch → 10 chat cards + summary, 15 JSONL rows; .git ignored; small batch uncapped");

// ── Case 3: ignore entries match path segments anywhere in the path ──
entries.length = 0;
fireBash("c3", "write into ignored folders", () => {
  mkdirSync(join(work, "pg", "lib"), { recursive: true });
  writeFileSync(join(work, "pg", "lib", "x.ts"), "a\n");            // 'pg' bare segment
  mkdirSync(join(work, "deep", "pgdata", "y"), { recursive: true });
  writeFileSync(join(work, "deep", "pgdata", "y", "b.ts"), "b\n");   // 'pgdata' at depth
  mkdirSync(join(work, "keep", "pgdatav2"), { recursive: true });
  writeFileSync(join(work, "keep", "pgdatav2", "c.ts"), "c\n");      // pgdatav2 ≠ pgdata → kept
});
const jsonl3 = readFileSync(join(agentDir, "file-changes", "session-test.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
assert(!jsonl3.some((e) => e.path.split("/").includes("pg")), "'pg' segment not ignored");
assert(!jsonl3.some((e) => e.path.split("/").includes("pgdata")), "'pgdata' segment not ignored");
assert(jsonl3.some((e) => e.path.endsWith(join("keep", "pgdatav2", "c.ts"))), "pgdatav2 wrongly ignored (substring match)");
console.log("smoke-test OK: segment-based ignore matching (bare name at depth, no substring matches)");

// ── Case 4: concurrent session — cross-session suppression ––
// A second filetools instance (the user's other session, same env/cwd) must
// NOT claim a change another instance already emitted via its ledger.
entries.length = 0;
const handlers2 = {};
const entries2 = [];
const pi2 = {
  on: (name, fn) => { (handlers2[name] = handlers2[name] || []).push(fn); },
  appendEntry: (type, data) => entries2.push({ type, data }),
  registerTool: () => {},
};
ext(pi2);
const fire2 = (name, event, ctx) => (handlers2[name] || []).forEach((fn) => fn(event, ctx));
fire2("session_start", {}, { sessionManager: { getSessionFile: () => join(work, "session-test-2.jsonl") } });

// Session 1 edits f-own.txt mid-command (emitted + ledgered)
fireBash("x1", "echo one > f-own.txt", () => { writeFileSync(join(work, "f-own.txt"), "one\n"); });
assert(entries.some((e) => e.type === "file_change" && e.data.path.endsWith("f-own.txt")), "session 1 should emit its own change");

// Session 2 runs a command: sweep sees f-own.txt as changed but must NOT
// claim it — only a file of its own.
fire2("tool_execution_start", { toolName: "bash", toolCallId: "x2", args: { command: "echo two > f-own2.txt" } }, {});
writeFileSync(join(work, "f-own2.txt"), "two\n");
fire2("tool_execution_end", { toolName: "bash", toolCallId: "x2" }, {});
const case4Cards = entries2.filter((e) => e.type === "file_change" && e.data.change !== "summary");
assert(case4Cards.some((c) => c.data.path.endsWith("f-own2.txt")), "own change missing in session 2");
assert(!case4Cards.some((c) => c.data.path.endsWith("f-own.txt")), "OTHER session's change leaked into session 2 chat");
console.log("smoke-test OK: cross-session change suppression (no leaked cards)");

// ── Case 5: cross-session DELETION suppression ──
// Same as case 4 but the other session DELETED the file. The baseline mtime
// is old, so the guard must use the deletion claim time inside our window,
// not compare the ledger against the deleted file's old mtime.
writeFileSync(join(work, "f-del.txt"), "del\n");
utimesSync(join(work, "f-del.txt"), new Date(Date.now() - 3600000), new Date(Date.now() - 3600000));
fire2("tool_execution_start", { toolName: "bash", toolCallId: "x3", args: { command: "sleep" } }, {});
// other instance's deletion claim, observed inside session 2's window
appendFileSync(join(agentDir, "file-changes", ".changes-ledger.jsonl"),
  JSON.stringify({ kind: "change", session: "other-session", path: join(work, "f-del.txt"), ts: Date.now(), mtime: null }) + "\n");
rmSync(join(work, "f-del.txt"));
fire2("tool_execution_end", { toolName: "bash", toolCallId: "x3" }, {});
assert(!entries2.some((e) => e.type === "file_change" && e.data.path.endsWith("f-del.txt")),
  "OTHER session's deletion leaked into session 2 chat");
console.log("smoke-test OK: cross-session deletion suppression (deleted-file ledger guard)");

// -- Case 5b: cross-session CREATION suppression --
// The other instance created a file inside OUR command window: we have no
// baseline stat for it, which used to smuggle it past the ledger guard so
// the creation was posted as ours (created-file leak).
entries2.length = 0;
fire2("tool_execution_start", { toolName: "bash", toolCallId: "x3b", args: { command: "sleep" } }, {});
// other instance creates (and claims) it while our command runs
fireBash("x3b-other", "echo created > f-created.txt", () => { writeFileSync(join(work, "f-created.txt"), "created\n"); });
fire2("tool_execution_end", { toolName: "bash", toolCallId: "x3b" }, {});
assert(!entries2.some((e) => e.type === "file_change" && e.data.path.endsWith("f-created.txt")),
  "OTHER session's creation leaked into session 2 chat");
const jsonlCase5b = readFileSync(join(agentDir, "file-changes", "session-test-2.jsonl"), "utf-8")
  .trim().split("\n").map((l) => JSON.parse(l));
assert(!jsonlCase5b.some((e) => e.path.endsWith("f-created.txt")),
  "OTHER session's creation leaked into session 2 JSONL");
console.log("smoke-test OK: cross-session creation suppression (created-file ledger guard)");

// ── Case 6: edit inside a directory the command cd's into ──
// A heredoc script writing a RELATIVE path has no parseable write target,
// and the cwd sweep never sees a tree the command cd'd into — so a
// `cd /elsewhere && python3 - <<EOF ... EOF` edit used to vanish.
const other = mkdtempSync(join(tmpdir(), "filetools-other-"));
mkdirSync(join(other, "sass"), { recursive: true });
writeFileSync(join(other, "sass", "base.sass"), "old value\n");
entries.length = 0;
fireBash("cd1",
  `cd ${other} && python3 - <<'PYEOF'\nimport pathlib\np=pathlib.Path("sass/base.sass")\np.write_text("new value\\n")\nPYEOF`,
  () => writeFileSync(join(other, "sass", "base.sass"), "new value\n"));
// Other files can legitimately appear (case 5's deletion is still in the
// baseline); only the cd-tree edit matters here.
const cdCards = entries.filter((e) => e.type === "file_change" && e.data.change !== "summary"
  && e.data.path === join(other, "sass", "base.sass"));
assert(cdCards.length === 1, `expected 1 cd-tree edit card, got ${cdCards.length}`);
assert(cdCards[0].data.path === join(other, "sass", "base.sass"), `wrong path: ${cdCards[0].data.path}`);
assert(cdCards[0].data.change === "modified", `wrong change: ${cdCards[0].data.change}`);
// The rewrite kept the byte count: only the content check can see it.
assert(cdCards[0].data.diff.includes("-old value"), `diff missing the old line: ${cdCards[0].data.diff}`);
assert(cdCards[0].data.diff.includes("+new value"), `diff missing the edit: ${cdCards[0].data.diff}`);
console.log("smoke-test OK: edits inside a cd'd-into directory");

// ── Case 7: a relative redirect after cd is attributed to the cd tree ──
entries.length = 0;
fireBash("cd2", `cd ${other} && echo written > rel.txt`, () => writeFileSync(join(other, "rel.txt"), "written\n"));
const relCards = entries.filter((e) => e.type === "file_change" && e.data.change !== "summary" && e.data.path === join(other, "rel.txt"));
assert(relCards.length === 1, "relative redirect after cd was missed");
assert(relCards[0].data.change === "created", `wrong change: ${relCards[0].data.change}`);
console.log("smoke-test OK: relative write target after cd");

// ── Case 8: overlapping bash commands (writer command ends AFTER ours) ──
// B starts a short command while A's long command is running; A creates a
// file before B ends. A has not emitted/claimed yet, so the old ledger-only
// guard could not see it and B posted A's new file. B must not claim it.
entries2.length = 0;
fire2("tool_execution_start", { toolName: "bash", toolCallId: "ov-b", args: { command: "true" } }, {});
fire("tool_execution_start", { toolName: "bash", toolCallId: "ov-a", args: { command: "long-build" } }, {});
const ovFile = join(work, "from-long-a.txt");
writeFileSync(ovFile, "A created\n");
fire2("tool_execution_end", { toolName: "bash", toolCallId: "ov-b" }, {});
fire("tool_execution_end", { toolName: "bash", toolCallId: "ov-a" }, {});
assert(!entries2.some((e) => e.type === "file_change" && e.data.path.endsWith("from-long-a.txt")),
  "B claimed A's file created while both commands overlapped");
const jsonlCase8 = readFileSync(join(agentDir, "file-changes", "session-test-2.jsonl"), "utf-8")
  .trim().split("\n").map((l) => JSON.parse(l));
assert(!jsonlCase8.some((e) => e.path.endsWith("from-long-a.txt")),
  "overlap-created file leaked into B JSONL");
console.log("smoke-test OK: overlapping bash commands do not cross-post created files");

// ── Case 9: write tool pre-claims before the file appears ──
// B's bash command ends after A's write tool wrote the file but before A's
// tool_result hook records the change. A's claim-start (written before the
// tool executes) must still stop B from claiming it.
entries.length = 0;
entries2.length = 0;
fire2("tool_execution_start", { toolName: "bash", toolCallId: "tw-b", args: { command: "check" } }, {});
fire("tool_execution_start", { toolName: "write", toolCallId: "tw-a", args: { path: "from-write-tool.txt" } }, {});
writeFileSync(join(work, "from-write-tool.txt"), "written by A\n");
fire2("tool_execution_end", { toolName: "bash", toolCallId: "tw-b" }, {});
fire("tool_result", { toolName: "write", toolCallId: "tw-a", isError: false, input: { path: "from-write-tool.txt" } }, {});
assert(!entries2.some((e) => e.type === "file_change" && e.data.path.endsWith("from-write-tool.txt")),
  "B claimed A's write-tool file before A's tool_result");
const jsonlCase9A = readFileSync(join(agentDir, "file-changes", "session-test.jsonl"), "utf-8")
  .trim().split("\n").map((l) => JSON.parse(l));
const jsonlCase9B = readFileSync(join(agentDir, "file-changes", "session-test-2.jsonl"), "utf-8")
  .trim().split("\n").map((l) => JSON.parse(l));
assert(jsonlCase9A.some((e) => e.path.endsWith("from-write-tool.txt")), "A's write change missing from A JSONL");
assert(!jsonlCase9B.some((e) => e.path.endsWith("from-write-tool.txt")), "A's write leaked into B JSONL");
console.log("smoke-test OK: write tool pre-claim blocks concurrent bash sweep");

// ── Case 10: an unambiguous file change still emits after an overlap ──
// B's command ends first (ambiguous skipped). Later A's next command is
// alone and creates a file: it must still produce A's card (no blanket mute).
entries.length = 0;
fire("tool_execution_start", { toolName: "bash", toolCallId: "own-a", args: { command: "echo own > own-after-overlap.txt" } }, {});
writeFileSync(join(work, "own-after-overlap.txt"), "own\n");
fire("tool_execution_end", { toolName: "bash", toolCallId: "own-a" }, {});
assert(entries.some((e) => e.type === "file_change" && e.data.path.endsWith("own-after-overlap.txt")),
  "unambiguous change in A was suppressed");
console.log("smoke-test OK: unambiguous bash change still emits");
