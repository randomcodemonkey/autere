/**
 * Session retention: archive sessions that have been idle longer than the
 * user's retention window by moving their files into the env's
 * deleted-sessions dir — exactly what a manual delete does (nothing is
 * destroyed, the files are just no longer listed).
 */
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'fs';
import { basename, join } from 'path';
import { getPiEnvDir } from './pi-env.js';
import { log } from './logger.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Session id of a pi session file: "<timestamp>_<id>.jsonl". */
export function sessionIdFromFile(file: string): string {
  const name = basename(file).replace(/\.jsonl$/, '');
  const at = name.lastIndexOf('_');
  return at === -1 ? name : name.slice(at + 1);
}

/**
 * Move every session file older than `days` into the env's deleted-sessions
 * dir. Files in `skip` (live pi processes, sessions a client is viewing) are
 * left alone. Returns the ids of the archived sessions.
 */
export function archiveOldSessions(user: string, days: number, skip: Set<string> = new Set()): string[] {
  const envDir = getPiEnvDir(user);
  const root = join(envDir, 'sessions');
  if (!existsSync(root)) return [];
  const cutoff = Date.now() - Math.max(1, days) * DAY_MS;
  const deletedDir = join(envDir, 'deleted-sessions');
  const archived: string[] = [];

  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      log.sessions.error(`retention: cannot read ${dir}:`, err);
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.name.endsWith('.jsonl') || skip.has(path)) continue;
      try {
        if (statSync(path).mtimeMs >= cutoff) continue;
        mkdirSync(deletedDir, { recursive: true });
        renameSync(path, join(deletedDir, entry.name));
        archived.push(sessionIdFromFile(path));
      } catch (err) {
        log.sessions.error(`retention: cannot archive ${path}:`, err);
      }
    }
  };

  walk(root);
  return archived;
}
