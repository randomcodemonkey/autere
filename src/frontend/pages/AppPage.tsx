import React, { useState, useCallback, useEffect, Suspense, lazy } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Header, ViewId } from '../components/Header';
import { StatusCard } from '../components/StatusCard';
import { SettingsCard } from '../components/SettingsCard';
import { ScheduledTasksCard } from '../components/ScheduledTasksCard';
// Files/Edits view lazy-loads: the Monaco editor adds ~3MB to the bundle
// and is only needed when the user opens this section.
//
// A deploy replaces the hashed chunk while a client keeps running, so the
// first open after an update would reject with a dead import URL (the SPA
// fallback even answers it with HTML). Reload once to pick up the new
// bundle; only a reload that does not help surfaces the error card.
const CHUNK_RELOAD_KEY = 'autere:chunk-reload';
type EditsModule = { default: React.ComponentType<any> };
const EditsPage = lazy<React.ComponentType<any>>(() =>
  import('../components/EditsPage')
    .then((m): EditsModule => {
      sessionStorage.removeItem(CHUNK_RELOAD_KEY);
      return { default: m.EditsPage };
    })
    .catch((err): Promise<EditsModule> => {
      if (!sessionStorage.getItem(CHUNK_RELOAD_KEY)) {
        sessionStorage.setItem(CHUNK_RELOAD_KEY, '1');
        window.location.reload();
        return new Promise<EditsModule>(() => {});
      }
      throw err;
    }));
import { UsersCard } from '../components/UsersCard';
import { UserCard } from '../components/UserCard';
import { IssuesPage } from '../components/IssuesPage';
import { ToolsPage } from '../components/ToolsPage';
import { StreamCard } from '../components/StreamCard';
import ErrorBoundary from '../components/ErrorBoundary';
import { Modal } from '../components/Modal';
import { SessionView, workdirsUnsaved, acknowledgeWorkdirsDirty } from '../components/SessionModal';
import { basePath } from '../base-path';
import { API } from '../api-paths';
import { apiJSON, apiBody, apiSend, JSON_HEADERS } from '../api';
import { uiSessionName } from '../session-name';
import { useSessionStream } from '../hooks/useSessionStream';
import { ExtensionUiModal } from '../components/ExtensionUiModal';
import type { SSEMessage, SessionInfo, Issue, ToolScript, StreamMessage } from '../types';
import { getStored, setStored } from '../storage';

/** Combine base auth/SSE status with session streaming state */
const PINNED_SESSION_FILES_KEY = 'autere:pinned-session-files';

function readPinnedSessionFiles(): string[] {
  try {
    const value = JSON.parse(getStored(PINNED_SESSION_FILES_KEY) || '[]');
    return Array.isArray(value) ? value.filter((file): file is string => typeof file === 'string') : [];
  } catch (error) {
    console.warn('Could not read pinned sessions from local storage', error);
    return [];
  }
}

function computeStatus(baseType: string, baseText: string, s: { compacting?: boolean; isStreaming?: boolean }): { type: string; text: string } {
  if (baseType === 'disconnected') return { type: 'disconnected', text: 'Disconnected' };
  if (baseType === 'loading') return { type: 'loading', text: 'Loading…' };
  if (s.compacting) return { type: 'streaming', text: 'Compacting' };
  if (s.isStreaming) return { type: 'streaming', text: 'Working' };
  return { type: 'connected', text: baseText === 'Disconnected' ? 'Disconnected' : 'Idle' };
}

/** Map the URL :view segment to a view. Non-admins never get the users view. */
function resolveView(view: string | undefined, userRole: string | null): ViewId {
  switch (view) {
    case 'settings':
    case 'status':
    case 'sessions':
    case 'tasks':
    case 'issues':
    case 'tools':
    case 'edits':
    case 'user':
      return view;
    case 'users':
      return userRole === 'admin' ? 'users' : 'chat';
    default:
      return 'chat';
  }
}

// Views that are plain documents: the content sheet itself scrolls, so a card
// can grow past the viewport (chat, the file panes and the table views scroll
// inside themselves instead).
const PAGE_SCROLL_VIEWS: ReadonlySet<string> = new Set(['issues', 'tools', 'users', 'user']);

