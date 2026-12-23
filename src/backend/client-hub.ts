/**
 * Per-user client hub with shared-session fanout.
 *
 * Two maps per user:
 * - bindings: clientId -> the session the client is VIEWING ({ owner,
 *   sessionId, sessionFile }). Durable — survives SSE reconnects and page
 *   reloads (same tab keeps its autere-client-id via sessionStorage). Only
 *   bootstrap/activate/switch/new-session change it. A shared session binds
 *   to the OWNER's session (owner !== user), while the stream still lives
 *   under the viewing user.
 * - streams: the live SSE transports, keyed by the same client id. Ephemeral.
 *
 * Events route to clients whose binding matches the session, across all
 * viewers allowed by the share ACL. Access is re-checked on every delivery,
 * so revocation is immediate even before the explicit revoke sweep.
 */

import type { ServerResponse } from 'http';
import { log } from './logger.js';
import { sessionParticipants, canAccessSession } from './session-shares.js';

export interface ClientBinding {
  /** User whose pi env/process owns the session */
  owner: string;
  sessionId: string | null;
  sessionFile: string | null;
}

/** Buffered bytes that mark a client as possibly stalled (see writeFrame). */
const SSE_BACKLOG_SOFT_BYTES = 8 * 1024 * 1024;
/** Stay above the soft limit this long -> the client is not draining: drop it. */
const SSE_BACKLOG_GRACE_MS = 30_000;
/** Absolute cap: never buffer past this, even briefly. */
const SSE_BACKLOG_HARD_BYTES = 32 * 1024 * 1024;

/** When each response first went over the soft backlog limit. */
const backlogSince = new WeakMap<ServerResponse, number>();

const bindingsByUser = new Map<string, Map<string, ClientBinding | null>>();
const streamsByUser = new Map<string, Map<string, ServerResponse>>();

function userBindings(user: string): Map<string, ClientBinding | null> {
  let m = bindingsByUser.get(user);
  if (!m) {
    m = new Map();
    bindingsByUser.set(user, m);
  }
  return m;
}

function userStreams(user: string): Map<string, ServerResponse> {
  let m = streamsByUser.get(user);
  if (!m) {
    m = new Map();
    streamsByUser.set(user, m);
  }
  return m;
}

/** Register an SSE transport for a client (fires on res close -> drop transport only). */
export function registerClient(user: string, clientId: string, res: ServerResponse): void {
  const streams = userStreams(user);
  const prev = streams.get(clientId);
  if (prev && prev !== res) {
    // Reconnect with the same client id (reload/reconnect): the new stream
    // takes over; the binding is untouched (it lives in bindingsByUser).
    try { prev.end(); } catch {}
  }
  streams.set(clientId, res);
  log.userSession.debug(`[hub] SSE register client=${clientId} streams=${streams.size}`);
  // Bindings are durable (a reload keeps its tab id) so they cannot be
  // dropped on close; `setClientSession` caps the map instead.
  res.on('close', () => {
    backlogSince.delete(res);
    if (streams.get(clientId) === res) streams.delete(clientId);
    log.userSession.debug(`[hub] SSE close client=${clientId} streams=${streams.size}`);
  });
}

/** The full session binding of a client (owner-aware). */
export function getClientBinding(user: string, clientId: string | null): ClientBinding | null {
  if (!clientId) return null;
  return userBindings(user).get(clientId) ?? null;
}

/** Which session file this client is viewing (null = unknown yet) */
export function getClientSession(user: string, clientId: string | null): string | null {
  const b = getClientBinding(user, clientId);
  return b?.sessionFile ?? null;
}

/** Bindings kept per user; honestly stale tab ids are evicted oldest-first
 *  once the cap is hit (live tabs re-bind on their next call). */
const MAX_BINDINGS_PER_USER = 200;

/** Bind a client to a session (null = detach) */
export function setClientSession(user: string, clientId: string | null, binding: ClientBinding | null): void {
  if (!clientId) return;
  log.userSession.debug(`[hub] bind client=${clientId} -> ${binding ? `${binding.owner}/${binding.sessionId ?? binding.sessionFile}` : 'null'}`);
  const bindings = userBindings(user);
  const existed = bindings.has(clientId);
  bindings.set(clientId, binding);
  if (!existed && bindings.size > MAX_BINDINGS_PER_USER) {
    const streams = streamsByUser.get(user);
    for (const key of bindings.keys()) {
      if (streams?.has(key)) continue; // a connected tab keeps its binding
      bindings.delete(key);
      if (bindings.size <= MAX_BINDINGS_PER_USER) break;
    }
  }
}

