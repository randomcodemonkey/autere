/**
 * Per-user session management.
 *
 * Each UserSession encapsulates a pi RPC process, its state,
 * event handlers, and SSE clients for a single authenticated user.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { basename, join } from 'path';
import { createHash } from 'crypto';
import { MonitorRpcClient, type RpcClientOptions, type RpcImage } from './rpc-client.js';
import { readSessionUsage, scopeModelsForSession, markDefaultModel } from './utils.js';
import { autoSessionName } from '../shared/format.js';
import { log, userLog } from './logger.js';
import { ensurePiEnv, ensureSandboxHomeVolume, ensureSandboxGitconfig, ensureVolumeSubpaths, planSandboxMounts, prepareSandboxEnvDir, resolveSandboxImage, sandboxSharedEnv, DEFAULT_SANDBOX_IMAGE } from './pi-env.js';
import { getUserMountDockerSocket } from './users.js';
import { getEditIgnorePaths, getHistoryLimit, getTurnEndNotifyMinMinutes, getImagePreviewQuality, getImageStreamFix, getSendImagesToChatModel, getShowReadImages, getUserSetting, getTokenPricing, getRatesForModel, computeTokenCost, writeReserveTokensConfig, writeSummaryPromptConfig, annotateContextUsage } from './user-settings.js';
import { deliverToSession } from './client-hub.js';
import { createSessionStub } from './sessions.js';
import { getActivePersona } from './personas.js';
import {
  isRmCommand,
  extractRmPaths,
  formatToolResult,
  splitImageEntry,
  readMessageEntries,
  lastAssistantModel,
  buildStreamHistoryFromMessages,
  msgText,
  accumulateUsage,
  extractImages,
} from './stream-history.js';
import { formatToolArgs } from '../shared/format.js';
import { ToolArgStream, partialToolArgs, toolCallPreview, openToolArg } from './toolcall-args.js';
import { basePromptText, streamRoleForUserText } from '../shared/format.js';
import { clipNotification, shouldNotifyAllDone, workedLongEnough } from '../shared/notifications.js';
import { cleanProviderError } from './error-text.js';
import { annotateRawUserMessages, authorForText, removeUserAuthor } from './session-room.js';

/** Sandbox spawn options for a (user, cwd, workdirs) spawn — shared by
 *  interactive sessions AND scheduled-task runs so both inherit the same
 *  environment. Workdirs request sandboxing explicitly, even when the
 *  user's sandbox setting is off. Returns {} for host spawns. */
export function sandboxSpawnOptions(user: string, piEnvDir: string, cwd: string | undefined, workdirs: string[] | undefined, mountDockerSocket = false): Partial<RpcClientOptions> {
  let image = resolveSandboxImage(user, getUserSetting(user, 'piSandboxImage', ''), process.env.AUTERE_SANDBOX_IMAGE);
  if (!image && workdirs?.length) {
    image = process.env.AUTERE_SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE;
    if (/^(off|none|disabled)$/i.test(image)) image = '';
  }
  if (!image) return {};
  // Sandbox startup: copy the master agent dir's shared pieces (skills,
  // extensions, bin, tmp) into the env dir so nothing outside the env dir
  // and the work area needs to be mounted, then plan the mounts. Spawns
  // run with the backend's cwd, translated by planSandboxMounts into the
  // container's $HOME/work/... layout.
  prepareSandboxEnvDir(piEnvDir);
  const homeVolume = ensureSandboxHomeVolume(user, image);
  ensureSandboxGitconfig(homeVolume, image);
  const plan = planSandboxMounts(user, cwd || process.cwd(), piEnvDir, homeVolume, workdirs);
  ensureVolumeSubpaths(plan.mounts, image);
  return { sandboxImage: image, sandboxMounts: plan.mounts, sandboxWorkingDir: plan.cwd, sandboxEnv: sandboxSharedEnv(), sandboxDockerSocket: mountDockerSocket && getUserMountDockerSocket(user) };
}
import { sendNotification } from './notifications.js';
import { API } from '../shared/api-paths.js';

type QueuedMessage = { text: string; images?: RpcImage[]; id?: string; author?: string };

export interface QueuedEntry { id: string; text: string; author?: string | null }
interface PendingMeta { id: string; text: string; author: string | null; type: 'steer' | 'followUp'; images?: RpcImage[] }

// ── Per-user state types ──

export interface UserSessionState {
  sessionState: any;
  sessionStats: any;
  activeTools: Map<string, any>;
  /** Tool calls whose arguments the model is still writing */
  toolArgs: ToolArgStream;
  /** Extension UI dialogs pi is blocked on, keyed by request id */
  pendingUi: Map<string, any>;
  recentTools: any[];
  availableModels: any[];
  extensionsState: any[];
  currentStreamText: string;
  /** Chars of the current block already delivered as stream_delta since the
   *  last full snapshot (see STREAM_SNAPSHOT_CHARS) */
  sentText: number;
  /** Offset of the current text block inside currentStreamText (interleaved
   *  thinking splits one message into several text blocks) */
  textBlockStart: number;
  activeAssistantId: string | null;
  activeThinkingId: string | null;
  currentThinkingText: string;
  /** Same accounting for the thinking block */
  sentThinking: number;
  isThinking: boolean;
}

function createInitialState(owner: string): UserSessionState {
  return {
    sessionState: {
      owner,
      model: null,
      thinkingLevel: 'off',
      isStreaming: false,
      messageCount: 0,
      requestCount: 0,
      pendingMessageCount: 0,
      sessionFile: null,
      sessionId: null,
      sessionName: null,
      connected: false,
      startTime: Date.now(),
      compacting: false,
      /** Persona bound to the current session ({ id, name }) — null when none */
      persona: null,
      // Set by /api/abort-compaction, consumed by the late compact()
      // rejection: user-initiated aborts surface as a chat notice, not an
      // error popup (shared per-session, so every client is covered).
      compactionAborted: false,
      steerPending: 0,
      followUpPending: 0,
      steerQueue: [],
      followUpQueue: [],
    },
    sessionStats: {
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0,
      contextUsage: null,
    },
    activeTools: new Map(),
    toolArgs: new ToolArgStream(),
    pendingUi: new Map(),
    recentTools: [],
    availableModels: [],
    extensionsState: [],
    currentStreamText: '',
    sentText: 0,
    textBlockStart: 0,
    activeAssistantId: null,
    activeThinkingId: null,
    currentThinkingText: '',
    sentThinking: 0,
    isThinking: false,
  };
}

// ── UserSession ──

/** Let queue_update land and a queued message start before judging "nothing
 *  left to do"; a turn-end notification for the same moment dedupes it. */
const ALL_DONE_SETTLE_MS = 3000;
const TURN_END_DEDUPE_MS = 15_000;

export interface UserSessionOptions {
  /** Auto-name a brand-new session "[ui] - <date>" on start (default true).
   *  Externally-owned sessions (scheduler runs) name themselves. */
  autoName?: boolean;
  /** Whether a settings save may restart this process (default true).
   *  Scheduler-owned runs must never be restarted mid-run. */
  restartable?: boolean;
  /** Persist the model the user picked, so respawns keep it. */
  onModelChanged?: (sessionFile: string, model: { provider: string; id: string }) => void;
}

/** Queued prompt texts as the user typed them (attachment notes stripped) */
function queuedTexts(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.filter((t): t is string => typeof t === 'string').map(basePromptText);
}

export class UserSession {
  /** The user this session (and its pi env) belongs to */
  readonly user: string;
  /** Session file this process is bound to (null until pi reports a fresh session) */
  sessionFile: string | null;
  /** Chat history buffer size (messages) — from the user's settings */
  readonly historyLimit: number;
  /** False for processes another owner (scheduler) manages and stops itself */
  readonly restartable: boolean;
  private readonly autoNameSession: boolean;
  readonly rpc: MonitorRpcClient;
  readonly state: UserSessionState;
  // Stream-health tracking: a turn whose provider stream hangs (upstream stall,
  // invalid JSON, dead socket) never emits message_end/turn_end/agent_end, so
  // the only trace would be a truncated message in the UI. The stall watchdog
  // below turns that silence into a WARN in autere's logs.
  private lastRpcEventAt: number = 0;
  private stallWarned: boolean = false;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  // Stream history buffer for THIS session — one process, one session.
  private historyBuf: any[] = [];
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivity: number = Date.now();
  private _idleTimeoutMs: number;
  private _onIdle: (() => void) | null = null;

  /** Whether this process was launched with --session pointing at an existing session */
  private resumedExistingSession: boolean;
  /** Session file pi was spawned with (--session) — used to seed UI state before pi finishes loading it */
  private resumedSessionFile: string | null = null;

  /** This user's pi environment dir (images extracted from history land here) */
  private piEnvDir!: string;
  /** Cumulative session cost (pi-reported + fallback-priced + image ops) */
  private sessionCost = 0;

  /**
   * Set the session cost total (e.g. computed from session-file usage on
   * switch/reload). Keeps the live accumulator in sync so the next streamed
   * message CONTINUES from this value instead of resetting to it.
   */
  setCostTotal(cost: number): void {
    this.sessionCost = cost;
    this.state.sessionStats.cost = cost;
  }

  /**
   * Cost of one assistant message: pi's own figure when it could price the
   * model (its baked-in catalog), else the user's configured rates for the
   * actual model id, else the user's default rates. Adds to the cumulative
   * session total and broadcasts it.
   */
  private accumulateMessageCost(modelId: string | undefined, usage: any): void {
    let msgCost = 0;
    const piCost = Number(usage?.cost?.total);
    if (Number.isFinite(piCost) && piCost > 0) {
      msgCost = piCost; // pi catalog price
    } else {
      const pricing = getTokenPricing(this.user);
      if (pricing) {
        const rates = getRatesForModel(pricing, modelId);
        if (rates) msgCost = computeTokenCost(usage || {}, rates);
      }
    }
    if (msgCost > 0) {
      this.sessionCost += msgCost;
      this.state.sessionStats.cost = this.sessionCost;
      this.broadcast({ type: 'stats', data: { ...this.state.sessionStats } });
    }
  }

  /** Add the configured flat cost for a completed image tool call */
  private accumulateImageCost(toolName: string): void {
    if (toolName !== 'generate_image' && toolName !== 'edit_image') return;
    const pricing = getTokenPricing(this.user);
    if (!pricing || pricing.image === undefined) return;
    this.sessionCost += pricing.image;
    this.state.sessionStats.cost = this.sessionCost;
    this.broadcast({ type: 'stats', data: { ...this.state.sessionStats } });
  }

  constructor(user: string, sessionFile: string | null, rpcOptions: { provider?: string; model?: string; args?: string[]; cwd?: string; workdirs?: string[]; mountDockerSocket?: boolean; sessionName?: string }, idleTimeoutMs: number = 30 * 60 * 1000, opts: UserSessionOptions = {}) {
    this.user = user;
    this.sessionFile = sessionFile;
    this.autoNameSession = opts.autoName !== false;
    this.restartable = opts.restartable !== false;
    this.onModelChanged = opts.onModelChanged;
    // Chat history buffer size (messages). Settings saves restart the pi
    // process, so snapshotting here always reflects the current setting.
    this.historyLimit = getHistoryLimit(user);
    // Per-user pi environment: isolated agent dir (settings, sessions,
    // extension state) seeded from the global ~/.pi/agent as defaults.
    const piEnvDir = ensurePiEnv(user);
    this.piEnvDir = piEnvDir;
    // Reserve-context policy file for the pi-token-reserve extension — kept
    // current on every spawn so the extension always matches the setting.
    writeReserveTokensConfig(user, piEnvDir);
    // Same for the pi-compaction-prompt config (summary prompt + overrun guard).
    writeSummaryPromptConfig(user, piEnvDir);
    // Default: sandbox every session (autere sandbox image). Override via the
    // piSandboxImage setting, AUTERE_SANDBOX_IMAGE env (off/none/disabled
    // runs pi on the host).
    const sandbox = sandboxSpawnOptions(user, piEnvDir, rpcOptions.cwd, rpcOptions.workdirs, rpcOptions.mountDockerSocket === true);
    // Bind the process to its session: --session <file> when resuming, or a
    // brand-new session when sessionFile is null (auto-named in start()).
    const args = [...(rpcOptions.args || [])];
    this.resumedExistingSession = false;
    // pi writes a session file only with the first message, and opening a
    // missing --session path makes it invent a new id — which breaks the URL
    // and client of a still message-less session on every respawn (settings
    // save, workdir change, idle restart). Pin the id (and the label) by
    // writing the header pi would have written first.
    const spawnCwd = sandbox.sandboxImage
      ? (sandbox.sandboxWorkingDir || process.env.HOME || '/home/autere')
      : (rpcOptions.cwd || process.cwd());
    const stubbed = !!sessionFile && !existsSync(sessionFile) && createSessionStub(sessionFile, rpcOptions.sessionName ?? null, spawnCwd);
    if (sessionFile && !args.includes('--session') && !args.includes('--continue') && !args.includes('-c')) {
      args.push('--session', sessionFile);
      this.resumedExistingSession = true;
      this.resumedSessionFile = sessionFile;
    }
    // No stub (unparseable file name) → re-apply the label we know. An
    // existing session file stays authoritative over spawn opts (its
    // session_info may have been renamed/cleared).
    if (rpcOptions.sessionName && !stubbed && !(sessionFile && existsSync(sessionFile)) && !args.includes('--name') && !args.includes('-n')) {
      args.push('--name', rpcOptions.sessionName);
    }
    this.rpc = new MonitorRpcClient({
      ...rpcOptions, args, agentDir: piEnvDir,
      sessionFile,
      editIgnorePaths: getEditIgnorePaths(user),
      sendImagesToChatModel: getSendImagesToChatModel(user),
      imagePreviewQuality: getImagePreviewQuality(user),
      imageStreamFix: getImageStreamFix(user),
      ...sandbox,
    });
    this.state = createInitialState(user);
    this._idleTimeoutMs = idleTimeoutMs;
  }