interface AppPageProps {
  authenticated: boolean;
  username: string | null;
  userRole: string | null;
  /** Active admin impersonation (original admin -> current target) */
  impersonating?: { admin: string; target: string } | null;
  logout: () => Promise<void>;
  sseConnected: boolean;
  pageHandlerRef: React.MutableRefObject<(msg: SSEMessage) => void>;
  baseStatusType: string;
  baseStatusText: string;
  restarting: boolean;
  setRestarting: (v: boolean) => void;
  sseDisconnect: () => void;
  sseConnect: () => void;
  /** Counter bumped by the scheduler's 'tasks' SSE event */
  tasksVersion: number;
  /** Counter bumped by the backend's 'issues' SSE event */
  issuesVersion: number;
  /** Counter bumped by the backend's 'tools' SSE event */
  toolsVersion: number;
}

export function AppPage({
  authenticated,
  username,
  userRole,
  impersonating,
  logout,
  sseConnected,
  pageHandlerRef,
  baseStatusType,
  baseStatusText,
  restarting,
  setRestarting,
  sseDisconnect,
  sseConnect,
  tasksVersion,
  issuesVersion,
  toolsVersion,
}: AppPageProps) {
  const { sessionId: urlSessionId, view } = useParams<{ sessionId?: string; view?: string }>();
  const navigate = useNavigate();
  // When set, opening the Sessions view shows the new-session form tab ('/new')
  const [newFormRequested, setNewFormRequested] = useState(false);
  // Name + initial prompt for that form (e.g. "create session from issue")
  const [newSessionDraft, setNewSessionDraft] = useState<{ name: string; prompt: string } | null>(null);

  // View switching (chat / status / settings). On desktop the status card is
  // always visible on the left and the selection swaps the right pane; on
  // mobile each view is a full-screen card (CSS).
  const activeView = resolveView(view, userRole);
  const handleSetView = useCallback((v: ViewId) => {
    // Unsaved workdir edits on the Sessions page get a confirm before leaving.
    if (workdirsUnsaved()) {
      if (!window.confirm('You have unsaved workdir changes — leave this page anyway?')) return;
      acknowledgeWorkdirsDirty();
    }
    if (!urlSessionId) return;
    navigate(v === 'chat' ? `/session/${urlSessionId}` : `/session/${urlSessionId}/${v}`);
  }, [navigate, urlSessionId]);

  // UI state
  const [restartingBackend, setRestartingBackend] = useState(false);
  const [sessionTabLimit, setSessionTabLimit] = useState(8);
  const [pinnedSessionFiles, setPinnedSessionFiles] = useState(readPinnedSessionFiles);
  useEffect(() => {
    try {
      setStored(PINNED_SESSION_FILES_KEY, JSON.stringify(pinnedSessionFiles));
    } catch (error) {
      console.warn('Could not save pinned sessions to local storage', error);
    }
  }, [pinnedSessionFiles]);
  useEffect(() => {
    if (!authenticated) return;
    let current = true;
    apiJSON<any>(API.settings.root).then((data) => {
      const limit = Number(data?.sessionTabLimit);
      if (current && Number.isFinite(limit)) setSessionTabLimit(limit);
    }).catch(() => {});
    return () => { current = false; };
  }, [authenticated]);

  const {
    sessionState, setSessionState,
    stats,
    streamHistory,
    roomMessages,
    pendingUser, setPendingUser,
    extensions,
    models, setModels,
    availableSessions,
    setAvailableSessions,
    sessionsLoaded,
    sessionError, setSessionError,
    extensionUi, respondExtensionUi,
    creatingSession, setCreatingSession,
    switchingSession, switchLabel,
    resetSessionUI,
    targetSessionRef,
    applyBootstrap,
  } = useSessionStream({
    authenticated,
    urlSessionId,
    sseConnected,
    baseStatusType,
    pageHandlerRef,
    setRestarting,
    onBootstrapped: () => setRestartingBackend(false),
    username,
  });
  // Issues: one fetch feeds both the view and the header's unacknowledged
  // badge; the backend broadcasts 'issues' after every agent/user change.
  const [issues, setIssues] = useState<Issue[]>([]);
  const [issuesError, setIssuesError] = useState<string | null>(null);
  const refreshIssues = useCallback(async () => {
    try {
      setIssues((await apiJSON<Issue[]>(API.issues.list)) ?? []);
      setIssuesError(null);
    } catch (err: any) {
      setIssuesError(`Failed to load issues: ${err.message}`);
    }
  }, []);
  useEffect(() => { if (authenticated) void refreshIssues(); }, [authenticated, refreshIssues, issuesVersion]);
  // Scripted tools: a global library, so any user may edit one (admin) and
  // every client refreshes on the backend's 'tools' event.
  const [tools, setTools] = useState<ToolScript[]>([]);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const refreshTools = useCallback(async () => {
    try {
      setTools((await apiJSON<ToolScript[]>(API.tools.list)) ?? []);
      setToolsError(null);
    } catch (err: any) {
      setToolsError(`Failed to load tools: ${err.message}`);
    }
  }, []);
  useEffect(() => { if (authenticated) void refreshTools(); }, [authenticated, refreshTools, toolsVersion]);

  const handleTogglePinnedSession = useCallback((session: SessionInfo) => {
    if (!session.sessionFile) return;
    setPinnedSessionFiles((current) => current.includes(session.sessionFile)
      ? current.filter((file) => file !== session.sessionFile)
      : [...current, session.sessionFile]);
    setAvailableSessions((current) => current.some((item) => item.sessionFile === session.sessionFile)
      ? current
      : [...current, session]);
  }, [setAvailableSessions]);

  const currentSessionId = urlSessionId || sessionState.sessionId;
  const isOwner = !sessionState.owner || !username || sessionState.owner === username;
  const isShared = !!sessionState.shared || !isOwner;

  // RootRedirect failures (e.g. sandbox/docker unavailable during the very
  // first session create) are stashed there — surface once in the error
  // modal over the normal app shell, not as a blocking page.
  useEffect(() => {
    if (!authenticated) return;
    const stored = sessionStorage.getItem('bootstrapError');
    if (stored) {
      sessionStorage.removeItem('bootstrapError');
      setSessionError(stored);
    }
  }, [authenticated, setSessionError]);

  // Cancel a queued (steer/follow-up) message: optimistic UI removal; the
  // backend prunes pi's queue and broadcasts history_remove for the
  // committed pending copy in streamHistory.
  const handleCancelPending = useCallback(async (id: string, text?: string) => {
    try {
      await apiSend(API.session.pending, 'DELETE', { id, sessionId: targetSessionRef.current });
    } catch {
      // Already consumed by pi — nothing was queued to cancel
      return false;
    }
    setPendingUser((prev) => prev.filter((p) => p.pendingId !== id && !(text && !p.pendingId && p.text === text)));
    return true;
  }, [setPendingUser, targetSessionRef]);

  /**
   * Re-queue a modified pending message: cancel, then send the new text with
   * the same queue type. If the cancel fails pi already consumed it and the
   * edit is dropped (the model saw the original).
   */
  const handleModifyPending = useCallback(async (id: string, newText: string, type: 'steer' | 'followUp') => {
    if (!(await handleCancelPending(id))) return false;
    try {
      const data = await apiJSON<any>(API.session.messages, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ message: newText, type, sessionId: targetSessionRef.current }),
      });
      setPendingUser((prev) => [...prev, {
        role: 'user', text: newText, author: username ?? undefined, streaming: false, pending: true,
        pendingId: data?.id, pendingSessionId: targetSessionRef.current, timestamp: Date.now(),
      }]);
    } catch {
      setSessionError(`Queued message cancelled, but sending the edited text failed.`);
      return true;
    }
    return true;
  }, [handleCancelPending, targetSessionRef, setSessionError, setPendingUser, username]);

  const handleLogout = useCallback(async () => {
    await logout();
    // Full reload to index: resets all SPA state (session view, SSE, modals)
    // and presents a clean login screen. After re-login the app starts from
    // the root redirect as on a fresh visit.
    window.location.href = (basePath() || '/') as string;
  }, [logout]);

  // Spawn the viewed session's pi process on demand (status card "Load").
  const handleActivateSession = useCallback(() => {
    const sid = urlSessionId || sessionState.sessionId;
    if (!sid) return;
    apiSend(API.sessions.activate(sid), 'POST', { sessionId: sid, spawn: true })
      .then((d) => { if (d) applyBootstrap(d); })
      .catch(() => {});
  }, [urlSessionId, sessionState.sessionId, applyBootstrap]);

  const handleRestart = useCallback(async () => {
    setRestarting(true);
    try { await apiSend(API.session.restart, 'POST', { sessionId: targetSessionRef.current }); } catch {}
  }, [setRestarting, targetSessionRef]);

  const handleRestartBackend = useCallback(async () => {
    if (!confirm('Restart the entire autere backend? All users will be disconnected.')) return;
    setRestartingBackend(true);
    sseDisconnect();
    try { await apiSend(API.backend.restart, 'POST'); } catch {}
    setTimeout(() => { sseConnect(); }, 4000);
  }, [setRestartingBackend, sseDisconnect, sseConnect]);

  const handleAbort = useCallback(async () => {
    try { await apiSend(API.session.abort, 'POST', { sessionId: targetSessionRef.current }); } catch {}
  }, [targetSessionRef]);

  const handleCompact = useCallback(async () => {
    try {
      await apiSend(API.session.compact, 'POST', { sessionId: targetSessionRef.current });
    } catch (err: any) {
      console.error('Failed to compact:', err);
      setSessionError(err.message || 'Failed to compact');
    }
  }, [setSessionError, targetSessionRef]);

  const handleAbortCompaction = useCallback(async () => {
    // Confirm lives at the button (SessionModal) — this handler must fire directly.
    try {
      await apiSend(API.session.compact, 'DELETE', { sessionId: targetSessionRef.current });
    } catch (err: any) {
      console.error('Failed to abort compaction:', err);
      setSessionError(err.message || 'Failed to abort compaction');
    }
  }, [setSessionError, targetSessionRef]);

  // '/model <name>': resolve the name against the known model list (id or
  // name, case-insensitive; unique-prefix match) and switch via PUT.
  const handleCommandSetModel = useCallback(async (name: string) => {
    const q = name.toLowerCase();
    let hits = models.filter((m) => (m.id ?? '').toLowerCase() === q || (m.name ?? '').toLowerCase() === q || `${m.provider}/${m.id}`.toLowerCase() === q);
    if (hits.length !== 1) {
      const starts = models.filter((m) => (m.id ?? '').toLowerCase().startsWith(q) || (m.name ?? '').toLowerCase().startsWith(q));
      if (starts.length >= 1) hits = starts;
    }
    if (hits.length !== 1) {
      setSessionError(hits.length === 0 ? `Unknown model: ${name}` : `Ambiguous model: ${name} — ${hits.length} matches`);
      return;
    }
    try {
      await apiSend(API.session.model, 'PUT', { provider: hits[0].provider, modelId: hits[0].id, sessionId: sessionState.sessionId });
    } catch (err: any) {
      setSessionError(err.message || `Failed to switch model to ${name}`);
    }
  }, [models, sessionState.sessionId, setSessionError]);

  // '/persona <name>': resolve persona by id or name on the server list and bind
  const handleCommandSetPersona = useCallback(async (name: string) => {
    try {
      const list = await apiJSON<{ id: string; name: string }[]>(API.personas.root);
      const q = name.toLowerCase();
      const hits = (list ?? []).filter((x) => x.id.toLowerCase() === q || x.name.toLowerCase() === q);
      if (hits.length !== 1) {
        setSessionError(hits.length === 0 ? `Unknown persona: ${name}` : `Ambiguous persona: ${name} — ${hits.length} matches`);
        return;
      }
      const d = await apiSend<any>(API.session.persona, 'PUT', { personaId: hits[0].id, sessionId: sessionState.sessionId });
      setSessionState((s) => ({ ...s, persona: d?.persona ?? s.persona }));
    } catch (err: any) {
      setSessionError(err.message || `Failed to set persona to ${name}`);
    }
  }, [sessionState.sessionId, setSessionError, setSessionState]);

  // The header's persona menu does the PUT itself; this only mirrors the reply
  // into session state so the label follows the change.
  const handlePersonaChange = useCallback((persona: { id: string; name: string } | null) => {
    setSessionState((s) => ({ ...s, persona }));
  }, [setSessionState]);

  const handleNewSession = useCallback((personaId?: string | null, sessionName?: string, workdirs?: string[], mountDockerSocket?: boolean, clearSessionId?: string, peers?: string[], model?: { provider: string; modelId: string }, initialPrompt?: string) => {
    // Relative (or ~) workdir paths are allowed: the backend resolves them
    // against the autere backend container's $HOME before spawning.
    setCreatingSession(true);
    setSessionError(null);
    apiBody(API.sessions.list, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        // The modal form prefills this — browser locale + timezone stay authoritative
        sessionName: (sessionName || '').trim() || uiSessionName(),
        locale: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(personaId ? { personaId } : {}),
        ...(workdirs && workdirs.length ? { workdirs } : {}),
        ...(mountDockerSocket ? { mountDockerSocket: true } : {}),
        ...(model ? { provider: model.provider, modelId: model.modelId } : {}),
      }),
    })
      .then(data => {
        if (data.navigateUrl) {
          const newId = data.navigateUrl.split('/').pop();
          // Messaging grants picked in the create form (symmetric links).
          if (newId && peers?.length) {
            void apiSend(API.session.links, 'PUT', { sessionId: newId, peers }).catch(() => {});
          }
          // Navigate directly from the response — no SSE broadcast needed
          setCreatingSession(false);
          // Apply the fresh session state returned by the backend. The SSE
          // status broadcast for the new session is dropped while we're still
          // on the old URL (stale-snapshot guard), and the URL-change effect
          // early-returns because sessionId was set optimistically — so this
          // response is the only chance to sync sessionName/sessionFile etc.
          // Without it, the session badge keeps the previous session's
          // name/id until the next interaction.
          if (data.sessionState) setSessionState(data.sessionState);
          else if (newId) setSessionState((prev: any) => ({ ...prev, sessionId: newId }));
          resetSessionUI();
          navigate(data.navigateUrl, { replace: true });
          // The form's initial prompt becomes the new session's first message.
          if (initialPrompt && newId) {
            void apiJSON(API.session.messages, {
              method: 'POST',
              headers: JSON_HEADERS,
              body: JSON.stringify({ message: initialPrompt, type: 'prompt', sessionId: newId }),
            }).catch((err: any) => setSessionError(`Session created, but the initial prompt failed: ${err?.message || err}`));
          }
          // "Clear" flow: the old session is deleted once the client is bound
          // to the new one (the backend refuses deleting the viewed session).
          if (clearSessionId && newId !== clearSessionId) {
            apiSend(API.sessions.item(clearSessionId), 'DELETE').catch(() => {});
          }
        } else {
          setCreatingSession(false);
          setSessionError('Failed to create session');
        }
      })
      .catch((err: any) => {
        setCreatingSession(false);
        setSessionError(err?.message || 'Failed to create session');
      });
  }, [navigate, resetSessionUI, setCreatingSession, setSessionError, setSessionState]);

  // Issue -> session: prefill the new-session form with the issue id and its
  // content as the initial prompt.
  const handleCreateSessionFromIssue = useCallback((issue: Issue) => {
    setNewSessionDraft({ name: issue.id, prompt: issue.content });
    setNewFormRequested(true);
    handleSetView('sessions');
  }, [handleSetView]);

  const handleSwitchSession = useCallback((sessionId: string) => {
    setSessionError(null);
    // Mark the upcoming (navigation-triggered) switch as user-initiated so
    // its completion closes the sessions modal. Automatic switches don't.
    // Navigate to the target session — the URL 'view' param defaults to chat,
    // so no explicit view change is needed. (Calling handleSetView('chat')
    // here would navigate BACK to the previous urlSessionId and swallow the
    // switch.) The modal stays open with a "Switching session…" indicator
    // until the switch completes — it's closed on success below.
    navigate(`/session/${sessionId}`);
  }, [navigate, setSessionError]);

  const activeModelId = sessionState.model?.id || null;
  // Show only optimistic copies for this session; hide those already committed
  // to real history. Retirement by event ordering is unreliable: the
  // backend broadcasts the user entry (history_upsert) BEFORE the send
  // response returns, so the optimistic copy is created after the real one
  // and no upsert ever targets it again.
  const visiblePendingUser = pendingUser.filter(
    (p) => p.pendingSessionId === currentSessionId &&
      // Retire by prefix too: queued sends get an attachment note appended
      // server-side, so committed text can be pending text + note (same rule
      // the stream_history snapshot retirement uses). Exact match alone kept
      // those copies visible forever.
      !streamHistory.some((m) => m.role === 'user' && !m.streaming && (m.text === p.text || m.text.startsWith(p.text))),
  );
  const roomStreamMessages: StreamMessage[] = roomMessages.map((r) => ({
    id: r.id, role: 'chat', text: r.text, author: r.author, timestamp: r.ts, streaming: false,
  }));
  const chatMessages = roomStreamMessages.length === 0
    ? [...streamHistory, ...visiblePendingUser]
    : [...streamHistory, ...visiblePendingUser, ...roomStreamMessages]
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  const { type: statusType, text: statusText } = computeStatus(baseStatusType, baseStatusText, sessionState);

  if (creatingSession) {
    return (
      <div id="main-app" className={`authenticated view-${activeView}`}>
        {/* aurora toast, pinned top-centre: the frame is empty while the
            session is created, so the notice is the only thing on screen. */}
        <div className="toast-stack toast-stack--top-center">
          <div className="toast info" role="status" aria-live="polite">
            <span className="spinner" />
            <span className="toast-body">Creating new session…</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div id="main-app" className={`authenticated view-${activeView}`}>
      <div className="chrome chrome--pinned chrome--sidebar chrome--mobile-header">
      <Header
        sessionState={sessionState}
        statusType={statusType}
        statusText={statusText}
        sessionId={targetSessionRef.current}
        sessionName={sessionState.sessionName}
        activeView={activeView}
        onViewChange={handleSetView}
        runningSessions={availableSessions}
        sessionTabLimit={sessionTabLimit}
        pinnedSessionFiles={pinnedSessionFiles}
        onTogglePinnedSession={handleTogglePinnedSession}
        sessionsLoaded={sessionsLoaded}
        onSessionsRefreshed={setAvailableSessions}
        onRunningSessionClick={handleSwitchSession}
        onNewSession={() => { setNewFormRequested(true); handleSetView('sessions'); }}
        isActive={sessionState.isStreaming || sessionState.compacting}
        userRole={userRole}
        issueBadge={issues.filter((i) => !i.acknowledged).length}
        persona={sessionState.persona}
        onPersonaChange={handlePersonaChange}
        impersonating={impersonating}
        isOwner={isOwner}
        username={username}
      />

      <main className="chrome-main">
      <div className={`chrome-content${PAGE_SCROLL_VIEWS.has(activeView) ? ' chrome-content--scroll' : ''}`}>
      <div className="container">
        <div className="chat-wrapper">
          {activeView === 'status' && (
            <div className="status-view">
          <StatusCard
            statusType={statusType}
            connected={sseConnected}
            sessionStartedAt={sessionState.startTime ?? null}
            messageCount={sessionState.messageCount}
            requestCount={sessionState.requestCount}
            stats={stats}
            extensions={extensions}
            models={models}
            activeModelId={activeModelId}
            modelProvider={sessionState.model?.provider ?? null}
            onModelsFetched={setModels}
            username={username}
            userRole={userRole}
            restarting={restarting}
            restartingBackend={restartingBackend}
            onRestart={handleRestart}
            onRestartBackend={handleRestartBackend}
            onLogout={handleLogout}
            sessionActive={availableSessions.find((x) => x.id === (urlSessionId || sessionState.sessionId))?.active ?? true}
            isOwner={isOwner}
            onActivateSession={handleActivateSession}
            onCompact={handleCompact}
            compacting={sessionState.compacting}
            onAbort={handleAbort}
            onAbortCompaction={handleAbortCompaction}
            isStreaming={sessionState.isStreaming}
          />
            </div>
          )}
          {activeView === 'sessions' && (
            <ErrorBoundary key="v-sessions" name="Sessions">
            <SessionView
              initialView={newFormRequested ? 'new' : undefined}
              onConsumedInitial={() => { setNewFormRequested(false); setNewSessionDraft(null); }}
              newSessionDraft={newSessionDraft}
              statusType={statusType}
              sessionId={sessionState.sessionId}
              sessionName={sessionState.sessionName}
              compacting={sessionState.compacting}
              isStreaming={sessionState.isStreaming}
              canSetWorkdir={userRole === 'admin'}
              onNewSession={handleNewSession}
              onSwitchSession={handleSwitchSession}
              pinnedSessionFiles={pinnedSessionFiles}
              onTogglePinnedSession={handleTogglePinnedSession}
              switching={switchingSession}
              models={models}
              username={username}
              isOwner={isOwner}
            />
            </ErrorBoundary>
          )}
          {activeView === 'chat' && (
            <ErrorBoundary key="v-chat" name="Chat">
            <StreamCard messages={chatMessages} isStreaming={sessionState.isStreaming} compacting={sessionState.compacting} onNewSession={() => { setNewFormRequested(true); handleSetView('sessions'); }} onGoToView={(v) => handleSetView(v === 'files' ? 'edits' : v)} onSetModel={handleCommandSetModel} onSetPersona={handleCommandSetPersona} modelNames={models.map((m) => m.id)} onCompact={handleCompact} onAbort={isOwner ? handleAbort : undefined} onCommandError={setSessionError} steerPending={sessionState.steerPending} followUpPending={sessionState.followUpPending} steerQueue={sessionState.steerQueue} followUpQueue={sessionState.followUpQueue} onModifyPending={handleModifyPending} model={sessionState.model} models={models} onModelsFetched={setModels} onSent={(text, _type, pendingSessionId, id) => setPendingUser((prev) => [...prev, { role: 'user', text, author: username ?? undefined, streaming: false, pending: true, pendingId: id, pendingSessionId, timestamp: Date.now() }])} onCancelPending={handleCancelPending} sessionId={urlSessionId || sessionState.sessionId} sessionName={sessionState.sessionName} isOwner={isOwner} shared={isShared} currentUser={username} assetSessionId={isOwner ? null : currentSessionId} />
            </ErrorBoundary>
          )}
          {activeView === 'settings' && (
            <ErrorBoundary key="v-settings" name="Settings">
              <SettingsCard sseConnected={sseConnected} onSessionTabLimitChange={setSessionTabLimit} />
            </ErrorBoundary>
          )}
          {activeView === 'tasks' && (
            <ErrorBoundary key="v-tasks" name="Scheduled tasks">
              <ScheduledTasksCard sseConnected={sseConnected} userRole={userRole} tasksVersion={tasksVersion} />
            </ErrorBoundary>
          )}
          {activeView === 'issues' && (
            <ErrorBoundary key="v-issues" name="Issues">
              <IssuesPage issues={issues} loadError={issuesError} onRefresh={refreshIssues} onCreateSession={handleCreateSessionFromIssue} />
            </ErrorBoundary>
          )}
          {activeView === 'tools' && (
            <ErrorBoundary key="v-tools" name="Tools">
              <ToolsPage tools={tools} loadError={toolsError} onRefresh={refreshTools} userRole={userRole} />
            </ErrorBoundary>
          )}
          {activeView === 'edits' && (
            <ErrorBoundary key="v-edits" name="Files">
              <div className="card edits-card">
                <Suspense fallback={<div className="field-hint" style={{ padding: 12 }}>Loading files…</div>}>
                  <EditsPage sessionId={targetSessionRef.current} userRole={userRole} />
                </Suspense>
              </div>
            </ErrorBoundary>
          )}
          {activeView === 'users' && (
            <ErrorBoundary key="v-users" name="Users">
              <UsersCard username={username} impersonating={!!impersonating} />
            </ErrorBoundary>
          )}
          {activeView === 'user' && (
            <ErrorBoundary key="v-user" name="Account">
              <UserCard username={username} />
            </ErrorBoundary>
          )}
        </div>
      </div>
      </div>
      </main>
      </div>

      {switchingSession && (
        <div
          style={{
            position: 'fixed',
            top: '3rem',
            left: '50%',
            transform: 'translateX(-50%)',
            background: 'var(--c-blue-strong)',
            color: 'var(--c-white)',
            fontSize: '0.75rem',
            fontWeight: 600,
            padding: '0.35rem 1rem',
            borderRadius: '1rem',
            zIndex: 9000,
            boxShadow: '0 2px 8px rgba(0,0,0,0.4)',
          }}
        >
          {switchLabel}
        </div>
      )}
      <ExtensionUiModal request={extensionUi} onRespond={respondExtensionUi} />
      <Modal open={!!sessionError} onClose={() => setSessionError(null)} className="modal-status">
        <div className="modal-header">
          <h3>Error</h3>
          <button className="modal-close" onClick={() => setSessionError(null)}><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
        </div>
        <div className="modal-body">
          <div style={{ color: 'var(--c-danger-strong)' }}>{sessionError}</div>
          <div style={{ marginTop: '16px', display: 'flex', gap: '8px' }}>
            {/* No auto-retry button: the error may be a command/model failure
                rather than session creation, and a blind "Try Again" spawn
                created an unrelated unsandboxed session. Users retry via the
                visible controls (+ / model picker / re-send). */}
            <button className="btn" onClick={() => setSessionError(null)}>Close</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
