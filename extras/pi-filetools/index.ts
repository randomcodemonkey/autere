/**
 * pi-filetools — file plumbing between the user and the agent:
 *
 * 1. Attachment intake: saves images attached to user prompts to the
 *    pi-env's uploads/ directory and appends the saved paths to the prompt
 *    text (image blocks are kept, so vision models still see them).
 * 2. save_file tool: lets the agent hand a file to the user (downloadable
 *    file card in dashboards like autere) via a file_saved session entry.
 * 3. Bash edit detection: diffs files changed by bash commands (command
 *    write-targets + sweep of the cwd and of every directory the command
 *    cd's into) into file_change entries, rendered as edit
 *    cards. Both the snapshot and the diff sweep cover the cwd plus every
 *    directory the command cd's into, and a freshly stamped file is
 *    verified by content (a fast same-size rewrite can keep mtime+size).
 *    Folders in EDIT_IGNORE_PATHS (colon-separated, default /tmp)
 *    are skipped; .git folders are always skipped at any depth. Chat cards
 *    cap at 10 per command with a summary line; the JSONL records all.
 * 4. Edit/write tracking: hooks edit and write tool results to compute
 *    diffs and write them to a per-session JSONL file in the pi-env
 *    (<env>/file-changes/<session-id>.jsonl) for the autere changes tab.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { basename as pathBasename, extname, join, relative, resolve } from "node:path";
import { Type } from "typebox";
import { createTwoFilesPatch } from "diff";

interface InputImage {
	type: "image";
	data: string; // base64, no data: prefix
	mimeType: string;
}

interface FileChangeEntry {
	ts: number;
	path: string;
	tool: string;
	change: string;
	diff: string;
}

function agentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

const MIME_BY_EXT: Record<string, string> = {
	".pdf": "application/pdf", ".csv": "text/csv", ".txt": "text/plain",
	".md": "text/markdown", ".json": "application/json", ".xml": "application/xml",
	".zip": "application/zip", ".gz": "application/gzip", ".tar": "application/x-tar",
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
	".doc": "application/msword", ".xls": "application/vnd.ms-excel",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".mp3": "audio/mpeg", ".mp4": "video/mp4", ".wav": "audio/wav", ".svg": "image/svg+xml",
};

export default function (pi: any) {
	// ── File-changes tracking (per-session JSONL for autere) ──
	let fileChangesPath: string | null = null;
	let fileChangesCount = 0;
	const MAX_FILE_CHANGES = 10000;
	let sessionId = `anon-${process.pid}-${randomUUID()}`;

	const ensureFileChangesDir = (envDir: string): string => {
		const dir = join(envDir, "file-changes");
		try { mkdirSync(dir, { recursive: true }); } catch {}
		return dir;
	};

	// ── Cross-session change ledger ──
	// Every filetools instance of an env (all of a user's sessions) appends
	// explicit events: tool claims before edit/write execute, changes when
	// they are emitted, and bash command start/end windows. A bash sweep may
	// only report a change it can attribute to its own command; changes
	// claimed by another session or ambiguous because another bash command
	// was running when the file changed are skipped (their cache still
	// advances so a later sweep does not claim them).
	const ledgerPath = join(agentDir(), "file-changes", ".changes-ledger.jsonl");
	const LEDGER_WINDOW_MS = 2000;
	const CLOCK_SKEW_MS = 100;
	const TOOL_CLAIM_TTL_MS = 10 * 60 * 1000;
	const CMD_STALE_MS = 24 * 60 * 60 * 1000;
	const LEDGER_RETENTION_MS = 6 * 60 * 60 * 1000;
	type PathClaim = { ts: number; mtime: number | null };
	const pathClaims = new Map<string, PathClaim[]>();
	const activeClaims = new Map<string, { session: string; path: string; ts: number }>();
	const activeCmds = new Map<string, { session: string; start: number; seq: number }>();
	const completedCmds: { session: string; start: number; end: number; endSeq: number }[] = [];
	let ledgerOffset = 0;
	let lastPrune = 0;
	let ledgerSeq = 0;

	const addPathClaim = (path: string, ts: number, mtime: number | null): void => {
		const arr = pathClaims.get(path) || [];
		arr.push({ ts, mtime });
		if (arr.length > 64) arr.splice(0, arr.length - 64);
		pathClaims.set(path, arr);
	};

	const resetLedger = (): void => {
		ledgerOffset = 0;
		ledgerSeq = 0;
		pathClaims.clear();
		activeClaims.clear();
		activeCmds.clear();
		completedCmds.length = 0;
	};

	const pruneLedger = (now: number): void => {
		if (now - lastPrune < 60_000) return;
		lastPrune = now;
		const cutoff = now - LEDGER_RETENTION_MS;
		for (const [path, arr] of pathClaims) {
			const kept = arr.filter((e) => (e.mtime !== null ? e.mtime >= cutoff : e.ts >= cutoff));
			if (kept.length) pathClaims.set(path, kept);
			else pathClaims.delete(path);
		}
		const keptCmds = completedCmds.filter((c) => c.end >= cutoff);
		completedCmds.length = 0;
		completedCmds.push(...keptCmds);
		for (const [id, c] of activeClaims) if (now - c.ts > TOOL_CLAIM_TTL_MS) activeClaims.delete(id);
		for (const [id, c] of activeCmds) if (now - c.start > CMD_STALE_MS) activeCmds.delete(id);
	};

	// Offset-based incremental reader: appends from any instance are ingested
	// up to the last complete newline, never skipped because of a same-tick
	// mtime or a local stat race. A truncated/rotated ledger restarts at 0.
	const loadLedger = (): void => {
		let fd = 0;
		try {
			const st = statSync(ledgerPath);
			if (st.size < ledgerOffset) resetLedger();
			if (st.size === ledgerOffset) return;
			fd = openSync(ledgerPath, "r");
			const buf = Buffer.allocUnsafe(st.size - ledgerOffset);
			const got = readSync(fd, buf, 0, buf.length, ledgerOffset);
			closeSync(fd);
			fd = 0;
			const text = buf.subarray(0, got).toString("utf-8");
			const end = text.lastIndexOf("\n");
			if (end < 0) return;
			const complete = text.slice(0, end + 1);
			ledgerOffset += Buffer.byteLength(complete, "utf-8");
			for (const line of complete.split("\n")) {
				if (!line.trim()) continue;
				ledgerSeq++;
				try {
					const e = JSON.parse(line);
					if (!e || typeof e !== "object") continue;
					if (!e.kind && typeof e.path === "string") {
						// Legacy {ts, path} rows (file mtime; deletions used emit time)
						const ts = Number(e.ts) || 0;
						addPathClaim(e.path, ts, e.mtime === null ? null : ts);
						continue;
					}
					switch (e.kind) {
						case "change":
							if (typeof e.path === "string") {
								const mtime = typeof e.mtime === "number" ? e.mtime : null;
								addPathClaim(e.path, mtime ?? (Number(e.ts) || 0), mtime);
							}
							break;
						case "claim-start":
							if (e.id && typeof e.path === "string") activeClaims.set(e.id, { session: String(e.session || ""), path: e.path, ts: Number(e.ts) || 0 });
							break;
						case "claim-end":
							if (e.id) activeClaims.delete(e.id);
							break;
						case "cmd-start":
							if (e.id) activeCmds.set(e.id, { session: String(e.session || ""), start: Number(e.ts) || 0, seq: ledgerSeq });
							break;
						case "cmd-end": {
							const c = e.id ? activeCmds.get(e.id) : undefined;
							if (e.id) activeCmds.delete(e.id);
							if (c) completedCmds.push({ session: c.session, start: c.start, end: Number(e.ts) || c.start, endSeq: ledgerSeq });
							break;
						}
					}
				} catch {}
			}
		} catch {
			if (fd) { try { closeSync(fd); } catch {} }
		}
	};

	const appendLedger = (entry: Record<string, unknown>): void => {
		try {
			ensureFileChangesDir(agentDir());
			appendFileSync(ledgerPath, JSON.stringify(entry) + "\n");
		} catch {}
		loadLedger();
		pruneLedger(Date.now());
	};

	// A path claim (finalized change, active edit/write claim, or deletion
	// observed inside our window) means this file is already someone's.
	const pathClaimed = (path: string, at: number | null, windowStart: number, windowEnd: number): boolean => {
		const now = Date.now();
		for (const c of activeClaims.values()) {
			if (c.path === path && now - c.ts < TOOL_CLAIM_TTL_MS) return true;
		}
		const claims = pathClaims.get(path);
		if (!claims) return false;
		for (const c of claims) {
			if (at !== null) {
				if (c.mtime !== null && Math.abs(c.mtime - at) <= LEDGER_WINDOW_MS) return true;
			} else if (c.mtime === null && c.ts >= windowStart - LEDGER_WINDOW_MS && c.ts <= windowEnd + LEDGER_WINDOW_MS) {
				return true;
			}
		}
		return false;
	};

	// Another bash command whose window overlaps ours could have produced any
	// change our sweep sees. Compare command windows, not file mtimes: coarse
	// mtime resolution on some filesystems can round a file's mtime just
	// outside a concurrent command's window. Only the current command itself
	// is excluded; a parallel command in the same session is just as ambiguous.
	const commandAmbiguous = (windowStart: number, windowEnd: number, ownCmdId: string): boolean => {
		const now = Date.now();
		const ownSeq = activeCmds.get(ownCmdId)?.seq;
		for (const [id, c] of activeCmds) {
			if (id === ownCmdId) continue;
			if (now - c.start > CMD_STALE_MS) continue;
			if (c.start <= windowEnd + CLOCK_SKEW_MS) return true;
		}
		for (const c of completedCmds) {
			// A command that ended before our baseline snapshot cannot have
			// written anything our sweep sees as changed. Timestamps are
			// millisecond-granular: when end === windowStart, use ledger
			// order so a fast sequential command (same tick, earlier seq) is
			// not ambiguous, while a command that overlapped us in that tick
			// still is.
			if (c.end < windowStart) continue;
			if (c.end === windowStart && ownSeq !== undefined && c.endSeq < ownSeq) continue;
			if (c.start <= windowEnd + CLOCK_SKEW_MS) return true;
		}
		return false;
	};

	const writeChange = (entry: FileChangeEntry): void => {
		const absRec = entry.path.startsWith("/") ? entry.path : join(process.cwd(), entry.path);
		let mtimeMs: number | null = null;
		try { mtimeMs = statSync(absRec).mtimeMs; } catch {}
		appendLedger({
			kind: "change", session: sessionId, path: absRec,
			ts: mtimeMs ?? entry.ts, mtime: mtimeMs, tool: entry.tool, change: entry.change,
		});
		if (!fileChangesPath || fileChangesCount >= MAX_FILE_CHANGES) return;
		try {
			appendFileSync(fileChangesPath, JSON.stringify(entry) + "\n");
			fileChangesCount++;
		} catch {}
	};

	pi.on("session_start", (_event: any, ctx: any) => {
		try {
			const sf = ctx.sessionManager?.getSessionFile();
			if (sf) {
				const base = pathBasename(sf, ".jsonl");
				sessionId = base;
				const dir = ensureFileChangesDir(agentDir());
				fileChangesPath = join(dir, `${base}.jsonl`);
				fileChangesCount = 0;
			}
		} catch {}
	});

	// Bash-driven file edits: snapshot the workspace (path -> mtime/size,
	// plus cached content) before/after each bash call and emit changed
	// files as unified-diff edit entries — so shell one-liner edits show up
	// as edit cards like pi's own edit tool. No git required.
	// ponytail: full-tree content cache capped at 64MB/20k files, skips
	// heavy dirs — upgrade to a watcher (chokidar) if trees outgrow it.
	const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "out", ".next", "uploads", "__pycache__", ".venv", "venv", ".cache", "target"]);
	const MAX_FILE_BYTES = 512 * 1024;
	const MAX_CACHE_BYTES = 64 * 1024 * 1024;
	const MAX_FILES = 20000;
	const MAX_CHANGED = 10;
	const MAX_DIFF_LINES = 400;
	const contentCache = new Map<string, { mtimeMs: number; size: number; content: string }>();
	let cacheBytes = 0;
	const bashSnapshots = new Map<string, { stats: Map<string, { mtimeMs: number; size: number }>; candidates: Map<string, string | null>; roots: string[]; truncated: boolean; at: number; cmdId: string }>();
	// Pre-content snapshots for edit/write: the cwd cache skips dot-dirs, so
	// without this every edit outside the tree (e.g. ~/.pi) misclassifies as
	// "created". Keyed by toolCallId, consumed in tool_result on success AND
	// failure; size-capped at insert so lost result events can't leak.
	const pendingToolSnapshots = new Map<string, { old: string | null; existed: boolean; claimId?: string; abs?: string }>();
	const SNAPSHOT_CAP = 32;
	const putSnapshot = (map: Map<string, any>, id: string, value: any): void => {
		while (map.size >= SNAPSHOT_CAP) map.delete(map.keys().next().value);
		map.set(id, value);
	};

	// Extract explicit write targets from the command text (redirects, tee,
	// sed -i — heredoc bodies are part of the command, so writes like
	// `> /tmp/x` inside them are caught). Absolute paths only: relative
	// ones are covered by the cwd sweep.
	const candidatePaths = (cmd: string): string[] => {
		const out = new Set<string>();
		const add = (raw: string | undefined) => {
			if (!raw) return;
			const p = raw.replace(/^["']|["']$/g, "").replace(/\\/g, "");
			try {
				if (p.startsWith("/")) out.add(p);
				else if (p.startsWith("~/")) out.add(join(homedir(), p.slice(2)));
			} catch {}
		};
		for (const m of cmd.matchAll(/(?:>>?|2>|&>)\s*(\S+)/g)) add(m[1]);
		for (const m of cmd.matchAll(/\btee\s+(?:-a\s+)?(\S+)/g)) add(m[1]);
		for (const m of cmd.matchAll(/\bsed\b[^\n]*\s-i[^\n]*\s(\S+)/g)) add(m[1]);
		return [...out].filter((p) => { try { return statSync(p).isFile(); } catch { return true; } });
	};

	// Directories the command cd's into. The sweep below only sees
	// process.cwd(), so an edit made after `cd /elsewhere` — and a heredoc
	// script writing a relative path has no parseable path at all — would be
	// invisible. Sequential cds resolve against each other.
	const MAX_ROOTS = 5;
	const cdRoots = (cmd: string): string[] => {
		const roots: string[] = [];
		let base = process.cwd();
		for (const m of cmd.matchAll(/(?:^|[;&|(]\s*|\n\s*)(?:cd|pushd)\s+([^\s;&|)]+)/g)) {
			const raw = m[1].replace(/^["']|["']$/g, "");
			if (!raw || raw.startsWith("-")) continue;
			const abs = raw.startsWith("/") ? raw : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : resolve(base, raw);
			try { if (!statSync(abs).isDirectory()) continue; } catch { continue; }
			base = abs;
			if (abs !== process.cwd() && !roots.includes(abs)) roots.push(abs);
			if (roots.length >= MAX_ROOTS) break;
		}
		return roots;
	};

	const looksBinary = (buf: Buffer): boolean => {
		const n = Math.min(buf.length, 8192);
		for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
		return false;
	};

	/** Fills `out`; true when the MAX_FILES cap cut the walk short. */
	const walk = (dir: string, out: Map<string, { mtimeMs: number; size: number }>): boolean => {
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
		for (const e of entries) {
			if (out.size >= MAX_FILES) return true;
			const p = join(dir, e.name);
			if (e.isDirectory()) {
				if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".") && walk(p, out)) return true;
			} else if (e.isFile()) {
				try { const st = statSync(p); out.set(p, { mtimeMs: st.mtimeMs, size: st.size }); } catch {}
			}
		}
		return false;
	};

	const readText = (path: string, size: number): string | null => {
		if (size > MAX_FILE_BYTES) return null;
		try {
			const buf = readFileSync(path);
			if (looksBinary(buf)) return null;
			return buf.toString("utf-8");
		} catch { return null; }
	};

	// Context-limited unified diff (like pi's edit tool: 2 lines around each
	// hunk) instead of a whole-file diff. Header (===/---/+++) stripped —
	// renderEditDiff renders its own.
	const diffToLines = (oldText: string, newText: string, limit: number = MAX_DIFF_LINES): string => {
		const patch = createTwoFilesPatch("a", "b", oldText, newText, "", "", { context: 2 });
		const idx = patch.indexOf("\n@@");
		if (idx < 0) return "";
		const lines = patch.slice(idx + 1).split("\n").filter((l) => l.trim() !== "\\ No newline at end of file");
		if (lines.length >= limit) return lines.slice(0, limit).join("\n") + "\n... (diff truncated)";
		return lines.join("\n");
	};

	const IGNORED = (process.env.EDIT_IGNORE_PATHS || "/tmp")
		.split(":").map((p) => p.trim().replace(/\/+$/, "")).filter(Boolean);
	// ponytail: segment matcher duplicated from src/shared/edit-ignore.ts —
	// this extension deploys STANDALONE (copied/symlinked into pi-env
	// extensions dirs) and must not import outside its package. Keep in sync;
	// add shared-import back only if deployment ever loads from the repo.
	// Semantics: .git always ignored at any depth; entries match path
	// segments — relative entries ('pgdata') at any depth, absolute entries
	// ('/home/autere/pgdata') anchored at the root, never substring matches.
	const isIgnored = (path: string): boolean => {
		const segs = path.split("/").filter(Boolean);
		if (segs.includes(".git")) return true;
		return IGNORED.some((dir) => {
			const parts = dir.split("/").filter(Boolean);
			if (parts.length === 0 || parts.length > segs.length) return false;
			const start = dir.startsWith("/") ? 0 : -1;
			const last = start === 0 ? 1 : segs.length - parts.length + 1;
			for (let i = start; i < last; i++) {
				let ok = true;
				for (let j = 0; j < parts.length; j++) {
					if (segs[i + j] !== parts[j]) { ok = false; break; }
				}
				if (ok) return true;
			}
			return false;
		});
	};

	const classify = (newContent: string | null, existed: boolean): string =>
		newContent === null ? "deleted" : !existed ? "created" : "modified";

	// Edit-card header verb: pure additions = Write, matching pi's write tool
	const diffHeader = (change: string, existed: boolean, body: string, rel: string): string => {
		const removals = /^-./m.test(body);
		return `${change === "deleted" ? "Delete" : !removals && existed ? "Write" : change === "created" ? "Create" : "Modified"} ${rel}`;
	};

	// Keep the content cache in sync after an emitted change
	const updateCache = (path: string, newContent: string | null): void => {
		if (newContent !== null) {
			if (!contentCache.has(path)) cacheBytes += newContent.length;
			else cacheBytes += newContent.length - (contentCache.get(path)?.content.length || 0);
			try {
				const st = statSync(path);
				contentCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, content: newContent });
			} catch {}
		} else {
			const c = contentCache.get(path);
			if (c) { cacheBytes -= c.content.length; contentCache.delete(path); }
		}
	};

	// Chat edit cards cap per bash command (a git pull can change hundreds of
	// files); the file-changes JSONL (autere edits tab) always records all
	const emitFileChanges = (snap: { stats: Map<string, { mtimeMs: number; size: number }>; candidates: Map<string, string | null>; roots: string[]; truncated: boolean; at: number; cmdId: string }): void => {
		// 1) Explicit write targets from the command text (anywhere on disk)
		let changed = 0;
		let chatShown = 0;
		const emit = (path: string, oldContent: string | undefined, newContent: string | null, existed: boolean, tool: string): void => {
			if (isIgnored(path)) return;
			const rel = path.startsWith(process.cwd()) ? relative(process.cwd(), path) : path;
			if (newContent === null && oldContent === undefined) return;
			if (newContent !== null && oldContent === newContent) return;
			const change = classify(newContent, existed);
			const fullBody = diffToLines(oldContent ?? "", newContent ?? "", Infinity);
			const header = diffHeader(change, existed, fullBody, rel);
			if (newContent !== null && oldContent !== undefined && fullBody.replace(/^[+\- ]/gm, "").trim() === "") return;
			changed++;
			writeChange({ ts: Date.now(), path: rel, tool, change, diff: `${header}\n\n${fullBody}` });
			if (chatShown < MAX_CHANGED) {
				// Session file gets truncated diff, file-changes JSONL gets full diff
				const sessionDiff = fullBody.length > MAX_DIFF_LINES * 60
					? fullBody.split("\n").slice(0, MAX_DIFF_LINES).join("\n") + "\n... (diff truncated)"
					: fullBody;
				pi.appendEntry("file_change", { path: rel, change, diff: `${header}\n\n${sessionDiff}` });
				chatShown++;
			}
			updateCache(path, newContent);
		};
		const windowStart = snap.at;
		const windowEnd = Date.now();
		loadLedger();
		// Decide ambiguity once for the sweep and use it as a hard skip:
		// pathClaimed alone matches only same-mtime claims, and on coarse
		// filesystems the other command's claim mtime can differ from ours.
		const ambiguous = commandAmbiguous(windowStart, windowEnd, snap.cmdId);
		const skip = (path: string, at: number | null): boolean =>
			ambiguous || pathClaimed(path, at, windowStart, windowEnd);
		for (const [path, oldContent] of snap.candidates) {
			let newContent: string | null = null;
			let mtimeMs: number | null = null;
			try { const st = statSync(path); mtimeMs = st.mtimeMs; newContent = readText(path, st.size); } catch {}
			if (skip(path, mtimeMs)) { updateCache(path, newContent); continue; }
			emit(path, oldContent ?? contentCache.get(path)?.content, newContent, oldContent !== undefined || contentCache.has(path), "bash");
		}
		// 2) Sweep the cwd tree (and every cd'd-into tree) for changes the
		// command text didn't reveal
		const before = snap.stats;
		const after = new Map<string, { mtimeMs: number; size: number }>();
		let capped = false;
		for (const root of snap.roots) capped = walk(root, after) || capped;
		if (!capped) capped = walk(process.cwd(), after);
		// A capped walk can drop files the baseline had, which would read as
		// bogus deletions - then compare only files both walks saw.
		const paths = snap.truncated || capped
			? new Set<string>([...after.keys()].filter((p) => before.has(p)))
			: new Set<string>([...before.keys(), ...after.keys()]);
		for (const path of paths) {
			const b = before.get(path);
			const a = after.get(path);
			// Same stat is normally "untouched" - except that a fast same-size
			// rewrite can land in the same filesystem clock tick (tmpfs does
			// this), so a freshly stamped file is verified by content instead.
			if (b && a && b.mtimeMs === a.mtimeMs && b.size === a.size && a.mtimeMs < snap.at - 2000) continue;
			// Claimed elsewhere, or ambiguous because another command was
			// running at the change time. Keep our cache consistent with what
			// is actually on disk so a later command does not claim it.
			if (skip(path, a ? a.mtimeMs : null)) {
				if (a) updateCache(path, readText(path, a.size));
				else updateCache(path, null);
				continue;
			}
			let newContent: string | null = null;
			if (a) { newContent = readText(path, a.size); if (newContent === null) { contentCache.delete(path); continue; } }
			emit(path, contentCache.get(path)?.content, newContent, !!b, "bash");
		}
		if (changed > MAX_CHANGED) {
			pi.appendEntry("file_change", { path: "", change: "summary", diff: `${changed} files modified at once, omitting edit messages` });
		}
		// Cache pressure: drop contents wholesale (stat info stays useful)
		if (cacheBytes > MAX_CACHE_BYTES) {
			for (const [, v] of contentCache) { cacheBytes -= v.content.length; v.content = ""; }
		}
	};

	pi.on("tool_execution_start", (event: any) => {
		if ((event.toolName === "edit" || event.toolName === "write") && event.toolCallId) {
			const p = event.args?.path;
			if (p && typeof p === "string") {
				const abs = p.startsWith("/") ? p : join(process.cwd(), p);
				let old: string | null = null;
				let existed = false;
				try { statSync(abs); existed = true; old = readText(abs, statSync(abs).size); } catch {}
				let claimId: string | undefined;
				if (!isIgnored(abs)) {
					claimId = `${sessionId}:${event.toolCallId}`;
					// Claim BEFORE the tool writes the file: a concurrent bash
					// sweep in another session can already see the change.
					appendLedger({ kind: "claim-start", id: claimId, session: sessionId, path: abs, ts: Date.now() });
				}
				putSnapshot(pendingToolSnapshots, event.toolCallId, { old, existed, claimId, abs });
			}
		}
		if (event.toolName === "bash" && event.toolCallId) {
			// Seed the cache on the first call, then keep stats fresh per call
			const stats = new Map<string, { mtimeMs: number; size: number }>();
			const roots = cdRoots(String(event.args?.command || ""));
			let truncated = false;
			// Deliberate targets first: a cd'd tree is usually small and is
			// where the command wrote; a huge cwd can eat the file cap.
			for (const root of roots) truncated = walk(root, stats) || truncated;
			if (!truncated) truncated = walk(process.cwd(), stats);
			for (const [p, st] of stats) {
				const c = contentCache.get(p);
				if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
					const content = readText(p, st.size);
					if (content === null) { if (c) { cacheBytes -= c.content.length; contentCache.delete(p); } continue; }
					if (!c) cacheBytes += content.length;
					else cacheBytes += content.length - c.content.length;
					contentCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, content });
				}
			}
			// Content snapshot of the command's explicit write targets — the
			// only way to diff files OUTSIDE the cwd tree (e.g. /tmp)
			const candidates = new Map<string, string | null>();
			for (const p of candidatePaths(String(event.args?.command || ""))) {
				try { candidates.set(p, readText(p, statSync(p).size)); } catch { candidates.set(p, null); }
			}
			const at = Date.now();
			const cmdId = `${sessionId}:${event.toolCallId}`;
			putSnapshot(bashSnapshots, event.toolCallId, { stats, candidates, roots, truncated, at, cmdId });
			appendLedger({ kind: "cmd-start", id: cmdId, session: sessionId, ts: at });
		}
	});
	pi.on("tool_execution_end", (event: any) => {
		if (event.toolName === "edit" || event.toolName === "write") {
			// Defense in depth: if a result hook was skipped (e.g. an aborted
			// parallel call), release the pre-claim so it cannot linger.
			const snap = pendingToolSnapshots.get(event.toolCallId);
			if (snap) {
				pendingToolSnapshots.delete(event.toolCallId);
				if (snap.claimId) {
					appendLedger({ kind: "claim-end", id: snap.claimId, session: sessionId, path: snap.abs, ts: Date.now(), ok: false, mtime: null });
				}
			}
			return;
		}
		if (event.toolName !== "bash") return;
		const snap = bashSnapshots.get(event.toolCallId);
		bashSnapshots.delete(event.toolCallId);
		if (!snap) return;
		try {
			emitFileChanges(snap);
		} finally {
			appendLedger({ kind: "cmd-end", id: snap.cmdId, session: sessionId, ts: Date.now() });
		}
	});

	// ── Edit/write tool tracking: diff against cached content ──
	const trackToolChange = (toolName: string, input: any, snap?: { old: string | null; existed: boolean; claimId?: string; abs?: string }): void => {
		if (!input) return;
		try {
			const filePath = input.path;
			if (!filePath || typeof filePath !== "string") return;
			const abs = filePath.startsWith("/") ? filePath : join(process.cwd(), filePath);
			if (isIgnored(abs)) return;
			const oldContent = snap ? snap.old : (contentCache.get(abs)?.content ?? null);
			let newContent: string | null = null;
			try {
				const st = statSync(abs);
				newContent = readText(abs, st.size);
			} catch {}
			if (newContent === null && oldContent === null) return;
			if (newContent === oldContent) return;
			const existed = snap ? snap.existed : oldContent !== null || contentCache.has(abs);
			const rel = abs.startsWith(process.cwd()) ? relative(process.cwd(), abs) : abs;
			const change = classify(newContent, existed);
			const body = diffToLines(oldContent ?? "", newContent ?? "", Infinity);
			if (!body.trim()) return;
			const header = diffHeader(change, existed, body, rel);
			writeChange({ ts: Date.now(), path: rel, tool: toolName, change, diff: `${header}\n\n${body}` });
			updateCache(abs, newContent);
		} catch {}
	};

	// Explicit file acquisition: the model writes a file anywhere on disk,
	// then calls save_file to hand it to the user. The file is copied into
	// the pi env's uploads/ dir under a content-hash name (no collisions,
	// no path tricks) and announced via a custom session entry, which the
	// autere backend forwards to the UI as a downloadable file card.
	pi.registerTool({
		name: "save_file",
		label: "Save File",
		description:
			"Give a file you created on disk to the user so they can download it " +
			"from the chat UI. Call this after writing a file the user asked for " +
			"(documents, spreadsheets, archives, data files, ...). Do not use it " +
			"for images — generated images are already shown in the chat.",
		parameters: Type.Object({
			path: Type.String({ description: "Absolute path of the file to share with the user" }),
		}),
		async execute(_toolCallId: string, params: { path: string }) {
			const MAX_BYTES = 100 * 1024 * 1024;
			try {
				const src = params.path;
				const size = statSync(src).size;
				if (size > MAX_BYTES) {
					return { content: [{ type: "text", text: `Error: ${pathBasename(src)} is ${(size / 1048576).toFixed(1)}MB, over the 100MB limit.` }], details: {} };
				}
				const dir = join(agentDir(), "uploads");
				mkdirSync(dir, { recursive: true });
				const buf = readFileSync(src);
				const hash = createHash("sha1").update(buf).digest("hex").slice(0, 16);
				const orig = pathBasename(src);
				const sanitized = orig.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "file";
				const savedName = `file-${hash}-${sanitized}`;
				copyFileSync(src, join(dir, savedName));
				const mimeType = MIME_BY_EXT[extname(orig).toLowerCase()] || "application/octet-stream";
				pi.appendEntry("file_saved", { name: orig, savedName, size, mimeType });
				return {
					content: [{ type: "text", text: `Shared with user: ${orig} (${(size / 1024).toFixed(1)}KB). They can download it from the chat.` }],
					details: {},
				};
			} catch (err: any) {
				return { content: [{ type: "text", text: `Error saving file: ${err?.message || err}` }], details: {} };
			}
		},
	});

	// Attachment/tool-result image policy from autere settings (spawn env).
	// IMAGE_SEND_PREVIEWS=0 → attachment base64 never reaches the model. Images
	// (attachments and tool-result blocks) get a downscaled preview
	// (quality = IMAGE_PREVIEW_QUALITY, 'full' or JSON preset); full-res
	// originals stay on disk.
	const sendPreviews = process.env.IMAGE_SEND_PREVIEWS !== '0';
	let preset: { maxWidth: number; maxHeight: number; maxBytes: number; jpegQuality: number } | 'full' = { maxWidth: 1024, maxHeight: 1024, maxBytes: 300 * 1024, jpegQuality: 70 };
	try {
		const raw = process.env.IMAGE_PREVIEW_QUALITY;
		if (raw === 'full') preset = 'full';
		else if (raw) {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === 'object') preset = parsed;
		}
	} catch {}

	pi.on("tool_result", async (event: any) => {
		// Consume edit/write snapshots on success AND failure — a failed or
		// aborted call must still release its pre-content snapshot. The cap in
		// putSnapshot bounds growth if a result event is lost entirely.
		if ((event.toolName === "edit" || event.toolName === "write") && event.toolCallId) {
			const snap = pendingToolSnapshots.get(event.toolCallId);
			pendingToolSnapshots.delete(event.toolCallId);
			if (!event.isError) trackToolChange(event.toolName, event.input, snap);
			if (snap?.claimId) {
				let mtime: number | null = null;
				if (!event.isError) { try { mtime = statSync(snap.abs!).mtimeMs; } catch {} }
				appendLedger({
					kind: "claim-end", id: snap.claimId, session: sessionId,
					path: snap.abs, ts: Date.now(), ok: !event.isError, mtime,
				});
			}
		}

		// Cap image blocks in tool results (e.g. built-in read returns up to
		// 2000px / 4.5MB base64 which balloons context). Resize to the user's
		// preview-quality preset; 'full' keeps originals.
		if (preset === 'full') return undefined;
		let changed = false;
		const content = await Promise.all((event.content || []).map(async (block: any) => {
			if (block?.type !== 'image' || !block.data) return block;
			try {
				const r = await resizeImage(Buffer.from(block.data, 'base64'), block.mimeType, preset);
				if (!r) return block;
				changed = true;
				return { ...block, data: r.data, mimeType: r.mimeType };
			} catch {
				return block;
			}
		}));
		return changed ? { content } : undefined;
	});

	pi.on("input", async (event: any) => {
		const images: InputImage[] | undefined = event.images;
		if (!images || images.length === 0 || event.source === "extension") {
			return { action: "continue" };
		}

		try {
			const dir = join(agentDir(), "uploads");
			mkdirSync(dir, { recursive: true });
			const stamp = Date.now();
			const paths: string[] = [];
			const previews: InputImage[] = [];
			for (const [i, img] of images.entries()) {
				const ext = img.mimeType.split("/")[1]?.replace("jpeg", "jpg") || "png";
				const file = join(dir, `upload-${stamp}-${i + 1}.${ext}`);
				writeFileSync(file, Buffer.from(img.data, "base64"));
				paths.push(file);
				if (!sendPreviews || preset === 'full') { previews.push(img); continue; }
				try {
					const r = await resizeImage(Buffer.from(img.data, "base64"), img.mimeType, preset);
					previews.push(r ? { type: "image" as const, mimeType: r.mimeType, data: r.data } : img);
				} catch (err: any) {
					console.error("[pi-filetools] preview resize failed:", err?.message || err);
					previews.push(img);
				}
				// Publish under the hist-* name autere's /api/images route serves
				// and announce it, so the attachment renders in the dashboard even
				// though its base64 is stripped from the LLM context below.
				const name = `hist-${createHash("sha1").update(img.data).digest("hex").slice(0, 16)}.${ext}`;
				const histFile = join(dir, name);
				if (!existsSync(histFile)) writeFileSync(histFile, Buffer.from(img.data, "base64"));
				pi.appendEntry("image_saved", { name, mimeType: img.mimeType, path: file });
			}
			const note =
				`\n\n[Attached file${paths.length > 1 ? "s" : ""} saved to:\n` +
				paths.join("\n") +
				(sendPreviews
					? "\nFull-resolution originals are at these paths — use them with tools (read, bash, edit_image, …). The image(s) shown to you here are downscaled previews.]"
					: "\nUse these paths directly with tools (read, bash, edit_image, …) instead of searching for the attachment. Images are not shown inline.]");
			// Model sees only the downscaled previews (or nothing when previews
			// are disabled); full base64 must never enter the LLM context.
			return { action: "transform", text: (event.text || "") + note, images: sendPreviews ? previews : [] };
		} catch (err: any) {
			console.error("[pi-filetools] Failed to save attached images:", err?.message || err);
			return { action: "continue" };
		}
	});
}
