/**
 * Auth module — manages tokens, users, passwords, and role-based access.
 *
 * Roles form a hierarchy: chat < control < admin.
 * - chat: converse and view (send/abort/compact/switch sessions, read state)
 * - control: everything except restarting autere itself (settings, personas
 *   library, scheduled tasks, session deletion)
 * - admin: everything, including backend restart
 *
 * The admin account is 'admin', bootstrapped from INITIAL_PASSWORD
 * (defaults "admin").
 */

import { IncomingMessage, ServerResponse } from 'http';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { randomBytes, randomUUID } from 'crypto';
import { AUTH_TOKENS_FILE, AUTH_TOKEN_EXPIRY_MS } from './constants.js';
import { log } from './logger.js';
import { getPiEnvDir } from './pi-env.js';
import { writePrivateFile } from './private-file.js';
import { getOidcConfig, isJwtShaped, resolveOidcUser, warmOidc } from './oidc.js';
import { parseCookies } from '../shared/format.js';
import {
  initUserRegistry,
  isRegisteredUser as registryHasUser,
  getUserRole as registryUserRole,
  verifyUser,
  getMustChangePassword,
  type Role,
} from './users.js';

export type { Role } from './users.js';

// ── Auth state ──

interface TokenEntry {
  expiry: number;
  user: string;
  /** API tokens only: display name + stable id + creation time (login-session tokens carry none) */
  name?: string;
  id?: string;
  createdAt?: number;
}

/** API tokens outlive login sessions by design — effectively non-expiring */
export const API_TOKEN_EXPIRY_MS = 10 * 365 * 24 * 3600 * 1000;

const ROLE_LEVEL: Record<Role, number> = { chat: 1, control: 2, admin: 3 };

let authTokens: Map<string, TokenEntry> = new Map();
let authEnabled = true;

// ── Impersonation (admin -> another user) ──
//
// Grants live in memory only: a backend restart ends every impersonation, and
// a grant is bound to the admin's own login token, so logging out, a password
// change, token revocation or a demotion ends it on the next request. The
// cookie value is a server-generated random token and entries are created
// exclusively by createImpersonation(), which requires an admin.

interface ImpersonationEntry {
  admin: string;
  target: string;
  /** Admin's login token key (cookie/bearer value or `oidc:<user>`) */
  adminToken: string;
  /** Non-secret id used as the per-token state key (last-session pointers) */
  id: string;
  expiry: number;
}

const IMPERSONATION_COOKIE = 'autere-impersonate';
export const IMPERSONATION_MAX_MS = 8 * 60 * 60 * 1000;
const impersonations = new Map<string, ImpersonationEntry>();
let authPassword = '';
/** Token file has been read — minting before that would persist a half-empty map. */
let tokensLoaded = false;

// ── Token management ──

export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

export function loadAuthTokens() {
  try {
    if (existsSync(AUTH_TOKENS_FILE)) {
      const raw = JSON.parse(readFileSync(AUTH_TOKENS_FILE, 'utf-8'));
      authTokens = new Map();
      for (const [token, entry] of Object.entries(raw)) {
        const e = entry as any;
        // Support old format (number) by migrating to new format
        if (typeof e === 'number') {
          authTokens.set(token, { expiry: e, user: 'admin' });
        } else if (e && typeof e === 'object' && typeof e.expiry === 'number') {
          authTokens.set(token, { expiry: e.expiry, user: e.user || 'admin', name: e.name, id: e.id, createdAt: e.createdAt });
        }
      }
      // Prune expired tokens
      const now = Date.now();
      for (const [token, entry] of authTokens) {
        if (entry.expiry < now) authTokens.delete(token);
      }
      saveAuthTokens();
    }
  } catch (err) {
    log.auth.error('Failed to load auth tokens:', err);
    authTokens = new Map();
  }
  tokensLoaded = true;
}

// ── Agent access (pi-autere) ──

/**
 * Stable long-lived token for the pi agent processes spawned for `user` —
 * pi-autere calls the API with it, acting as that user (same role limits).
 * Minted once per user and reused on every spawn.
 */
export function ensureAgentToken(user: string): string {
  if (!tokensLoaded) loadAuthTokens();
  const id = `agent-${user}`;
  const now = Date.now();
  for (const [token, entry] of authTokens) {
    if (entry.id === id && entry.expiry > now) return token;
  }
  const token = generateToken();
  authTokens.set(token, { expiry: now + API_TOKEN_EXPIRY_MS, user, id, name: 'pi agent', createdAt: now });
  saveAuthTokens();
  return token;
}

/**
 * Write the agent's backend access into the pi env (autere-agent.json) so
 * the pi-autere extension can reach this server. Called from ensurePiEnv,
 * i.e. before every pi spawn (session, scheduled run, probe).
 */
