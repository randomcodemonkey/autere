/**
 * Stream-history rendering.
 *
 * Single source of truth for converting pi messages (live events, RPC
 * get_messages results, or raw session-file entries) into the stream
 * history entries the frontend renders. Used by:
 * - UserSession: live tool_end events and RPC history loading
 * - utils.readSessionHistory: /api/sessions/:id/history from session files
 * - routes.ts: deduplication of freshly loaded history
 */

import { existsSync, openSync, readSync, closeSync, readFileSync, statSync } from 'fs';
import { readFile as readFileAsync } from 'fs/promises';

// ── rm command detection ──

export { isRmCommand, extractRmPaths, accumulateUsage, extractImages } from '../shared/format.js';
import { isRmCommand, extractRmPaths, extractImages , formatToolArgs, streamRoleForUserText, basePromptText } from '../shared/format.js';
import type { StreamImage } from '../shared/format.js';
import { API } from '../shared/api-paths.js';

// ── Tool result formatting ──

/**
 * Shared formatting for tool results into stream history entries.
 * Used by both live tool_end events and history loading from session files.
 */
export type { StreamImage } from '../shared/format.js';

export interface ToolCallInfo {
  name: string;
  cmd: string;
  /** Resolved execution timeout (ms) when the tool has one */
  timeout?: number;
  /** Execution time reported by pi (tool_execution_end.durationMs) */
  durationMs?: number;
  /** Set for tool-calls-tool invocations (nested cards render indented) */
  parentToolCallId?: string;
}

export function formatToolResult(
  toolName: string,
  toolArgs: any,
  resultContent: any[] | undefined,
  isError: boolean,
  timestamp?: number,
  resultDetails?: any,
  rmSnapshots?: Record<string, string>,
  toolCall?: ToolCallInfo,
  showReadImages = false,
): { role: string; text: string; streaming: boolean; timestamp?: number; isError?: boolean; images?: StreamImage[]; toolCall?: ToolCallInfo } | null {
  let text: string;
  let role: string;

  if (toolName === 'edit') {
    // Edit tools: content.text as header, details.diff as body
    const header = resultContent
      ?.filter((c: any) => c.type === 'text')
      .map((c: any) => c.text)
      .join('\n') || '';
    const diff = resultDetails?.diff || '';
    text = diff ? header + '\n\n' + diff : header;
    role = 'edit';
  } else if (toolName === 'write') {
    // Write as edit with all lines shown as added
    const filePath = toolArgs.path || '';
    const content = toolArgs.content || '';
    const lines = typeof content === 'string' ? content.split('\n') : [];
    const diffLines = lines.map((line: string) => '+ ' + line);
    const header = filePath ? `Write ${filePath}` : 'Write';
    text = header + '\n' + diffLines.join('\n');
    role = 'edit';
  } else if (toolName === 'bash' && isRmCommand(toolArgs.command)) {
    // Rm commands as edit with removed lines
    const paths = extractRmPaths(toolArgs.command);
    const parts: string[] = [];
    for (const p of paths) {
      let content = '';
      // Use snapshot if available (live events), otherwise try to read (history)
      if (rmSnapshots && p in rmSnapshots) {
        content = rmSnapshots[p];
      } else {
        // History render: the file is usually gone already. Cap the read so a
        // multi-MB log never turns one rm row into a full-file parse.
        try { if (existsSync(p)) content = readFileSync(p, 'utf-8').slice(0, RM_SNAPSHOT_BYTES); } catch {}
      }
      const lines = content.split('\n');
      const diffLines = lines.map((line: string) => '- ' + line);
      parts.push(`Delete ${p}\n` + diffLines.join('\n'));
    }
    text = parts.length > 0 ? parts.join('\n\n') : paths.map(p => `Delete ${p}`).join(', ');
    role = 'edit';
  } else if (resultContent) {
    text = resultContent
      .filter((c: any) => c.type === 'text')
      .map((c: any) => c.text)
      .join('\n');
    role = 'toolResult';
  } else {
    return null;
  }

  // 'edit' images are diffs, never previews. 'read' returns image blocks only
  // so the MODEL can see them — user-facing images come from image_saved
  // entries / attachments, not tool results, unless showReadImages is on.
  const images = toolName === 'edit' || (toolName === 'read' && !showReadImages) ? [] : extractImages(resultContent);
  const prefix = isError ? `[${toolName} error]` : '';
  const displayText = prefix ? (text ? prefix + ' ' + text : prefix) : text;
  if (!displayText && images.length === 0) return null;

  return {
    role,
    text: displayText,
    streaming: false,
    timestamp,
    ...(isError ? { isError: true } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(toolCall ? { toolCall } : {}),
  };
}

// ── Session file reading ──

/**
 * Read message entries directly from a session JSONL file.
 * Used where RPC cached messages may be stale (external activity) or
 * unavailable (session-file history). Entries have the shape
 * `{ type: 'message', message: {...}, timestamp?: string }`.
 */
export function readMessageEntries(sessionFile: string, limit: number = 100): any[] {
  return readTailMessageEntries(sessionFile, limit)
    .filter((e) => e.type === 'message' && e.message)
    .slice(-limit);
}

/** Model id of the most recent assistant message in raw session entries. */
export function lastAssistantModel(entries: any[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const m: any = entries[i]?.message;
    if (m?.role === 'assistant' && m.model) return String(m.model);
  }
  return null;
}

/** Keep only what the history builder consumes (messages + custom cards). */
function entriesFromText(content: string): any[] {
  const messages: any[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'message' && obj.message) messages.push(obj);
      // Custom entries (e.g. file_saved from pi-filetools) ride along so
      // bootstrap rebuilds can render them as file cards.
      if (obj.type === 'custom' && (obj.customType === 'file_saved' || obj.customType === 'file_change' || obj.customType === 'image_saved')) messages.push(obj);
    } catch {}
  }
  return messages;
}

