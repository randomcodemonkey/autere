/**
 * pi-autere — the agent's side of the autere dashboard.
 *
 * Registers the agent-facing tools:
 *   autere_schedule_task      — create a recurring background task
 *   autere_list_tasks         — inspect scheduled tasks + latest run outcome
 *   autere_set_task_enabled   — stop/resume a task (the "goal reached" step)
 *   autere_find_sessions      — sessions and their latest messages
 *   autere_find_models        — models this session can run, by provider/id
 *   autere_session_state      — this session's provider, model and status
 *   autere_create_session     — create a new session within this session's workdirs
 *   autere_session_changes  — files changed in a session (Changes tab log)
 *   autere_send_to_session    — deliver a message to another session
 *   autere_persona            — list personas / bind one to this session
 *   autere_issue              — create/update an issue in the Issues view
 *   autere_issues             — list/find issues, acknowledge or delete one
 *   autere_tools              — the scripted-tool library (source on request)
 *   autere_save_tool          — create/replace a scripted tool (admin)
 *   autere_delete_tool        — remove a scripted tool (admin)
 *   autere_run_tool           — call a scripted tool with its arguments
 *   send_notification         — OS-level notification on the user's devices
 *   agui_activity             — structured UI surface for AG-UI clients
 *
 * Transport: HTTP against the autere backend, authenticated with the token
 * the backend writes to <pi env>/autere-agent.json when it prepares the env
 * (ensurePiEnv → auth.writeAgentAccess). Without that file every tool fails
 * with a clear error — the extension is inert outside autere.
 *
 * The tool descriptions carry the generic workflow ("keep checking until X,
 * then report back to the session that asked"); the extension itself stays
 * domain-agnostic.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const API_PREFIX = "/api/v1";
const TIMEOUT_MS = 20_000;
const MISSING_BACKEND =
	"autere backend not reachable: no autere-agent.json in this pi env — " +
	"these tools only work inside an autere-managed session.";

interface AgentAccess {
	baseUrl: string;
	token: string;
}

function piAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function loadAccess(): AgentAccess | null {
	try {
		const file = join(piAgentDir(), "autere-agent.json");
		if (!existsSync(file)) return null;
		const data = JSON.parse(readFileSync(file, "utf-8"));
		return typeof data?.baseUrl === "string" && typeof data?.token === "string" ? data : null;
	} catch {
		return null;
	}
}

/** One HTTP call against the backend. Returns the response's `data` payload. */
async function api(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
	const access = loadAccess();
	if (!access) throw new Error(MISSING_BACKEND);
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	let res: Response;
	try {
		res = await fetch(access.baseUrl + API_PREFIX + path, {
			method,
			headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	} catch (err: any) {
		throw new Error(`autere backend unreachable (${method} ${path}): ${err?.message || err}`, { cause: err });
	}
	let data: any = null;
	try { data = await res.json(); } catch { /* non-JSON error body */ }
	if (!res.ok) {
		const error: any = new Error(`${method} ${path} → ${res.status}: ${data?.error || res.statusText || "request failed"}`);
		error.status = res.status;
		throw error;
	}
	return data && typeof data === "object" && "data" in data ? data.data : data;
}

// ── Formatting helpers ──

/** Keep both ends of a long text (the head of an answer, the tail of a prompt). */
function clip(text: unknown, max: number): string {
	const s = String(text ?? "");
	if (s.length <= max) return s;
	const half = Math.floor((max - 1) / 2);
	return `${s.slice(0, half)} … ${s.slice(-half)}`;
}

const iso = (ms: unknown): string =>
	typeof ms === "number" && isFinite(ms) ? new Date(ms).toISOString() : String(ms ?? "unknown time");

/** One line per issue: state, severity, id, when it last changed, content head. */
const issueLine = (i: any): string =>
	`${i.acknowledged ? "(ack)" : "(new)"} [${i.severity}] ${i.id} — updated ${iso(i.updatedAt)} — ${String(i.content ?? "").replace(/\s+/g, " ").trim().slice(0, 160)}`;

function ok(text: string, details: unknown = {}) {
	return { content: [{ type: "text" as const, text }], details };
}

// ── Session resolution ──

/** This pi process's own session id, or null when there is no session context. */
function currentSessionId(ctx: any): string | null {
	try {
		return ctx?.sessionManager?.getSessionId?.() ?? null;
	} catch {
		return null;
	}
}

/**
 * Tool requests carry the calling session so the backend can enforce the
 * cross-session messaging rules (session-links.ts): a session may talk to its
 * parent, its task runs and the sessions the user paired with it. Without the
 * id the request would act as the user, which is why every tool call that
 * touches another session passes it.
 */
function actorQuery(ctx: any, sep: "?" | "&" = "?"): string {
	const id = currentSessionId(ctx);
	return id ? `${sep}fromSession=${encodeURIComponent(id)}` : "";
}

/** "current" → this session, "none" → null, anything else → that session id. */
function resolveReportTarget(reportTo: string, ctx: any): string | null {
	const value = String(reportTo ?? "").trim();
	if (value === "none") return null;
	if (value === "current") {
		const id = currentSessionId(ctx);
		if (!id) throw new Error("reportTo \"current\" is unavailable here (no session context) — pass an explicit session id or \"none\"");
		return id;
	}
	return value;
}

/**
 * Footer appended to a task's prompt: it tells a run what it is, which task
 * it belongs to and — when there is a report target — the exact two steps to
 * close the loop. Keeping it here means `prompt` needs no ids from the
 * scheduling conversation.
 */
function runFooter(task: { id: string; name: string; once?: boolean }, reportSessionId: string | null): string {
	const once = task.once === true;
	const lines = [
		"",
		"---",
		`[autere] Background run of scheduled task "${task.name}" (task id: ${task.id}).`,
		"It was scheduled from another conversation, which is NOT available here — act only on the instructions above.",
	];
	if (once) lines.push("One-off task: this is its only run — it disables itself when the run ends.");
	if (reportSessionId) {
		lines.push(
			"When those instructions reach a conclusion (the goal is met, or it can clearly never be met):",
			`1. deliver the outcome: autere_send_to_session(sessionId: "${reportSessionId}", message: <self-contained outcome>)`,
		);
		if (once) {
			lines.push(
				`If that session exists but cannot take the message yet, wait (bash sleep) and retry — there is no later run to fall back on.`,
				`If session "${reportSessionId}" no longer exists, there is nowhere to report — finish without it.`,
			);
		} else {
			lines.push(
				`2. stop future runs: autere_set_task_enabled(taskId: "${task.id}", enabled: false)`,
				`If session "${reportSessionId}" no longer exists, skip step 1 (there is nowhere to report) and still do step 2.`,
				`If that session exists but cannot take the message yet, do neither — a later run will finish the job.`,
				"While the instructions are still inconclusive: finish the run without reporting and without disabling anything.",
			);
		}
	} else if (once) {
		lines.push(
			`When those instructions reach a conclusion you are done: this one-off task disables itself after this run (the run log is the only record).`,
		);
	} else {
		lines.push(
			`When those instructions reach a conclusion, stop future runs with autere_set_task_enabled(taskId: "${task.id}", enabled: false). There is no report target — the run log is the only record.`,
			"While the instructions are still inconclusive: finish the run without disabling anything.",
		);
	}
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "autere_schedule_task",
		label: "Schedule task",
		promptSnippet: "autere_schedule_task — background task on a cron schedule, optionally one-off (runs once)",
		description:
			"Create a recurring background task: a separate agent instance runs `prompt` from scratch (same tools as you, no memory of this conversation) each time `schedule` matches. Final answers land in the task's run log. Runs repeat until the task is disabled.\n\n" +
			"Runs inherit this session's environment and workdirs. Set `once` for a single-shot operation that runs immediately and disables itself when done; omit for repeating. Pass `model` as `provider/id` from autere_find_models (omit = user's default).\n\n" +
			"How to write `prompt`: one run must stand on its own. State what to check, how to check it with the available tools, what outcome counts as a conclusion, and what a run must do while the check is still inconclusive (usually: conclude nothing, report nothing). No ids or secrets from this conversation belong in it.\n\n" +
			"`reportTo` picks who hears a conclusive outcome: \"current\" (this session), an explicit session id, or \"none\" (run log only). For a real target, a footer is appended to `prompt` giving the run its task id, target session id and closing steps (report via autere_send_to_session, then — for repeating tasks — autere_set_task_enabled false), so `prompt` needs no ids. The report target is granted automatically. A deleted report target makes the run skip the report and disable the task.\n\n" +
			"`allowedSessions` grants the runs extra messaging targets beyond the report target and the creating session — use it when a run should message a well-known session on its own.\n\n" +
			"Returns the task id and the exact prompt runs will see.",
		parameters: Type.Object({
			name: Type.String({ description: "Short human-readable task name, shown in the autere dashboard" }),
			schedule: Type.String({
				description: "5-field cron expression (minute hour day-of-month month day-of-week), server local time. Examples: \"0 * * * *\" hourly, \"*/15 * * * *\" every 15 minutes, \"0 9 * * 1\" Mondays 09:00.",
			}),
			prompt: Type.String({
				description: "What one run does — self-contained: the check, how to perform it, what counts as a conclusion, what to do while inconclusive.",
			}),
			model: Type.Optional(Type.String({
				description: "Model for the runs as `provider/id` from autere_find_models (e.g. \"9router/glm-5.3-flash\"). Omit to fall back to the user's default model.",
			})),
			reportTo: Type.String({
				description: "Where a conclusive outcome is reported: \"current\" (this session), an explicit session id, or \"none\" for no report.",
			}),
			allowedSessions: Type.Optional(Type.Array(Type.String(), {
				description: "Extra session ids the runs may message (e.g. a well-known report session). The report target is always granted; unknown ids are rejected.",
			})),
			once: Type.Optional(Type.Boolean({
				description: "One-off background operation: the single run starts right after creation and the task disables itself when it ends (at most one run, ever). Omit for a repeating task.",
			})),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const target = resolveReportTarget(params.reportTo, ctx);
			const once = params.once === true;
			// The report target must be reachable by the run (the run may have
			// no parent, e.g. a task created from the dashboard); grant it.
			const allowedSessions = [...new Set([
				...(params.allowedSessions ?? []).map((id) => String(id).trim()).filter(Boolean),
				...(target ? [target] : []),
			])];
			const task = await api("POST", "/scheduler/tasks", {
				name: params.name,
				schedule: params.schedule,
				prompt: params.prompt,
				model: params.model || undefined,
				allowedSessions: allowedSessions.length ? allowedSessions : undefined,
				once,
				// Runs inherit this session's environment and workdirs — the
				// backend resolves cwd/workdirs from its own spawn state.
				session: currentSessionId(ctx) || undefined,
			}, signal);
			if (!task?.id) throw new Error("autere did not return the created task");
			// Two-phase create: the id only exists after POST, and the footer must carry it.
			const prompt = `${params.prompt}\n${runFooter(task, target)}`;
			await api("PUT", `/scheduler/tasks/${task.id}`, { ...task, prompt }, signal);
			// A one-off IS the background operation: start its single run now —
			// after the PUT, so the run sees the footer.
			let runId: string | undefined;
			let runLine = "";
			if (once) {
				try {
					const started = await api("POST", `/scheduler/tasks/${task.id}/run`, undefined, signal);
					runId = started?.runId;
					runLine = `one-off run started (${runId}) — autere_list_tasks shows its result\n`;
				} catch (err: any) {
					runLine = `one-off run failed to start: ${err?.message || err}\n`;
				}
			}
			return ok(
				`Scheduled task "${task.name}" (task id: ${task.id})\n` +
				`schedule: ${params.schedule} — ${once
					? "one-off: a single run, started now; the task disables itself when it ends"
					: "a fresh agent runs the prompt each time until the task is disabled"}\n` +
				`report target: ${target ? `session ${target}` : "none"}\n` +
				`model: ${params.model || "(user's default model)"}\n` +
				`messaging: ${allowedSessions.length ? allowedSessions.map((id) => `session ${id}`).join(", ") : "creator only"}\n` + runLine +
				`\nprompt runs will see:\n${clip(prompt, 1500)}`,
				{ taskId: task.id, name: task.name, schedule: params.schedule, model: params.model || null, reportTo: target, allowedSessions, once, runId },
			);
		},
	});

	pi.registerTool({
		name: "autere_list_tasks",
		label: "List tasks",
		promptSnippet: "autere_list_tasks — scheduled tasks, their state and the latest run outcome",
		description:
			"List this user's scheduled tasks: id, name, cron schedule, enabled/disabled state, the prompt runs execute (clipped) and the outcome of the most recent run.\n\n" +
			"Call it before scheduling to avoid creating a duplicate of something already running, to check on tasks you created earlier, or to get the id needed by autere_set_task_enabled. A disabled task stays listed with its run history — disabling parks a finished task, it does not delete it.",
		parameters: Type.Object({}),
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, _params, signal) {
			const data = await api("GET", "/scheduler/tasks", undefined, signal);
			const tasks: any[] = data?.tasks ?? [];
			const runs: any[] = data?.runs ?? [];
			if (tasks.length === 0) return ok("No scheduled tasks.", { tasks: [] });
			// runs come newest first
			const latest = new Map<string, any>();
			for (const r of runs) if (!latest.has(r.taskId)) latest.set(r.taskId, r);
			const lines = tasks.map((t) => {
				const r = latest.get(t.id);
				const lastRun = r
					? `last run: ${r.status} at ${iso(r.startedAt)}${r.error ? ` — ${clip(r.error, 200)}` : r.agentResult ? ` — ${clip(r.agentResult, 300)}` : ""}`
					: "no runs yet";
				return `- ${t.id}  [${t.enabled ? "enabled" : "DISABLED"}]  ${t.once ? "[one-off]  " : ""}"${t.name}"  cron: ${t.schedule}${t.model ? `  model: ${t.model}` : ""}\n  prompt: ${clip(t.prompt, 600)}\n  ${lastRun}`;
			});
			return ok(`${tasks.length} scheduled task(s):\n${lines.join("\n")}`, {
				tasks: tasks.map((t) => ({ id: t.id, name: t.name, enabled: !!t.enabled, once: !!t.once, model: t.model || null, schedule: t.schedule })),
			});
		},
	});

	pi.registerTool({
		name: "autere_set_task_enabled",
		label: "Enable/disable task",
		promptSnippet: "autere_set_task_enabled — stop or resume a scheduled task",
		description:
			"Enable or disable a scheduled task. Disabling stops all future runs while the task and its run history stay on record; enabling resumes it.\n\n" +
			"Disabling is also the completion step of a watch-until-X task: once a run has delivered its conclusive outcome, it disables its own task so the schedule stops firing. Pass the task id (autere_list_tasks, or the id in a task prompt's footer).\n\n" +
			"A session changes the tasks it created, and a task's own run may change that task; tasks created elsewhere (the dashboard, another session) are refused — the user can change them in Scheduled Tasks.",
		parameters: Type.Object({
			taskId: Type.String({ description: "The task's id" }),
			enabled: Type.Boolean({ description: "false = stop future runs, true = resume them" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const taskId = String(params.taskId).trim();
			const data = await api("GET", "/scheduler/tasks", undefined, signal);
			const task = (data?.tasks ?? []).find((t: any) => t.id === taskId);
			if (!task) throw new Error(`scheduled task "${taskId}" not found — use autere_list_tasks to see the ids`);
			// PUT replaces the task, so resend it as-is with only `enabled`
			// flipped. fromSession lets the backend refuse tasks another
			// session created (the user can always change them in the UI).
			const updated = await api("PUT", `/scheduler/tasks/${taskId}`, { ...task, enabled: params.enabled, fromSession: currentSessionId(ctx) ?? undefined }, signal);
			return ok(
				`Task "${updated?.name ?? task.name}" (${taskId}) is now ${updated?.enabled ? "enabled" : "disabled"} (schedule: ${updated?.schedule ?? task.schedule})`,
				{ taskId, enabled: !!(updated?.enabled ?? params.enabled) },
			);
		},
	});

	pi.registerTool({
		name: "autere_find_sessions",
		label: "Find sessions",
		promptSnippet: "autere_find_sessions — locate sessions and read their latest messages",
		description:
			"Find this user's sessions (the sessions behind the autere dashboard) together with their latest messages.\n\n" +
			"Only sessions this one may message are listed: itself, its parent (the session that created the task this run belongs to), its own task runs, and sessions the user paired with it — each tagged with that relationship. Unrelated sessions stay invisible; the user can allow a pair in Sessions -> Edit session -> Messaging.\n\n" +
			"Without `query` you get the most recently active sessions; with `query` (2+ characters) sessions match on name, id and message content. Each result carries the session id, name, last activity, whether a pi process is running/streaming (busy), and the last few messages, clipped. Sessions that were deleted do not appear.",
		parameters: Type.Object({
			query: Type.Optional(Type.String({ description: "Search text (name, id, message content); omit to list recent sessions" })),
			limit: Type.Optional(Type.Integer({ description: "How many sessions to return (default 5, max 10)", default: 5, minimum: 1, maximum: 10 })),
		}),
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const query = String(params.query ?? "").trim();
			const limit = Math.min(Math.max(params.limit ?? 5, 1), 10);
			const base = query.length >= 2 ? `/sessions/search?q=${encodeURIComponent(query)}` : "/sessions";
			// The backend narrows the list to sessions this one may message.
			const path = base + actorQuery(ctx, base.includes("?") ? "&" : "?");
			const found: any[] = (await api("GET", path, undefined, signal)) ?? [];
			const sessions = found.slice(0, limit);
			if (sessions.length === 0) return ok(query ? `No sessions match "${query}".` : "No sessions.", { sessions: [] });
			const blocks = await Promise.all(sessions.map(async (s: any) => {
				let messages: string[];
				try {
					const hist: any[] = (await api("GET", `/sessions/${encodeURIComponent(s.id)}/history?limit=6`, undefined, signal)) ?? [];
					messages = hist.slice(-6).map((e) => `    [${e?.role ?? "?"}] ${clip(e?.text, 300)}`);
				} catch {
					messages = ["    (history unavailable)"];
				}
				const state = s.streaming ? "streaming (busy)" : s.active ? "running, idle" : "not running";
				const rel = s.relationship ? `  [${s.relationship}]` : "";
				return `- id: ${s.id}  name: ${s.sessionName ?? "(unnamed)"}  last activity: ${iso(s.lastActivity)}  ${state}${rel}\n${messages.join("\n")}`;
			}));
			return ok(`${sessions.length} session(s):\n${blocks.join("\n")}`, {
				sessions: sessions.map((s: any) => ({
					id: s.id, name: s.sessionName ?? null, active: !!s.active, streaming: !!s.streaming, lastActivity: s.lastActivity,
				})),
			});
		},
	});

	pi.registerTool({
		name: "autere_session_changes",
		label: "Session file changes",
		promptSnippet: "autere_session_changes — files changed in a session, with diffs on request",
		description:
			"List the files changed in a session — the log behind autere's Changes tab (writes, edits, deletes recorded from the file tools and bash commands), each with tool, change kind and time.\n\n" +
			"Use it when the user asks whether something was changed in this session: the answer survives even when the file's content has left your context. Pass `path` to narrow to one file (case-insensitive fragment) and `includeDiff` to get the recorded diff text. Defaults to the calling session; pass `session` to read another one.\n\n" +
			"The log is append-only: one entry per change, so a file edited three times appears three times. Paths are relative to the session's working directory unless absolute. Changes made outside the agent (an editor, another machine) are not recorded. Another session's log is readable only when it is related (parent, child task run, or a session the user paired with this one).",
		parameters: Type.Object({
			path: Type.Optional(Type.String({ description: 'Only entries whose path contains this fragment, case-insensitive (e.g. "src/app.ts")' })),
			session: Type.Optional(Type.String({ description: 'Session id to read; omit for the calling session ("current" also works)' })),
			includeDiff: Type.Optional(Type.Boolean({ description: "Include diff text (last 10 matching entries, 4000 chars each)" })),
		}),
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const wanted = String(params.session ?? "").trim();
			const sessionId = wanted && wanted !== "current" ? wanted : currentSessionId(ctx);
			if (!sessionId) throw new Error('no session context here — pass an explicit `session` id (see autere_find_sessions)');
			const all: any[] = (await api("GET", `/sessions/${encodeURIComponent(sessionId)}/file-changes${actorQuery(ctx)}`, undefined, signal)) ?? [];
			const rows = (Array.isArray(all) ? all : []).filter((e) => e && e.path);
			const needle = String(params.path ?? "").trim().toLowerCase();
			const matched = needle ? rows.filter((e) => String(e.path).toLowerCase().includes(needle)) : rows;

			if (matched.length === 0) {
				const text = needle
					? `No recorded change matching "${params.path}" in this session (${rows.length} change(s) to other files).`
					: "No file changes recorded in this session.";
				return ok(text, { session: sessionId, total: rows.length, entries: [] });
			}

			if (!needle) {
				const files = new Map<string, { changes: Set<string>; tools: Set<string>; count: number; last: number }>();
				for (const e of matched) {
					const f = files.get(e.path) ?? { changes: new Set<string>(), tools: new Set<string>(), count: 0, last: 0 };
					if (e.change) f.changes.add(String(e.change));
					if (e.tool) f.tools.add(String(e.tool));
					f.count++;
					f.last = Math.max(f.last, Number(e.ts) || 0);
					files.set(e.path, f);
				}
				const ordered = [...files.entries()].sort((a, b) => b[1].last - a[1].last || a[0].localeCompare(b[0]));
				const shown = ordered.slice(0, 60);
				const lines = shown.map(([p, f]) =>
					`- ${p} — ${[...f.changes].join("/") || "changed"} (${[...f.tools].join(", ") || "?"}), ${f.count}x, last ${iso(f.last)}`);
				if (ordered.length > shown.length) lines.push(`... and ${ordered.length - shown.length} more file(s)`);
				return ok(
					`${ordered.length} file(s) changed in this session (${matched.length} change(s)):\n${lines.join("\n")}`,
					{ session: sessionId, total: matched.length, files: ordered.length,
						entries: shown.map(([p, f]) => ({ path: p, changes: [...f.changes], tools: [...f.tools], count: f.count, last: f.last })) },
				);
			}

			const tail = matched.slice(-10);
			const blocks = tail.map((e, i) => {
				const head = `  ${i + 1}. ${iso(e.ts)} — ${e.tool || "?"} (${e.change || "changed"})`;
				if (!params.includeDiff) {
					const firstLine = String(e.diff ?? "").split("\n")[0]?.trim();
					return firstLine ? `${head}\n     ${firstLine}` : head;
				}
				const diff = String(e.diff ?? "");
				const body = diff.length > 4000 ? `${diff.slice(0, 4000)}\n... (${diff.length - 4000} chars clipped)` : diff;
				return `${head}\n${body.replace(/^/gm, "     ")}`;
			});
			const skipped = matched.length - tail.length;
			return ok(
				`${matched.length} change(s) matching "${params.path}" in this session${skipped > 0 ? ` (showing the last ${tail.length})` : ""}:\n${blocks.join("\n")}`,
				{ session: sessionId, total: matched.length,
					entries: tail.map((e: any) => ({ path: e.path, change: e.change ?? null, tool: e.tool ?? null, ts: e.ts ?? null })) },
			);
		},
	});

	pi.registerTool({
		name: "autere_find_models",
		label: "Find models",
		promptSnippet: "autere_find_models — models a session or background task can run on (provider/id)",
		description:
			"List the models this user can run: the `provider/id` pair (e.g. \"9router/glm-5.3-flash\"), which is exactly the string a scheduled task's `model` field and a session's model selector expect, plus each model's display name. An empty list means no model is configured for this user yet.\n\n" +
			"Pass `currentProvider: true` to list only this session's provider — the way to keep a scheduled task on the same provider as this session.",
		parameters: Type.Object({
			currentProvider: Type.Optional(Type.Boolean({
				description: "Only models from this session's current provider",
			})),
		}),
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const provider = ctx.model?.provider ?? "";
			let models: any[] = (await api("GET", "/session/models", undefined, signal)) ?? [];
			if (params.currentProvider === true) {
				if (!provider) {
					return ok("This session has no current model, so there is no provider to filter by.", { provider: null, models: [] });
				}
				models = models.filter((m) => m.provider === provider);
				if (models.length === 0) {
					return ok(`No models are enabled for this session's provider (${provider}) — see Settings → Models.`, { provider, models: [] });
				}
			}
			if (models.length === 0) {
				return ok("No models are enabled for this user — nothing to choose from (see Settings → Models).", { provider: provider || null, models: [] });
			}
			const scope = params.currentProvider === true ? ` for provider ${provider}` : "";
			const lines = models.map((m) => `- ${m.provider}/${m.id}${m.name && m.name !== m.id ? `  (${m.name})` : ""}`);
			return ok(`${models.length} model(s)${scope} available:\n${lines.join("\n")}`, {
				provider: provider || null,
				models: models.map((m) => ({ id: `${m.provider}/${m.id}`, name: m.name || m.id })),
			});
		},
	});

	pi.registerTool({
		name: "autere_session_state",
		label: "Session state",
		promptSnippet: "autere_session_state — this session's provider, model and runtime status",
		description:
			"Show the current session's runtime state: session id and name, model and its provider, thinking level, whether it is idle or active, pending messages, context usage and cwd.\n\n" +
			"Use the provider with autere_find_models(currentProvider: true) to keep a scheduled task on the same provider as this session.",
		parameters: Type.Object({}),
		annotations: { readOnlyHint: true },
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const model = ctx.model;
			const usage = ctx.getContextUsage();
			const pending = ctx.hasPendingMessages();
			const idle = ctx.isIdle();
			const state = {
				sessionId: currentSessionId(ctx),
				sessionName: ctx.sessionManager.getSessionName() ?? null,
				provider: model?.provider ?? null,
				model: model ? { id: model.id, name: model.name || model.id } : null,
				thinkingLevel: ctx.thinkingLevel ?? null,
				idle,
				pendingMessages: pending,
				contextUsage: usage ? { tokens: usage.tokens, percent: usage.percent, contextWindow: usage.contextWindow } : null,
				cwd: ctx.cwd ?? null,
			};
			const context = usage
				? (usage.tokens != null ? `${usage.tokens} tokens (${usage.percent ?? "?"}% of ${usage.contextWindow})` : `unknown of ${usage.contextWindow}`)
				: "unknown";
			const lines = [
				`session: ${state.sessionId ?? "(unknown)"}${state.sessionName ? ` "${state.sessionName}"` : ""}`,
				`model: ${model ? `${model.provider}/${model.id}${model.name && model.name !== model.id ? ` (${model.name})` : ""}` : "(none)"}`,
				`provider: ${state.provider ?? "(none)"}`,
				`thinking: ${state.thinkingLevel ?? "(default)"}`,
				`state: ${idle ? "idle" : "active"}${pending ? ", pending messages" : ""}`,
				`context: ${context}`,
				`cwd: ${state.cwd ?? "(unknown)"}`,
			];
			return ok(lines.join("\n"), state);
		},
	});

	pi.registerTool({
		name: "autere_create_session",
		label: "Create session",
		promptSnippet: "autere_create_session — create a new session (same workdirs/sandbox as this session)",
		description:
			"Create a new standalone session (not a scheduled task). The new session inherits the requesting session's workdirs and sandbox, and may optionally narrow workdirs to a subset of the requesting session's own workdirs — it can never use other directories or escape the sandbox.\n\n" +
			"`name` is optional; omit it to auto-name like the dashboard's new-session dialog. `initialPrompt`, when given, is sent as the new session's first user message. Returns the new session id; the new session is linked as a child of this session so you can message it later with autere_send_to_session.",
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Session name (omit for an auto-generated name)" })),
			initialPrompt: Type.Optional(Type.String({ description: "First user message sent to the new session" })),
			workdirs: Type.Optional(Type.Array(Type.String(), {
				description: "Optional subset of the requesting session's workdirs; omit to inherit all of them. Paths outside the requesting session's workdirs are rejected.",
			})),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const sessionId = currentSessionId(ctx);
			if (!sessionId) throw new Error("no session context here — autere_create_session needs the calling session");
			const sessionName = String(params.name ?? "").trim();
			const workdirs = Array.isArray(params.workdirs) ? params.workdirs.map(String).filter(Boolean) : [];
			const res = await api("POST", "/sessions", {
				...(sessionName ? { sessionName } : {}),
				...(workdirs.length ? { workdirs } : {}),
				fromSession: sessionId,
			}, signal);
			const createdId = res?.sessionState?.sessionId
				?? (typeof res?.navigateUrl === "string" ? res.navigateUrl.split("/").pop() : undefined);
			if (!createdId) throw new Error("autere did not return the new session id");
			const prompt = String(params.initialPrompt ?? "").trim();
			let promptSent = false;
			let promptError: string | undefined;
			if (prompt) {
				try {
					await api("POST", "/session/messages", {
						sessionId: createdId,
						message: prompt,
						type: "prompt",
						fromSession: sessionId,
					}, signal);
					promptSent = true;
				} catch (err: any) {
					promptError = String(err?.message || err);
				}
			}
			const createdName = res?.sessionState?.sessionName ?? (sessionName || null);
			const lines = [`Created session ${createdId}${createdName ? ` "${createdName}"` : ""}.`];
			if (prompt) lines.push(promptError ? `Initial prompt failed: ${promptError}` : "Initial prompt sent.");
			return ok(lines.join("\n"), {
				sessionId: createdId,
				sessionName: createdName,
				sessionFile: res?.sessionState?.sessionFile ?? null,
				initialPromptSent: promptSent,
				...(promptError ? { initialPromptError: promptError } : {}),
			});
		},
	});

	pi.registerTool({
		name: "autere_send_to_session",
		label: "Send to session",
		promptSnippet: "autere_send_to_session — deliver a message to another session as a user message",
		description:
			"Deliver a message to another session as a fresh user message — the target agent reacts to it as if its own user typed it. An idle session is woken up; a mid-turn session queues the message as a steer instead of dropping it, and the result reports `queued: true`." +
			"\n\n" +
			"`sessionId` — an id from autere_find_sessions, an id a scheduled task's prompt footer names, or \"current\" for this session. Make `message` self-contained: the target agent cannot see this conversation. A deleted session gets no delivery (the result says so) — a deleted conversation cannot be recreated.\n\n" +
			"Sessions may message their parent, their own task runs and sessions the user paired with them. Anything else is refused — do not retry; ask the user to allow it in Sessions -> Edit session -> Messaging, or run the work as a child task with autere_schedule_task.",
		parameters: Type.Object({
			sessionId: Type.String({ description: "Target session id, or \"current\"" }),
			message: Type.String({ description: "The message the target session's agent should act on" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const requested = String(params.sessionId ?? "").trim();
			const sessionId = requested === "current" ? currentSessionId(ctx) : requested;
			if (!sessionId) {
				throw new Error(`sessionId "${requested}" is not available here — pass an explicit session id from autere_find_sessions`);
			}
			const sessions: any[] = (await api("GET", "/sessions", undefined, signal)) ?? [];
			const target = sessions.find((s) =>
				s.id === sessionId || String(s.sessionFile ?? "").split("/").pop()?.replace(/\.jsonl$/, "") === sessionId);
			if (!target) {
				return ok(
					`Session "${requested}" was not found — it no longer exists (deleted?). Nothing was delivered; skip the report.`,
					{ delivered: false, reason: "not_found" },
				);
			}
			let res: any;
			try {
				res = await api("POST", "/session/messages", {
					sessionId: target.id,
					message: params.message,
					type: "prompt",
					// Self-identify: the backend stamps task-run deliveries so chat
					// renders them with a distinct "task" sender, and enforces the
					// cross-session messaging rules.
					fromSession: currentSessionId(ctx) ?? undefined,
				}, signal);
			} catch (err: any) {
				if (/not allowed to message/i.test(String(err?.message))) {
					return ok(
						`Not delivered: this session is not allowed to message "${target.sessionName ?? target.id}". ` +
						`Sessions may message their parent, their own task runs and sessions the user paired with them. ` +
						`Ask the user to allow it in Sessions -> Edit session -> Messaging, or run the work as a child task (autere_schedule_task).`,
						{ delivered: false, reason: "not_allowed", sessionId: target.id },
					);
				}
				throw err;
			}
			const name = target.sessionName ?? target.id;
			if (res?.queued) {
				return ok(
					`Session "${name}" was busy (mid-turn) — your message is queued and it will act on it as soon as it completes the current turn.`,
					{ delivered: true, queued: true, sessionId: target.id },
				);
			}
			return ok(`Delivered to session "${name}" (${target.id}) as a user message.`, { delivered: true, sessionId: target.id });
		},
	});

	pi.registerTool({
		name: "autere_persona",
		label: "Persona",
		promptSnippet: "autere_persona — list personas, or switch this session's persona",
		description:
			"Personas are named system prompts the autere user keeps; a session can bind one. Call without `persona` to list the available ones (name, id, description) and to see which persona this session currently uses.\n\n" +
			"Pass a name or id to bind it to THIS session — it applies from the next turn. Pass \"none\" to clear it. Only the personas of this session's autere user exist; an unknown name fails with the list of valid ones.",
		parameters: Type.Object({
			persona: Type.Optional(Type.String({ description: "Persona name or id to bind; \"none\" clears the binding; omit to list" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const sessionId = currentSessionId(ctx);
			const ref = String(params.persona ?? "").trim();
			const personas: any[] = (await api("GET", "/personas", undefined, signal)) ?? [];

			if (!ref) {
				const state: any = await api("GET", `/session/state${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`, undefined, signal)
					.catch(() => null);
				const active = state?.persona ?? null;
				if (personas.length === 0) return ok("No personas are defined for this user.", { personas: [], active });
				const lines = personas.map((p) =>
					`- ${p.name} (id: ${p.id})${p.description ? ` — ${clip(p.description, 120)}` : ""}`);
				return ok(
					`${personas.length} persona(s); this session uses ${active ? `"${active.name}"` : "none"}:\n${lines.join("\n")}`,
					{ personas: personas.map((p) => ({ id: p.id, name: p.name })), active },
				);
			}

			const res = await api("PUT", "/session/persona", {
				sessionId: sessionId ?? undefined,
				personaId: ref.toLowerCase() === "none" ? null : ref,
			}, signal);
			const bound = res?.persona ?? null;
			return ok(
				bound ? `Persona for this session is now "${bound.name}".` : "Persona binding cleared for this session.",
				{ persona: bound },
			);
		},
	});

	pi.registerTool({
		name: "autere_issue",
		label: "Create or update issue",
		promptSnippet: "autere_issue — create or update an issue shown in the autere Issues view",
		description:
			"Create or update an issue in the autere Issues view — the place for something the user must look at later (a monitor found a failed external thing, a check broke, a deployment is stuck).\n\n" +
			"Issues are keyed by `id`: posting the same `id` again REPLACES `content` and bumps the issue's update time, so a task that re-checks the same thing on every run keeps one issue instead of piling up duplicates. Posting identical content is a no-op (no timestamp change, no notification). Use one stable id per thing (e.g. \"backup-job\", \"thing\"), 1-100 characters of letters, digits, \".\", \"_\" or \"-\".\n\n" +
			"`severity` is \"info\", \"warning\", \"error\" or \"critical\" (default \"info\"). `content` is markdown, e.g. \"thing failed, see [details](https://example.org/thing)\".\n\n" +
			"The user sees a badge until they acknowledge the issue; they are notified of new/changed issues only if they enabled that in Settings → Notifications.",
		parameters: Type.Object({
			id: Type.String({ description: "Stable identifier of the thing the issue is about, e.g. \"backup-job\"" }),
			severity: Type.Optional(Type.Union([
				Type.Literal("info"), Type.Literal("warning"), Type.Literal("error"), Type.Literal("critical"),
			], { description: "Severity: info, warning, error or critical (default info)" })),
			content: Type.String({ description: "Markdown body of the issue — what is wrong and where to look" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const id = String(params.id ?? "").trim();
			if (!id) throw new Error("id is empty — an issue needs a stable identifier");
			if (!/^[A-Za-z0-9._-]{1,100}$/.test(id)) {
				throw new Error(`id "${id}" is not valid — use 1-100 characters of letters, digits, ".", "_" or "-"`);
			}
			const res = await api("POST", "/issues", {
				id,
				severity: params.severity ?? "info",
				content: String(params.content ?? ""),
				// The notification opens this session's Issues view
				sessionId: currentSessionId(ctx) ?? undefined,
			}, signal);
			const issue = res ?? {};
			const text = res?.created
				? `Created issue "${id}" (${issue.severity ?? params.severity}).`
				: res?.changed
					? `Updated issue "${id}" (${issue.severity ?? params.severity}).`
					: `Issue "${id}" already has this content — nothing changed.`;
			return ok(text, { issue, created: res?.created === true, changed: res?.changed === true });
		},
	});

	pi.registerTool({
		name: "autere_issues",
		label: "Find / acknowledge / delete issues",
		promptSnippet: "autere_issues — list or find issues, acknowledge or delete one by id",
		description:
			"Work with the autere Issues view — the named notes agents write with autere_issue and the user tracks on the dashboard. Pick an `op`:\n\n" +
			"- \"list\" — issues, most recently updated first. Pass `id` to find one issue, `acknowledged` to filter (false = still unattended).\n" +
			"- \"acknowledge\" — mark issue `id` as seen: it leaves the user's header badge until the issue changes again. It stays in the list.\n" +
			"- \"delete\" — remove issue `id` for good. Use it when the thing it tracked is fine again, not merely acknowledged.\n\n" +
			"Only acknowledge or delete on the user's instruction, or when your own re-check proves the issue is resolved; otherwise report and leave the issue to the user.",
		parameters: Type.Object({
			op: Type.Union([
				Type.Literal("list"), Type.Literal("acknowledge"), Type.Literal("delete"),
			], { description: "list | acknowledge | delete" }),
			id: Type.Optional(Type.String({ description: "Issue identifier (required for acknowledge and delete; optional filter for list)" })),
			acknowledged: Type.Optional(Type.Boolean({ description: "list only: true = only acknowledged issues, false = only unattended ones" })),
		}),
		async execute(_toolCallId, params, signal) {
			const id = String(params.id ?? "").trim();
			if (params.op !== "list" && !id) throw new Error(`op "${params.op}" needs the issue \`id\``);

			if (params.op === "list") {
				const all: any[] = (await api("GET", "/issues", undefined, signal)) ?? [];
				const wants = params.acknowledged;
				const found = all.filter((i) =>
					(!id || i.id === id) && (wants === undefined || i.acknowledged === wants));
				const text = found.length === 0
					? (id ? `No issue with id "${id}".` : "No issues.")
					: found.map(issueLine).join("\n");
				return ok(text, { issues: found });
			}

			if (params.op === "acknowledge") {
				const issue = await api("PUT", `/issues/${encodeURIComponent(id)}`, { acknowledged: true }, signal);
				return ok(`Acknowledged issue "${id}" (${issue?.severity ?? "unknown severity"}).`, { issue });
			}

			await api("DELETE", `/issues/${encodeURIComponent(id)}`, undefined, signal);
			return ok(`Deleted issue "${id}".`, { deleted: id });
		},
	});

	pi.registerTool({
		name: "autere_tools",
		label: "List scripted tools",
		promptSnippet: "autere_tools — the autere scripted-tool library (names, parameters, enabled state)",
		description:
			"List the autere scripted-tool library: small JavaScript tools an admin keeps on the Tools page. Each tool is one `toolCall(...)` function; the arguments named in its source are the parameters a caller passes.\n\n" +
			"Without `name` this returns every tool with its description, parameters, enabled state and timeout. With `name` it also returns the tool's full source.",
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Return this tool's full source too" })),
		}),
		async execute(_toolCallId, params, signal) {
			const all: any[] = (await api("GET", "/tools", undefined, signal)) ?? [];
			const name = String(params.name ?? "").trim();
			const tools = name ? all.filter((t) => t.name === name) : all;
			if (tools.length === 0) {
				return ok(name ? `No tool named "${name}".` : "No scripted tools are defined.", { tools: [] });
			}
			const lines = tools.map((t) => {
				const args = (t.params ?? []).map((p: any) => p.name + (p.required ? "" : "?")).join(", ");
				const access = [t.allowFs ? "fs" : "", t.allowNet ? "net" : ""].filter(Boolean).join(" ") || "none";
				const head = `${t.enabled ? "(enabled)" : "(disabled)"} ${t.name} — ${String(t.description ?? "").replace(/\s+/g, " ").trim()} — parameters: ${args || "none"} — timeout ${Math.round((t.timeoutMs ?? 0) / 1000)}s — access: ${access}`;
				return name ? `${head}\n${t.script}` : head;
			});
			return ok(lines.join("\n\n"), { tools });
		},
	});

	pi.registerTool({
		name: "autere_save_tool",
		label: "Create / update scripted tool",
		promptSnippet: "autere_save_tool — create or replace a scripted tool (admin)",
		description:
			"Create or replace a scripted tool in the autere Tools library (admins only — the backend refuses other roles). A tool is the source of one `toolCall(...)` function plus a description; the function's parameter names become the arguments callers pass.\n\n" +
			"The script runs in its own jailed process with no environment. `allowFs` gives it an EMPTY, throwaway directory as its entire filesystem (read/write, deleted after the run — never the host tree); `allowNet` lets it open network connections. Both default to false. It must return a JSON-serializable value (what the caller gets back); `console.log` output is captured separately. `timeoutMs` caps a run (max 300000). The save replaces the tool of the same name.",
		parameters: Type.Object({
			name: Type.String({ description: "Tool name (1-100 letters, digits, \".\", \"_\" or \"-\")" }),
			description: Type.String({ description: "What the tool does — callers see this" }),
			script: Type.String({ description: "JavaScript defining `function toolCall(...)` (or `const toolCall = async (...) => ...`)" }),
			enabled: Type.Optional(Type.Boolean({ description: "Callable (default true)" })),
			allowFs: Type.Optional(Type.Boolean({ description: "Filesystem access to an empty throwaway directory (default false)" })),
			allowNet: Type.Optional(Type.Boolean({ description: "Network access (default false)" })),
			timeoutMs: Type.Optional(Type.Number({ description: "Run timeout in milliseconds, 1000-300000 (default 30000)" })),
		}),
		async execute(_toolCallId, params, signal) {
			const name = String(params.name ?? "").trim();
			const tool = await api("PUT", `/tools/${encodeURIComponent(name)}`, {
				name,
				description: params.description,
				script: params.script,
				enabled: params.enabled,
				allowFs: params.allowFs,
				allowNet: params.allowNet,
				timeoutMs: params.timeoutMs,
			}, signal);
			const args = (tool?.params ?? []).map((p: any) => p.name + (p.required ? "" : "?")).join(", ") || "none";
			const access = [tool?.allowFs ? "fs" : "", tool?.allowNet ? "net" : ""].filter(Boolean).join(" ") || "none";
			return ok(
				`${tool?.created ? "Created" : "Updated"} tool "${tool?.name}" — parameters: ${args}, ${tool?.enabled ? "enabled" : "disabled"}, timeout ${Math.round((tool?.timeoutMs ?? 0) / 1000)}s, access: ${access}.`,
				{ tool },
			);
		},
	});

	pi.registerTool({
		name: "autere_delete_tool",
		label: "Delete scripted tool",
		promptSnippet: "autere_delete_tool — remove a scripted tool (admin)",
		description: "Remove a scripted tool from the autere Tools library for good (admins only). Only delete on the user's instruction or when you created the tool yourself and it is obsolete.",
		parameters: Type.Object({
			name: Type.String({ description: "Tool name" }),
		}),
		async execute(_toolCallId, params, signal) {
			const name = String(params.name ?? "").trim();
			if (!name) throw new Error("name is required");
			await api("DELETE", `/tools/${encodeURIComponent(name)}`, undefined, signal);
			return ok(`Deleted tool "${name}".`, { deleted: name });
		},
	});

	pi.registerTool({
		name: "autere_run_tool",
		label: "Run scripted tool",
		promptSnippet: "autere_run_tool — call a scripted tool with its declared arguments",
		description:
			"Call a scripted tool from the autere Tools library. Pass every argument the tool's `toolCall(...)` declares in `args` (use autere_tools to see them); unknown or missing required arguments are refused. Disabled tools cannot run.\n\n" +
			"The run happens in a separate jailed process and is killed at the tool's timeout, so it can never hang the session. Returns the tool's returned value plus any console output it wrote.",
		parameters: Type.Object({
			name: Type.String({ description: "Tool name" }),
			args: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "The tool's parameters, keyed by name" })),
		}),
		async execute(_toolCallId, params, signal) {
			const name = String(params.name ?? "").trim();
			if (!name) throw new Error("name is required");
			const run = await api("POST", `/tools/${encodeURIComponent(name)}/run`, { args: params.args ?? {} }, signal);
			const output = run?.output ? `\nconsole output:\n${clip(run.output, 2000)}` : "";
			return ok(
				`Tool "${name}" returned (${run?.durationMs ?? 0}ms):\n${clip(JSON.stringify(run?.result ?? null, null, 2), 4000)}${output}`,
				{ result: run?.result ?? null, output: run?.output ?? "", durationMs: run?.durationMs ?? 0 },
			);
		},
	});

	pi.registerTool({
		name: "send_notification",
		label: "Send notification",
		promptSnippet: "send_notification — OS-level notification on the user's devices",
		description:
			"Send an OS-level notification to the user's devices — for something that needs their attention outside this chat.\n\n" +
			"`content` is the body, at most 256 characters. The notification's subject is the session's name (its id when the session has no name) and tapping it opens that session; `sessionId` defaults to this session.\n\n" +
			"The user chooses in Settings → Notifications which notifications they receive. When explicit notifications are off, or no device is subscribed, the call still succeeds but reports `delivered: false` with a `reason` — relay that reason instead of retrying.",
		parameters: Type.Object({
			content: Type.String({ description: "Notification body, at most 256 characters" }),
			sessionId: Type.Optional(Type.String({ description: "Session the notification is about — defaults to this session" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const content = String(params.content ?? "");
			if (!content.trim()) throw new Error("content is empty — the notification body is required");
			const length = [...content].length;
			if (length > 256) {
				throw new Error(`content is ${length} characters — notifications are limited to 256 characters; shorten it and retry`);
			}
			const sessionId = String(params.sessionId ?? "").trim() || currentSessionId(ctx);
			if (!sessionId) throw new Error("sessionId is unavailable here — pass an explicit session id from autere_find_sessions");
			const res = await api("POST", "/notifications/send", { sessionId, content }, signal);
			if (!res?.delivered) {
				return ok(`Notification NOT sent: ${res?.reason ?? "delivery failed"}`, {
					delivered: false, sessionId, reason: res?.reason ?? "delivery failed",
				});
			}
			return ok(`Notification sent to the subscribed devices (subject: ${res.subject ?? sessionId}).`, { delivered: true, subject: res.subject ?? sessionId });
		},
	});

	pi.registerTool({
		name: "agui_activity",
		label: "Emit AG-UI activity",
		promptSnippet: "agui_activity — emit an AG-UI ACTIVITY_SNAPSHOT/ACTIVITY_DELTA (structured UI) to an AG-UI client",
		description:
			"Emit a structured ACTIVITY into an AG-UI client's run stream (AG-UI 1.0 activity events). Use it when the client renders something richer than a chat transcript — a table, chart, canvas or A2UI surface — instead of formatting it as Markdown.\n\n" +
			"`activityType` names the renderer the client must have (the client maps it to a component); ask the client's author which type it expects when unsure. `content` is the JSON payload of an ACTIVITY_SNAPSHOT; `patch` is an array of RFC 6902 operations and becomes an ACTIVITY_DELTA applied to the activity already shown. `messageId` (default: the activityType) identifies one surface: sending the same messageId again REPLACES it, so a dashboard that updates in place should keep the id stable and pass `replace: false` only when the first snapshot must win.\n\n" +
			"Activity events live inside a running AG-UI stream: if no AG-UI client is attached to this session (dashboard-only, or between runs) the call reports 409 and nothing is shown — then fall back to Markdown rather than describing the surface you meant to send.",
		parameters: Type.Object({
			activityType: Type.String({ description: "Renderer name the client maps to a component, e.g. \"a2ui\" or \"MOON_PHASES\" (<= 100 chars)" }),
			content: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "ACTIVITY_SNAPSHOT payload — a JSON object" })),
			patch: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Any()), { description: "ACTIVITY_DELTA payload — RFC 6902 operations applied to the existing activity" })),
			messageId: Type.Optional(Type.String({ description: "Identifies one activity surface; defaults to activityType" })),
			replace: Type.Optional(Type.Boolean({ description: "Snapshot only: replace an existing activity with this messageId (default true)" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const sessionId = currentSessionId(ctx);
			if (!sessionId) throw new Error("session id is unavailable here — AG-UI activity needs the calling session");
			const body: Record<string, unknown> = { sessionId, activityType: params.activityType };
			if (params.content !== undefined) body.content = params.content;
			if (params.patch !== undefined) body.patch = params.patch;
			if (params.messageId) body.messageId = params.messageId;
			if (params.replace !== undefined) body.replace = params.replace;
			let res: any;
			try {
				res = await api("POST", "/agui/activity", body, signal);
			} catch (err: any) {
				if (err?.status === 409) {
					return ok("NOT delivered: no AG-UI client is streaming this session, so activity events have nowhere to go — present the content as Markdown instead.", { delivered: false, reason: String(err.message) });
				}
				throw err;
			}
			if (!res?.delivered) {
				return ok(`NOT delivered: ${res?.reason ?? "the backend did not confirm delivery"} — use Markdown instead.`, { delivered: false });
			}
			return ok(`Delivered ${res.type} "${res.messageId}" (activityType ${params.activityType}) to the AG-UI client.`, res);
		},
	});
}
