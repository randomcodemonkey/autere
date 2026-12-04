/**
 * Scripted tools — a global library of small JavaScript tools an admin writes
 * in the UI. A tool is one function, `toolCall(...)`; its parameters are read
 * from the source, so callers get exactly the arguments the script declares.
 * Any user may run an enabled tool; only admins create/edit/delete them.
 *
 * The script never runs inside the backend: each call spawns its own node
 * process, jailed with node's permission model — empty env, no child
 * processes, and no filesystem or network unless the tool opts in. An
 * fs-enabled tool still gets an empty, throwaway directory as its whole
 * world (deleted after the run), never the host tree. Killed at the tool's
 * timeout (hard cap 5 min).
 *
 * Storage: <autere dir>/tool-scripts.json — ToolScript[] (global, not per user).
 */

import { spawn } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AUTERE_DIR } from './constants.js';
import { writePrivateFile } from './private-file.js';

export const MAX_TOOL_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
const MIN_TOOL_TIMEOUT_MS = 1_000;
/** Bytes of the process' own console output kept for the caller. */
const MAX_OUTPUT_CHARS = 64_000;
const RESULT_MARKER = '__AUTERE_RESULT__';

const TOOLS_FILE = join(AUTERE_DIR, 'tool-scripts.json');
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface ToolParam {
  name: string;
  /** false when the script declares a default value */
  required: boolean;
}

export interface ToolScript {
  /** Unique tool name — the API path segment and the name callers use */
  name: string;
  /** What the tool does (Claude sees this) */
  description: string;
  /** CommonJS/ESM body; must define `toolCall(...)` */
  script: string;
  enabled: boolean;
  timeoutMs: number;
  /** May read/write its own empty sandbox directory (no host files, ever) */
  allowFs: boolean;
  /** May open network connections */
  allowNet: boolean;
  /** Derived from the script's `toolCall` signature on save */
  params: ToolParam[];
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
}

export class ToolRunError extends Error {}

// ── Storage ──

function isTool(value: any): value is ToolScript {
  return !!value && typeof value === 'object'
    && typeof value.name === 'string'
    && typeof value.description === 'string'
    && typeof value.script === 'string'
    && typeof value.enabled === 'boolean'
    && typeof value.timeoutMs === 'number'
    && Array.isArray(value.params)
    && typeof value.createdAt === 'number'
    && typeof value.updatedAt === 'number';
}

