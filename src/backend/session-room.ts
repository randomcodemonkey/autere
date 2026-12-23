/**
 * Per-session collaboration data stored beside the owner's session files:
 *  - author sidecar: who sent each agent-facing user message (pi's session
 *    file only stores text, so reloads need this to label messages)
 *  - human chat ("People") room log: participant messages that NEVER reach
 *    the agent or pi's session file
 *
 * Both live in the OWNER's pi env and are owner-scoped; shared-session routes
 * resolve the owner first and only then read/write here.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { getPiEnvDir } from './pi-env.js';
import { basePromptText } from '../shared/format.js';
import { log } from './logger.js';

export const MAX_CHAT_MESSAGE_CHARS = 8000;
const ROOM_READ_LIMIT = 200;
const ROOM_READ_BYTES = 512 * 1024;

export interface AuthorRecord {
  /** Client message id (also used to remove cancelled queued messages) */
  id: string;
  author: string;
  text: string;
  ts: number;
}

export interface RoomMessage {
  id: string;
  author: string;
  text: string;
  ts: number;
}

function safeSessionId(sessionId: string): string | null {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._-]{1,160}$/.test(sessionId)) return null;
  return sessionId;
}

function sessionDir(owner: string, kind: 'session-authors' | 'session-chat'): string {
  return join(getPiEnvDir(owner), kind);
}

function authorsFile(owner: string, sessionId: string): string | null {
  const id = safeSessionId(sessionId);
  return id ? join(sessionDir(owner, 'session-authors'), `${id}.jsonl`) : null;
}

function chatFile(owner: string, sessionId: string): string | null {
  const id = safeSessionId(sessionId);
  return id ? join(sessionDir(owner, 'session-chat'), `${id}.jsonl`) : null;
}

function readJsonLines(file: string): any[] {
  try {
    if (!existsSync(file)) return [];
    const out: any[] = [];
    for (const line of readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
    }
    return out;
  } catch {
    return [];
  }
}

// ── Author sidecar ──

export function readUserAuthors(owner: string, sessionId: string): AuthorRecord[] {
  const file = authorsFile(owner, sessionId);
  if (!file) return [];
  return readJsonLines(file).filter((r): r is AuthorRecord =>
    !!r && typeof r.id === 'string' && typeof r.author === 'string'
    && typeof r.text === 'string' && typeof r.ts === 'number');
}

export function recordUserAuthor(owner: string, sessionId: string, rec: AuthorRecord): void {
  const file = authorsFile(owner, sessionId);
  if (!file) return;
  mkdirSync(sessionDir(owner, 'session-authors'), { recursive: true, mode: 0o700 });
  appendFileSync(file, JSON.stringify(rec) + '\n', { encoding: 'utf-8', mode: 0o600 });
}

/** Remove one record (cancelled queued message never reached the model). */
export function removeUserAuthor(owner: string, sessionId: string, id: string): void {
  const file = authorsFile(owner, sessionId);
  if (!file || !existsSync(file)) return;
  const kept = readUserAuthors(owner, sessionId).filter((r) => r.id !== id);
  try {
    writeFileSync(file, kept.map((r) => JSON.stringify(r)).join('\n') + (kept.length ? '\n' : ''), { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch (err) {
    // Missing file/permissions: the live history still carries the author;
    // only post-reload attribution is affected.
    log.server.warn(`Failed to rewrite author sidecar: ${err}`);
  }
}

function userTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c: any) => c.text)
    .join('');
}

/**
 * Match sidecar author records (send order) against pi's ordered user-role
 * messages (file/RPC order) FIFO by normalized text, and clone raw entries
 * with an internal `__autereAuthor` stamp that stream-history copies into the
 * rendered entry's `author`. Unmatched legacy messages stay unannotated.
 */
export function annotateRawUserMessages(owner: string, sessionId: string, rawMessages: any[]): any[] {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) return rawMessages;
  const records = readUserAuthors(owner, sessionId);
  if (records.length === 0) return rawMessages;
  let cursor = 0;
  return rawMessages.map((raw: any) => {
    const msg = raw?.message || raw;
    if (!msg || msg.role !== 'user') return raw;
    const text = basePromptText(userTextOf(msg.content));
    if (!text) return raw;
    let idx = -1;
    for (let i = cursor; i < records.length; i++) {
      if (records[i].text === text) { idx = i; break; }
    }
    if (idx < 0) return raw;
    const rec = records[idx];
    cursor = idx + 1;
    const stamped = { ...msg, __autereAuthor: rec.author };
    return raw?.message ? { ...raw, message: stamped } : stamped;
  });
}

/** Best-effort author lookup for a message_end fallback (no pending copy). */
export function authorForText(owner: string, sessionId: string, text: string): string | undefined {
  const base = basePromptText(text);
  const recs = readUserAuthors(owner, sessionId);
  for (let i = recs.length - 1; i >= 0; i--) {
    if (recs[i].text === base) return recs[i].author;
  }
  return undefined;
}

// ── Human ("People") chat room log ──

export function readRoomLog(owner: string, sessionId: string, limit: number = ROOM_READ_LIMIT): RoomMessage[] {
  const file = chatFile(owner, sessionId);
  if (!file || !existsSync(file)) return [];
  try {
    const raw = readFileSync(file, 'utf-8');
    const tail = raw.length > ROOM_READ_BYTES ? raw.slice(raw.length - ROOM_READ_BYTES) : raw;
    const lines = tail.split('\n');
    if (raw.length > ROOM_READ_BYTES) lines.shift(); // partial first line
    const out: RoomMessage[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line);
        if (m && typeof m.id === 'string' && typeof m.author === 'string'
            && typeof m.text === 'string' && typeof m.ts === 'number') {
          out.push({ id: m.id, author: m.author, text: m.text, ts: m.ts });
        }
      } catch { /* skip corrupt line */ }
    }
    return out.slice(-Math.max(1, limit));
  } catch {
    return [];
  }
}

export function appendRoomMessage(owner: string, sessionId: string, author: string, text: string): RoomMessage | null {
  const file = chatFile(owner, sessionId);
  if (!file) return null;
  const trimmed = String(text ?? '').trim();
  if (!trimmed || trimmed.length > MAX_CHAT_MESSAGE_CHARS) return null;
  const msg: RoomMessage = { id: `chat-${randomUUID()}`, author, text: trimmed, ts: Date.now() };
  mkdirSync(sessionDir(owner, 'session-chat'), { recursive: true, mode: 0o700 });
  appendFileSync(file, JSON.stringify(msg) + '\n', { encoding: 'utf-8', mode: 0o600 });
  return msg;
}

/** Delete a session's collaboration sidecars (session delete/retention). */
export function forgetSessionRoom(owner: string, sessionId: string): void {
  for (const file of [authorsFile(owner, sessionId), chatFile(owner, sessionId)]) {
    if (!file) continue;
    try { rmSync(file, { force: true }); } catch { /* best-effort cleanup */ }
  }
}