/**
 * Write one SSE frame. A stalled client (phone asleep, dead proxy) leaves the
 * bytes queued in the response buffer forever; without a guard a fast stream
 * grows that buffer without bound. A large burst is not a stalled client,
 * though: only drop after the backlog has stayed high for a grace period (or
 * hits the hard cap). The browser reconnects and bootstraps full state.
 */
function writeFrame(res: ServerResponse, msg: string, clientId: string, streams: Map<string, ServerResponse>): void {
  const backlog = res.writableLength;
  if (backlog > SSE_BACKLOG_SOFT_BYTES) {
    const since = backlogSince.get(res) ?? Date.now();
    backlogSince.set(res, since);
    const stalledFor = Date.now() - since;
    if (backlog > SSE_BACKLOG_HARD_BYTES || stalledFor >= SSE_BACKLOG_GRACE_MS) {
      log.userSession.warn(`SSE backlog ${backlog}B for ${stalledFor}ms, dropping client ${clientId.slice(0, 12)}`);
      backlogSince.delete(res);
      try { res.end(); } catch {}
      streams.delete(clientId);
      return;
    }
  } else {
    backlogSince.delete(res);
  }
  try {
    res.write(msg);
  } catch (err) {
    log.userSession.warn(`SSE write failed, dropping client ${clientId.slice(0, 12)}: ${err}`);
    try { res.end(); } catch {}
    streams.delete(clientId);
  }
}

function bindingMatches(b: ClientBinding | null, owner: string, sessionId: string | null | undefined, sessionFile: string | null | undefined): boolean {
  if (!b || b.owner !== owner) return false;
  if (sessionFile && b.sessionFile === sessionFile) return true;
  if (sessionId && b.sessionId === sessionId) return true;
  return false;
}

/**
 * Write an SSE event to all clients viewing one session: the owner's own
 * clients plus participants explicitly listed in the share ACL (re-checked
 * per delivery, so revocation takes effect immediately).
 */
export function deliverToSession(owner: string, sessionId: string | null | undefined, sessionFile: string | null | undefined, data: any): void {
  if (!owner || (!sessionId && !sessionFile)) return;
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  const recipients = new Set<string>([owner]);
  if (sessionId) {
    for (const p of sessionParticipants(owner, sessionId, sessionFile)) recipients.add(p);
  }
  for (const user of recipients) {
    if (user !== owner && !canAccessSession(user, owner, sessionId ?? '', sessionFile)) continue;
    const streams = streamsByUser.get(user);
    const bindings = bindingsByUser.get(user);
    if (!streams || !bindings) continue;
    for (const [clientId, res] of streams) {
      if (!bindingMatches(bindings.get(clientId) ?? null, owner, sessionId, sessionFile)) continue;
      writeFrame(res, msg, clientId, streams);
    }
  }
}

/** Write an SSE event to ALL of the user's clients (session lists, extensions) */
export function broadcastToUser(user: string, data: any): void {
  const streams = streamsByUser.get(user);
  if (!streams) return;
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const [clientId, res] of streams) writeFrame(res, msg, clientId, streams);
}

/**
 * Explicitly detach a user's clients from a session (share revoked / session
 * deleted) and notify them. Also removes stale bindings for disconnected tabs.
 * Returns the users whose bindings were dropped.
 */
export function revokeSessionViewers(owner: string, sessionId: string, sessionFile?: string | null): string[] {
  const affected = new Set<string>();
  for (const [user, bindings] of bindingsByUser) {
    if (user === owner) continue;
    for (const [clientId, binding] of [...bindings]) {
      if (!bindingMatches(binding, owner, sessionId, sessionFile)) continue;
      if (canAccessSession(user, owner, sessionId, sessionFile)) continue;
      bindings.delete(clientId);
      affected.add(user);
      const streams = streamsByUser.get(user);
      const res = streams?.get(clientId);
      if (res && streams) {
        writeFrame(res, `data: ${JSON.stringify({ type: 'session_revoked', sessionId, data: { sessionId, owner } })}\n\n`, clientId, streams);
      }
    }
  }
  return [...affected];
}

/** All session files currently viewed by the user's own clients */
export function viewedSessions(user: string): Set<string | null> {
  const out = new Set<string | null>();
  for (const b of userBindings(user).values()) {
    if (b && b.owner === user) out.add(b.sessionFile);
  }
  return out;
}

/** Users that currently have at least one connected client */
export function hubUsers(): string[] {
  return [...streamsByUser.keys()].filter((u) => (streamsByUser.get(u)?.size || 0) > 0);
}
