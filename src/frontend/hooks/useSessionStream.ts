import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { API } from '../api-paths';
import { apiJSON, apiSend } from '../api';
import type {
  SessionState,
  SessionStats,
  StreamMessage,
  ExtensionInfo,
  AvailableModel,
  SessionInfo,
  SSEMessage,
  ExtensionUiRequest,
  RoomMessage,
} from '../types';

// Session-scoped SSE events carry the CANONICAL session id, but the URL may
// hold an id ALIAS (seed ids / stale filename ids — RootRedirect lands on
// one and canonicalization only runs when the URL changes). A strict
// compare there silently drops every event for the view: stuck Idle badge,
// chat never renders. Alias views accept the event (the server-side client
// binding already scopes the stream to this view's session); canonical URLs
// keep the strict check — it guards against stale broadcasts from the
// previous session during a switch.
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function inViewedSession(viewed: string | null | undefined, msgSid?: string | null): boolean {
  if (!msgSid || !viewed || msgSid === viewed) return true;
  return !SESSION_ID_RE.test(viewed);
}

export const EMPTY_STATS: SessionStats = {
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  cost: 0,
  contextUsage: null,
};

const INITIAL_SESSION_STATE: SessionState = {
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
};

/** All session/streaming state: SSE event handling, bootstrap (re)loads,
 *  switch-by-id and PWA resume re-syncs. Pure state/logic — rendering and
 *  user actions live in pages/AppPage.tsx. */
