/**
 * File-backed user registry for autere.
 *
 * Stores accounts (username, scrypt password hash, role, forced password
 * change flag, allowed directories) in a single JSON file so the admin UI
 * can manage users. Deliberately the same shape a future sqlite table would
 * have — the CRUD surface here is the only thing that needs to change when
 * users move to a database.
 *
 * The registry is SEEDED ONCE from the environment (INITIAL_PASSWORD
 * password) when the file does not exist. After that the file is
 * authoritative: env password changes no longer reset stored accounts
 * (delete the file to re-seed).
 */

import { readFileSync, existsSync } from 'fs';
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'crypto';
import { USERS_FILE } from './constants.js';
import { log } from './logger.js';
import { sanitizeUserName } from '../shared/format.js';
import { writePrivateFile } from './private-file.js';

export type Role = 'chat' | 'control' | 'admin';
export const ROLES: Role[] = ['chat', 'control', 'admin'];
export type DirAccess = 'read' | 'rw';

export interface AllowedDir {
  path: string;
  access: DirAccess;
}

interface StoredUser {
  passwordHash: string;
  role: Role;
  mustChangePassword: boolean;
  allowedDirs: AllowedDir[];
  /** Sandbox sessions for this user may mount the host docker.sock */
  mountDockerSocket: boolean;
  /** UI color theme (selected by the user, applied per browser) */
  theme?: string;
}

export interface PublicUser {
  username: string;
  role: Role;
  mustChangePassword: boolean;
  allowedDirs: AllowedDir[];
  /** Sandbox sessions may mount the host docker.sock — admin-granted */
  mountDockerSocket: boolean;
  theme?: string;
}

const registry: Record<string, StoredUser> = {};

// ── Password hashing (node stdlib scrypt) ──

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 32).toString('hex');
  return `s2:${salt}:${hash}`;
}

function derivePassword(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 32, (err, key) => err ? reject(err) : resolve(key)));
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 's2' || !/^[a-f0-9]{32}$/.test(parts[1]) || !/^[a-f0-9]{64}$/.test(parts[2])) return false;
  const candidate = await derivePassword(password, parts[1]);
  const expected = Buffer.from(parts[2], 'hex');
  return timingSafeEqual(candidate, expected);
}

// ── Persistence ──

function saveRegistry() {
  try {
    writePrivateFile(USERS_FILE, JSON.stringify(registry, null, 2));
  } catch (err) {
    log.auth.error('Failed to save users registry:', err);
  }
}

export interface UserRegistrySeed {
  adminPassword: string;
}

// The admin account is not configurable: fixed name 'admin' (id=1), role admin.
export function initUserRegistry(seed: UserRegistrySeed) {
  try {
    if (existsSync(USERS_FILE)) {
      const raw = JSON.parse(readFileSync(USERS_FILE, 'utf-8'));
      for (const [name, entry] of Object.entries(raw)) {
        const u = entry as any;
        if (u && typeof u.passwordHash === 'string') {
          registry[name] = {
            passwordHash: u.passwordHash,
            role: ROLES.includes(u.role) ? u.role : 'chat',
            mustChangePassword: !!u.mustChangePassword,
            allowedDirs: Array.isArray(u.allowedDirs) ? u.allowedDirs : [],
            mountDockerSocket: !!u.mountDockerSocket,
            theme: typeof u.theme === 'string' ? u.theme : undefined,
          };
        }
      }
      return;
    }
  } catch (err) {
    log.auth.error('Failed to load users registry, starting from env seed:', err);
  }
  // First start: seed from env (plaintext password → hashed)
  registry['admin'] = {
    passwordHash: hashPassword(seed.adminPassword),
    role: 'admin',
    mustChangePassword: false,
    allowedDirs: [],
    mountDockerSocket: false,
  };
  saveRegistry();
}

// ── Lookups (used by auth.ts) ──

export function isRegisteredUser(user: string): boolean {
  return user in registry;
}

export function getUserRole(user: string): Role {
  return registry[user]?.role ?? 'chat';
}

