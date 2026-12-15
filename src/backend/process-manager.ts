/**
 * Process manager — manages pi processes, one per pi agent session.
 *
 * Keyed by user + session file: a user can have many sessions running in
 * parallel (each its own pi RPC process), and every dashboard client talks
 * to whichever session it is viewing (routing via client-hub.ts).
 */

import { UserSession } from './user-session.js';
import { findSession } from '../shared/find-session.js';
import { readSessions } from './sessions.js';
import { getPiEnvDir } from './pi-env.js';
import { log } from './logger.js';
import type { SessionInfo } from './types.js';
import { readFileSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';

/** Spawn opts persisted per session file (in the user's pi env) so pi
 *  respawns (settings save, session restart, full autere restart) rebuild
 *  the session in the SAME workdir / docker sandbox work area. With opts
 *  only in memory, every getOrCreate that doesn't pass cwd/workdirs (all
 *  restart paths) respawns the session in the backend cwd instead. */
interface SpawnOpts {
  cwd?: string;
  workdirs?: string[];
  mountDockerSocket?: boolean;
  /** Model picked in autere ("provider/id") — reapplied on respawn so a
   *  restart never silently switches the session's model. */
  model?: string;
  /** Session label, persisted so a respawn of a still file-less session keeps
   *  its name (pi picks a fresh session id and would otherwise be nameless)
   *  and so the sandbox container can be named after it. */
  sessionName?: string;
}
const SPAWN_OPTS_FILE = 'spawn-opts.json';

/** Parsed spawn-opts per user, keyed by file mtime — the list route reads
 *  them for every session, and the session list is rebuilt on every change
 *  broadcast. Writing through saveSpawnOpts() refreshes this entry too. */
const spawnOptsCache = new Map<string, { mtimeMs: number; data: Record<string, SpawnOpts> }>();

function spawnOptsPath(user: string): string {
  return join(getPiEnvDir(user), SPAWN_OPTS_FILE);
}

function loadSpawnOpts(user: string): Record<string, SpawnOpts> {
  const file = spawnOptsPath(user);
  let mtimeMs: number;
  try { mtimeMs = statSync(file).mtimeMs; } catch { spawnOptsCache.delete(user); return {}; }
  const cached = spawnOptsCache.get(user);
  if (cached && cached.mtimeMs === mtimeMs) return cached.data;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf-8'));
    const data = raw && typeof raw === 'object' ? raw : {};
    spawnOptsCache.set(user, { mtimeMs, data });
    return data;
  } catch { return {}; }
}

/** Spawn opts of ONE session file (cached on the file's mtime). */
export function spawnOpts(user: string, sessionFile: string): SpawnOpts {
  return loadSpawnOpts(user)[sessionFile] || {};
}

function saveSpawnOpts(user: string, sessionFile: string, opts: SpawnOpts): void {
  try {
    const all = loadSpawnOpts(user);
    // Merge: callers persist partial updates (cwd/workdirs, model) and must
    // not wipe each other's fields.
    all[sessionFile] = { ...(all[sessionFile] ?? {}), ...opts };
    writeFileSync(spawnOptsPath(user), JSON.stringify(all, null, 2));
    spawnOptsCache.delete(user);
  } catch (err) {
    log.processMgr.warn?.(`Failed to persist spawn opts for (${user}): ${err}`);
  }
}


export interface ProcessManagerOptions {
  model?: string;
  args?: string[];
  idleTimeoutMs?: number;
  /** Whether a client without a session binding may fall back to its last session */
  resumeLastSession?: boolean;
}

export class ProcessManager {
  /** user → (session file → pi process for that session) */
  private sessions = new Map<string, Map<string, UserSession>>();
  /** Spawns in flight, keyed user::sessionFile — prevents double spawns */
  private starting = new Map<string, Promise<UserSession>>();
  /** Spawn options (provider/model/args) passed to every spawned pi */
  readonly spawnOptions: ProcessManagerOptions;
  private options: ProcessManagerOptions;
  private defaultIdleTimeoutMs: number;
  // Deferred pi restarts (settings saved while a turn was running), keyed
  // user::sessionFile. Each process applies its own restart at turn end.
  private pendingRestarts = new Set<string>();