export function useSessionStream(opts: {
  authenticated: boolean;
  urlSessionId: string | undefined;
  sseConnected: boolean;
  baseStatusType: string;
  pageHandlerRef: React.MutableRefObject<(msg: SSEMessage) => void>;
  setRestarting: (v: boolean) => void;
  onBootstrapped?: () => void;
  username?: string | null;
}) {
  const { authenticated, urlSessionId, sseConnected, baseStatusType, pageHandlerRef, setRestarting, onBootstrapped, username } = opts;
  const navigate = useNavigate();

  const [sessionState, setSessionState] = useState<SessionState>(INITIAL_SESSION_STATE);
  const [stats, setStats] = useState<SessionStats>(EMPTY_STATS);
  const [streamHistory, setStreamHistory] = useState<StreamMessage[]>([]);
  // Human ("People") room chat for shared sessions — separate from pi history.
  const [roomMessages, setRoomMessages] = useState<RoomMessage[]>([]);
  // Optimistic user messages: shown immediately after a successful send,
  // removed once the backend broadcast carries the same text.
  const [pendingUser, setPendingUser] = useState<StreamMessage[]>([]);
  const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
  /** Extension UI dialog pi is blocked on (null = none) */
  const [extensionUi, setExtensionUi] = useState<ExtensionUiRequest | null>(null);
  const [models, setModels] = useState<AvailableModel[]>([]);
  const [availableSessions, setAvailableSessions] = useState<SessionInfo[]>([]);
  // false until the first bootstrap 'sessions' list arrives — the header
  // shows a loading indicator instead of the tabs row before that
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [creatingSession, setCreatingSession] = useState(false);
  const [switchingSession, setSwitchingSession] = useState(false);
  // Label distinguishes a user-initiated switch ("Switching session…") from
  // a load-time restore via URL / reload ("Loading session…").
  const [switchLabel, setSwitchLabel] = useState('Switching session…');

  // Correctness guard for backend-death staleness: when the SSE base status
  // settles on 'disconnected' (backend killed, restart pending), no one can
  // ever deliver agent_end/compaction_end anymore — so the last-known
  // isStreaming/compacting flags would show a phantom blue 'Compacting' chip
  // forever. Clear them; nothing can be in progress without a backend.
  const prevBaseStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (baseStatusType === 'disconnected' && prevBaseStatusRef.current !== 'disconnected') {
      setSessionState((prev: any) => (prev.isStreaming || prev.compacting) ? { ...prev, isStreaming: false, compacting: false } : prev);
    }
    prevBaseStatusRef.current = baseStatusType;
  }, [baseStatusType]);

  // SSE message handler
  // Guards fetch responses and status events against session changes: a
  // response/snapshot for a previous session that resolves after a
  // navigation must NOT affect the newly viewed session's state.
  const viewedSessionRef = useRef<string | null>(null);
  viewedSessionRef.current = urlSessionId || null;
  const usernameRef = useRef<string | null>(username ?? null);
  usernameRef.current = username ?? null;
  const sessionOwnerRef = useRef<string | null>(null);
  sessionOwnerRef.current = sessionState.owner ?? null;

  // Last time an ACCEPTED live status event arrived — bootstrap snapshots
  // older than this must not apply their transient flags (see below).
  const lastLiveStatusAtRef = useRef(0);

  // stream_delta throttling: buffered chunks + scheduled flush timer.
  // The backend sends only the new text of a streaming block (a full entry
  // snapshot every few KB heals gaps), so the flush APPENDS. Chunks are kept
  // in arrival order per role: thinking and text can interleave inside one
  // message.
  const STREAM_DELTA_FLUSH_MS = 10;
  const pendingDeltaRef = useRef<Array<{ role: 'assistant' | 'thinking'; id?: string; text: string }> | null>(null);
  const deltaFlushTimerRef = useRef<number | null>(null);

  // Clear per-session UI state (used when entering a fresh session)
  const resetSessionUI = useCallback(() => {
    pendingDeltaRef.current = null; // drop stale delta from the previous session
    setStreamHistory([]);
    setRoomMessages([]);
    setPendingUser([]);
    setStats(EMPTY_STATS);
    setExtensionUi(null);
  }, []);

  const flushPendingDelta = useCallback(() => {
    deltaFlushTimerRef.current = null;
    const chunks = pendingDeltaRef.current;
    pendingDeltaRef.current = null;
    if (!chunks || chunks.length === 0) return;
    setStreamHistory((prev) => {
      const next = prev.slice();
      for (const chunk of chunks) {
        // Match by id when the backend sent one, else the newest streaming
        // entry of that role. Upserts (tool results, file entries) can land
        // between our deltas, so the streaming entry may not be LAST.
        let k = -1;
        if (chunk.id) k = next.findIndex((m) => m.id === chunk.id);
        if (k < 0) for (let i = next.length - 1; i >= 0; i--) if (next[i].role === chunk.role && next[i].streaming) { k = i; break; }
        // No streaming entry found: drop the chunk. The backend always
        // upserts the entry (with stable id) before deltas flow, and a
        // snapshot heals any gap — synthesizing entries here is how
        // duplicate/frozen thinking ghosts were born.
        if (k < 0) continue;
        next[k] = { ...next[k], text: (next[k].text || '') + chunk.text };
      }
      return next;
    });
  }, []);

  // Clear any scheduled flush on unmount
  useEffect(() => () => {
    if (deltaFlushTimerRef.current !== null) clearTimeout(deltaFlushTimerRef.current);
    deltaFlushTimerRef.current = null;
  }, []);

  // The session the user is viewing — stamped on every session-scoped API
  // call so routing never depends on the (racy) server-side binding.
  const targetSessionRef = useRef<string | null>(null);
  targetSessionRef.current = viewedSessionRef.current;

  // Same view, different id: a respawned session can come back with a fresh
  // pi session id (autere pins the id of a message-less session, but pi may
  // still rewrite a header) while the URL keeps the old one — then every
  // session-scoped event is filtered out by id. Compare by FILE to see drift.
  const sessionFileRef = useRef<string | null>(null);
  sessionFileRef.current = sessionState.sessionFile;

  const handleSSEMessage = useCallback((msg: SSEMessage) => {
    switch (msg.type) {
      case 'status': {
        const incoming = msg.data;
        const viewed = viewedSessionRef.current;
        // Ignore status snapshots from a DIFFERENT session than the one being
        // viewed (e.g. a late broadcast from the previous session after
        // creating a new session) — applying them would revert
        // sessionState.sessionId and trigger a redundant switch-by-id that
        // aborts an in-flight prompt.
        if (!inViewedSession(viewed, incoming?.sessionId)) {
          // The same session came back under a fresh pi session id (a
          // respawn of a message-less session before the id was pinned, or a
          // pi header rewrite). Same session FILE = same view — adopt the new
          // id by navigating to it; otherwise the whole live stream stays
          // dropped and the UI looks dead until a reload.
          if (!incoming?.sessionId || !incoming?.sessionFile || incoming.sessionFile !== sessionFileRef.current) break;
          navigate(`/session/${incoming.sessionId}`, { replace: true });
          break;
        }
        lastLiveStatusAtRef.current = Date.now();
        // Null sessionId (mid-switch snapshot) must not clear the viewed id
        setSessionState((prev: any) => ({ ...prev, ...incoming, sessionId: incoming?.sessionId ?? prev.sessionId }));
        break;
      }
      case 'error':
        setCreatingSession(false);
        setSessionError(msg.data?.message || 'An error occurred');
        break;
      case 'navigate':
        if (msg.data?.url) {
          setCreatingSession(false);
          resetSessionUI();
          navigate(msg.data.url, { replace: true });
        }
        break;
      case 'stats':
        setStats(msg.data);
        break;
      case 'stream_history': {
        // Ignore history from a session other than the one being viewed
        // (defense against cross-session bleed during switch races).
        const viewed = viewedSessionRef.current;
        // A full-history snapshot supersedes any pending delta — drop it so
        // a late flush can't re-append already-finalized text.
        pendingDeltaRef.current = null;
        if (!inViewedSession(viewed, msg.sessionId)) break;
        // Ignore EMPTY snapshots that carry no session id — that shape only
        // comes from the SSE connect-time initializer. Applying it would
        // clear already-rendered chat content (the load-time blink).
        if (!msg.sessionId && (!msg.data || msg.data.length === 0)) break;
        // Skip no-op updates: the connect-time replay may deliver exactly
        // what is already rendered — re-applying identical content rebuilds
        // the DOM for nothing.
        const incoming = msg.data || [];
        // Retire optimistic copies whose text now exists in the real history
        // prefix match: queued messages get attachment notes appended server-side, so the committed text is pending text + note
        setPendingUser((prev) => prev.length === 0 ? prev : prev.filter((p) => !(incoming as StreamMessage[]).some((m) => m.role === 'user' && (m.text === p.text || m.text.startsWith(p.text)))));
        // Skip no-op updates: the connect-time replay may deliver exactly
        // what is already rendered — re-applying identical content rebuilds
        // the DOM for nothing. Compare via a cheap signature (lengths only)
        // — JSON.stringify here previously copied multi-MB buffers twice
        // on every history event and janked the main thread.
        const sig = (list: StreamMessage[]) => `${list.length}:${list.map((m) => (m.text || '').length).join(',')}`;
        if (sig(streamHistoryRef.current) === sig(incoming)) break;
        setStreamHistory(incoming);
        break;
      }
      case 'tool_output': {
        // Incremental output of an active tool call: appended to the entry the
        // tool_start upsert created, so the expanded card can show all of it.
        const viewed = viewedSessionRef.current;
        if (!inViewedSession(viewed, msg.sessionId)) break;
        const { id, text, replace } = msg.data || {};
        if (!id || typeof text !== 'string') break;
        setStreamHistory((prev) => {
          const i = prev.findIndex((m) => m.toolCallId === id);
          if (i < 0) return prev; // a snapshot/bootstrap carries it instead
          const next = [...prev];
          next[i] = { ...next[i], partial: replace ? text : (next[i].partial || '') + text };
          return next;
        });
        break;
      }
      case 'history_upsert': {
        // Targeted live mutation: replace-by-stable-id or append. Full
        // stream_history snapshots now only arrive on reconnect/reload/
        // session switch — live turns use this lightweight event.
        const viewed = viewedSessionRef.current;
        if (!inViewedSession(viewed, msg.sessionId)) break;
        const incoming = (msg.data || []) as StreamMessage[];
        if (incoming.length === 0) break;
        // Upserts are authoritative for the text they carry — drop any
        // buffered delta so a late flush can't clobber finalized text.
        pendingDeltaRef.current = null;
        setStreamHistory((prev) => {
          const next = [...prev];
          let changed = false;
          for (const e of incoming) {
            if (!e) continue;
            // Match priority: stable id → originating tool call → same-role
            // streaming entry (finalize) → identical text. The fallbacks
            // cover entries received before ids existed (bootstrap reads)
            // and role-changing replacements (toolCall → toolResult).
            let i = e.id ? next.findIndex((m) => m.id === e.id) : -1;
            if (i < 0 && e.toolCallId) i = next.findIndex((m) => m.toolCallId === e.toolCallId);
            if (i < 0 && e.role !== 'user') {
              // Never text-match user entries: two identical user messages
              // are legitimate — they must append, not replace.
              // Text-match requires non-empty text: empty-text entries
              // (image/file pseudo-entries) would otherwise replace each
              // other — each new image must append, not overwrite the last.
              for (let k = next.length - 1; k >= 0; k--) {
                const m = next[k];
                if (m.role === e.role && (m.streaming || (!!e.text && (m.text || '') === e.text))) { i = k; break; }
              }
            }
            if (i >= 0) next[i] = e;
            else if (e.index != null) {
              // Reorder payloads carry their canonical buffer position —
              // the entry was just removed, so it must be re-inserted there.
              const at = Math.min(e.index, next.length);
              next.splice(at, 0, e);
            } else next.push(e);
            // Invariant: at most one active stream per role. An authoritative
            // finalized entry retires any OTHER streaming entries of the same
            // role (ghosts from race windows would otherwise blink forever).
            if (!e.streaming && (e.role === 'thinking' || e.role === 'assistant')) {
              for (let k = next.length - 1; k >= 0; k--) {
                if (k !== i && next[k].role === e.role && next[k].streaming) next[k].streaming = false;
              }
            }
            changed = true;
          }
          return changed ? next : prev;
        });
        // A committed user entry retires its optimistic pending copy
        setPendingUser((prev) => prev.length === 0 ? prev : prev.filter((p) => !incoming.some((m) => m.role === 'user' && !m.streaming && (m.text === p.text || m.text.startsWith(p.text)))));
        break;
      }
      case 'history_remove': {
        const viewed = viewedSessionRef.current;
        if (!inViewedSession(viewed, msg.sessionId)) break;
        // Items may be plain ids (legacy) or {id, role, text} objects — the
        // text form lets the client also drop snapshot copies that were
        // rendered under a different id namespace (disk 'd…' ids from before
        // a backend restart, or a prior process's e-seq).
        const items = (msg.data || []) as any[];
        const ids = new Set(items.map((it) => typeof it === 'string' ? it : it?.id).filter(Boolean));
        const texts = items.map((it) => typeof it === 'object' ? it?.text : undefined).filter(Boolean) as string[];
        if (ids.size === 0 && texts.length === 0) break;
        setStreamHistory((prev) => prev.filter((m) => {
          if (m.id && ids.has(m.id)) return false;
          // Text fallback only for user entries: identical user texts are
          // otherwise legitimate, but a move/remove of a queued user message
          // must also catch its snapshot twin. Never match streaming entries.
          if (texts.length > 0 && m.role === 'user' && !m.streaming && texts.some((t) => m.text === t || m.text.startsWith(t))) return false;
          return true;
        }));
        break;
      }
      case 'stream_delta': {
        // Lightweight per-token update: carries only the streaming entry's
        // role and current text — never the full history buffer (which may
        // contain multi-MB base64 images).
        //
        // THROTTLED: deltas can arrive dozens of times per second, and each
        // unthrottled setState re-renders (and re-parses markdown for) the
        // growing streaming message, which janks the main thread and makes
        // typing in ChatInput stutter. Buffer the latest text in a ref and
        // flush to state at most every STREAM_DELTA_FLUSH_MS.
        const viewed = viewedSessionRef.current;
        if (!inViewedSession(viewed, msg.sessionId)) break;
        const role = msg.data?.role;
        const text = msg.data?.text ?? '';
        if (role !== 'assistant' && role !== 'thinking') break;
        const buf = pendingDeltaRef.current ?? [];
        buf.push({ role, id: msg.data?.id, text });
        pendingDeltaRef.current = buf;
        if (deltaFlushTimerRef.current === null) {
          deltaFlushTimerRef.current = window.setTimeout(flushPendingDelta, STREAM_DELTA_FLUSH_MS);
        }
        break;
      }
      case 'extension_ui': {
        // pi is blocked on a dialog (select/confirm/input/editor); null means
        // it was answered elsewhere or the process went away. Shared
        // participants cannot answer owner dialogs; keep it hidden for them.
        if (!inViewedSession(viewedSessionRef.current, msg.sessionId)) break;
        const sharedViewer = !!sessionOwnerRef.current && !!usernameRef.current && sessionOwnerRef.current !== usernameRef.current;
        setExtensionUi(sharedViewer ? null : (msg.data || null));
        break;
      }
      case 'chat_message': {
        if (!inViewedSession(viewedSessionRef.current, msg.sessionId)) break;
        const m = msg.data as RoomMessage | undefined;
        if (!m?.id) break;
        setRoomMessages((prev) => prev.some((x) => x.id === m.id) ? prev : [...prev, m]);
        break;
      }
      case 'share': {
        if (!inViewedSession(viewedSessionRef.current, msg.sessionId)) break;
        setSessionState((prev: any) => ({ ...prev, shared: !!msg.data?.shared }));
        break;
      }
      case 'session_revoked': {
        const viewed = viewedSessionRef.current;
        if (viewed && msg.sessionId && msg.sessionId !== viewed) break;
        resetSessionUI();
        try { sessionStorage.setItem('bootstrapError', 'Access to this session was revoked.'); } catch { /* ignore */ }
        navigate('/', { replace: true });
        break;
      }
      case 'models':
        setModels(msg.data || []);
        break;
      case 'sessions':
        setAvailableSessions(msg.data || []);
        setSessionsLoaded(true);
        break;
      case 'extensions':
        setExtensions(msg.data || []);
        break;
    }
  }, [navigate, flushPendingDelta, resetSessionUI]);

  // Register our handler with the parent's useSSE via the ref.
  // Set synchronously during render so no messages are missed.
  pageHandlerRef.current = handleSSEMessage;

  // Apply a bootstrap payload (from GET /api/bootstrap or the switch-by-id
  // response — same shape) to the UI state.
  const applyBootstrap = useCallback((d: any, keepTransient = false) => {
    setSessionState((prev: any) => ({
      ...prev,
      ...d.sessionState,
      sessionId: d.sessionState?.sessionId ?? prev.sessionId,
      // A fresher live status event already told us the truth — the snapshot
      // may predate a turn that started after it was taken, and applying its
      // flags would flip the badge back to Idle mid-turn (the live SSE has
      // no replay, so that status is gone forever).
      ...(keepTransient ? { isStreaming: prev.isStreaming, compacting: prev.compacting } : {}),
    }));
    // null stats (idle/disk payload) must clear stale numbers from the
    // previously viewed session, not keep them on screen.
    setStats(d.sessionStats ?? EMPTY_STATS);
    // Optimistic pending copies belong to the OUTGOING session — drop them
    // whenever a bootstrap applies, regardless of history ownership. Leaving
    // them tied to the history-ownership guard made A's un-retired optimistic
    // copies (mid-turn sends) render inside every other session visited.
    setPendingUser([]);
    // Apply history only if it belongs to the session being viewed
    const viewed = viewedSessionRef.current;
    if (!viewed || !d.historySessionId || d.historySessionId === viewed) {
      setStreamHistory(d.streamHistory ?? []);
    }
    setAvailableSessions(d.availableSessions ?? []);
    setSessionsLoaded(true);
    setModels(d.availableModels ?? []);
    setExtensions(d.extensions ?? []);
    setRoomMessages(d.roomLog ?? []);
    // A dialog pi is blocked on survives session switches only via the
    // bootstrap payload (SSE is live-only) — replay it here, owner only.
    const owner = d.sessionState?.owner;
    const sharedViewer = !!owner && !!usernameRef.current && owner !== usernameRef.current;
    setExtensionUi(sharedViewer ? null : (d.extensionUi ?? null));
  }, []);

  // ── Bootstrap: ONE request loads everything at (re)load time ──
  // Runs on mount and on every SSE (re)connect (a reconnect is a reload:
  // the stream may have missed events while it was down). Navigation
  // between sessions is handled separately by switch-by-id. The SSE stream
  // carries LIVE events only — no history replays or state snapshots.
  const prevConnectedRef = useRef<boolean | null>(null);

  // Epoch-guarded bootstrap fetch — a later call supersedes an in-flight one
  // (e.g. quick visibility flickers or reconnect storms).
  const bootstrapEpochRef = useRef(0);
  const refetchBootstrap = useCallback(() => {
    const epoch = ++bootstrapEpochRef.current;
    const startedAt = Date.now();
    const sid = viewedSessionRef.current;
    apiJSON<any>(`${API.bootstrap}${sid ? `?sessionId=${encodeURIComponent(sid)}` : ''}`)
      .then((d) => {
        if (epoch !== bootstrapEpochRef.current || !d) return;
        // Invalid snapshot: the backend hasn't loaded a session yet (race
        // after an idle respawn) — applying it would zero the UI and strand
        // pending messages. Don't apply; force a switch-by-id instead, whose
        // response is the same payload shape with state recomputed from the
        // session file. No loop: one recovery attempt per bootstrap.
        if (!d.sessionState?.sessionId && sid && sid !== '-') {
          apiSend<any>(API.sessions.activate(sid), 'POST', { sessionId: sid })
            .then((r) => {
              if (r && epoch === bootstrapEpochRef.current) applyBootstrap(r);
            })
            .catch(() => {});
          return;
        }
        applyBootstrap(d, lastLiveStatusAtRef.current >= startedAt);
        // A successful bootstrap means the backend is up — clear restart flags.
        // Unconditional: the callback is stable, so closures would go stale.
        setRestarting(false);
        onBootstrapped?.();
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!authenticated) return;
    const isFirstLoad = prevConnectedRef.current === null;
    const isReconnect = prevConnectedRef.current === false && sseConnected === true;
    prevConnectedRef.current = sseConnected;
    if (!isFirstLoad && !isReconnect) return;
    refetchBootstrap();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticated, sseConnected]);

  // PWA resume: after a long stretch in the background, JS was frozen and
  // the SSE stream may have gone stale without the browser noticing (no
  // error, no reconnect). A service worker can't run while frozen, so the
  // visibilitychange event on resume is the hook: re-bootstrap to re-sync
  // stats/history/model/session with the backend.
  const lastHiddenAtRef = useRef(0);
  useEffect(() => {
    if (!authenticated) return;
    let lastResume = 0;
    const onResume = (e?: Event) => {
      // iOS standalone PWAs sometimes skip visibilitychange on snapshot
      // resume — pageshow/focus are the reliable signals there. All three
      // fire together on a normal resume; dedupe to run once per wake.
      const now = Date.now();
      if (now - lastResume < 2000) return;
      lastResume = now;
      if (document.visibilityState === 'hidden') {
        lastHiddenAtRef.current = now;
        return;
      }
      // A persisted pageshow is a snapshot restore — the page was hidden
      // for an unknown (likely long) time even if no 'hidden' event fired.
      const snapshotResume = (e as PageTransitionEvent | undefined)?.persisted === true;
      const hiddenFor = now - lastHiddenAtRef.current;
      if ((lastHiddenAtRef.current && hiddenFor > 30000) || snapshotResume) refetchBootstrap();
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('pageshow', onResume);
    window.addEventListener('focus', onResume);
    return () => {
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pageshow', onResume);
      window.removeEventListener('focus', onResume);
    };
  }, [authenticated, refetchBootstrap]);

  // After reconnect (e.g. a device waking from sleep), bootstrap refreshes
  // everything above — no per-resource refetching needed here.

  // Chat history for a directly-opened URL is loaded by the bootstrap fetch
  // above. Navigation between sessions goes through switch-by-id (below).
  const streamHistoryRef = useRef<StreamMessage[]>([]);
  streamHistoryRef.current = streamHistory;

  // Whether the in-flight switch-by-id was initiated FROM the sessions modal
  // (user clicked a session in the list). Only then does completing the
  // switch close the modal. Automatic switches (SSE reconnect re-sync,
  // id-alias resolution after programmatic navigation) must NOT close a
  // modal the user has open — that made the sessions modal blink shut on
  // devices whenever a background re-sync raced with opening it.

  // When URL changes (browser back/forward, direct navigation, or programmatic
  // navigate), send a switch request. React Router handles the URL — we just
  // react to param changes.
  const prevUrlSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!authenticated || !sseConnected || !urlSessionId) return;
    const sid = urlSessionId;
    const urlChanged = prevUrlSessionRef.current !== sid;
    prevUrlSessionRef.current = sid;

    // Synthetic "no session" id (RootRedirect failure landing): nothing to
    // activate — the stashed bootstrapError modal carries the reason.
    if (sid === '-') {
      setSwitchingSession(false);
      return;
    }
    if (sid === sessionState.sessionId) {
      return;
    }
    // Only switch when the URL itself changed (user navigation). A render
    // where only sessionState changed (e.g. the optimistic update from
    // handleNewSession landing before the router updates the URL) must NOT
    // switch the backend — it would switch BACK to the stale URL's session
    // right after creating a new one, sending subsequent messages there.
    if (!urlChanged) return;
    // No session loaded yet (page reload / direct URL entry) → this is an
    // initial load, not a user-initiated switch.
    setSwitchLabel(sessionState.sessionId ? 'Switching session…' : 'Loading session…');
    setSwitchingSession(true);
    apiSend<any>(API.sessions.activate(sid), 'POST', { sessionId: sid }).then((data) => {
      // Stale-response guard: only apply if still viewing this session
      if (viewedSessionRef.current !== sid) return;
      // The switch response carries the same bootstrap payload shape as
      // GET /api/bootstrap — apply it with the exact same code path.
      applyBootstrap(data);
      setSwitchingSession(false);
      // The backend may resolve an id alias (e.g. a stale filename id)
      // to the canonical session id — sync the URL to it.
      const resolved = data?.sessionState?.sessionId;
      if (resolved && resolved !== sid) {
        navigate(`/session/${resolved}`, { replace: true });
      }
    }).catch((err: any) => {
      // Surface switch failures (e.g. session cwd vanished) instead of
      // silently leaving the UI on the old session.
      setSessionError(err?.message || 'Failed to switch session');
      setSwitchingSession(false);
    });
  }, [authenticated, sseConnected, urlSessionId, sessionState.sessionId, applyBootstrap, navigate]);

  /** Answer the pending extension UI dialog (no-op when pi already timed out) */
  const respondExtensionUi = useCallback(async (payload: { value?: string; confirmed?: boolean; cancelled?: boolean }) => {
    const request = extensionUi;
    if (!request) return;
    setExtensionUi(null);
    try {
      await apiSend(API.session.extensionUi, 'POST', {
        id: request.id,
        sessionId: sessionState.sessionId || undefined,
        ...payload,
      });
    } catch {
      // pi resolved the dialog on its own (timeout/abort) — nothing to do
    }
  }, [extensionUi, sessionState.sessionId]);

  return {
    sessionState, setSessionState,
    extensionUi,
    respondExtensionUi,
    stats,
    streamHistory,
    roomMessages,
    pendingUser, setPendingUser,
    extensions,
    models, setModels,
    availableSessions, setAvailableSessions,
    sessionsLoaded,
    sessionError, setSessionError,
    creatingSession, setCreatingSession,
    switchingSession, switchLabel,
    resetSessionUI,
    targetSessionRef,
    applyBootstrap,
  };
}
