/**
 * HTTP server and API routes for the autere dashboard.
 *
 * The API is versioned (src/shared/api-paths.ts is the single source of
 * truth for every path, shared with the web UI and the TUI). Routes are
 * declared in one table: method + path pattern + minimum role + handler.
 * Standard HTTP semantics apply:
 * - verbs: GET read, POST create/execute, PUT replace, DELETE remove
 * - success: 200, 201 for creates
 * - errors: 400 invalid input, 401 unauthenticated, 403 forbidden,
 *   404 missing, 405 wrong method (with Allow), 409 state conflict,
 *   413 body too large, 500 failed, 503 unavailable
 * - every JSON response carries Content-Type: application/json and the
 *   envelope { success: true, ...data } or { success: false, error }
 *
 * All pi operations are performed via RPC to per-user pi processes.
 */

import { createServer, IncomingMessage, ServerResponse } from 'http';
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync, statSync, rmSync } from 'fs';
import * as fsp from 'fs/promises';
import { join, dirname, basename } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { isDeepStrictEqual } from 'node:util';
import { ProcessManager, spawnOpts } from './process-manager.js';
import { canTalk, forgetSession, linkParent, linksOf, relationship, setPeers } from './session-links.js';
import { MIN_QUERY, SEARCH_LIMIT, searchEntries } from './session-search.js';

/** Above this the search reads the tail window instead of the whole session file. */
const SEARCH_MAX_BYTES = 32 * 1024 * 1024;

// Parsed history cache for chat search: repeated keystrokes against an
// unchanged session reuse the rendered entries instead of re-reading the JSONL.
const searchHistoryCache = new Map<string, { mtimeMs: number; size: number; entries: any[]; truncated: boolean }>();
const SEARCH_HISTORY_CACHE_MAX = 8;

async function loadSearchHistory(sessionFile: string): Promise<{ entries: any[]; truncated: boolean }> {
  const st = await fsp.stat(sessionFile).catch(() => null);
  if (!st) return { entries: [], truncated: false };
  const cached = searchHistoryCache.get(sessionFile);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
  let entries: any[];
  let truncated = false;
  if (st.size > SEARCH_MAX_BYTES) {
    entries = buildStreamHistoryFromMessages(await readTailMessageEntriesAsync(sessionFile, 5000));
    truncated = true;
  } else {
    entries = buildStreamHistoryFromMessages(await readAllMessageEntriesAsync(sessionFile));
  }
  if (searchHistoryCache.size >= SEARCH_HISTORY_CACHE_MAX) {
    searchHistoryCache.delete(searchHistoryCache.keys().next().value!);
  }
  const entry = { mtimeMs: st.mtimeMs, size: st.size, entries, truncated };
  searchHistoryCache.set(sessionFile, entry);
  return entry;
}

// Incremental reader for the append-only file-changes JSONL. A rewrite or
// replacement resets the cache: inode + the 64 bytes before the old offset
// must still match before new bytes are treated as an append.
const fileChangesCache = new Map<string, { ino: number; mtimeMs: number; size: number; offset: number; tail: Buffer; entries: any[] }>();
const FILE_CHANGES_CACHE_MAX = 100;

async function readFileChangesJsonl(filePath: string): Promise<any[] | null> {
  const st = await fsp.stat(filePath).catch(() => null);
  if (!st) { fileChangesCache.delete(filePath); return null; }
  let cached = fileChangesCache.get(filePath);
  let reset = !cached || cached.ino !== st.ino || st.size < cached.offset
    || (st.size === cached.offset && st.mtimeMs !== cached.mtimeMs);
  if (!reset && cached && st.size > cached.offset && cached.offset > 0) {
    const len = Math.min(cached.offset, 64);
    const tailBuf = Buffer.alloc(len);
    const fh = await fsp.open(filePath, 'r');
    try { await fh.read(tailBuf, 0, len, cached.offset - len); } finally { await fh.close(); }
    if (!tailBuf.equals(cached.tail)) reset = true;
  }
  if (reset || !cached) {
    cached = { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, offset: 0, tail: Buffer.alloc(0), entries: [] };
  }
  if (st.size > cached.offset) {
    const fh = await fsp.open(filePath, 'r');
    try {
      const len = st.size - cached.offset;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, cached.offset);
      const text = buf.subarray(0, bytesRead).toString('utf-8');
      const lastNl = text.lastIndexOf('\n');
      if (lastNl >= 0) {
        const complete = text.slice(0, lastNl + 1);
        for (const line of complete.split('\n')) {
          if (!line.trim()) continue;
          try { cached.entries.push(JSON.parse(line)); } catch {}
        }
        const completeBytes = Buffer.byteLength(complete, 'utf-8');
        const chunk = buf.subarray(0, completeBytes);
        cached.offset += completeBytes;
        cached.tail = Buffer.from(chunk.length >= 64 ? chunk.subarray(chunk.length - 64) : Buffer.concat([cached.tail, chunk]).subarray(-64));
      }
    } finally { await fh.close(); }
  }
  cached.mtimeMs = st.mtimeMs;
  cached.size = st.size;
  if (!fileChangesCache.has(filePath) && fileChangesCache.size >= FILE_CHANGES_CACHE_MAX) {
    fileChangesCache.delete(fileChangesCache.keys().next().value!);
  }
  fileChangesCache.set(filePath, cached);
  return cached.entries;
}
import { getUser, getUserRole, hasRole, verifyCredentials, checkAuth, requireAuth, authenticateOidc, isOidcAuthenticated, generateToken, addAuthToken, removeAuthToken, removeUserTokens, saveAuthTokens, getAuthEnabled, getAuthTokenExpiry, getTokenFromRequest, setLastSession, getLastSession, isRegisteredUser, userMustChangePassword, listApiTokens, createApiToken, deleteApiToken, getImpersonation, createImpersonation, stopImpersonation, IMPERSONATION_MAX_MS } from './auth.js';
import { getClientSession, getClientBinding, setClientSession, registerClient, broadcastToUser, deliverToSession, viewedSessions, hubUsers, revokeSessionViewers, type ClientBinding } from './client-hub.js';
import { listUsers, createUser, updateUser, deleteUser, changeOwnPassword, getUserMountDockerSocket, getUserTheme, setUserTheme } from './users.js';
import { withDedupSections, withJanitorSections } from './extension-handlers.js';
import { copilotStatsFor } from './extension-handlers.js';
import type { CopilotTotals } from './copilot-totals.js';
import { readExtensions } from './extensions.js';
import { sendJSON, sendFile, getDashboardHTML, readSessionHistory } from './utils.js';
import { getEnabledModelEntries, markDefaultModel, scopeModelsForSession, filterAllowedProviders } from './utils.js';
import { isPiImagesInstalled } from './image-models.js';
import { getPiEnvDir, ensurePiEnv, resolveSandboxImage, validateSandboxImage } from './pi-env.js';
import { findPersona, listPersonas, savePersonas, validatePersona, setActivePersona, getActivePersona, getGlobalPrompt, setGlobalPrompt, type Persona } from './personas.js';
import { buildStreamHistoryFromMessages, lastAssistantModel, readAllMessageEntriesAsync, readTailMessageEntries, readTailMessageEntriesAsync } from './stream-history.js';
import { appendSessionInfo, findSessionFileBySessionId, findSession } from './sessions.js';
import { archiveOldSessions } from './session-retention.js';
import { setSessionShare, getSessionShare, canAccessSession, sharedSessionsFor, forgetSessionShare, forgetUserShares } from './session-shares.js';
import { appendRoomMessage, readRoomLog, recordUserAuthor, removeUserAuthor, forgetSessionRoom, annotateRawUserMessages, MAX_CHAT_MESSAGE_CHARS } from './session-room.js';
import { emitAguiActivity, handleAguiRun } from './agui.js';
import { classifyForUser, ClassifyInputError } from './classify.js';
import { corsAllowOrigin, corsHeaders, corsMethods } from './cors.js';

// pi --version, resolved once per backend process (cached — the binary does
// not change mid-process). Empty string on failure so the UI shows '—'.
let piVersionCache: string | null = null;
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 10;
const LOGIN_MAX_TRACKED_ADDRESSES = 10_000;

function loginRateLimited(key: string): boolean {
  const now = Date.now();
  for (const [address, attempt] of loginAttempts) if (attempt.resetAt <= now) loginAttempts.delete(address);
  const attempt = loginAttempts.get(key);
  return !!attempt && attempt.resetAt > now && attempt.count >= LOGIN_MAX_ATTEMPTS;
}

function recordLoginAttempt(key: string, success: boolean): void {
  if (success) { loginAttempts.delete(key); return; }
  const now = Date.now();
  const current = loginAttempts.get(key);
  loginAttempts.set(key, current && current.resetAt > now
    ? { count: current.count + 1, resetAt: current.resetAt }
    : { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  if (loginAttempts.size > LOGIN_MAX_TRACKED_ADDRESSES) loginAttempts.delete(loginAttempts.keys().next().value!);
}

function piVersion(): string {
  if (piVersionCache === null) {
    try {
      piVersionCache = String(execFileSync('pi', ['--version'], { encoding: 'utf-8', timeout: 5000 }).trim());
    } catch (e: any) {
      console.error('pi --version failed:', e?.message || e);
      piVersionCache = '';
    }
  }
  return piVersionCache;
}
import { getHistoryLimit } from './user-settings.js';
import { sanitizeModelDefs } from './model-defs.js';
import { getMcpServers, setMcpServer, deleteMcpServer } from './mcp-config.js';
import { extensionsState } from './state.js';
import { enrichExtensionsFor, invalidateExtensionEnrichment } from './extensions.js';
import { pathIsIgnored } from '../shared/edit-ignore.js';
import { userFileRoots, resolveInRoots, browseList, browseRead, browseWrite, browseDelete, type BrowseResult } from './files.js';
import { listSkills, createSkill, deleteSkill, skillTree, readSkillFile, writeSkillFile, deleteSkillFile, createSkillDir, importSkillZip, readSkillTemplate, writeSkillTemplate, deleteSkillTemplate, type SkillResult } from './skills.js';
import { listRepos, repoDetail, fileLog, initRepo, cloneRepo, fileDiff, gitList } from './git.js';
import { log } from './logger.js';
import type { UserSession } from './user-session.js';
import {
  Scheduler,
  listTasks, getTask, saveTask, deleteTask, validateTaskInput, canManageTask,
  listRuns, listRecentRuns, readRunLog,
  type ScheduledTask,
} from './scheduler.js';
import { randomUUID, createHash } from 'crypto';
import { vapidPublicKey, saveSubscription, deleteSubscription, validateSubscriptionResolved, sendNotification } from './notifications.js';
import { beginShutdown, recordInterruptedSessions, notifyShutdown } from './graceful-shutdown.js';
import { validateNotificationContent } from '../shared/notifications.js';
import { listIssues, upsertIssue, acknowledgeIssue, deleteIssue, validateIssueInput, type IssueSeverity } from './issues.js';
import { listTools, getTool, saveTool, deleteTool, validateToolInput, validateToolArgs, runScriptedTool, ToolRunError } from './scripted-tools.js';
import { API, API_PREFIX } from '../shared/api-paths.js';
import { TASK_REPORT_MARKER, basePromptText, parseCookies } from '../shared/format.js';
import { canRunTaskScripts } from '../shared/tasks.js';
import { effectiveMessageType, type MessageType } from '../shared/messages.js';
import { buildOpenApiSpec, type RouteDoc } from './openapi.js';
import type { SessionInfo } from './types.js';

import { getAllUserSettings, saveUserSettings, setUserSetting, getUserSetting, getUserSettingsSchema, getAvailablePackages, getEnabledPackages, getEditIgnorePaths, getFolderIgnores, getSummaryPromptComposition, getSummaryPromptGuardTokens, getSummaryPromptExtra, deleteUserSettings, getAllowedProviders, getDefaultProvider } from './user-settings.js';

const startsWithLocal = (p: unknown): boolean => String(typeof p === 'string' ? p : (p as { source?: string })?.source || '').startsWith('local:');

// ── Attachment limits (session messages) ──
const MAX_ATTACHED_IMAGES = 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB per image (decoded, inline to the LLM)
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per non-image attachment

// Maximum accepted request body size (covers 4 base64 attachments + text)
const MAX_BODY_BYTES = 64 * 1024 * 1024;

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Read and parse a JSON request body; rejects with statusCode-mapped errors */
function readBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch (err) {
        reject(Object.assign(new Error('Request body is not valid JSON'), { statusCode: 400, cause: err }));
      }
    });
    req.on('error', reject);
  });
}

// ── Client identity: each browser tab sends a stable id (header on API
// calls, query param on the event stream) — events and session calls route
// to that tab's viewed session. ──
function getClientId(req: IncomingMessage): string | null {
  return (req.headers['x-autere-client-id'] as string | undefined)
    || parseCookies(req.headers.cookie || '')['autere-client-id']
    || null;
}

/** True when the request reached us over TLS — directly (node https) or via a
 *  proxy that set x-forwarded-proto. Used for the Secure cookie flag. */
function isHttps(req: IncomingMessage): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || !!(req.socket as any)?.encrypted;
}

/** Reverse-proxy base path: only a plain path segment list is accepted.
 *  The value is reflected into cookies and index.html, so anything else
 *  (quotes, `</script>`, absolute URLs) is dropped instead of passed on. */
export function sanitizeBasePath(raw: string): string {
  const prefix = String(raw || '').trim().replace(/\/+$/, '');
  return /^\/[A-Za-z0-9._~/-]*$/.test(prefix) && !prefix.includes('..') ? prefix : '';
}

function detectBasePath(req: IncomingMessage): string {
  const prefix = (req.headers['x-forwarded-path'] || req.headers['x-forwarded-prefix'] || req.headers['x-forwarded-base'] || '') as string;
  return sanitizeBasePath(prefix);
}

function detectBasePathFromURL(requestPath: string): string {
  // Reverse-proxy base: /<base>/api/... — the API version segment is not
  // part of the base.
  const match = requestPath.match(/^(.+)\/api(?:\/v\d+)?\//);
  if (match && match[1]) return sanitizeBasePath(match[1]);
  return '';
}

// Serialize the in-flight tool executions pi is currently running. Sent
// with history responses so a client joining mid-turn sees the active
// tools immediately instead of waiting for the next tool_start event.
function activeToolsSnapshot(session: UserSession): Array<{ id: string; name: string; cmd: string; args: any; startTime: number }> {
  const out: Array<{ id: string; name: string; cmd: string; args: any; startTime: number }> = [];
  for (const [id, t] of session.state.activeTools) {
    out.push({ id, name: t.name, cmd: t.cmd, args: t.args || {}, startTime: t.startTime });
  }
  return out;
}

// ── Route table ──

/** Minimum role a user needs for a route (chat < control < admin) */
type Role = 'chat' | 'control' | 'admin';

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  /** Authenticated autere user */
  user: string;
  /** Auth token (cookie value or bearer) */
  token: string;
  /** Per-tab client id — routes SSE + API calls to the viewed session */
  clientId: string | null;
  /** The pi session process this client currently views (may be undefined) */
  session: UserSession | undefined;
  /** Session files viewed by any of the user's clients */
  viewed: Set<string | null>;
}

type Handler = (c: Ctx, m: RegExpMatchArray | null) => Promise<void> | void;

interface RouteDef {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** Literal path or regex; regex capture groups reach the handler */
  path: string | RegExp;
  /** OpenAPI path template ({param} placeholders) */
  template: string;
  role: Role;
  tag: string;
  summary: string;
  /** Success status code (default 200) */
  status?: number;
  /** Response is a Server-Sent-Events stream, not a JSON envelope (OpenAPI) */
  sse?: boolean;
  handler: Handler;
}

// Dynamic path matchers — built from API_PREFIX so path segments are
// defined once, in src/shared/api-paths.ts.
const RE = {
  tokensItem: new RegExp(`^${API_PREFIX}/tokens/([\\w-]+)$`),
  usersItem: new RegExp(`^${API_PREFIX}/users/([\\w.-]+)$`),
  browseFile: new RegExp(`^${API_PREFIX}/browse/file$`),
  gitRepo: new RegExp(`^${API_PREFIX}/git/repo$`),
  gitCommits: new RegExp(`^${API_PREFIX}/git/commits$`),
  gitDiff: new RegExp(`^${API_PREFIX}/git/diff$`),
  gitList: new RegExp(`^${API_PREFIX}/git/list$`),
  gitReposAction: new RegExp(`^${API_PREFIX}/git/repos/(clone|init)$`),
  sessionsItem: new RegExp(`^${API_PREFIX}/sessions/([\\w-]+)$`),
  sessionsActivate: new RegExp(`^${API_PREFIX}/sessions/([\\w-]+)/activate$`),
  sessionsClone: new RegExp(`^${API_PREFIX}/sessions/([\\w-]+)/clone$`),
  sessionsHistory: new RegExp(`^${API_PREFIX}/sessions/([\\w-]+)/history$`),
  sessionsFileChanges: new RegExp(`^${API_PREFIX}/sessions/([\\w-]+)/file-changes$`),
  personasItem: new RegExp(`^${API_PREFIX}/personas/([\\w-]+)$`),
  skillsItem: new RegExp(`^${API_PREFIX}/skills/([\\w-]+)$`),
  skillsTree: new RegExp(`^${API_PREFIX}/skills/([\\w-]+)/tree$`),
  skillsDir: new RegExp(`^${API_PREFIX}/skills/([\\w-]+)/dir$`),
  skillsFile: new RegExp(`^${API_PREFIX}/skills/([\\w-]+)/file$`),
  skillsTemplate: new RegExp(`^${API_PREFIX}/skills/([\\w-]+)/template$`),
  schedulerTask: new RegExp(`^${API_PREFIX}/scheduler/tasks/([\\w-]+)$`),
  schedulerTaskRun: new RegExp(`^${API_PREFIX}/scheduler/tasks/([\\w-]+)/run$`),
  schedulerRunLog: new RegExp(`^${API_PREFIX}/scheduler/runs/([\\w-]+)/([\\w-]+)$`),
  image: new RegExp(`^${API_PREFIX}/images/([a-zA-Z0-9._-]+)$`),
  genImage: new RegExp(`^${API_PREFIX}/images/generated/([a-zA-Z0-9._-]+)$`),
  file: new RegExp(`^${API_PREFIX}/files/([a-zA-Z0-9._%~-]+)$`),
  mcpServer: new RegExp(`^${API_PREFIX}/settings/mcp/([\\w-]+)$`),
  issuesItem: new RegExp(`^${API_PREFIX}/issues/([\\w.-]+)$`),
  toolsItem: new RegExp(`^${API_PREFIX}/tools/([\\w.-]+)$`),
  toolsRun: new RegExp(`^${API_PREFIX}/tools/([\\w.-]+)/run$`),
};

const STATIC_MIME: Record<string, string> = {
  js: 'application/javascript', css: 'text/css', json: 'application/json',
  png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp', ico: 'image/x-icon',
  txt: 'text/plain', map: 'application/json', woff2: 'font/woff2',
};

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
};

/** Read the session target selector from body or query string */
function targetParam(c: Ctx, body?: any): string | undefined {
  return body?.sessionId ?? c.url.searchParams.get('sessionId') ?? undefined;
}

/** Route params are percent-decoded; a malformed escape is a bad request,
 *  not an internal error. */
function decodeParam(raw: string): string | null {
  try { return decodeURIComponent(raw); } catch { return null; }
}

interface RouteMatch {
  route: RouteDef;
  match: RegExpMatchArray | null;
}

function matchRoute(list: RouteDef[], method: string, pathname: string): RouteMatch | null {
  for (const route of list) {
    if (route.method !== method) continue;
    if (typeof route.path === 'string') {
      if (route.path === pathname) return { route, match: null };
    } else {
      const m = pathname.match(route.path);
      if (m) return { route, match: m };
    }
  }
  return null;
}

/** Methods defined for a path (for the 405 Allow header) */
function allowedMethods(list: RouteDef[], pathname: string): string[] {
  const out = new Set<string>();
  for (const route of list) {
    if (typeof route.path === 'string' ? route.path === pathname : route.path.test(pathname)) {
      out.add(route.method);
    }
  }
  return ['OPTIONS', ...out];
}

/** Run one route handler; body-parse/reject errors map to their status */
async function runHandler(route: RouteDef, match: RegExpMatchArray | null, c: Ctx) {
  try {
    await route.handler(c, match);
  } catch (err: any) {
    if (err?.statusCode) {
      sendJSON(c.res, { success: false, error: err.message }, err.statusCode);
      return;
    }
    throw err;
  }
}

import { MonitorRpcClient } from './rpc-client.js';
import { cleanProviderError } from './error-text.js';
import { workdirsForActor } from './session-workdirs.js';