/** Tools, name-ordered. Unreadable/corrupt storage → []. */
export function listTools(): ToolScript[] {
  try {
    const raw = JSON.parse(readFileSync(TOOLS_FILE, 'utf-8'));
    if (!Array.isArray(raw)) return [];
    // Tools saved before the access flags existed run with both off.
    return raw.filter(isTool)
      .map((t) => ({ ...t, allowFs: t.allowFs === true, allowNet: t.allowNet === true }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function getTool(name: string): ToolScript | undefined {
  return listTools().find((t) => t.name === name);
}

function save(tools: ToolScript[]): void {
  writePrivateFile(TOOLS_FILE, JSON.stringify(tools, null, 2));
}

// ── Source parsing ──

const FUNCTION_DECL = /\bfunction\s+toolCall\s*\(([^)]*)\)/;
const ARROW_DECL = /\b(?:const|let|var)\s+toolCall\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/;
const ARROW_SINGLE = /\b(?:const|let|var)\s+toolCall\s*=\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/;

/**
 * Parameter names of the script's `toolCall` — plain identifiers only, with
 * `name = default` marking an optional parameter. An error message is
 * returned when the script has no resolvable entrypoint.
 */
export function parseToolParams(script: string): { params?: ToolParam[]; error?: string } {
  const m = FUNCTION_DECL.exec(script) ?? ARROW_DECL.exec(script);
  let raw: string[];
  if (m) {
    raw = m[1].split(',').map((s) => s.trim()).filter(Boolean);
  } else {
    const single = ARROW_SINGLE.exec(script);
    if (!single) return { error: 'script must define a function named toolCall' };
    raw = [single[1]];
  }
  const params: ToolParam[] = [];
  for (const entry of raw) {
    const [name, ...rest] = entry.split('=');
    const clean = name.trim();
    if (!/^[A-Za-z_$][\w$]*$/.test(clean)) {
      return { error: `toolCall parameter "${entry}" must be a plain identifier (no destructuring, no rest arguments)` };
    }
    if (params.some((p) => p.name === clean)) return { error: `toolCall parameter "${clean}" is declared twice` };
    params.push({ name: clean, required: rest.length === 0 });
  }
  return { params };
}

// ── Validation ──

/** Validation for a create/update body — an error message, or null when valid. */
export function validateToolInput(input: any): string | null {
  if (!input || typeof input !== 'object') return 'body must be an object';
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) return 'name is required';
  if (!NAME_PATTERN.test(name)) return 'name must be 1-100 characters of letters, digits, ".", "_" or "-", starting with a letter or digit';
  if (typeof input.description !== 'string' || !input.description.trim()) return 'description is required';
  if (typeof input.script !== 'string' || !input.script.trim()) return 'script is required';
  const parsed = parseToolParams(input.script);
  if (parsed.error) return parsed.error;
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') return 'enabled must be a boolean';
  if (input.allowFs !== undefined && typeof input.allowFs !== 'boolean') return 'allowFs must be a boolean';
  if (input.allowNet !== undefined && typeof input.allowNet !== 'boolean') return 'allowNet must be a boolean';
  if (input.timeoutMs !== undefined) {
    const ms = input.timeoutMs;
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < MIN_TOOL_TIMEOUT_MS || ms > MAX_TOOL_TIMEOUT_MS) {
      return `timeoutMs must be an integer between ${MIN_TOOL_TIMEOUT_MS} and ${MAX_TOOL_TIMEOUT_MS}`;
    }
  }
  return null;
}

// ── Mutations ──

/** Create the tool, or replace the existing one with the same name. */
export function saveTool(
  input: { name: string; description: string; script: string; enabled?: boolean; timeoutMs?: number; allowFs?: boolean; allowNet?: boolean },
  actor: string,
): { tool: ToolScript; created: boolean } {
  const name = input.name.trim();
  const parsed = parseToolParams(input.script);
  if (parsed.error) throw new Error(parsed.error);
  const now = Date.now();
  const tools = listTools();
  const existing = tools.find((t) => t.name === name);
  const tool: ToolScript = {
    name,
    description: input.description.trim(),
    script: input.script,
    enabled: input.enabled ?? existing?.enabled ?? true,
    timeoutMs: input.timeoutMs ?? existing?.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
    allowFs: input.allowFs ?? existing?.allowFs ?? false,
    allowNet: input.allowNet ?? existing?.allowNet ?? false,
    params: parsed.params!,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    updatedBy: actor,
  };
  save(existing ? tools.map((t) => (t.name === name ? tool : t)) : [...tools, tool]);
  return { tool, created: !existing };
}

export function deleteTool(name: string): boolean {
  const tools = listTools();
  const next = tools.filter((t) => t.name !== name);
  if (next.length === tools.length) return false;
  save(next);
  return true;
}

// ── Execution ──

/** The wrapper around a tool's source: resolve the declared args, run it, emit the result. */
function buildProgram(tool: ToolScript, args: Record<string, unknown>): string {
  const names = JSON.stringify(tool.params.map((p) => p.name));
  const required = JSON.stringify(tool.params.filter((p) => p.required).map((p) => p.name));
  return [
    `const __args = ${JSON.stringify(args)};`,
    tool.script,
    `const __names = ${names};`,
    `const __required = ${required};`,
    `for (const __n of __required) {`,
    `  if (!Object.prototype.hasOwnProperty.call(__args, __n) || __args[__n] === undefined) {`,
    `    throw new Error('missing required argument "' + __n + '"');`,
    `  }`,
    `}`,
    `const __result = await toolCall(...__names.map((n) => __args[n]));`,
    `process.stdout.write('\\n' + ${JSON.stringify(RESULT_MARKER)} + JSON.stringify(__result === undefined ? null : __result));`,
  ].join('\n');
}

/** Argument check for a call — an error message, or null when the call fits the signature. */
export function validateToolArgs(tool: ToolScript, args: Record<string, unknown>): string | null {
  const unknown = Object.keys(args).filter((k) => !tool.params.some((p) => p.name === k));
  const takes = tool.params.length ? tool.params.map((p) => p.name).join(', ') : 'no arguments';
  if (unknown.length) return `unknown argument(s) for "${tool.name}": ${unknown.join(', ')} — it takes ${takes}`;
  const missing = tool.params.filter((p) => p.required && args[p.name] === undefined).map((p) => p.name);
  if (missing.length) return `missing required argument(s) for "${tool.name}": ${missing.join(', ')} — it takes ${takes}`;
  return null;
}

/**
 * Run one tool call in a fresh, jailed node process.
 *
 * ponytail: node --permission instead of a literal chroot — the backend runs
 * unprivileged (no CAP_SYS_CHROOT). What stands in for the jail is an empty
 * throwaway directory the process is confined to (cwd + the only fs allow
 * entries), deleted when the run ends; swap the spawn for a chroot wrapper if
 * the server ever runs as root.
 */
export function runScriptedTool(tool: ToolScript, args: Record<string, unknown>): Promise<{
  result: unknown;
  output: string;
  durationMs: number;
}> {
  return new Promise((resolve, reject) => {
    if (!tool.enabled) {
      reject(new ToolRunError(`tool "${tool.name}" is disabled`));
      return;
    }
    const invalid = validateToolArgs(tool, args);
    if (invalid) {
      reject(new ToolRunError(invalid));
      return;
    }
    const started = Date.now();
    let sandbox: string;
    try {
      sandbox = mkdtempSync(join(tmpdir(), 'autere-tool-'));
    } catch (err: any) {
      reject(new ToolRunError(`could not create the tool sandbox: ${err?.message || err}`));
      return;
    }
    const flags = ['--permission'];
    if (tool.allowFs) flags.push(`--allow-fs-read=${sandbox}`, `--allow-fs-write=${sandbox}`);
    if (tool.allowNet) flags.push('--allow-net');
    flags.push('--input-type=module', '-');
    const child = spawn(process.execPath, flags, {
      cwd: sandbox,
      // No tokens, no router config — with fs allowed HOME/TMPDIR point back
      // into the same empty sandbox, so nothing of the host is reachable.
      env: tool.allowFs ? { HOME: sandbox, TMPDIR: sandbox } : {},
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, tool.timeoutMs);

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* best effort */ }
      fn();
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
      // Keep the tail: the result marker is written last, after any logging.
      if (stdout.length > MAX_OUTPUT_CHARS * 4) stdout = stdout.slice(-MAX_OUTPUT_CHARS * 4);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString('utf-8');
    });
    child.on('error', (err: Error) => finish(() => reject(new ToolRunError(`failed to start the tool process: ${err.message}`))));
    child.on('close', (code, signal) => finish(() => {
      const durationMs = Date.now() - started;
      if (timedOut) {
        reject(new ToolRunError(`tool "${tool.name}" timed out after ${tool.timeoutMs / 1000}s and was killed`));
        return;
      }
      const at = stdout.lastIndexOf(RESULT_MARKER);
      if (code !== 0 || at < 0) {
        const detail = (stderr || stdout).trim().slice(-2000);
        reject(new ToolRunError(`tool "${tool.name}" failed (${signal ? `signal ${signal}` : `exit ${code}`})${detail ? `: ${detail}` : ''}`));
        return;
      }
      const json = stdout.slice(at + RESULT_MARKER.length).trim();
      let result: unknown;
      try {
        result = JSON.parse(json);
      } catch {
        reject(new ToolRunError(`tool "${tool.name}" returned a value that is not JSON-serializable`));
        return;
      }
      const output = stdout.slice(0, at).trim();
      resolve({
        result,
        output: output.length > MAX_OUTPUT_CHARS ? output.slice(-MAX_OUTPUT_CHARS) : output,
        durationMs,
      });
    }));

    child.stdin.on('error', () => { /* the child may die before the write flushes */ });
    child.stdin.end(buildProgram(tool, args));
  });
}
