// Run: npx tsx smoke-test.mjs  (from extras/pi-autere)
// Spins up a stub autere backend, has the backend-side helpers mint the agent
// token + write autere-agent.json, then drives the tools against it.
import assert from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, renameSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";

const root = mkdtempSync(join(tmpdir(), "pi-autere-test-"));
const envDir = join(root, "pi-envs", "alice");
mkdirSync(envDir, { recursive: true });
process.env.AUTERE_DIR = join(root, "autere");
process.env.AUTERE_PI_ENVS_DIR = join(root, "pi-envs");
process.env.PI_CODING_AGENT_DIR = envDir;

// ── Stub autere backend ──
const state = { tasks: [], runs: [], sessions: [], createdSessions: [], sent: [], notified: [], notifyDisabled: false, busy: false, auth: new Set(), calls: [], persona: null };
let taskSeq = 0;
let runSeq = 0;

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const data = (res, body) => json(res, 200, { success: true, data: body });

const server = createServer((req, res) => {
  if (req.headers.authorization) state.auth.add(req.headers.authorization);
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    const path = req.url.replace("/api/v1", "").split("?")[0];
    state.calls.push(`${req.method} ${path}`);
    if (req.method === "POST" && path === "/scheduler/tasks") {
      const task = { id: `task-${++taskSeq}`, enabled: true, createdAt: 1, updatedAt: 1, ...body };
      state.tasks.push(task);
      return json(res, 201, { success: true, data: task });
    }
    const putTask = path.match(/^\/scheduler\/tasks\/(task-\d+)$/);
    if (req.method === "PUT" && putTask) {
      const i = state.tasks.findIndex((t) => t.id === putTask[1]);
      if (i < 0) return json(res, 404, { success: false, error: "Task not found" });
      state.tasks[i] = { ...state.tasks[i], ...body, id: putTask[1] };
      return data(res, state.tasks[i]);
    }
    const runTask = path.match(/^\/scheduler\/tasks\/(task-\d+)\/run$/);
    if (req.method === "POST" && runTask) {
      if (!state.tasks.some((t) => t.id === runTask[1])) return json(res, 404, { success: false, error: "Task not found" });
      return data(res, { runId: `run-${++runSeq}` });
    }
    if (req.method === "GET" && path === "/scheduler/tasks") {
      return data(res, { tasks: state.tasks, runs: state.runs });
    }
    if (req.method === "GET" && path === "/session/models") {
      return data(res, [
        { provider: "9router", id: "glm-5.3-flash", name: "GLM Flash" },
        { provider: "9router", id: "mimo-v2.5-all", name: "Mimo" },
        { provider: "openai", id: "gpt-5.1-sol", name: "GPT-5.1 Sol" },
      ]);
    }
    if (req.method === "POST" && path === "/sessions") {
      const id = `s${state.sessions.length + 1}`;
      const created = {
        id,
        sessionName: body.sessionName || null,
        sessionFile: `${envDir}/sessions/${id}.jsonl`,
        lastActivity: Date.now(),
        active: true,
        streaming: false,
        relatedTo: body.fromSession ? [body.fromSession] : undefined,
      };
      state.sessions.push(created);
      state.createdSessions.push(body);
      return json(res, 201, {
        success: true,
        navigateUrl: `/session/${id}`,
        sessionState: { sessionId: id, sessionName: created.sessionName, sessionFile: created.sessionFile },
      });
    }
    if (req.method === "GET" && path === "/sessions") {
      // mirrors the real route: a tool call is narrowed to related sessions
      const actor = new URL(req.url, baseUrl).searchParams.get("fromSession");
      if (!actor) return data(res, state.sessions);
      return data(res, state.sessions
        .filter((s) => s.id === actor || (s.relatedTo || []).includes(actor))
        .map((s) => ({ ...s, relationship: s.id === actor ? "self" : "parent" })));
    }
    if (req.method === "GET" && path === "/sessions/search") {
      const q = new URL(req.url, baseUrl).searchParams.get("q").toLowerCase();
      return data(res, state.sessions.filter((s) =>
        s.id.toLowerCase().includes(q) || String(s.sessionName).toLowerCase().includes(q)));
    }
    const hist = path.match(/^\/sessions\/(s\d+)\/history$/);
    if (req.method === "GET" && hist) {
      return data(res, hist[1] === "s1"
        ? [{ role: "user", text: "hello there" }, { role: "assistant", text: "hi, what can I do" }]
        : [{ role: "user", text: "other session" }]);
    }
    const changes = path.match(/^\/sessions\/(s\d+)\/file-changes$/);
    if (req.method === "GET" && changes) {
      // mirrors the real route: per-session append-only change log
      return data(res, changes[1] === "s1" ? state.fileChanges : []);
    }
    if (req.method === "GET" && path === "/personas") {
      return data(res, [
        { id: "p1", name: "BPMN Agent", description: "diagram mapper", prompt: "You map BPMN." },
        { id: "p2", name: "Reviewer", description: "", prompt: "You review." },
      ]);
    }
    if (req.method === "GET" && path === "/session/state") return data(res, { persona: state.persona });
    if (req.method === "PUT" && path === "/session/persona") {
      // mirrors the real route: id or name, null clears, unknown lists the names
      if (body.personaId == null) {
        state.persona = null;
        return data(res, { persona: null });
      }
      const ref = String(body.personaId).trim().toLowerCase();
      const all = [{ id: "p1", name: "BPMN Agent" }, { id: "p2", name: "Reviewer" }];
      const hit = all.find((p) => p.id === ref || p.name.toLowerCase() === ref);
      if (!hit) return json(res, 400, { success: false, error: `Unknown persona: ${body.personaId} (available: BPMN Agent, Reviewer)` });
      state.persona = hit;
      state.personaSession = body.sessionId;
      return data(res, { persona: hit });
    }
    if (req.method === "POST" && path === "/session/messages") {
      // mirrors the real route: unrelated sessions are refused
      if (body.fromSession && body.fromSession !== body.sessionId) {
        const target = state.sessions.find((s) => s.id === body.sessionId);
        if (!(target?.relatedTo || []).includes(body.fromSession)) {
          return json(res, 403, {
            success: false,
            error: `Session ${body.fromSession} is not allowed to message session ${body.sessionId}: they are not related.`,
          });
        }
      }
      // mirrors the real route: a prompt to a mid-turn session is queued as a
      // steer and the response reports queued:true
      const type = body.type === "steer" || body.type === "followUp"
        ? body.type
        : (state.busy || state.sessions.find((s) => s.id === body.sessionId)?.streaming) ? "steer" : "prompt";
      state.sent.push({ ...body, type });
      return data(res, { queued: type !== "prompt" });
    }
    if (req.method === "POST" && path === "/notifications/send") {
      // mirrors the real route: reject oversize content, else record + deliver
      if ([...String(body.content ?? "")].length > 256) {
        return json(res, 400, { success: false, error: `content must be at most 256 characters (got ${[...String(body.content)].length}) — shorten it and retry` });
      }
      state.notified.push(body);
      return data(res, state.notifyDisabled
        ? { delivered: false, sent: 0, reason: "explicit notifications are off in Settings → Notifications" }
        : { delivered: true, sent: 1 });
    }
    return json(res, 404, { success: false, error: `stub: no route ${req.method} ${path}` });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
process.env.AUTERE_BACKEND_URL = baseUrl;
state.sessions = [
  { id: "s1", sessionName: "Alpha", sessionFile: `${envDir}/sessions/s1.jsonl`, lastActivity: 1700000000000, active: true, streaming: false },
  { id: "s2", sessionName: "Beta", sessionFile: `${envDir}/sessions/s2.jsonl`, lastActivity: 1700000100000, active: true, streaming: true },
  { id: "s3", sessionName: "Alpha run", sessionFile: `${envDir}/sessions/s3.jsonl`, lastActivity: 1700000200000, active: true, streaming: true, relatedTo: ["s1"] },
];
state.runs = [{ runId: "r1", taskId: "task-1", taskName: "Alpha task", trigger: "schedule", startedAt: 1700000200000, status: "success", agentResult: "condition not met yet" }];
state.fileChanges = [
  { ts: 1700000000000, path: "src/app.ts", tool: "write", change: "created", diff: "Create src/app.ts\n\n@@ -0,0 +1 @@\n+export const app = 1;" },
  { ts: 1700000005000, path: "README.md", tool: "bash", change: "modified", diff: "Modified README.md\n\n@@ -1 +1 @@\n-old\n+new" },
  { ts: 1700000010000, path: "src/app.ts", tool: "edit", change: "modified", diff: "Modified src/app.ts\n\n@@ -1 +1 @@\n-export const app = 1;\n+export const app = 2;" },
];

const finish = (code) => {
  server.close();
  rmSync(root, { recursive: true, force: true });
  if (code) console.error("pi-autere smoke test FAILED");
  process.exit(code);
};

try {
  // ── Backend helpers: mint the token, write the agent's access file ──
  const auth = await import("../../src/backend/auth.ts");
  const token = auth.ensureAgentToken("alice");
  assert.strictEqual(auth.ensureAgentToken("alice"), token, "agent token is stable across spawns");
  assert.ok(readFileSync(join(process.env.AUTERE_DIR, "autere-auth-tokens.json"), "utf-8").includes(token), "token persisted");
  auth.writeAgentAccess("alice");
  const access = JSON.parse(readFileSync(join(envDir, "autere-agent.json"), "utf-8"));
  assert.strictEqual(access.baseUrl, baseUrl, "agent access points at the backend");
  assert.strictEqual(access.token, token, "agent access carries the minted token");
  assert.strictEqual(access.user, "alice");

  // ── Register the tools ──
  const tools = {};
  const { default: factory } = await import("./index.ts");
  factory({ registerTool: (t) => (tools[t.name] = t) });
  for (const name of ["autere_schedule_task", "autere_list_tasks", "autere_set_task_enabled", "autere_find_sessions", "autere_find_models", "autere_session_state", "autere_create_session", "autere_session_changes", "autere_send_to_session", "autere_persona", "send_notification"]) {
    assert.ok(tools[name], `${name} registered`);
  }
  const run = (name, params, ctx) => tools[name].execute("call-1", params, undefined, undefined, ctx);
  const text = (r) => r.content.map((c) => c.text).join("\n");
  const ctx = {
    model: { provider: "9router", id: "glm-5.3-flash", name: "GLM Flash" },
    thinkingLevel: "medium",
    cwd: "/work",
    isIdle: () => true,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 1234, contextWindow: 200000, percent: 0.6 }),
    sessionManager: { getSessionId: () => "s1", getSessionName: () => "Alpha", getCwd: () => "/work" },
  };

  // 1. schedule with a report target → footer carries ids + both closing steps
  const created = await run("autere_schedule_task", {
    name: "Alpha task", schedule: "0 * * * *", prompt: "Check the condition. Conclude only when certain.", reportTo: "current",
  }, ctx);
  assert.ok(text(created).includes("task-1"), "result reports the task id");
  const p1 = state.tasks[0].prompt;
  assert.ok(p1.startsWith("Check the condition."), "original prompt kept");
  assert.ok(p1.includes(`[autere] Background run of scheduled task "Alpha task" (task id: task-1)`), "footer names the task");
  assert.ok(p1.includes(`autere_send_to_session(sessionId: "s1"`), "footer names the report session");
  assert.ok(p1.includes(`autere_set_task_enabled(taskId: "task-1", enabled: false)`), "footer carries the disable step");
  assert.ok(/not available here/i.test(p1), "footer warns runs have no scheduling context");
  assert.deepStrictEqual(state.tasks[0].allowedSessions, ["s1"], "the report target is granted automatically");
  assert.ok(text(created).includes("messaging: session s1"), "result shows the messaging grants");

  // 2. reportTo none → no reporting steps in the footer
  await run("autere_schedule_task", { name: "Beta task", schedule: "*/15 * * * *", prompt: "Do the thing.", reportTo: "none", allowedSessions: ["s1", "s1"] }, ctx);
  const p2 = state.tasks[1].prompt;
  assert.deepStrictEqual(state.tasks[1].allowedSessions, ["s1"], "explicit grants are deduped and stored");
  assert.ok(p2.includes("no report target"), "footer says there is no report target");
  assert.ok(!p2.includes("autere_send_to_session("), "no delivery step without a report target");

  // 3. reportTo current without a session context is a clear error
  await assert.rejects(
    run("autere_schedule_task", { name: "x", schedule: "0 * * * *", prompt: "p", reportTo: "current" }, undefined),
    /no session context/,
  );

  // 4. list tasks — state, cron and the latest run outcome
  const list = text(await run("autere_list_tasks", {}, ctx));
  assert.ok(list.includes("2 scheduled task(s)"), "both tasks listed");
  assert.ok(list.includes("cron: 0 * * * *"), "schedule shown");
  assert.ok(list.includes("last run: success") && list.includes("condition not met yet"), "latest run outcome shown");

  // 5. disable a task: only `enabled` changes, everything else survives the PUT
  const disabled = await run("autere_set_task_enabled", { taskId: "task-1", enabled: false }, ctx);
  assert.ok(text(disabled).includes("now disabled"), "disable reported");
  assert.strictEqual(state.tasks[0].enabled, false, "task disabled server-side");
  assert.strictEqual(state.tasks[0].prompt, p1, "prompt untouched by the toggle");
  assert.ok(text(await run("autere_list_tasks", {}, ctx)).includes("[DISABLED]"), "list shows it disabled");
  await assert.rejects(run("autere_set_task_enabled", { taskId: "nope", enabled: false }, ctx), /not found/);

  // 6. find sessions — ids, busy state, latest messages
  const found = text(await run("autere_find_sessions", {}, ctx));
  assert.ok(found.includes("id: s1") && found.includes("id: s3"), "related sessions listed");
  assert.ok(found.includes("running, idle") && found.includes("streaming (busy)"), "busy state shown");
  assert.ok(found.includes("[user] hello there"), "latest messages included");
  const byName = text(await run("autere_find_sessions", { query: "Alpha" }, ctx));
  assert.ok(byName.includes("id: s1") && !byName.includes("id: s2"), "content search works");

  // 7. send_to_session — missing / queued while busy / delivered
  const missing = await run("autere_send_to_session", { sessionId: "ghost", message: "hi" }, ctx);
  assert.deepStrictEqual(missing.details, { delivered: false, reason: "not_found" }, "deleted session reported, not delivered");
  const busy = await run("autere_send_to_session", { sessionId: "s3", message: "hi" }, ctx);
  assert.strictEqual(busy.details.delivered, true, "mid-turn target still accepts the message");
  assert.strictEqual(busy.details.queued, true, "mid-turn target queues it as a steer");
  assert.deepStrictEqual(state.sent[0], { sessionId: "s3", message: "hi", type: "steer", fromSession: "s1" }, "queued as a steer, self-identified");
  const delivered = await run("autere_send_to_session", { sessionId: "current", message: "outcome: still waiting" }, ctx);
  assert.strictEqual(delivered.details.delivered, true, "delivered to the idle session");
  assert.strictEqual(delivered.details.queued, undefined, "idle delivery is immediate");
  assert.deepStrictEqual(state.sent[1], { sessionId: "s1", message: "outcome: still waiting", type: "prompt", fromSession: "s1" }, "sent as a user prompt, self-identified");
  state.busy = true;
  const race = await run("autere_send_to_session", { sessionId: "s1", message: "hi" }, ctx);
  assert.strictEqual(race.details.queued, true, "turn started mid-flight → queued, not an error");
  state.busy = false;

  // 7b. create_session — inherits workdirs via fromSession, optional name + prompt
  const createdSession = await run("autere_create_session", { name: "Worker", initialPrompt: "Do the job" }, ctx);
  assert.strictEqual(createdSession.details.sessionId, "s4", "new session id returned");
  assert.strictEqual(createdSession.details.sessionName, "Worker", "name applied");
  assert.strictEqual(createdSession.details.initialPromptSent, true, "initial prompt sent");
  assert.deepStrictEqual(state.createdSessions[0], { sessionName: "Worker", fromSession: "s1" }, "create carries fromSession and name only (workdirs inherited)");
  assert.deepStrictEqual(state.sent[state.sent.length - 1], { sessionId: "s4", message: "Do the job", type: "prompt", fromSession: "s1" }, "initial prompt sent to the new session");
  const createdNoPrompt = await run("autere_create_session", { name: "No prompt" }, ctx);
  assert.strictEqual(createdNoPrompt.details.initialPromptSent, false, "no prompt when omitted");
  assert.strictEqual(state.sent.length, 4, "omitting initialPrompt sends no message");
  await assert.rejects(run("autere_create_session", { name: "Fail" }, undefined), /no session context/, "missing session context fails");

  // 8. send_notification — session defaults to the current one, the 256
  //    character limit fails locally, and a disabled preference is reported
  const note = await run("send_notification", { content: "Kettle is done" }, ctx);
  assert.strictEqual(note.details.delivered, true, "explicit notification delivered");
  assert.deepStrictEqual(state.notified[0], { sessionId: "s1", content: "Kettle is done" }, "sent for the calling session");
  await assert.rejects(
    run("send_notification", { content: "x".repeat(257) }, ctx),
    /256/,
    "over-long content rejected",
  );
  await assert.rejects(run("send_notification", { content: "   " }, ctx), /required/, "empty content rejected");
  assert.strictEqual(state.notified.length, 1, "nothing sent when validation fails");
  state.notifyDisabled = true;
  const off = await run("send_notification", { content: "Kettle is done" }, ctx);
  assert.strictEqual(off.details.delivered, false, "disabled preference reported, not an error");
  assert.ok(off.details.reason.includes("off"), "reason explains why nothing arrived");
  state.notifyDisabled = false;

  // 8b. one-off tasks — flag stored, the single run starts right after the
  //     footer lands, and the footer drops the now-automatic disable step
  assert.ok(!state.calls.some((c) => c.includes("/run")), "repeating tasks are never auto-triggered");
  const onceRes = await run("autere_schedule_task", {
    name: "One-off job", schedule: "0 0 1 1 *", prompt: "Do the bounded thing.", reportTo: "current", once: true,
  }, ctx);
  const oneOff = state.tasks[state.tasks.length - 1];
  assert.strictEqual(oneOff.once, true, "once flag persisted on the task");
  assert.deepStrictEqual(
    state.calls.slice(-3),
    ["POST /scheduler/tasks", `PUT /scheduler/tasks/${oneOff.id}`, `POST /scheduler/tasks/${oneOff.id}/run`],
    "create → footer PUT → trigger, in that order",
  );
  assert.strictEqual(onceRes.details.once, true, "result marks the task one-off");
  assert.ok(onceRes.details.runId, "result carries the started run id");
  assert.ok(text(onceRes).includes("one-off run started"), "result names the started run");
  const oneOffPrompt = oneOff.prompt;
  assert.ok(oneOffPrompt.includes("One-off task: this is its only run"), "footer marks the one-off");
  assert.ok(oneOffPrompt.includes(`autere_send_to_session(sessionId: "s1"`), "report step kept for a one-off");
  assert.ok(!oneOffPrompt.includes("autere_set_task_enabled("), "one-off footer has no disable step (automatic)");

  // 8c. model selection — the listing tool hands out provider/id strings,
  //     schedule_task stores one verbatim and list_tasks echoes it back
  const models = await run("autere_find_models", {}, ctx);
  assert.ok(text(models).includes("- 9router/glm-5.3-flash  (GLM Flash)"), "models listed as provider/id with names");
  assert.deepStrictEqual(models.details.models[0], { id: "9router/glm-5.3-flash", name: "GLM Flash" }, "structured list for callers");
  const modeled = await run("autere_schedule_task", {
    name: "Modelled", schedule: "0 * * * *", prompt: "Do it.", reportTo: "none", model: "9router/glm-5.3-flash",
  }, ctx);
  const modelledTask = state.tasks[state.tasks.length - 1];
  assert.strictEqual(modelledTask.model, "9router/glm-5.3-flash", "model stored on the task");
  assert.ok(text(modeled).includes("model: 9router/glm-5.3-flash"), "result echoes the chosen model");
  const defaulted = await run("autere_schedule_task", {
    name: "Default model", schedule: "0 * * * *", prompt: "Do it.", reportTo: "none",
  }, ctx);
  assert.ok(text(defaulted).includes("model: (user's default model)"), "unset model is reported as the default");
  assert.strictEqual(state.tasks[state.tasks.length - 1].model, undefined, "no model stored when unset");

  // 8d. currentProvider filter: only this session's provider
  const current = await run("autere_find_models", { currentProvider: true }, ctx);
  assert.ok(text(current).includes("- 9router/glm-5.3-flash  (GLM Flash)"), "current provider keeps its models");
  assert.ok(!text(current).includes("openai/"), "current provider drops other providers");
  assert.strictEqual(current.details.provider, "9router");

  // 8e. session state: provider, model and runtime status
  const sessionState = await run("autere_session_state", {}, ctx);
  assert.strictEqual(sessionState.details.sessionId, "s1");
  assert.strictEqual(sessionState.details.sessionName, "Alpha");
  assert.strictEqual(sessionState.details.provider, "9router");
  assert.deepStrictEqual(sessionState.details.model, { id: "glm-5.3-flash", name: "GLM Flash" });
  assert.ok(text(sessionState).includes("model: 9router/glm-5.3-flash (GLM Flash)"), "state shows provider/model");
  assert.ok(text(sessionState).includes("thinking: medium"), "state shows the thinking level");
  assert.ok(text(sessionState).includes("state: idle"), "state shows the idle flag");
  const listedWithModel = text(await run("autere_list_tasks", {}, ctx));
  assert.ok(listedWithModel.includes("model: 9router/glm-5.3-flash"), "list shows the task's model");

  // 8d. persona — list, bind by name, bind by id, clear, unknown
  const listed = await run("autere_persona", {}, ctx);
  assert.ok(text(listed).includes("BPMN Agent (id: p1) — diagram mapper"), "personas listed with ids and descriptions");
  assert.ok(text(listed).includes("this session uses none"), "no bound persona reported");
  const bound = await run("autere_persona", { persona: "bpmn agent" }, ctx);
  assert.strictEqual(bound.details.persona.name, "BPMN Agent", "bound by name, case-insensitive");
  assert.strictEqual(state.personaSession, "s1", "binding targets the calling session");
  assert.ok(text(await run("autere_persona", {}, ctx)).includes('this session uses "BPMN Agent"'), "list now shows the active persona");
  assert.strictEqual((await run("autere_persona", { persona: "p2" }, ctx)).details.persona.name, "Reviewer", "bound by id");
  const cleared = await run("autere_persona", { persona: "none" }, ctx);
  assert.strictEqual(cleared.details.persona, null, "cleared");
  assert.strictEqual(state.persona, null, "cleared server-side");
  await assert.rejects(run("autere_persona", { persona: "ghost" }, ctx), /available: BPMN Agent, Reviewer/, "unknown persona names the valid ones");

  // 8e. session file changes — summary, path filter, diffs, empty result
  const summaryText = text(await run("autere_session_changes", {}, ctx));
  assert.ok(summaryText.includes("2 file(s) changed in this session (3 change(s))"), summaryText);
  assert.ok(summaryText.includes("src/app.ts"), summaryText);
  assert.ok(summaryText.includes("README.md"), summaryText);

  const filtered = text(await run("autere_session_changes", { path: "APP.TS" }, ctx));
  assert.ok(filtered.includes('2 change(s) matching "APP.TS"'), filtered);
  assert.ok(filtered.includes("Modified src/app.ts"), "path filter shows the change header");

  const withDiff = await run("autere_session_changes", { path: "app.ts", includeDiff: true }, ctx);
  assert.ok(text(withDiff).includes("+export const app = 2;"), "diff body included");
  assert.ok(!text(withDiff).includes("README.md"), "other files filtered out");
  assert.strictEqual(withDiff.details.entries.length, 2, "details carry one entry per change");

  const noMatch = text(await run("autere_session_changes", { path: "nope.txt" }, ctx));
  assert.ok(noMatch.includes('No recorded change matching "nope.txt"'), noMatch);
  assert.strictEqual((await run("autere_session_changes", { session: "s2" }, ctx)).details.total, 0, "other session has no changes");

  // 8f. cross-session messaging: only related sessions are listed and reachable
  const listedForAlpha = await run("autere_find_sessions", { limit: 10 }, ctx);
  assert.deepStrictEqual(listedForAlpha.details.sessions.map((s) => s.id), ["s1", "s3", "s4", "s5"], "unrelated sessions must be hidden");
  assert.ok(text(listedForAlpha).includes("[self]") && text(listedForAlpha).includes("[parent]"), text(listedForAlpha));
  const denied = await run("autere_send_to_session", { sessionId: "s2", message: "hi" }, ctx);
  assert.strictEqual(denied.details.delivered, false, "unrelated send must be refused");
  assert.strictEqual(denied.details.reason, "not_allowed");
  assert.ok(text(denied).includes("Sessions -> Edit session -> Messaging"), text(denied));
  const allowed = await run("autere_send_to_session", { sessionId: "s3", message: "status?" }, ctx);
  assert.strictEqual(allowed.details.delivered, true, "a child run must be reachable");

  // 9. every call authenticated with the minted token
  assert.deepStrictEqual([...state.auth], [`Bearer ${token}`], "backend saw exactly the agent token");

  // 10. without the access file the tools fail loudly instead of silently
  renameSync(join(envDir, "autere-agent.json"), join(envDir, "autere-agent.json.bak"));
  await assert.rejects(run("autere_find_sessions", {}, ctx), /not reachable/);
  renameSync(join(envDir, "autere-agent.json.bak"), join(envDir, "autere-agent.json"));

  console.log("pi-autere smoke test: all assertions passed");
  finish(0);
} catch (err) {
  console.error(err);
  finish(1);
}