/**
 * Read ALL message entries from a session JSONL file, in order.
 */
export function readAllMessageEntries(sessionFile: string): any[] {
  try { return entriesFromText(readFileSync(sessionFile, 'utf-8')); } catch { return []; }
}

/** Async variant for request handlers: keeps the event loop free while reading. */
export async function readAllMessageEntriesAsync(sessionFile: string): Promise<any[]> {
  try { return entriesFromText(await readFileAsync(sessionFile, 'utf-8')); } catch { return []; }
}

const RM_SNAPSHOT_BYTES = 64 * 1024;
const TAIL_START_BYTES = 256 * 1024;
const TAIL_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Last `limit` message entries without reading the whole file. Session logs
 * grow to tens of MB, but history views only ever render the tail — read a
 * window backwards and grow it only when the window holds too few entries.
 */
export function readTailMessageEntries(sessionFile: string, limit: number): any[] {
  try {
    const size = statSync(sessionFile).size;
    let window = Math.max(TAIL_START_BYTES, limit * 64 * 1024);
    for (;;) {
      const len = Math.min(size, window);
      const fd = openSync(sessionFile, 'r');
      let text: string;
      try {
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        text = buf.toString('utf-8');
      } finally { closeSync(fd); }
      // A window starting mid-line: drop the partial line (never the header
      // line — that only matters when the whole file was read).
      if (len < size) text = text.slice(text.indexOf('\n') + 1);
      const entries = entriesFromText(text);
      const enough = entries.filter((e) => e.type === 'message').length >= limit * 2;
      if (enough || len >= size || len >= TAIL_MAX_BYTES) return entries;
      window *= 2;
    }
  } catch { return []; }
}

/** Async variant for request handlers (no event-loop blocking on disk I/O). */
export async function readTailMessageEntriesAsync(sessionFile: string, limit: number): Promise<any[]> {
  try {
    const { open } = await import('fs/promises');
    const handle = await open(sessionFile, 'r');
    try {
      const { size } = await handle.stat();
      let window = Math.max(TAIL_START_BYTES, limit * 64 * 1024);
      for (;;) {
        const len = Math.min(size, window);
        const buf = Buffer.alloc(len);
        const { bytesRead } = await handle.read(buf, 0, len, size - len);
        let text = buf.subarray(0, bytesRead).toString('utf-8');
        if (len < size) text = text.slice(text.indexOf('\n') + 1);
        const entries = entriesFromText(text);
        const enough = entries.filter((e) => e.type === 'message').length >= limit * 2;
        if (enough || len >= size || len >= TAIL_MAX_BYTES) return entries;
        window *= 2;
      }
    } finally { await handle.close(); }
  } catch { return []; }
}

// ── Stream history building ──

/**
 * Convert raw pi message entries into stream history entries.
 * Accepts either bare message objects or full session-file entries
 * (`{ type: 'message', message, timestamp }`) — the entry-level timestamp
 * is used as a fallback when the message itself has none.
 */