/** Per-user sandbox docker.sock permission — checked at every sandbox spawn. */
export function getUserMountDockerSocket(user: string): boolean {
  return !!registry[user]?.mountDockerSocket;
}

export async function verifyUser(user: string, password: string): Promise<boolean> {
  const entry = registry[user];
  return !!entry && verifyPassword(password, entry.passwordHash);
}

export function getMustChangePassword(user: string): boolean {
  return !!registry[user]?.mustChangePassword;
}

/** The user's admin-managed allowed directories (file browser roots) */
export function getUserAllowedDirs(user: string): AllowedDir[] {
  return (registry[user]?.allowedDirs ?? []).map((d) => ({ ...d }));
}

// ── Validation ──

const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,31}$/;

export function validateUsername(username: unknown): string | null {
  if (typeof username !== 'string' || !USERNAME_RE.test(username) || sanitizeUserName(username) !== username) {
    return 'Username must be 2-32 chars: letters, digits, . _ - (must start alphanumeric)';
  }
  return null;
}

export function validatePassword(password: unknown): string | null {
  if (typeof password !== 'string' || password.length < 8) {
    return 'Password must be at least 8 characters';
  }
  return null;
}

export function validateAllowedDirs(input: unknown): { error?: string; dirs?: AllowedDir[] } {
  if (input === undefined || input === null) return { dirs: [] };
  if (!Array.isArray(input)) return { error: 'allowedDirs must be an array' };
  if (input.length > 50) return { error: 'Too many directories (max 50)' };
  const seen = new Set<string>();
  const dirs: AllowedDir[] = [];
  for (const d of input) {
    const path = typeof d?.path === 'string' ? d.path.trim().replace(/\/+$/, '') : '';
    if (!path || !path.startsWith('/')) {
      return { error: 'Directory paths must be absolute' };
    }
    if (path.length > 4096 || path.includes('\0')) {
      return { error: 'Invalid directory path' };
    }
    const access: DirAccess = d.access === 'rw' ? 'rw' : 'read';
    if (seen.has(path)) continue;
    seen.add(path);
    dirs.push({ path, access });
  }
  return { dirs };
}

function toPublic(name: string): PublicUser {
  const u = registry[name];
  return {
    username: name,
    role: u.role,
    mustChangePassword: u.mustChangePassword,
    allowedDirs: u.allowedDirs.map((d) => ({ ...d })),
    mountDockerSocket: !!u.mountDockerSocket,
    theme: u.theme,
  };
}

// ── UI theme (per user, self-service) ──

export const THEMES = ['night', 'dusk', 'day', 'dawn'] as const;

// Themes earlier versions stored, mapped onto the aurora theme each became.
const LEGACY_THEMES: Record<string, string> = {
  midnight: 'night',
  gray: 'dusk',
  light: 'day',
  evergreen: 'dawn',
};

const canonicalTheme = (theme: string) => LEGACY_THEMES[theme] ?? theme;

export function getUserTheme(user: string): string {
  return canonicalTheme(registry[user]?.theme ?? 'night');
}

export function setUserTheme(username: string, theme: string): string | null {
  const entry = registry[username];
  if (!entry) return 'User not found';
  const next = canonicalTheme(theme);
  if (!(THEMES as readonly string[]).includes(next)) return 'Unknown theme';
  entry.theme = next;
  saveRegistry();
  return null;
}

export function listUsers(): PublicUser[] {
  return Object.keys(registry).sort().map(toPublic);
}

/** Admin guards: last-admin and self protections shared by update/delete */
function guardAdminRemoval(name: string, removingAdmin: boolean): string | null {
  const admins = Object.keys(registry).filter((u) => registry[u].role === 'admin');
  if (removingAdmin && admins.length <= 1 && admins.includes(name)) {
    return 'Cannot remove the last admin account';
  }
  return null;
}