  /** Set callback for when session goes idle */
  onIdle(cb: () => void) {
    this._onIdle = cb;
  }

  /** Settable by ProcessManager: fired when a turn ends (agent_end/
   * agent_settled) — used for deferred settings restarts. */
  onTurnEnd: (() => void) | null = null;

  /** A turn produced output since agent_start — gates the turn-end
   *  notification so agent_end/agent_settled never notify twice. */
  private turnActive = false;
  /** agent_start timestamp — what the turn-end minimum length is measured from */
  private turnStartedAt = 0;
  /** When the last turn-end notification was sent (all-done dedupe) */
  private lastTurnEndNotifyAt = 0;
  /** Start of the current quiet-to-quiet work block — what "All tasks
   *  completed" measures against the minimum length (turns that queue up
   *  behind each other are one block, not several). 0 = no block running. */
  private blockStartedAt = 0;
  private allDoneTimer: ReturnType<typeof setTimeout> | null = null;

  /** Mark activity and reset idle timer */
  touch() {
    this.lastActivity = Date.now();
    this.resetIdleTimer();
  }

  private resetIdleTimer() {
    if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
    this.cleanupTimer = setTimeout(() => {
      // Never kill a running turn: a timer armed before the turn started (and
      // never reset, e.g. a leaked duplicate instance) would otherwise stop
      // the pi process mid-stream — leaving a half-written session line.
      if (this.isBusy) {
        this.resetIdleTimer();
        return;
      }
      const idleSec = Math.round((Date.now() - this.lastActivity) / 1000);
      userLog(this.user).info(`Idle timeout (${idleSec}s since last activity), terminating pi process`);
      if (this.stallTimer) { clearInterval(this.stallTimer); this.stallTimer = null; }
      this._onIdle?.();
    }, this._idleTimeoutMs);
  }

  /**
   * Broadcast an SSE event to all clients viewing THIS session (the hub
   * routes by session file — clients viewing other sessions of the same
   * user are untouched, and no cross-process forwarding exists).
   */
  broadcast(data: any) {
    deliverToSession(this.user, this.state.sessionState.sessionId, this.routedSessionFile(), data);
    this.emitLocal(data);
  }

  /** Collab-sidecar key: the session file basename (stable across pi id
   *  drift), falling back to the current session id before a file exists. */
  collabSessionId(): string | null {
    const file = this.routedSessionFile();
    if (file) return basename(file, '.jsonl');
    return this.state.sessionState.sessionId || null;
  }

  /**
   * In-process listener for every broadcast event plus internal-only
   * lifecycle events (`turn_settled`). Used by the AG-UI adapter, which must
   * see events even when no dashboard client views this session. Returns an
   * unsubscribe function.
   */
  subscribe(listener: (event: any) => void): () => void {
    this.localListeners.add(listener);
    return () => { this.localListeners.delete(listener); };
  }

  private localListeners = new Set<(event: any) => void>();

  private emitLocal(event: any): void {
    for (const listener of this.localListeners) {
      try { listener(event); } catch (err) { log.userSession.error('local session listener failed:', err); }
    }
  }

  /**
   * Turn-end notification (Settings → Notifications): the first 256
   * characters of the last assistant message, subject = session name (id
   * when unnamed). Fire-and-forget — a push failure never disturbs the turn.
   */
  private notifyTurnEnd(): void {
    try {
      const s = this.state;
      const sessionId = s.sessionState.sessionId;
      if (!sessionId) return;
      // Minimum turn length: a short turn is noise, a long one is news.
      const minMinutes = getTurnEndNotifyMinMinutes(this.user);
      if (!workedLongEnough(minMinutes, Date.now() - this.turnStartedAt)) {
        log.userSession.forSession(sessionId).debug(
          `turn-end notification skipped — turn shorter than ${minMinutes} min`);
        return;
      }
      const buf = this.history();
      let text = '';
      for (let i = buf.length - 1; i >= 0; i--) {
        const e = buf[i];
        if (e.role === 'assistant' && e.text) { text = e.text; break; }
        if (e.role === 'user') break; // this turn produced no assistant text
      }
      if (!text) return;
      this.lastTurnEndNotifyAt = Date.now();
      void sendNotification(this.user, 'turnEnd', {
        title: s.sessionState.sessionName || sessionId,
        body: clipNotification(text),
        path: `session/${sessionId}`,
      }).catch((err) => log.userSession.forSession(sessionId).error('turn-end notification failed:', err));
    } catch (err) {
      log.userSession.error('turn-end notification failed:', err);
    }
  }

  /**
   * "All tasks completed" (Settings → Notifications): checked once the work
   * block has settled — no new turn, queues drained — so it reports "nothing
   * left running" rather than "one message done".
   */
  private scheduleAllDoneCheck(): void {
    if (this.allDoneTimer) clearTimeout(this.allDoneTimer);
    this.allDoneTimer = setTimeout(() => {
      this.allDoneTimer = null;
      this.notifyAllDone();
    }, ALL_DONE_SETTLE_MS);
  }

  private notifyAllDone(): void {
    try {
      const s = this.state;
      const sessionId = s.sessionState.sessionId;
      if (!sessionId) return;
      const st = s.sessionState;
      // Still busy → not quiet yet; the block continues and its next turn
      // end schedules the following check.
      if (this.turnActive || st.isStreaming || (st.steerPending || 0) > 0 || (st.followUpPending || 0) > 0) return;
      // The block is over either way — its length is the shared gate.
      const workedMs = Date.now() - (this.blockStartedAt || this.turnStartedAt);
      this.blockStartedAt = 0;
      const wanted = shouldNotifyAllDone(
        {
          workedMs,
          msSinceTurnEndNotify: this.lastTurnEndNotifyAt
            ? Date.now() - this.lastTurnEndNotifyAt
            : Number.POSITIVE_INFINITY,
        },
        { minMinutes: getTurnEndNotifyMinMinutes(this.user), dedupeMs: TURN_END_DEDUPE_MS },
      );
      if (!wanted) return;
      void sendNotification(this.user, 'allDone', {
        title: s.sessionState.sessionName || sessionId,
        body: 'All tasks completed — the session is idle with no pending messages.',
        path: `session/${sessionId}`,
      }).catch((err) => log.userSession.forSession(sessionId).error('all-done notification failed:', err));
    } catch (err) {
      log.userSession.error('all-done notification failed:', err);
    }
  }

  /** The session file events are routed by: spawn target or pi-reported. */
  routedSessionFile(): string | null {
    return this.sessionFile || this.state.sessionState.sessionFile || null;
  }

  /** Get the stream history buffer for this session */
  history(): any[] {
    return this.historyBuf;
  }

  /** Tool calls whose arguments are still streaming in */
  private get toolArgs(): ToolArgStream {
    return this.state.toolArgs;
  }

  /** Replace the stream history buffer for this session */
  setHistory(entries: any[]) {
    for (const e of entries) this.tagEntry(e);
    this.historyBuf = entries;
  }

  /** Monotonic id source for history entries (stable React keys client-side) */
  private entrySeq = 0;