/** pi messages normally carry array content, but custom/persona messages can
 *  carry a plain string (or none). Text extraction must tolerate all shapes. */
export function msgText(content: any): string {
  if (Array.isArray(content)) {
    return content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('');
  }
  return typeof content === 'string' ? content : '';
}

export function buildStreamHistoryFromMessages(rawMessages: any[], showReadImages = false): any[] {
  const entries = rawMessages.map((raw: any) => ({
    msg: raw.message || raw,
    entryTimestamp: raw.timestamp,
  })).filter((e: any) => Boolean(e.msg));

  // Build a map of toolCallId -> tool call args from assistant messages
  const toolCallArgs = new Map<string, any>();
  for (const { msg } of entries) {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'toolCall' && block.id && block.arguments) {
          toolCallArgs.set(block.id, { name: block.name, args: block.arguments });
        }
      }
    }
  }

  // Tool calls whose result never arrives (aborted, filtered empty) render
  // as standalone toolCall entries — collect the ids that HAVE results.
  const matchedCallIds = new Set<string>();
  for (const { msg } of entries) {
    if (msg.role === 'toolResult' && msg.toolCallId) matchedCallIds.add(msg.toolCallId);
  }
  const toolCallInfo = (id: string | undefined) => {
    if (!id) return undefined;
    const call = toolCallArgs.get(id);
    if (!call) return undefined;
    const timeout = call.args?.timeout;
    return {
      name: call.name,
      cmd: formatToolArgs(call.name, call.args),
      ...(typeof timeout === 'number' ? { timeout } : {}),
    };
  };

  const out = entries
    .flatMap(({ msg, entryTimestamp }: any) => {
      try {
        return buildOneEntry(msg, entryTimestamp, toolCallArgs, matchedCallIds, toolCallInfo, showReadImages);
      } catch (err) {
        // One malformed entry must never abort the whole history load —
        // that silently wiped sessions after respawn (see persona markers
        // with string content in get_messages).
        console.warn(`[stream-history] skipped malformed message (role=${msg.role}):`, err instanceof Error ? err.message : err);
        return [];
      }
    }) as any[];
  // Custom 'file_saved' entries become 'file' pseudo-entries (downloadable
  // file cards) — same treatment images get from splitImageEntry.
  // Retry residue: pi's auto-retry re-runs a failed request, persisting the
  // dead attempt's thinking (and possibly stub text) before the retry's own
  // assistant message. Adjacent failed/partial assistant fragments are
  // merged so a retried step doesn't render its thinking twice.
  const merged: any[] = [];
  for (const e of out) {
    const last = merged[merged.length - 1];
    if (e.role === 'thinking' && last?.role === 'thinking') {
      last.text = (last.text + '\n\n' + e.text).trim();
    } else {
      merged.push(e);
    }
  }
  return merged;
}