export function createMonitorServer(PORT: number, pm: ProcessManager, scheduler?: Scheduler): ReturnType<typeof createServer> {
  // Base URL the pi-autere extension uses to reach this server (persisted
  // into each pi env as autere-agent.json). 127.0.0.1 is correct for host
  // spawns and for the docker sandbox (--network host).
  process.env.AUTERE_BACKEND_URL ||= `http://127.0.0.1:${PORT}`;

  let sessionRefreshInterval: ReturnType<typeof setInterval> | null = null;

  // ── Session-process resolution ──

  // Resolve the session process a request targets. An explicit sessionId
  // (the session the client is VIEWING, sent per call) wins — the hub
  // binding is established by bootstrap/activate and the first calls after
  // a (re)load can race it, so every session-scoped call carries its
  // target. spawn=true only for calls that NEED a live process (messages/
  // compact/restart/model-change and the explicit load click). Everything
  // else resolves to the running process or undefined — viewing a session
  // must not spawn pi.
  const bindClient = (c: Ctx, owner: string, sessionId: string | null, sessionFile: string | null) => {
    const binding: ClientBinding = { owner, sessionId, sessionFile: sessionFile || null };
    setClientSession(c.user, c.clientId, binding);
  };

  const resolveTarget = async (c: Ctx, explicitId?: unknown, spawn = false): Promise<UserSession | undefined> => {
    if (typeof explicitId === 'string' && explicitId) {
      const sess = pm.findSession(c.user, explicitId, c.viewed);
      if (sess) {
        const running = pm.get(c.user, sess.sessionFile);
        if (running) return running;
        if (!spawn) return undefined;
        const t = await pm.getOrCreate(c.user, sess.sessionFile);
        bindClient(c, c.user, t.state.sessionState.sessionId ?? sess.id, t.routedSessionFile() ?? sess.sessionFile);
        return t;
      }
      // Owner-only routes never fall through to the fresh-UUID spawn path for
      // a session shared with the caller (it lives in another user's env and
      // is not reachable here).
      const isSharedId = sharedSessionsFor(c.user).some((rec) => {
        if (rec.sessionId === explicitId) return true;
        const base = rec.sessionFile ? basename(rec.sessionFile, '.jsonl') : '';
        return !!base && (base === explicitId || base.toLowerCase().includes(explicitId.toLowerCase()));
      });
      if (isSharedId) return undefined;
      // Reloaded URL for a session pi has not written yet (valid UUID, no
      // jsonl): activate created the synthetic bootstrap, so operations on
      // this id must spawn a real process too — never 'No active session'.
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(explicitId)) {
        if (!spawn) return undefined;
        const t = await pm.getOrCreate(c.user, null);
        bindClient(c, c.user, t.state.sessionState.sessionId ?? explicitId, t.routedSessionFile());
        return t;
      }
    }
    return c.session;
  };

  /** Sessions the caller may see: own sessions plus sessions explicitly shared
   *  with them (ACL re-checked; shared entries hide owner-only paths). */
  const listVisibleSessions = (user: string, viewed: Set<string | null>): SessionInfo[] => {
    const own = pm.listSessions(user, viewed).map((s) => {
      const share = getSessionShare(user, s.id, s.sessionFile);
      return { ...s, owner: user, shared: (share?.participants.length ?? 0) > 0 };
    });
    const out: SessionInfo[] = [...own];
    const seen = new Set(own.map((s) => `${user}/${s.id}`));
    const ownerSessions = new Map<string, SessionInfo[]>();
    for (const rec of sharedSessionsFor(user)) {
      if (rec.owner === user) continue;
      let sessions = ownerSessions.get(rec.owner);
      if (!sessions) {
        sessions = pm.listSessions(rec.owner, viewedSessions(rec.owner));
        ownerSessions.set(rec.owner, sessions);
      }
      const found = (rec.sessionFile ? sessions.find((s) => s.sessionFile === rec.sessionFile) : undefined)
        ?? findSession(rec.sessionId, sessions);
      if (!found) continue;
      if (!canAccessSession(user, rec.owner, found.id, found.sessionFile)) continue;
      const key = `${rec.owner}/${found.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...found, owner: rec.owner, shared: true, cwd: null, workdirs: undefined });
    }
    return out;
  };

  /** Push each user's own+shared session list to connected clients. */
  const broadcastSessionsTo = (...users: string[]) => {
    for (const u of new Set(users)) {
      broadcastToUser(u, { type: 'sessions', data: listVisibleSessions(u, viewedSessions(u)) });
    }
  };

  interface ViewAccess {
    owner: string;
    isOwner: boolean;
    sess: SessionInfo;
    target?: UserSession;
  }

  /**
   * Resolve the session a shared-safe view/chat operation targets. Own
   * sessions are resolved in the caller's env; anything else MUST be a
   * session explicitly shared with the caller and is resolved in the OWNER's
   * env. Owner-only routes keep using resolveTarget (caller-only), so a
   * shared session is structurally unreachable there.
   */
  const resolveViewAccess = async (c: Ctx, explicitId?: unknown, spawn = false): Promise<ViewAccess | undefined> => {
    const raw = typeof explicitId === 'string' ? explicitId.trim() : '';
    const binding = getClientBinding(c.user, c.clientId);
    const id = raw || binding?.sessionId || c.session?.state.sessionState.sessionId || '';
    if (!id) return undefined;

    const own = pm.findSession(c.user, id, c.viewed);
    if (own) {
      let target = pm.get(c.user, own.sessionFile);
      if (!target && spawn) {
        target = await pm.getOrCreate(c.user, own.sessionFile || null);
      }
      if (target) bindClient(c, c.user, target.state.sessionState.sessionId ?? own.id, target.routedSessionFile() ?? own.sessionFile);
      return { owner: c.user, isOwner: true, sess: own, target };
    }

    // Shared sessions: only records listing this caller are candidates, and
    // the session is resolved in that owner's env.
    const ownerSessions = new Map<string, SessionInfo[]>();
    for (const rec of sharedSessionsFor(c.user)) {
      if (rec.owner === c.user) continue;
      let sessions = ownerSessions.get(rec.owner);
      if (!sessions) {
        sessions = pm.listSessions(rec.owner, viewedSessions(rec.owner));
        ownerSessions.set(rec.owner, sessions);
      }
      // Resolve ONLY the session this ACL record names; never fall through to
      // another (possibly unshared) session of the same owner via alias search.
      const found = (rec.sessionFile ? sessions.find((s) => s.sessionFile === rec.sessionFile) : undefined)
        ?? findSession(rec.sessionId, [ ...sessions ].filter((s) => s.id === rec.sessionId || s.sessionFile === rec.sessionFile));
      if (!found) continue;
      const recBase = rec.sessionFile ? basename(rec.sessionFile, '.jsonl').toLowerCase() : '';
      const foundBase = found.sessionFile ? basename(found.sessionFile, '.jsonl').toLowerCase() : '';
      const lower = id.toLowerCase();
      const matchesRequested = id === found.id || id === rec.sessionId
        || (!!recBase && (recBase === lower || recBase.includes(lower)))
        || (!!foundBase && (foundBase === lower || foundBase.includes(lower)));
      if (!matchesRequested) continue;
      if (!canAccessSession(c.user, rec.owner, found.id, found.sessionFile)) continue;
      let target = pm.get(rec.owner, found.sessionFile);
      if (!target && spawn && found.sessionFile) {
        target = await pm.getOrCreate(rec.owner, found.sessionFile);
      }
      const sess: SessionInfo = { ...found, owner: rec.owner, shared: true, cwd: null, workdirs: undefined };
      if (target) bindClient(c, rec.owner, target.state.sessionState.sessionId ?? found.id, target.routedSessionFile() ?? found.sessionFile);
      return { owner: rec.owner, isOwner: false, sess, target };
    }

    // Own fresh session (valid UUID, file not written yet) on spawn paths —
    // preserves the pre-sharing behavior for /session/messages.
    if (spawn && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      const target = await pm.getOrCreate(c.user, null);
      const sid = target.state.sessionState.sessionId ?? id;
      const file = target.routedSessionFile() ?? '';
      bindClient(c, c.user, sid, file);
      const sess: SessionInfo = {
        id: sid, sessionFile: file, sessionName: target.state.sessionState.sessionName ?? null,
        parentSession: null, createdAt: Date.now(), lastActivity: Date.now(), cwd: null, owner: c.user,
      };
      return { owner: c.user, isOwner: true, sess, target };
    }
    return undefined;
  };

  const resolveViewTarget = async (c: Ctx, explicitId?: unknown, spawn = false): Promise<UserSession | undefined> =>
    (await resolveViewAccess(c, explicitId, spawn))?.target;

  /**
   * The session an AGENT tool acts as. autere's tools pass the calling session
   * id (?fromSession= / body.fromSession); a request without one - the
   * dashboard, the CLI, probes - acts as the user and is not restricted.
   * Returns null when the id is not one of this user's sessions.
   */
  const toolActor = (c: Ctx, from: unknown): string | null => {
    const id = typeof from === 'string' ? from.trim() : '';
    if (!id) return null;
    return pm.findSession(c.user, id, c.viewed)?.id ?? null;
  };

  /** Task ownership for an agent actor: its creator, or a live run of it. */
  const ownsTask = (c: Ctx, task: ScheduledTask, actor: string | null): boolean =>
    canManageTask(task, actor, actor ? scheduler?.findRunBySession(c.user, actor)?.taskId : undefined);

  /** Resolve a task's messaging grants to existing session ids of the user. */
  const resolveAllowedSessions = (c: Ctx, input: any): { ids?: string[]; error?: string } => {
    if (!Array.isArray(input.allowedSessions)) return { error: 'allowedSessions must be an array of session ids' };
    const ids = [...new Set<string>(input.allowedSessions
      .map((id: unknown) => typeof id === 'string' ? id.trim() : '')
      .filter((id: string) => id.length > 0))];
    if (ids.length > 50) return { error: 'allowedSessions must contain at most 50 sessions' };
    for (const id of ids) {
      if (!pm.findSession(c.user, id, new Set()) && !findSessionFileBySessionId(c.user, id)) {
        return { error: `Unknown session in allowedSessions: ${id}` };
      }
    }
    return { ids };
  };

  /** Refuse a cross-session tool call the link graph does not allow. */
  const denyCrossSession = (c: Ctx, from: string, to: string, what: string): boolean => {
    if (canTalk(c.user, from, to)) return false;
    sendJSON(c.res, {
      success: false,
      error: `Session ${from} is not allowed to ${what} session ${to}: they are not related. ` +
        'The user can allow it in Sessions -> Edit session -> Messaging (or run it as a child task with autere_schedule_task).',
    }, 403);
    return true;
  };

  let diskEntrySeq = 0;

  // Bootstrap payload builder — shared by GET /bootstrap and the session
  // activation response: everything the UI needs to (re)render for ONE
  // session's process in one shape. sess may be undefined when no session
  // is bound/resolvable — a degenerate payload is returned (the UI treats
  // it as invalid snapshot). Session-scoped reads use the OWNER's env/settings;
  // per-caller extension stats stay caller-scoped and are omitted for guests.
  const buildBootstrapData = async (c: Ctx, opts: { owner: string; isOwner: boolean; sess?: UserSession; disk?: SessionInfo }) => {
    const user = c.user;
    const owner = opts.owner;
    const isOwner = opts.isOwner;
    const sess = opts.sess;
    const disk = opts.disk;
    const st = sess?.state.sessionState ?? null;
    const sessionId = st?.sessionId ?? disk?.id ?? null;
    const sessionFile = st?.sessionFile ?? disk?.sessionFile ?? null;
    const collabId = sessionFile ? basename(sessionFile, '.jsonl') : sessionId;
    const share = sessionId ? getSessionShare(owner, sessionId, sessionFile) : null;
    const shared = !isOwner || (share?.participants.length ?? 0) > 0;
    const ownerForSettings = owner;
    let streamHistory: ReturnType<typeof readSessionHistory> = [];
    // No live process: build the payload from the session file on disk —
    // viewing an idle session must not spawn pi.
    if (!sess && disk) {
      let model: { provider: string; id: string; name: string } | null = null;
      try {
        if (existsSync(disk.sessionFile)) {
          // One pass for both the rendered history and the model the session
          // actually used (pi reports its CLI default on resume).
          const limit = getHistoryLimit(ownerForSettings);
          const raw = annotateRawUserMessages(owner, collabId ?? disk.id, readTailMessageEntries(disk.sessionFile, Math.max(limit, 40)));
          // Disk entries need ids too so live history_upserts after the
          // spawn can match them client-side (module-level counter — the
          // UserSession's own seq keeps its buffer ids unique per process).
          streamHistory = buildStreamHistoryFromMessages(raw).slice(-limit).map((e: any) => ({ ...e, id: `d${++diskEntrySeq}` }));
          const lastModel = lastAssistantModel(raw);
          if (lastModel) {
            model = { provider: lastModel.split('/')[0] || '', id: lastModel, name: lastModel.replace(/^[a-z0-9-]+\//i, '') };
          }
        }
      } catch (err) {
        log.http.error('bootstrap: failed to read idle session from disk:', err);
      }
      const persona = getActivePersona(owner, disk.sessionFile);
      return {
        sessionState: {
          sessionId: disk.id, sessionFile: disk.sessionFile, sessionName: disk.sessionName ?? null,
          owner, shared,
          model, thinkingLevel: 'off', isStreaming: false, compacting: false,
          messageCount: 0, requestCount: 0, pendingMessageCount: 0,
          connected: false, startTime: disk.createdAt,
          steerPending: 0, followUpPending: 0, steerQueue: [], followUpQueue: [],
          persona: persona ? { id: persona.id, name: persona.name } : null,
        },
        sessionStats: null,
        activeTools: [],
        recentTools: [],
        // Idle session: no process can be blocked on an extension dialog
        extensionUi: null,
        streamHistory,
        roomLog: readRoomLog(owner, collabId ?? disk.id),
        historySessionId: disk.id,
        availableSessions: listVisibleSessions(user, c.viewed),
        availableModels: markDefaultModel(getEnabledModelEntries(ownerForSettings), ownerForSettings),
        extensions: isOwner ? await enrichExtensionsFor(user) : [],
      };
    }
    // Prefer the LIVE in-memory history buffer: mid-turn it holds the
    // streaming entry (streaming:true, current text, live id) that the
    // session file lacks. File read stays the fallback for a not-yet-loaded
    // buffer (e.g. spawn race before pi's getMessages resolves).
    if (sess) {
      const liveBuf = sess.history();
      if (liveBuf.length > 0) streamHistory = liveBuf.slice(-sess.historyLimit);
      if (streamHistory.length === 0 && sess.state.sessionState?.sessionFile && existsSync(sess.state.sessionState.sessionFile)) {
        try {
          streamHistory = sess.withStableIds(readSessionHistory(
            sess.state.sessionState.sessionFile, sess.historyLimit, owner, collabId ?? undefined,
          ));
        } catch (err) {
          log.http.error('bootstrap: failed to read session history:', err);
        }
      }
    }
    const models = sess
      ? (sess.state.availableModels.length > 0
        ? scopeModelsForSession(sess.state.availableModels, sess.state.sessionState?.model, ownerForSettings)
        : await (async () => {
            try {
              const fetched = await Promise.race([
                sess.rpc.getAvailableModels(),
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000)),
              ]);
              sess.state.availableModels = fetched.map((m: any) => ({
                provider: m.provider, id: m.id, name: m.name || m.id, thinkingLevel: undefined,
              }));
            } catch { /* wedged provider — ship the fallback list */ }
            return scopeModelsForSession(sess.state.availableModels, sess.state.sessionState?.model, ownerForSettings);
          })())
      : getEnabledModelEntries(ownerForSettings);
    return {
      sessionState: st ? { ...st, owner, shared } : null,
      sessionStats: sess ? { ...sess.state.sessionStats } : null,
      activeTools: sess ? activeToolsSnapshot(sess) : [],
      recentTools: sess ? [...sess.state.recentTools] : [],
      // A dialog pi is blocked on — replayed on every bootstrap/switch so a
      // request that arrived while viewing another session is not lost.
      // Owner-only: participants cannot answer extension dialogs.
      extensionUi: sess && isOwner ? [...sess.state.pendingUi.values()][0] ?? null : null,
      streamHistory,
      roomLog: collabId ? readRoomLog(owner, collabId) : [],
      historySessionId: st?.sessionId ?? null,
      availableSessions: listVisibleSessions(user, c.viewed),
      // The spawn-path model fetch is async and can race this bootstrap —
      // an empty catalog here ships the 'unknown' placeholder as the only
      // picker entry. One bounded await closes the race when nothing has
      // resolved yet.
      availableModels: markDefaultModel(models, ownerForSettings),
      extensions: isOwner ? await enrichExtensionsFor(user) : [],
    };
  };

  // ── Route table ──
  // docRoutes mirrors the table for the OpenAPI generator (see openapi.ts).

  const docRoutes: RouteDoc[] = [];
  const routes: RouteDef[] = [];
  // Unauthenticated subset (login/logout/status/openapi)
  const publicRoutes: RouteDef[] = [];

  const route = (r: RouteDef & { isPublic?: boolean }) => {
    routes.push(r);
    if (r.isPublic) publicRoutes.push(r);
    docRoutes.push({ method: r.method, template: r.template, role: r.role, tag: r.tag, summary: r.summary, status: r.status, sse: r.sse });
  };

  // ── Public routes (no auth) ──

  route({
    isPublic: true, method: 'POST', path: API.auth.login, template: `${API_PREFIX}/auth/login`,
    role: 'chat', tag: 'Auth', summary: 'Log in; sets the session cookie and returns a bearer token',
    handler: async (c) => {
      const { user, password } = await readBody(c.req);
      // Rate-limit per address AND account: keying on the address alone would
      // let one user's failures lock out everyone behind a shared proxy IP.
      const ip = c.req.socket.remoteAddress || 'unknown';
      const attemptKey = `${ip}|${typeof user === 'string' ? user : ''}`;
      if (loginRateLimited(attemptKey)) {
        sendJSON(c.res, { success: false, error: 'Too many login attempts; try again later' }, 429);
        return;
      }
      if (!getAuthEnabled()) { sendJSON(c.res, { success: true, message: 'Authentication disabled' }); return; }
      if (!user || typeof user !== 'string') { sendJSON(c.res, { success: false, error: 'User is required' }, 400); return; }
      // One message for both cases: the response must not reveal whether the
      // account exists.
      if (!isRegisteredUser(user) || !await verifyCredentials(user, password)) {
        recordLoginAttempt(attemptKey, false);
        sendJSON(c.res, { success: false, error: 'Invalid credentials' }, 401);
        return;
      }
      recordLoginAttempt(attemptKey, true);
      const token = generateToken();
      addAuthToken(token, user);
      saveAuthTokens();
      const basePath = detectBasePath(c.req) || detectBasePathFromURL(c.req.url || '/');
      c.res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `autere-token=${token}; Path=${basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(getAuthTokenExpiry() / 1000)}${isHttps(c.req) ? '; Secure' : ''}`,
      });
      // `token` in the body: non-browser clients (TUI) authenticate with
      // Authorization: Bearer — they can't read the HttpOnly cookie.
      c.res.end(JSON.stringify({ success: true, token, mustChangePassword: userMustChangePassword(user) }));
    },
  });

  route({
    isPublic: true, method: 'POST', path: API.auth.logout, template: `${API_PREFIX}/auth/logout`,
    role: 'chat', tag: 'Auth', summary: 'Log out; invalidates the session cookie',
    handler: async (c) => {
      const cookies = parseCookies(c.req.headers.cookie || '');
      stopImpersonation(c.req);
      if (cookies['autere-token']) {
        removeAuthToken(cookies['autere-token']);
        saveAuthTokens();
      }
      const basePath = detectBasePath(c.req) || detectBasePathFromURL(c.req.url || '/');
      c.res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': [
          `autere-token=; Path=${basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=0`,
          `autere-impersonate=; Path=${basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=0`,
        ],
      });
      c.res.end(JSON.stringify({ success: true }));
    },
  });

  route({
    isPublic: true, method: 'GET', path: API.auth.status, template: `${API_PREFIX}/auth/status`,
    role: 'chat', tag: 'Auth', summary: 'Auth state for the caller',
    handler: async (c) => {
      const user = getUser(c.req);
      sendJSON(c.res, {
        success: true,
        data: {
          authEnabled: getAuthEnabled(),
          authenticated: checkAuth(c.req),
          user,
          role: user ? getUserRole(user) : null,
          // Present only while this browser holds a live impersonation grant;
          // the UI shows both names and offers to stop.
          impersonating: getImpersonation(c.req),
          mustChangePassword: user && getAuthEnabled() && !isOidcAuthenticated(c.req) && !getImpersonation(c.req) ? userMustChangePassword(user) : false,
          theme: user ? getUserTheme(user) : null,
        },
      });
    },
  });

  // ── Impersonation (admin -> another user) ──
  // Dangerous by design: the admin sees and changes everything as the target.
  // Authorisation is enforced in createImpersonation() against the caller's
  // REAL identity (the route role applies to the resolved user, which may
  // already be a target). Grants are in memory and bound to the admin's own
  // login token (see auth.ts), so they never outlive it.
  route({
    method: 'POST', path: API.auth.impersonate, template: `${API_PREFIX}/auth/impersonate`,
    role: 'admin', tag: 'Auth', summary: 'Start impersonating another user (admin only; body: user)',
    handler: async (c) => {
      const body = await readBody(c.req);
      const result = createImpersonation(c.req, body?.user);
      if ('error' in result) {
        sendJSON(c.res, { success: false, error: result.error }, result.status);
        return;
      }
      const basePath = detectBasePath(c.req) || detectBasePathFromURL(c.req.url || '/');
      c.res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `autere-impersonate=${result.token}; Path=${basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(IMPERSONATION_MAX_MS / 1000)}${isHttps(c.req) ? '; Secure' : ''}`,
      });
      c.res.end(JSON.stringify({ success: true, data: { admin: result.admin, target: result.target } }));
    },
  });

  route({
    method: 'DELETE', path: API.auth.impersonate, template: `${API_PREFIX}/auth/impersonate`,
    role: 'chat', tag: 'Auth', summary: 'Stop impersonating; returns to the original user',
    handler: async (c) => {
      stopImpersonation(c.req);
      const basePath = detectBasePath(c.req) || detectBasePathFromURL(c.req.url || '/');
      c.res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `autere-impersonate=; Path=${basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=0`,
      });
      c.res.end(JSON.stringify({ success: true }));
    },
  });

  // Self-service UI theme ("User" view) — nothing else is self-changeable
  route({
    method: 'PUT', path: `${API_PREFIX}/auth/theme`, template: `${API_PREFIX}/auth/theme`,
    role: 'chat', tag: 'Auth', summary: 'Set the caller UI theme',
    handler: async (c) => {
      const body = await readBody(c.req);
      const err = setUserTheme(c.user, String(body.theme ?? ''));
      if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
      sendJSON(c.res, { success: true });
    },
  });

  route({
    isPublic: true, method: 'GET', path: API.openapi, template: `${API_PREFIX}/openapi.json`,
    role: 'chat', tag: 'Docs', summary: 'OpenAPI 3 description of this API',
    handler: async (c) => {
      sendJSON(c.res, buildOpenApiSpec(docRoutes));
    },
  });

  // ── Protected routes ──

  // ── Auth: change own password (any authenticated user) ──
  route({
    method: 'POST', path: API.auth.changePassword, template: `${API_PREFIX}/auth/change-password`,
    role: 'chat', tag: 'Auth', summary: 'Change the caller password',
    handler: async (c) => {
      // Credential changes must never happen on someone else's behalf.
      if (getImpersonation(c.req)) {
        sendJSON(c.res, { success: false, error: 'Not allowed while impersonating; stop impersonation first' }, 403);
        return;
      }
      const { oldPassword, newPassword } = await readBody(c.req);
      const err = await changeOwnPassword(c.user, String(oldPassword ?? ''), String(newPassword ?? ''));
      if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
      // A rotated password must not leave the old 30-day cookies/API tokens
      // valid; the caller keeps their own session.
      const kept = removeUserTokens(c.user, getTokenFromRequest(c.req));
      log.auth.info(`Password changed for "${c.user}" — ${kept.length} other session(s) invalidated`);
      sendJSON(c.res, { success: true });
    },
  });

  // ── API tokens (personal credentials, any role) ──
  route({
    method: 'GET', path: API.tokens.list, template: `${API_PREFIX}/tokens`,
    role: 'chat', tag: 'Tokens', summary: 'List the caller API tokens',
    handler: async (c) => sendJSON(c.res, { success: true, data: listApiTokens(c.user) }),
  });

  route({
    method: 'POST', path: API.tokens.list, template: `${API_PREFIX}/tokens`,
    role: 'chat', tag: 'Tokens', summary: 'Create an API token (the secret appears only in this response)', status: 201,
    handler: async (c) => {
      const body = await readBody(c.req);
      const name = String(body.name || '').trim().slice(0, 60);
      if (!name) { sendJSON(c.res, { success: false, error: 'Name is required' }, 400); return; }
      const created = createApiToken(c.user, name);
      sendJSON(c.res, { success: true, data: { id: created.id, name, token: created.token } }, 201);
    },
  });

  route({
    method: 'DELETE', path: RE.tokensItem, template: `${API_PREFIX}/tokens/{id}`,
    role: 'chat', tag: 'Tokens', summary: 'Revoke an API token',
    handler: async (c, m) => {
      const ok = deleteApiToken(c.user, m![1]);
      if (!ok) { sendJSON(c.res, { success: false, error: 'Token not found' }, 404); return; }
      sendJSON(c.res, { success: true });
    },
  });

  // ── User management (admin only; needs no pi session) ──
  route({
    method: 'GET', path: API.users.list, template: `${API_PREFIX}/users`,
    role: 'admin', tag: 'Users', summary: 'List registered users',
    handler: async (c) => sendJSON(c.res, { success: true, data: listUsers() }),
  });

  route({
    method: 'POST', path: API.users.list, template: `${API_PREFIX}/users`,
    role: 'admin', tag: 'Users', summary: 'Create a user', status: 201,
    handler: async (c) => {
      const input = await readBody(c.req);
      const err = createUser(input);
      if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
      sendJSON(c.res, { success: true, data: listUsers().find((u) => u.username === input.username) }, 201);
    },
  });

  route({
    method: 'PUT', path: RE.usersItem, template: `${API_PREFIX}/users/{name}`,
    role: 'admin', tag: 'Users', summary: 'Update a user (role, password reset, allowed directories)',
    handler: async (c, m) => {
      const patch = await readBody(c.req);
      const name = decodeURIComponent(m![1]);
      const err = await updateUser(name, patch);
      if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
      // An admin password reset invalidates that user's sessions too.
      if (patch && typeof patch === 'object' && typeof (patch as any).password === 'string') {
        const removed = removeUserTokens(name);
        if (removed.length) log.auth.info(`Password reset for "${name}" — ${removed.length} session(s) invalidated`);
      }
      sendJSON(c.res, { success: true });
    },
  });

  route({
    method: 'DELETE', path: RE.usersItem, template: `${API_PREFIX}/users/{name}`,
    role: 'admin', tag: 'Users', summary: 'Delete a user',
    handler: async (c, m) => {
      const name = decodeURIComponent(m![1]);
      const err = deleteUser(c.user, name);
      if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
      // Invalidate the deleted user's login tokens, stop their pi processes
      // and drop their on-disk state — a re-created account must not inherit
      // the old env, sessions, tasks or settings.
      removeUserTokens(name);
      forgetUserShares(name);
      await pm.terminateByUser(name);
      deleteUserSettings(name);
      try { rmSync(getPiEnvDir(name), { recursive: true, force: true }); }
      catch (err: any) { log.http.error(`Failed to remove pi env of deleted user ${name}: ${err?.message || err}`); }
      sendJSON(c.res, { success: true });
    },
  });

  // ── File browser (Edits/Files view). list/read are chat-level;
  // write/delete need control — plus path/allowedDirs checks inside the
  // file handlers themselves. ──
  /** Does the tail of a session log contain `q`? One bounded async read per
   *  session, in parallel — a content search must not block the event loop
   *  (or read a 50 MB file) while the user types. */
  const tailContains = async (file: string, q: string): Promise<boolean> => {
    try {
      const fh = await fsp.open(file, 'r');
      try {
        const { size } = await fh.stat();
        const len = Math.min(size, SEARCH_TAIL_BYTES);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, size - len);
        return buf.toString('utf-8').toLowerCase().includes(q);
      } finally { await fh.close(); }
    } catch { return false; /* unreadable file — skip content search */ }
  };

  const SEARCH_TAIL_BYTES = 512 * 1024;

  /** Folder ignores marked for the Files view, and the listing filter that
   *  applies them (roots + browse/list + git/list share one rule). */
  const filesIgnoresFor = (user: string) =>
    getFolderIgnores(user).filter((e) => e.files).map((e) => e.path);
  const notIgnored = <T extends { name: string }>(dir: string, entries: T[], ignores: string[]) =>
    entries.filter((e) => !pathIsIgnored(`${dir}/${e.name}`, ignores));

  const sendBrowse = (c: Ctx, r: BrowseResult<any>) => {
    if ('error' in r) sendJSON(c.res, { success: false, error: r.error }, r.status);
    else sendJSON(c.res, { success: true, data: r.data });
  };

  route({
    method: 'GET', path: API.browse.roots, template: `${API_PREFIX}/browse/roots`,
    role: 'chat', tag: 'Files', summary: 'Filesystem roots browsable by the caller',
    handler: async (c) => {
      // Files-view ignores: drop roots and entries matching [files] entries
      // so the tree (and the Files search walk) never sees them. Read and
      // delete stay unfiltered — hidden files remain reachable by path.
      const filesIgnore = filesIgnoresFor(c.user);
      sendBrowse(c, { data: userFileRoots(c.user).filter((r) => !pathIsIgnored(r.path, filesIgnore)) });
    },
  });

  route({
    method: 'GET', path: `${API_PREFIX}/browse/list`, template: `${API_PREFIX}/browse/list`,
    role: 'chat', tag: 'Files', summary: 'List a directory (query: path)',
    handler: async (c) => {
      const dir = c.url.searchParams.get('path') || '';
      const r = await browseList(c.user, dir);
      if ('data' in r) r.data = notIgnored(dir, r.data, filesIgnoresFor(c.user));
      sendBrowse(c, r);
    },
  });

  route({
    method: 'GET', path: `${API_PREFIX}/browse/read`, template: `${API_PREFIX}/browse/read`,
    role: 'chat', tag: 'Files', summary: 'Read a file (query: path)',
    handler: async (c) => {
      sendBrowse(c, await browseRead(c.user, c.url.searchParams.get('path') || ''));
    },
  });

  route({
    method: 'PUT', path: RE.browseFile, template: `${API_PREFIX}/browse/file`,
    role: 'control', tag: 'Files', summary: 'Write a file (body: path, content)',
    handler: async (c) => {
      try {
        const { path, content } = await readBody(c.req);
        sendBrowse(c, await browseWrite(c.user, path, content));
      } catch (err: any) {
        sendBrowse(c, { error: err.message, status: err.statusCode || 400 });
      }
    },
  });

  route({
    method: 'DELETE', path: RE.browseFile, template: `${API_PREFIX}/browse/file`,
    role: 'control', tag: 'Files', summary: 'Delete a file (query: path)',
    handler: async (c) => {
      sendBrowse(c, await browseDelete(c.user, c.url.searchParams.get('path') || ''));
    },
  });

  // ── Git (Repositories view). All path checks inside git.ts are rooted in
  // resolveInRoots (allowedDirs); mutations additionally need rw + control. ──
  route({
    method: 'GET', path: API.git.repos, template: `${API_PREFIX}/git/repos`,
    role: 'chat', tag: 'Git', summary: 'Configured repository folders with git-repo detection',
    handler: async (c) => sendBrowse(c, listRepos(c.user)),
  });

  route({
    method: 'GET', path: RE.gitRepo, template: `${API_PREFIX}/git/repo`,
    role: 'chat', tag: 'Git', summary: 'Repository detail: status, remotes, commits (query: path, count=10)',
    handler: async (c) => {
      const count = Math.min(100, Math.max(1, parseInt(c.url.searchParams.get('count') || '10', 10) || 10));
      const offset = Math.max(0, parseInt(c.url.searchParams.get('offset') || '0', 10) || 0);
      const r = await repoDetail(c.user, c.url.searchParams.get('path') || '', count + offset);
      if ('data' in r) r.data.commits = r.data.commits.slice(offset);
      sendBrowse(c, r);
    },
  });

  route({
    method: 'GET', path: RE.gitCommits, template: `${API_PREFIX}/git/commits`,
    role: 'chat', tag: 'Git', summary: 'Commit history for one file, max 100 (query: path)',
    handler: async (c) => sendBrowse(c, await fileLog(c.user, c.url.searchParams.get('path') || '')),
  });

  route({
    method: 'GET', path: RE.gitDiff, template: `${API_PREFIX}/git/diff`,
    role: 'chat', tag: 'Git', summary: 'Unified diff for one working-tree file (query: path)',
    handler: async (c) => sendBrowse(c, await fileDiff(c.user, c.url.searchParams.get('path') || '')),
  });

  route({
    method: 'GET', path: RE.gitList, template: `${API_PREFIX}/git/list`,
    role: 'chat', tag: 'Git', summary: 'List a directory inside a configured repository (query: path)',
    handler: async (c) => {
      // Same files-view ignores as the Files browser — repositories use
      // their own list endpoint, so node_modules etc. must be filtered here.
      const dir = c.url.searchParams.get('path') || '';
      const r = await gitList(c.user, dir);
      if ('data' in r) r.data = notIgnored(dir, r.data, filesIgnoresFor(c.user));
      sendBrowse(c, r);
    },
  });

  route({
    method: 'POST', path: RE.gitReposAction, template: `${API_PREFIX}/git/repos/{action}`,
    role: 'control', tag: 'Git', summary: 'Initialize ({action}=init) or clone ({action}=clone) into a configured folder (body: path, remote?)',
    status: 201,
    handler: async (c, m) => {
      try {
        const body = await readBody(c.req);
        const action = m![1];
        const r = action === 'init'
          ? await initRepo(c.user, body.path, body.remote)
          : await cloneRepo(c.user, body.path, body.remote);
        sendBrowse(c, r);
      } catch (err: any) {
        sendBrowse(c, { error: err.message, status: err.statusCode || 400 });
      }
    },
  });

  // ── Sessions ──
  /** Shared workdirs validation (new-session + clone + session update):
   *  admin-only, absolute paths that exist and sit inside the caller's
   *  allowed roots. resolveInRoots also follows symlinks, so a link inside
   *  a root cannot smuggle a cwd from outside it. Deduped, order preserved;
   *  entry [0] doubles as the session cwd. */
  const validateWorkdirs = (user: string, raw: unknown[]): { list?: string[]; error?: string; status?: number } => {
    if (getUserRole(user) !== 'admin') return { error: 'workdirs require admin role', status: 403 };
    const list: string[] = [];
    for (const item of raw) {
      let wd = typeof item === 'string' ? item.trim() : '';
      if (wd.startsWith('~/') || (wd && !wd.startsWith('/'))) wd = join(homedir(), wd.replace(/^~\/?/, ''));
      const target = resolveInRoots(user, wd);
      if ('error' in target) {
        return { error: `workdir ${wd || '(empty)'}: ${target.error}`, status: target.status };
      }
      try {
        if (!statSync(target.abs).isDirectory()) return { error: `workdir ${target.abs} is not a directory`, status: 400 };
      } catch {
        return { error: `workdir ${target.abs} does not exist`, status: 400 };
      }
      if (!list.includes(target.abs)) list.push(target.abs);
    }
    return { list };
  };

  route({
    method: 'GET', path: API.sessions.list, template: `${API_PREFIX}/sessions`,
    role: 'chat', tag: 'Sessions', summary: 'List the caller sessions',
    handler: async (c) => {
      // Tool call from a session: visibility follows messaging (see
      // session-links.ts) — only the caller's own sessions are reachable and
      // an unrelated session is not even listed. Dashboard lists include
      // sessions explicitly shared with the caller.
      const actor = toolActor(c, c.url.searchParams.get('fromSession'));
      if (!actor) { sendJSON(c.res, { success: true, data: listVisibleSessions(c.user, c.viewed) }); return; }
      const all = pm.listSessions(c.user, c.viewed);
      const visible = all
        .filter((s) => canTalk(c.user, actor, s.id))
        .map((s) => ({ ...s, relationship: relationship(c.user, actor, s.id) }));
      sendJSON(c.res, { success: true, data: visible });
    },
  });

  route({
    method: 'POST', path: API.sessions.list, template: `${API_PREFIX}/sessions`,
    role: 'chat', tag: 'Sessions', summary: 'Start a new session (optional body: personaId, sessionName, provider + modelId for the initial model, locale, timeZone; admin-only workdir — scopes the sandboxed pi process to that directory)', status: 201,
    handler: async (c) => {
      // Body is optional (tests may post without JSON). Read ONCE — a
      // second read on a consumed stream would hang forever.
      const body = await readBody(c.req).catch(() => ({}) as any);

      // An agent tool creates a session on behalf of its calling session.
      // Require that live process: its workdirs and sandbox are the ceiling
      // for the new session (never trust client-supplied paths for this).
      const fromSession = typeof body?.fromSession === 'string' ? body.fromSession.trim() : '';
      let actorId: string | null = null;
      let actorWorkdirs: string[] = [];
      if (fromSession) {
        const actorInfo = pm.findSession(c.user, fromSession, c.viewed);
        const actorFile = actorInfo?.sessionFile ?? findSessionFileBySessionId(c.user, fromSession);
        const actor = actorFile ? pm.get(c.user, actorFile) : undefined;
        if (!actor) {
          sendJSON(c.res, { success: false, error: `Requesting session "${fromSession}" is not running` }, 409);
          return;
        }
        actorId = actorInfo?.id ?? actor.state.sessionState.sessionId ?? fromSession;
        actorWorkdirs = actor.rpc.getWorkdirs();
      }

      // Admin-only: scope the new pi session to working directories (the
      // sandbox work area — the cwd the docker-wrapped pi process runs in,
      // translated by planSandboxMounts into the container's $HOME/work/…
      // layout). The first entry is the session cwd; all are mounted as work
      // roots. Relative inputs resolve from $HOME. Validated BEFORE anything
      // is spawned. `workdir` is the single-dir form of `workdirs`.
      let workdirs: string[] | undefined;
      const rawWorkdirs = Array.isArray(body?.workdirs)
        ? body.workdirs
        : (body?.workdir !== undefined ? [body.workdir] : []);
      if (actorId) {
        const check = workdirsForActor(c.user, rawWorkdirs, actorWorkdirs);
        if (check.error) { sendJSON(c.res, { success: false, error: check.error }, check.status || 403); return; }
        workdirs = check.workdirs;
      } else if (rawWorkdirs.length > 0) {
        const check = validateWorkdirs(c.user, rawWorkdirs);
        if (check.error) { sendJSON(c.res, { success: false, error: check.error }, check.status!); return; }
        if (check.list?.length) workdirs = check.list;
      }

      // Sandbox docker.sock opt-in (admin feature). Even when the form
      // requests it, the USER's granted permission is what enables the
      // mount — the checkbox only rises to "ask", permission lives in the
      // user registry (Users card). Agent-created sessions never request it.
      if (actorId && body?.mountDockerSocket) {
        sendJSON(c.res, { success: false, error: 'Agent-created sessions cannot mount the host docker.sock' }, 403);
        return;
      }
      const mountDockerSocket = !actorId && !!body?.mountDockerSocket && getUserMountDockerSocket(c.user);

      // Persona for the new session — validated BEFORE creating anything,
      // so an invalid id fails cleanly without leaving a stray session.
      const personaId = typeof body?.personaId === 'string' && body.personaId ? body.personaId : '';
      let persona: Persona | null = null;
      if (personaId) {
        persona = listPersonas(c.user).find((p) => p.id === personaId) || null;
        if (!persona) { sendJSON(c.res, { success: false, error: `Unknown persona: ${personaId}` }, 400); return; }
      }

      // Initial model from the New Session dialog. The provider must be one
      // of this deployment's AUTERE_PROVIDER list; the pair is checked
      // against pi's catalog after spawn (the registry only exists inside a
      // running pi). Both fields are required together.
      const wantProvider = typeof body?.provider === 'string' ? body.provider.trim() : '';
      const wantModelId = typeof body?.modelId === 'string' ? body.modelId.trim() : '';
      if (wantProvider || wantModelId) {
        if (!wantProvider || !wantModelId) {
          sendJSON(c.res, { success: false, error: 'provider and modelId must be given together' }, 400);
          return;
        }
        if (!getAllowedProviders().includes(wantProvider.toLowerCase())) {
          sendJSON(c.res, { success: false, error: `Provider "${wantProvider}" is not enabled on this deployment (AUTERE_PROVIDER)` }, 400);
          return;
        }
      }
      // pi provider ids are lower-case; AUTERE_PROVIDER entries are normalized.
      const initialProvider = wantProvider.toLowerCase();

      // Spawn a DEDICATED process for the fresh session — the previous
      // session's process (if any, even mid-turn) keeps running untouched.
      // workdir scopes pi's cwd (docker sandbox work area) — admin only.
      // Spawn failures (sandbox planning, wedged provider) surface as a
      // session-level error response — the UI stays usable, only session
      // creation fails.
      // Explicit name from the New Session dialog (frontend-generated with the
      // browser locale/timezone). Passed to the spawn so pi starts with it —
      // the label is also what names the sandbox container.
      const requestedName = typeof body?.sessionName === 'string' ? body.sessionName.trim() : '';

      let fresh;
      try {
        fresh = await pm.getOrCreate(c.user, null, {
          ...(workdirs ? { cwd: workdirs[0], workdirs } : {}),
          mountDockerSocket,
          ...(requestedName ? { sessionName: requestedName } : {}),
        });
      } catch (err: any) {
        log.http.error('New session spawn failed:', err);
        sendJSON(c.res, { success: false, error: `Failed to create session: ${err?.message || err}` }, 503);
        return;
      }
      const state = fresh.state.sessionState;
      if (!state.sessionId || !state.sessionFile) {
        throw new Error('pi started a new session but did not report a sessionId or sessionFile');
      }

      if (initialProvider && wantModelId) {
        try {
          if (!(await fresh.waitForModel(initialProvider, wantModelId))) {
            throw new Error(`Model ${initialProvider}/${wantModelId} is not available`);
          }
          await fresh.setSessionModel(initialProvider, wantModelId);
        } catch (err: any) {
          log.http.error(`New session model ${initialProvider}/${wantModelId} failed: ${err?.message || err}`);
          await pm.terminate(c.user, state.sessionFile);
          try { rmSync(state.sessionFile, { force: true }); } catch { /* already gone */ }
          sendJSON(c.res, { success: false, error: `Failed to set model ${initialProvider}/${wantModelId}: ${err?.message || err}` }, 400);
          return;
        }
      }

      // The fresh process auto-names itself at spawn ("[ui] - …"). An
      // explicit name from the request body (frontend-generated with the
      // browser locale/timezone) overrides it; locale/timeZone are
      // persisted per user for spawn-time and task-run auto-naming.
      try {
        const locale = typeof body?.locale === 'string' ? body.locale.trim() : '';
        const timeZone = typeof body?.timeZone === 'string' ? body.timeZone.trim() : '';
        if (locale) setUserSetting(c.user, 'locale', locale);
        if (timeZone) setUserSetting(c.user, 'timeZone', timeZone);
      } catch {}
      if (requestedName) {
        try {
          await fresh.rpc.setSessionName(requestedName);
          state.sessionName = requestedName;
        } catch (err) {
          log.http.error('Failed to name new session:', err);
        }
      }

      // Only the REQUESTING client follows the new session — every other
      // client keeps viewing its own session (parallel processes now). An
      // agent-created session is a child of the requesting session and must
      // not steal the agent token's / tab's binding.
      if (!actorId) {
        bindClient(c, c.user, state.sessionId, state.sessionFile);
        setLastSession(c.user, c.token, state.sessionFile);
      }
      const viewedNow = viewedSessions(c.user);

      // Bind the chosen persona (if any) to the new session — the
      // pi-personas extension puts it into the system prompt every turn.
      setActivePersona(c.user, state.sessionFile, persona);
      state.persona = persona ? { id: persona.id, name: persona.name } : null;
      if (actorId && state.sessionId) linkParent(c.user, state.sessionId, actorId);

      // Broadcast the updated sessions list (the new entry is file-less
      // until the first message) to all of the user's clients.
      broadcastToUser(c.user, { type: 'sessions', data: listVisibleSessions(c.user, viewedNow) });

      log.http.info(`New session created -> /session/${state.sessionId}`);
      // Include the fresh session state so the requesting client can update
      // its badge immediately; the subsequent activation returns the full
      // bootstrap payload from the new process.
      sendJSON(c.res, { success: true, navigateUrl: `/session/${state.sessionId}`, sessionState: { ...state } }, 201);
    },
  });

  route({
    method: 'POST', path: RE.sessionsClone, template: `${API_PREFIX}/sessions/{id}/clone`,
    role: 'chat', tag: 'Sessions', summary: 'Clone a session: pi duplicates the active branch into a NEW session (body: sessionName?, workdirs? — admin-only). The pi process stays on the source session.',
    handler: async (c, m) => {
      const sess = pm.findSession(c.user, m![1], c.viewed);
      if (!sess) { sendJSON(c.res, { success: false, error: 'Session not found' }, 404); return; }
      const body = await readBody(c.req).catch(() => ({}) as any);

      // Workdirs: same rules as new-session creation (admin-only, validated).
      let workdirs: string[] | undefined;
      if (Array.isArray(body?.workdirs)) {
        const check = validateWorkdirs(c.user, body.workdirs);
        if (check.error) { sendJSON(c.res, { success: false, error: check.error }, check.status!); return; }
        if (check.list?.length) workdirs = check.list;
      }

      // pi's clone copies the ACTIVE branch — nothing to copy when pi hasn't
      // written the session file yet (fresh/empty session).
      if (!sess.sessionFile || !existsSync(sess.sessionFile)) {
        sendJSON(c.res, { success: false, error: 'Session has no history to clone yet' }, 400);
        return;
      }

      // Clone runs inside the source session's pi process. Busy sessions are
      // refused — pi's clone tears down the current session state.
      const target = await pm.getOrCreate(c.user, sess.sessionFile);
      if (target.state.sessionState.isStreaming || target.state.sessionState.compacting) {
        sendJSON(c.res, { success: false, error: 'Session is busy — wait for the current turn to finish' }, 409);
        return;
      }
      let cloned: { cancelled: boolean };
      try {
        cloned = await target.rpc.clone();
      } catch (err: any) {
        log.http.error(`clone failed for ${sess.id}: ${err?.message || err}`);
        sendJSON(c.res, { success: false, error: `Failed to clone session: ${err?.message || err}` }, 500);
        return;
      }
      if (cloned.cancelled) {
        sendJSON(c.res, { success: false, error: 'Clone was cancelled' }, 400);
        return;
      }
      const st = await target.rpc.getState();
      if (!st.sessionFile || st.sessionFile === sess.sessionFile) {
        sendJSON(c.res, { success: false, error: 'Clone produced no new session' }, 500);
        return;
      }

      // Name the clone (the modal prefills the source name; empty clears).
      const sessionName = typeof body?.sessionName === 'string' ? body.sessionName.trim() : (sess.sessionName || '');
      try {
        await target.rpc.setSessionName(sessionName);
      } catch (err) {
        log.http.error(`Failed to name cloned session: ${err}`);
      }

      // Spawn opts for the clone: requested workdirs (or the source's).
      const sourceOpts = spawnOpts(c.user, sess.sessionFile);
      pm.persistSpawnOpts(c.user, st.sessionFile, {
        cwd: workdirs?.[0] ?? sourceOpts.cwd ?? sess.cwd ?? undefined,
        workdirs: workdirs?.length ? workdirs : (sourceOpts.workdirs?.length ? [...sourceOpts.workdirs] : undefined),
        mountDockerSocket: sourceOpts.mountDockerSocket,
        model: sourceOpts.model,
      });

      // Inherit the source session's persona (bindings are per session file,
      // so pi's clone starts persona-less until we copy the binding over).
      const sourcePersona = getActivePersona(c.user, sess.sessionFile);
      if (sourcePersona) {
        setActivePersona(c.user, st.sessionFile, sourcePersona);
        log.http.info(`Clone inherits persona "${sourcePersona.name}" (${sess.id} -> ${st.sessionId})`);
      }

      // pi's clone REBUILDS the process's in-memory session around the clone
      // file. Switching it back to the source leaves a process whose memory
      // may not match its file (split-brain: the model works on stale context
      // while appending to the source). Terminate it instead — the next
      // getOrCreate for the source spawns a fresh, correctly-bound process.
      pm.terminate(c.user, sess.sessionFile)
        .then(() => log.http.info(`Source process terminated after clone (${sess.id})`))
        .catch((err) => log.http.error(`Failed to terminate source process after clone (${sess.id}): ${err?.message || err}`));

      broadcastToUser(c.user, { type: 'sessions', data: pm.listSessions(c.user, c.viewed) });
      sendJSON(c.res, { success: true, data: { id: st.sessionId, sessionFile: st.sessionFile, sessionName: sessionName || null } });
    },
  });

  route({
    method: 'GET', path: `${API_PREFIX}/sessions/search`, template: `${API_PREFIX}/sessions/search`,
    role: 'chat', tag: 'Sessions', summary: 'Search sessions by name, id and file content (query: q)',
    handler: async (c) => {
      const q = (c.url.searchParams.get('q') || '').trim().toLowerCase();
      const sessions = listVisibleSessions(c.user, c.viewed);
      if (q.length < 2) { sendJSON(c.res, { success: true, data: sessions }); return; }
      // Name/id matches never touch the disk; content hits are scored last.
      const scored = (await Promise.all(sessions.map(async (sess) => {
        if (sess.sessionName && sess.sessionName.toLowerCase().includes(q)) return { s: sess, score: 30, match: 'name' };
        if (sess.id.toLowerCase().includes(q)) return { s: sess, score: 20, match: 'id' };
        return (await tailContains(sess.sessionFile, q)) ? { s: sess, score: 10, match: 'content' } : null;
      }))).filter((x): x is { s: SessionInfo; score: number; match: string } => x !== null);
      scored.sort((a, b) => b.score - a.score || b.s.lastActivity - a.s.lastActivity);
      sendJSON(c.res, { success: true, data: scored.map(({ s, match }) => ({ ...s, match })) });
    },
  });

  route({
    method: 'GET', path: RE.sessionsHistory, template: `${API_PREFIX}/sessions/{id}/history`,
    role: 'chat', tag: 'Sessions', summary: 'Stream history for one session (query: limit ≤ 100, default 30)',
    handler: async (c, m) => {
      const access = await resolveViewAccess(c, m![1], false);
      if (!access) { sendJSON(c.res, { success: false, error: 'Session not found' }, 404); return; }
      const limit = parseInt(c.url.searchParams.get('limit') || '30');
      const sess = access.sess;
      const target = access.target;
      const isActive = !!target && target.state.sessionState.sessionId === sess.id;
      sendJSON(c.res, {
        success: true,
        data: sess.sessionFile
          ? readSessionHistory(sess.sessionFile, Math.min(limit, 100), access.owner, basename(sess.sessionFile, '.jsonl'))
          : [],
        activeTools: isActive && target ? activeToolsSnapshot(target) : [],
      });
    },
  });

  route({
    method: 'GET', path: RE.sessionsFileChanges, template: `${API_PREFIX}/sessions/{id}/file-changes`,
    role: 'chat', tag: 'Sessions', summary: 'File-change log for one session',
    handler: async (c, m) => {
      const sess = pm.findSession(c.user, m![1], c.viewed);
      if (!sess) { sendJSON(c.res, { success: true, data: [] }); return; }
      const actor = toolActor(c, c.url.searchParams.get('fromSession'));
      if (actor && denyCrossSession(c, actor, sess.id, 'read the file changes of')) return;
      // file-changes JSONL is named after the session filename
      const baseName = basename(sess.sessionFile, '.jsonl');
      const filePath = join(getPiEnvDir(c.user), 'file-changes', `${baseName}.jsonl`);
      try {
        const entries = await readFileChangesJsonl(filePath);
        if (!entries) { sendJSON(c.res, { success: true, data: [] }); return; }
        // Retroactive ignore filtering: rows written before an entry was
        // added must not resurface.
        const ignores = getEditIgnorePaths(c.user);
        sendJSON(c.res, { success: true, data: entries.filter((e: any) => !e?.path || !pathIsIgnored(e.path, ignores)) });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: err.message }, 500);
      }
    },
  });

  route({
    method: 'POST', path: RE.sessionsActivate, template: `${API_PREFIX}/sessions/{id}/activate`,
    role: 'chat', tag: 'Sessions', summary: 'Bind the calling client to a session (optional body: spawn — also starts the pi process); responds with the bootstrap payload',
    handler: async (c, m) => {
      const sessionId = m![1];
      const body = await readBody(c.req).catch(() => ({}) as any);
      log.http.forSession(c.session?.state.sessionState.sessionId ?? null).info(`activate request: ${sessionId}`);
      let access = await resolveViewAccess(c, sessionId, body.spawn === true);
      if (!access && c.session && (c.session.state.sessionState.sessionId === sessionId || c.session.routedSessionFile()?.includes(sessionId))) {
        const st = c.session.state.sessionState;
        const sess: SessionInfo = {
          id: st.sessionId || sessionId,
          sessionFile: c.session.routedSessionFile() || st.sessionFile || '',
          sessionName: st.sessionName || null,
          parentSession: null, createdAt: Date.now(), lastActivity: Date.now(), cwd: null,
          owner: c.user,
        };
        access = { owner: c.user, isOwner: true, sess, target: c.session };
      }
      // Any valid UUID is treated as a fresh (empty) own session: ids point at
      // jsonl filenames that pi writes on the FIRST message, so a reloaded
      // URL for a never-used session must activate as new — not 404. Non-UUID
      // garbage (typos, 'haha-this-is-not-an-id') stays a 404.
      if (!access && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
        const sess: SessionInfo = {
          id: sessionId, sessionFile: '', sessionName: null, parentSession: null,
          createdAt: Date.now(), lastActivity: Date.now(), cwd: null, owner: c.user,
        };
        access = { owner: c.user, isOwner: true, sess };
        if (body.spawn === true) {
          const target = await pm.getOrCreate(c.user, null);
          access = {
            owner: c.user, isOwner: true,
            sess: { ...sess, id: target.state.sessionState.sessionId ?? sessionId, sessionFile: target.routedSessionFile() ?? '' },
            target,
          };
        }
      }
      if (!access) { sendJSON(c.res, { success: false, error: 'Session not found' }, 404); return; }
      const sess = access.sess;
      const target = access.target;
      // pi refuses to load a session whose stored working directory no
      // longer exists (MissingSessionCwdError). Reject BEFORE spawning —
      // otherwise the response reports the new session while pi never
      // started, leaving the UI stuck until a resync.
      if (sess.cwd && !existsSync(sess.cwd)) {
        sendJSON(c.res, {
          success: false,
          error: `Cannot switch: session's working directory no longer exists (${sess.cwd})`,
        }, 400);
        return;
      }
      // Bind this client to the target session. Lazy: only spawn when the
      // caller asked (the status card's "load" click) — plain switching
      // gets a disk-built payload. Switching never touches the PREVIOUS
      // session's process — a session that was streaming keeps streaming
      // in its own process, viewable by any client at any time.
      const bindFile = target?.routedSessionFile() ?? sess.sessionFile;
      bindClient(c, access.owner, target?.state.sessionState.sessionId ?? sess.id, bindFile);
      if (access.isOwner && bindFile) setLastSession(c.user, c.token, bindFile);

      log.http.info(`activate done: ${sessionId}${target ? ' (live)' : ' (idle)'}${access.isOwner ? '' : ` (shared by ${access.owner})`}`);
      // Same payload shape as GET /bootstrap — the requesting client
      // applies it with the exact same code path.
      sendJSON(c.res, {
        success: true,
        data: await buildBootstrapData(c, {
          owner: access.owner, isOwner: access.isOwner,
          sess: target, disk: target ? undefined : sess,
        }),
      });
    },
  });

  route({
    method: 'DELETE', path: RE.sessionsItem, template: `${API_PREFIX}/sessions/{id}`,
    role: 'control', tag: 'Sessions', summary: 'Delete a session (the file moves to the deleted-sessions dir)',
    handler: async (c, m) => {
      const sess = pm.findSession(c.user, m![1], c.viewed);
      if (!sess) { sendJSON(c.res, { success: false, error: 'Session not found' }, 404); return; }
      if (sess.sessionFile === (c.session?.routedSessionFile() ?? getClientSession(c.user, c.clientId))) {
        sendJSON(c.res, { success: false, error: 'Cannot delete the session you are viewing' }, 400);
        return;
      }
      // Stop a running process for the session before removing its file
      await pm.terminate(c.user, sess.sessionFile);
      // Keep archived sessions inside the owner's env: nothing else reads
      // this dir, and deleting the user takes their history with it.
      const deletedDir = join(getPiEnvDir(c.user), 'deleted-sessions');
      mkdirSync(deletedDir, { recursive: true });
      // Empty sessions have no jsonl yet (created on first message) — only
      // archive when the file exists.
      const exists = sess.sessionFile && existsSync(sess.sessionFile);
      if (exists) renameSync(sess.sessionFile, join(deletedDir, basename(sess.sessionFile)));
      forgetSession(c.user, sess.id);
      forgetSessionShare(c.user, sess.id, sess.sessionFile);
      forgetSessionRoom(c.user, sess.sessionFile ? basename(sess.sessionFile, '.jsonl') : sess.id);
      const revoked = revokeSessionViewers(c.user, sess.id, sess.sessionFile);
      broadcastSessionsTo(c.user, ...revoked);
      sendJSON(c.res, { success: true });
    },
  });

  // ── Bootstrap + backend status ──
  route({
    method: 'GET', path: API.bootstrap, template: `${API_PREFIX}/bootstrap`,
    role: 'chat', tag: 'Session', summary: 'Everything the UI needs at (re)load: session state, stats, tools, chat history, sessions, models, extensions (query: sessionId?)',
    handler: async (c) => {
      const requested = c.url.searchParams.get('sessionId');
      // Direct URL entry / reload: attach this client to the requested
      // session and return ITS payload — from the live process when one is
      // running, otherwise from the session file on disk. Viewing never
      // spawns pi (lazy: spawn happens on messages/compact/restart/load
      // click). With no sessionId (landing on /): the auth session's last
      // own pi session is the login-time default view — also without spawning.
      if (requested) {
        const access = await resolveViewAccess(c, requested, false);
        if (access) {
          const file = access.target?.routedSessionFile() ?? access.sess.sessionFile;
          bindClient(c, access.owner, access.target?.state.sessionState.sessionId ?? access.sess.id, file);
          sendJSON(c.res, {
            success: true,
            data: await buildBootstrapData(c, {
              owner: access.owner, isOwner: access.isOwner,
              sess: access.target, disk: access.target ? undefined : access.sess,
            }),
          });
          return;
        }
      }
      let ownSession: UserSession | undefined = c.session;
      let diskInfo: SessionInfo | undefined;
      if (!requested) {
        const fallbackFile = !c.session && pm.resumeLastSession && getAuthEnabled()
          ? getLastSession(c.user, c.token) : null;
        if (fallbackFile) {
          ownSession = pm.get(c.user, fallbackFile);
          if (!ownSession) {
            diskInfo = pm.listSessions(c.user, viewedSessions(c.user)).find(i => i.sessionFile === fallbackFile);
          }
          const file = ownSession?.routedSessionFile() ?? fallbackFile;
          bindClient(c, c.user, ownSession?.state.sessionState.sessionId ?? diskInfo?.id ?? null, file);
        } else if (ownSession) {
          bindClient(c, c.user, ownSession.state.sessionState.sessionId, ownSession.routedSessionFile());
        }
      }
      sendJSON(c.res, {
        success: true,
        data: await buildBootstrapData(c, {
          owner: c.user, isOwner: true, sess: ownSession, disk: !ownSession ? diskInfo : undefined,
        }),
      });
    },
  });

  route({
    method: 'GET', path: API.status, template: `${API_PREFIX}/status`,
    role: 'chat', tag: 'Backend', summary: 'Uptime info: autere process start and the viewed session pi process start (null when idle)',
    handler: async (c) => {
      const t = await resolveViewTarget(c, c.url.searchParams.get('sessionId'), false);
      sendJSON(c.res, {
        success: true,
        data: {
          autereStartedAt: Date.now() - Math.round(process.uptime() * 1000),
          piStartedAt: t?.state.sessionState.connected ? t.state.sessionState.startTime : null,
          piVersion: piVersion(),
        },
      });
    },
  });

  route({
    method: 'POST', path: API.backend.restart, template: `${API_PREFIX}/backend/restart`,
    role: 'admin', tag: 'Backend', summary: 'Restart the autere backend process',
    handler: async (c) => {
      sendJSON(c.res, { success: true });
      setTimeout(() => { try { if (typeof process.exit === 'function') process.exit(0); } catch {} }, 200);
    },
  });

  // ── Viewed-session operations (singular /session) ──
  // Target selected by sessionId (body field or query parameter); bound by
  // GET /bootstrap or session activation.

  const sendTargetMissing = (c: Ctx) =>
    sendJSON(c.res, { success: false, error: 'No active session — reload the page' }, 409);

  // ── Cross-session messaging links ──
  route({
    method: 'GET', path: API.session.search, template: `${API_PREFIX}/session/search`,
    role: 'chat', tag: 'Session', summary: 'Full-text search in one session history (query: sessionId, q, roles, limit <= 200)',
    handler: async (c) => {
      const id = String(c.url.searchParams.get('sessionId') ?? '').trim() || c.session?.state.sessionState.sessionId || '';
      const access = id ? await resolveViewAccess(c, id, false) : undefined;
      const sess = access?.sess;
      if (!access || !sess) { sendJSON(c.res, { success: false, error: 'Session not found' }, 404); return; }
      const q = String(c.url.searchParams.get('q') ?? '');
      const roles = String(c.url.searchParams.get('roles') ?? '').split(',').map((r) => r.trim()).filter(Boolean);
      const limit = Math.min(Math.max(parseInt(c.url.searchParams.get('limit') || '', 10) || SEARCH_LIMIT, 1), SEARCH_LIMIT);
      if (q.trim().length < MIN_QUERY) {
        sendJSON(c.res, { success: true, data: { hits: [], total: 0, truncated: false } });
        return;
      }
      // Rendered entries are cached per file mtime; reads are async so a
      // keystroke search never blocks the backend on disk I/O.
      let entries: any[] = [];
      let truncated = false;
      try {
        if (sess.sessionFile && existsSync(sess.sessionFile)) {
          ({ entries, truncated } = await loadSearchHistory(sess.sessionFile));
        } else {
          // Fresh session: no file yet, search what the live process has.
          entries = access.target?.history() ?? [];
        }
      } catch (err) {
        log.http.warn(`Session search failed for ${sess.id}:`, err);
      }
      const { hits, total } = searchEntries(entries, q, roles, limit);
      sendJSON(c.res, { success: true, data: { hits, total, truncated } });
    },
  });

  route({
    method: 'GET', path: API.session.links, template: `${API_PREFIX}/session/links`,
    role: 'chat', tag: 'Session', summary: 'Which sessions the viewed session may message (query: sessionId)',
    handler: async (c) => {
      const id = String(c.url.searchParams.get('sessionId') ?? '').trim();
      if (!id) { sendJSON(c.res, { success: false, error: 'sessionId is required' }, 400); return; }
      const links = linksOf(c.user, id);
      // Relate the stored ids to the sessions they still name, so the UI can
      // show names instead of uuids and drop deleted ones.
      const all = pm.listSessions(c.user, c.viewed);
      const label = (sid: string) => all.find((s) => s.id === sid)?.sessionName || sid;
      const related = (ids: string[]) => ids.filter((sid) => all.some((s) => s.id === sid)).map((sid) => ({ id: sid, name: label(sid) }));
      sendJSON(c.res, {
        success: true,
        data: {
          parent: links.parent ? related([links.parent])[0] ?? null : null,
          children: related(links.children),
          peers: related(links.peers),
          candidates: all.filter((s) => s.id !== id).map((s) => ({ id: s.id, name: s.sessionName || s.id, relationship: relationship(c.user, id, s.id) })),
        },
      });
    },
  });

  route({
    method: 'PUT', path: API.session.links, template: `${API_PREFIX}/session/links`,
    role: 'chat', tag: 'Session', summary: 'Set which sessions the viewed session may message (body: sessionId, peers)',
    handler: async (c) => {
      const body = await readBody(c.req);
      const id = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!id) { sendJSON(c.res, { success: false, error: 'sessionId is required' }, 400); return; }
      if (!Array.isArray(body.peers)) { sendJSON(c.res, { success: false, error: 'peers must be an array of session ids' }, 400); return; }
      // Only the user's own sessions can be linked; parent/child links are
      // derived from tasks and are not editable here.
      const own = new Set(pm.listSessions(c.user, c.viewed).map((s) => s.id));
      const peers = (body.peers as unknown[]).filter((p): p is string => typeof p === 'string' && p !== id && own.has(p));
      setPeers(c.user, id, peers);
      sendJSON(c.res, { success: true, data: linksOf(c.user, id) });
    },
  });

  route({
    method: 'GET', path: API.session.state, template: `${API_PREFIX}/session/state`,
    role: 'chat', tag: 'Session', summary: 'State of the viewed session (query: sessionId?)',
    handler: async (c) => {
      const t = await resolveViewTarget(c, targetParam(c));
      sendJSON(c.res, { success: true, data: t?.state.sessionState ?? null });
    },
  });

  route({
    method: 'GET', path: API.session.stats, template: `${API_PREFIX}/session/stats`,
    role: 'chat', tag: 'Session', summary: 'Usage stats of the viewed session (query: sessionId?)',
    handler: async (c) => {
      const t = await resolveViewTarget(c, targetParam(c));
      sendJSON(c.res, { success: true, data: t?.state.sessionStats ?? null });
    },
  });

  route({
    method: 'GET', path: API.session.tools, template: `${API_PREFIX}/session/tools`,
    role: 'chat', tag: 'Session', summary: 'Tool executions currently in flight in the viewed session (query: sessionId?)',
    handler: async (c) => {
      const t = await resolveViewTarget(c, targetParam(c));
      const tools = t ? Array.from(t.state.activeTools.entries()).map(([id, tool]) => ({ id, ...tool })) : [];
      sendJSON(c.res, { success: true, data: tools });
    },
  });

  route({
    method: 'GET', path: API.session.models, template: `${API_PREFIX}/session/models`,
    role: 'chat', tag: 'Session', summary: 'Models available to the viewed session, scoped by settings and AUTERE_PROVIDER; enabled models when no live process (query: sessionId?)',
    handler: async (c) => {
      const access = await resolveViewAccess(c, targetParam(c), false);
      const t = access?.target;
      const settingsUser = access?.owner ?? c.user;
      let data: any[];
      if (t) {
        if (t.state.availableModels.length === 0) {
          try {
            const models = await t.rpc.getAvailableModels();
            t.state.availableModels = models.map((m: any) => ({
              provider: m.provider, id: m.id, name: m.name || m.id, thinkingLevel: undefined,
            }));
          } catch (err) {
            log.http.error('Failed to fetch models on demand:', err);
          }
        }
        // Active session: pi's models, scoped — current session model always shown.
        data = scopeModelsForSession(t.state.availableModels, t.state.sessionState.model, settingsUser);
      } else {
        // Idle session (lazy spawn): no pi process to ask — enabled models only.
        data = getEnabledModelEntries(settingsUser);
      }
      sendJSON(c.res, { success: true, data: markDefaultModel(data, settingsUser) });
    },
  });

  route({
    method: 'PUT', path: API.session.model, template: `${API_PREFIX}/session/model`,
    role: 'chat', tag: 'Session', summary: 'Set the model of the viewed session (body: sessionId?, provider, modelId)',
    handler: async (c) => {
      try {
        const body = await readBody(c.req);
        const t = await resolveTarget(c, body.sessionId, true);
        if (!t) { sendTargetMissing(c); return; }
        const { provider, modelId } = body;
        if (!provider || !modelId) { sendJSON(c.res, { success: false, error: 'provider and modelId are required' }, 400); return; }
        log.http.info(`set_model ${provider}/${modelId} for ${c.user} session=${t.state.sessionState?.sessionId ?? '?'}`);
        const deferred = !(await t.setSessionModel(provider, modelId));
        // An idle session had no process, so spawning one is what applied the
        // change - the session list carries the model, and nothing else
        // rebroadcasts it.
        if (!deferred) broadcastToUser(c.user, { type: 'sessions', data: pm.listSessions(c.user, c.viewed) });
        sendJSON(c.res, deferred ? { success: true, deferred: true } : { success: true });
      } catch (err: any) {
        log.http.error(`set_model failed: ${err?.message || err}${err?.stack ? '\n' + err.stack : ''}`);
        sendJSON(c.res, { success: false, error: `Failed to set model: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'PUT', path: API.session.name, template: `${API_PREFIX}/session/name`,
    role: 'chat', tag: 'Session', summary: 'Rename the viewed session (body: sessionId?, name)',
    handler: async (c) => {
      try {
        const body = await readBody(c.req);
        const { name } = body;
        if (typeof name !== 'string') { sendJSON(c.res, { success: false, error: 'name must be a string' }, 400); return; }
        const trimmed = name.trim();
        // Label lives in the session jsonl (session_info entry) — the FILE is
        // the source of truth (pi rebuilds its state from it on respawn), so
        // renaming works on inactive sessions without spawning a process.
        const t = await resolveTarget(c, body.sessionId); // may be undefined when inactive
        const liveFile = t?.routedSessionFile();
        const viewId = typeof body.sessionId === 'string' ? body.sessionId : null;
        const info = pm.readSessionsForUser(c.user).find((s) => viewId
          ? s.id === viewId || s.sessionFile === viewId
          : c.viewed?.has?.(s.id));
        const sessionFile = liveFile && existsSync(liveFile)
          ? liveFile
          : info?.sessionFile;
        if (!sessionFile) { sendTargetMissing(c); return; }
        appendSessionInfo(sessionFile, trimmed || null); // empty = cleared title
        // Persist the label for respawns: a file-less session is recreated by
        // pi (new id, no name) and the sandbox container is named after it.
        pm.persistSpawnOpts(c.user, sessionFile, { sessionName: trimmed || undefined });
        if (liveFile === sessionFile && t?.state.sessionState) {
          t.state.sessionState.sessionName = trimmed || null;
          t.broadcast({ type: 'status', data: { ...t.state.sessionState } });
        }
        broadcastToUser(c.user, { type: 'sessions', data: pm.listSessions(c.user, c.viewed) });
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to set session name: ${err.statusCode ? err.message : err}` }, err.statusCode || 400);
      }
    },
  });

  route({
    method: 'PUT', path: API.session.persona, template: `${API_PREFIX}/session/persona`,
    role: 'chat', tag: 'Session', summary: 'Bind a persona to a session (body: sessionId?, personaId = id or name; null clears)',
    handler: async (c) => {
      try {
        const body = await readBody(c.req);
        const t = await resolveTarget(c, body.sessionId);
        if (!t) { sendTargetMissing(c); return; }
        // personaId takes the id or the name (agents/clients know names).
        const { personaId } = body;
        let persona: Persona | null = null;
        if (personaId) {
          const library = listPersonas(c.user);
          persona = findPersona(library, String(personaId)) || null;
          if (!persona) {
            const available = library.map((p) => p.name).join(', ') || 'none';
            sendJSON(c.res, { success: false, error: `Unknown persona: ${personaId} (available: ${available})` }, 400);
            return;
          }
        }
        if (!t.state.sessionState.sessionFile) {
          sendJSON(c.res, { success: false, error: 'No active session' }, 400);
          return;
        }
        setActivePersona(c.user, t.state.sessionState.sessionFile, persona);
        t.state.sessionState.persona = persona ? { id: persona.id, name: persona.name } : null;
        t.broadcast({ type: 'status', data: { ...t.state.sessionState } });
        sendJSON(c.res, { success: true, data: { persona: t.state.sessionState.persona } });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to set persona: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'POST', path: API.session.abort, template: `${API_PREFIX}/session/abort`,
    role: 'chat', tag: 'Session', summary: 'Abort the active turn in the viewed session (body/query: sessionId?)',
    handler: async (c) => {
      try {
        const body = await readBody(c.req);
        const t = await resolveTarget(c, targetParam(c, body));
        if (!t) { sendTargetMissing(c); return; }
        log.http.forSession(t.state.sessionState.sessionId).info('Abort requested');
        // Salvage stranded queued messages: clear-then-abort (pi keeps
        // un-consumed steers queued forever after an abort) and re-send
        // them as prompts once the session is idle.
        await t.abortAndRequeue();
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to abort: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'POST', path: API.session.restart, template: `${API_PREFIX}/session/restart`,
    role: 'chat', tag: 'Session', summary: 'Restart the viewed session pi process (body/query: sessionId?)',
    handler: async (c) => {
      try {
        const t = await resolveTarget(c, targetParam(c), true);
        if (!t) { sendTargetMissing(c); return; }
        const file = t.routedSessionFile();
        await pm.terminate(c.user, file);
        const fresh = await pm.getOrCreate(c.user, file);
        bindClient(c, c.user, fresh.state.sessionState.sessionId ?? null, fresh.routedSessionFile());
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to restart pi process: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'PUT', path: API.session.workdirs, template: `${API_PREFIX}/session/workdirs`,
    role: 'chat', tag: 'Session', summary: 'Replace the workdirs of the viewed session (admin only; session must be idle — respawns pi)',
    handler: async (c) => {
      if (getUserRole(c.user) !== 'admin') { sendJSON(c.res, { success: false, error: 'workdirs require admin role' }, 403); return; }
      try {
        const body = await readBody(c.req);
        const t = await resolveTarget(c, body.sessionId, true);
        if (!t) { sendTargetMissing(c); return; }
        const file = t.routedSessionFile();
        if (!file) { sendJSON(c.res, { success: false, error: 'session has no file yet' }, 400); return; }
        const state = t.state.sessionState;
        if (state.isStreaming || state.compacting) {
          sendJSON(c.res, { success: false, error: 'Session is busy — wait for the current turn/compaction to finish' }, 409);
          return;
        }
        if (!Array.isArray(body.workdirs)) { sendJSON(c.res, { success: false, error: 'workdirs must be an array' }, 400); return; }
        // Same validation as session creation.
        const check = validateWorkdirs(c.user, body.workdirs);
        if (check.error) { sendJSON(c.res, { success: false, error: check.error }, check.status!); return; }
        const list = check.list ?? [];
        log.http.info(`set_workdirs ${JSON.stringify(list)} for ${c.user} session=${file}`);
        const fresh = await pm.setWorkdirs(c.user, file, list);
        bindClient(c, c.user, fresh.state.sessionState.sessionId ?? null, fresh.routedSessionFile());
        broadcastToUser(c.user, { type: 'sessions', data: pm.listSessions(c.user, c.viewed) });
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        log.http.error(`set_workdirs failed: ${err?.message || err}${err?.stack ? '\n' + err.stack : ''}`);
        sendJSON(c.res, { success: false, error: `Failed to update workdirs: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'POST', path: API.session.compact, template: `${API_PREFIX}/session/compact`,
    role: 'chat', tag: 'Session', summary: 'Start compaction of the viewed session; responds immediately — progress arrives via the event stream (body/query: sessionId?)',
    handler: async (c) => {
      const t = await resolveTarget(c, targetParam(c), true);
      if (!t) { sendTargetMissing(c); return; }
      const sessionState = t.state.sessionState;
      log.http.forSession(sessionState.sessionId).info('Compaction requested');
      if (sessionState.compacting) {
        sendJSON(c.res, { success: false, error: 'Compaction already in progress' }, 409);
        return;
      }
      // Respond immediately — compaction can take minutes and holding the
      // request open gets it killed by proxy timeouts (Apache etc.), making
      // the UI report "failed to compact" while compaction is merely slow.
      // pi's compaction_start/compaction_end events drive the UI state; a
      // genuine failure is surfaced via the SSE error event below.
      sendJSON(c.res, { success: true });
      sessionState.compactionAborted = false; // clear stale flag from any previous abort
      t.rpc.compact().catch((err) => {
        log.http.forSession(sessionState.sessionId).error('Compaction failed:', err);
        if (sessionState.compacting) {
          sessionState.compacting = false;
          sessionState.isStreaming = false;
          t.broadcast({ type: 'status', data: { ...sessionState } });
        }
        if (sessionState.compactionAborted) {
          // User-initiated abort — not an error. Shared per-session flag, so
          // no client on this session gets the error popup. Transient notice:
          // not persisted to pi's session file, gone after reload.
          sessionState.compactionAborted = false;
          t.broadcast({
            type: 'history_upsert',
            sessionId: sessionState.sessionId,
            data: [{ id: `sys-${Date.now()}`, role: 'system', text: 'Compaction aborted', streaming: false, timestamp: Date.now() }],
          });
        } else {
          t.broadcast({ type: 'error', data: { message: `Compaction failed: ${err}` } });
        }
      });
    },
  });

  route({
    method: 'POST', path: API.session.extensionUi, template: `${API_PREFIX}/session/extension-ui`,
    role: 'chat', tag: 'Session',
    summary: 'Answer a pending extension UI dialog (body: id, value|confirmed|cancelled, sessionId?)',
    handler: async (c) => {
      const body = await readBody(c.req).catch((err) => err);
      if (body instanceof Error) { sendJSON(c.res, { success: false, error: body.message }, (body as any).statusCode || 400); return; }
      const t = await resolveTarget(c, targetParam(c, body));
      if (!t) { sendTargetMissing(c); return; }
      if (!body.id) { sendJSON(c.res, { success: false, error: 'id is required' }, 400); return; }
      // A dialog pi already gave up on (its own timeout) is not an error —
      // the UI just needs to close.
      sendJSON(c.res, { success: t.respondExtensionUi(body.id, body) });
    },
  });

  route({
    method: 'DELETE', path: API.session.compact, template: `${API_PREFIX}/session/compact`,
    role: 'chat', tag: 'Session', summary: 'Abort an in-progress compaction (body/query: sessionId?)',
    handler: async (c) => {
      try {
        const body = await readBody(c.req);
        const t = await resolveTarget(c, targetParam(c, body));
        if (!t) { sendTargetMissing(c); return; }
        const sessionState = t.state.sessionState;
        log.http.forSession(sessionState.sessionId).info('Compaction abort requested');
        if (!sessionState.compacting || !sessionState.sessionFile) {
          sendJSON(c.res, { success: false, error: 'No compaction in progress' }, 409);
          return;
        }
        // pi exposes no RPC abort for compaction. switchSession to the SAME
        // file tears the session down (dispose() -> abortCompaction()) and
        // reloads it from disk — lossless, since no CompactionEntry is
        // written until compaction succeeds. Teardown discards queued
        // messages, so capture them and park them for delivery (a refused
        // prompt while compaction unwinds must not drop them).
        // Flag BEFORE the switch: the in-flight compact() promise rejects
        // the moment teardown fires, racing this handler's remaining awaits.
        sessionState.compactionAborted = true;
        const queued = await t.clearQueueSalvage();
        await t.rpc.switchSession(sessionState.sessionFile);
        sessionState.compacting = false;
        t.park(queued);
        t.broadcast({ type: 'status', data: { ...sessionState } });
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to abort compaction: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'DELETE', path: API.session.pending, template: `${API_PREFIX}/session/pending`,
    role: 'chat', tag: 'Session', summary: 'Cancel a queued (steer/follow-up) message (body: sessionId?, id; legacy: text). Only the author or session owner may cancel.',
    handler: async (c) => {
      try {
        const body = await readBody(c.req);
        const access = await resolveViewAccess(c, body.sessionId, false);
        const t = access?.target;
        if (!access || !t) { sendTargetMissing(c); return; }
        const key = typeof body.id === 'string' && body.id.trim()
          ? body.id.trim()
          : (typeof body.text === 'string' ? body.text.trim() : '');
        if (!key) { sendJSON(c.res, { success: false, error: 'id is required' }, 400); return; }
        const entry = t.findPendingEntry(key);
        if (!entry) { sendJSON(c.res, { success: false, error: 'No matching queued message' }, 404); return; }
        if (!access.isOwner && entry.author !== c.user) {
          sendJSON(c.res, { success: false, error: 'Only the author or the session owner can cancel this message' }, 403);
          return;
        }
        const cancelled = await t.cancelPending(entry.id);
        if (!cancelled) { sendJSON(c.res, { success: false, error: 'No matching queued message' }, 404); return; }
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to cancel pending message: ${err.statusCode ? err.message : err}` }, err.statusCode || 400);
      }
    },
  });

  // ── Human ("People") chat in a shared session — never sent to the agent ──
  route({
    method: 'POST', path: API.session.chat, template: `${API_PREFIX}/session/chat`,
    role: 'chat', tag: 'Session', summary: 'Send a human-to-human chat message to everyone viewing this session (body: sessionId?, message). Stored in a side room log only; never reaches pi/the agent.',
    status: 201,
    handler: async (c) => {
      const body = await readBody(c.req);
      const access = await resolveViewAccess(c, body.sessionId, false);
      if (!access) { sendTargetMissing(c); return; }
      const text = typeof body.message === 'string' ? body.message.trim() : '';
      if (!text) { sendJSON(c.res, { success: false, error: 'Message is required' }, 400); return; }
      if (text.length > MAX_CHAT_MESSAGE_CHARS) {
        sendJSON(c.res, { success: false, error: `Message too long (max ${MAX_CHAT_MESSAGE_CHARS} characters)` }, 400);
        return;
      }
      const collabId = access.sess.sessionFile ? basename(access.sess.sessionFile, '.jsonl') : access.sess.id;
      const msg = appendRoomMessage(access.owner, collabId, c.user, text);
      if (!msg) { sendJSON(c.res, { success: false, error: 'Failed to store chat message' }, 500); return; }
      const file = access.target?.routedSessionFile() ?? access.sess.sessionFile;
      deliverToSession(access.owner, access.sess.id, file, {
        type: 'chat_message', sessionId: access.sess.id, data: msg,
      });
      sendJSON(c.res, { success: true, data: msg }, 201);
    },
  });

  // ── Session sharing ACL (owner-only; never validates usernames against
  // the user registry and never returns a user list) ──
  route({
    method: 'GET', path: API.session.share, template: `${API_PREFIX}/session/share`,
    role: 'chat', tag: 'Session', summary: 'Sharing participants of the viewed session (query: sessionId?; owner only). Returns only the stored usernames the owner shared with.',
    handler: async (c) => {
      const access = await resolveViewAccess(c, targetParam(c), false);
      if (!access) { sendTargetMissing(c); return; }
      if (!access.isOwner) { sendJSON(c.res, { success: false, error: 'Only the session owner can manage sharing' }, 403); return; }
      const share = getSessionShare(access.owner, access.sess.id, access.sess.sessionFile);
      sendJSON(c.res, { success: true, data: { owner: access.owner, participants: share?.participants ?? [] } });
    },
  });

  route({
    method: 'PUT', path: API.session.share, template: `${API_PREFIX}/session/share`,
    role: 'chat', tag: 'Session', summary: 'Replace the sharing participants of the viewed session (body: sessionId?, users [{username}...]; owner only). Usernames are stored verbatim without existence checks.',
    handler: async (c) => {
      const body = await readBody(c.req);
      const access = await resolveViewAccess(c, targetParam(c, body), false);
      if (!access) { sendTargetMissing(c); return; }
      if (!access.isOwner) { sendJSON(c.res, { success: false, error: 'Only the session owner can manage sharing' }, 403); return; }
      const before = getSessionShare(access.owner, access.sess.id, access.sess.sessionFile)?.participants ?? [];
      const result = setSessionShare(access.owner, access.sess.id, access.sess.sessionFile, body.users);
      if (!result.ok) { sendJSON(c.res, { success: false, error: result.error }, 400); return; }
      const after = result.record?.participants ?? [];
      // Revoke bindings/notify users no longer on the list, then refresh the
      // merged session lists of everyone whose visibility changed.
      const revoked = revokeSessionViewers(access.owner, access.sess.id, access.sess.sessionFile);
      broadcastSessionsTo(access.owner, ...before, ...after, ...revoked);
      const file = access.target?.routedSessionFile() ?? access.sess.sessionFile;
      deliverToSession(access.owner, access.sess.id, file, {
        type: 'share', sessionId: access.sess.id,
        data: { owner: access.owner, shared: after.length > 0 },
      });
      sendJSON(c.res, { success: true, data: { owner: access.owner, participants: after } });
    },
  });

  // ── AG-UI protocol endpoint ──
  route({
    method: 'POST', path: API.agui, template: `${API_PREFIX}/agui`,
    role: 'chat', tag: 'AG-UI', sse: true,
    summary: 'AG-UI protocol (RunAgentInput in, SSE run-event stream out). An unseen threadId creates a pi session and later runs resume it; the trailing user message is sent to pi, inline file parts are saved as attachments, and context entries are injected into the prompt as ambient client context. Client-defined tools and interrupts are not supported.',
    handler: async (c) => {
      let body: any;
      try {
        body = await readBody(c.req);
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: err?.message || 'Invalid JSON body' }, err?.statusCode || 400);
        return;
      }
      await handleAguiRun({
        user: c.user,
        req: c.req,
        res: c.res,
        body,
        bearer: /^Bearer\s+/i.test(String(c.req.headers.authorization || '')),
        // Operator-allowlisted origin with credentials: cookie auth is intended.
        trustedOrigin: corsAllowOrigin(c.req.headers.origin, c.req.headers.host)?.credentials === true,
        pm,
        validateWorkdirs,
      });
    },
  });

  // ── Classifier (decision model) endpoint ──
  route({
    method: 'POST', path: API.classify, template: `${API_PREFIX}/classify`,
    role: 'chat', tag: 'Models',
    summary: 'Run a decision (classifier) model on JSON state. Body: { model?: "provider/model-id", state: object, questions: Record<id, ClassifierQuestion>, images?: [{type:"image",data,mimeType}] }. Uses the caller\'s pi credentials; defaults to AUTERE_CLASSIFIER_MODEL (opencode-go/jev-1.14).',
    handler: async (c) => {
      let body: any;
      try {
        body = await readBody(c.req);
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: err?.message || 'Invalid JSON body' }, err?.statusCode || 400);
        return;
      }
      try {
        const result = await classifyForUser(c.user, body);
        if (result.stopReason !== 'stop') {
          sendJSON(c.res, { success: false, error: result.errorMessage || `classification ${result.stopReason}`, data: result }, result.stopReason === 'aborted' ? 504 : 502);
          return;
        }
        sendJSON(c.res, { success: true, data: result });
      } catch (err: any) {
        const status = err instanceof ClassifyInputError ? 400 : err?.statusCode || 500;
        sendJSON(c.res, { success: false, error: err?.message || String(err) }, status);
      }
    },
  });

  // ── Agent-emitted AG-UI activity events ──
  route({
    method: 'POST', path: API.aguiActivity, template: `${API_PREFIX}/agui/activity`,
    role: 'chat', tag: 'AG-UI',
    summary: 'Deliver an agent-emitted AG-UI ACTIVITY_SNAPSHOT (content) or ACTIVITY_DELTA (patch) to the client streaming a session (body: sessionId, activityType, content|patch, messageId?, replace?). 409 when no AG-UI run is attached, 404 for an unknown session.',
    handler: async (c) => {
      let body: any;
      try {
        body = await readBody(c.req);
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: err?.message || 'Invalid JSON body' }, err?.statusCode || 400);
        return;
      }
      const result = emitAguiActivity(c.user, body, pm);
      if (result.error) {
        sendJSON(c.res, { success: false, error: result.error }, result.status);
        return;
      }
      sendJSON(c.res, { success: true, data: result.data });
    },
  });

  // ── Send a message to the viewed session ──
  route({
    method: 'POST', path: API.session.messages, template: `${API_PREFIX}/session/messages`,
    role: 'chat', tag: 'Session', summary: 'Send a message (prompt, steer or follow-up) to the viewed session; a prompt to a mid-turn session is queued as a steer and the response reports queued:true. Optionally with base64 file attachments (body: sessionId?, message?, type? prompt|steer|followUp, images?[{mimeType,data,name?}]). Images are inlined to the LLM (max 8 MB); any other type is saved to the session env uploads dir and referenced by path (max 10 MB).',
    handler: async (c) => {
      const body = await readBody(c.req);
      const access = await resolveViewAccess(c, body.sessionId, true);
      const t = access?.target;
      if (!access || !t) { sendTargetMissing(c); return; }
      const actor = toolActor(c, body.fromSession);
      if (actor && denyCrossSession(c, actor, t.state.sessionState.sessionId ?? access.sess.id, 'message')) return;
      const sessionState = t.state.sessionState;
      const { message, type, images } = body;
      if ((!message || typeof message !== 'string' || !message.trim()) && !(Array.isArray(images) && images.length > 0)) {
        sendJSON(c.res, { success: false, error: 'Message is required' }, 400);
        return;
      }
      // Attachments (base64): images stay inline in the LLM message; any
      // other type is saved into the env uploads dir and referenced by path
      // (the agent reads it with its file tools — works on every pi version).
      let rpcImages: import('./rpc-client.js').RpcImage[] | undefined;
      const files: { name: string; mimeType: string; data: string }[] = [];
      if (images !== undefined) {
        if (!Array.isArray(images) || images.length > MAX_ATTACHED_IMAGES) {
          sendJSON(c.res, { success: false, error: `images must be an array of at most ${MAX_ATTACHED_IMAGES} items` }, 400);
          return;
        }
        rpcImages = [];
        for (const img of images) {
          const mime = typeof img?.mimeType === 'string' ? img.mimeType : '';
          const data = typeof img?.data === 'string' ? img.data : '';
          // Accept data: URLs too — strip the prefix
          const raw = data.startsWith('data:') ? data.replace(/^data:[^;]+;base64,/, '') : data;
          if (!raw || Buffer.from(raw, 'base64').length === 0) {
            sendJSON(c.res, { success: false, error: 'Invalid attachment data' }, 400);
            return;
          }
          const decoded = Buffer.from(raw, 'base64');
          if (mime.startsWith('image/')) {
            if (decoded.length > MAX_IMAGE_BYTES) {
              sendJSON(c.res, { success: false, error: 'Image too large (max 8 MB)' }, 400);
              return;
            }
            rpcImages.push({ type: 'image', data: raw, mimeType: mime });
          } else {
            if (decoded.length > MAX_FILE_BYTES) {
              sendJSON(c.res, { success: false, error: '"' + (typeof img?.name === 'string' ? img.name : 'attachment') + '" is too large (max 10 MB)' }, 400);
              return;
            }
            files.push({ name: typeof img?.name === 'string' && img.name ? img.name : 'attachment', mimeType: mime || 'application/octet-stream', data: raw });
          }
        }
        if (rpcImages.length === 0) rpcImages = undefined;
      }
      let text = (message || '').trim();
      // Deliveries from a live scheduled-task run (pi-autere passes the run's
      // own session id) get a first-line marker: chat renders them with a
      // distinct "task" sender and the receiving agent knows it is not the
      // user's words.
      const fromRun = body.fromSession
        ? scheduler?.findRunBySession(c.user, String(body.fromSession))
        : null;
      if (fromRun) {
        text = `${TASK_REPORT_MARKER} Scheduled task "${fromRun.taskName}" reported:\n\n${text}`;
      }
      // steer/followUp only make sense mid-turn — when idle, pi would leave
      // the message queued without ever starting a turn. Downgrade to a
      // plain prompt instead (same text, actually runs). Conversely a prompt
      // aimed at a mid-turn session is queued as a steer instead of failing
      // with pi's "already processing" — the target picks it up in its
      // current turn (how cross-session deliveries reach a busy agent).
      const requestedType = (type || 'prompt') as MessageType;
      const streaming = t.rpc.isStreaming;
      const downgraded = requestedType !== 'prompt' && !streaming;
      const queuedByBusy = requestedType === 'prompt' && streaming;
      const { type: effType, queued: initiallyQueued } = effectiveMessageType(requestedType, streaming);
      let queued = initiallyQueued;
      log.http.forSession(sessionState.sessionId).info(
        `${effType}: "${text.slice(0, 80)}${text.length > 80 ? '…' : ''}"${rpcImages?.length ? ` [${rpcImages.length} image(s)]` : ''}${files.length ? ` [${files.length} file(s)]` : ''}${downgraded ? ' (downgraded to prompt — session idle)' : ''}${queuedByBusy ? ' (queued as steer — session mid-turn)' : ''}`);

      // Non-image attachments: persist to the env uploads dir and tell the
      // agent where they landed (works regardless of pi version — the model
      // uses its file tools instead of inline content).
      // Images are left to the pi-filetools input hook, which runs for every
      // source (prompt, steer, followUp): it saves the file, publishes the
      // chat card and appends the path note exactly once.
      if (files.length > 0) {
        try {
          const uploadsDir = join(t.getEnvDir(), 'uploads');
          mkdirSync(uploadsDir, { recursive: true });
          const savedPaths: string[] = [];
          for (const f of files) {
            const savedName = `file-${createHash('sha1').update(f.data).digest('hex').slice(0, 16)}-${f.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)}`;
            const file = join(uploadsDir, savedName);
            writeFileSync(file, Buffer.from(f.data, 'base64'));
            savedPaths.push(file);
            t.pushFileEntry(f.name, savedName, Buffer.byteLength(f.data, 'base64'), f.mimeType);
          }
          text += `\n\n[Attached file${savedPaths.length > 1 ? 's' : ''} saved to:\n${savedPaths.join('\n')}\nRead them with your file tools (read, bash, …) — do not search for the attachment.]`;
        } catch (err: any) {
          log.http.error('Failed to save file attachments:', err?.message || err);
        }
      }

      const messageId = randomUUID();
      const quoted = basePromptText(text);
      const sid = t.collabSessionId() ?? access.sess.id;
      recordUserAuthor(access.owner, sid, { id: messageId, author: c.user, text: quoted, ts: Date.now() });
      const trackQueued = (qtype: 'steer' | 'followUp') => t.trackQueuedMessage({
        id: messageId, text: quoted, author: c.user, type: qtype, images: rpcImages,
      });
      let tracked = false;
      try {
        if (effType === 'steer') {
          trackQueued('steer');
          tracked = true;
          await t.rpc.steer(text, rpcImages);
        } else if (effType === 'followUp') {
          trackQueued('followUp');
          tracked = true;
          await t.rpc.followUp(text, rpcImages);
        } else {
          try {
            await t.rpc.prompt(text, rpcImages);
          } catch (err: any) {
            if (!/already processing/i.test(String(err?.message))) throw err;
            // The turn started between the isStreaming check and the prompt —
            // queue it as a steer. If the turn ended in the meantime, deliver
            // it as a normal prompt (a steer while idle would never run).
            if (t.rpc.isStreaming) {
              trackQueued('steer');
              tracked = true;
              await t.rpc.steer(text, rpcImages);
              queued = true;
            } else {
              await t.rpc.prompt(text, rpcImages);
            }
          }
        }
      } catch (err) {
        removeUserAuthor(access.owner, sid, messageId);
        if (tracked) t.untrackQueuedMessage(messageId);
        throw err;
      }
      // Commit the user message into the stream history immediately —
      // retires the client's optimistic pending copy (pi never emits
      // message_end for user messages).
      // Commit what the user typed: attachment notes are model instructions
      // (and pi-filetools appends its own copy on the prompt path), so a
      // decorated entry would never match pi's echo and chat showed twice.
      t.addUserEntry(quoted, queued, { id: messageId, author: c.user });
      sendJSON(c.res, { success: true, data: { queued, id: messageId, author: c.user } });
    },
  });

  // ── Extensions ──
  route({
    method: 'GET', path: API.extensions.root, template: `${API_PREFIX}/extensions`,
    role: 'chat', tag: 'Extensions', summary: 'Discovered pi extensions with per-user sections/status',
    handler: async (c) => {
      // Dedup/janitor stats are per-user (each pi env has its own counters)
      // and are injected per request — global state must never carry them, or
      // any logged-in user could read other users' (user)names and counts.
      const data = (await enrichExtensionsFor(c.user)).map((e) => {
        if (e.name === 'pi-dedup') {
          const patched = withDedupSections(e, c.user);
          return { ...e, sections: patched.sections, status: patched.status, statusText: patched.statusText };
        }
        if (e.name === 'pi-janitor') {
          const patched = withJanitorSections(e, c.user);
          return { ...e, sections: patched.sections, status: patched.status, statusText: patched.statusText };
        }
        if (e.name === 'copilot-credit-usage') {
          // Real per-user numbers (reads the CALLER's session files only)
          const { all, month } = copilotStatsFor(c.user);
          const aic = (t: CopilotTotals) => `${Math.round(t.credits).toLocaleString()} AIC`;
          return {
            ...e,
            sections: [{
              header: 'Copilot AI credit usage',
              items: [
                // `all` is every session file in this user's env, not the live
                // session — the endpoint is per user, so label it as a total.
                { 'Copilot turns': all.turns, 'Input tokens': all.input, 'Output tokens': all.output, 'Cache-read tokens': all.cacheRead, 'All sessions': aic(all), 'This month': aic(month) },
              ],
            }],
            status: 'ok',
            statusText: 'Active',
          };
        }
        return e;
      });
      sendJSON(c.res, { success: true, data });
    },
  });

  route({
    method: 'GET', path: API.extensions.packages, template: `${API_PREFIX}/extensions/packages`,
    role: 'chat', tag: 'Extensions', summary: 'Installable extension packages and the caller enabled set',
    handler: async (c) => {
      const admin = getUserRole(c.user) === 'admin';
      const available = admin ? getAvailablePackages() : getAvailablePackages().filter((p) => !p.startsWith('local:'));
      sendJSON(c.res, {
        success: true,
        data: {
          available,
          enabled: admin ? getEnabledPackages(c.user) : getEnabledPackages(c.user).filter((p) => !p.startsWith('local:')),
        },
      });
    },
  });

  // ── Personas (library CRUD + LLM-assisted prompt generation) ──
  route({
    method: 'GET', path: API.personas.root, template: `${API_PREFIX}/personas`,
    role: 'chat', tag: 'Personas', summary: 'List the caller persona library',
    handler: async (c) => sendJSON(c.res, { success: true, data: listPersonas(c.user) }),
  });

  route({
    method: 'GET', path: API.personas.globalPrompt, template: `${API_PREFIX}/personas/global-prompt`,
    role: 'chat', tag: 'Personas', summary: 'Get the global system prompt (injected before the persona prompt every turn)',
    handler: async (c) => sendJSON(c.res, { success: true, data: { prompt: getGlobalPrompt(c.user) } }),
  });

  route({
    method: 'PUT', path: API.personas.globalPrompt, template: `${API_PREFIX}/personas/global-prompt`,
    role: 'control', tag: 'Personas', summary: 'Replace the global system prompt (body: prompt string; empty clears it)',
    handler: async (c) => {
      try {
        const body = await readBody(c.req);
        if (typeof body?.prompt !== 'string') { sendJSON(c.res, { success: false, error: 'prompt must be a string' }, 400); return; }
        setGlobalPrompt(c.user, body.prompt);
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to save global prompt: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'POST', path: API.personas.root, template: `${API_PREFIX}/personas`,
    role: 'control', tag: 'Personas', summary: 'Create a persona (body: name, prompt, description?)', status: 201,
    handler: async (c) => {
      try {
        const input = await readBody(c.req);
        const validationError = validatePersona(input);
        if (validationError) { sendJSON(c.res, { success: false, error: validationError }, 400); return; }
        const saved: Persona = {
          id: randomUUID(),
          name: input.name.trim(),
          description: typeof input.description === 'string' ? input.description.trim() : '',
          prompt: input.prompt.trim(),
        };
        const personas = listPersonas(c.user);
        personas.push(saved);
        savePersonas(c.user, personas);
        sendJSON(c.res, { success: true, data: saved }, 201);
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to save persona: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'PUT', path: RE.personasItem, template: `${API_PREFIX}/personas/{id}`,
    role: 'control', tag: 'Personas', summary: 'Replace a persona (body: name, prompt, description?)',
    handler: async (c, m) => {
      try {
        const id = m![1];
        const input = await readBody(c.req);
        const validationError = validatePersona(input);
        if (validationError) { sendJSON(c.res, { success: false, error: validationError }, 400); return; }
        const personas = listPersonas(c.user);
        const idx = personas.findIndex((p) => p.id === id);
        if (idx < 0) { sendJSON(c.res, { success: false, error: 'Persona not found' }, 404); return; }
        const saved: Persona = {
          id,
          name: input.name.trim(),
          description: typeof input.description === 'string' ? input.description.trim() : '',
          prompt: input.prompt.trim(),
        };
        personas[idx] = saved;
        savePersonas(c.user, personas);
        sendJSON(c.res, { success: true, data: saved });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to save persona: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'DELETE', path: RE.personasItem, template: `${API_PREFIX}/personas/{id}`,
    role: 'control', tag: 'Personas', summary: 'Delete a persona',
    handler: async (c, m) => {
      try {
        const personas = listPersonas(c.user);
        const next = personas.filter((p) => p.id !== m![1]);
        if (next.length === personas.length) { sendJSON(c.res, { success: false, error: 'Persona not found' }, 404); return; }
        savePersonas(c.user, next);
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to delete persona: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'POST', path: API.personas.generate, template: `${API_PREFIX}/personas/generate`,
    role: 'control', tag: 'Personas', summary: 'Generate a persona prompt from notes with the viewed session model via a one-shot spawned pi (body: text, sessionId?)',
    handler: async (c) => {
      try {
        const body = await readBody(c.req);
        const { text } = body;
        if (!text || typeof text !== 'string' || !text.trim()) {
          sendJSON(c.res, { success: false, error: 'text is required' }, 400);
          return;
        }
        const model = (await resolveTarget(c, body.sessionId))?.state.sessionState.model;
        if (!model?.id) {
          sendJSON(c.res, { success: false, error: 'No model selected' }, 400);
          return;
        }
        // One-shot pi spawn through the user's own pi env — same spawn config
        // ProcessManager gives user sessions, so the request runs through
        // pi's own provider pipeline (never a backend chat-completions call).
        const oneShot = new MonitorRpcClient({
          model: model.id,
          args: pm.spawnOptions.args,
          agentDir: getPiEnvDir(c.user),
        });
        let prompt: string;
        try {
          await oneShot.start();
          prompt = await new Promise<string>((resolve, reject) => {
            let settled = false;
            const finish = (fn: () => void) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              off();
              fn();
            };
            let off = () => {};
            const settle = (err: Error) => finish(() => reject(err));
            const timer = setTimeout(() => {
              log.rpc.error('Persona generation: pi RPC produced no assistant turn in 120s — aborting (upstream/provider issue likely).');
              settle(new Error('Persona generation timed out'));
            }, 120_000);
            off = oneShot.onEvent((event: any) => {
              if (event.type !== 'message_end' || event.message?.role !== 'assistant') return;
              if (event.message.stopReason === 'error' || event.message.errorMessage) {
                settle(new Error(cleanProviderError(event.message.errorMessage || 'Model returned an error')));
                return;
              }
              const content = (event.message.content || [])
                .filter((part: any) => part.type === 'text')
                .map((part: any) => part.text)
                .join('');
              if (content) finish(() => resolve(content));
            });
            oneShot.prompt(`Turn the notes below into a persona system prompt for an AI coding agent: a clear, self-contained, imperative description of the agent's role, tone and behavior. Output ONLY the persona prompt text — no commentary, no markdown fences.

Notes:
${text.trim()}`).catch((err) => settle(err as Error));
          });
        } finally {
          try { await oneShot.stop(); } catch { /* already dead */ }
        }
        const trimmed = prompt.trim();
        if (!trimmed) throw new Error('Empty response from model');
        sendJSON(c.res, { success: true, data: { prompt: trimmed } });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to generate persona prompt: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  // ── Skills (per-user packages + prompt templates) ──
  const sendSkill = (res: any, result: SkillResult, status = 200) => {
    if ('error' in result) sendJSON(res, { success: false, error: result.error }, result.status);
    else sendJSON(res, { success: true, data: result.data }, status);
  };

  route({
    method: 'GET', path: API.skills.root, template: `${API_PREFIX}/skills`,
    role: 'chat', tag: 'Skills', summary: 'List the caller skills (name, description, shared, template)',
    handler: async (c) => sendJSON(c.res, { success: true, data: listSkills(c.user) }),
  });

  route({
    method: 'POST', path: API.skills.root, template: `${API_PREFIX}/skills`,
    role: 'control', tag: 'Skills', status: 201,
    summary: 'Create a skill directory with a SKILL.md (body: name, description)',
    handler: async (c) => {
      const body = await readBody(c.req).catch((err) => err);
      if (body instanceof Error) { sendJSON(c.res, { success: false, error: body.message }, (body as any).statusCode || 400); return; }
      sendSkill(c.res, createSkill(c.user, body.name, body.description), 201);
    },
  });

  route({
    method: 'POST', path: API.skills.importZip, template: `${API_PREFIX}/skills/import`,
    role: 'control', tag: 'Skills', status: 201,
    summary: 'Import a skill package from a base64 zip into skills/<name> (body: name, description?, zip)',
    handler: async (c) => {
      const body = await readBody(c.req).catch((err) => err);
      if (body instanceof Error) { sendJSON(c.res, { success: false, error: body.message }, (body as any).statusCode || 400); return; }
      sendSkill(c.res, importSkillZip(c.user, body.name, body.description, body.zip), 201);
    },
  });

  route({
    method: 'DELETE', path: RE.skillsItem, template: `${API_PREFIX}/skills/{name}`,
    role: 'control', tag: 'Skills', summary: 'Delete a skill (a shared skill is only unlinked from this env)',
    handler: async (c, m) => sendSkill(c.res, deleteSkill(c.user, m![1])),
  });

  route({
    method: 'GET', path: RE.skillsTree, template: `${API_PREFIX}/skills/{name}/tree`,
    role: 'chat', tag: 'Skills', summary: 'List the files and folders of one skill',
    handler: async (c, m) => sendSkill(c.res, skillTree(c.user, m![1])),
  });

  route({
    method: 'GET', path: RE.skillsFile, template: `${API_PREFIX}/skills/{name}/file`,
    role: 'chat', tag: 'Skills', summary: 'Read one skill file (query: path)',
    handler: async (c, m) => sendSkill(c.res, readSkillFile(c.user, m![1], c.url.searchParams.get('path') ?? '')),
  });

  route({
    method: 'PUT', path: RE.skillsFile, template: `${API_PREFIX}/skills/{name}/file`,
    role: 'control', tag: 'Skills', summary: 'Create or replace a skill file (body: path, content)',
    handler: async (c, m) => {
      const body = await readBody(c.req).catch((err) => err);
      if (body instanceof Error) { sendJSON(c.res, { success: false, error: body.message }, (body as any).statusCode || 400); return; }
      sendSkill(c.res, writeSkillFile(c.user, m![1], body.path, body.content));
    },
  });

  route({
    method: 'DELETE', path: RE.skillsFile, template: `${API_PREFIX}/skills/{name}/file`,
    role: 'control', tag: 'Skills', summary: 'Delete a skill file or folder (query: path)',
    handler: async (c, m) => sendSkill(c.res, deleteSkillFile(c.user, m![1], c.url.searchParams.get('path') ?? '')),
  });

  route({
    method: 'POST', path: RE.skillsDir, template: `${API_PREFIX}/skills/{name}/dir`,
    role: 'control', tag: 'Skills', summary: 'Create a folder inside a skill (body: path)',
    handler: async (c, m) => {
      const body = await readBody(c.req).catch((err) => err);
      if (body instanceof Error) { sendJSON(c.res, { success: false, error: body.message }, (body as any).statusCode || 400); return; }
      sendSkill(c.res, createSkillDir(c.user, m![1], body.path));
    },
  });

  route({
    method: 'GET', path: RE.skillsTemplate, template: `${API_PREFIX}/skills/{name}/template`,
    role: 'chat', tag: 'Skills', summary: 'Read the skill prompt template (prompts/<name>.md)',
    handler: async (c, m) => sendSkill(c.res, readSkillTemplate(c.user, m![1])),
  });

  route({
    method: 'PUT', path: RE.skillsTemplate, template: `${API_PREFIX}/skills/{name}/template`,
    role: 'control', tag: 'Skills', summary: 'Replace the skill prompt template (body: content; empty removes it)',
    handler: async (c, m) => {
      const body = await readBody(c.req).catch((err) => err);
      if (body instanceof Error) { sendJSON(c.res, { success: false, error: body.message }, (body as any).statusCode || 400); return; }
      const name = m![1];
      if (typeof body.content === 'string' && !body.content.trim()) sendSkill(c.res, deleteSkillTemplate(c.user, name));
      else sendSkill(c.res, writeSkillTemplate(c.user, name, body.content));
    },
  });

  route({
    method: 'DELETE', path: RE.skillsTemplate, template: `${API_PREFIX}/skills/{name}/template`,
    role: 'control', tag: 'Skills', summary: 'Delete the skill prompt template',
    handler: async (c, m) => sendSkill(c.res, deleteSkillTemplate(c.user, m![1])),
  });

  // ── User settings ──

  // Model catalog: (re)load the models pi reports as available (Models
  // settings page 'Update' button). Uses a running pi process when there is
  // one; otherwise spawns a short-lived ephemeral pi (—no-session: no stray
  // session file) just to ask the catalog.
  route({
    method: 'POST', path: API.modelsCatalog, template: `${API_PREFIX}/models/available`,
    role: 'chat', tag: 'Settings', summary: 'Reload available models from pi, limited to the AUTERE_PROVIDER list (body: nothing)',
    handler: async (c) => {
      // Full pi catalog (unscoped) — the table's enabled checkboxes are the
      // single source of truth for the enabledModels list. The detail fields
      // let the model edit dialog show pi's current values as placeholders.
      const toEntries = (models: any[]) => filterAllowedProviders(models.map((m: any) => ({
        provider: m.provider, id: m.id, name: m.name || m.id, thinkingLevel: m.thinkingLevel,
        contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: m.reasoning,
        costInput: m.cost?.input, costOutput: m.cost?.output,
      })));
      const running = pm.runningForUser(c.user);
      if (running) {
        try {
          const models = await running.rpc.getAvailableModels();
          running.state.availableModels = toEntries(models);
          sendJSON(c.res, { success: true, data: running.state.availableModels });
        } catch (err) {
          log.http.error('Model catalog refresh (running session) failed:', err);
          sendJSON(c.res, { success: false, error: `Failed to load models from pi: ${err instanceof Error ? err.message : err}` }, 500);
        }
        return;
      }
      const probe = new MonitorRpcClient({ args: ['--no-session'], agentDir: ensurePiEnv(c.user), cwd: process.cwd() });
      try {
        await probe.start();
        const models = await probe.getAvailableModels();
        sendJSON(c.res, { success: true, data: toEntries(models ?? []) });
      } catch (err) {
        log.http.error('Model catalog refresh (probe) failed:', err);
        sendJSON(c.res, { success: false, error: `Failed to load models from pi: ${err instanceof Error ? err.message : err}` }, 500);
      } finally {
        await probe.stop().catch(() => {});
      }
    },
  });

  route({
    method: 'GET', path: API.settings.schema, template: `${API_PREFIX}/settings/schema`,
    role: 'chat', tag: 'Settings', summary: 'Settings schema (sections, fields, option values)',
    handler: async (c) => {
      // Image-model options: 9router discovery (pi-images keys image
      // generation off these); fall back to the viewed session's chat model
      // when 9router has none / isn't reachable.
      const imageModelOptions: { value: string; label: string }[] = [];
      let sessionModel: { id?: string; name?: string } | undefined;
      if (isPiImagesInstalled()) {
        try {
          sessionModel = (await resolveTarget(c, targetParam(c)))?.state.sessionState.model;
        } catch { /* no live session — fallback uses nothing */ }
        const { getRouterConfig, fetchImageModels, fallbackImageModelOption } = await import('./image-models.js');
        try {
          const config = getRouterConfig(c.user);
          imageModelOptions.push(...(await fetchImageModels(config)).map((m) => ({ value: m.id, label: m.label })));
        } catch (err: any) {
          log.http.error('9router image-model discovery failed:', err?.message || err);
        }
        if (imageModelOptions.length === 0) {
          imageModelOptions.push(...fallbackImageModelOption(sessionModel).map((m) => ({ value: m.id, label: m.label })));
        }
        // A hand-typed model (9router flags new image models late or never)
        // still needs its row in the per-model size list.
        const configuredImageModel = getUserSetting(c.user, 'imageModel', '');
        if (configuredImageModel && !imageModelOptions.some((o) => o.value === configuredImageModel)) {
          imageModelOptions.unshift({ value: configuredImageModel, label: `${configuredImageModel} (configured)` });
        }
      }
      const schema = await getUserSettingsSchema(c.user, imageModelOptions);
      sendJSON(c.res, { success: true, data: schema });
    },
  });

  route({
    method: 'GET', path: API.settings.root, template: `${API_PREFIX}/settings`,
    role: 'chat', tag: 'Settings', summary: 'Read the caller settings',
    handler: async (c) => {
      // defaultProvider is deployment state (AUTERE_PROVIDER[0]), not a user
      // setting — a top-level field so it never round-trips through a save.
      sendJSON(c.res, {
        success: true,
        data: getAllUserSettings(c.user),
        defaultProvider: getDefaultProvider(),
        allowedProviders: getAllowedProviders(),
      });
    },
  });

  // Composed summary prompts for the Settings card preview: pi's default base
  // prompts plus the user's stored extension text, per compaction variant.
  route({
    method: 'GET', path: API.settings.summaryPrompt, template: `${API_PREFIX}/settings/summary-prompt`,
    role: 'chat', tag: 'Settings', summary: 'Final compaction summary prompts (pi default + stored Additional focus text)',
    handler: async (c) => {
      const composition = await getSummaryPromptComposition(c.user);
      sendJSON(c.res, {
        success: true,
        data: {
          extra: getSummaryPromptExtra(c.user),
          guardTokens: getSummaryPromptGuardTokens(c.user),
          fresh: composition?.fresh ?? null,
          update: composition?.update ?? null,
        },
      });
    },
  });

  // ── MCP servers (pi mcp.json in the user's pi env) ──

  route({
    method: 'GET', path: API.settings.mcp, template: `${API_PREFIX}/settings/mcp`,
    role: 'chat', tag: 'Settings', summary: 'List configured MCP servers',
    handler: (c) => {
      const servers = getMcpServers(c.user);
      for (const cfg of Object.values(servers)) {
        delete (cfg as any).env;
        delete (cfg as any).headers;
        delete (cfg as any).oauth;   // never echo credential config
      }
      sendJSON(c.res, { success: true, data: servers });
    },
  });

  route({
    method: 'PUT', path: RE.mcpServer, template: `${API_PREFIX}/settings/mcp/:name`,
    role: 'control', tag: 'Settings', summary: 'Create or replace an MCP server (body: server config) — admin only when pi runs on the host',
    handler: async (c, match) => {
      const name = match?.[1] as string;
      // An MCP stdio server is a command pi executes. Inside the sandbox that
      // is the same power the agent already has; on the host it is a shell as
      // the server user, so it stays an admin capability there.
      if (getUserRole(c.user) !== 'admin') {
        const image = resolveSandboxImage(c.user, getUserSetting(c.user, 'piSandboxImage', ''), process.env.AUTERE_SANDBOX_IMAGE);
        if (!image) {
          sendJSON(c.res, { success: false, error: 'MCP servers can run commands on this host — configuring them requires the admin role while the sandbox is off' }, 403);
          return;
        }
      }
      const server = await readBody(c.req);
      try {
        setMcpServer(c.user, name, server);
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: err instanceof Error ? err.message : String(err) }, 400);
      }
    },
  });

  route({
    method: 'DELETE', path: RE.mcpServer, template: `${API_PREFIX}/settings/mcp/:name`,
    role: 'control', tag: 'Settings', summary: 'Remove an MCP server',
    handler: (c, match) => {
      const name = match?.[1] as string;
      if (deleteMcpServer(c.user, name)) sendJSON(c.res, { success: true });
      else sendJSON(c.res, { success: false, error: `No MCP server named "${name}"` }, 404);
    },
  });

  route({
    method: 'PUT', path: API.settings.root, template: `${API_PREFIX}/settings`,
    role: 'control', tag: 'Settings', summary: 'Replace the caller settings (body: settings object); responds { deferred } when a session restart is queued behind an active turn',
    handler: async (c) => {
      try {
        const settings = await readBody(c.req);
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
          sendJSON(c.res, { success: false, error: 'Settings must be an object' }, 400);
          return;
        }
        const prev = getAllUserSettings(c.user);
        // Custom models / per-model overrides are written into pi's models.json;
        // validate before saving so the save never stores something pi rejects.
        const modelDefs = sanitizeModelDefs(settings.customModels, settings.modelOverrides, getAllowedProviders());
        if (modelDefs.errors.length > 0) {
          sendJSON(c.res, { success: false, error: modelDefs.errors[0] }, 400);
          return;
        }
        // Bundled extras (local: entries) are linked/unlinked per env — an
        // admin-only capability (pi-ext-extra is server-owned content).
        const hasLocal = Array.isArray(settings.packages) && (settings.packages as unknown[]).some(startsWithLocal);
        const hadLocal = Array.isArray(prev.packages) && prev.packages.some(startsWithLocal);
        if ((hasLocal || hadLocal) && getUserRole(c.user) !== 'admin') {
          sendJSON(c.res, { success: false, error: 'Bundled extensions can only be changed by an admin' }, 403);
          return;
        }
        // Changing the sandbox image is only useful if it can actually
        // run pi — validate before saving (docker may pull, so this can
        // take a while the first time). The image IS the isolation
        // boundary (and validation runs it for real), so it is admin-only.
        if (settings.piSandboxImage !== undefined && String(settings.piSandboxImage).trim() !== prev.piSandboxImage) {
          const image = String(settings.piSandboxImage).trim();
          if (getUserRole(c.user) !== 'admin') {
            sendJSON(c.res, { success: false, error: 'Changing or disabling the sandbox is admin-only' }, 403);
            return;
          }
          if (image && !/^(off|none|disabled)$/i.test(image)) {
            const err = await validateSandboxImage(image);
            if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
          }
        }
        const repos = settings.gitRepos;
        if (repos !== undefined && !Array.isArray(repos)) {
          sendJSON(c.res, { success: false, error: 'gitRepos must be an array' }, 400);
          return;
        }
        const repoValues = Array.isArray(repos) ? repos : [];
        const invalidRepos = repoValues.some((value: unknown) => {
          if (typeof value !== 'string') return true;
          if (!value.trim()) return false;
          const path = value.startsWith('/') ? value : join(homedir(), value);
          return 'error' in resolveInRoots(c.user, path);
        });
        if (invalidRepos) {
          sendJSON(c.res, { success: false, error: 'Every repository must be inside your file roots' }, 400);
          return;
        }
        saveUserSettings(c.user, settings);
        // Extension config may have changed — re-enrich on the next tick.
        invalidateExtensionEnrichment();
        // Session-tab count is a UI preference; reserve-% and janitor sweep
        // policy apply live, and notification toggles are read by the backend
        // when needed. Skip restarting pi for these settings.
        const onlyLiveApplyKeys = Object.keys(settings).every(
          (k) => k === 'sessionTabLimit' || k.startsWith('autoDelete') || k === 'imageSizes' || k === 'reserveTokensPercent' || k === 'reserveTokensPercentByModel' || k === 'summaryPromptExtra' || k === 'summaryPromptGuardTokens' || k.startsWith('janitor') || k.startsWith('notify') || isDeepStrictEqual(prev[k], (settings as any)[k])
        );
        if (onlyLiveApplyKeys) {
          sendJSON(c.res, { success: true });
          return;
        }
        // Other settings need a pi process restart to take effect — never
        // kill an active turn: streaming processes get a deferred restart
        // applied at their own turn end, idle ones restart immediately.
        let deferred = false;
        for (const s of pm.allSessions()) {
          if (s.user !== c.user || !s.restartable) continue;
          if (s.state.sessionState.isStreaming || s.state.sessionState.compacting) { deferred = true; continue; }
          const f = s.routedSessionFile();
          try { await pm.terminate(c.user, f); await pm.getOrCreate(c.user, f); } catch (err) {
            log.http.error(`Settings restart failed for a session process: ${err}`);
          }
        }
        if (deferred) pm.queueRestart(c.user);
        sendJSON(c.res, { success: true, deferred });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to save settings: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  // ── Notifications (Web Push) ──
  route({
    method: 'GET', path: API.notifications.vapidPublicKey, template: `${API_PREFIX}/notifications/vapid-public-key`,
    role: 'chat', tag: 'Notifications', summary: 'VAPID public key the settings page subscribes this browser with',
    handler: (c) => sendJSON(c.res, { success: true, data: { publicKey: vapidPublicKey() } }),
  });

  route({
    method: 'POST', path: API.notifications.subscribe, template: `${API_PREFIX}/notifications/subscribe`,
    role: 'chat', tag: 'Notifications', summary: 'Register a browser push subscription (body: PushSubscription JSON)',
    handler: async (c) => {
      const sub = await readBody(c.req);
      const err = await validateSubscriptionResolved(sub);
      if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
      const subscriptions = saveSubscription(c.user, sub);
      sendJSON(c.res, { success: true, data: { subscriptions } });
    },
  });

  route({
    method: 'DELETE', path: API.notifications.subscribe, template: `${API_PREFIX}/notifications/subscribe`,
    role: 'chat', tag: 'Notifications', summary: 'Remove a push subscription (body: { endpoint })',
    handler: async (c) => {
      const body = await readBody(c.req);
      const removed = deleteSubscription(c.user, String(body.endpoint ?? ''));
      sendJSON(c.res, { success: true, data: { removed } });
    },
  });

  route({
    method: 'POST', path: API.notifications.send, template: `${API_PREFIX}/notifications/send`,
    role: 'chat', tag: 'Notifications', summary: 'Send an explicit notification to the subscribed devices of the calling user (body: sessionId, content up to 256 characters)',
    handler: async (c) => {
      const body = await readBody(c.req);
      const invalid = validateNotificationContent(body.content);
      if (invalid) { sendJSON(c.res, { success: false, error: invalid }, 400); return; }
      const sessionId = String(body.sessionId ?? '').trim();
      if (!sessionId) { sendJSON(c.res, { success: false, error: 'sessionId is required' }, 400); return; }
      const sess = pm.findSession(c.user, sessionId, c.viewed);
      if (!sess) { sendJSON(c.res, { success: false, error: `Session "${sessionId}" not found` }, 404); return; }
      const subject = sess.sessionName || sess.id;
      const result = await sendNotification(c.user, 'explicit', {
        title: subject,
        body: String(body.content).trim(),
        path: `session/${sess.id}`,
      });
      sendJSON(c.res, { success: true, data: { delivered: result.sent > 0, subject, ...result } });
    },
  });

  // ── Issues (agent-created; Issues view) ──
  route({
    method: 'GET', path: API.issues.list, template: `${API_PREFIX}/issues`,
    role: 'chat', tag: 'Issues', summary: 'List issues, most recently updated first',
    handler: (c) => sendJSON(c.res, { success: true, data: listIssues(c.user) }),
  });

  route({
    method: 'POST', path: API.issues.list, template: `${API_PREFIX}/issues`,
    role: 'chat', tag: 'Issues', summary: 'Create or update an issue by identifier (body: id, severity info|warning|error|critical, content markdown, optional sessionId for the notification target)',
    handler: async (c) => {
      const body = await readBody(c.req);
      const invalid = validateIssueInput(body);
      if (invalid) { sendJSON(c.res, { success: false, error: invalid }, 400); return; }
      try {
        const { issue, created, changed } = upsertIssue(c.user, {
          id: String(body.id).trim(),
          severity: body.severity as IssueSeverity | undefined,
          content: body.content,
        });
        if (changed) {
          broadcastToUser(c.user, { type: 'issues' });
          // Opens the issues view of the reporting session when it is known.
          const sid = typeof body.sessionId === 'string' ? body.sessionId : '';
          const sess = sid ? pm.findSession(c.user, sid, c.viewed) : undefined;
          void sendNotification(c.user, 'issue', {
            title: `Issue: ${issue.id}`,
            body: `${issue.severity.toUpperCase()} — ${issue.content}`,
            path: sess ? `session/${sess.id}/issues` : null,
          });
        }
        // Extra response fields ride inside `data`: the pi-autere tool (and
        // apiJSON's `data` unwrap) only sees the envelope's data payload.
        sendJSON(c.res, { success: true, data: { ...issue, created, changed } });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to save issue: ${err?.message || err}` }, 500);
      }
    },
  });

  route({
    method: 'PUT', path: RE.issuesItem, template: `${API_PREFIX}/issues/{id}`,
    role: 'chat', tag: 'Issues', summary: 'Acknowledge or re-open an issue (body: { acknowledged: boolean })',
    handler: async (c, m) => {
      const body = await readBody(c.req);
      if (typeof body.acknowledged !== 'boolean') {
        sendJSON(c.res, { success: false, error: 'acknowledged must be a boolean' }, 400);
        return;
      }
      const id = decodeParam(m![1]);
      const issue = id ? acknowledgeIssue(c.user, id, body.acknowledged) : null;
      if (!issue) { sendJSON(c.res, { success: false, error: 'Issue not found' }, 404); return; }
      broadcastToUser(c.user, { type: 'issues' });
      sendJSON(c.res, { success: true, data: issue });
    },
  });

  route({
    method: 'DELETE', path: RE.issuesItem, template: `${API_PREFIX}/issues/{id}`,
    role: 'chat', tag: 'Issues', summary: 'Delete an issue',
    handler: (c, m) => {
      const id = decodeParam(m![1]);
      if (!id || !deleteIssue(c.user, id)) { sendJSON(c.res, { success: false, error: 'Issue not found' }, 404); return; }
      broadcastToUser(c.user, { type: 'issues' });
      sendJSON(c.res, { success: true });
    },
  });

  // ── Scripted tools (global library, admin-managed) ──
  // Every client sees the list change, not just the editor's user.
  const broadcastTools = () => { for (const u of hubUsers()) broadcastToUser(u, { type: 'tools' }); };

  route({
    method: 'GET', path: API.tools.list, template: `${API_PREFIX}/tools`,
    role: 'chat', tag: 'Tools', summary: 'List scripted tools with their source, resolved parameters and enabled state',
    handler: (c) => sendJSON(c.res, { success: true, data: listTools() }),
  });

  route({
    method: 'POST', path: API.tools.list, template: `${API_PREFIX}/tools`,
    role: 'admin', tag: 'Tools', summary: 'Create a scripted tool (body: name, description, script defining toolCall(), enabled, timeoutMs up to 300000)', status: 201,
    handler: async (c) => {
      const body = await readBody(c.req);
      const invalid = validateToolInput(body);
      if (invalid) { sendJSON(c.res, { success: false, error: invalid }, 400); return; }
      if (getTool(String(body.name).trim())) {
        sendJSON(c.res, { success: false, error: `tool "${String(body.name).trim()}" already exists` }, 409);
        return;
      }
      try {
        const { tool } = saveTool(body, c.user);
        broadcastTools();
        sendJSON(c.res, { success: true, data: tool }, 201);
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to save tool: ${err?.message || err}` }, 500);
      }
    },
  });

  route({
    method: 'PUT', path: RE.toolsItem, template: `${API_PREFIX}/tools/{name}`,
    role: 'admin', tag: 'Tools', summary: 'Create or replace the scripted tool named in the path (body: name, description, script, enabled, timeoutMs)',
    handler: async (c, m) => {
      const name = decodeParam(m![1]);
      if (!name) { sendJSON(c.res, { success: false, error: 'invalid tool name' }, 400); return; }
      const body = await readBody(c.req);
      const invalid = validateToolInput({ ...body, name });
      if (invalid) { sendJSON(c.res, { success: false, error: invalid }, 400); return; }
      try {
        const { tool, created } = saveTool({ ...body, name }, c.user);
        broadcastTools();
        sendJSON(c.res, { success: true, data: { ...tool, created } });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to save tool: ${err?.message || err}` }, 500);
      }
    },
  });

  route({
    method: 'DELETE', path: RE.toolsItem, template: `${API_PREFIX}/tools/{name}`,
    role: 'admin', tag: 'Tools', summary: 'Delete a scripted tool',
    handler: (c, m) => {
      const name = decodeParam(m![1]);
      if (!name || !deleteTool(name)) { sendJSON(c.res, { success: false, error: 'Tool not found' }, 404); return; }
      broadcastTools();
      sendJSON(c.res, { success: true });
    },
  });

  route({
    method: 'POST', path: RE.toolsRun, template: `${API_PREFIX}/tools/{name}/run`,
    role: 'chat', tag: 'Tools', summary: 'Run an enabled scripted tool in a jailed process (body: { args: { <toolCall parameter>: value } })',
    handler: async (c, m) => {
      const name = decodeParam(m![1]);
      const tool = name ? getTool(name) : undefined;
      if (!tool) { sendJSON(c.res, { success: false, error: 'Tool not found' }, 404); return; }
      if (!tool.enabled) { sendJSON(c.res, { success: false, error: `tool "${tool.name}" is disabled` }, 409); return; }
      const body = await readBody(c.req);
      const args = body?.args ?? {};
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        sendJSON(c.res, { success: false, error: 'args must be an object of the tool\'s parameters' }, 400);
        return;
      }
      const invalid = validateToolArgs(tool, args);
      if (invalid) { sendJSON(c.res, { success: false, error: invalid }, 400); return; }
      try {
        const run = await runScriptedTool(tool, args);
        sendJSON(c.res, { success: true, data: run });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: err instanceof ToolRunError ? err.message : `Tool run failed: ${err?.message || err}` }, 500);
      }
    },
  });

  // ── Scheduled tasks ──
  route({
    method: 'GET', path: API.scheduler.tasks, template: `${API_PREFIX}/scheduler/tasks`,
    role: 'chat', tag: 'Scheduler', summary: 'List tasks and recent runs (50 newest plus each task\'s latest)',
    handler: async (c) => {
      const admin = canRunTaskScripts(getUserRole(c.user));
      const tasks = listTasks(c.user).map((task) => {
        if (admin) return task;
        const { seedScript: _seedScript, resultScript: _resultScript, ...safeTask } = task;
        return safeTask;
      });
      // A global tail hides slow tasks when one task runs often, so keep
      // each task's latest run even when it falls outside the window.
      const runs = listRecentRuns(c.user, 50);
      sendJSON(c.res, { success: true, data: { tasks, runs } });
    },
  });

  route({
    method: 'POST', path: API.scheduler.tasks, template: `${API_PREFIX}/scheduler/tasks`,
    role: 'control', tag: 'Scheduler', summary: 'Create a scheduled task', status: 201,
    handler: async (c) => {
      try {
        const input = await readBody(c.req);
        const err = validateTaskInput(input);
        if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
        if (!canRunTaskScripts(getUserRole(c.user)) && (input.seedScript || input.resultScript)) {
          sendJSON(c.res, { success: false, error: 'Task scripts require admin role' }, 403);
          return;
        }
        let allowedSessions: string[] | undefined;
        if (input.allowedSessions !== undefined) {
          const check = resolveAllowedSessions(c, input);
          if (check.error) { sendJSON(c.res, { success: false, error: check.error }, 400); return; }
          allowedSessions = check.ids?.length ? check.ids : undefined;
        }
        const now = Date.now();
        // Inherit the creating session's environment: when the caller (the
        // agent's schedule_task tool) passes its own session id, resolve
        // cwd/workdirs from backend state — client-supplied paths are never
        // trusted. Unresolvable/omitted = spawn like any new session.
        //
        // Spawn state (host paths) is the authoritative source, NOT the
        // listed session: its cwd is a session-header round trip through
        // the sandbox path translation — fresh sessions have none yet, and
        // workdirs nested under an allowed root fail its basename lookup
        // (such sessions can drop out of the listing entirely).
        let cwd: string | undefined;
        let workdirs: string[] | undefined;
        let originSessionId: string | undefined;
        if (typeof input.session === 'string' && input.session.trim()) {
          const sent = input.session.trim();
          const origin = pm.findSession(c.user, sent, new Set());
          const file = origin?.sessionFile ?? findSessionFileBySessionId(c.user, sent);
          if (file) {
            originSessionId = origin?.id ?? sent;
            const live = pm.get(c.user, file);
            const saved = live ? undefined : spawnOpts(c.user, file);
            const wds = live ? live.rpc.getWorkdirs() : (saved?.workdirs ?? origin?.workdirs ?? []);
            cwd = (live ? live.rpc.getCwd() : saved?.cwd) ?? origin?.cwd ?? undefined;
            // workdirs entry [0] doubles as the session cwd (same rule the
            // New-Session spawn uses) — covers fresh sessions with no cwd yet.
            if (!cwd && wds.length) cwd = wds[0];
            workdirs = wds.length ? [...wds] : undefined;
          }
        }
        // Explicit workdirs win over session inheritance; entry [0] doubles
        // as the cwd (same rule the New-Session spawn uses). Validated like
        // the sessions API — admin-only, inside the caller's allowed roots.
        if (Array.isArray(input.workdirs) && input.workdirs.length) {
          const check = validateWorkdirs(c.user, input.workdirs);
          if (check.error) { sendJSON(c.res, { success: false, error: check.error }, check.status || 400); return; }
          if (check.list?.length) { workdirs = check.list; cwd = check.list[0]; }
        }
        const task: ScheduledTask = {
          id: randomUUID(),
          originSessionId,
          name: input.name.trim(),
          schedule: input.schedule.trim(),
          prompt: input.prompt,
          model: typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined,
          allowedSessions,
          seedScript: canRunTaskScripts(getUserRole(c.user)) && typeof input.seedScript === 'string' && input.seedScript.trim() ? input.seedScript : undefined,
          resultScript: canRunTaskScripts(getUserRole(c.user)) && typeof input.resultScript === 'string' && input.resultScript.trim() ? input.resultScript : undefined,
          enabled: input.enabled !== false,
          saveSession: input.saveSession === true,
          once: input.once === true,
          reuseSession: input.reuseSession === true,
          clearSession: input.clearSession === true,
          saveLastSession: input.saveLastSession === true,
          cwd,
          workdirs,
          createdAt: now,
          updatedAt: now,
        };
        saveTask(c.user, task);
        if (canRunTaskScripts(getUserRole(c.user))) {
          sendJSON(c.res, { success: true, data: task }, 201);
        } else {
          const { seedScript: _seedScript, resultScript: _resultScript, ...safeTask } = task;
          sendJSON(c.res, { success: true, data: safeTask }, 201);
        }
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to create task: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'PUT', path: RE.schedulerTask, template: `${API_PREFIX}/scheduler/tasks/{id}`,
    role: 'control', tag: 'Scheduler', summary: 'Replace a scheduled task',
    handler: async (c, m) => {
      try {
        const existing = getTask(c.user, m![1]);
        if (!existing) { sendJSON(c.res, { success: false, error: 'Task not found' }, 404); return; }
        const input = await readBody(c.req);
        // Agents manage only the tasks their own session created (or their
        // own run); the user (dashboard, CLI) may edit any task.
        const actor = toolActor(c, input.fromSession);
        if (!ownsTask(c, existing, actor)) {
          sendJSON(c.res, { success: false, error: `Task "${existing.name}" was not created by this session - the user can change it in Scheduled Tasks.` }, 403);
          return;
        }
        const err = validateTaskInput(input);
        if (err) { sendJSON(c.res, { success: false, error: err }, 400); return; }
        if (!canRunTaskScripts(getUserRole(c.user)) && (input.seedScript || input.resultScript)) {
          sendJSON(c.res, { success: false, error: 'Task scripts require admin role' }, 403);
          return;
        }
        const updated: ScheduledTask = {
          ...existing,
          name: input.name.trim(),
          schedule: input.schedule.trim(),
          prompt: input.prompt,
          model: typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined,
          seedScript: canRunTaskScripts(getUserRole(c.user))
            ? (typeof input.seedScript === 'string' && input.seedScript.trim() ? input.seedScript : undefined)
            : existing.seedScript,
          resultScript: canRunTaskScripts(getUserRole(c.user))
            ? (typeof input.resultScript === 'string' && input.resultScript.trim() ? input.resultScript : undefined)
            : existing.resultScript,
          enabled: input.enabled !== false,
          // Omitted in the body = keep the stored setting (partial update
          // from callers such as the agent's set_task_enabled round-trip).
          saveSession: input.saveSession === undefined ? existing.saveSession : input.saveSession === true,
          once: input.once === undefined ? existing.once : input.once === true,
          reuseSession: input.reuseSession === undefined ? existing.reuseSession : input.reuseSession === true,
          clearSession: input.clearSession === undefined ? existing.clearSession : input.clearSession === true,
          saveLastSession: input.saveLastSession === undefined ? existing.saveLastSession : input.saveLastSession === true,
          updatedAt: Date.now(),
        };
        // Allowed sessions: validate only when the client changes the list —
        // the agent's PUT round-trip spreads the stored task back verbatim,
        // and a target deleted since then must not break unrelated updates.
        if (Array.isArray(input.allowedSessions)) {
          const ids = [...new Set<string>(input.allowedSessions
            .map((id: unknown) => typeof id === 'string' ? id.trim() : '')
            .filter((id: string) => id.length > 0))];
          if (JSON.stringify(ids) !== JSON.stringify(existing.allowedSessions ?? [])) {
            const check = resolveAllowedSessions(c, input);
            if (check.error) { sendJSON(c.res, { success: false, error: check.error }, 400); return; }
            updated.allowedSessions = check.ids?.length ? check.ids : undefined;
          }
        }
        // Explicit workdirs: only reapplied when the client actually sends
        // them — the agent's PUT round-trip spreads the stored task back
        // verbatim, and unchanged workdirs must not re-trigger validation.
        if (Array.isArray(input.workdirs)) {
          if (input.workdirs.length === 0) {
            updated.workdirs = undefined;
          } else if (JSON.stringify(input.workdirs) !== JSON.stringify(existing.workdirs ?? [])) {
            const check = validateWorkdirs(c.user, input.workdirs);
            if (check.error) { sendJSON(c.res, { success: false, error: check.error }, check.status || 400); return; }
            if (check.list?.length) {
              updated.workdirs = check.list;
              updated.cwd = check.list[0];
            }
          }
        }
        saveTask(c.user, updated);
        if (canRunTaskScripts(getUserRole(c.user))) {
          sendJSON(c.res, { success: true, data: updated });
        } else {
          const { seedScript: _seedScript, resultScript: _resultScript, ...safeTask } = updated;
          sendJSON(c.res, { success: true, data: safeTask });
        }
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to update task: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'DELETE', path: RE.schedulerTask, template: `${API_PREFIX}/scheduler/tasks/{id}`,
    role: 'control', tag: 'Scheduler', summary: 'Delete a scheduled task',
    handler: async (c, m) => {
      try {
        const actor = toolActor(c, c.url.searchParams.get('fromSession'));
        const existing = actor ? getTask(c.user, m![1]) : undefined;
        if (actor && existing && !ownsTask(c, existing, actor)) {
          sendJSON(c.res, { success: false, error: `Task "${existing.name}" was not created by this session - the user can delete it in Scheduled Tasks.` }, 403);
          return;
        }
        const deleted = deleteTask(c.user, m![1]);
        if (!deleted) { sendJSON(c.res, { success: false, error: 'Task not found' }, 404); return; }
        sendJSON(c.res, { success: true });
      } catch (err: any) {
        sendJSON(c.res, { success: false, error: `Failed to delete task: ${err.statusCode ? err.message : err}` }, err.statusCode || 500);
      }
    },
  });

  route({
    method: 'DELETE', path: API.scheduler.purgeOneOff, template: `${API_PREFIX}/scheduler/one-off-tasks`,
    role: 'control', tag: 'Scheduler', summary: 'Delete all one-off tasks created more than 24h ago (skips running ones; returns the count)',
    handler: async (c) => {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      let deleted = 0;
      for (const t of listTasks(c.user)) {
        if (!t.once || t.createdAt > cutoff) continue;
        if (scheduler?.isRunning(c.user, t.id)) continue;
        if (deleteTask(c.user, t.id)) deleted++;
      }
      sendJSON(c.res, { success: true, data: { deleted } });
    },
  });

  route({
    method: 'POST', path: RE.schedulerTaskRun, template: `${API_PREFIX}/scheduler/tasks/{id}/run`,
    role: 'control', tag: 'Scheduler', summary: 'Trigger a task run now (202; 409 when already running)',
    handler: async (c, m) => {
      if (!scheduler) { sendJSON(c.res, { success: false, error: 'Scheduler not available' }, 503); return; }
      try {
        const runId = await scheduler.runNow(c.user, m![1]);
        sendJSON(c.res, { success: true, data: { runId } }, 202);
      } catch (err: any) {
        const alreadyRunning = /already running/.test(err?.message || '');
        const oneOffDone = /already run/.test(err?.message || '');
        sendJSON(c.res, { success: false, error: `Failed to run task: ${err}` }, alreadyRunning || oneOffDone ? 409 : 404);
      }
    },
  });

  route({
    method: 'GET', path: API.scheduler.runs, template: `${API_PREFIX}/scheduler/runs`,
    role: 'chat', tag: 'Scheduler', summary: 'List task runs (query: taskId?, limit? ≤ 200 default 50)',
    handler: async (c) => {
      const taskId = c.url.searchParams.get('taskId') || undefined;
      const limit = Math.min(parseInt(c.url.searchParams.get('limit') || '50', 10) || 50, 200);
      sendJSON(c.res, { success: true, data: listRuns(c.user, taskId, limit) });
    },
  });

  route({
    method: 'GET', path: RE.schedulerRunLog, template: `${API_PREFIX}/scheduler/runs/{taskId}/{runId}`,
    role: 'chat', tag: 'Scheduler', summary: 'Log of one task run',
    handler: async (c, m) => {
      const entry = readRunLog(c.user, m![1], m![2]);
      if (!entry) { sendJSON(c.res, { success: false, error: 'Run log not found' }, 404); return; }
      sendJSON(c.res, { success: true, data: entry });
    },
  });

  // ── Serve images extracted from stream history (auth-scoped to the
  // requesting user's own pi env; name is a server-generated hash). ──
  route({
    method: 'GET', path: RE.image, template: `${API_PREFIX}/images/{name}`,
    role: 'chat', tag: 'Session', summary: 'An image attachment from stream history (name: hist-<hash>.<ext>)',
    handler: async (c, m) => {
      const name = m![1];
      if (!/^hist-[a-f0-9]{16}\.[a-z0-9]{2,5}$/.test(name)) {
        sendJSON(c.res, { success: false, error: 'Bad image name' }, 400);
        return;
      }
      let owner = c.user;
      const scope = c.url.searchParams.get('sessionId');
      if (scope) {
        const access = await resolveViewAccess(c, scope, false);
        if (!access) { sendJSON(c.res, { success: false, error: 'Not found' }, 404); return; }
        owner = access.owner;
      }
      const file = join(getPiEnvDir(owner), 'uploads', name);
      if (!existsSync(file)) { sendJSON(c.res, { success: false, error: 'Not found' }, 404); return; }
      const ext = name.split('.').pop() || 'png';
      sendFile(c.res, file, { 'Content-Type': IMAGE_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable' });
    },
  });

  // ── Generated images (pi-images gen-* files in the user's env images dir;
  // auth-scoped like hist- images so raw generated bytes stay per-user). ──
  route({
    method: 'GET', path: RE.genImage, template: `${API_PREFIX}/images/generated/{name}`,
    role: 'chat', tag: 'Session', summary: 'A generated image from the pi-images extension (name: gen-<ts>-<rand>-<n>.<ext>)',
    handler: async (c, m) => {
      const name = m![1];
      if (!/^(gen|edit)-\d+-[a-f0-9]{8}-\d+\.[a-z0-9]{2,5}$/.test(name)) {
        sendJSON(c.res, { success: false, error: 'Bad image name' }, 400);
        return;
      }
      let owner = c.user;
      const scope = c.url.searchParams.get('sessionId');
      if (scope) {
        const access = await resolveViewAccess(c, scope, false);
        if (!access) { sendJSON(c.res, { success: false, error: 'Not found' }, 404); return; }
        owner = access.owner;
      }
      const file = join(getPiEnvDir(owner), 'images', name);
      if (!existsSync(file)) { sendJSON(c.res, { success: false, error: 'Not found' }, 404); return; }
      const ext = name.split('.').pop() || 'png';
      sendFile(c.res, file, { 'Content-Type': IMAGE_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable' });
    },
  });

  // ── Serve files shared via pi-filetools' save_file tool (auth-scoped
  // to the requesting user's own pi env; server-generated hash name). ──
  route({
    method: 'GET', path: RE.file, template: `${API_PREFIX}/files/{name}`,
    role: 'chat', tag: 'Session', summary: 'A file shared by the agent (name: file-<hash>-<orig>, served as attachment)',
    handler: async (c, m) => {
      const name = decodeParam(m![1]);
      if (!name || !/^file-[a-f0-9]{16}-[A-Za-z0-9._-]{1,80}$/.test(name)) {
        sendJSON(c.res, { success: false, error: 'Bad file name' }, 400);
        return;
      }
      let owner = c.user;
      const scope = c.url.searchParams.get('sessionId');
      if (scope) {
        const access = await resolveViewAccess(c, scope, false);
        if (!access) { sendJSON(c.res, { success: false, error: 'Not found' }, 404); return; }
        owner = access.owner;
      }
      const file = join(getPiEnvDir(owner), 'uploads', name);
      if (!existsSync(file)) { sendJSON(c.res, { success: false, error: 'Not found' }, 404); return; }
      const origName = name.slice('file-'.length + 16 + 1);
      // Real mime by extension — <img src> won't render application/octet-stream
      // (saved-file inline images show broken). svg served as image/svg+xml is
      // safe inside <img>: scripts/svg animation can't escape the image box.
      const ext = (origName.split('.').pop() || '').toLowerCase();
      const mime = IMAGE_MIME[ext] ?? STATIC_MIME[ext] ?? 'application/octet-stream';
      sendFile(c.res, file, {
        'Content-Type': mime,
        'Content-Length': String(statSync(file).size),
        'Content-Disposition': `attachment; filename="${origName.replace(/"/g, '')}"`,
        'Cache-Control': 'private, max-age=31536000, immutable',
      });
    },
  });

  // ── Event stream (SSE) ──
  routes.push({
    method: 'GET', path: API.events, template: `${API_PREFIX}/events`,
    role: 'chat', tag: 'Events', summary: 'Live event stream (SSE) for the viewed session',
    handler: async (c) => {
      // Reuse the client's id (query param, header, or cookie) so a PWA
      // reconnect keeps its identity and hub binding.
      const clientId = c.url.searchParams.get('clientId')
        || c.clientId
        || `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      // Set clientId as a cookie so subsequent HTTP requests can identify
      // which SSE connection they belong to. The frontend never sees this.
      c.res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        // Behind reverse proxies: without this nginx buffers the stream, and
        // small stream_delta frames sit in its buffer for seconds (streaming
        // appears frozen until a large event flushes it).
        'X-Accel-Buffering': 'no',
        'Connection': 'keep-alive',
        'Set-Cookie': `autere-client-id=${clientId}; Path=/; SameSite=Lax`,
      });
      // Register with the user's client hub: events for whichever session
      // this client views (bound by bootstrap/activate) are routed here.
      registerClient(c.user, clientId, c.res);

      // SSE carries LIVE events only — no connect-time replays. The client
      // fetches everything it needs once via GET /bootstrap at (re)load
      // time (and on SSE reconnect). Heartbeats keep the stream alive.
    },
  });

  // ── Request dispatch ──

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // CORS: same-host origins plus AUTERE_CORS_ORIGINS (see cors.ts). A
      // wildcard is never combined with credentials, so cross-origin browser
      // clients authenticate with a bearer token, not the login cookie.
      const origin = req.headers.origin;
      const cors = corsAllowOrigin(origin, req.headers.host);
      // AG-UI without a configured allowlist: browser clients (CopilotKit dev
      // servers) may read the run stream when they authenticate with a bearer
      // token; the preflight carries no credentials, so allow it when the
      // caller declares Authorization. agui.ts still rejects cookie auth
      // cross-origin.
      const aguiRequest = (req.url || '').includes(API.agui);
      const aguiPreflight = aguiRequest && req.method === 'OPTIONS'
        && /authorization/i.test(String(req.headers['access-control-request-headers'] || ''));
      const aguiBearer = aguiRequest && /^Bearer\s+/i.test(String(req.headers.authorization || ''));
      if (cors) {
        res.setHeader('Access-Control-Allow-Origin', cors.origin);
        if (cors.vary) res.setHeader('Vary', 'Origin');
        if (cors.credentials) res.setHeader('Access-Control-Allow-Credentials', 'true');
      } else if (origin && (aguiPreflight || aguiBearer)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      // Configurable allow-lists (AUTERE_CORS_METHODS / AUTERE_CORS_HEADERS).
      res.setHeader('Access-Control-Allow-Methods', corsMethods().join(', '));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'same-origin');
      res.setHeader('Access-Control-Allow-Headers', corsHeaders().join(', '));
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

      // ── Base path (reverse-proxy prefix) detection/stripping ──
      let basePath = detectBasePath(req);
      let requestPath = req.url || '/';
      if (!basePath) basePath = detectBasePathFromURL(requestPath);
      if (basePath && requestPath.startsWith(basePath)) {
        requestPath = requestPath.slice(basePath.length) || '/';
        req.url = requestPath;
      }
      const url = new URL(requestPath, `http://localhost:${PORT}`);

      // ── Static files (no auth required) ──
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
        res.end(getDashboardHTML(basePath));
        return;
      }
      if (!url.pathname.startsWith(`${API_PREFIX}/`) && !url.pathname.includes('..')) {
        let staticPath = join(__dirname, '..', '..', 'dist', url.pathname);
        if (!existsSync(staticPath)) staticPath = join(__dirname, '..', '..', 'public', url.pathname);
        if (existsSync(staticPath)) {
          const ext = staticPath.split('.').pop();
          // Vite bundles live under /assets/ with content-hashed filenames —
          // safe to cache forever. Everything else (index.html, sw.js,
          // logo, manifest) must revalidate so deploys are picked up.
          const cacheControl = url.pathname.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : 'no-cache, no-store, must-revalidate';
          const headers = { 'Content-Type': STATIC_MIME[ext || ''] || 'application/octet-stream', 'Cache-Control': cacheControl };
          // CSS reaches its assets (fonts, theme images) with root-absolute
          // urls that the proxy prefix does not cover, and index.html rewriting
          // never touches them - weave the prefix in here.
          if (ext === 'css' && basePath) {
            const css = readFileSync(staticPath, 'utf-8').replace(/url\(\//g, `url(${basePath}/`);
            res.writeHead(200, headers);
            res.end(css);
            return;
          }
          sendFile(res, staticPath, headers);
          return;
        }
        // A hashed bundle that no longer exists is a deploy-stale client, not
        // a route: answering with the SPA shell would hand HTML to a module
        // import ("not a valid JavaScript MIME type"). Fail honestly instead.
        if (url.pathname.startsWith('/assets/')) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('Not found');
          return;
        }
        // SPA fallback: the dashboard serves unknown non-API paths
        if (!url.pathname.startsWith('/api/')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
          res.end(getDashboardHTML(basePath));
          return;
        }
      }

      // ── Unauthenticated routes ──
      // OIDC bearer (JWT) validation runs before both the public and the
      // protected dispatch so /auth/status and the API see the same identity.
      // No-op unless a JWT-shaped bearer is present and OIDC is configured.
      await authenticateOidc(req);

      const pub = matchRoute(publicRoutes, req.method || 'GET', url.pathname);
      if (pub) {
        await runHandler(pub.route, pub.match, {
          req, res, url, user: '', token: '', clientId: null, session: undefined, viewed: new Set(),
        });
        return;
      }

      // ── Authentication ──
      if (requireAuth(req, res)) return;
      const token = getTokenFromRequest(req);
      const user = getUser(req);
      if (!token || !user) {
        sendJSON(res, { success: false, error: 'No user' }, 401);
        return;
      }
      const clientId = getClientId(req);

      // ── Forced password change: block everything but logout and
      // change-password until the user picks a new password (first login /
      // admin reset). OIDC identities have no autere password to change —
      // the IdP already proved who they are. An impersonating admin is never
      // asked to rotate the target's password. ──
      if (getAuthEnabled() && !isOidcAuthenticated(req) && userMustChangePassword(user) && !getImpersonation(req)) {
        const path = url.pathname;
        const isChange = req.method === 'POST' && path === API.auth.changePassword;
        const isLogout = req.method === 'POST' && path === API.auth.logout;
        if (!isChange && !isLogout) {
          sendJSON(res, { success: false, error: 'Password change required', mustChangePassword: true }, 403);
          return;
        }
      }

      // ── Route match + role check ──
      const match = matchRoute(routes, req.method || 'GET', url.pathname);
      if (!match) {
        const allowed = allowedMethods(routes, url.pathname);
        if (allowed.length > 0) {
          res.writeHead(405, { 'Allow': allowed.join(', '), 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: `Method ${req.method} not allowed` }));
          return;
        }
        sendJSON(res, { success: false, error: 'Not found' }, 404);
        return;
      }
      if (!hasRole(user, match.route.role)) {
        sendJSON(res, { success: false, error: `Requires ${match.route.role} role` }, 403);
        return;
      }

      // ── Per-client session binding: one client (autere-client-id cookie)
      // views one pi session at a time; its API calls and SSE events route
      // to THAT session's process. Binding alone never spawns pi — an idle
      // session is a disk entry until something needs the process. ──
      const binding = getClientBinding(user, clientId);
      // c.session is the caller's own running process only. Shared sessions
      // are resolved explicitly by the shared-safe routes via resolveViewAccess
      // so owner-only handlers can never inherit a shared process.
      const boundFile = binding?.owner === user ? binding.sessionFile : null;
      const session = boundFile ? pm.get(user, boundFile) : undefined;
      const viewed = viewedSessions(user);

      await runHandler(match.route, match.match, { req, res, url, user, token, clientId, session, viewed });
    } catch (err: any) {
      // A handler must never crash the server — log and answer 500.
      log.http.error(`Request handler error: ${err?.stack || err}`);
      try {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: `Internal error: ${err?.message || err}` }));
      } catch {}
    }
  });

  // ── Periodic state sync (pushes, not client polls) ──
  // Both payloads are compared against the last one sent and skipped when
  // unchanged — sessions carry live active/streaming flags and lastActivity,
  // so a real change still reaches every client within one tick.
  const lastSent = { extensions: '', sessions: new Map<string, string>(), extensionsAt: 0 };
  /** Enrichment is user-scoped and cached for a minute — push it on the same
   *  cadence so per-user details (9router status, memory stats) refresh
   *  without re-probing on every tick. */
  const ENRICH_PUSH_MS = 60_000;
  readExtensions();
  sessionRefreshInterval = setInterval(async () => {
    const users = hubUsers();
    await readExtensions();
    const extJson = JSON.stringify(extensionsState);
    const now = Date.now();
    if (extJson !== lastSent.extensions || now - lastSent.extensionsAt >= ENRICH_PUSH_MS) {
      lastSent.extensions = extJson;
      lastSent.extensionsAt = now;
      // Push the updated extension list to every running process's state
      // and broadcast to all connected clients of all users. Enrichment runs
      // in parallel (one network probe per user, cached for a minute) so a
      // slow 9router cannot stall this tick.
      const enriched = new Map(
        await Promise.all([...new Set([...users, ...pm.allSessions().map((x: any) => x.user)])]
          .map(async (u) => [u, await enrichExtensionsFor(u)] as const)),
      );
      for (const session of pm.allSessions()) {
        session.state.extensionsState = enriched.get(session.user) ?? [];
      }
      for (const u of users) {
        broadcastToUser(u, { type: 'extensions', data: enriched.get(u) ?? [] });
      }
    }
    // Per-user session refresh, with live active/streaming flags. File-less
    // brand-new sessions stay listable (pi only writes the file on the first
    // message) while their process runs or a client views them, so a
    // subsequent activation doesn't 404 with "Session not found".
    for (const u of users) {
      const list = listVisibleSessions(u, viewedSessions(u));
      const sig = JSON.stringify(list);
      if (lastSent.sessions.get(u) === sig) continue;
      lastSent.sessions.set(u, sig);
      broadcastToUser(u, { type: 'sessions', data: list });
    }
    for (const u of lastSent.sessions.keys()) if (!users.includes(u)) lastSent.sessions.delete(u);
  }, 2000);

  // ── Session retention sweep ──
  // Archive sessions past each user's window (Settings -> Sessions). The
  // setting is read on every sweep, so enabling/disabling needs no restart.
  const sweepOldSessions = (): void => {
    for (const { username } of listUsers()) {
      try {
        if (!getUserSetting(username, 'autoDeleteSessionsEnabled', false)) continue;
        const days = Number(getUserSetting(username, 'autoDeleteSessionsDays', 30));
        if (!Number.isFinite(days) || days <= 0) continue;
        const skip = new Set<string>();
        for (const f of viewedSessions(username)) if (f) skip.add(f);
        for (const s of pm.allSessions()) if (s.user === username && s.sessionFile) skip.add(s.sessionFile);
        const archived = archiveOldSessions(username, days, skip);
        if (archived.length === 0) continue;
        const revokedUsers: string[] = [];
        for (const id of archived) {
          forgetSession(username, id);
          forgetSessionShare(username, id);
          forgetSessionRoom(username, id);
          revokedUsers.push(...revokeSessionViewers(username, id));
        }
        log.sessions.info(`retention: archived ${archived.length} session(s) older than ${days}d for ${username}`);
        broadcastSessionsTo(username, ...revokedUsers);
      } catch (err) {
        log.sessions.error(`retention sweep failed for ${username}:`, err);
      }
    }
  };
  sweepOldSessions();
  const sweepInterval = setInterval(sweepOldSessions, 60 * 60 * 1000);

  // ── Heartbeat ──
  const heartbeatInterval = setInterval(() => {
    for (const u of hubUsers()) {
      broadcastToUser(u, { type: 'heartbeat', data: { ts: Date.now() } });
    }
  }, 3000);

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      log.http.error(`Port ${PORT} is already in use — exiting.`);
      process.exit(1);
    } else {
      log.http.error('Server error:', err);
      process.exit(1);
    }
  });

  server.listen(PORT, () => {
    log.http.info(`Dashboard running at http://localhost:${PORT}`);
  });

  process.on('SIGTERM', () => { void shutdown(server, pm, [sessionRefreshInterval, heartbeatInterval, sweepInterval], scheduler); });
  process.on('SIGINT', () => { void shutdown(server, pm, [sessionRefreshInterval, heartbeatInterval, sweepInterval], scheduler); });

  return server;
}