  /** Assign a stable id to a history entry (idempotent) */
  private tagEntry(e: any): any {
    if (e && !e.id) e.id = `e${++this.entrySeq}`;
    // UI-only buffer: replace inline base64 images with on-disk refs so
    // stream_history broadcasts stay small. The history buffer exists only
    // to render the dashboard — pi's own session file keeps the originals.
    // Re-broadcasting multi-MB base64 on every history event caused backend
    // memory spikes and client jank. Files are content-hashed, so repeated
    // broadcasts of the same image cost nothing.
    if (e && Array.isArray(e.images) && e.images.some((img: any) => img?.data)) {
      e.images = e.images.map((img: any) => {
        if (!img?.data) return img;
        const ext = ((img.mimeType || 'image/png').split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'png';
        const hash = createHash('sha1').update(img.data).digest('hex').slice(0, 16);
        const name = `hist-${hash}.${ext}`;
        try {
          const file = join(this.piEnvDir, 'uploads', name);
          if (!existsSync(file)) {
            mkdirSync(join(this.piEnvDir, 'uploads'), { recursive: true });
            writeFileSync(file, Buffer.from(img.data, 'base64'));
          }
          return { mimeType: img.mimeType, url: API.images(name) };
        } catch (err) {
          log.userSession.error('failed to persist history image:', err);
          return { mimeType: img.mimeType, data: img.data }; // fall back to inline
        }
      });
    }
    return e;
  }

  /** This user's pi environment dir (used by the images API route) */
  getEnvDir(): string {
    return this.piEnvDir;
  }

  /**
   * Publish an image (already saved in uploads under a hist-* name) as a
   * first-class chat image entry — used for image_saved entries from
   * pi-images and for user attachments whose base64 is stripped before the
   * LLM context.
   */
  pushImageEntry(name: string, mimeType?: string): void {
    const imgEntry = this.tagEntry({
      role: 'image',
      text: '',
      streaming: false,
      timestamp: Date.now(),
      images: [{ mimeType: mimeType || 'image/png', url: API.images(name) }],
    });
    const buf = this.history();
    buf.push(imgEntry);
    this.broadcastHistoryUpsert([imgEntry]);
  }

  /** Publish a user-attached non-image file as a chat file card. */
  pushFileEntry(name: string, savedName: string, size: number, mimeType?: string): void {
    const fileEntry = this.tagEntry({
      role: 'file',
      text: '',
      streaming: false,
      timestamp: Date.now(),
      file: { name, savedName, size, mimeType },
    });
    const buf = this.history();
    buf.push(fileEntry);
    this.broadcastHistoryUpsert([fileEntry]);
  }

  /**
   * Record a just-sent user message in the history buffer and broadcast it
   * as a targeted upsert. This is what retires the client's optimistic
   * pending copy — pi does not emit message_end for user messages, so
   * without this the pending indicator would linger until turn end.
   */
  addUserEntry(text: string, queued = false, meta?: { id?: string; author?: string }): boolean {
    const buf = this.history();
    // pi's user-role message_end can beat the prompt RPC response back (respawn
    // latencies reorder them); its "pending copy missing" branch then re-appends
    // the entry first — pushing again here duplicates it in chat.
    const existing = [...buf].reverse().find((e: any) => e.role === 'user' && e.text === text);
    if (existing) {
      existing.pending = false;
      if (meta?.author && !existing.author) existing.author = meta.author;
      if (meta?.id && !existing.pendingId) existing.pendingId = meta.id;
      this.broadcastHistoryUpsert([existing]);
      return false; // already in the buffer — nothing appended
    }
    const entry = this.tagEntry({
      role: streamRoleForUserText(text),
      text,
      streaming: false,
      timestamp: Date.now(),
      ...(meta?.author ? { author: meta.author } : {}),
      ...(meta?.id ? { pendingId: meta.id } : {}),
      ...(queued ? { pending: true } : {}),
    });
    buf.push(entry);
    this.broadcastHistoryUpsert([entry]);
    return true;
  }

  /** Remember a queued (steer/follow-up) message's identity for queue updates,
   *  the pending modal and salvage/cancel. Registered before the RPC so an
   *  early queue_update already finds the author. */
  trackQueuedMessage(meta: { id: string; text: string; author: string | null; type: 'steer' | 'followUp'; images?: RpcImage[] }): void {
    this.queuedMeta.set(meta.id, {
      id: meta.id,
      text: basePromptText(meta.text),
      author: meta.author,
      type: meta.type,
      ...(meta.images?.length ? { images: meta.images } : {}),
    });
  }

  /** Drop queued metadata when the send RPC itself failed (never queued). */
  untrackQueuedMessage(id: string): void {
    this.queuedMeta.delete(id);
  }

  /** Find one queued message (by id, or legacy text fallback). */
  findPendingEntry(idOrText: string): { id: string; text: string; author: string | null; type: 'steer' | 'followUp' } | undefined {
    const direct = this.queuedMeta.get(idOrText);
    if (direct) return { id: direct.id, text: direct.text, author: direct.author, type: direct.type };
    const base = basePromptText(idOrText).trim();
    const hit = [...this.queuedMeta.values()].find((m) => m.text === base);
    return hit ? { id: hit.id, text: hit.text, author: hit.author, type: hit.type } : undefined;
  }

  /** Map pi's queue strings onto known queue metadata, inventing stable entries
   *  for anything unknown (legacy/external). Drops consumed metadata for the
   *  same queue type. */
  private reconcileQueued(piStrings: unknown, type: 'steer' | 'followUp'): PendingMeta[] {
    const bases = queuedTexts(piStrings);
    const existing = [...this.queuedMeta.values()].filter((m) => m.type === type);
    const used = new Set<string>();
    const out: PendingMeta[] = [];
    for (const base of bases) {
      const found = existing.find((m) => !used.has(m.id) && m.text === base);
      if (found) {
        used.add(found.id);
        out.push(found);
      } else {
        const id = `q-${++this.pendingMetaSeq}`;
        const synthetic: PendingMeta = { id, text: base, author: null, type };
        this.queuedMeta.set(id, synthetic);
        out.push(synthetic);
      }
    }
    for (const m of existing) if (!used.has(m.id)) this.queuedMeta.delete(m.id);
    return out;
  }

  private publicQueue(entries: PendingMeta[]): QueuedEntry[] {
    return entries.map((m) => ({ id: m.id, text: m.text, author: m.author }));
  }

  /**
   * pi's queue is authoritative for steered/follow-up messages: whatever it no
   * longer lists has been consumed, and pi emits no user message_end for those
   * — the chat entry would stay on PENDING after the answer has arrived.
   */
  private retireConsumedPending(steering: unknown, followUp: unknown): void {
    const queued = new Set([...queuedTexts(steering), ...queuedTexts(followUp)]);
    const retired = this.history().filter((e: any) => e.pending && !queued.has(e.text));
    for (const e of retired) e.pending = false;
    this.broadcastHistoryUpsert(retired);
  }

  /** Ids of the queued (still pending) user copies in the history buffer */
  private pendingUserIds(filter: (entry: any) => boolean = () => true): string[] {
    return this.history().filter((e: any) => e.role === 'user' && e.pending && filter(e)).map((e: any) => e.id);
  }

  /** Drop entries from the buffer and tell clients to drop them too */
  private dropHistoryEntries(ids: string[]): void {
    if (ids.length === 0) return;
    const buf = this.history();
    const kept = buf.filter((e: any) => !ids.includes(e.id));
    if (kept.length === buf.length) return;
    this.historyBuf.length = 0;
    this.historyBuf.push(...kept);
    this.broadcast({ type: 'history_remove', sessionId: this.state.sessionState.sessionId, data: ids });
  }

  /**
   * Salvage queued (steer/follow-up) messages stranded by an abort. pi keeps
   * un-consumed queued messages forever while idle (verified: agent_end does
   * not drain the queue), and steer/follow_up can't start a run when idle —
   * only prompt() does. So: clear the queue BEFORE the abort (pi's documented
   * clear_queue-then-abort salvage pattern), drop the stale pending history
   * copies, and park the messages (with any images we sent) in the outbox
   * until pi takes them.
   */
  async abortAndRequeue(forceAfterMs = 8000): Promise<boolean> {
    const texts = await this.clearQueueSalvage();
    // pi answers `abort` only between provider calls: a hung stream or a stuck
    // summarization request blocks its whole RPC loop for minutes (observed:
    // the abort response arrived 4 min late, long after autere gave up), so a
    // plain await leaves the user with a session that "cannot be aborted".
    const aborted = await Promise.race([
      this.rpc.abort().then(() => true, () => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), forceAfterMs)),
    ]);
    // Park first: these texts were cleared from pi's queue, so they must stay
    // visible in the chat either way (park() re-adds them there).
    this.park(texts);
    if (aborted) return false;
    const st = this.state.sessionState;
    log.userSession.forSession(st.sessionId).warn(
      `abort not answered within ${forceAfterMs}ms - pi is blocked in a provider call, stopping the process`);
    // Cold stop: everything already streamed is in the session file, and the
    // next prompt respawns pi from it (getOrCreate sees !isRunning).
    st.isStreaming = false;
    st.compacting = false;
    this.pushSystemNotice('pi did not answer the abort (its provider call is hung) - the process was stopped. Send a message to resume.');
    this.broadcast({ type: 'status', data: { ...st } });
    await this.stop();
    return true;
  }

  /**
   * Clear pi's queues and return what was queued, without retiring the PENDING
   * badges: our own clearQueue() emits an empty queue_update, which
   * retireConsumedPending would otherwise read as "everything was consumed".
   */
  async clearQueueSalvage(): Promise<QueuedMessage[]> {
    this.expectEmptyQueueUpdate = true;
    const cleared = await this.rpc.clearQueue();
    const take = (list: string[], type: 'steer' | 'followUp'): QueuedMessage[] => {
      const metas = [...this.queuedMeta.values()].filter((m) => m.type === type);
      const used = new Set<string>();
      return list.filter(Boolean).map((raw) => {
        const text = basePromptText(raw);
        const meta = metas.find((m) => !used.has(m.id) && m.text === text);
        if (meta) used.add(meta.id);
        return {
          text,
          ...(meta?.images?.length ? { images: meta.images } : {}),
          ...(meta ? { id: meta.id, author: meta.author ?? undefined } : {}),
        };
      });
    };
    const out = [...take(cleared.steering, 'steer'), ...take(cleared.followUp, 'followUp')];
    this.queuedMeta.clear();
    return out;
  }

  /**
   * Park cleared queued messages and deliver them once pi is free. Used by
   * every path that discards pi's queue (abort, compaction abort): the texts
   * must survive whatever runs next — typically an automatic compaction,
   * which refuses a prompt while it runs.
   */
  park(messages: QueuedMessage[]): void {
    const kept: QueuedMessage[] = [];
    const seen = new Set<string>();
    for (const m of messages) {
      const text = basePromptText(m.text);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      kept.push({
        text,
        ...(m.images?.length ? { images: m.images } : {}),
        ...(m.id ? { id: m.id } : {}),
        ...(m.author ? { author: m.author } : {}),
      });
    }
    if (kept.length === 0) return;
    this.dropHistoryEntries(this.pendingUserIds((e) => seen.has(e.text)));
    for (const m of kept) this.addUserEntry(m.text, false, { id: m.id, author: m.author });
    this.outbox.push(...kept);
    this.deliverOutbox();
  }

  /**
   * Hand the next salvaged message to pi as a new run. One at a time: prompt()
   * resolves when the whole run (including any compaction it triggers) is
   * over, so the loop cannot race itself. A failure leaves the text queued and
   * the next idle event retries — compaction_end / agent_settled / session_start.
   */
  private deliverOutbox(): void {
    if (this.outboxBusy || this.outbox.length === 0) return;
    const st = this.state.sessionState;
    if (st.isStreaming || st.compacting) return;   // pi would refuse the prompt
    const msg = this.outbox[0];
    this.outboxBusy = true;
    this.rpc.prompt(msg.text, msg.images)
      .then(() => {
        const idx = this.outbox.indexOf(msg);
        if (idx >= 0) this.outbox.splice(idx, 1);
        this.outboxBusy = false;
        this.deliverOutbox();
      })
      .catch((err: any) => {
        this.outboxBusy = false;   // retried by the next idle event
        userLog(this.user).warn(`queued message not delivered yet (${this.outbox.length} waiting): ${err?.message ?? err}`);
      });
  }

  /**
   * Cancel one queued (steer/follow-up) user message by id (or legacy text).
   * pi's RPC only offers all-or-nothing clear_queue — which returns the
   * dropped texts — so we clear, prune the match, and re-queue the rest in
   * order (with any images/authors we sent for them).
   */
  async cancelPending(target: string): Promise<boolean> {
    const rawTarget = String(target ?? '');
    let meta = this.queuedMeta.get(rawTarget);
    const base = meta ? meta.text : basePromptText(rawTarget).trim();
    if (!meta) meta = [...this.queuedMeta.values()].find((m) => m.text === base);
    // Capture the pending copy first: the queue_update clearQueue() emits
    // retires every pending flag, so matching on it afterwards finds nothing.
    const queuedEntryId = this.pendingUserIds((e) => meta
      ? (e.pendingId === meta.id || basePromptText(e.text) === meta.text)
      : basePromptText(e.text) === base);
    this.expectEmptyQueueUpdate = true;
    const cleared = await this.rpc.clearQueue();
    const entries: { raw: string; meta?: PendingMeta; type: 'steer' | 'followUp' }[] = [];
    for (const [type, arr] of [['steer', cleared.steering], ['followUp', cleared.followUp]] as const) {
      const metas = [...this.queuedMeta.values()].filter((m) => m.type === type);
      const used = new Set<string>();
      for (const raw of arr) {
        const text = basePromptText(raw);
        const found = (meta && meta.type === type && meta.text === text && metas.includes(meta) && !used.has(meta.id))
          ? meta
          : metas.find((m) => !used.has(m.id) && m.text === text);
        if (found) used.add(found.id);
        entries.push({ raw, meta: found, type });
      }
    }
    let cancelled = false;
    let cancelledMeta: PendingMeta | undefined;
    const keep: typeof entries = [];
    for (const e of entries) {
      const hit = meta
        ? e.meta?.id === meta.id
        : basePromptText(e.raw) === base;
      if (!cancelled && hit) {
        cancelled = true;
        cancelledMeta = e.meta ?? meta;
        if (e.meta) this.queuedMeta.delete(e.meta.id);
        continue;
      }
      keep.push(e);
    }
    for (const e of keep) {
      if (e.type === 'steer') await this.rpc.steer(e.raw, e.meta?.images);
      else await this.rpc.followUp(e.raw, e.meta?.images);
    }
    if (!cancelled) return false;
    // A cancelled message never reached the model: drop its pending copy and
    // its persisted author record so later identical text cannot mis-match.
    this.dropHistoryEntries(queuedEntryId);
    const sid = this.collabSessionId();
    if (cancelledMeta?.id && sid) removeUserAuthor(this.user, sid, cancelledMeta.id);
    return true;
  }

  /**
   * Assign stable ids to raw history entries (bootstrap/session-file
   * reads) so live `history_upsert` events can match them client-side.
   */
  withStableIds(entries: any[]): any[] {
    for (const e of entries) this.tagEntry(e);
    return entries;
  }


  /** Streaming with no RPC events for this long triggers the stall WARN */
  private static readonly STALL_WARN_MS = 120_000;

  /** Event types known to be benign — anything else hits the default WARN */
  /**
   * Event types we knowingly do not act on — everything else falls through to
   * a WARN so a new pi event cannot vanish silently.
   *
   *   message_start  the first text/thinking/toolcall delta already creates
   *                  the streaming entry, so an empty bubble would add nothing
   *   turn_end       message_end + tool_execution_end carry the same data
   *   bash_execution_update  RPC-only, for pi's `bash` command (unused)
   */
  private static readonly KNOWN_EVENT_TYPES = new Set([
    'session_start', 'session_info_changed', 'agent_start', 'agent_end', 'agent_settled',
    'queue_update', 'message_start', 'message_update', 'message_end', 'tool_execution_start',
    'tool_execution_update', 'tool_execution_end', 'model_select', 'entry_appended',
    'compaction_start', 'compaction_end', 'turn_start', 'turn_end', 'extension_ui_request',
    'extension_error', 'auto_retry_start', 'auto_retry_end', 'bash_execution_update',
  ]);

  /**
   * Targeted history mutation event: upsert entries by stable id (replace
   * in place or append). Replaces the old full-buffer `stream_history`
   * broadcasts on live mutations — those resync only on reconnect, reload,
   * and session switch now.
   */
  private broadcastHistoryUpsert(entries: any[]): void {
    const list = entries.filter(Boolean);
    if (list.length === 0) return;
    this.broadcast({ type: 'history_upsert', sessionId: this.state.sessionState.sessionId, data: list });
  }

  /** Chat text kept in the live buffer before the oldest entries are dropped
   *  (the buffer is a render cache — pi's session file keeps everything). */
  private static readonly HISTORY_MAX_CHARS = 8 * 1024 * 1024;

  private trimHistory(buf: any[]): void {
    const chars = (e: any) => (typeof e?.text === 'string' ? e.text.length : 0);
    const excess = Math.max(0, buf.length - this.historyLimit);
    let total = buf.reduce((n: number, e: any) => n + chars(e), 0);
    if (excess === 0 && total <= UserSession.HISTORY_MAX_CHARS) return;
    // Trim from the front, but NEVER drop user entries or a block that is
    // still streaming: a single turn can produce 50+ tool/thinking entries,
    // and evicting the user's own messages makes the dashboard lose the
    // conversation (the next snapshot then confirms the loss).
    const removedIds: any[] = [];
    let removed = 0;
    for (let i = 0; i < buf.length && (removed < excess || total > UserSession.HISTORY_MAX_CHARS);) {
      if (buf[i].role === 'user' || buf[i].streaming) { i++; continue; }
      total -= chars(buf[i]);
      if (buf[i].id) removedIds.push(buf[i].id);
      buf.splice(i, 1);
      removed++;
    }
    if (removedIds.length > 0) {
      this.broadcast({ type: 'history_remove', sessionId: this.state.sessionState.sessionId, data: removedIds });
    }
  }

  /** Start the pi RPC process and register event handlers */
  async start(): Promise<void> {
    await this.rpc.start();
    this.state.sessionState.connected = true;
    this.state.sessionState.startTime = Date.now();

    // Register event handlers
    this.registerEventHandlers();

    // Fetch initial state
    await this.fetchInitialState();

    // pi loads its --session file asynchronously: right after spawn its
    // get_state/stats can still be null/zero (seen as boot st=in0 msgs=0
    // sess=? after an idle respawn). Seed the UI state from the session
    // file we spawned pi with — only filling what pi hasn't reported yet.
    if (this.resumedSessionFile && existsSync(this.resumedSessionFile)) {
      const st = this.state.sessionState;
      if (!st.sessionId) st.sessionId = basename(this.resumedSessionFile, '.jsonl');
      st.sessionFile = st.sessionFile || this.resumedSessionFile;
      // One file pass, priced at the user's configured rates so the cost
      // seed below doesn't need a second read.
      const pricing = getTokenPricing(this.user);
      const fileStats = readSessionUsage(this.resumedSessionFile, (modelId, usage) => {
        const rates = pricing ? getRatesForModel(pricing, modelId) : null;
        return rates ? computeTokenCost(usage || {}, rates) : 0;
      });
      if (!st.messageCount) st.messageCount = fileStats.messageCount;
      if (!st.requestCount) st.requestCount = fileStats.requestCount;
      const tok = this.state.sessionStats.tokens;
      if (!tok.input && !tok.output && !tok.cacheRead && !tok.cacheWrite) {
        this.state.sessionStats.tokens = fileStats.tokens;
        log.userSession.info(`Seeded state from resumed session file (${st.messageCount} messages, in=${fileStats.tokens.input})`);
      }
      // pi's reported cost is 0 whenever the provider returns no cost data
      // (e.g. free-tier routing). Seed from the file so respawns (restart /
      // idle-stop / lazy spawn) don't reset the displayed cost to just the
      // post-respawn turns.
      if (!this.state.sessionStats.cost && fileStats.cost > 0) {
        this.setCostTotal(fileStats.cost);
        log.userSession.info(`Seeded session cost from file: $${fileStats.cost.toFixed(2)}`);
      }
    }

    // Start idle timer
    this.resetIdleTimer();

    // Auto-name brand-new sessions spawned by the dashboard:
    // "[ui] - <user locale + timezone date+time>". Locale and IANA time zone
    // were persisted by /api/new-session (setUserSetting); Intl performs the
    // zone conversion — the backend never guesses the user's offset.
    if (this.autoNameSession && !this.resumedExistingSession && !this.state.sessionState.sessionName) {
      try {
        const locale = getUserSetting(this.user, 'locale', '');
        const timeZone = getUserSetting(this.user, 'timeZone', '');
        const autoName = autoSessionName('[ui]', {
          locale: typeof locale === 'string' && locale ? locale : undefined,
          timeZone: typeof timeZone === 'string' && timeZone ? timeZone : undefined,
        });
        await this.rpc.setSessionName(autoName);
        this.state.sessionState.sessionName = autoName;
      } catch (err) {
        log.userSession.error('Failed to auto-name new session:', err);
      }
    }

    userLog(this.user).info('pi process started');
  }

  /** Stop the pi RPC process */
  async stop(): Promise<void> {
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
    try {
      await this.rpc.stop();
    } catch (err) {
      userLog(this.user).error('Failed to stop RPC:', err);
    }
    // A dialog pi was blocked on can never be answered now.
    this.dismissExtensionUi();
    this.outbox = [];   // a stopped session must not fire salvaged prompts
    // Clients stay connected to the hub — they may simply switch to another
    // session's process. Only their own actions terminate the connection.
    userLog(this.user).info('pi process stopped');
  }

  /** Whether the pi process is running */
  get isRunning(): boolean {
    return this.rpc.isRunning;
  }

  /** A turn or compaction is in progress — the idle timer must not fire. */
  get isBusy(): boolean {
    const st = this.state.sessionState;
    return !!(st.isStreaming || st.compacting);
  }

  // ── Private ──

  private async fetchInitialState(): Promise<void> {
    try {
      const state = await this.rpc.getState();
      if (state.sessionId) this.state.sessionState.sessionId = state.sessionId;
      if (state.sessionFile) this.state.sessionState.sessionFile = state.sessionFile;
      this.state.sessionState.persona = getActivePersona(this.user, state.sessionFile);
      this.state.sessionState.sessionName = state.sessionName || null;
      this.state.sessionState.isStreaming = state.isStreaming;
      this.state.sessionState.compacting = state.isCompacting;
      if (state.thinkingLevel) this.state.sessionState.thinkingLevel = state.thinkingLevel;
      if (state.model) {
        this.state.sessionState.model = {
          provider: state.model.provider,
          id: state.model.id,
          name: state.model.name || state.model.id,
        };
      }

      try {
        const stats = await this.rpc.getSessionStats();
        // Messages = all message entries in the session file (incl. tool
        // results); Requests = assistant messages = LLM requests. These must
        // match the session-file seed below and readSessionUsage semantics.
        this.state.sessionState.messageCount = stats.totalMessages || stats.userMessages || 0;
        this.state.sessionState.requestCount = stats.assistantMessages || stats.userMessages || 0;
        this.state.sessionStats.tokens = stats.tokens || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        // Seed the cumulative cost from pi (covers pi-catalog-priced history);
        // new messages accumulate on top (see handleMessageEnd/handleToolEnd).
        this.setCostTotal(stats.cost || 0);
        if (stats.contextUsage) this.state.sessionStats.contextUsage = annotateContextUsage(this.user, stats.contextUsage, this.state.sessionState.model);
      } catch (err) {
        log.userSession.error('fetchInitialState: failed to get session stats:', err);
      }

      // Model catalog loads ASYNC — a wedged provider/router must not delay
      // spawn completion. pi's availability refresh runs async after its own
      // boot: an immediate get_available_models can return [] and the UI
      // falls back to a bare 'unknown' model — so retry until pi reports a
      // non-empty catalog and broadcast the update (bounded, no lock hold).
      const fetchModels = async () => {
        for (let attempt = 0; attempt < 10; attempt++) {
          let models: any[];
          try {
            models = (await this.rpc.getAvailableModels()) ?? [];
          } catch (err) {
            log.userSession.warn(`fetchInitialState: get_available_models attempt ${attempt + 1} failed: ${err instanceof Error ? err.message : err}`);
            await new Promise((r) => setTimeout(r, 1000));
            continue;
          }
          if (models.length > 0 || attempt === 9) {
            if (models.length === 0) log.userSession.warn('fetchInitialState: pi still reports no available models after retries — provider auth may be missing in the env');
            // Full pi catalog — chat consumers (GET /session/models, ws state)
            // apply scopeModelsForSession at read time; the settings table
            // needs the unscoped list to enable/disable models
            this.state.availableModels = models.map((m: any) => ({
              provider: m.provider, id: m.id, name: m.name || m.id, thinkingLevel: undefined,
            }));
            if (this.state.availableModels.length > 0)
              // WS consumers (chat model dropdown) are enabled-scoped; the raw
              // catalog stays in state for the settings table
              this.broadcast({ type: 'models', data: markDefaultModel(scopeModelsForSession(this.state.availableModels, this.state.sessionState?.model, this.user), this.user) });
            return;
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
      };
      fetchModels();

      // Load session history into the buffer for this specific session.
      // Entries MUST get stable ids (withStableIds): live history_upserts
      // after the respawn match by id — untagged (undefined-id) copies make a
      // later snapshot mix tagged/untagged twins and the client renders user
      // messages twice.
      try {
        const messages = await this.rpc.getMessages();
        if (messages && messages.length > 0) {
          const buf = this.history();
          const sid = this.collabSessionId() ?? '';
          const annotated = annotateRawUserMessages(this.user, sid, messages);
          buf.push(...this.withStableIds(buildStreamHistoryFromMessages(annotated, getShowReadImages(this.user))));
          if (buf.length > this.historyLimit) buf.splice(0, buf.length - this.historyLimit);
        }
      } catch (err) {
        log.userSession.error('fetchInitialState: failed to load session history:', err);
      }
      // History must NEVER be lost to a failed/empty RPC path: fall back to
      // the session file (its message entries always have array content).
      if (this.history().length === 0) {
        try {
          const file = this.state.sessionState.sessionFile;
          if (file && existsSync(file)) {
            const raw = readMessageEntries(file, this.historyLimit);
            const sid = basename(file, '.jsonl') || this.collabSessionId() || '';
            const annotated = annotateRawUserMessages(this.user, sid, raw);
            if (raw.length > 0) this.setHistory(buildStreamHistoryFromMessages(annotated, getShowReadImages(this.user)).slice(-this.historyLimit));
            log.userSession.info(`fetchInitialState: history fallback from session file (${raw.length} entries)`);
          }
        } catch (err) {
          log.userSession.error('fetchInitialState: session-file history fallback failed:', err);
        }
      }
      // Resync connected clients after a respawn: the buffer was rebuilt here
      // (new id namespace, possibly lost pending copies) — without this a live
      // client keeps the DEAD process's history until the next turn's
      // agent_end snapshot (queued steer/follow-up user messages then only
      // appear once that turn finishes).
      this.broadcast({ type: 'stream_history', sessionId: this.state.sessionState.sessionId, data: this.history().slice(-this.historyLimit) });

      // pi resolves model + session asynchronously after spawn (seen as zeroed
      // stats after an idle respawn) — the stats fetch above can still miss
      // contextUsage, leaving the UI at 0 until the next message. One delayed
      // re-fetch heals it; broadcast so already-connected UIs see it.
      const bootedSessionId = this.state.sessionState.sessionId;
      setTimeout(() => {
        this.rpc.getSessionStats()
          .then((stats) => {
            if (!stats?.contextUsage || this.state.sessionState.sessionId !== bootedSessionId) return;
            this.state.sessionStats.contextUsage = annotateContextUsage(this.user, stats.contextUsage, this.state.sessionState.model);
            this.broadcast({ type: 'stats', data: { ...this.state.sessionStats } });
          })
          .catch(() => {});
      }, 2000);
    } catch (err) {
      userLog(this.user).error('Failed to fetch initial state:', err);
    }
  }

  private registerEventHandlers(): void {
    const s = this.state;
    const rpc = this.rpc;

    rpc.onEvent((event: any) => {
      this.lastRpcEventAt = Date.now();
      this.stallWarned = false;
      if (event.type !== 'message_update') {
        log.userSession.forSession(s.sessionState.sessionId).debug(`RPC event: ${event.type}`);
      }

      switch (event.type) {
        case 'session_start':
          this.handleSessionStart(event);
          // A respawn is another chance to deliver salvaged messages.
          this.deliverOutbox();
          break;
        case 'session_info_changed':
          this.handleSessionInfoChanged(event);
          break;
        case 'agent_start':
          this.turnActive = true;
          this.turnStartedAt = Date.now();
          if (!this.blockStartedAt) this.blockStartedAt = this.turnStartedAt;
          // Overlap detection: a new run starting while the previous one never
          // emitted agent_end means the previous stream was aborted or hung —
          // usually an upstream/provider failure. Without this the orphaned
          // run is invisible in the logs (only DEBUG lines, no end).
          if (s.sessionState.isStreaming) {
            log.userSession.forSession(s.sessionState.sessionId).warn(
              'agent_start while previous run never ended — previous stream was aborted or hung (truncated message likely shown)');
          }
          // Fresh run — tool entries from a previous run are dead (their
          // tool_execution_end never arrived) and must not pollute cmd lookups.
          s.activeTools.clear();
          s.toolArgs.drain();
          s.sessionState.isStreaming = true;
          this.broadcast({ type: 'status', data: { ...s.sessionState } });
          break;
        case 'agent_end':
        case 'agent_settled': {
          s.sessionState.isStreaming = false;
          this.broadcast({ type: 'status', data: { ...s.sessionState } });
          // Turn finished — send a full history snapshot as a safety resync.
          // The UI is idle now, so the larger payload costs nothing, and it
          // guarantees clients converge to ground truth after every turn
          // (heals any drift from missed/dropped targeted events).
          // Clear any stale streaming flags first: entries left streaming by
          // an abort/error path would otherwise blink forever in every
          // snapshot (they are only finalized on the happy path). Unrevealed
          // (whitespace-only) assistant entries are dropped outright — they
          // were never broadcast and would become permanent empty bubbles.
          const buf = this.history();
          const stale = buf.filter((e) => e.streaming);
          for (const e of stale) e.streaming = false;
          // Calls whose arguments streamed but that never executed (aborted
          // turn) would linger as empty cards — drop them with the map.
          const orphanCalls = new Set(s.toolArgs.drain().map((r) => r.entry?.id).filter(Boolean));
          for (let k = buf.length - 1; k >= 0; k--) {
            if (orphanCalls.has(buf[k].id)) { buf.splice(k, 1); continue; }
            if (buf[k].role === 'assistant' && !(buf[k].text || '').trim() && !(buf[k].images?.length)) buf.splice(k, 1);
          }
          this.broadcast({ type: 'stream_history', sessionId: s.sessionState.sessionId, data: this.history().slice(-this.historyLimit) });
          // The turn is over — notify (once: agent_end and agent_settled both
          // land here, the flag separates them) before deferred work runs.
          if (this.turnActive) {
            this.turnActive = false;
            this.notifyTurnEnd();
            this.scheduleAllDoneCheck();
          }
          // Deferred mid-turn work is safe once the agent is fully settled:
          // a model change queued mid-turn confuses the next model (it
          // inherits a half-written turn it did not author), and a settings
          // restart must not kill a steered continuation.
          if (event.type === 'agent_settled') {
            this.applyPendingModel().finally(() => this.onTurnEnd?.());
          } else if (!this.pendingModel) {
            // agent_end without a queued model change — restart as before.
            this.onTurnEnd?.();
          }
          // Internal-only signal for in-process consumers (AG-UI adapter):
          // the run is fully over, including queued model changes and retries.
          // `agent_end` alone fires between auto-retries, so it cannot be used.
          if (event.type === 'agent_settled') this.emitLocal({ type: 'turn_settled' });
          this.deliverOutbox();
          break;
        }
        case 'queue_update': {
          // pi reports its actual steering/follow-up queues — the
          // authoritative pending counts for the chat buttons.
          s.sessionState.steerPending = Array.isArray(event.steering) ? event.steering.length : 0;
          s.sessionState.followUpPending = Array.isArray(event.followUp) ? event.followUp.length : 0;
          const steerTexts = queuedTexts(event.steering);
          const followTexts = queuedTexts(event.followUp);
          const ownEmptyEmission = this.expectEmptyQueueUpdate && steerTexts.length === 0 && followTexts.length === 0;
          if (this.expectEmptyQueueUpdate && !ownEmptyEmission) this.expectEmptyQueueUpdate = false;
          if (ownEmptyEmission) {
            // Our own clearQueue() emission: keep pending flags/metadata for
            // the messages about to be re-queued or parked.
            this.expectEmptyQueueUpdate = false;
            s.sessionState.steerQueue = [];
            s.sessionState.followUpQueue = [];
          } else {
            // Queue contents for the pending-messages modal (attachment notes
            // are model instructions — show what the user typed), carrying
            // the author/id of each queued message for every viewer.
            const steerMeta = this.reconcileQueued(event.steering, 'steer');
            const followMeta = this.reconcileQueued(event.followUp, 'followUp');
            s.sessionState.steerQueue = this.publicQueue(steerMeta);
            s.sessionState.followUpQueue = this.publicQueue(followMeta);
            this.retireConsumedPending(event.steering, event.followUp);
          }
          this.broadcast({ type: 'status', data: { ...s.sessionState } });
          break;
        }
        case 'message_update':
          this.handleMessageUpdate(event);
          break;
        case 'message_end':
          this.handleMessageEnd(event);
          break;
        case 'tool_execution_start':
          this.handleToolStart(event);
          break;
        case 'tool_execution_update':
          this.handleToolUpdate(event);
          break;
        case 'tool_execution_end':
          this.handleToolEnd(event);
          break;
        case 'model_select':
          this.handleModelSelect(event);
          break;
        case 'entry_appended': {
          // pi-filetools announces shared files (save_file tool) and
          // bash-driven file edits via pi.appendEntry — surface them as
          // 'file' pseudo-entries (downloadable cards) and 'edit' entries
          // (diff cards) respectively.
          const entry = event.entry;
          if (entry?.customType === 'file_saved' && entry.data?.savedName) {
            // Images broadcast as 'image' entries (inline preview) — the mime
            // type from save_file is reliable; everything else is a file card.
            const isImage = (entry.data.mimeType || '').startsWith('image/');
            const fileEntry = this.tagEntry(isImage ? {
              role: 'image',
              text: '',
              streaming: false,
              timestamp: Date.now(),
              images: [{ mimeType: entry.data.mimeType, url: API.files(entry.data.savedName) }],
            } : {
              role: 'file',
              text: '',
              streaming: false,
              timestamp: Date.now(),
              file: entry.data,
            });
            const buf = this.history();
            buf.push(fileEntry);
            this.broadcastHistoryUpsert([fileEntry]);
          } else if (entry?.customType === 'file_change' && entry.data?.diff) {
            const editEntry = this.tagEntry({
              role: 'edit',
              text: entry.data.diff,
              streaming: false,
              timestamp: Date.now(),
            });
            const buf = this.history();
            buf.push(editEntry);
            this.broadcastHistoryUpsert([editEntry]);
          } else if (entry?.customType === 'image_saved' && entry.data?.name) {
            this.pushImageEntry(entry.data.name, entry.data.mimeType);
          }
          break;
        }
        case 'compaction_start':
          s.sessionState.compacting = true;
          this.broadcast({ type: 'status', data: { ...s.sessionState } });
          break;
        case 'compaction_end':
          s.sessionState.compacting = false;
          s.sessionState.isStreaming = false;
          this.deliverOutbox();
          this.broadcast({ type: 'status', data: { ...s.sessionState } });
          if (event.errorMessage) {
            this.pushSystemNotice(`Compaction failed: ${cleanProviderError(event.errorMessage)}`);
          } else if (event.aborted && !s.sessionState.compactionAborted) {
            this.pushSystemNotice('Compaction aborted.');
          } else if (event.willRetry) {
            this.pushSystemNotice('Compaction finished — retrying the prompt with the compacted context.');
          }
          // Context shrank — refresh usage stats immediately (pi updates them
          // at compaction, we otherwise only re-fetch on message_end).
          this.rpc.getSessionStats().then(stats => {
            if (stats.contextUsage) s.sessionStats.contextUsage = annotateContextUsage(this.user, stats.contextUsage, s.sessionState.model);
            this.broadcast({ type: 'stats', data: { ...s.sessionStats } });
          }).catch(() => {});
          break;
        case 'turn_start':
          s.sessionState.isStreaming = true;
          this.broadcast({ type: 'status', data: { ...s.sessionState } });
          break;
        case 'extension_error':
          log.userSession.forSession(s.sessionState.sessionId).warn(
            `extension error in ${event.extensionPath || 'unknown extension'}: ${event.error || JSON.stringify(event.event)}`);
          break;
        case 'thinking_level_changed':
          s.sessionState.thinkingLevel = event.level || 'off';
          this.broadcast({ type: 'status', data: { ...s.sessionState } });
          break;
        case 'summarization_retry_scheduled':
          log.userSession.forSession(s.sessionState.sessionId).warn(
            `summarization retry ${event.attempt}/${event.maxAttempts} scheduled in ${event.delayMs}ms: ${event.errorMessage || 'unknown error'}`);
          this.pushSystemNotice(
            `Summarization failed (${cleanProviderError(event.errorMessage || 'unknown error')}) — retrying ${event.attempt}/${event.maxAttempts} in ${Math.max(1, Math.round((event.delayMs || 0) / 1000))}s.`);
          break;
        case 'summarization_retry_attempt_start':
          log.userSession.forSession(s.sessionState.sessionId).debug(
            `summarization retry attempt start (${event.source}${event.reason ? `/${event.reason}` : ''})`);
          break;
        case 'summarization_retry_finished':
          log.userSession.forSession(s.sessionState.sessionId).debug('summarization retries finished');
          break;
        case 'extension_ui_request':
          this.handleExtensionUi(event);
          break;
        case 'auto_retry_start':
          log.userSession.forSession(s.sessionState.sessionId).warn(
            `auto retry ${event.attempt}/${event.maxAttempts} scheduled in ${event.delayMs}ms`);
          // The failed attempt already streamed into the buffer (thinking +
          // partial assistant text) — pi drops that message from its state and
          // re-runs the request, so the leftovers must go too or the retry's
          // fresh thinking/text render as a duplicate (thinking shown twice,
          // assistant split into a stub + the full message).
          this.discardFailedAttempt(s);
          // Flatten the retry gap: the failed turn already hit agent_end
          // (isStreaming = false), but from the UI's point of view the turn is
          // still in progress — keep streaming status instead of blinking idle
          // for the delay window.
          s.sessionState.isStreaming = true;
          this.broadcast({ type: 'status', data: { ...s.sessionState } });
          break;
        case 'auto_retry_end':
          if (!event.success) {
            log.userSession.forSession(s.sessionState.sessionId).warn(
              `auto retry failed after ${event.attempt} attempt(s): ${event.finalError || 'unknown error'}`);
            s.sessionState.isStreaming = false;
            this.broadcast({ type: 'status', data: { ...s.sessionState } });
          }
          break;
        default:
          // Unknown event types must not vanish silently — pi may add error-
          // bearing events (extension_error, retries, provider aborts) that
          // diagnostics depend on. KNOWN_EVENT_TYPES filters out the benign
          // ones we deliberately ignore.
          if (!UserSession.KNOWN_EVENT_TYPES.has(event.type)) {
            log.userSession.forSession(s.sessionState.sessionId).warn(
              `unhandled RPC event type: ${event.type}`);
          }
          break;
      }

      this.touch();
    });

    // Stall watchdog: while a turn is streaming, WARN if no RPC events have
    // arrived for STALL_WARN_MS. Covers the "assistant message frozen/truncated"
    // case where the upstream stream stalls without ever erroring.
    this.lastRpcEventAt = Date.now();
    this.stallTimer = setInterval(() => {
      // Compaction counts: a hung summarization produces no events at all and
      // the idle timer is (correctly) held off by isBusy, so this WARN is the
      // only signal that the session is stuck.
      const busy = s.sessionState.isStreaming || s.sessionState.compacting;
      if (busy && !this.stallWarned
          && Date.now() - this.lastRpcEventAt > UserSession.STALL_WARN_MS) {
        this.stallWarned = true;
        log.userSession.forSession(s.sessionState.sessionId).warn(
          `turn stalled: no RPC events for ${Math.round((Date.now() - this.lastRpcEventAt) / 1000)}s while ${s.sessionState.compacting ? 'compacting' : 'streaming'} — provider stream may have hung`);
      }
    }, 30_000);
  }

  private handleSessionStart(_event: any): void {
    const s = this.state;
    const rpc = this.rpc;

    // A dialog the previous pi process was blocked on is gone with it
    this.dismissExtensionUi();

    // Reset streaming state — a new session has begun
    s.activeAssistantId = null;
    s.activeThinkingId = null;
    s.currentStreamText = '';
    s.sentText = 0;
    s.textBlockStart = 0;
    s.currentThinkingText = '';
    s.sentThinking = 0;

    // Invalidate the session key immediately: subsequent pi events belong to
    // the NEW session but we don't know its id until getState() resolves.
    // Keying them to the old sessionId would append the new session's content
    // to the old session's history buffer and stream it to old-session viewers.
    // With a null key they go to a detached buffer nobody views.
    s.sessionState.sessionId = null;

    rpc.getState().then(state => {
      if (state.sessionId) s.sessionState.sessionId = state.sessionId;
      if (state.sessionFile) s.sessionState.sessionFile = state.sessionFile;

      // Reload history for the new session so the buffer reflects its content
      let lastSessionModel: string | null = null;
      try {
        if (s.sessionState.sessionFile && existsSync(s.sessionState.sessionFile)) {
          const rawMessages = readMessageEntries(s.sessionState.sessionFile, this.historyLimit);
          const sid = basename(s.sessionState.sessionFile, '.jsonl') || s.sessionState.sessionId || '';
          const annotated = annotateRawUserMessages(this.user, sid, rawMessages);
          if (rawMessages.length > 0) {
            this.setHistory(buildStreamHistoryFromMessages(annotated).slice(-this.historyLimit));
          }
          // The model the session ACTUALLY used — pi's getState().model can
          // report its CLI default instead of the resumed session's model,
          // which made the UI show e.g. mimo-v2.5-all for a glm session.
          lastSessionModel = lastAssistantModel(rawMessages);
        }
      } catch (err) {
        log.userSession.error('handleSessionStart: session-file history load failed:', err);
      }

      s.sessionState.sessionName = state.sessionName || null;
      s.sessionState.isStreaming = state.isStreaming;
      s.sessionState.compacting = state.isCompacting;
      if (state.thinkingLevel) s.sessionState.thinkingLevel = state.thinkingLevel;
      if (state.model) {
        // Prefer the model observed in the session file over pi's reported
        // default (see lastSessionModel above).
        const id = lastSessionModel || state.model.id;
        s.sessionState.model = {
          provider: state.model.provider,
          id,
          name: (lastSessionModel ? lastSessionModel.replace(/^[a-z0-9-]+\//i, '') : state.model.name) || id,
        };
      }
      this.broadcast({ type: 'status', data: { ...s.sessionState } });
      const buf = this.history();
      this.broadcast({ type: 'stream_history', sessionId: s.sessionState.sessionId, data: buf.slice(-this.historyLimit) });
    }).catch((err) => { log.userSession.error('handleSessionStart: failed to get state:', err); });
  }

  private handleSessionInfoChanged(event: any): void {
    const s = this.state;
    if (event.sessionName !== undefined) {
      s.sessionState.sessionName = event.sessionName;
      this.broadcast({ type: 'status', data: { ...s.sessionState } });
    }
  }

  /**
   * Drop the failed attempt's partial output from the history buffer:
   * trailing thinking + assistant entries streamed during the request that
   * pi is about to retry. The `system` error entry pushed by handleMessageEnd
   * is kept so the retry remains visible to the user.
   */
  private discardFailedAttempt(s: any): void {
    const buf = this.history();
    const removable = new Set(['thinking', 'assistant']);
    const pendingIds = new Set(s.toolArgs.drain().map((r: any) => r.entry?.id).filter(Boolean));
    const remove: string[] = [];
    for (let i = buf.length - 1; i >= 0; i--) {
      if (!removable.has(buf[i].role) && !pendingIds.has(buf[i].id)) break;
      remove.push(buf[i].id);
      buf.splice(i, 1);
    }
    s.activeAssistantId = null;
    s.activeThinkingId = null;
    s.currentStreamText = '';
    s.sentText = 0;
    s.textBlockStart = 0;
    s.currentThinkingText = '';
    s.sentThinking = 0;
    if (remove.length > 0) {
      this.broadcast({ type: 'history_remove', sessionId: s.sessionState.sessionId, data: remove });
    }
  }

  private handleMessageUpdate(event: any): void {
    const s = this.state;
    const evt = event.assistantMessageEvent;
    if (!evt) return;

    // All history mutations apply to the CURRENT session's buffer. Events
    // arriving while sessionId is null (mid-session-switch) go to a detached
    // buffer that nobody is viewing — this prevents leaking one session's
    // content into another session's history.
    const buf = this.history();

    // Separate trackers per role: GLM/z-ai-style requests emit thinking
    // blocks INTERLEAVED with text (think → few words → think → continue)
    // within ONE assistant message. Each transition must switch which
    // streaming entry it updates WITHOUT finalizing the other role's entry —
    // otherwise mid-message thinking shatters the message into a stub
    // assistant + a trailing thinking block, and message_end then stamps the
    // full text onto the last fragment (the "thinking twice + short assistant
    // between" artifact).
    if (evt.type === 'thinking_start') {
      s.isThinking = true;
      s.currentThinkingText = '';
      s.sentThinking = 0;
      if (s.activeThinkingId) {
        const prev = buf.find((m: any) => m.id === s.activeThinkingId);
        if (prev && prev.streaming) { prev.streaming = false; this.broadcastHistoryUpsert([prev]); }
        s.activeThinkingId = null;
      }
      // Create the block HERE, not on the first delta: reasoning models that
      // withhold their thinking send start/end with no deltas at all, and the
      // empty block is the only signal the user gets that the model is busy.
      const started = this.tagEntry({ role: 'thinking', text: '', streaming: true, timestamp: Date.now() });
      buf.push(started);
      s.activeThinkingId = started.id;
      this.broadcastHistoryUpsert([started]);
    } else if (evt.type === 'thinking_delta') {
      const fresh = evt.delta || '';
      s.currentThinkingText += fresh;
      // Track streaming entries by stable id, NOT index — trimHistory shifts
      // the buffer mid-turn and a numeric index goes stale.
      const cur = s.activeThinkingId ? buf.find((m: any) => m.id === s.activeThinkingId) : undefined;
      if (!cur) {
        const entry = this.tagEntry({ role: 'thinking', text: s.currentThinkingText, streaming: true, timestamp: Date.now() });
        buf.push(entry);
        this.broadcastHistoryUpsert([entry]);
        s.activeThinkingId = entry.id;
        s.sentThinking = 0;
      } else {
        cur.text = s.currentThinkingText;
        this.sendDelta('thinking', s.activeThinkingId as string, fresh, s, cur);
      }
    } else if (evt.type === 'thinking_end') {
      s.isThinking = false;
      const text = evt.content || s.currentThinkingText;
      const cur = s.activeThinkingId ? buf.find((m: any) => m.id === s.activeThinkingId) : undefined;
      if (cur && cur.role === 'thinking') {
        cur.streaming = false;
        if (text) cur.text = text;
        this.broadcastHistoryUpsert([cur]);
      }
      s.activeThinkingId = null;
      s.currentThinkingText = '';
      s.sentThinking = 0;
    } else if (evt.type === 'text_delta') {
      const delta = evt.delta;
      let cur = s.activeAssistantId ? buf.find((m: any) => m.id === s.activeAssistantId) : undefined;
      if (!cur) {
        // New text block in a NEW message: reset accumulation. (Interleaved
        // continuation reuses the existing entry without resetting — text
        // deltas are incremental across the thinking gap.)
        s.currentStreamText = '';
        s.textBlockStart = 0;
        cur = this.tagEntry({ role: 'assistant', text: '', streaming: true, timestamp: Date.now() });
        buf.push(cur);
        s.activeAssistantId = cur.id;
      }
      const wasRevealed = s.currentStreamText.trim() !== '';
      const wasStreaming = cur.streaming !== false;
      s.currentStreamText += delta || '';
      cur.text = s.currentStreamText;
      // A text block after text_end resumes the cursor — the client buffers
      // deltas against a STREAMING entry, so flip the flag in an upsert first.
      cur.streaming = true;
      // Whitespace-only assistant text (e.g. GLM streams a leading ' ') must
      // never reach clients — it renders an empty bubble. The entry is
      // withheld until real content arrives, then revealed in one shot.
      if (s.currentStreamText.trim() !== '') {
        if (!wasRevealed || !wasStreaming) {
          // First visible content (or a resumed block): one full snapshot.
          this.broadcastHistoryUpsert([cur]);
          s.sentText = 0;
        } else {
          this.sendDelta('assistant', cur.id, delta || '', s, cur);
        }
      }
    } else if (evt.type === 'text_start') {
      s.textBlockStart = s.currentStreamText.length;
    } else if (evt.type === 'text_end') {
      // Text block finished: stamp pi's authoritative content and stop the
      // cursor here, so it does not blink through the tool-call phase that
      // follows. A later text block (interleaved thinking) resumes streaming.
      const cur = s.activeAssistantId ? buf.find((m: any) => m.id === s.activeAssistantId) : undefined;
      if (cur) {
        // One assistant entry merges ALL text blocks of the message, so only
        // the slice belonging to this block may be replaced by evt.content —
        // a blind overwrite drops text streamed before a thinking block.
        const start = Math.min(s.textBlockStart, s.currentStreamText.length);
        const streamed = s.currentStreamText.slice(start);
        // Guards that pi delivered the block later than the provider streamed
        // it: replacing would then wipe text from a following block.
        if (typeof evt.content === 'string' && evt.content && evt.content.length >= streamed.length) {
          s.currentStreamText = s.currentStreamText.slice(0, start) + evt.content;
        }
        cur.text = s.currentStreamText;
        cur.streaming = false;
        s.sentText = 0; // this broadcast is a full snapshot
        // Never push a whitespace-only entry: it renders an empty bubble.
        if (s.currentStreamText.trim() !== '') this.broadcastHistoryUpsert([cur]);
      }
    } else if (evt.type === 'toolcall_start') {
      this.handleToolCallStart(evt);
    } else if (evt.type === 'toolcall_delta') {
      this.handleToolCallDelta(evt);
    } else if (evt.type === 'toolcall_end') {
      this.handleToolCallEnd(evt);
    }

    // Update usage if present
    // Token/cost stats are accumulated ONCE per finalized message in
    // handleMessageEnd — message_update events stream partial per-request
    // usage, and overwriting the cumulative totals with them (or adding
    // them per delta) would corrupt the session totals.
  }

  private handleMessageEnd(event: any): void {
    const s = this.state;
    if (!event.message) return;

    s.sessionState.messageCount++;

    const rawRole = event.message.role || '';
    // Content can be a bare string (custom/persona messages) — msgText
    // tolerates array | string | undefined; a raw .filter() would throw and
    // abort the rest of this handler (counts/usage/history skipped).
    const text = msgText(event.message.content) || '';
    const msgImages = extractImages(event.message.content);

    // The entry this message streamed into — captured before the branch below
    // retires the tracker.
    const activeAssistantId = rawRole === 'assistant' ? s.activeAssistantId : null;

    if (rawRole === 'assistant') {
      const stop = event.message.stopReason;
      // Retire the assistant stream trackers — a stale id here would make the
      // NEXT message's first text_delta append to this (finalized) entry.
      s.activeAssistantId = null;
      s.currentStreamText = '';
      s.textBlockStart = 0;
      // Each finalized assistant message is one LLM request (matches the
      // readSessionUsage/pi getSessionStats seeding semantics).
      s.sessionState.requestCount++;
      log.userSession.forSession(s.sessionState.sessionId).debug(
        `assistant message_end: text_len=${text.length}, stop=${stop}, content_types=[${Array.isArray(event.message.content) ? event.message.content.map((c: any) => c.type).join(',') : ''}]`);
      if (stop === 'error' || stop === 'aborted') {
        log.userSession.forSession(s.sessionState.sessionId).warn(
          `assistant stream ended with stop=${stop}: ${event.message.errorMessage || '(no error message)'}`);
        // Tool calls whose arguments streamed in this failed message will
        // never execute — drop their cards instead of leaving empty stubs.
        const ids = new Set(this.toolArgs.drain().map((r) => r.entry?.id).filter(Boolean));
        if (ids.size > 0) {
          const buf = this.history();
          const removed: string[] = [];
          for (let k = buf.length - 1; k >= 0; k--) {
            if (ids.has(buf[k].id)) { removed.push(buf[k].id); buf.splice(k, 1); }
          }
          if (removed.length > 0) this.broadcast({ type: 'history_remove', sessionId: s.sessionState.sessionId, data: removed });
        }
      }
    }

    // Skip toolResult, thinking, and user messages — they are handled by
    // handleToolEnd, handleMessageUpdate, and addUserEntry (sent at prompt
    // time) respectively. Handling user messages here too would duplicate
    // the entry in the buffer.
    if (rawRole === 'toolResult' || rawRole === 'thinking' || rawRole === 'user') {
      // A queued (steer/follow-up) user message reaching message_end means
      // pi has now processed it — retire its pending flag. The entry itself
      // was already added by addUserEntry at send time (no duplicate here).
      if (rawRole === 'user' && text) {
        const buf = this.history();
        // Prefer the pending copy added at send time; the pending flag alone
        // is not reliable — a pi respawn rebuilds the buffer from disk, where
        // the queued message exists but pending was never persisted.
        // Task deliveries are committed under the 'taskReport' role (marker
        // text), not 'user' — derive the role from the text like addUserEntry
        // does, or the lookup misses and the message is appended twice.
        // pi stores the prompt as it finally was, which may carry attachment
        // notes appended by the send route or by the pi-filetools extension —
        // the committed entry has the text the user actually typed.
        const userRole = streamRoleForUserText(text);
        const wanted = text === basePromptText(text) ? [text] : [text, basePromptText(text)];
        const match = (e: any) => e.role === userRole && wanted.includes(e.text);
        let entry = [...buf].reverse().find((e: any) => match(e) && e.pending)
          ?? [...buf].reverse().find(match);
        if (entry?.pendingId) this.queuedMeta.delete(entry.pendingId);
        else {
          const hit = [...this.queuedMeta.values()].find((m) => wanted.includes(m.text));
          if (hit) this.queuedMeta.delete(hit.id);
        }
        if (!entry) {
          // Not in the buffer at all (pending copy lost in a rebuild): append
          // it — dropping the message would lose it from chat entirely until
          // some full re-read. Recover the author from the sidecar when present.
          const sid = this.collabSessionId();
          const author = sid ? authorForText(this.user, sid, basePromptText(text)) : undefined;
          entry = this.tagEntry({ role: userRole, text, streaming: false, timestamp: Date.now(), ...(author ? { author } : {}) });
          buf.push(entry);
          this.broadcastHistoryUpsert([entry]);
          log.userSession.forSession(s.sessionState.sessionId).info('user message_end: pending copy missing from buffer — re-appended');
        } else {
          entry.pending = false;
          // A queued follow-up was appended at SEND time, mid-turn — buried
          // under the rest of the old turn's output. Now that pi consumes
          // it, move it to the end of the buffer so it sits directly above
          // the new turn it starts. Clients: remove from old spot (by id),
          // then upsert (appends at end).
          const idx = buf.indexOf(entry);
          const moved = idx >= 0 && idx !== buf.length - 1;
          // Only re-push when the entry was actually spliced out from an
          // earlier position. Re-pushing an entry that is ALREADY the last
          // item (moved===false, idx===last) duplicates it in the buffer and
          // the next agent_end snapshot renders the user message twice.
          if (moved) buf.splice(idx, 1);
          if (idx < 0 || moved) buf.push(entry);
          if (moved) {
            // Remove carries the text too: a client that rendered this entry
            // from a snapshot under a DIFFERENT id namespace (disk 'd…' ids,
            // or a previous backend process's e-seq) can't match the id —
            // text matching is the only reliable key for user messages.
            this.broadcast({ type: 'history_remove', sessionId: s.sessionState.sessionId, data: [{ id: entry.id, role: 'user', text: entry.text }] });
          }
          this.broadcastHistoryUpsert([entry]);
        }
      }
      // Still update stats
      accumulateUsage(s.sessionStats, event.message.usage);
      this.broadcast({ type: 'stats', data: { ...s.sessionStats } });
      return;
    }

    // Finalize any streaming thinking messages
    const buf = this.history();
    const upserts: any[] = [];
    for (const m of buf) {
      if (m.streaming && m.role === 'thinking') {
        m.streaming = false;
        upserts.push(m);
      }
    }

    // Update stream history. An assistant message whose text block already
    // ended (text_end clears the streaming flag) must still be found by id —
    // looking for a streaming entry would miss it and append a SECOND copy of
    // the same text below the first.
    const streamingIdx = activeAssistantId
      ? buf.findIndex((m: any) => m.id === activeAssistantId)
      : buf.findIndex((m: any) => m.streaming && m.role === rawRole);

    // Whitespace-only assistant text with no images is never worth
    // broadcasting (empty bubble) and must not linger in the buffer either —
    // drop the entry.
    let finalizedAssistant: any = null;
    if (streamingIdx >= 0) {
      if (text.trim() === '' && msgImages.length === 0 && (buf[streamingIdx].text || '').trim() === '') {
        buf.splice(streamingIdx, 1);
      } else {
        buf[streamingIdx] = {
          ...buf[streamingIdx],
          text,
          streaming: false,
          timestamp: Date.now(),
          ...(msgImages.length > 0 ? { images: [...(buf[streamingIdx].images || []), ...msgImages] } : {}),
        };
        finalizedAssistant = buf[streamingIdx];
        upserts.push(buf[streamingIdx]);
      }
    } else if (text.trim() || msgImages.length > 0) {
      const entry = this.tagEntry({
        role: rawRole,
        text,
        streaming: false,
        timestamp: Date.now(),
        ...(msgImages.length > 0 ? { images: msgImages } : {}),
      });
      buf.push(entry);
      finalizedAssistant = entry;
      upserts.push(entry);
    }

    // Some providers stream an assistant message's thinking block AFTER its
    // text. Deltas append in arrival order, so the thinking entry lands after
    // the assistant text — while a reload (rebuild) renders thinking-first.
    // Reorder the buffer to the canonical order and tell clients via
    // remove + re-upsert (upserts append when the id is gone).
    if (rawRole === 'assistant' && finalizedAssistant) {
      const aIdx = buf.indexOf(finalizedAssistant);
      const movers = buf.slice(aIdx + 1).filter((m) => m.role === 'thinking');
      if (movers.length > 0) {
        for (const m of movers) buf.splice(buf.indexOf(m), 1);
        buf.splice(aIdx, 0, ...movers);
        this.broadcast({
          type: 'history_remove',
          sessionId: s.sessionState.sessionId,
          data: movers.map((m) => ({ id: m.id, role: 'thinking', text: m.text })),
        });
        // Clients that just removed these ids must re-insert at the canonical
        // position, not append — a missing-id upsert would land at the end.
        const withIndex = [...movers, finalizedAssistant].map((e, i) => ({
          ...e,
          index: aIdx + i,
        }));
        this.broadcastHistoryUpsert(withIndex);
      }
    }

    // Keep only the last historyLimit messages (clients are told which
    // entries were dropped via history_remove)
    this.trimHistory(buf);

    // Targeted event — full stream_history snapshots only happen on
    // reconnect/reload/session switch now
    this.broadcastHistoryUpsert(upserts);

    // Detect errors — skip toolResult errors (handled by handleToolEnd instead)
    const msg = event.message;
    let errorText: string | null = null;
    if (msg.role !== 'toolResult' && (msg.stopReason === 'error' || msg.errorMessage)) {
      errorText = cleanProviderError(msg.errorMessage || 'An error occurred');
    }
    if (errorText) {
      const entry = this.tagEntry({ role: 'system', text: errorText, streaming: false, timestamp: Date.now(), isError: true });
      buf.push(entry);
      this.broadcastHistoryUpsert([entry]);
    }

    // Update stats + accumulate cost once per finalized message
    accumulateUsage(s.sessionStats, event.message.usage);
    if (rawRole === 'assistant' && event.message.usage) {
      this.accumulateMessageCost(event.message.model, event.message.usage);
    }

    this.broadcast({ type: 'stats', data: { ...s.sessionStats } });
    this.broadcast({ type: 'status', data: { ...s.sessionState } });

    this.rpc.getSessionStats().then(stats => {
      if (stats.contextUsage) s.sessionStats.contextUsage = annotateContextUsage(this.user, stats.contextUsage, s.sessionState.model);
      this.broadcast({ type: 'stats', data: { ...s.sessionStats } });
    }).catch((err) => { log.userSession.forSession(s.sessionState.sessionId).error('handleMessageEnd: failed to get session stats:', err); });
  }

  /** Preview broadcast gap for streamed tool arguments (ms) */
  private static readonly TOOLCALL_PREVIEW_INTERVAL_MS = 120;

  /**
   * The model started writing a tool call's arguments. tool_execution_start
   * only fires once the whole message is complete, so without this card a
   * long `write` argument leaves the chat silent for seconds.
   */
  private handleToolCallStart(evt: any): void {
    const rec = this.toolArgs.start(evt);
    const entry = this.tagEntry({
      role: 'toolCall',
      text: '',
      streaming: true,
      timestamp: Date.now(),
      toolCallId: rec.id || undefined,
      toolCall: { name: rec.name },
    });
    rec.entry = entry;
    this.history().push(entry);
    this.broadcastHistoryUpsert([entry]);
  }

  /**
   * Arguments still streaming: the header carries the best-effort preview of
   * the complete fields (path/command), the body the value still being
   * written (a file's content, generated code) - that is what is worth
   * watching stream. Throttled; the body travels as deltas like tool output
   * (arguments can be megabytes, a full snapshot per tick would be O(n^2)).
   */
  private handleToolCallDelta(evt: any): void {
    const rec = this.toolArgs.delta(evt);
    if (!rec?.entry) return;
    const now = Date.now();
    if (now - rec.at < UserSession.TOOLCALL_PREVIEW_INTERVAL_MS) return;
    rec.at = now;
    const entry = rec.entry;
    const cmd = toolCallPreview(rec.name, rec.json);
    const open = openToolArg(rec.json);
    const body = open?.value;
    const cmdChanged = !!cmd && cmd !== entry.toolCall?.cmd;
    const bodyChanged = !!body && body !== entry.partial;
    if (!cmdChanged && !bodyChanged) return;
    if (cmdChanged) {
      entry.text = cmd;
      entry.toolCall = { ...entry.toolCall, name: rec.name, cmd };
    }
    if (bodyChanged) {
      entry.partial = body;
      rec.openKey = open!.key;
    }
    // A full snapshot whenever the card changes beyond its body (or when the
    // call has no id to delta against); otherwise only the new body text.
    const deltaable = !cmdChanged && !!entry.toolCallId && !!body;
    if (!deltaable) {
      if (body) rec.sent = body; // the snapshot carried the body
      this.broadcastHistoryUpsert([entry]);
      return;
    }
    const sent = rec.sent || '';
    // The open value can switch keys mid-stream (path done, content starts) -
    // then the old body must be replaced, not appended to.
    const replace = !!sent && !body.startsWith(sent);
    const delta = replace ? body : body.slice(sent.length);
    rec.sent = body;
    if (delta) this.broadcast({ type: 'tool_output', sessionId: this.state.sessionState.sessionId, data: { id: entry.toolCallId, text: delta, replace } });
  }

  /** Arguments complete — the tool is about to execute; keep the same card. */
  private handleToolCallEnd(evt: any): void {
    const rec = this.toolArgs.end(evt);
    if (!rec?.entry) return;
    const args = evt.toolCall?.arguments ?? partialToolArgs(rec.json);
    const cmd = formatToolArgs(rec.name, args);
    const entry = rec.entry;
    entry.text = cmd;
    if (rec.id) entry.toolCallId = rec.id;
    entry.toolCall = { ...entry.toolCall, name: rec.name, cmd };
    // Throttled tail-chunks never went out - flush with the complete value.
    const full = rec.openKey ? (evt.toolCall?.arguments ?? {})[rec.openKey] : undefined;
    if (typeof full === 'string') entry.partial = full;
    this.broadcastHistoryUpsert([entry]);
  }

  private handleToolStart(event: any): void {
    const s = this.state;
    const cmd = formatToolArgs(event.toolName, event.args);

    // Parallel tool calls are normal (pi executes them concurrently) — every
    // start registers its own entry and every end resolves by its own
    // toolCallId. Stale entries from dead runs are cleared on agent_start;
    // clearing them here would break the cmd lookup for the FIRST call of a
    // parallel pair (its card would render without the command line).
    const toolEntry: any = {
      name: event.toolName, args: event.args, cmd, startTime: Date.now(),
      parentToolCallId: event.parentToolCallId,
    };
    // pi resolves the tool timeout per call (event.timeout), older/other
    // tools only carry it in their args.
    const timeout = event.timeout ?? event.args?.timeout;
    if (typeof timeout === 'number' && timeout > 0) toolEntry.timeout = timeout;

    // For rm commands, snapshot file content before deletion
    if (event.toolName === 'bash' && isRmCommand(event.args?.command)) {
      const paths = extractRmPaths(event.args.command);
      const snapshots: Record<string, string> = {};
      for (const p of paths) {
        try {
          if (existsSync(p)) snapshots[p] = readFileSync(p, 'utf-8');
        } catch {}
      }
      toolEntry.rmSnapshots = snapshots;
    }

    // Show the tool call directly in the chat as a streaming toolCall entry;
    // handleToolEnd replaces it with the connected toolResult. When the
    // arguments already streamed (toolcall_start above) reuse that card — the
    // stable id keeps the client from remounting it.
    const callInfo: any = {
      name: event.toolName, cmd,
      ...(toolEntry.timeout ? { timeout: toolEntry.timeout } : {}),
      ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
    };
    const adopted = this.toolArgs.take(event.toolCallId, event.toolName);
    const entry = adopted?.entry ?? this.tagEntry({
      role: 'toolCall',
      text: cmd,
      streaming: true,
      timestamp: Date.now(),
      toolCallId: event.toolCallId,
      toolCall: callInfo,
    });
    if (adopted) {
      entry.role = 'toolCall';
      entry.text = cmd;
      entry.streaming = true;
      entry.toolCallId = event.toolCallId;
      entry.toolCall = callInfo;
      // The client already shows the streamed arguments in the body - the
      // first output must REPLACE them (handleToolUpdate compares against
      // what was sent), not append after them.
      toolEntry.sentText = entry.partial || '';
    }
    // handleToolUpdate mutates this entry in place and re-broadcasts it by id.
    toolEntry.entry = entry;

    s.activeTools.set(event.toolCallId, toolEntry);
    this.broadcast({ type: 'tool_start', data: { id: event.toolCallId, name: event.toolName, cmd, args: event.args } });

    if (!adopted) this.history().push(entry);
    this.broadcastHistoryUpsert([entry]);
  }

  /** Streamed text delivered as deltas before a full snapshot heals any gap
   *  (a lost frame must not leave the message permanently short). */
  private static readonly STREAM_SNAPSHOT_CHARS = 8192;

  /**
   * Deliver freshly streamed text as a DELTA: only the new chunk goes over the
   * wire, because re-sending the whole message on every token is O(n^2) bytes
   * for a long answer. Every STREAM_SNAPSHOT_CHARS a full entry snapshot is
   * sent instead, which also heals anything the client missed.
   */
  private sendDelta(role: 'assistant' | 'thinking', id: string, text: string, ss: any, cur: any): void {
    if (!text) return;
    const key = role === 'assistant' ? 'sentText' : 'sentThinking';
    ss[key] = (ss[key] || 0) + text.length;
    if (ss[key] >= UserSession.STREAM_SNAPSHOT_CHARS) {
      ss[key] = 0;
      this.broadcastHistoryUpsert([cur]);
      return;
    }
    this.broadcast({ type: 'stream_delta', sessionId: ss.sessionId, data: { role, id, text } });
  }

  /**
   * A tool entry whose timestamp advances belongs at the present. A codemode
   * script can loop for minutes: its card stays the OLDEST entry while dozens
   * of nested calls land below it, so the card drifts out of the trailing
   * window and reads as lost in the history. Promote it once it has drifted
   * more than this many entries.
   */
  private static readonly ACTIVE_PROMOTE_GAP = 5;

  /** Move an entry to the end of the buffer and stamp it as current. Clients
   *  must drop it first (history_remove) so the following upsert appends
   *  instead of updating it in place. */
  private promoteEntry(buf: any[], entry: any): boolean {
    const idx = buf.indexOf(entry);
    if (idx < 0 || buf.length - 1 - idx <= UserSession.ACTIVE_PROMOTE_GAP) return false;
    buf.splice(idx, 1);
    buf.push(entry);
    entry.timestamp = Date.now();
    this.broadcast({ type: 'history_remove', sessionId: this.state.sessionState.sessionId, data: [entry.id] });
    return true;
  }

  /** Streamed tool output kept per active call (chars) — the expanded card shows all of it */
  private static readonly TOOL_PARTIAL_KEEP = 2_000_000;
  /** Minimum gap between partial-output broadcasts (ms) — bash can stream KBs per second */
  private static readonly TOOL_PARTIAL_INTERVAL_MS = 150;

  /**
   * Partial tool output (streaming bash, long reads). The final result still
   * arrives via tool_execution_end and replaces the entry; this only fills the
   * streaming toolCall card with the tail of what the tool has produced so far.
   */
  private handleToolUpdate(event: any): void {
    const tool = this.state.activeTools.get(event.toolCallId);
    const entry = tool?.entry;
    if (!entry) return;
    const text = (event.partialResult?.content || [])
      .filter((c: any) => c?.type === 'text')
      .map((c: any) => c.text || '')
      .join('\n');
    if (!text) return;
    // The buffer keeps the whole output (bootstrap/reconnect sends it once);
    // live updates travel as deltas — re-sending the full text every 150 ms
    // would be megabytes per second for a chatty tool.
    const target = text.length > UserSession.TOOL_PARTIAL_KEEP
      ? '...' + text.slice(-UserSession.TOOL_PARTIAL_KEEP)
      : text;
    entry.partial = target;
    // Throttle the flush, never the content: whatever arrives in between is
    // carried by the next delta.
    const now = Date.now();
    if (now - (tool.partialAt || 0) < UserSession.TOOL_PARTIAL_INTERVAL_MS) return;
    tool.partialAt = now;
    const sent = tool.sentText || '';
    // A tool can rewrite its output (and the tail cap rewrites it once the
    // output outgrows the keep limit) — then send the whole thing instead.
    const replace = !target.startsWith(sent);
    const delta = replace ? target : target.slice(sent.length);
    tool.sentText = target;
    // A long-running call (codemode looping on bash output) drifts up the
    // history while its nested calls land below it - keep the card current.
    if (this.promoteEntry(this.history(), entry)) {
      this.broadcastHistoryUpsert([entry]);
      return;
    }
    if (!delta) return;
    this.broadcast({ type: 'tool_output', sessionId: this.state.sessionState.sessionId, data: { id: event.toolCallId, text: delta, replace } });
  }

  private handleToolEnd(event: any): void {
    const s = this.state;
    const tool = s.activeTools.get(event.toolCallId);
    const cmd = tool?.cmd || '';
    const args = tool?.args || {};
    s.activeTools.delete(event.toolCallId);
    s.recentTools.unshift({ name: event.toolName, isError: event.isError, timestamp: Date.now(), args });
    this.accumulateImageCost(event.toolName);
    if (s.recentTools.length > 5) s.recentTools.length = 5;
    this.broadcast({ type: 'tool_end', data: { id: event.toolCallId, name: event.toolName, isError: event.isError, cmd, recentTools: s.recentTools } });

    // Add tool result to stream history — replacing the streaming toolCall
    // entry so call and result render as one connected unit
    if (event.result || event.isError) {
      const entry = formatToolResult(
        event.toolName,
        tool?.args || {},
        event.result?.content,
        event.isError,
        Date.now(),
        event.result?.details,
        tool?.rmSnapshots,
        {
          name: event.toolName, cmd,
          ...(tool?.timeout ? { timeout: tool.timeout } : {}),
          ...(typeof event.durationMs === 'number' ? { durationMs: event.durationMs } : {}),
          ...(tool?.parentToolCallId ? { parentToolCallId: tool.parentToolCallId } : {}),
        },
        getShowReadImages(this.user),
      );
      if (entry) {
        // Tool results with images split into the original (text/toolCall)
        // entry plus a pseudo 'image' entry so pictures render as
        // first-class chat content, not hidden inside a collapsed result.
        const entries = splitImageEntry(entry);
        // Stamp the originating call id on the result entry so clients can
        // match it against the streaming toolCall entry even when ids differ
        // (e.g. after a bootstrap snapshot re-read from the session file).
        (entries[0] as any).toolCallId = event.toolCallId;
        const buf = this.history();
        const idx = buf.findIndex((e: any) => e.role === 'toolCall' && e.toolCallId === event.toolCallId);
        if (idx >= 0) {
          (entries[0] as any).id = buf[idx].id ?? this.tagEntry(entries[0]).id; // keep the toolCall's id — no client remount
          buf.splice(idx, 1, ...entries.map((e2) => this.tagEntry(e2)));
          // The result carries the completion time: a call that drifted (see
          // promoteEntry) belongs at that end position, not above the nested
          // entries its own timestamp now postdates.
          if (buf.length - entries.length - idx > UserSession.ACTIVE_PROMOTE_GAP) {
            const moved = buf.splice(idx, entries.length);
            buf.push(...moved);
            this.broadcast({
              type: 'history_remove',
              sessionId: s.sessionState.sessionId,
              data: moved.map((e2: any) => e2.id).filter(Boolean),
            });
          }
        } else {
          entries.forEach((e2) => this.tagEntry(e2));
          buf.push(...entries);
        }
        this.broadcastHistoryUpsert(entries);
        this.trimHistory(buf);
      }
    }
  }

  /** Model change requested mid-turn — applied at agent_settled. */
  private pendingModel: { provider: string; modelId: string } | null = null;
  /** Our own clearQueue() emits an empty queue_update — see queue_update handler */
  private expectEmptyQueueUpdate = false;
  /** Queued steer/follow-up metadata by client message id (author/images/type) */
  private queuedMeta = new Map<string, PendingMeta>();
  private pendingMetaSeq = 0;

  /**
   * Texts salvaged from an abort, waiting for pi to accept them. An abort can
   * hand control straight to an automatic compaction, and pi's prompt()
   * refuses ("Cannot submit a prompt while compaction is in progress") — the
   * queue was already cleared by then, so without this the messages were
   * simply gone. Delivered one run at a time from deliverOutbox().
   */
  private outbox: QueuedMessage[] = [];
  private outboxBusy = false;
  private readonly onModelChanged?: UserSessionOptions['onModelChanged'];

  /**
   * Change the session model. Mid-turn switches leave the new model with a
   * half-written turn it did not author (it then re-reads history trying to
   * reconstruct context), so a change requested while the agent is streaming
   * or compacting is deferred to agent_settled and announced in chat.
   * Returns true when applied immediately, false when deferred.
   */
  /** Wait (bounded) until pi's catalog lists this model. A fresh process
   *  loads its catalog asynchronously after boot, so an immediate set_model
   *  can race it. */
  async waitForModel(provider: string, modelId: string, timeoutMs = 8000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const models = this.state.availableModels.length > 0
        ? this.state.availableModels
        : await this.rpc.getAvailableModels().catch(() => []);
      if (models.some((m: any) => m.provider === provider && m.id === modelId)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async setSessionModel(provider: string, modelId: string): Promise<boolean> {
    const s = this.state;
    if (s.sessionState.isStreaming || s.sessionState.compacting) {
      this.pendingModel = { provider, modelId };
      const name = s.availableModels.find((m: any) => m.provider === provider && m.id === modelId)?.name || modelId;
      log.userSession.forSession(s.sessionState.sessionId).info(`set_model ${provider}/${modelId} deferred until the current turn settles`);
      this.pushSystemNotice(`Model change to ${name} deferred until the current turn finishes.`);
      return false;
    }
    await this.applySetModel(provider, modelId);
    this.announceModelChange(provider, modelId);
    return true;
  }

  /** Chat line for a model change that took effect. The name comes from pi's
   *  reply first: the catalog may not be loaded yet (idle respawn), and the
   *  deferred path applies after the turn settles, outside setSessionModel. */
  private announceModelChange(provider: string, modelId: string): void {
    const applied = this.state.sessionState.model;
    if (applied?.provider !== provider || applied?.id !== modelId) return;
    this.pushSystemNotice(`Model changed to ${applied.name || modelId}.`);
  }

  private async applySetModel(provider: string, modelId: string): Promise<void> {
    const model = await this.rpc.setModel(provider, modelId);
    if (model) {
      this.state.sessionState.model = { provider: model.provider, id: model.id, name: model.name || model.id };
      const file = this.routedSessionFile();
      if (file) this.onModelChanged?.(file, { provider: model.provider, id: model.id });
      this.broadcast({ type: 'status', data: { ...this.state.sessionState } });
      this.broadcast({ type: 'models', data: markDefaultModel(scopeModelsForSession(this.state.availableModels, this.state.sessionState.model, this.user), this.user) });
    }
  }

  /** Apply the model change deferred mid-turn, if any (idempotent). */
  private async applyPendingModel(): Promise<void> {
    const pending = this.pendingModel;
    if (!pending) return;
    this.pendingModel = null;
    try {
      await this.applySetModel(pending.provider, pending.modelId);
      this.announceModelChange(pending.provider, pending.modelId);
    } catch (err: any) {
      log.userSession.forSession(this.state.sessionState.sessionId).error(`Deferred set_model failed: ${err?.message || err}`);
      this.pushSystemNotice(`Deferred model change to ${pending.modelId} failed: ${err?.message || err}`);
    }
  }

  /** Non-error system notice rendered as a dim chat line (all clients). */
  private pushSystemNotice(text: string): void {
    const entry = this.tagEntry({ role: 'system', text, streaming: false, timestamp: Date.now() });
    this.history().push(entry);
    this.broadcastHistoryUpsert([entry]);
  }

  /** Extension UI methods that block pi until the client answers */
  private static readonly EXTENSION_UI_DIALOGS = new Set(['select', 'confirm', 'input', 'editor']);

  /**
   * Extension UI sub-protocol. Dialog methods block the extension (and the
   * turn) until a client answers with extension_ui_response — they are
   * broadcast to the UI and tracked in pendingUi. `notify` becomes a chat
   * system line; the terminal-chrome methods (setStatus/setWidget/setTitle/
   * set_editor_text) have no dashboard equivalent and are dropped.
   */
  private handleExtensionUi(event: any): void {
    const method = String(event?.method || '');
    if (method === 'notify') {
      const text = String(event.message || '').trim();
      if (text) this.pushSystemNotice(text);
      return;
    }
    if (!UserSession.EXTENSION_UI_DIALOGS.has(method)) return;
    const request = {
      id: String(event.id || ''),
      method,
      title: event.title || '',
      message: event.message || '',
      options: Array.isArray(event.options) ? event.options.map(String) : undefined,
      placeholder: typeof event.placeholder === 'string' ? event.placeholder : undefined,
      prefill: typeof event.prefill === 'string' ? event.prefill : undefined,
      timeout: typeof event.timeout === 'number' ? event.timeout : undefined,
    };
    if (!request.id) return;
    log.userSession.forSession(this.state.sessionState.sessionId).info(
      `extension UI ${method} requested: ${request.title || request.message || '(untitled)'}`);
    this.state.pendingUi.set(request.id, request);
    this.broadcast({ type: 'extension_ui', sessionId: this.state.sessionState.sessionId, data: request });
  }

  /** Answer a pending extension UI dialog; false when the id is unknown. */
  respondExtensionUi(id: unknown, payload: { value?: unknown; confirmed?: unknown; cancelled?: unknown }): boolean {
    if (typeof id !== 'string' || !this.state.pendingUi.delete(id)) return false;
    // Show the next queued dialog, if pi is blocked on more than one
    const next = [...this.state.pendingUi.values()][0] ?? null;
    this.broadcast({ type: 'extension_ui', sessionId: this.state.sessionState.sessionId, data: next });
    const response = payload.cancelled === true
      ? { type: 'extension_ui_response' as const, id, cancelled: true as const }
      : typeof payload.confirmed === 'boolean'
        ? { type: 'extension_ui_response' as const, id, confirmed: payload.confirmed }
        : { type: 'extension_ui_response' as const, id, value: typeof payload.value === 'string' ? payload.value : '' };
    const sent = this.rpc.respondExtensionUi(response);
    log.userSession.forSession(this.state.sessionState.sessionId).info(
      `extension UI ${id} answered${sent ? '' : ' (pi not listening)'}: ${JSON.stringify(response)}`);
    return sent;
  }

  /** Drop pending dialogs (session restart / process gone) and dismiss the UI. */
  dismissExtensionUi(): void {
    if (this.state.pendingUi.size === 0) return;
    this.state.pendingUi.clear();
    this.broadcast({ type: 'extension_ui', sessionId: this.state.sessionState.sessionId, data: null });
  }

  private handleModelSelect(event: any): void {
    const s = this.state;
    if (event.model) {
      s.sessionState.model = {
        provider: event.model.provider,
        id: event.model.id,
        name: event.model.name || event.model.id,
      };
      this.broadcast({ type: 'status', data: { ...s.sessionState } });
    }
  }

}
