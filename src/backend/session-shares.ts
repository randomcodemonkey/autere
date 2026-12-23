/**
 * Session sharing ACL: which other autere users may view and interact with
 * one session.
 *
 * Stored globally in <autere dir>/session-shares.json keyed by
 * `${owner}/${sessionId}`. The owner stays authoritative: participants get
 * the chat surface of this one session only (never the owner's env, files,
 * settings or other sessions).
 *
 * Username handling deliberately does NOT consult the user registry:
 * sharing with a syntactically valid username stores it verbatim, whether or
 * not that account exists. Existing accounts log in and match the list;
 * non-existent names cannot authenticate. No "no such user" error and no
 * registry lookup means sharing cannot be used to enumerate usernames.
 * Do not add existence checks or a user list here.
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { AUTERE_DIR } from './constants.js';
import { writePrivateFile } from './private-file.js';
import { log } from './logger.js';
import { isRegisteredUser } from './users.js';

export interface SessionShareRecord {
  owner: string;
  sessionId: string;
  /** Session file path at share time (stable across session-id drift) */
  sessionFile?: string;
  /** Stored usernames exactly as shared (may include non-existent names) */
  participants: string[];
  /** Subset that existed when the list was saved; only these grant access.
   *  Kept internal so reading the share list never reveals existence. */
  granted?: string[];
  updatedAt: number;
}

export const MAX_SHARE_PARTICIPANTS = 50;

const SHARES_FILE = join(AUTERE_DIR, 'session-shares.json');
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,160}$/;
// Same syntactic shape as validateUsername (users.ts) without touching the
// registry. Invalid-format entries are ignored silently.
const SHARE_USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,31}$/;

let store: Record<string, SessionShareRecord> | null = null;

function keyOf(owner: string, sessionId: string): string {
  return `${owner}/${sessionId}`;
}

function load(): Record<string, SessionShareRecord> {
  if (store) return store;
  store = {};
  try {
    if (!existsSync(SHARES_FILE)) return store;
    const raw = JSON.parse(readFileSync(SHARES_FILE, 'utf-8'));
    if (!raw || typeof raw !== 'object') return store;
    for (const [key, value] of Object.entries(raw as Record<string, any>)) {
      const rec = normalizeRecord(value);
      if (rec) store[key] = rec;
    }
  } catch {
    store = {};
  }
  return store;
}

function normalizeRecord(value: any): SessionShareRecord | null {
  if (!value || typeof value !== 'object') return null;
  const owner = typeof value.owner === 'string' ? value.owner : '';
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId : '';
  if (!owner || !SESSION_ID_RE.test(sessionId)) return null;
  const participants: string[] = Array.isArray(value.participants)
    ? [...new Set<string>(value.participants
      .filter((p: unknown): p is string => typeof p === 'string' && SHARE_USERNAME_RE.test(p) && p !== owner))]
      .slice(0, MAX_SHARE_PARTICIPANTS)
    : [];
  const allowed = new Set(participants);
  const granted = Array.isArray(value.granted)
    ? value.granted.filter((p: unknown): p is string => typeof p === 'string' && allowed.has(p))
    : [...participants];
  return {
    owner,
    sessionId,
    ...(typeof value.sessionFile === 'string' && value.sessionFile ? { sessionFile: value.sessionFile } : {}),
    participants,
    granted,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
  };
}

function grantedOf(rec: SessionShareRecord): string[] {
  return rec.granted ?? rec.participants;
}

function save(): void {
  try {
    writePrivateFile(SHARES_FILE, JSON.stringify(store ?? {}, null, 2));
  } catch (err) {
    // Callers still hold the in-memory ACL; never silently drop the error.
    log.server.warn(`Failed to persist session shares: ${err}`);
  }
}

/** Find a record for one owner session (by id, or by stable session file). */
function findRecord(owner: string, sessionId: string, sessionFile?: string | null): [string, SessionShareRecord] | undefined {
  const all = load();
  const exactKey = keyOf(owner, sessionId);
  if (all[exactKey]) return [exactKey, all[exactKey]];
  if (!sessionFile) return undefined;
  return Object.entries(all).find(([, rec]) => rec.owner === owner && rec.sessionFile === sessionFile);
}

/** Replace the participant list of one session. Owner-only at the route layer.
 *  Invalid usernames are dropped without errors; nonexistent valid usernames
 *  are stored verbatim (see module comment). */
