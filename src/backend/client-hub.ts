/**
 * Per-user client hub.
 *
 * Two maps per user:
 * - bindings: clientId → the pi session file the client is VIEWING. Durable —
 *   survives SSE reconnects and page reloads (same tab keeps its
 *   autere-client-id via sessionStorage). Only bootstrap/switch/new-session
 *   change it. This ordering matters: a page's bootstrap fetch can land
 *   BEFORE its SSE connection registers, and the binding must survive that.
 * - streams: the live SSE transports, keyed by the same client id. Ephemeral.
 *
 * Events route to the clients whose BINDING matches the session, across all
 * the user's pi processes. This is what lets several pi processes stream in
 * parallel while each dashboard client sees exactly its session. Replaces the
 * old per-process peer registry ("active elsewhere") — with one process per
 * session there is no cross-process forwarding at all.
 */

import type { ServerResponse } from 'http';
import { log } from './logger.js';

/** Buffered bytes that mark a client as possibly stalled (see writeFrame). */
const SSE_BACKLOG_SOFT_BYTES = 8 * 1024 * 1024;
/** Stay above the soft limit this long -> the client is not draining: drop it. */
const SSE_BACKLOG_GRACE_MS = 30_000;
/** Absolute cap: never buffer past this, even briefly. */
const SSE_BACKLOG_HARD_BYTES = 32 * 1024 * 1024;

/** When each response first went over the soft backlog limit. */
const backlogSince = new WeakMap<ServerResponse, number>();

const bindingsByUser = new Map<string, Map<string, string | null>>();
const streamsByUser = new Map<string, Map<string, ServerResponse>>();

function userBindings(user: string): Map<string, string | null> {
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

/** Register an SSE transport for a client (fires on res close → drop transport only). */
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

/** Which session file this client is viewing (null = unknown yet) */
export function getClientSession(user: string, clientId: string | null): string | null {
  if (!clientId) return null;
  return userBindings(user).get(clientId) ?? null;
}

/** Bindings kept per user; honestly stale tab ids are evicted oldest-first
 *  once the cap is hit (live tabs re-bind on their next call). */
const MAX_BINDINGS_PER_USER = 200;

/** Bind a client to a session file (null = detach) */
export function setClientSession(user: string, clientId: string | null, sessionFile: string | null): void {
  if (!clientId) return;
  log.userSession.debug(`[hub] bind client=${clientId} -> ${sessionFile ?? 'null'}`);
  const bindings = userBindings(user);
  const existed = bindings.has(clientId);
  bindings.set(clientId, sessionFile);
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

/** Write an SSE event to all of the user's clients viewing sessionFile */
export function deliverToSession(user: string, sessionFile: string | null, data: any): void {
  if (!sessionFile) return;
  const streams = streamsByUser.get(user);
  const bindings = userBindings(user);
  if (!streams) return;
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  let matched = 0;
  for (const [clientId, res] of streams) {
    if (bindings.get(clientId) !== sessionFile) continue;
    matched++;
    writeFrame(res, msg, clientId, streams);
  }
  // Signature of a silently lost event: clients are connected but none of
  // their bindings match the emitting session (bindings keep stale tab ids
  // forever — dump only counts here).
  if (matched === 0 && streams.size > 0) {
    log.userSession.debug(`[hub] DROPPED type=${(data as any)?.type} session=${sessionFile} streams=${streams.size} bound=${bindings.size}`);
  }
}

/** Write an SSE event to ALL of the user's clients (session lists, extensions) */
export function broadcastToUser(user: string, data: any): void {
  const streams = streamsByUser.get(user);
  if (!streams) return;
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const [clientId, res] of streams) writeFrame(res, msg, clientId, streams);
}

/** All session files currently viewed by the user's clients */
export function viewedSessions(user: string): Set<string | null> {
  const out = new Set<string | null>();
  for (const f of userBindings(user).values()) out.add(f);
  return out;
}

/** Users that currently have at least one connected client */
export function hubUsers(): string[] {
  return [...streamsByUser.keys()].filter((u) => (streamsByUser.get(u)?.size || 0) > 0);
}