/** Create a user. Returns an error message, or null on success. */
export function createUser(input: {
  username: unknown; password: unknown; role: unknown; allowedDirs: unknown;
  mustChangePassword?: unknown; mountDockerSocket?: unknown;
}): string | null {
  const err = validateUsername(input.username);
  if (err) return err;
  const name = input.username as string;
  if (registry[name]) return 'User already exists';
  const pwErr = validatePassword(input.password);
  if (pwErr) return pwErr;
  const role: Role = ROLES.includes(input.role as Role) ? (input.role as Role) : 'chat';
  // docker.sock = root-equivalent host access — non-admin users never get it
  const mountDockerSocket = !!input.mountDockerSocket && role === 'admin';
  const dirs = validateAllowedDirs(input.allowedDirs);
  if (dirs.error) return dirs.error;
  registry[name] = {
    passwordHash: hashPassword(input.password as string),
    role,
    mustChangePassword: input.mustChangePassword !== false,
    allowedDirs: dirs.dirs!,
    mountDockerSocket,
  };
  saveRegistry();
  return null;
}

/**
 * Update a user (role / allowedDirs / optional new password). The actor
 * (requesting admin) enables self-protection rules. Returns error or null.
 */
export async function updateUser(actor: string, username: string, patch: {
  role?: unknown; allowedDirs?: unknown; password?: unknown; mustChangePassword?: unknown;
  mountDockerSocket?: unknown;
}): Promise<string | null> {
  const entry = registry[username];
  if (!entry) return 'User not found';

  if (patch.role !== undefined) {
    if (!ROLES.includes(patch.role as Role)) return 'Invalid role';
    // Last-admin guard: demoting the last admin would lock everyone out.
    const demotingAdmin = entry.role === 'admin' && patch.role !== 'admin';
    if (demotingAdmin) {
      const gErr = guardAdminRemoval(username, true);
      if (gErr) return gErr;
    }
  }
  if (patch.password !== undefined) {
    const pwErr = validatePassword(patch.password);
    if (pwErr) return pwErr;
  }
  let dirs: AllowedDir[] | undefined;
  if (patch.allowedDirs !== undefined) {
    const d = validateAllowedDirs(patch.allowedDirs);
    if (d.error) return d.error;
    dirs = d.dirs;
  }

  if (patch.role !== undefined) entry.role = patch.role as Role;
  if (dirs !== undefined) entry.allowedDirs = dirs;
  // docker.sock = root-equivalent host access — admins only, silently
  // cleared when demoting a user that had it
  if (patch.mountDockerSocket !== undefined) {
    entry.mountDockerSocket = !!patch.mountDockerSocket && entry.role === 'admin';
  } else if (patch.role !== undefined) {
    entry.mountDockerSocket = entry.mountDockerSocket && entry.role === 'admin';
  }
  if (patch.password !== undefined) {
    entry.passwordHash = hashPassword(patch.password as string);
    // Admin-set passwords force a change on next login, unless explicitly off.
    entry.mustChangePassword = patch.mustChangePassword !== false;
  } else if (patch.mustChangePassword !== undefined) {
    entry.mustChangePassword = !!patch.mustChangePassword;
  }
  saveRegistry();
  return null;
}

/** Delete a user. Returns error or null. */
export function deleteUser(actor: string, username: string): string | null {
  const entry = registry[username];
  if (!entry) return 'User not found';
  if (actor === username) return 'Cannot delete your own account';
  const gErr = guardAdminRemoval(username, entry.role === 'admin');
  if (gErr) return gErr;
  delete registry[username];
  saveRegistry();
  return null;
}

/** Change own password (also satisfies the forced-change-on-first-login flag). */
export async function changeOwnPassword(username: string, oldPassword: string, newPassword: string): Promise<string | null> {
  const entry = registry[username];
  if (!entry) return 'User not found';
  if (!await verifyUser(username, oldPassword)) return 'Current password is incorrect';
  const pwErr = validatePassword(newPassword);
  if (pwErr) return pwErr;
  entry.passwordHash = hashPassword(newPassword);
  entry.mustChangePassword = false;
  saveRegistry();
  return null;
}