let shuttingDown = false;
async function shutdown(server: ReturnType<typeof createServer> | null, pm: ProcessManager, intervals: (ReturnType<typeof setInterval> | null)[], scheduler?: Scheduler) {
  if (shuttingDown) return;
  shuttingDown = true;
  // Set before anything else: an in-flight boot resume must stop spawning.
  beginShutdown();
  // Every interval must be cleared or the process lingers after shutdown
  // (a huge retention sweep kept the event loop alive until SIGKILL).
  for (const t of intervals) if (t) clearInterval(t);
  // Stop scheduled runs first: an active run's session is released from the
  // process manager by its abort, so it is never recorded as user work.
  if (scheduler) scheduler.stop();
  if (server) {
    server.close();
    // Drop keep-alive/SSE sockets so the process can exit once pi is stopped.
    server.closeAllConnections?.();
  }
  // Record + notify mid-turn sessions while their pi processes are still
  // alive; the record is written before the wait, so a SIGKILL still resumes.
  try {
    const interrupted = recordInterruptedSessions(pm);
    if (interrupted.length > 0) await notifyShutdown(interrupted, pm);
  } catch (err) {
    log.server.error('Graceful shutdown notification failed:', err);
  }
  // Wait for pi's orderly shutdown (token refreshes included) before exiting.
  try { await pm.terminateAll(); } catch { /* best effort */ }
}