export function setSessionShare(owner: string, sessionId: string, sessionFile: string | null | undefined, rawUsers: unknown):
  { ok: true; record: SessionShareRecord | null } | { ok: false; error: string } {
  if (typeof owner !== 'string' || !owner) return { ok: false, error: 'owner is required' };
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return { ok: false, error: 'Invalid session id' };
  if (!Array.isArray(rawUsers)) return { ok: false, error: 'users must be an array' };
  if (rawUsers.length > MAX_SHARE_PARTICIPANTS) {
    return { ok: false, error: `At most ${MAX_SHARE_PARTICIPANTS} users can be added` };
  }
  const participants: string[] = [];
  for (const raw of rawUsers) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!SHARE_USERNAME_RE.test(name)) continue;
    if (name === owner) continue;
    if (!participants.includes(name)) participants.push(name);
  }
  const all = load();
  const existing = findRecord(owner, sessionId, sessionFile);
  if (existing && existing[0] !== keyOf(owner, sessionId)) delete all[existing[0]];
  const key = keyOf(owner, sessionId);
  if (participants.length === 0) {
    if (all[key]) delete all[key];
    save();
    return { ok: true, record: null };
  }
  // Resolve existence internally at save time: only accounts that exist now
  // grant access. The stored participant list (and the response) still
  // echoes every syntactically valid entry, so readback cannot be used to
  // probe which names exist; a later-created account with the same name does
  // not inherit an old failed share.
  const granted = participants.filter((p) => isRegisteredUser(p));
  const record: SessionShareRecord = {
    owner,
    sessionId,
    ...(sessionFile ? { sessionFile } : {}),
    participants,
    granted,
    updatedAt: Date.now(),
  };
  all[key] = record;
  save();
  return { ok: true, record: { ...record, participants: [...record.participants], granted: [...granted] } };
}

/** The ACL record for one session (or null when not shared). */
export function getSessionShare(owner: string, sessionId: string, sessionFile?: string | null): SessionShareRecord | null {
  const found = findRecord(owner, sessionId, sessionFile);
  if (!found) return null;
  // Note: returns the stored participant list for owner display; access
  // checks use grantedOf() below.
  return { ...found[1], participants: [...found[1].participants], granted: [...grantedOf(found[1])] };
}

/** Effective access list (existing-at-share-time accounts) for fanout. */
export function sessionParticipants(owner: string, sessionId: string, sessionFile?: string | null): string[] {
  const rec = getSessionShare(owner, sessionId, sessionFile);
  return rec ? grantedOf(rec) : [];
}

/**
 * Authorization check for shared session access. `user === owner` is always
 * allowed; anyone else must be explicitly listed on this exact session.
 * Callers must still resolve the session in the OWNER's env; this function
 * only answers the ACL question.
 */
export function canAccessSession(user: string, owner: string, sessionId: string, sessionFile?: string | null): boolean {
  if (!user || !owner || !sessionId) return false;
  if (user === owner) return true;
  const rec = getSessionShare(owner, sessionId, sessionFile);
  return !!rec && grantedOf(rec).includes(user);
}

/** Sessions explicitly shared with `user` (reverse lookup for their list). */
export function sharedSessionsFor(user: string): SessionShareRecord[] {
  if (!user) return [];
  return Object.values(load())
    .filter((rec) => rec.owner !== user && grantedOf(rec).includes(user))
    .map((rec) => ({ ...rec, participants: [...rec.participants], granted: [...grantedOf(rec)] }));
}

/** Session deleted/archived: drop its share record. */
export function forgetSessionShare(owner: string, sessionId: string, sessionFile?: string | null): SessionShareRecord | null {
  const all = load();
  const found = findRecord(owner, sessionId, sessionFile);
  if (!found) return null;
  const [key, rec] = found;
  delete all[key];
  save();
  return { ...rec, participants: [...rec.participants] };
}

/** User deleted: remove their owned shares and grant lines pointing at them. */
export function forgetUserShares(username: string): void {
  if (!username) return;
  const all = load();
  let changed = false;
  for (const [key, rec] of Object.entries(all)) {
    if (rec.owner === username) {
      delete all[key];
      changed = true;
      continue;
    }
    const inList = rec.participants.includes(username);
    const inGranted = grantedOf(rec).includes(username);
    if (inList || inGranted) {
      rec.participants = rec.participants.filter((p) => p !== username);
      rec.granted = grantedOf(rec).filter((p) => p !== username);
      changed = true;
      if (rec.participants.length === 0) delete all[key];
    }
  }
  if (changed) save();
}

/** Test seam: reload from disk (and forget in-memory changes). */
export function reloadSessionShares(): void {
  store = null;
}