  /** Queue a deferred settings restart for every STREAMING session process
   *  of the user (idle ones are restarted immediately by the caller) — each
   *  applies when its own current turn ends; restarting mid-turn kills it. */
  queueRestart(user: string): void {
    const map = this.sessions.get(user);
    if (!map) return;
    for (const [sessionFile, session] of map) {
      if (!session.restartable) continue;
      if (session.state.sessionState.isStreaming || session.state.sessionState.compacting) {
        this.pendingRestarts.add(`${user}::${sessionFile}`);
      }
    }
  }

  /** Whether login-time fallback may resume the auth session's last pi session */
  readonly resumeLastSession: boolean;

  constructor(options: ProcessManagerOptions = {}) {
    this.options = options;
    this.spawnOptions = options;
    this.defaultIdleTimeoutMs = options.idleTimeoutMs || 30 * 60 * 1000; // 30 min default
    this.resumeLastSession = options.resumeLastSession !== false;
  }

  /**
   * Get the running process for a session file, or spawn one bound to it.
   * sessionFile=null spawns a fresh session (pi picks id/file; the entry is
   * filed under the resolved file once start() completes).
   */
  async getOrCreate(user: string, sessionFile: string | null, opts: { cwd?: string; workdirs?: string[]; mountDockerSocket?: boolean; sessionName?: string } = {}): Promise<UserSession> {
    if (sessionFile) {
      const existing = this.sessions.get(user)?.get(sessionFile);
      if (existing && existing.isRunning) {
        existing.touch();
        return existing;
      }
      if (existing) this.sessions.get(user)!.delete(sessionFile);
    }

    // Concurrent callers (e.g. two tabs bootstrapping the same session) must
    // share one spawn — otherwise two pi processes race for the session. A
    // brand-new session has no identity yet, so every caller gets its own key
    // (two New Session requests must create two sessions, not share one).
    const k = sessionFile ? `${user}::${sessionFile}` : `${user}::new::${randomUUID()}`;
    const inFlight = this.starting.get(k);
    if (inFlight) return inFlight;

    const promise = (async () => {
      // Restart paths don't pass cwd/workdirs — inherit the persisted ones
      // so a sandboxed session respawns in the same work area (docker mounts
      // are planned from exactly these fields in UserSession).
      const saved = sessionFile ? loadSpawnOpts(user)[sessionFile] : undefined;
      const session = new UserSession(user, sessionFile, {
        // A persisted model means the user picked one for this session: let
        // pi restore it from the session file instead of forcing the
        // deployment default (AUTERE_MODEL) on every respawn.
        model: saved?.model ? undefined : this.options.model,
        args: this.options.args,
        cwd: opts.cwd ?? saved?.cwd,
        workdirs: opts.workdirs ?? saved?.workdirs,
        mountDockerSocket: opts.mountDockerSocket ?? saved?.mountDockerSocket,
        sessionName: opts.sessionName ?? saved?.sessionName,
      }, this.defaultIdleTimeoutMs, {
        onModelChanged: (file, model) => saveSpawnOpts(user, file, { model: `${model.provider}/${model.id}` }),
      });

      session.onIdle(() => {
        const file = session.routedSessionFile();
        // A leaked instance (an earlier spawn the map no longer holds) must
        // only reap itself — it never sees the live process's RPC events, so
        // its idle timer would otherwise terminate a session that is working.
        const current = file ? this.sessions.get(user)?.get(file) : undefined;
        if (current && current !== session) {
          log.processMgr.info(`Idle timeout on a superseded session instance (${user}), stopping it only`);
          session.stop().catch(() => {});
          return;
        }
        if (session.isBusy) {
          session.touch();
          return;
        }
        log.processMgr.info(`Idle timeout, terminating session process (${user}, ${file ? file.slice(-20) : 'new'})`);
        this.terminate(user, file);
      });

      // Deferred settings restart: applied when the current turn ends —
      // restarting mid-turn would kill an active session. Fires on the first
      // turn end after queueing, BEFORE any new turn can start.
      session.onTurnEnd = () => {
        const key = `${user}::${session.routedSessionFile()}`;
        if (!this.pendingRestarts.delete(key)) return;
        log.processMgr.info(`Applying deferred settings restart for session (${user})`);
        this.terminate(user, session.routedSessionFile())
          .then(() => this.getOrCreate(user, session.routedSessionFile()))
          .catch((err) => log.processMgr.error(`Deferred settings restart failed: ${err}`));
      };

      try {
        // Startup watchdog: pi waits on its provider/router at spawn — when
        // that is wedged (hung upstream), start() must not hold the in-flight
        // spawn lock forever (every later getOrCreate for the session would
        // hang with it). Kill the straggler and fail fast instead.
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          watchdog = setTimeout(() => reject(new Error('pi RPC startup timeout (90s) — provider may be wedged')), 90_000);
          watchdog.unref?.();
        });
        try {
          await Promise.race([session.start(), timeout]);
        } finally {
          if (watchdog) clearTimeout(watchdog);
        }

        // pi restores the session's own model_change; if that failed (provider
        // auth unavailable) or the file disagrees, reapply the persisted model.
        // A model that is gone stays on pi's choice rather than blocking spawn.
        // MUST run after start(): waitForModel polls the RPC process, which
        // does not exist before it.
        const want = saved?.model;
        if (want && sessionFile) {
          const slash = want.indexOf('/');
          const provider = slash > 0 ? want.slice(0, slash) : '';
          const id = slash > 0 ? want.slice(slash + 1) : want;
          const current = session.state.sessionState?.model;
          if (provider && (!current || current.provider !== provider || current.id !== id)) {
            try {
              if (await session.waitForModel(provider, id)) await session.setSessionModel(provider, id);
            } catch (err: any) {
              log.processMgr.warn(`Could not restore model ${want} for ${user}: ${err?.message || err}`);
            }
          }
        }
      } catch (err) {
        log.processMgr.error(`Failed to start pi process for session (${user}):`, err);
        session.stop().catch(() => {});
        throw err;
      }

      let map = this.sessions.get(user);
      if (!map) {
        map = new Map();
        this.sessions.set(user, map);
      }
      // Fresh spawn: file pi's session under its resolved session file;
      // keep the first entry if an older process already holds it.
      const resolvedFile = session.routedSessionFile();
      if (resolvedFile) {
        // Pin the model every session starts with, so a later respawn keeps
        // it even if AUTERE_MODEL or the provider defaults change.
        if (!saved?.model) {
          const m = session.state.sessionState?.model;
          if (m?.provider && m?.id) saveSpawnOpts(user, resolvedFile, { model: `${m.provider}/${m.id}` });
        }
        // Remember creation-time spawn opts (New Session modal) so restarts
        // keep the same workdir. Only persisted when the caller supplied them.
        if (opts.cwd || opts.workdirs) saveSpawnOpts(user, resolvedFile, { cwd: opts.cwd, workdirs: opts.workdirs });
        if (opts.sessionName) saveSpawnOpts(user, resolvedFile, { sessionName: opts.sessionName });
        const dupe = map.get(resolvedFile);
        if (dupe && dupe !== session) {
          if (dupe.isRunning) {
            // Another process won the race — stop this redundant one.
            session.stop().catch(() => {});
            return dupe;
          }
          // A leaked instance from an earlier spawn still holds its own idle
          // timer; left alive it would terminate this process by file later.
          dupe.stop().catch(() => {});
        }
        map.set(resolvedFile, session);
      }
      return session;
    })();

    this.starting.set(k, promise);
    try {
      return await promise;
    } finally {
      this.starting.delete(k);
    }
  }

  /** Get an existing running process for a session file */
  get(user: string, sessionFile: string | null): UserSession | undefined {
    if (!sessionFile) return undefined;
    const session = this.sessions.get(user)?.get(sessionFile);
    return session && session.isRunning ? session : undefined;
  }

  /**
   * Register a process another owner (scheduler task runs) spawned and
   * manages: it lists/streams like any session, but the owner stops it and
   * calls release() — terminate() would resurrect it via getOrCreate.
   */
  adopt(user: string, session: UserSession): void {
    const file = session.routedSessionFile();
    if (!file) return;
    let map = this.sessions.get(user);
    if (!map) {
      map = new Map();
      this.sessions.set(user, map);
    }
    map.set(file, session);
  }

  /** Detach an adopted session after its owner stopped it */
  release(user: string, session: UserSession): void {
    const file = session.routedSessionFile();
    const map = this.sessions.get(user);
    if (map && file && map.get(file) === session) map.delete(file);
  }

  /** Any RUNNING pi process belonging to the user (settings model catalog) */
  runningForUser(user: string): UserSession | undefined {
    for (const session of this.sessions.get(user)?.values() ?? []) {
      if (session.isRunning) return session;
    }
    return undefined;
  }

  /** Terminate one session's process (no-op when not running) */
  async terminate(user: string, sessionFile: string | null): Promise<void> {
    const map = this.sessions.get(user);
    if (!map || !sessionFile) return;
    const session = map.get(sessionFile);
    if (!session) return;
    map.delete(sessionFile);
    await session.stop();
  }

  /** Terminate every process of a user (user deleted / shutdown) */
  async terminateByUser(user: string): Promise<void> {
    this.sessionsDiskCache.delete(user);
    spawnOptsCache.delete(user);
    const map = this.sessions.get(user);
    if (!map) return;
    this.sessions.delete(user);
    await Promise.all([...map.values()].map((session) => session.stop()));
  }

  /** Terminate all processes (shutdown) */
  async terminateAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((user) => this.terminateByUser(user)));
  }

  /** All running session processes (for periodic broadcasts) */
  allSessions(): UserSession[] {
    const out: UserSession[] = [];
    for (const map of this.sessions.values()) {
      for (const session of map.values()) {
        if (session.isRunning) out.push(session);
      }
    }
    return out;
  }

  /**
   * Refresh the user's session list from disk (their pi env sessions dir).
   * Stamps live flags from the running processes and keeps in-memory entries
   * for brand-new sessions whose files don't exist on disk yet (pi only
   * writes the file on the first message) while at least one client views
   * them or their process is running.
   */
  refreshSessions(user: string, viewed: Set<string | null>): SessionInfo[] {
    const fresh = this.readSessionsForUser(user);
    const diskIds = new Set(fresh.map(s => s.sessionFile));
    const map = this.sessions.get(user);
    const synthetic: SessionInfo[] = [];
    for (const session of map?.values() || []) {
      const file = session.routedSessionFile();
      if (!file || diskIds.has(file)) continue;
      const info = this.syntheticInfo(session);
      if (info) synthetic.push(info);
    }
    // A session whose process died before its file was written, but that a
    // client still views (e.g. just-created, zero messages) — keep listing
    // it so the UI doesn't lose its current entry mid-view.
    for (const s of this.syntheticCache.get(user)?.values() || []) {
      if (!diskIds.has(s.sessionFile) && viewed.has(s.sessionFile) && !synthetic.some((x) => x.sessionFile === s.sessionFile)) {
        synthetic.push({ ...s });
      }
    }
    return [...synthetic, ...fresh];
  }

  /** Cache of file-less session infos per user (survives process restarts) */
  private syntheticCache = new Map<string, Map<string, SessionInfo>>();

  /** Build/lookup a SessionInfo for a session with no file on disk yet */
  private syntheticInfo(session: UserSession): SessionInfo | null {
    const file = session.routedSessionFile();
    if (!file) return null;
    const st = session.state.sessionState;
    const info: SessionInfo = {
      id: st.sessionId || file.replace(/\.jsonl$/, '').split('/').pop() || file,
      sessionFile: file,
      sessionName: st.sessionName || null,
      parentSession: null,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      cwd: null,
    };
    let cache = this.syntheticCache.get(session.user);
    if (!cache) {
      cache = new Map();
      this.syntheticCache.set(session.user, cache);
    }
    const prev = cache.get(file);
    // Keep createdAt/lastActivity stable across calls (they are the creation
    // time): a ticking timestamp would make the identical session list look
    // changed on every broadcast pass.
    const merged = prev ? { ...prev, sessionName: info.sessionName ?? prev.sessionName } : info;
    cache.set(file, merged);
    return { ...merged };
  }

  /** Invalidate a synthetic entry once its file exists on disk */
  private pruneSynthetic(user: string, sessionFile: string): void {
    this.syntheticCache.get(user)?.delete(sessionFile);
  }

  /**
   * Sessions list for the user, with live flags: active (process running)
   * and streaming (its turn is in flight). Disk entries carry the flags;
   * synthetic (file-less) entries are always active.
   */
  /** Persist spawn opts for a session file without touching running processes */
  persistSpawnOpts(user: string, sessionFile: string, opts: SpawnOpts): void {
    saveSpawnOpts(user, sessionFile, opts);
  }

  /**
   * Replace a session's workdirs (admin action from the Sessions view):
   * re-persist spawn opts, terminate the (idle!) pi process and respawn it
   * so the new work roots/sandbox mounts take effect. Returns the fresh
   * session. Caller validates workdirs + admin role + idle state.
   */
  async setWorkdirs(user: string, sessionFile: string, workdirs: string[]): Promise<UserSession> {
    const saved = spawnOpts(user, sessionFile);
    // A file-less session is recreated from scratch by the respawn below; keep
    // its label (live state is fresher than the persisted spawn opts).
    const sessionName = this.sessions.get(user)?.get(sessionFile)?.state.sessionState.sessionName || saved.sessionName;
    saveSpawnOpts(user, sessionFile, {
      cwd: workdirs[0] ?? saved.cwd,
      workdirs,
      mountDockerSocket: saved.mountDockerSocket,
      ...(sessionName ? { sessionName } : {}),
    });
    await this.terminate(user, sessionFile);
    return this.getOrCreate(user, sessionFile);
  }

  listSessions(user: string, viewed: Set<string | null>): SessionInfo[] {
    const map = this.sessions.get(user);
    const sessions = this.refreshSessions(user, viewed);
    const savedOpts = loadSpawnOpts(user);
    for (const s of sessions) {
      const session = map?.get(s.sessionFile);
      // isRunning check: a pi process that died (crash/OOM) must not keep
      // the session flagged active/streaming — get() already filters it.
      const running = !!session && session.isRunning;
      s.active = running || this.syntheticCache.get(user)?.has(s.sessionFile) || false;
      s.streaming = running ? session!.state.sessionState.isStreaming || session!.state.sessionState.compacting : false;
      s.compacting = running && session!.state.sessionState.compacting;
      // Spawn opts supply the workdirs (live process takes precedence) —
      // the Sessions view edits them for the current session.
      const savedDirs = running ? [] : (savedOpts[s.sessionFile]?.workdirs ?? []);
      s.workdirs = running
        ? (session!.rpc.getWorkdirs().length ? session!.rpc.getWorkdirs() : undefined)
        : (savedDirs.length ? [...savedDirs] : undefined);
    }
    return sessions;
  }

  /** Resolve a session (by id or alias) from the user's list */
  findSession(user: string, sessionId: string, viewed: Set<string | null>) {
    return findSession(sessionId, this.listSessions(user, viewed));
  }


  private sessionsDiskCache = new Map<string, { at: number; list: SessionInfo[] }>();
  private static readonly SESSIONS_DISK_TTL_MS = 250;

  readSessionsForUser(user: string): SessionInfo[] {
    const cached = this.sessionsDiskCache.get(user);
    if (cached && Date.now() - cached.at < ProcessManager.SESSIONS_DISK_TTL_MS) {
      return cached.list.map((s) => ({ ...s }));
    }
    const fresh = readSessions(user);
    for (const s of fresh) this.pruneSynthetic(user, s.sessionFile);
    this.sessionsDiskCache.set(user, { at: Date.now(), list: fresh.map((s) => ({ ...s })) });
    return fresh;
  }
}