function buildOneEntry(
  msg: any,
  entryTimestamp: any,
  toolCallArgs: Map<string, any>,
  matchedCallIds: Set<string>,
  toolCallInfo: (id: string | undefined) => any,
  showReadImages: boolean,
): any[] {
      // Custom entries (file_saved / file_change) are part of the file's
      // chronological order — render them in place, NOT appended at the end.
      if (msg.customType === 'file_saved' && msg.data?.savedName) {
        // Image files broadcast as 'image' entries (inline preview), others as file cards
        if ((msg.data.mimeType || '').startsWith('image/')) {
          return [{ role: 'image', text: '', streaming: false, timestamp: entryTimestamp ?? Date.now(), images: [{ mimeType: msg.data.mimeType, url: API.files(msg.data.savedName) }] }];
        }
        return [{ role: 'file', text: '', streaming: false, timestamp: entryTimestamp ?? Date.now(), file: msg.data }];
      }
      if (msg.customType === 'file_change' && msg.data?.diff) {
        return [{ role: 'edit', text: msg.data.diff, streaming: false, timestamp: entryTimestamp ?? Date.now() }];
      }
      if (msg.customType === 'image_saved' && msg.data?.name) {
        return [{ role: 'image', text: '', streaming: false, timestamp: entryTimestamp ?? Date.now(), images: [{ mimeType: msg.data.mimeType || 'image/png', url: API.images(msg.data.name) }] }];
      }
      const role = msg.role || '';
      const timestamp = msg.timestamp
        ? new Date(msg.timestamp).getTime()
        : (entryTimestamp ? new Date(entryTimestamp).getTime() : undefined);

      // pi 1.0.0 context_edit entries (append-only provider-context edits,
      // e.g. pi-janitor/dedup natively) are not chat messages — skip them
      // instead of letting the unknown role fall through to the catch-all.
      if ((msg.type === 'context_edit' || role === 'contextEdit') && !msg.role) return [];

      if (role === 'toolResult') {
        const toolArgs = (msg.toolCallId ? toolCallArgs.get(msg.toolCallId)?.args : undefined) || {};
        const formatted = formatToolResult(
          msg.toolName, toolArgs, msg.content, msg.isError, timestamp, msg.details,
          undefined, toolCallInfo(msg.toolCallId), showReadImages,
        );
        return formatted ? splitImageEntry(formatted) : [];
      }

      // Assistant messages can contain a thinking block before the text
      // block. While streaming these render as separate entries (a
      // 'thinking' entry from deltas, then the assistant text at
      // message_end) — mirror that here.
      if (role === 'assistant' && Array.isArray(msg.content)) {
        const out: any[] = [];
        // Standalone toolCall entries for calls whose result is missing
        // (aborted mid-turn, empty result, etc.) — emitted AFTER
        // thinking/text so reload order matches the live stream order
        // (thinking streamed first, then text, then the tool calls ran).
        const standaloneCalls: any[] = [];
        for (const block of msg.content) {
          if (block.type === 'toolCall' && block.id && !matchedCallIds.has(block.id)) {
            const info = toolCallInfo(block.id);
            if (!info) continue;
            standaloneCalls.push({
              role: 'toolCall',
              text: info.cmd,
              streaming: false,
              timestamp,
              toolCall: info,
            });
          }
        }
        const thinking = msg.content
          .filter((c: any) => c.type === 'thinking')
          .map((c: any) => c.thinking || '')
          .join('')
          .trim();
        if (thinking) {
          out.push({ role: 'thinking', text: thinking, streaming: false, timestamp });
        }
        const text = msg.content
          .filter((c: any) => c.type === 'text')
          .map((c: any) => c.text)
          .join('');
        const images = extractImages(msg.content);
        // Whitespace-only text renders an empty bubble — filter it out.
        if (text.trim() || images.length > 0) {
          out.push({
            role,
            text,
            streaming: false,
            timestamp,
            ...(images.length > 0 ? { images } : {}),
          });
        }
        out.push(...standaloneCalls);
        return out;
      }

      // model_change, compactionSummary and other non-renderable roles have
      // no text content; custom/persona messages carry string content but are
      // not rendered (the live path ignores them too — keep both consistent).
      if (role === 'custom') return [];
      // Attachment notes are model instructions appended to the prompt — never
      // part of the message the user typed.
      const text = role === 'user' ? basePromptText(msgText(msg.content)) : msgText(msg.content);
      const images = extractImages(msg.content);
      if (text.trim() || images.length > 0) {
        // Task deliveries arrive as user-role messages carrying the autere
        // marker — project them to their own stream role so chat styles them
        // with a distinct "task" sender.
        const streamRole = role === 'user' ? streamRoleForUserText(text) : role;
        const author = role === 'user' && typeof msg.__autereAuthor === 'string' ? { author: msg.__autereAuthor } : {};
        return [{ role: streamRole, text, streaming: false, timestamp, ...author, ...(images.length > 0 ? { images } : {}) }];
      }
      return [];
}

// ── Image pseudo-entry ──

/**
 * Split an entry that carries images into [entryWithoutImages, imageEntry].
 * The pseudo entry has role 'image' so the frontend can render the pictures
 * as first-class chat content instead of hiding them inside a (collapsed)
 * tool result. If the leftover entry has no text, tool call info, or error
 * flag it is dropped entirely (it would render as an empty box).
 */
export function splitImageEntry(e: any): any[] {
  if (!e || !Array.isArray(e.images) || e.images.length === 0) return e ? [e] : [];
  const rest = { ...e };
  delete rest.images;
  const hasBody = (rest.text && String(rest.text).trim()) || rest.toolCall || rest.isError;
  const imageEntry = {
    role: 'image',
    text: '',
    streaming: false,
    timestamp: e.timestamp,
    images: e.images,
  };
  return hasBody ? [rest, imageEntry] : [imageEntry];
}