export function writeAgentAccess(user: string): void {
  try {
    const file = join(getPiEnvDir(user), 'autere-agent.json');
    const baseUrl = process.env.AUTERE_BACKEND_URL
      || `http://127.0.0.1:${parseInt(process.env.AUTERE_PORT || '', 10) || 3456}`;
    const payload = { baseUrl, user, token: ensureAgentToken(user) };
    writePrivateFile(file, JSON.stringify(payload, null, 2));
  } catch (err) {
    log.auth.error('Failed to write agent access file:', err);
  }
}

export function saveAuthTokens() {
  try {
    const data = Object.fromEntries(
      [...authTokens.entries()].map(([token, entry]) => [token, { expiry: entry.expiry, user: entry.user, name: entry.name, id: entry.id, createdAt: entry.createdAt }])
    );
    writePrivateFile(AUTH_TOKENS_FILE, JSON.stringify(data));
  } catch (err) {
    log.auth.error('Failed to save auth tokens:', err);
  }
}

// ── Token lookup ──

function tokenIdentity(req: IncomingMessage): { entry: TokenEntry; tokenKey: string } | null {
  const now = Date.now();
  // Check cookie
  const cookies = parseCookies(req.headers.cookie || '');
  const cookieToken = cookies['autere-token'];
  if (cookieToken) {
    const entry = authTokens.get(cookieToken);
    if (entry && entry.expiry > now) return { entry, tokenKey: cookieToken };
  }
  // Check Authorization header
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice(7);
    const entry = authTokens.get(token);
    if (entry && entry.expiry > now) return { entry, tokenKey: token };
  }
  return null;
}

function findValidToken(req: IncomingMessage): TokenEntry | null {
  return tokenIdentity(req)?.entry ?? null;
}

/** The caller's own identity — impersonation never affects this. */
function realIdentity(req: IncomingMessage): { user: string; tokenKey: string } | null {
  if (!authEnabled) return { user: 'admin', tokenKey: 'noauth' };
  const oidc = oidcAuth.get(req);
  if (oidc) return { user: oidc.user, tokenKey: oidc.tokenKey };
  const found = tokenIdentity(req);
  return found ? { user: found.entry.user, tokenKey: found.tokenKey } : null;
}

/** The active impersonation grant of this request, or null. Re-validated on
 *  every call: a grant is worthless without the admin's own live session and
 *  admin role. */
function impersonationOf(req: IncomingMessage): ImpersonationEntry | null {
  if (!authEnabled) return null;
  const token = parseCookies(req.headers.cookie || '')[IMPERSONATION_COOKIE];
  if (!token) return null;
  const entry = impersonations.get(token);
  if (!entry) return null;
  if (entry.expiry <= Date.now() || !registryHasUser(entry.target)) {
    impersonations.delete(token);
    return null;
  }
  const ident = realIdentity(req);
  // A request that merely carries the cookie (logged out, another user) is
  // ignored — never let it destroy the admin's grant.
  if (!ident || ident.user !== entry.admin || ident.tokenKey !== entry.adminToken) return null;
  if (!hasRole(ident.user, 'admin')) {
    impersonations.delete(token);
    return null;
  }
  return entry;
}

/** `{ admin, target }` while this request is impersonating, else null. */
export function getImpersonation(req: IncomingMessage): { admin: string; target: string } | null {
  const entry = impersonationOf(req);
  return entry ? { admin: entry.admin, target: entry.target } : null;
}

/** Create an impersonation grant for `target`. Admin only — checked here, not
 *  just by the route role (which is the resolved, possibly impersonated user).
 *  Returns the cookie token or an error. */
export function createImpersonation(
  req: IncomingMessage, target: unknown,
): { token: string; admin: string; target: string } | { error: string; status: number } {
  if (!authEnabled) return { error: 'Impersonation requires authentication', status: 400 };
  if (impersonationOf(req)) return { error: 'Already impersonating; stop it first', status: 409 };
  const ident = realIdentity(req);
  if (!ident) return { error: 'Unauthorized', status: 401 };
  if (!hasRole(ident.user, 'admin')) return { error: 'Requires admin role', status: 403 };
  const name = typeof target === 'string' ? target.trim() : '';
  if (!name) return { error: 'User is required', status: 400 };
  if (!registryHasUser(name)) return { error: 'User not found', status: 404 };
  if (name === ident.user) return { error: 'Cannot impersonate yourself', status: 400 };
  const now = Date.now();
  for (const [token, entry] of impersonations) if (entry.expiry <= now) impersonations.delete(token);
  const token = generateToken();
  impersonations.set(token, {
    admin: ident.user, target: name, adminToken: ident.tokenKey,
    id: randomUUID(), expiry: now + IMPERSONATION_MAX_MS,
  });
  log.auth.info(`"${ident.user}" started impersonating "${name}"`);
  return { token, admin: ident.user, target: name };
}

