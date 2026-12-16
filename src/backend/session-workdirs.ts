import { homedir } from 'os';
import { join } from 'path';
import { resolveInRoots } from './files.js';

/** Workdirs for an agent-created session: only the requesting session's
 *  existing workdirs (or a subset) are allowed, so an agent cannot widen its
 *  sandbox or mount new host directories. Omit/empty inherits all. */
export function workdirsForActor(
  user: string,
  requested: unknown[],
  actorWorkdirs: string[],
): { workdirs?: string[]; error?: string; status?: number } {
  if (requested.length === 0) {
    return { workdirs: actorWorkdirs.length ? [...actorWorkdirs] : undefined };
  }
  const out: string[] = [];
  for (const item of requested) {
    let wd = typeof item === 'string' ? item.trim() : '';
    if (!wd) return { error: 'workdir must not be empty', status: 400 };
    if (wd.startsWith('~/') || !wd.startsWith('/')) wd = join(homedir(), wd.replace(/^~\/?/, ''));
    const target = resolveInRoots(user, wd);
    if ('error' in target) return { error: `workdir ${wd}: ${target.error}`, status: target.status };
    if (!actorWorkdirs.includes(target.abs)) {
      return { error: `workdir ${target.abs} is not one of the requesting session's workdirs`, status: 403 };
    }
    if (!out.includes(target.abs)) out.push(target.abs);
  }
  return { workdirs: out };
}
