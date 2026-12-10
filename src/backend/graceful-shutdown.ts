/**
 * Graceful shutdown: tell mid-turn sessions the harness is going away, and
 * after the restart tell them they may continue.
 *
 * The stop notice is best-effort — a steer lives in pi's memory and the
 * process is killed moments later, so it only reaches the agent when a tool
 * boundary arrives in time. The RECORD is written before anything waits and
 * is the actual guarantee: every session that was mid-turn at SIGTERM gets
 * the resume prompt at the next boot.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AUTERE_DIR } from './constants.js';
import { log } from './logger.js';
import { listUsers } from './users.js';

export const SHUTDOWN_STATE_FILE = join(AUTERE_DIR, 'shutdown-state.json');

export const STOP_TEXT =
  'Autere is shutting down. Stop your current work at a safe point — finish or abandon the step in progress — and leave things in a state you can pick up again. You will be told to continue after the restart.';
export const RESUME_TEXT =
  'Autere was shut down while you were working and has restarted. Continue the work from where the interrupted turn left off; re-check anything that step may have changed before relying on it.';

/** A session that was mid-turn when autere went down. */
export interface InterruptedSession {
  user: string;
  sessionFile: string;
  sessionName?: string;
  at: number;
  /** Resume attempts made so far — a broken session is not retried forever */
  attempts?: number;
}

/** What a session must expose (UserSession satisfies it). */
export interface InterruptibleSession {
  user: string;
  isBusy: boolean;
  routedSessionFile(): string | null;
  state: { sessionState: { sessionName?: string | null } };
}

/** The parts of ProcessManager this module needs (checkable with a fake). */
export interface SessionRuntime {
  rpc: { steer(text: string): Promise<void>; prompt(text: string): Promise<void> };
  addUserEntry(text: string): boolean;
}
export interface ProcessManagerLike {
  allSessions(): InterruptibleSession[];
  get(user: string, sessionFile: string): SessionRuntime | undefined;
  getOrCreate(user: string, sessionFile: string): Promise<SessionRuntime>;
}

const MAX_RESUME_ATTEMPTS = 3;
const STOP_NOTICE_WAIT_MS = 3000;

/** Set by the SIGTERM path. A boot resume must never run (or keep running)
 *  once a shutdown has started: it would spawn a fresh pi process that the
 *  terminate pass may already have iterated past, and the process would
 *  linger instead of exiting. */
let stopping = false;

export function interruptedFrom(sessions: InterruptibleSession[], now = Date.now()): InterruptedSession[] {
  const out: InterruptedSession[] = [];
  for (const s of sessions) {
    if (!s.isBusy) continue;
    const file = s.routedSessionFile();
    if (!file) continue; // brand-new session: pi never wrote a file to resume
    const name = s.state?.sessionState?.sessionName;
    out.push({ user: s.user, sessionFile: file, at: now, ...(name ? { sessionName: name } : {}) });
  }
  return out;
}

function writeState(records: InterruptedSession[]): void {
  const tmp = `${SHUTDOWN_STATE_FILE}.tmp`;
  try {
    mkdirSync(dirname(SHUTDOWN_STATE_FILE), { recursive: true });
    writeFileSync(tmp, JSON.stringify(records, null, 2));
    renameSync(tmp, SHUTDOWN_STATE_FILE);
  } catch (err) {
    log.shutdown.error(`failed to write ${SHUTDOWN_STATE_FILE}: ${err}`);
  }
}

/** Read the record and remove it — a later crash must not replay it. */
function takeState(): InterruptedSession[] {
  let raw: string;
  try { raw = readFileSync(SHUTDOWN_STATE_FILE, 'utf-8'); } catch { return []; }
  try { rmSync(SHUTDOWN_STATE_FILE, { force: true }); } catch { /* best effort */ }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((r: any) => r && typeof r.user === 'string' && typeof r.sessionFile === 'string');
  } catch (err) {
    log.shutdown.error(`ignoring unreadable ${SHUTDOWN_STATE_FILE}: ${err}`);
    return [];
  }
}

/** Mark the process as going down (called first by the SIGTERM path). */
export function beginShutdown(): void {
  stopping = true;
}

/** Snapshot the user's mid-turn sessions and persist them BEFORE anything waits. */
export function recordInterruptedSessions(pm: ProcessManagerLike): InterruptedSession[] {
  const records = interruptedFrom(pm.allSessions());
  if (records.length === 0) return records; // nothing to resume: leave no file
  writeState(records);
  log.shutdown.info(`recorded ${records.length} mid-turn session(s) for resume after restart`);
  return records;
}

/** Best-effort stop notice; never holds shutdown past `waitMs`. */
export async function notifyShutdown(records: InterruptedSession[], pm: ProcessManagerLike, waitMs = STOP_NOTICE_WAIT_MS): Promise<void> {
  const sends: Promise<unknown>[] = [];
  for (const rec of records) {
    const session = pm.get(rec.user, rec.sessionFile);
    if (!session) continue;
    sends.push(session.rpc.steer(STOP_TEXT).catch((err) => {
      log.shutdown.warn(`stop notice failed (${rec.user}, ${rec.sessionName || rec.sessionFile}): ${err}`);
    }));
  }
  if (sends.length === 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs);
    void Promise.allSettled(sends).then(() => { clearTimeout(timer); resolve(); });
  });
}

/** Re-prompt the sessions recorded by the previous process. Non-blocking for the caller. */
export async function resumeInterruptedSessions(pm: ProcessManagerLike): Promise<void> {
  if (stopping) return;
  const records = takeState();
  if (records.length === 0) return;
  const users = new Set(listUsers().map((u) => u.username));
  const remaining: InterruptedSession[] = [];
  log.shutdown.info(`resuming ${records.length} interrupted session(s)`);
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (stopping) {
      // Shutdown started mid-resume: keep the untouched tail for next boot.
      remaining.push(...records.slice(i));
      break;
    }
    const label = `${rec.user}, ${rec.sessionName || rec.sessionFile}`;
    if (!existsSync(rec.sessionFile)) {
      log.shutdown.warn(`skip resume — session file is gone: ${label}`);
      continue;
    }
    if (!users.has(rec.user)) {
      log.shutdown.warn(`skip resume — user no longer exists: ${label}`);
      continue;
    }
    try {
      const session = await pm.getOrCreate(rec.user, rec.sessionFile);
      if (stopping) {
        // Shutdown raced the spawn; terminateAll reaps it, keep the record.
        remaining.push(rec);
        break;
      }
      await session.rpc.prompt(RESUME_TEXT);
      session.addUserEntry(RESUME_TEXT);
      log.shutdown.info(`resumed: ${label}`);
    } catch (err) {
      const attempts = (rec.attempts ?? 0) + 1;
      log.shutdown.error(`resume failed (attempt ${attempts}) for ${label}: ${err}`);
      if (attempts < MAX_RESUME_ATTEMPTS) remaining.push({ ...rec, attempts });
    }
  }
  if (remaining.length > 0) writeState(remaining);
}