/** Drop the caller's impersonation grant (if any). Safe for any role: it can
 *  only reduce privileges. */
export function stopImpersonation(req: IncomingMessage): boolean {
  const token = parseCookies(req.headers.cookie || '')[IMPERSONATION_COOKIE];
  if (!token) return false;
  const entry = impersonations.get(token);
  const had = impersonations.delete(token);
  if (had && entry) log.auth.info(`"${entry.admin}" stopped impersonating "${entry.target}"`);
  return had;
}

// ── Auth checking ──

/**
 * OIDC bearer results are per-request: a JWT is validated once at the start
 * of dispatch (async: discovery + JWKS may need a network fetch) and the
 * outcome is attached here so the rest of the auth surface stays sync.
 * `tokenKey` is a stable non-secret key: a JWT must never be persisted as
 * the token key in last-session state.
 */
interface OidcAuth {
  user: string;
  tokenKey: string;
}

const oidcAuth = new WeakMap<IncomingMessage, OidcAuth>();

/** Unknown IdP identities are rejected unless explicitly allowed: autere is a
 *  single-host dashboard and every accepted identity can read the user's
 *  files/sessions, so IdP membership alone is not an authorization decision. */
function oidcAutoProvision(): boolean {
  return process.env.AUTERE_OIDC_AUTO_PROVISION === 'true';
}

/**
 * Validate an `Authorization: Bearer <jwt>` against the configured OIDC
 * provider. No-op when OIDC is not configured, auth is disabled, or the
 * bearer is an opaque autere token. Call once per request before requireAuth.
 */
export async function authenticateOidc(req: IncomingMessage): Promise<void> {
  if (!authEnabled) return;
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return;
  const token = auth.slice(7).trim();
  if (!getOidcConfig() || !isJwtShaped(token)) return;
  const resolved = await resolveOidcUser(token);
  if (!resolved) return;
  if (!registryHasUser(resolved.user) && !oidcAutoProvision()) {
    log.auth.debug(`OIDC user "${resolved.user}" is not registered in autere; rejecting (AUTERE_OIDC_AUTO_PROVISION=true allows such users with the default role)`);
    return;
  }
  oidcAuth.set(req, { user: resolved.user, tokenKey: `oidc:${resolved.user}` });
}

export function checkAuth(req: IncomingMessage): boolean {
  if (!authEnabled) return true;
  return oidcAuth.has(req) || findValidToken(req) !== null;
}

/** True when this request was authenticated by an OIDC bearer token (not a
 *  password login / API token). Used to skip password-specific policies. */
export function isOidcAuthenticated(req: IncomingMessage): boolean {
  return oidcAuth.has(req) && authEnabled;
}

/** Get the auth token from the request, or null */
export function getTokenFromRequest(req: IncomingMessage): string | null {
  if (!authEnabled) return 'noauth'; // single session when auth is disabled
  // Impersonated requests get their own non-secret per-token key: last-session
  // pointers are stored inside the TARGET's pi env, so the admin's real token
  // must never appear there.
  const imp = impersonationOf(req);
  if (imp) return `impersonation:${imp.id}`;
  const oidc = oidcAuth.get(req);
  if (oidc) return oidc.tokenKey;
  return tokenIdentity(req)?.tokenKey ?? null;
}

/** Get the authenticated user from the request, or null. While an
 *  impersonation is active this is the TARGET user — every route, role check
 *  and per-user store then behaves exactly as it would for that user. */
export function getUser(req: IncomingMessage): string | null {
  if (!authEnabled) return 'admin'; // default user when auth is disabled
  const imp = impersonationOf(req);
  if (imp) return imp.target;
  const oidc = oidcAuth.get(req);
  if (oidc) return oidc.user;
  const entry = findValidToken(req);
  return entry?.user || null;
}

/** Whether the user exists in the user registry (file-backed, see users.ts) */
export function isRegisteredUser(user: string): boolean {
  return registryHasUser(user);
}

/** Get the role for a user */
export function getUserRole(user: string): Role {
  return registryUserRole(user);
}

/** Whether the user must change their password before using the dashboard */
export function userMustChangePassword(user: string): boolean {
  return getMustChangePassword(user);
}

/** Whether the user's role satisfies the required level (chat < control < admin) */
export function hasRole(user: string, role: Role): boolean {
  return (ROLE_LEVEL[getUserRole(user)] ?? 0) >= (ROLE_LEVEL[role] ?? 99);
}

/** Verify a login attempt against the user registry */
export function verifyCredentials(user: string, password: string): Promise<boolean> {
  return verifyUser(user, password);
}

// Role model note: minimum roles are declared per route in routes.ts
// (chat < control < admin); this module only owns the role hierarchy.

export function requireAuth(req: IncomingMessage, res: ServerResponse): boolean {
  if (checkAuth(req)) return false;
  const data = JSON.stringify({ success: false, error: 'Unauthorized' });
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(data);
  return true;
}

// ── Auth init ──

export function resolveAuth(pi: { getFlag: (name: string) => any }) {
  authEnabled = pi.getFlag('autere-auth') as boolean;
  authPassword = (pi.getFlag('autere-password') as string) || process.env.INITIAL_PASSWORD || '';

  // Single admin account ('admin'), password from INITIAL_PASSWORD.
  // File-backed registry seeds from env on FIRST start; afterwards the file
  // is authoritative (env password changes do not reset stored accounts).
  initUserRegistry({ adminPassword: authPassword || 'admin' });
  if (authEnabled) {
    if (!authPassword) {
      log.auth.warn('No INITIAL_PASSWORD configured — admin password defaults to "admin"');
    }
  }
  loadAuthTokens();
  if (!authEnabled) {
    log.auth.info('Authentication disabled (--autere-auth false)');
  } else if (getOidcConfig()) {
    // Fire-and-forget: discovery/JWKS cache warming must never block boot.
    void warmOidc();
  }
}

// ── Auth status ──

export function getAuthEnabled(): boolean {
  return authEnabled;
}

/**
 * Remove and return the tokens belonging to a user (invalidates their
 * sessions). `except` spares one token — the caller's own, so a password
 * change does not log the person who made it out.
 */
export function removeUserTokens(user: string, except?: string | null): string[] {
  const removed: string[] = [];
  for (const [token, entry] of authTokens) {
    if (entry.user === user && token !== except) {
      authTokens.delete(token);
      removed.push(token);
    }
  }
  if (removed.length > 0) saveAuthTokens();
  return removed;
}

/** Add auth token for a user */
export function addAuthToken(token: string, user: string) {
  authTokens.set(token, { expiry: Date.now() + AUTH_TOKEN_EXPIRY_MS, user });
}

// ── API tokens (named, long-lived, per-user; used by TUI / scripts) ──

export function listApiTokens(user: string) {
  return [...authTokens.entries()]
    .filter(([, e]) => e.user === user && e.id)
    .map(([token, e]) => ({
      id: e.id,
      name: e.name || 'unnamed',
      createdAt: e.createdAt,
      expiry: e.expiry,
      /** Only the first 8 chars — never expose the full token after creation */
      prefix: token.slice(0, 8) + '…',
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function createApiToken(user: string, name: string): { id: string; token: string } {
  const token = generateToken();
  const id = randomUUID();
  authTokens.set(token, { expiry: Date.now() + API_TOKEN_EXPIRY_MS, user, name, id, createdAt: Date.now() });
  saveAuthTokens();
  return { id, token };
}

export function deleteApiToken(user: string, id: string): boolean {
  for (const [token, e] of authTokens) {
    if (e.user === user && e.id === id) {
      authTokens.delete(token);
      saveAuthTokens();
      return true;
    }
  }
  return false;
}

export function removeAuthToken(token: string) {
  authTokens.delete(token);
}

export function getAuthTokenExpiry(): number {
  return AUTH_TOKEN_EXPIRY_MS;
}

// ── Last session per user+token (each login session tracks its own) ──
// Stored INSIDE the user's pi environment so it is automatically scoped:
// another user (or an isolated e2e env) can never see, resume, or corrupt
// another environment's last-session pointer. The previous global
// ~/.autere/autere-last-session.json leaked exactly that way — an e2e
// backend resolved the real admin's last session and resumed it.

function lastSessionFile(user: string): string {
  return join(getPiEnvDir(user), 'last-session.json');
}

export function getLastSession(user: string, token: string): string | null {
  try {
    const file = lastSessionFile(user);
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, 'utf-8'));
      const entry = data[token] || null;
      if (typeof entry !== 'string') return null;
      // Defense in depth: only ever resume sessions that live in THIS
      // user's env — a stale/corrupted/global pointer is ignored.
      const envSessions = join(getPiEnvDir(user), 'sessions');
      if (!entry.startsWith(envSessions)) return null;
      return entry;
    }
  } catch {}
  return null;
}

export function setLastSession(user: string, token: string, sessionFile: string): void {
  try {
    const file = lastSessionFile(user);
    let data: Record<string, string> = {};
    if (existsSync(file)) {
      data = JSON.parse(readFileSync(file, 'utf-8'));
    }
    data[token] = sessionFile;
    writePrivateFile(file, JSON.stringify(data, null, 2));
  } catch (err) {
    log.auth.error('Failed to save last session:', err);
  }
}
